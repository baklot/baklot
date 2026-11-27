import { describe, expect, test } from "bun:test";
import type { Principal } from "../../../core/src/studio/common.ts";
import { validateStudioPolicySnapshot, type StudioPolicySnapshot } from "../../../core/src/studio/policy.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, type Production, type StateDatabase } from "../../src/hosted/production-state.ts";
import { canonicalStateJson } from "../../src/hosted/state-values.ts";
import { studioDigest, studioHeadPath } from "../../src/hosted/studio/contract.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { loadStudioReviewState, openStudioReviewVersion, studioCurrentVersion, StudioDecisionRefused, type OpenStudioReviewInput, type StudioRoundItem } from "../../src/hosted/studio/review.ts";
import { F1_PRODUCTION_ID, f1Policy } from "./fixtures/synthetic-production.ts";

/**
 * Review records (S1; L23 to L25 at open). Built on commission (production-can-change.test.ts) with a policy variant that
 * holds the people these tests decide as: f1Policy has no owner, no person screener and one approver, so reviewPolicy()
 * replaces its memberships and keeps every gate record. Test-only; nothing under packages/*\/src reads this file.
 */

const ACCOUNT = "review-records-account";
const PRODUCTION = F1_PRODUCTION_ID;
const ADDRESS = { accountId: ACCOUNT, productionId: PRODUCTION };
const CLOCK_MS = Date.UTC(2026, 10, 12, 9, 0, 0);
const clock = () => CLOCK_MS;
const AT = "2026-11-11T00:00:00.000Z";
const SYSTEM = { kind: "system", component: "review-fixture" } as const;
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

/** f1Policy with the memberships the review tests need. Every gate record is f1Policy's. */
function reviewPolicy(): StudioPolicySnapshot {
 const memberships = [
  member("owner", "rev-owner"),
  member("approver", "rev-approver-1"),
  member("approver", "rev-approver-2"),
  member("screener", "rev-screener"),
  member("screener", "rev-approver-2"),
 ];
 const checked = validateStudioPolicySnapshot({ ...structuredClone(f1Policy()), memberships });
 if (!checked.valid) throw new Error(`review policy does not validate: ${JSON.stringify(checked.failures)}`);
 return checked.value;
}

const REVIEWERS: OpenStudioReviewInput["eligibleReviewersByRole"] = {
 owner: [person("rev-owner")],
 approver: [person("rev-approver-1"), person("rev-approver-2")],
};

const GATE_DIGESTS = {
 rubricDigest: studioDigest("rubric"),
 configDigest: studioDigest("config"),
 controlDigest: studioDigest("control"),
 implementationDigest: studioDigest("implementation"),
};

/** One shot of a round of stills. Its binding is the still gate's binding for the shot's still at `revision`. */
type StillItem = Extract<StudioRoundItem, { readonly canonRefsDigest: string }>;
function roundItem(shotId: string, revision = "1"): StillItem {
 const binding = { artifactDigest: studioDigest({ still: shotId, revision }), inputDigest: studioDigest({ input: shotId, revision }), ...GATE_DIGESTS };
 return {
  shotId,
  stillDigest: binding.artifactDigest,
  contractDigest: studioDigest({ contract: shotId }),
  canonRefsDigest: studioDigest({ canon: shotId }),
  binding,
 };
}

/** The round binding of items: the digest of the sorted four-tuples and of the sorted item bindings (L24). */
function roundBinding(items: readonly StillItem[]) {
 const sorted = [...items].sort((a, b) => (a.shotId < b.shotId ? -1 : a.shotId > b.shotId ? 1 : 0));
 return {
  artifactDigest: studioDigest(sorted.map(({ shotId, stillDigest, contractDigest, canonRefsDigest }) => ({ shotId, stillDigest, contractDigest, canonRefsDigest }))),
  inputDigest: studioDigest(sorted.map((item) => item.binding)),
  ...GATE_DIGESTS,
 };
}

/** One shot of a take round: the take's media digest, the contract, the approved still it was made from, and the review gate's binding. */
function takeItem(shotId: string, revision = "1"): StudioRoundItem {
 const binding = { artifactDigest: studioDigest({ take: shotId, revision }), inputDigest: studioDigest({ input: shotId, revision }), ...GATE_DIGESTS };
 return { shotId, takeDigest: binding.artifactDigest, contractDigest: studioDigest({ contract: shotId }), stillDigest: studioDigest({ still: shotId }), binding };
}

function takeRoundBinding(items: readonly StudioRoundItem[]) {
 const sorted = [...items].sort((a, b) => (a.shotId < b.shotId ? -1 : a.shotId > b.shotId ? 1 : 0));
 return {
  artifactDigest: studioDigest(sorted.map((item) => ("takeDigest" in item ? { shotId: item.shotId, takeDigest: item.takeDigest, contractDigest: item.contractDigest, stillDigest: item.stillDigest } : null))),
  inputDigest: studioDigest(sorted.map((item) => item.binding)),
  ...GATE_DIGESTS,
 };
}

function singleBinding(label: string) {
 return { artifactDigest: studioDigest({ subject: label }), inputDigest: studioDigest({ input: label }), ...GATE_DIGESTS };
}

async function commissioned(): Promise<StateDatabase> {
 const db = new MemoryStateDatabase();
 await commissionStudioProduction(db, { accountId: ACCOUNT, productionId: PRODUCTION, budgetLimitMicros: 5_000_000, policy: reviewPolicy() }, { clock });
 return db;
}

/**
 * A controller head and a pending action, planted so the byte-identity checks have something to compare. No plan exists
 * on a commissioned production, so the head is a fixture value; review writes never read it.
 */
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

async function openRound(db: StateDatabase, items: readonly StillItem[], binding = roundBinding(items)) {
 return openStudioReviewVersion(
  db,
  ADDRESS,
  { stage: "still", round: items, binding, eligibleReviewersByRole: REVIEWERS, viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: (await productionOf(db)).revision },
  { clock },
 );
}

async function refusalOf(attempt: Promise<unknown>): Promise<string> {
 try {
  await attempt;
 } catch (error) {
  if (error instanceof StudioDecisionRefused) return error.code;
  throw error;
 }
 throw new Error("expected a refusal");
}

describe("review records: versions, currency and the round digest (S1, L23 to L25)", () => {
 test("a take round opens over take items: its artifact digest is the digest of the sorted take tuples, and it is current under each shot's take subject", async () => {
  const db = await commissioned();
  await plantControllerState(db);
  const items = [takeItem("SH01"), takeItem("SH02")];
  const before = await snapshot(db);
  const version = await openStudioReviewVersion(db, ADDRESS, {
   stage: "take", round: items, binding: takeRoundBinding(items), eligibleReviewersByRole: REVIEWERS,
   viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: (await productionOf(db)).revision,
  }, { clock });
  expect(version.stage).toBe("take");
  expect(version.round!.items.map((item) => item.shotId)).toEqual(["SH01", "SH02"]);
  const state = await loadStudioReviewState(db, ADDRESS);
  expect(state.head?.current).toEqual({ "take|shot:SH01": 1, "take|shot:SH02": 1 });
  expect(await snapshot(db)).toBe(before);
 });

 test("a take round refuses still items, and a round of stills refuses take items, writing nothing", async () => {
  const db = await commissioned();
  const stills = [roundItem("SH01")];
  const takes = [takeItem("SH01")];
  const before = await snapshot(db);
  const open = (stage: "take" | "still", round: readonly StudioRoundItem[], binding: ReturnType<typeof roundBinding>) => openStudioReviewVersion(db, ADDRESS, {
   stage, round, binding, eligibleReviewersByRole: REVIEWERS, viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: 0,
  }, { clock });
  expect(await refusalOf(open("take", stills, roundBinding(stills)))).toBe("invalid_payload");
  expect(await refusalOf(open("still", takes, takeRoundBinding(takes)))).toBe("invalid_payload");
  expect(await snapshot(db)).toBe(before);
  expect((await loadStudioReviewState(db, ADDRESS)).head).toBeNull();
 });

 test("a take version that is not a round is refused", async () => {
  const db = await commissioned();
  expect(await refusalOf(openStudioReviewVersion(db, ADDRESS, {
   stage: "take", subject: { kind: "shot", shotId: "SH01" }, binding: singleBinding("take"), eligibleReviewersByRole: REVIEWERS,
   viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: 0,
  }, { clock }))).toBe("invalid_payload");
  expect((await loadStudioReviewState(db, ADDRESS)).head).toBeNull();
 });

 test("a round of three shots is one version whose artifact digest is the digest of the sorted four-tuples; the production document, controller head and actions are byte-identical before and after", async () => {
  const db = await commissioned();
  await plantControllerState(db);
  const items = [roundItem("SH01"), roundItem("SH02"), roundItem("SH03")];
  const before = await snapshot(db);

  const version = await openRound(db, items);

  expect(version.version).toBe(1);
  expect(version.round!.items.map((item) => item.shotId)).toEqual(["SH01", "SH02", "SH03"]);
  expect(version.binding.artifactDigest).toBe(
   studioDigest(items.map(({ shotId, stillDigest, contractDigest, canonRefsDigest }) => ({ shotId, stillDigest, contractDigest, canonRefsDigest }))),
  );
  const state = await loadStudioReviewState(db, ADDRESS);
  expect(state.versions).toHaveLength(1);
  expect(state.head).toMatchObject({ sequence: 1, nextVersion: 2 });
  expect(await snapshot(db)).toBe(before);
 });

 test("a round whose binding.artifactDigest is not the digest of its sorted items is refused and writes nothing", async () => {
  const db = await commissioned();
  await plantControllerState(db);
  const items = [roundItem("SH01"), roundItem("SH02")];
  const before = await snapshot(db);

  expect(await refusalOf(openRound(db, items, { ...roundBinding(items), artifactDigest: studioDigest("another round") }))).toBe("invalid_payload");

  expect(await snapshot(db)).toBe(before);
  expect((await loadStudioReviewState(db, ADDRESS)).head).toBeNull();
 });

 test("a round whose item rubric digest differs from the round's is refused and writes nothing", async () => {
  const db = await commissioned();
  const odd = { ...roundItem("SH02"), binding: { ...roundItem("SH02").binding, rubricDigest: studioDigest("other rubric") } };
  const items = [roundItem("SH01"), odd];

  expect(await refusalOf(openRound(db, items, roundBinding(items)))).toBe("invalid_payload");
  expect((await loadStudioReviewState(db, ADDRESS)).head).toBeNull();
 });

 test("a round whose items are out of shot order is refused by the mirror and writes nothing", async () => {
  const db = await commissioned();
  const items = [roundItem("SH02"), roundItem("SH01")];

  expect(await refusalOf(openRound(db, items))).toBe("invalid_payload");
  expect((await loadStudioReviewState(db, ADDRESS)).head).toBeNull();
 });

 test("a later round naming other shots supersedes nothing: each shot keeps the version that names it", async () => {
  const db = await commissioned();
  await openRound(db, [roundItem("SH01"), roundItem("SH02"), roundItem("SH03")]);
  await openRound(db, [roundItem("SH03", "2")]);

  const state = await loadStudioReviewState(db, ADDRESS);

  expect(state.head!.current).toEqual({ "still|shot:SH01": 1, "still|shot:SH02": 1, "still|shot:SH03": 2 });
  expect(studioCurrentVersion(state, "still", { kind: "shot", shotId: "SH01" })!.version.version).toBe(1);
  expect(studioCurrentVersion(state, "still", { kind: "shot", shotId: "SH03" })!.version.version).toBe(2);
  expect(state.versions.map((record) => record.version.version)).toEqual([1, 2]);
 });

 test("a production-level stage is current for the production, and an escalation for its shot alone", async () => {
  const db = await commissioned();
  const production = await productionOf(db);
  await openStudioReviewVersion(
   db,
   ADDRESS,
   { stage: "board", subject: { kind: "production" }, binding: singleBinding("board"), eligibleReviewersByRole: REVIEWERS, viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: production.revision },
   { clock },
  );
  await openStudioReviewVersion(
   db,
   ADDRESS,
   { stage: "escalation", subject: { kind: "shot", shotId: "SH01" }, binding: singleBinding("escalation SH01"), eligibleReviewersByRole: REVIEWERS, viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: production.revision },
   { clock },
  );

  const state = await loadStudioReviewState(db, ADDRESS);

  expect(state.head!.current).toEqual({ "board|production": 1, "escalation|shot:SH01": 2 });
  expect(studioCurrentVersion(state, "still", { kind: "shot", shotId: "SH01" })).toBeNull();
  expect(studioCurrentVersion(state, "escalation", { kind: "shot", shotId: "SH01" })!.version.version).toBe(2);
 });

 test("a still version without a round is for one shot: a production subject is refused and writes nothing", async () => {
  const db = await commissioned();
  const production = await productionOf(db);

  expect(
   await refusalOf(
    openStudioReviewVersion(
     db,
     ADDRESS,
     { stage: "still", subject: { kind: "production" }, binding: singleBinding("still"), eligibleReviewersByRole: REVIEWERS, viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: production.revision },
     { clock },
    ),
   ),
  ).toBe("invalid_payload");
  expect((await loadStudioReviewState(db, ADDRESS)).head).toBeNull();
 });

 test("a version opened at a revision above the production's is refused", async () => {
  const db = await commissioned();
  const production = await productionOf(db);

  expect(
   await refusalOf(
    openStudioReviewVersion(
     db,
     ADDRESS,
     { stage: "board", subject: { kind: "production" }, binding: singleBinding("board"), eligibleReviewersByRole: REVIEWERS, viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: production.revision + 1 },
     { clock },
    ),
   ),
  ).toBe("invalid_payload");
 });
});
