import { studioGateControlsDir } from '../../src/hosted/studio/pack/load.ts';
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
import { STUDIO_GATE_ACTION_KIND, STUDIO_GENERATE_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import type { StudioMeasurePort, StudioMeasureRequest } from "../../src/hosted/studio/instruments/media/port.ts";
import { StudioProductionWaiting } from "../../src/hosted/studio/held-gates.ts";
import { afterStudioAct } from "../../src/hosted/studio/after-act.ts";
import { createStudioProductionPort } from "../../src/hosted/studio/production-work.ts";
import { fixedAgentReadiness } from "./fixtures/readiness-port.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { advanceStudio, owedStudioFreeChecks, refreshStudioChecks, STUDIO_REFRESH_MAX_PASSES, type StudioAdvanceRuntime } from "../../src/hosted/studio/loop.ts";
import { ADDRESS, claimAction, clock, FLOW_TAKE_FRAMES, generate, judgeStillGate, lockIntent, OPTIONS, OWNER, ownMedia, requireGenerated, reviewStills, runtimeOf, type Spend } from "./fixtures/produce-flow.ts";
import { resumedHold } from "./fixtures/hold.ts";
import { F3_SHOT_IDS, seedF3 } from "./fixtures/produce-production.ts";
import { grantTestSpend, withSpendGrant } from "../../../core/src/spend-authority.ts";
import { loadProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import { studioArtifactInputDigest } from "../../src/hosted/studio/graph.ts";
import { buildStudioDeployGeneration, buildStudioReleaseDrained, buildStudioReleaseIncarnation, STUDIO_DEPLOY_GENERATION_PATH, STUDIO_RELEASE_DRAINED_PATH, STUDIO_RELEASE_INCARNATION_PATH, studioRolloutFenceOf } from "../../src/hosted/studio/hold-writer-cutover.ts";
import { readStudioLiveHead } from "../../src/hosted/studio/live-feed.ts";
import { readStageSourceFence } from "../../src/hosted/studio/stage-calls.ts";
import { studioRefreshFencedDatabase, StudioRefreshSuperseded } from "../../src/hosted/studio/work-index.ts";
import { StudioSendCutoff } from "../../src/hosted/studio/send-cutoff.ts";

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
  port: {
   async measure(request: StudioMeasureRequest) {
    calls.push(`${request.subject.files.map((file) => file.digest).join("+")}|${request.checks.join(",")}`);
    return measure.measure(request);
   }
  },
 };
}

async function stale(port: StudioMeasurePort = measure) {
 const db = new MemoryStateDatabase();
 const seeded = await seedF3(db, { clock, generatedTakeFrames: FLOW_TAKE_FRAMES, generatedMeasures: MEASURES });
 await lockIntent(db, seeded.release);
 await generate(db, runtimeOf(seeded.release, async (run) => run()), "SH02", "shot-still");
 const runtime: StudioAdvanceRuntime = { isProven: createIsProvenFromRegistry(loadControlsRegistry(studioGateControlsDir())), clock, leaseMs: 60_000, maxClockSkewMs: 1_000, release: seeded.release, measure: port };
 return { db, runtime, release: seeded.release };
}

/** The release a deploy that moved the pins of one gate's instruments leaves: the same release with those instruments' implementation digests changed. */
function movedPins(base: StudioGateRelease, unitKind: string, gates: readonly string[], tag: string): StudioGateRelease {
 const names = new Set((STUDIO_DEPENDENCY_GRAPH().evidence as readonly StudioEvidenceNode[])
  .filter((node) => node.unitKind === unitKind && gates.includes(node.gate) && node.authority === "instrument").map((node) => node.instrument));
 return {
  ...base, instruments: Object.fromEntries(Object.entries(base.instruments).map(([id, entry]) =>
   names.has(id) && entry.implementationDigest !== null ? [id, { ...entry, implementationDigest: studioDigest({ tag, id }) }] : [id, entry]))
 };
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
 // The refused claim is itself the deferral (final review finding 2): the visit is pending whatever a later read of that lease says.
 expect(advance.deferred).toBe(true);
 expect((await owedStudioFreeChecks(db, ADDRESS, runtime)).find((item) => idOf(item) === "shot/SH02/still")?.heldByLiveClaim).toBe(true);
}, 120_000);

test("[R4-57c] an enqueue another worker's live lease refuses defers the visit: the pass reports deferred, enqueues nothing and writes no verdict", async () => {
 const spy = recordingMeasure();
 const { db, runtime } = await stale(spy.port);
 // A paid dispatch of another worker, running under a lease that has not lapsed: every enqueue of this production is refused while it stands.
 await db.transaction(async (tx) => tx.create(hostedActionPath(ADDRESS.accountId, "paid-dispatch"), {
  id: "paid-dispatch", productionId: ADDRESS.productionId, kind: STUDIO_GENERATE_ACTION_KIND, paid: true, payload: null, fingerprint: "paid-dispatch",
  status: "running", epoch: 1, owner: "worker", claimId: "claim", expiresAtMs: clock() + 60_000, createdAtMs: clock(), updatedAtMs: clock(), result: null,
 } as unknown as Action));
 const advance = await refreshStudioChecks(db, ADDRESS, runtime);
 expect(advance.deferred).toBe(true);
 expect(advance.actions).toEqual([]);
 expect(spy.calls).toEqual([]);
}, 120_000);

test("[R4-57d] a pending check another worker's live lease holds the production against (the serialising precheck) defers the visit", async () => {
 const spy = recordingMeasure();
 const { db, runtime, release } = await stale(spy.port);
 const enqueued = await enqueueStudioGateAction(db, ADDRESS, { unit: shotUnit("SH02"), gate: "still", authority: "instrument", cost: "free" }, { ...OPTIONS, release });
 await db.transaction(async (tx) => tx.create(hostedActionPath(ADDRESS.accountId, "paid-dispatch"), {
  id: "paid-dispatch", productionId: ADDRESS.productionId, kind: STUDIO_GENERATE_ACTION_KIND, paid: true, payload: null, fingerprint: "paid-dispatch",
  status: "running", epoch: 1, owner: "worker", claimId: "claim", expiresAtMs: clock() + 60_000, createdAtMs: clock(), updatedAtMs: clock(), result: null,
 } as unknown as Action));
 const advance = await refreshStudioChecks(db, ADDRESS, runtime);
 expect(advance.deferred).toBe(true);
 expect(spy.calls).toEqual([]);
 expect(await actionOf(db, enqueued.action.id)).toMatchObject({ status: "pending" });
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

/** A database that records every path a transaction deletes: how a test tells an action that was run where it stood from one that was withdrawn and enqueued again under the same id. */
function tracing(db: StateDatabase): { readonly db: StateDatabase; readonly deleted: string[] } {
 const deleted: string[] = [];
 return {
  deleted,
  db: {
   get: <T>(path: string) => db.get<T>(path),
   listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
   transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body(new Proxy(tx, {
    get: (target, property) => {
     if (property === "delete") return (path: string) => { deleted.push(path); return target.delete(path); };
     const member: unknown = Reflect.get(target, property);
     return typeof member === "function" ? member.bind(target) : member;
    },
   }))),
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
 return { db, runtime: next, enqueued, moved, release };
}

// ---- Round 3: the deploy generation fences the refresh, and an obsolete action is withdrawn ------------------------------------------------

const REVISION = "0123456789abcdef0123456789abcdef01234567";
/** `deploy(db, run)`: the revoke step of deploy run `run` records its generation, before it rolls anything. */
const deploy = (db: MemoryStateDatabase, run: string): Promise<void> =>
 db.transaction(async (tx) => tx.set(STUDIO_DEPLOY_GENERATION_PATH, buildStudioDeployGeneration({ deployRunId: run, attempt: "1", at: "2026-11-30T10:00:00.000Z" })));
/** `as(db, run)`: the database the process that was started from deploy run `run` writes through. Every transaction it opens reads the generation first. */
const as = (db: StateDatabase, run: string): StateDatabase =>
 studioRefreshFencedDatabase(db, studioRolloutFenceOf({ db, identity: { database: "projects/p/databases/studio", sourceRevision: REVISION, rolloutId: `c${REVISION.slice(0, 12)}-${run}-1` } }));
const documentsOf = (db: MemoryStateDatabase): string =>
 JSON.stringify([...(db as unknown as { documents: Map<string, unknown> }).documents.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
const bindingOf = (action: Action | null): string | null => {
 const payload: unknown = action?.payload;
 return isRecord(payload) ? studioDigest(payload["binding"] as Json) : null;
};
/** The still's free instrument binding of SH02 as release `release` reads it now. */
const liveStillBinding = async (db: StateDatabase, release: StudioGateRelease): Promise<string> =>
 studioDigest((await readStudioProductionView(db, ADDRESS, release)).evaluation?.units.find((unit) => unit.unit.id === "shot/SH02")?.instrumentBindings["still"]?.free);
/** The free instrument evidence the run holds for SH02's still, by the binding it sits on. */
const stillEvidenceOf = async (db: StateDatabase, release: StudioGateRelease) =>
 ((await readStudioProductionView(db, ADDRESS, release)).run?.evidence ?? [])
  .filter((item) => item.unitId === "shot/SH02" && item.gate === "still" && item.authority === "instrument" && item.cost === "free")
  .map((item) => ({ binding: studioDigest(item.binding), result: item.result, instrumentAvailable: item.instrumentAvailable, evidenceId: item.evidenceId }));

for (const how of ["pending", "claimed"] as const) {
 test(`[R3-1] release B withdraws a free check release A left ${how === "pending" ? "enqueued" : "claimed"} and decides it once`, async () => {
  const spy = recordingMeasure();
  const { db, runtime, enqueued, moved } = await obsolete(spy.port, how);
  await deploy(db, "101");
  // A claimed action is left to lapse: the dead sweep never renews it.
  const later: StudioAdvanceRuntime = how === "claimed" ? { ...runtime, clock: () => clock() + 10 * 60_000 } : runtime;
  const advance = await refreshStudioChecks(as(db, "101"), ADDRESS, later);
  expect(advance.waiting).toEqual([]);
  // A's action document is gone: withdrawn, never settled, so its binding can be enqueued again by a release that finds it live.
  expect(await actionOf(db, enqueued.action.id)).toBeNull();
  expect(allGateActions(db).some((action) => action.id === enqueued.action.id)).toBe(false);
  // B decided the check on B's binding, once. A's binding holds no evidence.
  const evidence = await stillEvidenceOf(db, moved);
  expect(evidence.map((item) => item.binding)).not.toContain(bindingOf(enqueued.action));
  expect(evidence).toHaveLength(1);
  expect(evidence[0]).toMatchObject({ binding: await liveStillBinding(db, moved), result: "pass" });
  // A real instrument run, not a retirement: the instrument was available and the action that carries it is the one B enqueued and finished.
  expect(evidence[0]).toMatchObject({ instrumentAvailable: true });
  const decidedBy = (await actionOf(db, evidence[0]!.evidenceId))?.result;
  expect(JSON.stringify(decidedBy)).not.toContain("binding_moved");
  expect(await owedStudioFreeChecks(db, ADDRESS, later)).toEqual([]);
  expectEachInspectionOnce(spy);
  expect(await gateActionsOf(db)).toEqual([]);
 }, 180_000);
}

test("[R3-2] an obsolete action under a live lease is left to its holder, and once the lease lapses the next sweep withdraws it", async () => {
 const spy = recordingMeasure();
 const { db, runtime, enqueued } = await obsolete(spy.port, "claimed");
 await deploy(db, "101");
 const advance = await refreshStudioChecks(as(db, "101"), ADDRESS, runtime);
 expect(advance.actions).toEqual([]);
 expect((await actionOf(db, enqueued.action.id))).toMatchObject({ status: "running", owner: "runner" });
 expect((await owedStudioFreeChecks(db, ADDRESS, runtime)).every((item) => item.heldByLiveClaim)).toBe(true);
 expect(spy.calls).toEqual([]);
 const lapsed: StudioAdvanceRuntime = { ...runtime, clock: () => clock() + 10 * 60_000 };
 expect((await refreshStudioChecks(as(db, "101"), ADDRESS, lapsed)).waiting).toEqual([]);
 expect(await actionOf(db, enqueued.action.id)).toBeNull();
 expect(await owedStudioFreeChecks(db, ADDRESS, lapsed)).toEqual([]);
 expectEachInspectionOnce(spy);
}, 180_000);

test("under a work epoch an obsolete action the owner's release does not name is not withdrawn: nothing is enqueued under an epoch, so the owner's Resume is what clears it", async () => {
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

test("[R3-3] withdrawing an obsolete action changes nothing a person reads", async () => {
 const spy = recordingMeasure();
 const { db, runtime, enqueued, moved } = await obsolete(spy.port, "pending");
 // Everything a person's page or a stage call reads of the production, and every record of work done, as bytes.
 const seen = async () => {
  const view = await readStudioProductionView(db, ADDRESS, moved);
  return JSON.stringify({
   production: await db.get<Production>(hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)),
   head: await readStudioHead(db, ADDRESS), run: view.run, review: view.review, graph: view.evaluation?.graph,
   live: await readStudioLiveHead(db, ADDRESS), stageFence: await readStageSourceFence(db, ADDRESS),
   ledger: await readOperationLedger(db, ADDRESS.accountId, ADDRESS.productionId),
  });
 };
 const before = await seen();
 // The pass stops the moment the document is gone, as if the sweep died between the withdrawal and the enqueue of the check it unblocked.
 let jumped = false;
 const watching = watched(db, async () => { if ((await actionOf(db, enqueued.action.id)) === null) jumped = true; });
 const advance = await refreshStudioChecks(watching, ADDRESS, { ...runtime, clock: () => clock() + (jumped ? 2_000 : 0), untilMs: clock() + 1_000 });
 expect(jumped).toBe(true);
 expect(advance.deferred).toBe(true);
 expect(await actionOf(db, enqueued.action.id)).toBeNull();
 expect(await seen()).toBe(before);
 expect(allGateActions(db).some((action) => action.id === enqueued.action.id)).toBe(false);
 expect(spy.calls).toEqual([]);
 // The next sweep enqueues the check under B and decides it once; the withdrawal left nothing it has to undo.
 expect((await refreshStudioChecks(db, ADDRESS, runtime)).waiting).toEqual([]);
 expect(await owedStudioFreeChecks(db, ADDRESS, runtime)).toEqual([]);
 expectEachInspectionOnce(spy);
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
 await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: contract.artifactId, type: contract.type, baseRevision: contract.revision, content: { ...(contract.content as Record<string, Json>), prompt: "A recompiled prompt." }, author: OWNER, origin: "human_edit", summary: "Edit" }, { clock });
 await recompileStudioPlan(db, ADDRESS, { clock });
 const pointer = await readStudioPlanPointer(db, ADDRESS);
 expect(pointer?.revision).toBeGreaterThan(before.planRevision);
 await refreshStudioChecks(db, ADDRESS, runtime);
 const after = await readStudioHead(db, ADDRESS);
 expect(after?.planRevision).toBe(before.planRevision);
 expect(after?.planDigest).toBe(before.planDigest);
}, 180_000);

test("[R3-11] the action that blocks the others runs first even when it is later in the graph than the checks behind it, so no check behind it is attempted and refused", async () => {
 const { db, runtime, release } = await stale();
 const enqueued = await enqueueStudioGateAction(db, ADDRESS, { unit: { kind: "audio", id: "audio", params: {} }, gate: "technical", authority: "instrument", cost: "free" }, { ...OPTIONS, release });
 await claimAction(db, enqueued.action.id, enqueued.production.revision);
 // The precondition that makes the sort live: the graph lists the still's check before the audio's, so a pass that took them in graph order would try the still first and be refused.
 const owedOrder = (await owedStudioFreeChecks(db, ADDRESS, { ...runtime, clock: () => clock() + 10 * 60_000 })).map(idOf);
 expect(owedOrder.indexOf("shot/SH02/still")).toBeGreaterThanOrEqual(0);
 expect(owedOrder.indexOf("shot/SH02/still")).toBeLessThan(owedOrder.indexOf("audio/technical"));
 // The sweep ends as soon as one action has finished, so what it did first is all it did: the waits are not cleared by a second pass.
 let jumped = false;
 const lapsed = 10 * 60_000;
 const watching = watched(db, async () => { if ((await actionOf(db, enqueued.action.id))?.status === "succeeded") jumped = true; });
 const advance = await refreshStudioChecks(watching, ADDRESS, { ...runtime, clock: () => clock() + lapsed + (jumped ? 2_000 : 0), untilMs: clock() + lapsed + 1_000 });
 expect(await finishedUnits(db, advance)).toEqual(["audio/technical"]);
 expect(advance.waiting).toEqual([]);
 expect(advance.deferred).toBe(true);
}, 180_000);

// ---- Round 3: a take that is queued under the same release is run, not withdrawn ---------------------------------------------------------

test("[R3-4] a valid queued take is run, not withdrawn: the binding it was enqueued on is the one its release reads", async () => {
 const spy = recordingMeasure();
 const spend: Spend = (run) => withSpendGrant(grantTestSpend(), run);
 const db = new MemoryStateDatabase();
 const seeded = await seedF3(db, { clock, generatedTakeFrames: FLOW_TAKE_FRAMES, generatedMeasures: MEASURES });
 const release = seeded.release;
 await lockIntent(db, release);
 const world = runtimeOf(release, spend);
 for (const shotId of F3_SHOT_IDS) {
  await requireGenerated(db, world, shotId, "shot-still");
  await judgeStillGate(db, world, release, shotId);
 }
 await reviewStills(db, release, F3_SHOT_IDS, Object.fromEntries(F3_SHOT_IDS.map((shotId) => [shotId, "approve" as const])));
 await requireGenerated(db, world, "SH02", "take");
 const runtime: StudioAdvanceRuntime = { isProven: createIsProvenFromRegistry(loadControlsRegistry(studioGateControlsDir())), clock, leaseMs: 60_000, maxClockSkewMs: 1_000, release, measure: spy.port };
 // SH02's still is approved, and the take's free technical check is queued under this very release: its binding reads the approved still, which a plain binding state cannot.
 const queued = await enqueueStudioGateAction(db, ADDRESS, { unit: shotUnit("SH02"), gate: "technical", authority: "instrument", cost: "free" }, { ...OPTIONS, release });
 const traced = tracing(db);
 const advance = await refreshStudioChecks(traced.db, ADDRESS, runtime);
 expect(advance.waiting).toEqual([]);
 // The same action id finished with evidence: it was claimed and run where it stood. A withdrawal that deleted it and enqueued the id again would end in the same document, so the deletes are what the test reads.
 // The refresh deletes the checks of this production that did not pass (they stay owed); the queued take passed, so it is the one document that is not deleted.
 expect(traced.deleted).not.toContain(hostedActionPath(ADDRESS.accountId, queued.action.id));
 expect(await actionOf(db, queued.action.id)).toMatchObject({ id: queued.action.id, status: "succeeded" });
 expect(await finishedUnits(db, advance)).toContain("shot/SH02/technical");
 const evidence = (await readStudioProductionView(db, ADDRESS, release)).run?.evidence.filter((item) => item.evidenceId === queued.action.id) ?? [];
 expect(evidence).toHaveLength(1);
 expect((await owedStudioFreeChecks(db, ADDRESS, runtime)).map(idOf)).not.toContain("shot/SH02/technical");
}, 240_000);

// ---- Round 3: overlapping and superseded processes ---------------------------------------------------------------------------------------

test("[R3-5] a superseded release writes nothing while the current release's check is in flight", async () => {
 const spy = recordingMeasure();
 const { db, runtime: runtimeB, release: releaseA } = await stale(spy.port);
 const runtimeA: StudioAdvanceRuntime = { ...runtimeB, release: releaseA };
 const moved = movedPins(releaseA, "shot", ["still"], "release-b");
 const current: StudioAdvanceRuntime = { ...runtimeB, release: moved };
 await deploy(db, "101");
 let ran = false;
 let superseded: unknown = null;
 let untouched = false;
 // When B's enqueue has committed, process A (started from the run before B's) tries to refresh the same production.
 const watching = watched(db, async () => {
  if (ran || (await gateActionsOf(db)).length === 0) return;
  ran = true;
  const before = documentsOf(db);
  superseded = await refreshStudioChecks(as(db, "100"), ADDRESS, runtimeA).then(() => null, (error: unknown) => error);
  untouched = documentsOf(db) === before;
 });
 await refreshStudioChecks(as(watching, "101"), ADDRESS, current);
 expect(ran).toBe(true);
 expect(superseded).toBeInstanceOf(StudioRefreshSuperseded);
 expect(untouched).toBe(true);
 // B decided its check once, and the evidence is on B's binding alone.
 const evidence = await stillEvidenceOf(db, moved);
 expect(evidence).toHaveLength(1);
 expect(evidence[0]?.binding).toBe(await liveStillBinding(db, moved));
 expect(await owedStudioFreeChecks(db, ADDRESS, current)).toEqual([]);
 expectEachInspectionOnce(spy);
}, 240_000);

test("[R3-6] a deploy during A's pass stops A at its next write; B withdraws what A left and decides once", async () => {
 const spy = recordingMeasure();
 const { db, runtime: runtimeA, release: releaseA } = await stale(spy.port);
 const moved = movedPins(releaseA, "shot", ["still"], "release-b");
 const runtimeB: StudioAdvanceRuntime = { ...runtimeA, release: moved };
 await deploy(db, "100");
 let deployedB = false;
 // A is current when its pass starts. B's deploy revokes and records its generation after A's enqueue commits.
 const watching = watched(db, async () => {
  if (!deployedB && (await gateActionsOf(db)).length > 0) { deployedB = true; await deploy(db, "101"); }
 });
 const stopped: unknown = await refreshStudioChecks(as(watching, "100"), ADDRESS, runtimeA).then(() => null, (error: unknown) => error);
 expect(deployedB).toBe(true);
 expect(stopped).toBeInstanceOf(StudioRefreshSuperseded);
 // A's action is exactly as A left it: enqueued, never claimed, nothing run.
 const left = await gateActionsOf(db);
 expect(left.map((action) => action.status)).toEqual(["pending"]);
 expect(spy.calls).toEqual([]);
 await refreshStudioChecks(as(db, "101"), ADDRESS, runtimeB);
 expect(await actionOf(db, left[0]!.id)).toBeNull();
 expect(await owedStudioFreeChecks(db, ADDRESS, runtimeB)).toEqual([]);
 const evidence = await stillEvidenceOf(db, moved);
 expect(evidence).toHaveLength(1);
 expect(evidence[0]?.binding).not.toBe(bindingOf(left[0]!));
 expectEachInspectionOnce(spy);
}, 240_000);

test("[R3-7] after B, a rollback to A writes nothing, and a forward deploy with A's pins decides A's check", async () => {
 const spy = recordingMeasure();
 const { db, runtime: runtimeB, enqueued, release: releaseA } = await obsolete(spy.port, "pending");
 const runtimeA: StudioAdvanceRuntime = { ...runtimeB, release: releaseA };
 // A enqueued and died. B is deployed, withdraws A's action and decides the check on B's binding.
 await deploy(db, "101");
 await refreshStudioChecks(as(db, "101"), ADDRESS, runtimeB);
 expect(await actionOf(db, enqueued.action.id)).toBeNull();
 expect(await owedStudioFreeChecks(db, ADDRESS, runtimeB)).toEqual([]);
 // An instant rollback serves A again, and runs no deploy step: the generation still names B, so A refreshes nothing.
 const before = documentsOf(db);
 const refused: unknown = await refreshStudioChecks(as(db, "100"), ADDRESS, runtimeA).then(() => null, (error: unknown) => error);
 expect(refused).toBeInstanceOf(StudioRefreshSuperseded);
 expect(documentsOf(db)).toBe(before);
 // A deploy forward carries A's pins again. B only withdrew, so A's binding holds no evidence: the check is owed, and it is decided.
 expect((await stillEvidenceOf(db, releaseA)).map((item) => item.binding)).not.toContain(await liveStillBinding(db, releaseA));
 expect((await owedStudioFreeChecks(db, ADDRESS, runtimeA)).map(idOf)).toContain("shot/SH02/still");
 await deploy(db, "102");
 await refreshStudioChecks(as(db, "102"), ADDRESS, runtimeA);
 const liveA = await liveStillBinding(db, releaseA);
 const decided = (await stillEvidenceOf(db, releaseA)).filter((item) => item.binding === liveA);
 expect(decided).toHaveLength(1);
 expect(decided[0]).toMatchObject({ instrumentAvailable: true });
 expect(JSON.stringify((await actionOf(db, decided[0]!.evidenceId))?.result)).not.toContain("binding_moved");
 expect(decided[0]?.result).toBe("pass");
 expect(await owedStudioFreeChecks(db, ADDRESS, runtimeA)).toEqual([]);
 // The id is free again: the action that decided A's binding is the one A enqueued, enqueued afresh and finished.
 expect(await actionOf(db, enqueued.action.id)).toMatchObject({ status: "succeeded" });
}, 300_000);

test("[R3-8] two current sweeps over one obsolete action withdraw it once and decide once", async () => {
 const spy = recordingMeasure();
 const { db, runtime, enqueued, moved } = await obsolete(spy.port, "pending");
 await deploy(db, "101");
 const results = await Promise.allSettled([refreshStudioChecks(as(db, "101"), ADDRESS, runtime), refreshStudioChecks(as(db, "101"), ADDRESS, runtime)]);
 expect(results.map((result) => (result.status === "rejected" ? String(result.reason) : "fulfilled"))).toEqual(["fulfilled", "fulfilled"]);
 expect(await actionOf(db, enqueued.action.id)).toBeNull();
 expectEachInspectionOnce(spy);
 expect(await owedStudioFreeChecks(db, ADDRESS, runtime)).toEqual([]);
 expect(await stillEvidenceOf(db, moved)).toHaveLength(1);
}, 240_000);

test("[R3-9] a superseded finish is refused; the current release takes over after the lease", async () => {
 const spy = recordingMeasure();
 const { db, runtime: runtimeB, release: releaseA } = await stale(spy.port);
 const releaseB = movedPins(releaseA, "shot", ["still"], "release-b");
 const releaseC = movedPins(releaseA, "shot", ["still"], "release-c");
 const runtimeC: StudioAdvanceRuntime = { ...runtimeB, release: releaseC };
 await deploy(db, "101");
 let deployedC = false;
 // B claims its check, and C's deploy records its generation right after the claim commits: B stops at its next transaction (a read inside one counts), before its instrument sends.
 const watching = watched(db, async () => {
  if (!deployedC && (await gateActionsOf(db)).some((action) => action.status === "running")) { deployedC = true; await deploy(db, "102"); }
 });
 const finished: unknown = await refreshStudioChecks(as(watching, "101"), ADDRESS, { ...runtimeB, release: releaseB }).then(() => null, (error: unknown) => error);
 expect(deployedC).toBe(true);
 expect(finished).toBeInstanceOf(StudioRefreshSuperseded);
 // The measurement port, which stands for the inspection worker, was never called: the instrument sent nothing, and B recorded nothing either.
 expect(spy.calls).toEqual([]);
 expect(await stillEvidenceOf(db, releaseB)).toEqual([]);
 const abandoned = await gateActionsOf(db);
 expect(abandoned.some((action) => action.status === "running")).toBe(true);
 const callsBefore = spy.calls.length;
 // While B's lease is live, C leaves its action alone and every owed check is held.
 expect((await refreshStudioChecks(as(db, "102"), ADDRESS, runtimeC)).actions).toEqual([]);
 expect((await gateActionsOf(db)).some((action) => action.status === "running")).toBe(true);
 expect(spy.calls.length).toBe(callsBefore);
 // Once it lapses, C withdraws it and decides the check on C's binding.
 const lapsed: StudioAdvanceRuntime = { ...runtimeC, clock: () => clock() + 10 * 60_000 };
 await refreshStudioChecks(as(db, "102"), ADDRESS, lapsed);
 expect(await owedStudioFreeChecks(db, ADDRESS, lapsed)).toEqual([]);
 const evidence = await stillEvidenceOf(db, releaseC);
 expect(evidence).toHaveLength(1);
 expect(evidence[0]?.binding).toBe(await liveStillBinding(db, releaseC));
 expect((await stillEvidenceOf(db, releaseB)).map((item) => item.binding)).not.toContain(await liveStillBinding(db, releaseB));
}, 300_000);

test("[R3-9b] a binding that moves after the refresh claims it is released and withdrawn, not finished", async () => {
 const spy = recordingMeasure();
 const { db, runtime, release } = await stale(spy.port);
 let wrote = false;
 let claimedBinding: string | null = null;
 // A new attempt of SH02's still is written after the claim commits: the binding the action was enqueued on is not the live one when it runs.
 const watching = watched(db, async () => {
  const running = (await gateActionsOf(db)).find((action) => action.status === "running");
  if (wrote || running === undefined || !JSON.stringify(running.payload).includes('"gate":"still"')) return;
  wrote = true;
  claimedBinding = bindingOf(running);
  const state = await loadStudioBindingState(db, ADDRESS, release);
  const inputs = studioArtifactInputDigest(state, "shot-still/SH02/2");
  if (!inputs.ok) throw new Error(`the new still has no input digest: ${inputs.reasons.join("; ")}`);
  const digest = studioDigest({ test: "the second attempt of the SH02 still" });
  await ownMedia(db, digest, "image/png");
  await writeStudioArtifact(db, { lineage: { from: "no_recording_content" },
   ...ADDRESS, artifactId: "shot-still/SH02/2", type: "shot-still", baseRevision: null, content: null, digest, summary: "The second attempt", inputDigest: inputs.digest,
   author: { kind: "system", component: "studio.render" }, origin: "generation", operationId: `operation-${studioDigest({ test: "second" }).slice(7)}`,
   generator: { provider: "fal", model: "flux", parametersDigest: studioDigest({ p: 2 }), promptDigest: studioDigest({ q: 2 }), catalogRevision: loadProviderCatalog().revision },
  }, { clock });
 });
 const advance = await refreshStudioChecks(watching, ADDRESS, runtime);
 expect(wrote).toBe(true);
 expect(advance.waiting).toEqual([]);
 // Nothing was recorded on the binding the action was enqueued on, the action is gone, and the live binding was decided.
 const evidence = await stillEvidenceOf(db, release);
 expect(evidence.map((item) => item.binding)).not.toContain(claimedBinding);
 expect(evidence).toHaveLength(1);
 expect(evidence[0]?.binding).toBe(await liveStillBinding(db, release));
 expect(allGateActions(db).some((action) => bindingOf(action) === claimedBinding)).toBe(false);
 expect(await owedStudioFreeChecks(db, ADDRESS, runtime)).toEqual([]);
 expectEachInspectionOnce(spy);
}, 240_000);

// ---- Round 3: the deadline reaches the enqueue, and the send -----------------------------------------------------------------------------

test("[R3-10] a deadline reached during the enqueue's reads enqueues nothing", async () => {
 const spy = recordingMeasure();
 const { db, runtime } = await stale(spy.port);
 const productionPath = hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId);
 const before = await db.get<Production>(productionPath);
 expect(await gateActionsOf(db)).toEqual([]);
 const knownActions = allGateActions(db).length;
 let jumped = false;
 // No action is outstanding, so the enqueue is the first transaction that reads an action document. The clock moves as it does: the reads before it were in time, the clock the enqueue writes by is not.
 const beginning: StateDatabase = {
  get: <T>(path: string) => db.get<T>(path),
  listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
  transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body(new Proxy(tx, {
   get: (target, property) => {
    if (property === "get") return (path: string) => { if (path.includes("/actions/")) jumped = true; return target.get(path); };
    const member: unknown = Reflect.get(target, property);
    return typeof member === "function" ? member.bind(target) : member;
   },
  }))),
 };
 const advance = await refreshStudioChecks(beginning, ADDRESS, { ...runtime, clock: () => clock() + (jumped ? 2_000 : 0), untilMs: clock() + 1_000 });
 expect(jumped).toBe(true);
 expect(advance.deferred).toBe(true);
 expect(advance.actions).toEqual([]);
 expect(allGateActions(db)).toHaveLength(knownActions);
 expect(await db.get<Production>(productionPath)).toEqual(before);
 expect(spy.calls).toEqual([]);
 // A sweep with time left enqueues and decides each check once.
 await refreshStudioChecks(db, ADDRESS, runtime);
 expect(await owedStudioFreeChecks(db, ADDRESS, runtime)).toEqual([]);
 expectEachInspectionOnce(spy);
}, 180_000);

test("[R3-12] a check whose send is cut off is deferred, records nothing and releases its claim", async () => {
 let jumped = false;
 const cut: StudioMeasurePort = { async measure() { jumped = true; throw new StudioSendCutoff(); } };
 const { db, runtime, release } = await stale(cut);
 const before = documentsOf(db);
 const advance = await refreshStudioChecks(db, ADDRESS, { ...runtime, clock: () => clock() + (jumped ? 2_000 : 0), untilMs: clock() + 1_000 });
 expect(jumped).toBe(true);
 expect(advance.deferred).toBe(true);
 // The action was enqueued and claimed, then released: it is pending again under no owner, and no evidence or verdict was recorded.
 const left = await gateActionsOf(db);
 expect(left).toHaveLength(1);
 expect(left[0]).toMatchObject({ status: "pending", owner: null, claimId: null });
 expect(await stillEvidenceOf(db, release)).toEqual([]);
 expect(advance.actions.filter((item) => item.step === "finished")).toEqual([]);
 expect(documentsOf(db)).not.toBe(before);
 // The next sweep takes the pending action over and decides it.
 await refreshStudioChecks(db, ADDRESS, { ...runtime, measure: measure });
 expect(await owedStudioFreeChecks(db, ADDRESS, runtime)).toEqual([]);
}, 180_000);

test("[R4-58] a dependency chain longer than the pass limit is deferred, and the next visit finishes it", async () => {
 const spy = recordingMeasure();
 const { db, runtime, release } = await stale(spy.port);
 const claimed = new Set<string>();
 let writes = 0;
 // Every claim of SH02's still is followed by a new attempt of that still: the binding it was enqueued on moves under it, so a pass runs nothing to completion and the next pass owes the check again. The chain is one longer than the passes allowed.
 const watching = watched(db, async () => {
  const running = (await gateActionsOf(db)).find((action) => action.status === "running");
  if (running === undefined || !JSON.stringify(running.payload).includes('"gate":"still"') || claimed.has(running.id) || writes > STUDIO_REFRESH_MAX_PASSES) return;
  claimed.add(running.id);
  writes++;
  const id = `shot-still/SH02/${writes + 1}`;
  const state = await loadStudioBindingState(db, ADDRESS, release);
  const inputs = studioArtifactInputDigest(state, id);
  if (!inputs.ok) throw new Error(`the new still has no input digest: ${inputs.reasons.join("; ")}`);
  const digest = studioDigest({ test: `attempt ${writes + 1} of the SH02 still` });
  await ownMedia(db, digest, "image/png");
  await writeStudioArtifact(db, { lineage: { from: "no_recording_content" },
   ...ADDRESS, artifactId: id, type: "shot-still", baseRevision: null, content: null, digest, summary: `Attempt ${writes + 1}`, inputDigest: inputs.digest,
   author: { kind: "system", component: "studio.render" }, origin: "generation", operationId: `operation-${studioDigest({ test: id }).slice(7)}`,
   generator: { provider: "fal", model: "flux", parametersDigest: studioDigest({ p: writes }), promptDigest: studioDigest({ q: writes }), catalogRevision: loadProviderCatalog().revision },
  }, { clock });
 });
 const first = await refreshStudioChecks(watching, ADDRESS, runtime);
 expect(writes).toBe(STUDIO_REFRESH_MAX_PASSES);
 expect(first.deferred).toBe(true);
 expect(spy.calls).toEqual([]);
 // The chain's last link is still owed: nothing was abandoned, and the owed predicate names it.
 expect((await owedStudioFreeChecks(db, ADDRESS, runtime)).map(idOf)).toContain("shot/SH02/still");
 // The next visit meets no more writes, runs the check on the live binding once, and is not deferred.
 const second = await refreshStudioChecks(db, ADDRESS, runtime);
 expect(second.deferred).toBeUndefined();
 expect(await owedStudioFreeChecks(db, ADDRESS, runtime)).toEqual([]);
 expect(spy.calls.filter((call) => call.includes("decodes"))).toHaveLength(1);
}, 300_000);

// ---- Final review finding 8: a stalled handler of the old release cannot poison the new release's check after the drain -----------------------------------------

/** The store the deploy leaves: the incarnation of `key`, and with `drained` the drain record naming it. */
async function deployed(db: StateDatabase, key: string, drained: boolean): Promise<void> {
 const at = "2026-11-30T10:00:00.000Z";
 await db.transaction(async (tx) => {
  tx.set(STUDIO_RELEASE_INCARNATION_PATH, buildStudioReleaseIncarnation({ releaseKey: key, deployRunId: "900", attempt: "1", at }));
  if (drained) tx.set(STUDIO_RELEASE_DRAINED_PATH, buildStudioReleaseDrained({ incarnation: "900-1", deployRunId: "900", attempt: "1", at }));
 });
}
const stillCheck = { unit: shotUnit("SH02"), gate: "still", authority: "instrument", cost: "free" } as const;

test("[R4-65] a handler of the old release that wakes after the drain and claims the check the new release enqueued is refused: its claim is released, and the new release measures and settles", async () => {
 const spy = recordingMeasure();
 const { db, runtime, release: releaseA } = await stale(spy.port);
 const releaseB = movedPins(releaseA, "shot", ["still"], "release-b");
 await deployed(db, studioDigest(releaseB), true);
 // The new release's refresh has enqueued SH02's still check under its pin. The old release's handler reads its own view of the binding, which is the old one.
 const enqueued = await enqueueStudioGateAction(db, ADDRESS, stillCheck, { ...OPTIONS, release: releaseB });
 await advanceStudio(db, ADDRESS, { ...runtime, release: releaseA, drainGuard: true }).catch(() => undefined);
 // Nothing settled it: no verdict on the new binding, no measurement, and the claim it took is released. The action's epoch advanced (it was claimed, then released), so an exception swallowed before the claim cannot pass this.
 expect(await actionOf(db, enqueued.action.id)).toMatchObject({ status: "pending", owner: null, claimId: null });
 expect((await actionOf(db, enqueued.action.id))?.epoch).toBeGreaterThan(enqueued.action.epoch);
 expect(await stillEvidenceOf(db, releaseB)).toEqual([]);
 expect(spy.calls).toEqual([]);
 // The new release measures it and settles it on its own binding.
 const runtimeB: StudioAdvanceRuntime = { ...runtime, release: releaseB };
 await refreshStudioChecks(db, ADDRESS, runtimeB);
 expect(await owedStudioFreeChecks(db, ADDRESS, runtimeB)).toEqual([]);
 expect(spy.calls.filter((call) => call.includes("decodes"))).toHaveLength(1);
 const evidence = await stillEvidenceOf(db, releaseB);
 expect(evidence).toHaveLength(1);
 expect(evidence[0]).toMatchObject({ result: "pass", instrumentAvailable: true, binding: await liveStillBinding(db, releaseB) });
}, 300_000);

test("[R4-65] the reviewer's case, through the installed production port: the old release's replay releases the pending check, goes on into the production driver, and still cannot settle it; the new release measures and passes", async () => {
 const spy = recordingMeasure();
 const { db, runtime, release: releaseA } = await stale(spy.port);
 const releaseB = movedPins(releaseA, "shot", ["still"], "release-b");
 await deployed(db, studioDigest(releaseB), true);
 const enqueued = await enqueueStudioGateAction(db, ADDRESS, stillCheck, { ...OPTIONS, release: releaseB });
 // The old service: a studio runtime of release A with the rollout id of its build, and the production port the hosted app installs (app.ts).
 const identity = { database: "projects/p/databases/studio", sourceRevision: "0123456789abcdef0123456789abcdef01234567", rolloutId: "c0123456789ab-800-1" } as NonNullable<StudioRuntime["identity"]>;
 const old: StudioRuntime = { db, clock, leaseMs: 60_000, maxClockSkewMs: 1_000, isProven: runtime.isProven, interpreter: null, agentReadiness: fixedAgentReadiness(), release: releaseA, measure: spy.port, identity, production: createStudioProductionPort() };
 // A late journal replay of an act: the intent step releases the claim, then the production driver finds the same pending check and runs it through its default gate runner.
 const delivered = await afterStudioAct(old, ADDRESS, { kind: "work_finished", workId: "w-late" }, null).then(() => null, (error: unknown) => error);
 // It reached the production driver (which keeps its act and waits) and the driver's own gate runner did not settle the check.
 expect(delivered).toBeInstanceOf(StudioProductionWaiting);
 const left = await actionOf(db, enqueued.action.id);
 expect(left).toMatchObject({ status: "pending", owner: null, claimId: null });
 expect(left?.epoch).toBeGreaterThan(enqueued.action.epoch);
 expect(await stillEvidenceOf(db, releaseB)).toEqual([]);
 expect(spy.calls).toEqual([]);
 const runtimeB: StudioAdvanceRuntime = { ...runtime, release: releaseB };
 await refreshStudioChecks(db, ADDRESS, runtimeB);
 expect(await owedStudioFreeChecks(db, ADDRESS, runtimeB)).toEqual([]);
 const evidence = await stillEvidenceOf(db, releaseB);
 expect(evidence).toHaveLength(1);
 expect(evidence[0]).toMatchObject({ result: "pass", instrumentAvailable: true, binding: await liveStillBinding(db, releaseB) });
}, 300_000);

test("[R4-65] a process the drain record names is not refused, with no drain record nothing is refused, and a job (no service admission) is never refused: the moved binding finishes as before", async () => {
 for (const record of ["names this process", "none", "job"] as const) {
  const spy = recordingMeasure();
  const { db, runtime, release: releaseA } = await stale(spy.port);
  const releaseB = movedPins(releaseA, "shot", ["still"], "release-b");
  // The drain record names release B's incarnation (or there is none). The action sits on the binding of the release the process is not.
  if (record !== "none") await deployed(db, studioDigest(releaseB), true);
  const enqueued = await enqueueStudioGateAction(db, ADDRESS, stillCheck, { ...OPTIONS, release: record === "names this process" ? releaseA : releaseB });
  await advanceStudio(db, ADDRESS, { ...runtime, release: record === "names this process" ? releaseB : releaseA, ...(record === "job" ? {} : { drainGuard: true as const }) }).catch(() => undefined);
  const settled = await actionOf(db, enqueued.action.id);
  expect(settled?.status).not.toBe("pending");
  expect(JSON.stringify(settled?.result)).toContain("binding_moved");
 }
}, 300_000);
