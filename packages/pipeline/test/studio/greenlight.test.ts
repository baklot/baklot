import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { Principal } from "../../../core/src/studio/common.ts";
import type { StudioGateRelease } from "../../../core/src/studio/gate-release.ts";
import type { StudioReviewChallenge } from "../../../core/src/studio/review.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedAccountKey, hostedProductionPath, ProductionRepository, type Json, type StateDatabase } from "../../src/hosted/production-state.ts";
import { canonicalStateJson } from "../../src/hosted/state-values.ts";
import { writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { type StudioAssertionVerifier, INTENT_UNIT, studioDigest, studioReviewChallengePath, studioReviewConsumedPath, type StudioPerson } from "../../src/hosted/studio/contract.ts";
import { enqueueStudioGateAction, finishStudioGateAction, gateStatusOf, loadStudioBindingState, readStudioProductionView, recompileStudioPlan, startStudioIntent } from "../../src/hosted/studio/controller.ts";
import { readStudioHead } from "../../src/hosted/studio/controller-core.ts";
import {
 prepareStudioGreenlight,
 readStudioGreenlightView,
 recordStudioGreenlight,
 StudioGreenlightRefused,
 studioWebAuthnChallenge,
 type PreparedStudioGreenlight,
} from "../../src/hosted/studio/greenlight.ts";
import { studioGateBinding } from "../../src/hosted/studio/graph.ts";
import { loadStudioReviewState, STUDIO_CHALLENGE_LIFETIME_MS } from "../../src/hosted/studio/review.ts";
import { seedStudioStarter, STUDIO_STARTER } from "../../src/hosted/studio/starter.ts";
import { gateReleaseFor } from "./fixtures/synthetic-production.ts";
import { fixtureCheckRun } from "./fixtures/check-run.ts";

/**
 * Phase D slice B9 (decisions L55 and L56). The greenlight is built over the starter (B1) and its real engine functions.
 * The executor and loop (B6) are not built, so the plan and board gate evidence is seeded through the engine's own gate
 * actions: enqueued, claimed and finished (gateEvidence below). Test-only.
 */

const ACCOUNT = "greenlight-account";
const PRODUCTION = "greenlight-production";
const ADDRESS = { accountId: ACCOUNT, productionId: PRODUCTION };
const CLOCK_MS = Date.UTC(2026, 10, 12, 9, 0, 0);
const clock = () => CLOCK_MS;
const SKEW_MS = 1_000;
const LEASE_MS = 60_000;
const OPTIONS = { clock, maxClockSkewMs: SKEW_MS };
const OWNER: StudioPerson = { kind: "person", accountId: ACCOUNT };
const STRANGER: Principal = { kind: "person", accountId: "greenlight-stranger" };
const CREDENTIAL = "credential-greenlight-known";
const release: StudioGateRelease = gateReleaseFor(PRODUCTION);

type Assertion = { readonly challenge: string; readonly credentialId: string; readonly userVerified: boolean };

/**
 * The test verifier (the passkey stand-in). It accepts only a response that names this challenge's WebAuthn form, user
 * verification, and a known credential. Anything else throws, which the review engine reports as invalid_assertion.
 */
const verifier: StudioAssertionVerifier = {
 async verify({ challenge, response }) {
  const assertion = response as unknown as Assertion;
  if (assertion.challenge !== studioWebAuthnChallenge(challenge as unknown as StudioReviewChallenge)) throw new Error("the assertion names another challenge");
  if (assertion.userVerified !== true) throw new Error("user verification was not performed");
  if (assertion.credentialId !== CREDENTIAL) throw new Error("the credential is not known");
  return { credentialId: assertion.credentialId };
 },
};

/** The response a browser returns for a prepared challenge, with overrides for the refusal tests. */
const assertionOf = (prepared: PreparedStudioGreenlight, overrides: Partial<Assertion> = {}): Json =>
 ({ challenge: prepared.webAuthnChallenge, credentialId: CREDENTIAL, userVerified: true, ...overrides }) as unknown as Json;

/** A started production: the starter seeded, its plan compiled, and intent started (the state B6 leaves at the board). */
async function started(): Promise<StateDatabase> {
 const db = new MemoryStateDatabase();
 await seedStudioStarter(db, ADDRESS, OWNER, { clock });
 const compiled = await recompileStudioPlan(db, ADDRESS, { clock });
 if (compiled.failures.length > 0) throw new Error(`the starter does not compile: ${JSON.stringify(compiled.failures)}`);
 await startStudioIntent(db, ADDRESS, { clock });
 return db;
}

/**
 * The B6 stand-in: one gate action through the engine's own entry points, enqueued, claimed and finished with a result. It
 * records evidence on the gate's live binding, as the loop would. Returns the evidence id.
 */
async function gateEvidence(db: StateDatabase, gate: "plan" | "board", authority: "instrument" | "agent", result: "pass" | "fail" = "pass"): Promise<string> {
 const enqueued = await enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate, authority }, { ...OPTIONS, release });
 const lease = await new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: SKEW_MS, clock }).claim(PRODUCTION, enqueued.action.id, enqueued.production.revision, "runner", `claim-${enqueued.action.id}`, LEASE_MS);
 if (lease === null) throw new Error(`${enqueued.action.id} could not be claimed`);
 const evidenceId = `ev-${enqueued.action.id}`;
 await finishStudioGateAction(db, ADDRESS, { lease, expectedRevision: enqueued.production.revision, outcome: { result, evidenceId, instrumentAvailable: true, detail: "greenlight fixture" } }, OPTIONS);
 return evidenceId;
}

/** Both gates' evidence on their live bindings: the plan with its instrument and agent results, and the board with its instrument. */
async function seedBothGates(db: StateDatabase): Promise<void> {
 await gateEvidence(db, "plan", "instrument");
 await gateEvidence(db, "plan", "agent");
 await gateEvidence(db, "board", "instrument");
}

/** The viewing digest of the current greenlight view, as the person's screen would carry it. */
async function viewDigestOf(db: StateDatabase): Promise<string> {
 const read = await readStudioGreenlightView(db, ADDRESS, release);
 if (!read.ok) throw new Error(`the greenlight view is not ready: ${JSON.stringify(read.reasons)}`);
 return read.digest;
}

/** A prepare by the given actor, over the view as it is now. */
async function prepare(db: StateDatabase, actor: Principal = OWNER, at: number = CLOCK_MS): Promise<PreparedStudioGreenlight> {
 return prepareStudioGreenlight(db, ADDRESS, { actor, release, viewingDigest: await viewDigestOf(db) }, { clock: () => at });
}

async function confirmedGreenlight(instrument: "plan-preflight" | "source-capture-citation-assessment") {
 const db = await started();
 const medium = "document";
 const entry = release.instruments[instrument]!;
 const manifestDigest = entry.controls.document ?? studioDigest("confirmed plan examples");
 const runId = "greenlight-confirmation-run";
 const checks = instrument === "plan-preflight" ? ["schema"] : [];
 const judge = instrument === "plan-preflight" ? null
  : { model: { provider: "openai", model: "reader" }, identity: null, instructionsDigest: studioDigest("reader instructions") };
 const run = fixtureCheckRun(instrument, medium, manifestDigest, runId, checks, judge);
 const runDigest = run.head.runDigest;
 const recordDigest = studioDigest({ schema: "studio-check-confirmation-v1", instrument, medium, manifestDigest, runId, runDigest, checks, judge });
 const callId = `check-call-${studioDigest({ instrument, runId })}`;
 const call = { format: "studio-check-call-v1", callId, call: "accept", instrument, medium, manifestDigest, runId, runDigest, checks, judge, recordDigest };
 const path = `studioChecks/${instrument}~${medium}/calls/${Buffer.from(callId).toString("base64url")}`;
 const armed: StudioGateRelease = {
  ...release, instruments: {
   ...release.instruments, [instrument]: {
    ...entry,
    controls: { ...entry.controls, document: manifestDigest }, armed: { document: { confirmation: { callId, recordDigest }, checks, judge } }
   }
  }
 };
 await db.transaction(async (tx) => { tx.set(path, call); for (const item of run.withCall(callId)) tx.set(item.path, item.value); });
 for (const [gate, authority] of [["plan", "instrument"], ...(judge === null ? [] : [["plan", "agent"]]), ["board", "instrument"]] as const) {
  const action = await enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate: gate as "plan" | "board", authority: authority as "instrument" | "agent" }, { ...OPTIONS, release: armed });
  const lease = await new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: SKEW_MS, clock }).claim(PRODUCTION, action.action.id, action.production.revision, "runner", `confirmed-${action.action.id}`, LEASE_MS);
  if (lease === null) throw new Error("missing claim");
  await finishStudioGateAction(db, ADDRESS, {
   lease, expectedRevision: action.production.revision,
   outcome: { result: "pass", evidenceId: action.action.id, instrumentAvailable: true, detail: "confirmed" }
  }, OPTIONS);
 }
 const shown = await readStudioGreenlightView(db, ADDRESS, armed);
 if (!shown.ok) throw new Error(shown.reasons.join("; "));
 const prepared = await prepareStudioGreenlight(db, ADDRESS, { actor: OWNER, release: armed, viewingDigest: shown.digest }, { clock });
 return { db, path, call, armed, prepared };
}

/**
 * The greenlight gate's status as the production view reads it (L98): the evaluation over the persisted run, with the human
 * decisions recorded on the live binding. No run entry is written for a human-only gate, and nothing is written here.
 */
async function greenlightStatus(db: StateDatabase): Promise<string | undefined> {
 const view = await readStudioProductionView(db, ADDRESS, release);
 if (view.evaluation === null) throw new Error("intent is not started");
 return gateStatusOf(view.evaluation.graph, INTENT_UNIT.id, "greenlight");
}

/** The production document, the controller head and the outstanding actions: what a greenlight must never move (L18). */
async function controllerSnapshot(db: StateDatabase): Promise<string> {
 return canonicalStateJson({
  production: await db.get(hostedProductionPath(ACCOUNT, PRODUCTION)),
  head: await readStudioHead(db, ADDRESS),
  actions: await db.listActions(hostedAccountKey(ACCOUNT), PRODUCTION),
 });
}

/** The controller snapshot and the review records, for a refusal that must write nothing at all. */
async function fullSnapshot(db: StateDatabase): Promise<string> {
 return canonicalStateJson({ controller: await controllerSnapshot(db), review: await loadStudioReviewState(db, ADDRESS) });
}

describe("greenlight prepare (L55)", () => {
 test("prepare before both gates have evidence refuses, and writes nothing", async () => {
  const db = await started();
  const before = await fullSnapshot(db);
  const attempt = prepareStudioGreenlight(db, ADDRESS, { actor: OWNER, release, viewingDigest: studioDigest("any view") }, { clock });
  await expect(attempt).rejects.toMatchObject({ code: "not_ready" });
  expect(await fullSnapshot(db)).toBe(before);
  // The plan has evidence; the board has none. Prepare still refuses, and names the board.
  await gateEvidence(db, "plan", "instrument");
  const withPlan = await fullSnapshot(db);
  const partial = await prepareStudioGreenlight(db, ADDRESS, { actor: OWNER, release, viewingDigest: studioDigest("any view") }, { clock }).catch((error: unknown) => error);
  expect(partial).toBeInstanceOf(StudioGreenlightRefused);
  expect((partial as StudioGreenlightRefused).reasons.join(" ")).toContain("board");
  expect(await fullSnapshot(db)).toBe(withPlan);
 });

 test("an unarmed optional agent does not hold greenlight after the plan and board instruments pass", async () => {
  const db = await started();
  await gateEvidence(db, "plan", "instrument");
  await gateEvidence(db, "board", "instrument");
  const view = await readStudioProductionView(db, ADDRESS, release);
  if (view.evaluation === null) throw new Error("intent is not started");
  expect(gateStatusOf(view.evaluation.graph, INTENT_UNIT.id, "plan")).toBe("passed");
  expect(await greenlightStatus(db)).toBe("pending");
  const prepared = await prepare(db);
  expect(prepared.challenge.stage).toBe("board");
  await recordStudioGreenlight(db, ADDRESS, { challengeId: prepared.challengeId, actor: OWNER, response: assertionOf(prepared) }, { verifier, release, clock });
  expect(await greenlightStatus(db)).toBe("passed");
 });

 test("a confirmed deciding agent still requires its own evidence on the live binding", async () => {
  const db = await started();
  const instrument = "source-capture-citation-assessment";
  const existing = release.instruments[instrument]!;
  const manifestDigest = existing.controls.document ?? studioDigest("read examples");
  const judge = { model: { provider: "openai", model: "reader" }, identity: null, instructionsDigest: studioDigest("read instructions") };
  const runId = "confirmed-run";
  const checks: string[] = [];
  const run = fixtureCheckRun(instrument, "document", manifestDigest, runId, checks, judge);
  const runDigest = run.head.runDigest;
  const recordDigest = studioDigest({ schema: "studio-check-confirmation-v1", instrument, medium: "document", manifestDigest, runId, runDigest, checks, judge });
  const callId = `check-call-${studioDigest("confirmed call")}`;
  const armed: StudioGateRelease = {
   ...release, instruments: {
    ...release.instruments, [instrument]: {
     ...existing,
     controls: { ...existing.controls, document: manifestDigest }, armed: { document: { confirmation: { callId, recordDigest }, checks, judge } }
    }
   }
  };
  await db.transaction(async (tx) => {
   tx.set(`studioChecks/${instrument}~document/calls/${Buffer.from(callId).toString("base64url")}`,
    { format: "studio-check-call-v1", callId, call: "accept", instrument, medium: "document", manifestDigest, runId, runDigest, checks, judge, recordDigest });
   for (const item of run.withCall(callId)) tx.set(item.path, item.value);
  });
  for (const gate of ["plan", "board"] as const) {
   const action = await enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate, authority: "instrument" }, { ...OPTIONS, release: armed });
   const lease = await new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: SKEW_MS, clock }).claim(PRODUCTION, action.action.id, action.production.revision, "runner", `armed-${gate}`, LEASE_MS);
   if (lease === null) throw new Error("missing claim");
   await finishStudioGateAction(db, ADDRESS, {
    lease, expectedRevision: action.production.revision,
    outcome: { result: "pass", evidenceId: action.action.id, instrumentAvailable: true, detail: "measured" }
   }, OPTIONS);
  }
  const withoutAgent = await readStudioGreenlightView(db, ADDRESS, armed);
  expect(withoutAgent.ok).toBe(false);
  if (withoutAgent.ok) throw new Error("the deciding read is missing");
  expect(withoutAgent.reasons).toContain("plan has no agent evidence on its live binding");
  const action = await enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate: "plan", authority: "agent" }, { ...OPTIONS, release: armed });
  const lease = await new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: SKEW_MS, clock }).claim(PRODUCTION, action.action.id, action.production.revision, "runner", "advice-only", LEASE_MS);
  if (lease === null) throw new Error("missing agent claim");
  await finishStudioGateAction(db, ADDRESS, {
   lease, expectedRevision: action.production.revision,
   outcome: { result: "pass", evidenceId: action.action.id, instrumentAvailable: true, detail: "advice", decides: false }
  }, OPTIONS);
  const advice = await readStudioGreenlightView(db, ADDRESS, armed);
  expect(advice.ok).toBe(false);
  if (advice.ok) throw new Error("advice did not satisfy the deciding read");
  expect(advice.reasons).toContain("plan has no agent evidence on its live binding");
 });

 test("after both gates have evidence, prepare opens one board version over the live greenlight binding, with L56's form", async () => {
  const db = await started();
  await seedBothGates(db);
  const prepared = await prepare(db);
  const reviews = await loadStudioReviewState(db, ADDRESS);
  expect(reviews.versions).toHaveLength(1);
  const version = reviews.versions[0]!.version;
  expect(version.stage).toBe("board");
  expect(version.subject).toEqual({ kind: "production" });
  expect(version.version).toBe(prepared.version);
  expect(version.viewingDigests).toEqual([prepared.viewDigest]);
  expect(version.workingDocumentsShown).toEqual([{ artifactId: "script", revision: 1, digest: studioDigest(STUDIO_STARTER.documents.find((document) => document.artifactId === "script")!.content) }]);
  expect(version.eligibleReviewersByRole).toEqual({ owner: [OWNER] });
  const read = await readStudioGreenlightView(db, ADDRESS, release);
  if (!read.ok) throw new Error("the view is not ready");
  expect(version.binding).toEqual(read.view.greenlight);
  expect(prepared.challenge.stage).toBe("board");
  expect(prepared.challenge.version).toBe(1);
  // L56, computed independently: base64url of the sha256 of the canonical JSON of the challenge the verifier is handed.
  const independent = createHash("sha256").update(canonicalStateJson(prepared.challenge)).digest("base64url");
  expect(prepared.webAuthnChallenge).toBe(independent);
  expect(prepared.webAuthnChallenge).toBe(studioWebAuthnChallenge(prepared.challenge));
  expect(prepared.webAuthnChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
 });

 test("a second prepare reuses the version and makes a new challenge", async () => {
  const db = await started();
  await seedBothGates(db);
  const first = await prepare(db);
  const second = await prepare(db, OWNER, CLOCK_MS + 1_000);
  expect((await loadStudioReviewState(db, ADDRESS)).versions).toHaveLength(1);
  expect(second.version).toBe(first.version);
  expect(second.challengeId).not.toBe(first.challengeId);
 });

 test("a viewing digest that is not the live view refuses view_changed, and writes nothing", async () => {
  const db = await started();
  await seedBothGates(db);
  // A stale screen carries the digest of a view other than the live one.
  const shown = studioDigest("a stale screen's view, not the live one");
  const before = await fullSnapshot(db);
  await expect(prepareStudioGreenlight(db, ADDRESS, { actor: OWNER, release, viewingDigest: shown }, { clock })).rejects.toMatchObject({ code: "view_changed" });
  expect(await fullSnapshot(db)).toBe(before);
 });

 test("an ineligible actor refuses, and writes nothing", async () => {
  const db = await started();
  await seedBothGates(db);
  const before = await fullSnapshot(db);
  await expect(prepare(db, STRANGER)).rejects.toMatchObject({ code: "not_found" });
  expect(await fullSnapshot(db)).toBe(before);
 });

 test("a reject without its reason refuses before any write", async () => {
  const db = await started();
  await seedBothGates(db);
  const before = await fullSnapshot(db);
  const viewingDigest = await viewDigestOf(db);
  await expect(prepareStudioGreenlight(db, ADDRESS, { actor: OWNER, release, viewingDigest, decision: { value: "reject" } }, { clock })).rejects.toMatchObject({ code: "invalid_payload" });
  expect(await fullSnapshot(db)).toBe(before);
 });
});

describe("greenlight record (L55, L56)", () => {
 test("missing or invalid required confirmation after prepare refuses without recording", async () => {
  for (const invalid of ["missing", "send_back"] as const) {
   const { db, path, call, armed, prepared } = await confirmedGreenlight("plan-preflight");
   await db.transaction(async (tx) => { tx.set(path, invalid === "missing" ? null : { ...call, call: "send_back" }); });
   const before = await fullSnapshot(db);
   await expect(recordStudioGreenlight(db, ADDRESS, { challengeId: prepared.challengeId, actor: OWNER, response: assertionOf(prepared) },
    { verifier, release: armed, clock })).rejects.toMatchObject({ code: "view_changed" });
   expect(await fullSnapshot(db)).toBe(before);
   expect(await db.get(studioReviewConsumedPath(ACCOUNT, PRODUCTION, prepared.challengeId))).toBeNull();
  }
 });

 test("losing a confirmed optional authority after prepare refuses even if its evidence remains", async () => {
  const { db, path, call, armed, prepared } = await confirmedGreenlight("source-capture-citation-assessment");
  await db.transaction(async (tx) => { tx.set(path, { ...call, call: "send_back" }); });
  const before = await fullSnapshot(db);
  await expect(recordStudioGreenlight(db, ADDRESS, { challengeId: prepared.challengeId, actor: OWNER, response: assertionOf(prepared) },
   { verifier, release: armed, clock })).rejects.toMatchObject({ code: "view_changed" });
  expect(await fullSnapshot(db)).toBe(before);
  expect(await db.get(studioReviewConsumedPath(ACCOUNT, PRODUCTION, prepared.challengeId))).toBeNull();
 });

 test("confirmation invalidated during verification refuses inside the decision transaction", async () => {
  const { db, path, call, armed, prepared } = await confirmedGreenlight("plan-preflight");
  const before = await fullSnapshot(db);
  const invalidating: StudioAssertionVerifier = {
   async verify(input) {
    const verified = await verifier.verify(input);
    await db.transaction(async (tx) => { tx.set(path, { ...call, recordDigest: studioDigest("invalid") }); });
    return verified;
   }
  };
  await expect(recordStudioGreenlight(db, ADDRESS, { challengeId: prepared.challengeId, actor: OWNER, response: assertionOf(prepared) },
   { verifier: invalidating, release: armed, clock })).rejects.toMatchObject({ code: "view_changed" });
  expect(await fullSnapshot(db)).toBe(before);
  expect(await db.get(studioReviewConsumedPath(ACCOUNT, PRODUCTION, prepared.challengeId))).toBeNull();
 });

 test("an unchanged confirmed standing permits the greenlight record", async () => {
  const { db, armed, prepared } = await confirmedGreenlight("plan-preflight");
  const decisions = await recordStudioGreenlight(db, ADDRESS, { challengeId: prepared.challengeId, actor: OWNER, response: assertionOf(prepared) },
   { verifier, release: armed, clock });
  expect(decisions.map((decision) => decision.decision)).toEqual(["approve"]);
 });

 test("a passkey record passes the greenlight gate, names the credential and challenge, and moves nothing the controller owns", async () => {
  const db = await started();
  await seedBothGates(db);
  const prepared = await prepare(db);
  expect(await greenlightStatus(db)).not.toBe("passed");
  const controllerBefore = await controllerSnapshot(db);
  const decisions = await recordStudioGreenlight(db, ADDRESS, { challengeId: prepared.challengeId, actor: OWNER, response: assertionOf(prepared) }, { verifier, release, clock });
  expect(decisions).toHaveLength(1);
  expect(decisions[0]!.decision).toBe("approve");
  expect(decisions[0]!.credentialId).toBe(CREDENTIAL);
  expect(decisions[0]!.challengeId).toBe(prepared.challengeId);
  expect(decisions[0]!.stage).toBe("board");
  expect(await controllerSnapshot(db)).toBe(controllerBefore);
  expect(await greenlightStatus(db)).toBe("passed");
 });

 test("a throwing verifier refuses invalid_assertion, and writes nothing", async () => {
  const db = await started();
  await seedBothGates(db);
  const prepared = await prepare(db);
  const before = await fullSnapshot(db);
  const refusing: StudioAssertionVerifier = {
   async verify() {
    throw new Error("user verification was not performed");
   },
  };
  await expect(recordStudioGreenlight(db, ADDRESS, { challengeId: prepared.challengeId, actor: OWNER, response: assertionOf(prepared, { userVerified: false }) }, { verifier: refusing, release, clock })).rejects.toMatchObject({ code: "invalid_assertion" });
  expect(await fullSnapshot(db)).toBe(before);
 });

 test("an expired challenge refuses, and writes nothing", async () => {
  const db = await started();
  await seedBothGates(db);
  const prepared = await prepare(db);
  const before = await fullSnapshot(db);
  const late = { clock: () => CLOCK_MS + STUDIO_CHALLENGE_LIFETIME_MS };
  await expect(recordStudioGreenlight(db, ADDRESS, { challengeId: prepared.challengeId, actor: OWNER, response: assertionOf(prepared) }, { verifier, release, ...late })).rejects.toMatchObject({ code: "challenge_expired" });
  expect(await fullSnapshot(db)).toBe(before);
 });

 test("a consumed challenge refuses on its second record, and writes nothing more", async () => {
  const db = await started();
  await seedBothGates(db);
  const prepared = await prepare(db);
  await recordStudioGreenlight(db, ADDRESS, { challengeId: prepared.challengeId, actor: OWNER, response: assertionOf(prepared) }, { verifier, release, clock });
  const before = await fullSnapshot(db);
  await expect(recordStudioGreenlight(db, ADDRESS, { challengeId: prepared.challengeId, actor: OWNER, response: assertionOf(prepared) }, { verifier, release, clock })).rejects.toMatchObject({ code: "challenge_consumed" });
  expect(await fullSnapshot(db)).toBe(before);
 });

 test("a record by an actor other than the one prepared refuses, and writes nothing", async () => {
  const db = await started();
  await seedBothGates(db);
  const prepared = await prepare(db);
  const before = await fullSnapshot(db);
  await expect(recordStudioGreenlight(db, ADDRESS, { challengeId: prepared.challengeId, actor: STRANGER, response: assertionOf(prepared) }, { verifier, release, clock })).rejects.toMatchObject({ code: "not_found" });
  expect(await fullSnapshot(db)).toBe(before);
 });

 test("a script change between prepare and record refuses binding_moved, and writes nothing", async () => {
  const db = await started();
  await seedBothGates(db);
  const prepared = await prepare(db);
  const reviewed = (await loadStudioReviewState(db, ADDRESS)).versions[0]!.version.binding;
  // The owner edits the script's first scene heading, and the plan is recompiled from it.
  const script = structuredClone(STUDIO_STARTER.documents.find((doc) => doc.artifactId === "script")!.content) as { scenes: { heading: string }[] };
  script.scenes[0]!.heading = "EXT. A DIFFERENT PLACE - NIGHT";
  await writeStudioArtifact(
   db,
   { accountId: ACCOUNT, productionId: PRODUCTION, artifactId: "script", type: "script", baseRevision: 1, content: script as unknown as Json, author: OWNER, origin: "human_edit", lineage: { from: "human_input" }, summary: "the script moved" },
   { clock },
  );
  await recompileStudioPlan(db, ADDRESS, { clock });
  // The greenlight binding has moved, so the version the person was shown no longer judges the live board.
  const moved = studioGateBinding(await loadStudioBindingState(db, ADDRESS, release), INTENT_UNIT, "greenlight");
  expect(moved.ok).toBe(true);
  if (!moved.ok) throw new Error("the greenlight binding is unbound");
  expect(moved.binding.artifactDigest).not.toBe(reviewed.artifactDigest);
  const before = await fullSnapshot(db);
  await expect(recordStudioGreenlight(db, ADDRESS, { challengeId: prepared.challengeId, actor: OWNER, response: assertionOf(prepared) }, { verifier, release, clock })).rejects.toMatchObject({ code: "binding_moved" });
  expect(await fullSnapshot(db)).toBe(before);
 });

 test("a challenge whose viewing digest is not the live view refuses view_changed before the verifier, and consumes nothing (N2)", async () => {
  const db = await started();
  await seedBothGates(db);
  const prepared = await prepare(db);
  // No supported operation moves the view under a prepared challenge on an unmoved binding: evidence is one record per authority
  // per binding, prepare requires every authority, and a recompile over unchanged artifacts leaves the view digest as it was. So the
  // mismatch is forced on the stored challenge, which is the state the record-side check must refuse.
  const path = studioReviewChallengePath(ACCOUNT, PRODUCTION, prepared.challengeId);
  const stored = await db.get<Json>(path);
  if (stored === null) throw new Error("the challenge is not stored");
  await db.transaction(async (tx) => {
   tx.set(path, { ...(stored as Record<string, Json>), viewDigest: studioDigest("a view the person was not shown") });
  });
  const before = await fullSnapshot(db);
  await expect(recordStudioGreenlight(db, ADDRESS, { challengeId: prepared.challengeId, actor: OWNER, response: assertionOf(prepared) }, { verifier, release, clock })).rejects.toMatchObject({ code: "view_changed" });
  expect(await fullSnapshot(db)).toBe(before);
  expect(await db.get(studioReviewConsumedPath(ACCOUNT, PRODUCTION, prepared.challengeId))).toBeNull();
 });
});
