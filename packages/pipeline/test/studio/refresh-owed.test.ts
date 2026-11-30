import { expect, test } from "bun:test";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../../core/src/measurability.ts";
import type { StudioGateRelease } from "../../../core/src/studio/gate-release.ts";
import { isRecord } from "../../../bridge/src/validation.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, type Action, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { readOperationLedger } from "../../src/hosted/operation-ledger.ts";
import { loadStudioArtifacts, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { CUT_UNIT, shotUnit, studioDigest } from "../../src/hosted/studio/contract.ts";
import { enqueueStudioGateAction, readStudioProductionView, recompileStudioPlan, StudioControllerRefused } from "../../src/hosted/studio/controller.ts";
import { readStudioHead, readStudioPlanPointer } from "../../src/hosted/studio/controller-core.ts";
import { STUDIO_DEPENDENCY_GRAPH, type StudioEvidenceNode } from "../../src/hosted/studio/dependency-graph.ts";
import type { Json } from "../../src/hosted/production-state.ts";
import { STUDIO_GATE_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import type { StudioMeasurePort, StudioMeasureRequest } from "../../src/hosted/studio/instruments/media/port.ts";
import { owedStudioFreeChecks, refreshStudioChecks, type StudioAdvanceRuntime } from "../../src/hosted/studio/loop.ts";
import { ADDRESS, claimAction, clock, FLOW_TAKE_FRAMES, generate, lockIntent, OPTIONS, OWNER, runtimeOf } from "./fixtures/produce-flow.ts";
import { resumedHold } from "./fixtures/hold.ts";
import { seedF3 } from "./fixtures/produce-production.ts";

/**
 * `owedStudioFreeChecks` is the one predicate the refresh pass and its post-check share: it names exactly the free instrument checks one
 * `refreshStudioChecks` pass would run, and a pass past its deadline starts none of them.
 */

const MEASURES = { medium: "photoreal", renderStyle: "natural light", forbidText: false, clauses: [], tracks: [] };

const measure: StudioMeasurePort = {
 async measure(request: StudioMeasureRequest) {
  return {
   checks: request.checks.map((check) => ({
    check, result: "pass" as const, reasons: [],
    measured: { command: ["fixture"], input: request.subject.files.map((file) => file.label), sha256: request.subject.files[0]!.digest, values: {}, ran: "2026-11-24T00:00:00.000Z", tool: "fixture", toolVersion: "1", read: null },
   })),
  };
 },
};

/** A measurement port that records every request it serves, so a test can say how many inspections ran and of what. */
function recordingMeasure(): { readonly port: StudioMeasurePort; readonly calls: string[] } {
 const calls: string[] = [];
 return {
  calls,
  port: { async measure(request: StudioMeasureRequest) {
   calls.push(`${request.subject.files.map((file) => file.digest).join("+")}|${request.checks.join(",")}`);
   return measure.measure(request);
  } },
 };
}

async function stale(port: StudioMeasurePort = measure) {
 const db = new MemoryStateDatabase();
 const seeded = await seedF3(db, { clock, generatedTakeFrames: FLOW_TAKE_FRAMES, generatedMeasures: MEASURES });
 await lockIntent(db, seeded.release);
 await generate(db, runtimeOf(seeded.release, async (run) => run()), "SH02", "shot-still");
 const runtime: StudioAdvanceRuntime = { isProven: createIsProvenFromRegistry(loadControlsRegistry()), clock, leaseMs: 60_000, maxClockSkewMs: 1_000, release: seeded.release, measure: port };
 return { db, runtime, release: seeded.release };
}

/** The release a deploy that moved the pins of one gate's instruments leaves: the same release with those instruments' implementation digests changed. */
function movedPins(base: StudioGateRelease, unitKind: string, gates: readonly string[], tag: string): StudioGateRelease {
 const names = new Set((STUDIO_DEPENDENCY_GRAPH.evidence as readonly StudioEvidenceNode[])
  .filter((node) => node.unitKind === unitKind && gates.includes(node.gate) && node.authority === "instrument").map((node) => node.instrument));
 return { ...base, instruments: Object.fromEntries(Object.entries(base.instruments).map(([id, entry]) =>
  names.has(id) && entry.implementationDigest !== null ? [id, { ...entry, implementationDigest: studioDigest({ tag, id }) }] : [id, entry])) };
}

const idOf = (item: { readonly unitId: string; readonly gate: string }): string => `${item.unitId}/${item.gate}`;

test("the owed predicate names exactly what one pass runs, and nothing once the pass has run", async () => {
 const { db, runtime } = await stale();
 const owed = await owedStudioFreeChecks(db, ADDRESS, runtime);
 expect(owed.map(idOf)).toContain("shot/SH02/still");
 expect(owed.every((item) => !item.heldByLiveClaim)).toBe(true);
 const advance = await refreshStudioChecks(db, ADDRESS, runtime);
 expect(advance.deferred).toBeUndefined();
 const ran: string[] = [];
 for (const item of advance.actions.filter((entry) => entry.authority === "instrument" && entry.step === "finished")) {
  const action = await db.get<Action>(hostedActionPath(ADDRESS.accountId, item.actionId));
  const payload: unknown = action?.payload;
  ran.push(`${isRecord(payload) ? String(payload["unitId"]) : "none"}/${item.gate}`);
 }
 expect([...ran].sort()).toEqual(owed.map(idOf).sort());
 expect(await owedStudioFreeChecks(db, ADDRESS, runtime)).toEqual([]);
 expect((await refreshStudioChecks(db, ADDRESS, runtime)).actions).toEqual([]);
}, 120_000);

test("a deadline already passed starts no check and reports the pass as deferred", async () => {
 const { db, runtime } = await stale();
 const before = await owedStudioFreeChecks(db, ADDRESS, runtime);
 expect(before.length).toBeGreaterThan(0);
 const advance = await refreshStudioChecks(db, ADDRESS, { ...runtime, untilMs: clock() });
 expect(advance.deferred).toBe(true);
 expect(advance.actions).toEqual([]);
 expect(await owedStudioFreeChecks(db, ADDRESS, runtime)).toEqual(before);
 const later = await refreshStudioChecks(db, ADDRESS, { ...runtime, untilMs: clock() + 1 });
 expect(later.deferred).toBeUndefined();
 expect(await owedStudioFreeChecks(db, ADDRESS, runtime)).toEqual([]);
}, 120_000);

test("a check whose action another worker holds under a live lease is owed but held, and the pass does not take it", async () => {
 const { db, runtime, release } = await stale();
 const enqueued = await enqueueStudioGateAction(db, ADDRESS, { unit: shotUnit("SH02"), gate: "still", authority: "instrument", cost: "free" }, { ...OPTIONS, release });
 await claimAction(db, enqueued.action.id, enqueued.production.revision);
 const owed = await owedStudioFreeChecks(db, ADDRESS, runtime);
 expect(owed.find((item) => idOf(item) === "shot/SH02/still")?.heldByLiveClaim).toBe(true);
 const advance = await refreshStudioChecks(db, ADDRESS, runtime);
 expect(advance.actions.filter((item) => item.actionId === enqueued.action.id)).toEqual([]);
 expect((await owedStudioFreeChecks(db, ADDRESS, runtime)).find((item) => idOf(item) === "shot/SH02/still")?.heldByLiveClaim).toBe(true);
}, 120_000);

test("a gate that may not run yet is not owed, in step with the controller's own refusal of it", async () => {
 const { db, runtime, release } = await stale();
 const owed = (await owedStudioFreeChecks(db, ADDRESS, runtime)).map(idOf);
 const enqueue = (unit: typeof CUT_UNIT, gate: string) =>
  enqueueStudioGateAction(db, ADDRESS, { unit, gate: gate as "still", authority: "instrument", cost: "free" }, { ...OPTIONS, release });
 // A shot with no still, a cut with no edit decision and an assembly before the cut lock passed: the controller refuses each, and none is owed.
 for (const [unit, gate, reason] of [[shotUnit("SH01"), "still", "no still of SH01"], [CUT_UNIT, "cut_lock", "the edit decision is not current"], [CUT_UNIT, "assembly", "assembly waits for cut_lock to pass"]] as const) {
  expect(owed).not.toContain(`${unit.id}/${gate}`);
  const refused: unknown = await enqueue(unit, gate).then(() => null, (error: unknown) => error);
  expect(refused).toBeInstanceOf(StudioControllerRefused);
  if (refused instanceof StudioControllerRefused) expect(refused.reasons.join(" | ")).toContain(reason);
 }
 // The shot whose still exists is owed, and the controller admits it.
 expect(owed).toContain("shot/SH02/still");
 await expect(enqueue(shotUnit("SH02"), "still")).resolves.toBeDefined();
}, 120_000);

test("an outstanding action whose claim lapsed runs first, so the checks behind it are not refused as blocked", async () => {
 const { db, runtime, release } = await stale();
 const enqueued = await enqueueStudioGateAction(db, ADDRESS, { unit: shotUnit("SH02"), gate: "still", authority: "instrument", cost: "free" }, { ...OPTIONS, release });
 await claimAction(db, enqueued.action.id, enqueued.production.revision);
 const later: StudioAdvanceRuntime = { ...runtime, clock: () => clock() + 10 * 60_000 };
 expect((await owedStudioFreeChecks(db, ADDRESS, later)).every((item) => !item.heldByLiveClaim)).toBe(true);
 const advance = await refreshStudioChecks(db, ADDRESS, later);
 expect(advance.waiting).toEqual([]);
 expect(advance.actions.some((item) => item.actionId === enqueued.action.id && item.step === "finished")).toBe(true);
 expect(await owedStudioFreeChecks(db, ADDRESS, later)).toEqual([]);
}, 120_000);

// ---- Release B arrives while release A's free action is outstanding -------------------------------------------------------------------

/** The gate actions still outstanding (pending or running): what `listActions` returns. */
const gateActionsOf = async (db: StateDatabase): Promise<Action[]> =>
 (await db.listActions(hostedAccountKey(ADDRESS.accountId), ADDRESS.productionId)).filter((action) => action.kind === STUDIO_GATE_ACTION_KIND);
/** Every gate action of the production, settled or not: `listActions` lists only the outstanding ones, so this reads the documents. */
const allGateActions = (db: MemoryStateDatabase): Action[] =>
 [...(db as unknown as { documents: Map<string, Action> }).documents.entries()]
  .filter(([path]) => path.startsWith(`hostedAccounts/${hostedAccountKey(ADDRESS.accountId)}/actions/`))
  .map(([, value]) => value)
  .filter((action) => action.kind === STUDIO_GATE_ACTION_KIND && action.productionId === ADDRESS.productionId);
const actionOf = (db: StateDatabase, id: string): Promise<Action | null> => db.get<Action>(hostedActionPath(ADDRESS.accountId, id));
const finishedUnits = async (db: StateDatabase, advance: { readonly actions: readonly { readonly actionId: string; readonly step: string }[] }): Promise<string[]> => {
 const units: string[] = [];
 for (const item of advance.actions.filter((entry) => entry.step === "finished")) {
  const payload: unknown = (await actionOf(db, item.actionId))?.payload;
  units.push(isRecord(payload) ? `${String(payload["unitId"])}/${String(payload["gate"])}` : "none");
 }
 return units;
};

/** A database that runs `after` each time a transaction has committed: how a test moves the clock at a chosen moment of a pass. */
function watched(db: MemoryStateDatabase, after: () => Promise<void>): StateDatabase {
 return {
  get: <T>(path: string) => db.get<T>(path),
  listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
  async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
   const done = await db.transaction(body);
   await after();
   return done;
  },
 };
}

/** No inspection ran twice, and some ran. */
function expectEachInspectionOnce(spy: { readonly calls: readonly string[] }): void {
 expect(spy.calls.length).toBeGreaterThan(0);
 expect(spy.calls.length).toBe(new Set(spy.calls).size);
}

/** A production whose still check is enqueued under release A (and claimed by a sweep that then died, when `claimed`), and the runtime of release B, which moved the still instruments' pins. */
async function obsolete(port: StudioMeasurePort, how: "pending" | "claimed") {
 const { db, runtime, release } = await stale(port);
 const enqueued = await enqueueStudioGateAction(db, ADDRESS, { unit: shotUnit("SH02"), gate: "still", authority: "instrument", cost: "free" }, { ...OPTIONS, release });
 if (how === "claimed") await claimAction(db, enqueued.action.id, enqueued.production.revision);
 const moved = movedPins(release, "shot", ["still"], "release-b");
 const next: StudioAdvanceRuntime = { ...runtime, release: moved };
 // The precondition: under B the still's free binding is not the one the action was enqueued on.
 const live = (await readStudioProductionView(db, ADDRESS, moved)).evaluation?.units.find((unit) => unit.unit.id === "shot/SH02")?.instrumentBindings["still"]?.free;
 const bound: unknown = enqueued.action.payload;
 expect(live).toBeDefined();
 expect(studioDigest(live)).not.toBe(studioDigest(isRecord(bound) ? bound["binding"] as Json : null));
 return { db, runtime: next, enqueued, moved };
}

for (const how of ["pending", "claimed"] as const) {
 test(`a sweep that died with a free check ${how === "pending" ? "enqueued" : "claimed"} under release A leaves nothing blocking release B: B's sweep settles it with no owner act and decides each check once`, async () => {
  const spy = recordingMeasure();
  const { db, runtime, enqueued } = await obsolete(spy.port, how);
  // A claimed action is left to lapse: the dead sweep never renews it.
  const later: StudioAdvanceRuntime = how === "claimed" ? { ...runtime, clock: () => clock() + 10 * 60_000 } : runtime;
  const advance = await refreshStudioChecks(db, ADDRESS, later);
  expect(advance.waiting).toEqual([]);
  const settled = await actionOf(db, enqueued.action.id);
  expect(settled?.status).toBe("succeeded");
  expect(JSON.stringify(settled?.result)).toContain("binding_moved");
  expect(await owedStudioFreeChecks(db, ADDRESS, later)).toEqual([]);
  expectEachInspectionOnce(spy);
  expect(await gateActionsOf(db)).toEqual([]);
  expect(allGateActions(db).some((action) => action.id === enqueued.action.id)).toBe(true);
 }, 180_000);
}

test("an obsolete action under a live lease is left to its holder, and once the lease lapses the next sweep settles it", async () => {
 const spy = recordingMeasure();
 const { db, runtime, enqueued } = await obsolete(spy.port, "claimed");
 const advance = await refreshStudioChecks(db, ADDRESS, runtime);
 expect(advance.actions).toEqual([]);
 expect((await actionOf(db, enqueued.action.id))).toMatchObject({ status: "running", owner: "runner" });
 expect((await owedStudioFreeChecks(db, ADDRESS, runtime)).every((item) => item.heldByLiveClaim)).toBe(true);
 expect(spy.calls).toEqual([]);
 const lapsed: StudioAdvanceRuntime = { ...runtime, clock: () => clock() + 10 * 60_000 };
 expect((await refreshStudioChecks(db, ADDRESS, lapsed)).waiting).toEqual([]);
 expect((await actionOf(db, enqueued.action.id))?.status).toBe("succeeded");
 expect(await owedStudioFreeChecks(db, ADDRESS, lapsed)).toEqual([]);
 expectEachInspectionOnce(spy);
}, 180_000);

test("under a work epoch an obsolete action the owner's release does not name is not claimed: nothing is enqueued under an epoch, so the owner's Resume is what clears it", async () => {
 const spy = recordingMeasure();
 const { db, runtime, enqueued } = await obsolete(spy.port, "pending");
 const epoch = await resumedHold(db, ADDRESS);
 const epochal: StudioAdvanceRuntime = { ...runtime, expectedEpoch: epoch };
 const advance = await refreshStudioChecks(db, ADDRESS, epochal);
 expect(advance.actions).toEqual([]);
 expect((await actionOf(db, enqueued.action.id))?.status).toBe("pending");
 expect(spy.calls).toEqual([]);
 expect((await owedStudioFreeChecks(db, ADDRESS, epochal)).length).toBeGreaterThan(0);
}, 180_000);

test("the settling alone is invisible to a person: the stage, its reviews and the run are as they were, nothing is metered, and the next sweep decides the check under release B once", async () => {
 const spy = recordingMeasure();
 const { db, runtime, enqueued, moved } = await obsolete(spy.port, "pending");
 const seen = async () => {
  const view = await readStudioProductionView(db, ADDRESS, moved);
  const production = await db.get<Production>(hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId));
  return JSON.stringify({ status: production?.status, graph: view.evaluation?.graph, review: view.review, stations: view.run?.run.stations });
 };
 const before = await seen();
 const ledger = (await readOperationLedger(db, ADDRESS.accountId, ADDRESS.productionId)).length;
 // The sweep stops the moment the obsolete action is settled, as if it died between that and the enqueue of the check it blocked.
 let jumped = false;
 const watching = watched(db, async () => { if ((await actionOf(db, enqueued.action.id))?.status === "succeeded") jumped = true; });
 const advance = await refreshStudioChecks(watching, ADDRESS, { ...runtime, clock: () => clock() + (jumped ? 2_000 : 0), untilMs: clock() + 1_000 });
 expect(advance.deferred).toBe(true);
 expect((await actionOf(db, enqueued.action.id))?.status).toBe("succeeded");
 expect(await seen()).toBe(before);
 expect((await readOperationLedger(db, ADDRESS.accountId, ADDRESS.productionId)).length).toBe(ledger);
 expect(await gateActionsOf(db)).toEqual([]);
 expect(allGateActions(db).every((action) => action.paid === false && (action.status === "succeeded" || action.status === "failed"))).toBe(true);
 expect(spy.calls).toEqual([]);
 // The next sweep enqueues and decides the check under B, exactly once, and settles nothing twice.
 expect((await refreshStudioChecks(db, ADDRESS, runtime)).waiting).toEqual([]);
 expect(await owedStudioFreeChecks(db, ADDRESS, runtime)).toEqual([]);
 expectEachInspectionOnce(spy);
 const again = spy.calls.length;
 await refreshStudioChecks(db, ADDRESS, runtime);
 expect(spy.calls.length).toBe(again);
}, 180_000);

// ---- The deadline reaches the claim and the last check before an instrument runs ------------------------------------------------------

for (const phase of [{ name: "enqueued", status: "pending" }, { name: "claimed", status: "running" }] as const) {
 test(`a clock that passes the deadline once a check is ${phase.name} starts no inspection and leaves no claim behind`, async () => {
  const spy = recordingMeasure();
  const { db, runtime } = await stale(spy.port);
  let jumped = false;
  const watching = watched(db, async () => { if ((await gateActionsOf(db)).some((action) => action.status === phase.status)) jumped = true; });
  const advance = await refreshStudioChecks(watching, ADDRESS, { ...runtime, clock: () => clock() + (jumped ? 2_000 : 0), untilMs: clock() + 1_000 });
  expect(advance.deferred).toBe(true);
  expect(spy.calls).toEqual([]);
  expect((await gateActionsOf(db)).filter((action) => action.status === "running")).toEqual([]);
  // A sweep with time left takes the pending action over and decides each check once.
  await refreshStudioChecks(db, ADDRESS, runtime);
  expect(await owedStudioFreeChecks(db, ADDRESS, runtime)).toEqual([]);
  expectEachInspectionOnce(spy);
 }, 180_000);
}

// ---- Overlapping sweeps ---------------------------------------------------------------------------------------------------------------

test("two sweeps that read the same pending action record one inspection of it, not two", async () => {
 const spy = recordingMeasure();
 const { db, runtime, release } = await stale(spy.port);
 await enqueueStudioGateAction(db, ADDRESS, { unit: shotUnit("SH02"), gate: "still", authority: "instrument", cost: "free" }, { ...OPTIONS, release });
 const results = await Promise.allSettled([refreshStudioChecks(db, ADDRESS, runtime), refreshStudioChecks(db, ADDRESS, runtime)]);
 expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
 expectEachInspectionOnce(spy);
 expect(await owedStudioFreeChecks(db, ADDRESS, runtime)).toEqual([]);
}, 180_000);

// ---- A refresh does not adopt a plan, and runs the action that blocks first ----------------------------------------------------------------

test("a refresh does not adopt a plan recompiled after its check was enqueued", async () => {
 const { db, runtime, release } = await stale();
 await enqueueStudioGateAction(db, ADDRESS, { unit: shotUnit("SH02"), gate: "still", authority: "instrument", cost: "free" }, { ...OPTIONS, release });
 const before = await readStudioHead(db, ADDRESS);
 const contract = (await loadStudioArtifacts(db, ADDRESS)).find((artifact) => artifact.artifactId === "shot-contract/SH03");
 if (contract === undefined || before === null) throw new Error("the fixture has no SH03 contract or no controller head");
 await writeStudioArtifact(db, { ...ADDRESS, artifactId: contract.artifactId, type: contract.type, baseRevision: contract.revision, content: { ...(contract.content as Record<string, Json>), prompt: "A recompiled prompt." }, author: OWNER, origin: "human_edit", summary: "Edit" }, { clock });
 await recompileStudioPlan(db, ADDRESS, { clock });
 const pointer = await readStudioPlanPointer(db, ADDRESS);
 expect(pointer?.revision).toBeGreaterThan(before.planRevision);
 await refreshStudioChecks(db, ADDRESS, runtime);
 const after = await readStudioHead(db, ADDRESS);
 expect(after?.planRevision).toBe(before.planRevision);
 expect(after?.planDigest).toBe(before.planDigest);
}, 180_000);

test("the action that blocks the others runs first even when it is later in the graph than the checks behind it, so no check behind it is attempted and refused", async () => {
 const { db, runtime, release } = await stale();
 const enqueued = await enqueueStudioGateAction(db, ADDRESS, { unit: { kind: "audio", id: "audio", params: {} }, gate: "technical", authority: "instrument", cost: "free" }, { ...OPTIONS, release });
 await claimAction(db, enqueued.action.id, enqueued.production.revision);
 // The sweep ends as soon as one action has finished, so what it did first is all it did: the waits are not cleared by a second pass.
 let jumped = false;
 const lapsed = 10 * 60_000;
 const watching = watched(db, async () => { if ((await actionOf(db, enqueued.action.id))?.status === "succeeded") jumped = true; });
 const advance = await refreshStudioChecks(watching, ADDRESS, { ...runtime, clock: () => clock() + lapsed + (jumped ? 2_000 : 0), untilMs: clock() + lapsed + 1_000 });
 expect(await finishedUnits(db, advance)).toEqual(["audio/technical"]);
 expect(advance.waiting).toEqual([]);
 expect(advance.deferred).toBe(true);
}, 180_000);
