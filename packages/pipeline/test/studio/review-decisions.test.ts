import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import type { Principal } from "../../../core/src/studio/common.ts";
import { validateStudioPolicySnapshot, type StudioPolicySnapshot } from "../../../core/src/studio/policy.ts";
import { validateReviewVersion } from "../../../core/src/studio/review.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, type Json, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { canonicalStateJson } from "../../src/hosted/state-values.ts";
import { studioDigest, studioHeadPath, studioReviewChallengePath, studioReviewConsumedPath, studioReviewDecisionPath, studioReviewHeadPath, studioReviewVersionStatePath, type StudioAssertionVerifier } from "../../src/hosted/studio/contract.ts";
import { amendStudioPolicy, commissionStudioProduction, readStudioPolicy } from "../../src/hosted/studio/production.ts";
import { STUDIO_ARCHIVED_FORMAT, studioArchivedPath } from "../../src/hosted/studio/production-listing.ts";
import { readStudioActJournal } from "../../src/hosted/studio/act-journal-store.ts";
import { studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import { loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import {
 loadStudioReviewState,
 openStudioReviewVersion,
 prepareStudioDecision,
 readStudioReviewChallenge,
 recordStudioDecision,
 studioEligibility,
 studioHumanAuthority,
 studioStillRejects,
 StudioDecisionRefused,
 type StudioDecisionInput,
 type StudioHumanAuthority,
 type StudioReviewBinding,
 type StudioRoundItem,
 reviewTargetsOf,
 studioLiveFence,
 type StudioLiveReview,
} from "../../src/hosted/studio/review.ts";
import { F1_PRODUCTION_ID, f1Policy, f1Release, gateReleaseFor } from "./fixtures/synthetic-production.ts";
import { writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";

/**
 * Review decisions (S1; L25 to L27, L22 for escalation, L26 eligibility). Built on commission with a policy variant that
 * holds the people these tests decide as (see review-records.test.ts for why). Test-only.
 */

const ACCOUNT = "review-decisions-account";
const PRODUCTION = F1_PRODUCTION_ID;
const ADDRESS = { accountId: ACCOUNT, productionId: PRODUCTION };
const CLOCK_MS = Date.UTC(2026, 10, 12, 9, 0, 0);
const NOW = new Date(CLOCK_MS).toISOString();
const clock = () => CLOCK_MS;
const AT = "2026-11-11T00:00:00.000Z";
const SYSTEM = { kind: "system", component: "review-fixture" } as const;
const CREDENTIAL = "credential-rev-known";
type PersonPrincipal = Extract<Principal, { kind: "person" }>;
const person = (accountId: string): PersonPrincipal => ({ kind: "person", accountId });
const member = (role: "owner" | "approver" | "screener", accountId: string) => ({
 schemaVersion: 1,
 scope: "production",
 scopeId: PRODUCTION,
 principal: person(accountId),
 role,
 grantedBy: SYSTEM,
 grantedAt: AT,
});

const OWNER = person("rev-owner");
const APPROVER_1 = person("rev-approver-1");
const APPROVER_2 = person("rev-approver-2");
const SCREENER = person("rev-screener");
const STRANGER = person("rev-stranger");

function reviewPolicy(): StudioPolicySnapshot {
 const memberships = [member("owner", "rev-owner"), member("approver", "rev-approver-1"), member("approver", "rev-approver-2"), member("screener", "rev-screener"), member("screener", "rev-approver-2")];
 const checked = validateStudioPolicySnapshot({ ...structuredClone(f1Policy()), memberships });
 if (!checked.valid) throw new Error(`review policy does not validate: ${JSON.stringify(checked.failures)}`);
 return checked.value;
}

const REVIEWERS = { owner: [OWNER], approver: [APPROVER_1, APPROVER_2] };

const GATE_DIGESTS = {
 rubricDigest: studioDigest("rubric"),
 configDigest: studioDigest("config"),
 controlDigest: studioDigest("control"),
 implementationDigest: studioDigest("implementation"),
};

type StillItem = Extract<StudioRoundItem, { readonly canonRefsDigest: string }>;
function roundItem(shotId: string, revision = "1"): StillItem {
 const binding = { artifactDigest: studioDigest({ still: shotId, revision }), inputDigest: studioDigest({ input: shotId, revision }), ...GATE_DIGESTS };
 return { shotId, stillDigest: binding.artifactDigest, contractDigest: studioDigest({ contract: shotId }), canonRefsDigest: studioDigest({ canon: shotId }), binding };
}

function roundBinding(items: readonly StillItem[]) {
 const sorted = [...items].sort((a, b) => (a.shotId < b.shotId ? -1 : a.shotId > b.shotId ? 1 : 0));
 return {
  artifactDigest: studioDigest(sorted.map(({ shotId, stillDigest, contractDigest, canonRefsDigest }) => ({ shotId, stillDigest, contractDigest, canonRefsDigest }))),
  inputDigest: studioDigest(sorted.map((item) => item.binding)),
  ...GATE_DIGESTS,
 };
}

function singleBinding(label: string): StudioReviewBinding {
 return { artifactDigest: studioDigest({ subject: label }), inputDigest: studioDigest({ input: label }), ...GATE_DIGESTS };
}

async function commissioned(): Promise<StateDatabase> {
 const db = new MemoryStateDatabase();
 await commissionStudioProduction(db, { accountId: ACCOUNT, productionId: PRODUCTION, budgetLimitMicros: 5_000_000, policy: reviewPolicy() }, { clock });
 return db;
}

/** A controller head and a pending action planted for the byte-identity checks. Review writes never read either. */
async function plantControllerState(db: StateDatabase): Promise<void> {
 await db.transaction(async (tx) => {
  tx.create(studioHeadPath(ACCOUNT, PRODUCTION), { format: "studio-controller-v1", productionId: PRODUCTION, planRevision: 1, planDigest: studioDigest("plan") });
  tx.create(hostedActionPath(ACCOUNT, "review-fixture-action"), {
   id: "review-fixture-action",
   productionId: PRODUCTION,
   kind: "studio.gate",
   paid: false,
   payload: {},
   fingerprint: studioDigest("review fixture action"),
   status: "pending",
   epoch: 0,
   owner: null,
   claimId: null,
   expiresAtMs: null,
   createdAtMs: CLOCK_MS,
   updatedAtMs: CLOCK_MS,
   result: null,
  });
 });
}

/** The production document, the controller head and the outstanding actions, as canonical JSON. */
async function snapshot(db: StateDatabase): Promise<string> {
 return canonicalStateJson({
  production: await db.get(hostedProductionPath(ACCOUNT, PRODUCTION)),
  head: await db.get(studioHeadPath(ACCOUNT, PRODUCTION)),
  actions: await db.listActions(hostedAccountKey(ACCOUNT), PRODUCTION),
 });
}

async function productionOf(db: StateDatabase): Promise<Production> {
 const production = await db.get<Production>(hostedProductionPath(ACCOUNT, PRODUCTION));
 if (production === null) throw new Error("the production is not commissioned");
 return production;
}

async function openRound(db: StateDatabase, items: readonly StillItem[]): Promise<void> {
 await openStudioReviewVersion(
  db,
  ADDRESS,
  { stage: "still", round: items, binding: roundBinding(items), eligibleReviewersByRole: REVIEWERS, viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: (await productionOf(db)).revision },
  { clock },
 );
}

async function openProductionStage(db: StateDatabase, stage: "board" | "screening", label: string): Promise<void> {
 await openStudioReviewVersion(
  db,
  ADDRESS,
  { stage, subject: { kind: "production" }, binding: singleBinding(label), eligibleReviewersByRole: REVIEWERS, viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: (await productionOf(db)).revision },
  { clock },
 );
}

const THREE = () => [roundItem("SH01"), roundItem("SH02"), roundItem("SH03")];

/** The live binding each shot's subject has now: the items as opened. */
const liveOf = (items: readonly StudioRoundItem[]): Map<string, StudioReviewBinding> => new Map(items.map((item) => [`still|shot:${item.shotId}`, item.binding] as const));

const verifier: StudioAssertionVerifier = {
 async verify({ challenge, response }) {
  const named: Record<string, Json> = typeof response === "object" && response !== null && !Array.isArray(response) ? response : {};
  const challengeId = typeof challenge === "object" && challenge !== null && !Array.isArray(challenge) ? challenge["id"] : undefined;
  if (named["challengeId"] !== challengeId || named["credentialId"] !== CREDENTIAL) {
   throw new Error("the assertion names another challenge or an unknown credential");
  }
  return { credentialId: CREDENTIAL };
 },
};

const assertion = (challengeId: string) => ({ challengeId, credentialId: CREDENTIAL });

type Parts = Pick<StudioDecisionInput, "decision" | "vector" | "outcome">;

function prepareAs(db: StateDatabase, actor: Principal, version: number, parts: Parts) {
 return prepareStudioDecision(db, ADDRESS, { actor, version, ...parts }, { clock });
}

async function liveFrom(db: StateDatabase, bindings: ReadonlyMap<string, StudioReviewBinding>): Promise<StudioLiveReview> {
 const policy = await readStudioPolicy(db, ADDRESS);
 return { bindings: Object.fromEntries(bindings), artifactFence: await studioLiveFence(db, ADDRESS, policy.version) };
}

async function recordAs(db: StateDatabase, challengeId: string, actor: Principal, options: { clock?: () => number; liveBinding?: ReadonlyMap<string, StudioReviewBinding> } = {}) {
 const live = options.liveBinding === undefined ? undefined : await liveFrom(db, options.liveBinding);
 return recordStudioDecision(db, ADDRESS, { challengeId, actor, response: assertion(challengeId) }, { verifier, clock: options.clock ?? clock, ...(live === undefined ? {} : { live }) });
}

test("decision companion writes commit and roll back with the decision", async () => {
 const db = await commissioned();
 await openProductionStage(db, "board", "companion");
 const prepared = await prepareAs(db, OWNER, 1, { decision: { value: "approve" } });
 const headPath = studioReviewHeadPath(ACCOUNT, PRODUCTION);
 const consumedPath = studioReviewConsumedPath(ACCOUNT, PRODUCTION, prepared.challengeId);
 const head = await db.get(headPath);
 let decisionId = "";
 const input = { challengeId: prepared.challengeId, actor: OWNER, response: assertion(prepared.challengeId) };
 await expect(recordStudioDecision(db, ADDRESS, input, {
  verifier, clock, alongside: async (tx, decisions) => {
   decisionId = decisions[0]!.id;
   tx.create("companion/record", { decisionId });
   throw new Error("companion failed");
  },
 })).rejects.toThrow("companion failed");
 expect(await db.get(headPath)).toEqual(head);
 expect(await db.get(consumedPath)).toBeNull();
 expect(await db.get(studioReviewDecisionPath(ACCOUNT, PRODUCTION, decisionId))).toBeNull();
 expect(await db.get("companion/record")).toBeNull();
 const decisions = await recordStudioDecision(db, ADDRESS, input, {
  verifier, clock, alongside: async (tx, created) => {
   tx.create("companion/record", { decisionId: created[0]!.id });
  },
 });
 expect(await db.get("companion/record")).toEqual({ decisionId: decisions[0]!.id });
 expect(await db.get(consumedPath)).not.toBeNull();
 expect(await db.get(studioReviewDecisionPath(ACCOUNT, PRODUCTION, decisions[0]!.id))).not.toBeNull();
});

async function refusalOf(attempt: Promise<unknown>): Promise<string> {
 try {
  await attempt;
 } catch (error) {
  if (error instanceof StudioDecisionRefused) return error.code;
  throw error;
 }
 throw new Error("expected a refusal");
}

/** The human review and evidence of the production now, read from the records and the policy only. */
async function authorityOf(db: StateDatabase) {
 const state = await loadStudioReviewState(db, ADDRESS);
 return studioHumanAuthority(state, await readStudioPolicy(db, ADDRESS), await productionOf(db), ACCOUNT);
}

const shotUnit = (shotId: string) => `shot/${shotId}`;

describe("review decisions: one assertion, currency and refusals (S1, L25 to L27)", () => {
 test("ordinary, vector and outcome challenge IDs bind the original work epoch", async () => {
  for (const kind of ["ordinary", "vector", "outcome"] as const) {
   const db = await commissioned();
   let parts: Parts;
   if (kind === "vector") {
    const items = THREE();
    await openRound(db, items);
    parts = { vector: items.map((item) => ({ shotId: item.shotId, decision: "approve" as const })) };
   } else if (kind === "outcome") {
    await openStudioReviewVersion(db, ADDRESS, {
     stage: "escalation", subject: { kind: "shot", shotId: "SH01" }, binding: singleBinding("epoch escalation"),
     eligibleReviewersByRole: REVIEWERS, viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: (await productionOf(db)).revision,
    }, { clock });
    parts = { outcome: { kind: "amend_contract" } };
   } else {
    await openProductionStage(db, "board", "epoch ordinary");
    parts = { decision: { value: "approve" } };
   }
   const prepared = await prepareAs(db, APPROVER_1, 1, parts);
   const path = studioReviewChallengePath(ACCOUNT, PRODUCTION, prepared.challengeId);
   const challenge = await readStudioReviewChallenge(db, ADDRESS, prepared.challengeId);
   if (challenge?.preparedWorkEpoch === undefined) throw new Error("challenge has no work epoch");
   expect(challenge.preparedWorkEpoch.epoch).toBeNull();
   await db.transaction(async (tx) => {
    tx.set(path, { ...challenge, preparedWorkEpoch: { ...challenge.preparedWorkEpoch!, epoch: "01234567-89ab-4cde-8fab-0123456789ab" } });
   });
   const before = await loadStudioReviewState(db, ADDRESS);
   const journal = await readStudioActJournal(db, ADDRESS);
   let verified = 0;
   const checking: StudioAssertionVerifier = { async verify() { verified++; return { credentialId: CREDENTIAL }; } };
   await expect(recordStudioDecision(db, ADDRESS, { challengeId: prepared.challengeId, actor: APPROVER_1, response: {} }, { verifier: checking, clock }))
    .rejects.toMatchObject({ code: "binding_moved" });
   expect(verified).toBe(0);
   expect(await db.get(studioReviewConsumedPath(ACCOUNT, PRODUCTION, prepared.challengeId))).toBeNull();
   expect(await loadStudioReviewState(db, ADDRESS)).toEqual(before);
   expect(await readStudioActJournal(db, ADDRESS)).toEqual(journal);
  }
 });

 test("a changed ordinary challenge is refused after its verifier returns", async () => {
  const db = await commissioned();
  await openProductionStage(db, "board", "changed challenge");
  const prepared = await prepareAs(db, APPROVER_1, 1, { decision: { value: "approve" } });
  const path = studioReviewChallengePath(ACCOUNT, PRODUCTION, prepared.challengeId);
  const before = await loadStudioReviewState(db, ADDRESS);
  const journal = await readStudioActJournal(db, ADDRESS);
  const changing: StudioAssertionVerifier = {
   async verify() {
    await db.transaction(async (tx) => {
     const stored = await readStudioReviewChallenge(tx, ADDRESS, prepared.challengeId);
     if (stored === null) throw new Error("challenge missing");
     tx.set(path, { ...stored, reason: "changed during verification" });
    });
    return { credentialId: CREDENTIAL };
   },
  };
  await expect(recordStudioDecision(db, ADDRESS, { challengeId: prepared.challengeId, actor: APPROVER_1, response: {} }, { verifier: changing, clock }))
   .rejects.toMatchObject({ code: "binding_moved" });
  expect(await db.get(studioReviewConsumedPath(ACCOUNT, PRODUCTION, prepared.challengeId))).toBeNull();
  expect(await loadStudioReviewState(db, ADDRESS)).toEqual(before);
  expect(await readStudioActJournal(db, ADDRESS)).toEqual(journal);
 });

 test("a decision survives a crash with its exact committed IDs in the journal", async () => {
  const db = await commissioned(); await openProductionStage(db, "board", "journal decision");
  const prepared = await prepareAs(db, APPROVER_1, 1, { decision: { value: "approve" } });
  const consumedPath = studioReviewConsumedPath(ACCOUNT, PRODUCTION, prepared.challengeId);
  const crashed: StateDatabase = {
   get: db.get.bind(db), listActions: db.listActions.bind(db),
   async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
    let consumed = false;
    const result = await db.transaction((tx) => body({
     get: tx.get.bind(tx),
     create: (path, value) => { if (path === consumedPath) consumed = true; tx.create(path, value); },
     set: tx.set.bind(tx), delete: tx.delete.bind(tx),
    }));
    if (consumed) throw new Error("crash after decision");
    return result;
   },
  };
  await expect(recordStudioDecision(crashed, ADDRESS, { challengeId: prepared.challengeId, actor: APPROVER_1, response: assertion(prepared.challengeId) }, { verifier, clock }))
   .rejects.toThrow("crash after decision");
  const consumed = await db.get<{ decisionIds: string[] }>(consumedPath);
  expect(consumed?.decisionIds).toHaveLength(1);
  const journal = await readStudioActJournal(db, ADDRESS);
  expect(Object.values(journal?.entries ?? {}).map((entry) => entry.act)).toContainEqual({
   kind: "decision", stageId: "storyboard", decisionIds: consumed!.decisionIds,
  });
 });

 test("a paused decision leaves the challenge unconsumed and the journal unchanged", async () => {
  const db = await commissioned(); await openProductionStage(db, "board", "paused decision");
  const prepared = await prepareAs(db, APPROVER_1, 1, { decision: { value: "approve" } });
  const before = await readStudioActJournal(db, ADDRESS);
  await db.transaction(async (tx) => tx.create(studioResumeHoldPath(ADDRESS), {
   format: "studio-resume-hold-v1", holdId: "01234567-89ab-4cde-8fab-0123456789ab",
   archivedAt: NOW, archivedBy: person(ACCOUNT), source: { kind: "legacy_archive_entry" }, state: "held",
  }));
  await expect(recordStudioDecision(db, ADDRESS, { challengeId: prepared.challengeId, actor: APPROVER_1, response: assertion(prepared.challengeId) }, { verifier, clock }))
   .rejects.toMatchObject({ name: "StudioWorkStopped" });
  expect(await db.get(studioReviewConsumedPath(ACCOUNT, PRODUCTION, prepared.challengeId))).toBeNull();
  expect((await loadStudioReviewState(db, ADDRESS)).versions[0]!.decisions).toEqual([]);
  expect(await readStudioActJournal(db, ADDRESS)).toEqual(before);
 });
 test("an archived production cannot consume a previously prepared decision", async () => {
  const db = await commissioned();
  await openProductionStage(db, "board", "archive decision");
  const prepared = await prepareAs(db, OWNER, 1, { decision: { value: "approve" } });
  const before = await loadStudioReviewState(db, ADDRESS);
  await db.transaction(async (tx) => {
   tx.set(studioArchivedPath(ACCOUNT), {
    format: STUDIO_ARCHIVED_FORMAT, productions: [{
     productionId: PRODUCTION, archivedAt: NOW, archivedBy: { kind: "person", accountId: ACCOUNT },
    }]
   });
  });
  expect(await refusalOf(recordAs(db, prepared.challengeId, OWNER))).toBe("not_found");
  expect(await db.get(studioReviewConsumedPath(ACCOUNT, PRODUCTION, prepared.challengeId))).toBeNull();
  expect(await loadStudioReviewState(db, ADDRESS)).toEqual(before);
  await db.transaction(async (tx) => { tx.set(studioArchivedPath(ACCOUNT), { format: STUDIO_ARCHIVED_FORMAT, productions: [] }); });
  expect((await recordAs(db, prepared.challengeId, OWNER)).length).toBeGreaterThan(0);
 });
 test("take rounds use the shot review gate and still-review eligibility", () => {
  const data = JSON.parse(readFileSync(new URL("../../../../contracts/studio/review/valid-take-round.json", import.meta.url), "utf8"));
  const parsed = validateReviewVersion(data);
  if (!parsed.valid) throw new Error(JSON.stringify(parsed.failures));
  expect(reviewTargetsOf(parsed.value)).toEqual([{
   subjectKey: "take|shot:SH01", station: "produce", unitId: "shot/SH01", gate: "review",
   binding: parsed.value.round!.items[0]!.binding,
  }]);
  expect(studioEligibility(reviewPolicy(), OWNER, "take", ACCOUNT)?.role).toBe("owner");
  expect(studioEligibility(reviewPolicy(), APPROVER_1, "take", ACCOUNT)?.role).toBe("approver");
  expect(studioEligibility(reviewPolicy(), SCREENER, "take", ACCOUNT)).toBeNull();
 });

 test("a model substitution names its model: without one it is refused, with one the escalation is prepared and the passkey signs the model", async () => {
  const db = await commissioned();
  await openStudioReviewVersion(db, ADDRESS, {
   stage: "escalation", subject: { kind: "shot", shotId: "SH01" }, binding: singleBinding("escalation SH01"), eligibleReviewersByRole: REVIEWERS,
   viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: (await productionOf(db)).revision,
  }, { clock });
  const before = await snapshot(db);
  for (const substitution of ["alternate_model", "same_family"] as const) {
   expect(await refusalOf(prepareStudioDecision(db, ADDRESS, { actor: OWNER, version: 1, outcome: { kind: "execute_substitution", substitution } }, { clock }))).toBe("invalid_payload");
  }
  expect(await snapshot(db)).toBe(before);
  const model = { provider: "kie", model: "example" };
  const prepared = await prepareStudioDecision(db, ADDRESS, { actor: OWNER, version: 1, outcome: { kind: "execute_substitution", substitution: "alternate_model", model } }, { clock });
  expect(prepared.challenge.outcome).toEqual({ kind: "execute_substitution", substitution: "alternate_model", model });
  // Another model is another challenge: the signed outcome is part of its id.
  const other = await prepareStudioDecision(db, ADDRESS, { actor: OWNER, version: 1, outcome: { kind: "execute_substitution", substitution: "alternate_model", model: { provider: "kie", model: "other" } } }, { clock });
  expect(other.challengeId).not.toBe(prepared.challengeId);
 });

 test("one assertion approves two shots and rejects one with a reason: three records, one challengeId, one consumed marker; human evidence passes on two units and fails on the third", async () => {
  const db = await commissioned();
  await plantControllerState(db);
  const items = THREE();
  await openRound(db, items);
  const beforePrepare = await snapshot(db);

  const prepared = await prepareAs(db, APPROVER_1, 1, {
   vector: [
    { shotId: "SH03", decision: "reject", reason: "the hand is wrong" },
    { shotId: "SH01", decision: "approve" },
    { shotId: "SH02", decision: "approve" },
   ],
  });
  expect(await snapshot(db)).toBe(beforePrepare);
  expect(prepared.challenge.vector!.map((item) => item.shotId)).toEqual(["SH01", "SH02", "SH03"]);

  const decisions = await recordAs(db, prepared.challengeId, APPROVER_1, { liveBinding: liveOf(items) });
  expect(await snapshot(db)).toBe(beforePrepare);

  expect(decisions.map((decision) => decision.subject)).toEqual([{ kind: "shot", shotId: "SH01" }, { kind: "shot", shotId: "SH02" }, { kind: "shot", shotId: "SH03" }]);
  expect(new Set(decisions.map((decision) => decision.challengeId))).toEqual(new Set([prepared.challengeId]));
  expect(decisions.map((decision) => decision.decision)).toEqual(["approve", "approve", "reject"]);
  expect(decisions[2]!.reason).toBe("the hand is wrong");
  expect(decisions[0]!.digests).toEqual(items[0]!.binding);
  expect(decisions[0]).toMatchObject({
   version: 1,
   committedSequence: 2,
   policySnapshotVersion: 1,
   credentialId: CREDENTIAL,
   eligibilityAtDecision: { role: "approver", scope: "production", grantedAt: AT },
  });
  expect(await db.get(studioReviewConsumedPath(ACCOUNT, PRODUCTION, prepared.challengeId))).toEqual({
   format: "studio-review-consumed-v1",
   consumedAt: NOW,
   credentialId: CREDENTIAL,
   decisionIds: decisions.map((decision) => decision.id),
  });
  const state = await loadStudioReviewState(db, ADDRESS);
  expect(state.versions[0]!.decisions).toHaveLength(3);

  const authority = await authorityOf(db);
  const evidenceOf = (shotId: string) => authority.evidence.filter((item) => item.unitId === shotUnit(shotId));
  for (const shotId of ["SH01", "SH02"]) {
   expect(evidenceOf(shotId).map((item) => [item.result, item.authority, item.reviewerId, item.station, item.gate])).toEqual([["pass", "human", "rev-approver-1", "produce", "still"]]);
  }
  expect(evidenceOf("SH03").map((item) => [item.result, item.authority, item.reviewerId])).toEqual([["fail", "human", "rev-approver-1"]]);
  expect(authority.humanAuthority.reviews.map((review) => [review.unitId, review.gate, review.reviewVersion, review.currentReviewVersion])).toEqual([
   ["shot/SH01", "still", "1", "1"],
   ["shot/SH02", "still", "1", "1"],
   ["shot/SH03", "still", "1", "1"],
  ]);
 });

 test("a board decision by an approver passes greenlight evidence on the intent unit, with the owner named", async () => {
  const db = await commissioned();
  await openProductionStage(db, "board", "board");

  const prepared = await prepareAs(db, APPROVER_1, 1, { decision: { value: "approve" } });
  await recordAs(db, prepared.challengeId, APPROVER_1);

  const authority = await authorityOf(db);
  expect(authority.humanAuthority.production).toEqual({ id: PRODUCTION, revision: (await productionOf(db)).revision, ownerId: "rev-owner" });
  expect(authority.humanAuthority.reviews).toHaveLength(1);
  expect(authority.humanAuthority.reviews[0]).toMatchObject({ station: "intent", unitId: "intent", gate: "greenlight", reviewVersion: "1", currentReviewVersion: "1" });
  expect(authority.humanAuthority.reviews[0]!.binding).toMatchObject({ stageId: "board", ownerId: "rev-owner", policyVersion: "1" });
  expect(authority.humanAuthority.reviews[0]!.binding.eligibleReviewers).toEqual(["rev-approver-1", "rev-approver-2", "rev-owner"]);
  expect(authority.evidence).toHaveLength(1);
  expect(authority.evidence[0]).toMatchObject({ station: "intent", unitId: "intent", gate: "greenlight", result: "pass", authority: "human", reviewerId: "rev-approver-1", reviewVersion: "1" });
 });

 test("a second round for the rejected shot only: the first two shots' current version is still the first, and their reviews and evidence are deep-equal before and after", async () => {
  const db = await commissioned();
  const items = THREE();
  await openRound(db, items);
  const first = await prepareAs(db, APPROVER_1, 1, {
   vector: [
    { shotId: "SH01", decision: "approve" },
    { shotId: "SH02", decision: "approve" },
    { shotId: "SH03", decision: "reject", reason: "the hand is wrong" },
   ],
  });
  await recordAs(db, first.challengeId, APPROVER_1, { liveBinding: liveOf(items) });
  const twoShots = (authority: StudioHumanAuthority) => ({
   reviews: authority.humanAuthority.reviews.filter((review) => review.unitId === "shot/SH01" || review.unitId === "shot/SH02"),
   evidence: authority.evidence.filter((item) => item.unitId === "shot/SH01" || item.unitId === "shot/SH02"),
  });
  const before = twoShots(await authorityOf(db));

  await openRound(db, [roundItem("SH03", "2")]);

  const after = await authorityOf(db);
  expect(twoShots(after)).toEqual(before);
  const state = await loadStudioReviewState(db, ADDRESS);
  expect(state.head!.current).toEqual({ "still|shot:SH01": 1, "still|shot:SH02": 1, "still|shot:SH03": 2 });
  expect(studioStillRejects(state)).toEqual([expect.objectContaining({ shotId: "SH03", version: 1, current: false, reason: "the hand is wrong" })]);
  expect(after.humanAuthority.reviews.filter((review) => review.unitId === "shot/SH03").map((review) => [review.reviewVersion, review.currentReviewVersion])).toEqual([["2", "2"]]);
  expect(after.evidence.filter((item) => item.unitId === "shot/SH03")).toEqual([]);
 });

 test("after the second round is decided, the shot's evidence is the second round's alone", async () => {
  const db = await commissioned();
  const items = THREE();
  await openRound(db, items);
  const first = await prepareAs(db, APPROVER_1, 1, {
   vector: [
    { shotId: "SH01", decision: "approve" },
    { shotId: "SH02", decision: "approve" },
    { shotId: "SH03", decision: "reject", reason: "the hand is wrong" },
   ],
  });
  await recordAs(db, first.challengeId, APPROVER_1, { liveBinding: liveOf(items) });
  await openRound(db, [roundItem("SH03", "2")]);

  const second = await prepareAs(db, APPROVER_1, 2, { vector: [{ shotId: "SH03", decision: "approve" }] });
  await recordAs(db, second.challengeId, APPROVER_1, { liveBinding: liveOf([roundItem("SH03", "2")]) });

  const authority = await authorityOf(db);
  expect(authority.evidence.filter((item) => item.unitId === "shot/SH03").map((item) => [item.reviewVersion, item.result])).toEqual([["2", "pass"]]);
 });

 test("an ineligible actor is refused as not_found and writes nothing", async () => {
  const db = await commissioned();
  await openRound(db, THREE());
  const before = await snapshot(db);

  expect(await refusalOf(prepareAs(db, STRANGER, 1, { vector: THREE().map((item) => ({ shotId: item.shotId, decision: "approve" as const })) }))).toBe("not_found");
  expect(await snapshot(db)).toBe(before);
  expect((await loadStudioReviewState(db, ADDRESS)).versions[0]!.state.decisionIds).toEqual([]);
 });

 test("a screener on a still is refused as not_found", async () => {
  const db = await commissioned();
  await openRound(db, THREE());

  expect(await refusalOf(prepareAs(db, SCREENER, 1, { vector: THREE().map((item) => ({ shotId: item.shotId, decision: "approve" as const })) }))).toBe("not_found");
 });

 test("an approver or the owner on screening is refused as not_found", async () => {
  const db = await commissioned();
  await openProductionStage(db, "screening", "screening");

  expect(await refusalOf(prepareAs(db, APPROVER_1, 1, { decision: { value: "approve" } }))).toBe("not_found");
  expect(await refusalOf(prepareAs(db, OWNER, 1, { decision: { value: "approve" } }))).toBe("not_found");
 });

 test("a screener who is also an approver on screening is refused as not_found", async () => {
  const db = await commissioned();
  await openProductionStage(db, "screening", "screening");

  expect(await refusalOf(prepareAs(db, APPROVER_2, 1, { decision: { value: "approve" } }))).toBe("not_found");
 });

 test("a plain screener decides screening, and the screening evidence passes on intent", async () => {
  const db = await commissioned();
  await openProductionStage(db, "screening", "screening");

  const prepared = await prepareAs(db, SCREENER, 1, { decision: { value: "approve" } });
  await recordAs(db, prepared.challengeId, SCREENER);

  const authority = await authorityOf(db);
  expect(authority.humanAuthority.reviews.map((review) => [review.unitId, review.gate])).toEqual([["intent", "screening"]]);
  expect(authority.evidence.map((item) => [item.gate, item.result, item.reviewerId])).toEqual([["screening", "pass", "rev-screener"]]);
 });

 test("a consumed challenge is refused and writes no second decision", async () => {
  const db = await commissioned();
  const items = THREE();
  await openRound(db, items);
  const prepared = await prepareAs(db, APPROVER_1, 1, { vector: items.map((item) => ({ shotId: item.shotId, decision: "approve" as const })) });
  await recordAs(db, prepared.challengeId, APPROVER_1, { liveBinding: liveOf(items) });
  const before = await snapshot(db);

  expect(await refusalOf(recordAs(db, prepared.challengeId, APPROVER_1, { liveBinding: liveOf(items) }))).toBe("challenge_consumed");
  expect(await snapshot(db)).toBe(before);
  expect((await loadStudioReviewState(db, ADDRESS)).versions[0]!.decisions).toHaveLength(3);
 });

 test("an expired challenge is refused and writes nothing", async () => {
  const db = await commissioned();
  await openProductionStage(db, "board", "board");
  const prepared = await prepareAs(db, APPROVER_1, 1, { decision: { value: "approve" } });
  const before = await snapshot(db);

  expect(await refusalOf(recordAs(db, prepared.challengeId, APPROVER_1, { clock: () => CLOCK_MS + 300_001 }))).toBe("challenge_expired");
  expect(await snapshot(db)).toBe(before);
  expect(await db.get(studioReviewConsumedPath(ACCOUNT, PRODUCTION, prepared.challengeId))).toBeNull();
 });

 test("a challenge of another actor is refused as not_found and writes nothing", async () => {
  const db = await commissioned();
  await openProductionStage(db, "board", "board");
  const prepared = await prepareAs(db, APPROVER_1, 1, { decision: { value: "approve" } });

  expect(await refusalOf(recordAs(db, prepared.challengeId, APPROVER_2))).toBe("not_found");
  expect(await db.get(studioReviewConsumedPath(ACCOUNT, PRODUCTION, prepared.challengeId))).toBeNull();
 });

 test("a verifier that rejects the assertion is refused as invalid_assertion and writes nothing", async () => {
  const db = await commissioned();
  await openProductionStage(db, "board", "board");
  const prepared = await prepareAs(db, APPROVER_1, 1, { decision: { value: "approve" } });
  const before = await snapshot(db);

  const refused = recordStudioDecision(db, ADDRESS, { challengeId: prepared.challengeId, actor: APPROVER_1, response: { challengeId: prepared.challengeId, credentialId: "credential-not-enrolled" } }, { verifier, clock });
  expect(await refusalOf(refused)).toBe("invalid_assertion");
  expect(await snapshot(db)).toBe(before);
  expect(await db.get(studioReviewConsumedPath(ACCOUNT, PRODUCTION, prepared.challengeId))).toBeNull();
  expect((await loadStudioReviewState(db, ADDRESS)).versions[0]!.decisions).toEqual([]);
 });

 test("an item made non-current between prepare and record refuses the whole assertion and writes nothing", async () => {
  const db = await commissioned();
  const items = THREE();
  await openRound(db, items);
  const prepared = await prepareAs(db, APPROVER_1, 1, { vector: items.map((item) => ({ shotId: item.shotId, decision: "approve" as const })) });
  await openRound(db, [roundItem("SH03", "2")]);
  const before = await snapshot(db);

  expect(await refusalOf(recordAs(db, prepared.challengeId, APPROVER_1, { liveBinding: liveOf(items) }))).toBe("version_superseded");
  expect(await snapshot(db)).toBe(before);
  const state = await loadStudioReviewState(db, ADDRESS);
  expect(state.versions[0]!.decisions).toEqual([]);
  expect(await db.get(studioReviewConsumedPath(ACCOUNT, PRODUCTION, prepared.challengeId))).toBeNull();
 });

 test("a live binding unequal to an item's refuses the assertion and writes nothing", async () => {
  const db = await commissioned();
  const items = THREE();
  await openRound(db, items);
  const prepared = await prepareAs(db, APPROVER_1, 1, { vector: items.map((item) => ({ shotId: item.shotId, decision: "approve" as const })) });
  const moved = new Map(liveOf(items));
  moved.set("still|shot:SH02", { ...items[1]!.binding, inputDigest: studioDigest("the still's inputs moved") });
  const before = await snapshot(db);

  expect(await refusalOf(recordAs(db, prepared.challengeId, APPROVER_1, { liveBinding: moved }))).toBe("binding_moved");
  expect(await snapshot(db)).toBe(before);
  expect((await loadStudioReviewState(db, ADDRESS)).versions[0]!.decisions).toEqual([]);
 });

 test("a reject without a reason is refused at prepare, both as a single decision and inside a vector", async () => {
  const db = await commissioned();
  await openProductionStage(db, "board", "board");
  expect(await refusalOf(prepareAs(db, APPROVER_1, 1, { decision: { value: "reject" } }))).toBe("invalid_payload");

  const items = THREE();
  await openRound(db, items);
  expect(await refusalOf(prepareAs(db, APPROVER_1, 2, { vector: [{ shotId: "SH01", decision: "reject" }, { shotId: "SH02", decision: "approve" }, { shotId: "SH03", decision: "approve" }] }))).toBe(
   "invalid_payload",
  );
 });

 test("a vector that does not name exactly the round's items is refused at prepare", async () => {
  const db = await commissioned();
  await openRound(db, THREE());

  expect(await refusalOf(prepareAs(db, APPROVER_1, 1, { vector: [{ shotId: "SH01", decision: "approve" }, { shotId: "SH02", decision: "approve" }] }))).toBe("invalid_payload");
  expect(
   await refusalOf(
    prepareAs(db, APPROVER_1, 1, {
     vector: [
      { shotId: "SH01", decision: "approve" },
      { shotId: "SH02", decision: "approve" },
      { shotId: "SH03", decision: "approve" },
      { shotId: "SH04", decision: "approve" },
     ],
    }),
   ),
  ).toBe("invalid_payload");
 });

 test("an outcome on a non-escalation version, and a decision on an escalation, are refused at prepare", async () => {
  const db = await commissioned();
  await openProductionStage(db, "board", "board");
  expect(await refusalOf(prepareAs(db, APPROVER_1, 1, { outcome: { kind: "stop_shot" } }))).toBe("invalid_payload");

  await openStudioReviewVersion(
   db,
   ADDRESS,
   { stage: "escalation", subject: { kind: "shot", shotId: "SH01" }, binding: singleBinding("escalation SH01"), eligibleReviewersByRole: REVIEWERS, viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: (await productionOf(db)).revision },
   { clock },
  );
  expect(await refusalOf(prepareAs(db, APPROVER_1, 2, { decision: { value: "approve" } }))).toBe("invalid_payload");
 });

 test("a decision on a version superseded for its shot is refused at prepare", async () => {
  const db = await commissioned();
  await openRound(db, THREE());
  await openRound(db, [roundItem("SH03", "2")]);

  expect(
   await refusalOf(
    prepareAs(db, APPROVER_1, 1, {
     vector: [
      { shotId: "SH01", decision: "approve" },
      { shotId: "SH02", decision: "approve" },
      { shotId: "SH03", decision: "approve" },
     ],
    }),
   ),
  ).toBe("version_superseded");
 });

 test("Escalation: the record carries the outcome and no decision value; the challenge payload is the outcome; no human evidence results", async () => {
  const db = await commissioned();
  await openStudioReviewVersion(
   db,
   ADDRESS,
   { stage: "escalation", subject: { kind: "shot", shotId: "SH01" }, binding: singleBinding("escalation SH01"), eligibleReviewersByRole: REVIEWERS, viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: (await productionOf(db)).revision },
   { clock },
  );

  const prepared = await prepareAs(db, APPROVER_1, 1, { outcome: { kind: "amend_contract" } });
  expect(prepared.challenge.outcome).toEqual({ kind: "amend_contract" });
  expect(prepared.challenge.decision).toBeUndefined();
  const [decision] = await recordAs(db, prepared.challengeId, APPROVER_1);

  expect(decision!.stage).toBe("escalation");
  expect(decision!.outcome).toEqual({ kind: "amend_contract" });
  expect(decision!.decision).toBeUndefined();
  expect(decision!.reason).toBeUndefined();
  const authority = await authorityOf(db);
  expect(authority.humanAuthority.reviews).toEqual([]);
  expect(authority.evidence).toEqual([]);
 });

 test("a membership revoked after a decision leaves that decision's evidence; later decisions record the later snapshot version", async () => {
  const db = await commissioned();
  await openProductionStage(db, "board", "board");
  const first = await prepareAs(db, APPROVER_1, 1, { decision: { value: "approve" } });
  await recordAs(db, first.challengeId, APPROVER_1);

  const v1 = await readStudioPolicy(db, ADDRESS);
  const v2 = {
   ...structuredClone(v1),
   version: 2,
   memberships: v1.memberships.map((membership) =>
    membership.role === "approver" && membership.principal.kind === "person" && membership.principal.accountId === "rev-approver-1" ? { ...membership, revokedAt: AT } : membership,
   ),
  };
  await amendStudioPolicy(db, { accountId: ACCOUNT, productionId: PRODUCTION, expectedVersion: 1, policy: v2 }, { clock });

  expect(await refusalOf(prepareAs(db, APPROVER_1, 1, { decision: { value: "approve" } }))).toBe("not_found");
  const second = await prepareAs(db, APPROVER_2, 1, { decision: { value: "approve" } });
  await recordAs(db, second.challengeId, APPROVER_2);

  const authority = await authorityOf(db);
  // Evidence carries the review version's policy token (decision 2). Each decision keeps the snapshot it was recorded under.
  const evidence = Object.fromEntries(authority.evidence.map((item) => [item.reviewerId, item.policyVersion]));
  expect(evidence).toEqual({ "rev-approver-1": "1", "rev-approver-2": "1" });
  const decisions = (await loadStudioReviewState(db, ADDRESS)).versions[0]!.decisions;
  expect(decisions.map((decision) => decision.policySnapshotVersion)).toEqual([1, 2]);
 });

 test("human authority reads review records and the policy only: after a decision it is the same under a different release value, or none", async () => {
  const db = await commissioned();
  await openProductionStage(db, "board", "board");
  const prepared = await prepareAs(db, APPROVER_1, 1, { decision: { value: "approve" } });
  await recordAs(db, prepared.challengeId, APPROVER_1);
  const before = await authorityOf(db);
  expect(before.evidence).toHaveLength(1);

  for (const release of [f1Release(), gateReleaseFor("a different engine release"), null]) {
   await loadStudioBindingState(db, ADDRESS, release);
   expect(await authorityOf(db)).toEqual(before);
  }
 });
});

/** A second production of the same account, with its own policy, for the namespace tests (decision 5). */
const OTHER = "review-decisions-other";
function otherPolicy(): StudioPolicySnapshot {
 const scoped = (role: "owner" | "approver" | "screener", accountId: string) => ({ schemaVersion: 1, scope: "production", scopeId: OTHER, principal: person(accountId), role, grantedBy: SYSTEM, grantedAt: AT });
 const checked = validateStudioPolicySnapshot({
  ...structuredClone(f1Policy()),
  productionId: OTHER,
  memberships: [scoped("owner", "rev-owner"), scoped("approver", "rev-approver-1"), scoped("approver", "rev-approver-2"), scoped("screener", "rev-screener")],
 });
 if (!checked.valid) throw new Error(`other policy does not validate: ${JSON.stringify(checked.failures)}`);
 return checked.value;
}

describe("review decisions: namespaces, expiry, older rounds and the live fence (decisions 5 to 8)", () => {
 test("a challenge id names its production: the same review in another production has another id, and a response for one is refused by the other", async () => {
  const db = await commissioned();
  await commissionStudioProduction(db, { accountId: ACCOUNT, productionId: OTHER, budgetLimitMicros: 5_000_000, policy: otherPolicy() }, { clock });
  const otherAddress = { accountId: ACCOUNT, productionId: OTHER };
  const opening = { stage: "board" as const, subject: { kind: "production" as const }, binding: singleBinding("board"), eligibleReviewersByRole: REVIEWERS, viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: 0 };
  await openStudioReviewVersion(db, ADDRESS, opening, { clock });
  await openStudioReviewVersion(db, otherAddress, opening, { clock });
  const here = await prepareAs(db, APPROVER_1, 1, { decision: { value: "approve" } });
  const there = await prepareStudioDecision(db, otherAddress, { actor: APPROVER_1, version: 1, decision: { value: "approve" } }, { clock });
  expect(there.challengeId).not.toBe(here.challengeId);
  expect(await refusalOf(recordStudioDecision(db, otherAddress, { challengeId: here.challengeId, actor: APPROVER_1, response: assertion(here.challengeId) }, { verifier, clock }))).toBe("not_found");
  expect(await refusalOf(recordStudioDecision(db, ADDRESS, { challengeId: there.challengeId, actor: APPROVER_1, response: assertion(there.challengeId) }, { verifier, clock }))).toBe("not_found");
 });

 test("a challenge that expires while the verifier runs is refused by the transaction's own clock, and writes nothing", async () => {
  const db = await commissioned();
  await openProductionStage(db, "board", "board");
  const prepared = await prepareAs(db, APPROVER_1, 1, { decision: { value: "approve" } });
  let now = CLOCK_MS;
  const slow: StudioAssertionVerifier = {
   verify: async (input) => {
    now = CLOCK_MS + 300_001;
    return verifier.verify(input);
   },
  };
  const before = await snapshot(db);
  expect(await refusalOf(recordStudioDecision(db, ADDRESS, { challengeId: prepared.challengeId, actor: APPROVER_1, response: assertion(prepared.challengeId) }, { verifier: slow, clock: () => now }))).toBe("challenge_expired");
  expect(await snapshot(db)).toBe(before);
  expect(await db.get(studioReviewConsumedPath(ACCOUNT, PRODUCTION, prepared.challengeId))).toBeNull();
  expect(await refusalOf(recordStudioDecision(db, ADDRESS, { challengeId: prepared.challengeId, actor: APPROVER_1, response: assertion(prepared.challengeId) }, { verifier, clock: () => CLOCK_MS + 300_000 }))).toBe("challenge_expired");
 });

 test("a challenge consumed inside its lifetime carries the transaction's own time, not the time the verifier began", async () => {
  const db = await commissioned();
  await openProductionStage(db, "board", "board");
  const prepared = await prepareAs(db, APPROVER_1, 1, { decision: { value: "approve" } });
  let now = CLOCK_MS;
  const later: StudioAssertionVerifier = {
   verify: async (input) => {
    now = CLOCK_MS + 299_999;
    return verifier.verify(input);
   },
  };
  const [decision] = await recordStudioDecision(db, ADDRESS, { challengeId: prepared.challengeId, actor: APPROVER_1, response: assertion(prepared.challengeId) }, { verifier: later, clock: () => now });
  expect(decision!.createdAt).toBe(new Date(CLOCK_MS + 299_999).toISOString());
  const consumed = await db.get<{ consumedAt: string }>(studioReviewConsumedPath(ACCOUNT, PRODUCTION, prepared.challengeId));
  expect(consumed?.consumedAt).toBe(new Date(CLOCK_MS + 299_999).toISOString());
 });

 test("a vector naming only the items still current for an older round decides them; a superseded item is still refused", async () => {
  const db = await commissioned();
  await openRound(db, [roundItem("SH01"), roundItem("SH02")]);
  await openRound(db, [roundItem("SH02", "2")]);
  const prepared = await prepareAs(db, APPROVER_1, 1, { vector: [{ shotId: "SH01", decision: "approve" }] });
  const decisions = await recordAs(db, prepared.challengeId, APPROVER_1, { liveBinding: liveOf([roundItem("SH01")]) });
  expect(decisions.map((decision) => decision.subject)).toEqual([{ kind: "shot", shotId: "SH01" }]);
  expect(await refusalOf(prepareAs(db, APPROVER_1, 1, { vector: [{ shotId: "SH01", decision: "approve" }, { shotId: "SH02", decision: "approve" }] }))).toBe("version_superseded");
 });

 test("an artifact written while the verifier is awaited refuses the decision, and nothing is written", async () => {
  const db = await commissioned();
  await openRound(db, THREE());
  const prepared = await prepareAs(db, APPROVER_1, 1, { vector: THREE().map((item) => ({ shotId: item.shotId, decision: "approve" as const })) });
  const live: StudioLiveReview = { bindings: Object.fromEntries(liveOf(THREE())), artifactFence: await studioLiveFence(db, ADDRESS, 1) };
  const writing: StudioAssertionVerifier = {
   verify: async (input) => {
    await writeStudioArtifact(db, { lineage: { from: "human_input" },
     accountId: ACCOUNT,
     productionId: PRODUCTION,
     artifactId: "brief",
     type: "brief",
     baseRevision: null,
     content: { schemaVersion: 1, title: "Moved", purpose: "A write while verification runs.", subject: "A room.", reason: "Decision 8.", decision: "Refuse the stale decision.", scope: "One shot.", form: "film", story: "scripted fiction", container: "standalone" },
     author: OWNER,
     origin: "human_edit",
     summary: "Moves the artifact fence",
    }, { clock });
    return verifier.verify(input);
   },
  };
  const before = await snapshot(db);
  expect(await refusalOf(recordStudioDecision(db, ADDRESS, { challengeId: prepared.challengeId, actor: APPROVER_1, response: assertion(prepared.challengeId) }, { verifier: writing, clock, live }))).toBe("binding_moved");
  expect(await snapshot(db)).toBe(before);
  expect(await db.get(studioReviewConsumedPath(ACCOUNT, PRODUCTION, prepared.challengeId))).toBeNull();
 });
});

describe("review decision companion writes", () => {
 const companionPath = `${hostedProductionPath(ACCOUNT, PRODUCTION)}/testCompanions/current`;
 const createdPath = `${hostedProductionPath(ACCOUNT, PRODUCTION)}/testCompanions/created`;

 test("validated decisions and companion records commit together after read-only preparation", async () => {
  const db = await commissioned();
  await openProductionStage(db, "board", "board");
  await db.transaction(async (tx) => { tx.set(companionPath, { state: "current" }); });
  const prepared = await prepareAs(db, APPROVER_1, 1, { decision: { value: "reject", reason: "Revise the framing." } });
  const decisions = await recordStudioDecision(db, ADDRESS, {
   challengeId: prepared.challengeId, actor: APPROVER_1, response: assertion(prepared.challengeId),
  }, {
   verifier, clock,
   prepareWrites: async (reader, validated) => {
    expect("set" in reader || "create" in reader || "delete" in reader || "transaction" in reader).toBe(false);
    expect(await reader.get(companionPath)).toEqual({ state: "current" });
    expect(await reader.get(studioReviewConsumedPath(ACCOUNT, PRODUCTION, prepared.challengeId))).toBeNull();
    expect(validated[0]).toMatchObject({ decision: "reject", actor: APPROVER_1, credentialId: CREDENTIAL, challengeId: prepared.challengeId });
    return [
     { path: companionPath, value: { state: "sent_back", decisionId: validated[0]!.id }, create: false },
     { path: createdPath, value: { decisionId: validated[0]!.id }, create: true },
    ];
   },
  });
  expect(await db.get(companionPath)).toEqual({ state: "sent_back", decisionId: decisions[0]!.id });
  expect(await db.get(createdPath)).toEqual({ decisionId: decisions[0]!.id });
  expect(await db.get(studioReviewDecisionPath(ACCOUNT, PRODUCTION, decisions[0]!.id))).toEqual(decisions[0]);
  expect(await db.get(studioReviewConsumedPath(ACCOUNT, PRODUCTION, prepared.challengeId))).toMatchObject({ decisionIds: [decisions[0]!.id] });
  expect((await loadStudioReviewState(db, ADDRESS)).versions[0]!.decisions).toEqual(decisions);
 });

 test.each(["assertion", "guard"] as const)("a refused %s never prepares companion writes", async (failure) => {
  const db = await commissioned();
  await openProductionStage(db, "board", "board");
  const prepared = await prepareAs(db, APPROVER_1, 1, { decision: { value: "approve" } });
  const before = await loadStudioReviewState(db, ADDRESS);
  let preparedWrites = false;
  const attempt = recordStudioDecision(db, ADDRESS, {
   challengeId: prepared.challengeId, actor: APPROVER_1, response: failure === "assertion" ? {} : assertion(prepared.challengeId),
  }, {
   verifier, clock,
   guard: async () => { if (failure === "guard") throw new Error("guard refused"); },
   prepareWrites: async () => {
    preparedWrites = true;
    return [{ path: companionPath, value: { state: "sent_back" }, create: false }];
   },
  });
  await expect(attempt).rejects.toThrow(failure === "assertion" ? "passkey assertion rejected" : "guard refused");
  expect(preparedWrites).toBe(false);
  expect(await loadStudioReviewState(db, ADDRESS)).toEqual(before);
  expect(await db.get(studioReviewConsumedPath(ACCOUNT, PRODUCTION, prepared.challengeId))).toBeNull();
  expect(await db.get(companionPath)).toBeNull();
 });

 test.each(["preparation", "write"] as const)("a companion %s failure rolls back the decision and consumption", async (failure) => {
  const db = await commissioned();
  await openProductionStage(db, "board", "board");
  await db.transaction(async (tx) => { tx.set(createdPath, { existing: true }); });
  const prepared = await prepareAs(db, APPROVER_1, 1, { decision: { value: "approve" } });
  const before = await loadStudioReviewState(db, ADDRESS);
  await expect(recordStudioDecision(db, ADDRESS, {
   challengeId: prepared.challengeId, actor: APPROVER_1, response: assertion(prepared.challengeId),
  }, {
   verifier, clock,
   prepareWrites: async () => {
    if (failure === "preparation") throw new Error("companion changed");
    return [
     { path: companionPath, value: { state: "sent_back" }, create: false },
     { path: createdPath, value: { existing: false }, create: true },
    ];
   },
  })).rejects.toThrow(failure === "preparation" ? "companion changed" : "document already exists");
  expect(await loadStudioReviewState(db, ADDRESS)).toEqual(before);
  expect(await db.get(studioReviewConsumedPath(ACCOUNT, PRODUCTION, prepared.challengeId))).toBeNull();
  expect(await db.get(companionPath)).toBeNull();
  expect(await db.get(createdPath)).toEqual({ existing: true });
 });

 test.each(["consumed", "decision", "version", "head", "extra"] as const)("a companion cannot overwrite the %s write", async (collision) => {
  const db = await commissioned();
  await openProductionStage(db, "board", "board");
  const prepared = await prepareAs(db, APPROVER_1, 1, { decision: { value: "approve" } });
  const before = await loadStudioReviewState(db, ADDRESS);
  await expect(recordStudioDecision(db, ADDRESS, {
   challengeId: prepared.challengeId, actor: APPROVER_1, response: assertion(prepared.challengeId),
  }, {
   verifier, clock,
   prepareWrites: async (_reader, decisions) => {
    const paths = {
     consumed: studioReviewConsumedPath(ACCOUNT, PRODUCTION, prepared.challengeId),
     decision: studioReviewDecisionPath(ACCOUNT, PRODUCTION, decisions[0]!.id),
     version: studioReviewVersionStatePath(ACCOUNT, PRODUCTION, 1),
     head: studioReviewHeadPath(ACCOUNT, PRODUCTION),
     extra: companionPath,
    };
    const write = { path: paths[collision], value: { replaced: true }, create: false };
    return collision === "extra" ? [write, { ...write, create: true }] : [write];
   },
  })).rejects.toThrow("repeat a document path");
  expect(await loadStudioReviewState(db, ADDRESS)).toEqual(before);
  expect(await db.get(studioReviewConsumedPath(ACCOUNT, PRODUCTION, prepared.challengeId))).toBeNull();
  expect(await db.get(companionPath)).toBeNull();
 });

 test.each(["documents", "bytes"] as const)("the %s budget includes built-in and companion writes together", async (limit) => {
  const db = await commissioned();
  await openProductionStage(db, "board", "board");
  const prepared = await prepareAs(db, APPROVER_1, 1, { decision: { value: "approve" } });
  const before = await loadStudioReviewState(db, ADDRESS);
  await expect(recordStudioDecision(db, ADDRESS, {
   challengeId: prepared.challengeId, actor: APPROVER_1, response: assertion(prepared.challengeId),
  }, {
   verifier, clock,
   prepareWrites: async () => limit === "documents"
    ? Array.from({ length: 61 }, (_, index) => ({ path: `${companionPath}-${index}`, value: { index }, create: true }))
    : [{ path: companionPath, value: { text: "x".repeat(4 * 1024 * 1024) }, create: false }],
  })).rejects.toThrow("budget");
  expect(await loadStudioReviewState(db, ADDRESS)).toEqual(before);
  expect(await db.get(studioReviewConsumedPath(ACCOUNT, PRODUCTION, prepared.challengeId))).toBeNull();
  expect(await db.get(companionPath)).toBeNull();
  expect(await db.get(`${companionPath}-0`)).toBeNull();
 });
});
