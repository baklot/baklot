import { describe, expect, test } from "bun:test";
import type { StudioGateRelease } from "../../../core/src/studio/gate-release.ts";
import type { StudioReviewChallenge } from "../../../core/src/studio/review.ts";
import { createSyntheticFactory } from "../../../core/test/synthetic-factory.ts";
import { loadPipeline } from "../../src/load.ts";
import type { BacklotRunState } from "../../src/run.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedAccountKey, hostedProductionPath, ProductionRepository, type Json, type StateDatabase } from "../../src/hosted/production-state.ts";
import { canonicalStateJson } from "../../src/hosted/state-values.ts";
import { writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { type StudioAssertionVerifier, INTENT_UNIT, type StudioPerson } from "../../src/hosted/studio/contract.ts";
import {
 enqueueStudioGateAction,
 finishStudioGateAction,
 loadStudioBindingState,
 readStudioProductionView,
 recompileStudioPlan,
 startStudioIntent,
} from "../../src/hosted/studio/controller.ts";
import { loadStudioRun, readStudioHead, studioProduction } from "../../src/hosted/studio/controller-core.ts";
import { evaluateStudio, studioUnitPolicies, withHumanGateRunStatus } from "../../src/hosted/studio/evaluation.ts";
import { prepareStudioGreenlight, readStudioGreenlightView, recordStudioGreenlight, studioWebAuthnChallenge, type PreparedStudioGreenlight } from "../../src/hosted/studio/greenlight.ts";
import { studioGateBinding } from "../../src/hosted/studio/graph.ts";
import { readStudioPolicy } from "../../src/hosted/studio/production.ts";
import { loadStudioReviewState, studioHumanAuthority } from "../../src/hosted/studio/review.ts";
import { seedStudioStarter, STUDIO_STARTER } from "../../src/hosted/studio/starter.ts";
import type { GatePolicy, GateView, WorkflowBinding, WorkflowEvidence, WorkflowGraphView } from "../../src/hosted/workflow-graph.ts";
import { gateReleaseFor } from "./fixtures/synthetic-production.ts";

/**
 * Phase D slice B9b, decision L98. A human-only gate reads a run status derived at read time, in evaluateStudio, from a
 * recorded human decision. Nothing is written. The greenlight is built over the starter (B1) and its real engine functions;
 * the plan and board gate evidence is seeded through the engine's own gate actions, as greenlight.test.ts does. Test-only.
 */

const ACCOUNT = "human-gate-account";
const PRODUCTION = "human-gate-production";
const ADDRESS = { accountId: ACCOUNT, productionId: PRODUCTION };
const CLOCK_MS = Date.UTC(2026, 10, 12, 9, 0, 0);
const clock = () => CLOCK_MS;
const SKEW_MS = 1_000;
const LEASE_MS = 60_000;
const OPTIONS = { clock, maxClockSkewMs: SKEW_MS };
const OWNER: StudioPerson = { kind: "person", accountId: ACCOUNT };
const CREDENTIAL = "credential-human-gate-known";
const release: StudioGateRelease = gateReleaseFor(PRODUCTION);
const DIGEST = `sha256:${"a".repeat(64)}`;
const BINDING: WorkflowBinding = {
 artifactDigest: DIGEST,
 inputDigest: DIGEST,
 rubricDigest: DIGEST,
 configDigest: DIGEST,
 controlDigest: DIGEST,
 implementationDigest: DIGEST,
};

type Assertion = { readonly challenge: string; readonly credentialId: string; readonly userVerified: boolean };

const verifier: StudioAssertionVerifier = {
 async verify({ challenge, response }) {
  const assertion = response as unknown as Assertion;
  if (assertion.challenge !== studioWebAuthnChallenge(challenge as unknown as StudioReviewChallenge)) throw new Error("the assertion names another challenge");
  if (assertion.userVerified !== true) throw new Error("user verification was not performed");
  if (assertion.credentialId !== CREDENTIAL) throw new Error("the credential is not known");
  return { credentialId: assertion.credentialId };
 },
};

const assertionOf = (prepared: PreparedStudioGreenlight): Json =>
 ({ challenge: prepared.webAuthnChallenge, credentialId: CREDENTIAL, userVerified: true }) as unknown as Json;

/** A started production: the starter seeded, its plan compiled, and intent started. */
async function started(): Promise<StateDatabase> {
 const db = new MemoryStateDatabase();
 await seedStudioStarter(db, ADDRESS, OWNER, { clock });
 const compiled = await recompileStudioPlan(db, ADDRESS, { clock });
 if (compiled.failures.length > 0) throw new Error(`the starter does not compile: ${JSON.stringify(compiled.failures)}`);
 await startStudioIntent(db, ADDRESS, { clock });
 return db;
}

/** One gate action through the engine's own entry points, enqueued, claimed and finished with a result (the loop's job). */
async function gateEvidence(db: StateDatabase, gate: "plan" | "board", authority: "instrument" | "agent"): Promise<void> {
 const enqueued = await enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate, authority }, { ...OPTIONS, release });
 const lease = await new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: SKEW_MS, clock }).claim(PRODUCTION, enqueued.action.id, enqueued.production.revision, "runner", `claim-${enqueued.action.id}`, LEASE_MS);
 if (lease === null) throw new Error(`${enqueued.action.id} could not be claimed`);
 await finishStudioGateAction(db, ADDRESS, { lease, expectedRevision: enqueued.production.revision, outcome: { result: "pass", evidenceId: `ev-${enqueued.action.id}`, instrumentAvailable: true, detail: "human gate fixture" } }, OPTIONS);
}

/** Both gates' evidence on their live bindings: every authority of the plan, and the board's instrument. */
async function seedBothGates(db: StateDatabase): Promise<void> {
 await gateEvidence(db, "plan", "instrument");
 await gateEvidence(db, "plan", "agent");
 await gateEvidence(db, "board", "instrument");
}

async function viewDigestOf(db: StateDatabase): Promise<string> {
 const read = await readStudioGreenlightView(db, ADDRESS, release);
 if (!read.ok) throw new Error(`the greenlight view is not ready: ${JSON.stringify(read.reasons)}`);
 return read.digest;
}

async function prepareWith(db: StateDatabase, decision?: { readonly value: "approve" | "reject"; readonly reason?: string }): Promise<PreparedStudioGreenlight> {
 return prepareStudioGreenlight(db, ADDRESS, { actor: OWNER, release, viewingDigest: await viewDigestOf(db), ...(decision === undefined ? {} : { decision }) }, { clock });
}

/** The production document, the controller head, the outstanding actions and the stored run value: what a record must never move. */
async function snapshot(db: StateDatabase): Promise<string> {
 const head = await readStudioHead(db, ADDRESS);
 return canonicalStateJson({
  production: await db.get(hostedProductionPath(ACCOUNT, PRODUCTION)),
  head,
  actions: await db.listActions(hostedAccountKey(ACCOUNT), PRODUCTION),
  run: head === null ? null : await loadStudioRun(db, ADDRESS, head),
 });
}

/** A gate's view in the intent unit of a graph: its status and reason. */
function gateIn(graph: WorkflowGraphView, gate: string): GateView | undefined {
 const unit = graph.stations.find((station) => station.id === "intent")?.units.find((item) => item.id === INTENT_UNIT.id);
 return unit?.gates.find((item) => item.id === gate);
}

/** The greenlight gate as the production view reads it: the evaluation over the persisted run. Reads only. */
async function greenlightGate(db: StateDatabase): Promise<GateView | undefined> {
 const view = await readStudioProductionView(db, ADDRESS, release);
 if (view.evaluation === null) throw new Error("intent is not started");
 return gateIn(view.evaluation.graph, "greenlight");
}

// Pure: the derivation, with no storage.

const PURE_POLICIES: readonly GatePolicy[] = [
 { gate: "greenlight", station: "intent", unitKind: "intent", authorities: ["human"], humanStageId: "board", minimumHumanApprovals: 1 },
 { gate: "screening", station: "intent", unitKind: "intent", authorities: ["instrument", "human"], humanStageId: "screening", minimumHumanApprovals: 1 },
];

function runWith(requiredGates: readonly string[], gates: BacklotRunState["stations"][number]["units"][number]["gates"] = {}, unitId = "intent"): BacklotRunState {
 return {
  schemaVersion: 1,
  id: "run-human-gate",
  pipelineId: "film",
  status: "active",
  activeStationIndex: 0,
  stations: [{ slug: "intent", status: "active", lockedAt: null, units: [{ id: unitId, outputs: [], requiredGates, beats: [], gates }] }],
  createdAt: "2026-11-12T09:00:00.000Z",
  updatedAt: "2026-11-12T09:00:00.000Z",
 };
}

function humanRecord(gate: string, unitId = "intent", station: "intent" | "produce" = "intent"): WorkflowEvidence {
 return {
  station,
  unitId,
  gate,
  binding: BINDING,
  evidenceId: `ev-human-${station}-${unitId}-${gate}`,
  instrumentAvailable: true,
  result: "pass",
  authority: "human",
  reviewerId: "owner-reviewer",
  policyVersion: "v1",
  productionId: PRODUCTION,
  productionRevision: 1,
  reviewVersion: "1",
  recordedAt: "2026-11-12T09:00:00.000Z",
 };
}

describe("withHumanGateRunStatus (L98, pure)", () => {
 test("a human-only gate with a recorded decision reads pass in a new run value, and the given run is unchanged", () => {
  const run = runWith(["greenlight"]);
  const before = structuredClone(run);
  const derived = withHumanGateRunStatus(run, PURE_POLICIES, [humanRecord("greenlight")]);
  expect(derived).not.toBe(run);
  expect(derived.stations[0]!.units[0]!.gates.greenlight).toEqual({ status: "pass", detail: "Human decisions recorded" });
  expect(run).toEqual(before);
 });

 test("without a recorded decision the same run value is returned", () => {
  const run = runWith(["greenlight"]);
  expect(withHumanGateRunStatus(run, PURE_POLICIES, [])).toBe(run);
 });

 test("a decision on a gate that also lists an instrument adds no entry: its instrument runs it", () => {
  const run = runWith(["screening"]);
  expect(withHumanGateRunStatus(run, PURE_POLICIES, [humanRecord("screening")])).toBe(run);
 });

 test("an existing entry is kept, even a failure", () => {
  const run = runWith(["greenlight"], { greenlight: { status: "fail", detail: "the gate failed" } });
  expect(withHumanGateRunStatus(run, PURE_POLICIES, [humanRecord("greenlight")])).toBe(run);
 });

 test("a decision on another unit, another station, or a gate the unit does not require adds nothing", () => {
  const run = runWith(["greenlight"]);
  expect(withHumanGateRunStatus(run, PURE_POLICIES, [humanRecord("greenlight", "shot/SH01")])).toBe(run);
  expect(withHumanGateRunStatus(run, PURE_POLICIES, [humanRecord("greenlight", "intent", "produce")])).toBe(run);
  expect(withHumanGateRunStatus(runWith([]), PURE_POLICIES, [humanRecord("greenlight")])).toEqual(runWith([]));
 });
});

// The derivation through the greenlight, over the persisted run and the real review records.

describe("the greenlight's run status through evaluateStudio (L98)", () => {
 test("no decision: the greenlight reads pending with reason Gate has not run, and nothing is written", async () => {
  const db = await started();
  await seedBothGates(db);
  const before = await snapshot(db);
  expect(await greenlightGate(db)).toMatchObject({ status: "pending", reason: "Gate has not run" });
  expect(await snapshot(db)).toBe(before);
 });

 test("an approve record reads passed, and the production, head, actions and stored run value are byte-identical before and after", async () => {
  const db = await started();
  await seedBothGates(db);
  const prepared = await prepareWith(db);
  const before = await snapshot(db);
  const decisions = await recordStudioGreenlight(db, ADDRESS, { challengeId: prepared.challengeId, actor: OWNER, response: assertionOf(prepared) }, { verifier, release, clock });
  expect(decisions[0]!.decision).toBe("approve");
  expect(await snapshot(db)).toBe(before);
  expect(await greenlightGate(db)).toMatchObject({ status: "passed" });
  // The status is read, never written: the stored run carries no greenlight entry.
  const head = await readStudioHead(db, ADDRESS);
  const run = await loadStudioRun(db, ADDRESS, head!);
  expect(run.run.stations.find((station) => station.slug === "intent")!.units.find((unit) => unit.id === INTENT_UNIT.id)!.gates.greenlight).toBeUndefined();
 });

 test("a recorded reject reads failed with Human review rejected", async () => {
  const db = await started();
  await seedBothGates(db);
  const root = hostedProductionPath(ACCOUNT, PRODUCTION);
  await db.transaction(async (tx) => {
   tx.create(`${root}/stageNotes/storyboard/records/note_greenlight_reject`, {
    schemaVersion: 1, id: "note_greenlight_reject", productionId: PRODUCTION, stageId: "storyboard",
    madeOn: { version: null, bindingDigest: `sha256:${"a".repeat(64)}` },
    anchor: { kind: "object", objectId: "board", digest: `sha256:${"b".repeat(64)}` },
    author: OWNER, body: "the board misses the argument", createdAt: new Date(CLOCK_MS - 1).toISOString(),
   });
   tx.create(`${root}/stageNotes/storyboard`, {
    format: "studio-stage-note-head-v1", productionId: PRODUCTION, stageId: "storyboard",
    notes: [{ id: "note_greenlight_reject", answer: false, withdrawal: false }],
   });
  });
  const prepared = await prepareWith(db, { value: "reject", reason: "the board misses the argument" });
  const decisions = await recordStudioGreenlight(db, ADDRESS, { challengeId: prepared.challengeId, actor: OWNER, response: assertionOf(prepared) }, { verifier, release, clock });
  expect(decisions[0]!.decision).toBe("reject");
  expect(await greenlightGate(db)).toMatchObject({ status: "failed", reason: "Human review rejected" });
 });

 test("a script change after the approve record reads stale, not passed", async () => {
  const db = await started();
  await seedBothGates(db);
  const prepared = await prepareWith(db);
  await recordStudioGreenlight(db, ADDRESS, { challengeId: prepared.challengeId, actor: OWNER, response: assertionOf(prepared) }, { verifier, release, clock });
  expect(await greenlightGate(db)).toMatchObject({ status: "passed" });
  const script = structuredClone(STUDIO_STARTER.documents.find((doc) => doc.artifactId === "script")!.content) as { scenes: { heading: string }[] };
  script.scenes[0]!.heading = "EXT. A DIFFERENT PLACE - NIGHT";
  await writeStudioArtifact(
   db,
   { lineage: { from: "human_input" }, accountId: ACCOUNT, productionId: PRODUCTION, artifactId: "script", type: "script", baseRevision: 1, content: script as unknown as Json, author: OWNER, origin: "human_edit", summary: "the script moved" },
   { clock },
  );
  await recompileStudioPlan(db, ADDRESS, { clock });
  expect(await greenlightGate(db)).toMatchObject({ status: "stale", reason: "Evidence does not match current bindings" });
 });

 test("a recorded decision on a gate that also lists an instrument adds no run status: screening stays pending until its instrument runs", async () => {
  const db = await started();
  await seedBothGates(db);
  const state = await loadStudioBindingState(db, ADDRESS, release);
  const screening = studioGateBinding(state, INTENT_UNIT, "screening");
  expect(screening.ok).toBe(true);
  if (!screening.ok) throw new Error("the screening binding is unbound");
  const run = await loadStudioRun(db, ADDRESS, (await readStudioHead(db, ADDRESS))!);
  const policy = await readStudioPolicy(db, ADDRESS);
  const production = await studioProduction(db, ADDRESS);
  const real = studioHumanAuthority(await loadStudioReviewState(db, ADDRESS), policy, production, ACCOUNT);
  // A recorded human decision on screening, bound to its live binding. No instrument has run on it.
  const human = { ...real, evidence: [...real.evidence, { ...humanRecord("screening"), binding: screening.binding }] };
  expect(withHumanGateRunStatus(run.run, studioUnitPolicies(policy), human.evidence)).toBe(run.run);
  const factory = createSyntheticFactory();
  const loaded = loadPipeline(factory.path);
  factory.cleanup();
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.problems));
  const evaluation = evaluateStudio({ state, run, human, policy, pipeline: loaded.spec, productionId: PRODUCTION, confirmed: new Map() });
  expect(gateIn(evaluation.graph, "screening")).toMatchObject({ status: "pending", reason: "Gate has not run" });
 });
});
