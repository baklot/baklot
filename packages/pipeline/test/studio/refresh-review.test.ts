import { randomUUID } from "node:crypto";
import { expect, test } from "bun:test";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../../core/src/measurability.ts";
import type { StudioGateRelease } from "../../../core/src/studio/gate-release.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, ProductionRepository, type Action, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { studioDigest, shotUnit } from "../../src/hosted/studio/contract.ts";
import { enqueueStudioGateAction, loadStudioBindingState, readStudioProductionView } from "../../src/hosted/studio/controller.ts";
import { loadStudioArtifacts, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { studioArtifactInputDigest } from "../../src/hosted/studio/graph.ts";
import { STUDIO_DEPENDENCY_GRAPH, type StudioEvidenceNode } from "../../src/hosted/studio/dependency-graph.ts";
import { STUDIO_GATE_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import { loadStudioCheckCalls } from "../../src/hosted/studio/control-standing.ts";
import { studioEvidenceNodes } from "../../src/hosted/studio/graph.ts";
import { STUDIO_INSTRUMENTS, type StudioMediaInstrumentEntry } from "../../src/hosted/studio/instruments/index.ts";
import type { StudioMeasurePort, StudioMeasureRequest } from "../../src/hosted/studio/instruments/media/port.ts";
import { advanceStudio, instrumentOutcome, owedStudioFreeChecks, refreshStudioChecks, runStudioGate, StudioGateNotSettled, type StudioAdvanceRuntime } from "../../src/hosted/studio/loop.ts";
import { buildStudioDeployGeneration, STUDIO_DEPLOY_GENERATION_PATH, studioRolloutFenceOf } from "../../src/hosted/studio/hold-writer-cutover.ts";
import { admitStudioSend, assertStudioSendCutoff, StudioSendCutoff } from "../../src/hosted/studio/send-cutoff.ts";
import { studioRefreshFencedDatabase, StudioRefreshSuperseded } from "../../src/hosted/studio/work-index.ts";
import { ADDRESS, clock, FLOW_TAKE_FRAMES, generate, lockIntent, OPTIONS, ownMedia, runtimeOf } from "./fixtures/produce-flow.ts";
import { seedF3 } from "./fixtures/produce-production.ts";
import { loadProviderCatalog } from "../../src/hosted/provider-catalog.ts";

/**
 * Round 3 review: the cases a mechanism review found the first build did not hold. Each test names the behaviour it protects; the mutation receipts
 * (~/d1-notes/mut-r4-*.txt) say which edit each one fails without.
 */

const MEASURES = { medium: "photoreal", renderStyle: "natural light", forbidText: false, clauses: [], tracks: [] };
const REVISION = "0123456789abcdef0123456789abcdef01234567";

const passing = (request: StudioMeasureRequest) => ({
 checks: request.checks.map((check) => ({
  check, result: "pass" as const, reasons: [],
  measured: { command: ["fixture"], input: request.subject.files.map((file) => file.label), sha256: request.subject.files[0]!.digest, values: {}, ran: "2026-11-24T00:00:00.000Z", tool: "fixture", toolVersion: "1", read: null },
 })),
});

/** A port that records every request it serves, and answers as `answer` says (default: every check passes). */
function port(answer: (request: StudioMeasureRequest, calls: number) => Promise<ReturnType<typeof passing> | { readonly unavailable: string }> = async (request) => passing(request)): { readonly port: StudioMeasurePort; readonly calls: string[] } {
 const calls: string[] = [];
 return { calls, port: { async measure(request: StudioMeasureRequest) { calls.push(`${request.subject.files.map((file) => file.digest).join("+")}|${request.checks.join(",")}`); return answer(request, calls.length); } } };
}

async function stale(measure: StudioMeasurePort) {
 const db = new MemoryStateDatabase();
 const seeded = await seedF3(db, { clock, generatedTakeFrames: FLOW_TAKE_FRAMES, generatedMeasures: MEASURES });
 await lockIntent(db, seeded.release);
 await generate(db, runtimeOf(seeded.release, async (run) => run()), "SH02", "shot-still");
 const runtime: StudioAdvanceRuntime = { isProven: createIsProvenFromRegistry(loadControlsRegistry()), clock, leaseMs: 60_000, maxClockSkewMs: 1_000, release: seeded.release, measure };
 return { db, runtime, release: seeded.release };
}

function movedPins(base: StudioGateRelease, unitKind: string, gates: readonly string[], tag: string): StudioGateRelease {
 const names = new Set((STUDIO_DEPENDENCY_GRAPH.evidence as readonly StudioEvidenceNode[])
  .filter((node) => node.unitKind === unitKind && gates.includes(node.gate) && node.authority === "instrument").map((node) => node.instrument));
 return { ...base, instruments: Object.fromEntries(Object.entries(base.instruments).map(([id, entry]) =>
  names.has(id) && entry.implementationDigest !== null ? [id, { ...entry, implementationDigest: studioDigest({ tag, id }) }] : [id, entry])) };
}

const deploy = (db: MemoryStateDatabase, run: string): Promise<void> =>
 db.transaction(async (tx) => tx.set(STUDIO_DEPLOY_GENERATION_PATH, buildStudioDeployGeneration({ deployRunId: run, attempt: "1", at: "2026-11-30T10:00:00.000Z" })));
const identityOf = (run: string) => ({ database: "projects/p/databases/studio", sourceRevision: REVISION, rolloutId: `c${REVISION.slice(0, 12)}-${run}-1` });
const fenceOf = (db: StateDatabase, run: string) => studioRolloutFenceOf({ db, identity: identityOf(run) });
const as = (db: StateDatabase, run: string): StateDatabase => studioRefreshFencedDatabase(db, fenceOf(db, run));

const gateActionsOf = async (db: StateDatabase): Promise<Action[]> =>
 (await db.listActions(hostedAccountKey(ADDRESS.accountId), ADDRESS.productionId)).filter((action) => action.kind === STUDIO_GATE_ACTION_KIND);
const actionOf = (db: StateDatabase, id: string): Promise<Action | null> => db.get<Action>(hostedActionPath(ADDRESS.accountId, id));
const stillEvidenceOf = async (db: StateDatabase, release: StudioGateRelease) =>
 ((await readStudioProductionView(db, ADDRESS, release)).run?.evidence ?? [])
  .filter((item) => item.unitId === "shot/SH02" && item.gate === "still" && item.authority === "instrument" && item.cost === "free")
  .map((item) => ({ binding: studioDigest(item.binding), result: item.result, instrumentAvailable: item.instrumentAvailable }));
const liveStillBinding = async (db: StateDatabase, release: StudioGateRelease): Promise<string> =>
 studioDigest((await readStudioProductionView(db, ADDRESS, release)).evaluation?.units.find((unit) => unit.unit.id === "shot/SH02")?.instrumentBindings["still"]?.free);
const productionPath = hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId);

/** A database that runs `before` ahead of the first transaction opened after the outstanding actions were listed (the withdrawal's own), and records every path any transaction deletes. */
function racing(db: StateDatabase, before: () => Promise<void>, onRead?: (path: string, state: { inWithdrawal: boolean }) => void): { readonly db: StateDatabase; readonly deleted: string[] } {
 const deleted: string[] = [];
 let listed = false, ran = false;
 const state = { inWithdrawal: false };
 return {
  deleted,
  db: {
   get: <T>(path: string) => db.get<T>(path),
   listActions: async (accountKey, productionId) => { const actions = await db.listActions(accountKey, productionId); if (actions.length > 0) listed = true; return actions; },
   transaction: async <T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> => {
    if (listed && !ran) { ran = true; await before(); state.inWithdrawal = true; }
    return db.transaction((tx) => body(new Proxy(tx, {
     get: (target, property) => {
      if (property === "delete") return (path: string) => { deleted.push(path); return target.delete(path); };
      if (property === "get" && onRead !== undefined) return (path: string) => { onRead(path, state); return target.get(path); };
      const member: unknown = Reflect.get(target, property);
      return typeof member === "function" ? member.bind(target) : member;
     },
    })));
   },
  },
 };
}

/** A production whose still check release A enqueued, and the runtime of release B, which moved the still instruments' pins. */
async function obsolete(measure: StudioMeasurePort) {
 const { db, runtime, release } = await stale(measure);
 const enqueued = await enqueueStudioGateAction(db, ADDRESS, { unit: shotUnit("SH02"), gate: "still", authority: "instrument", cost: "free" }, { ...OPTIONS, release });
 const moved = movedPins(release, "shot", ["still"], "release-b");
 return { db, runtime: { ...runtime, release: moved } as StudioAdvanceRuntime, enqueued, moved, release };
}

// ---- Finding 3: the withdrawal compares everything it judged by when it deletes ------------------------------------------------------------

test("[R4-3] a check enqueued, or a prerequisite finished, after the withdrawal read its view leaves the action where it is, and the next pass withdraws it", async () => {
 const spy = port();
 const { db, runtime, enqueued, moved } = await obsolete(spy.port);
 const before = studioDigest(await actionOf(db, enqueued.action.id));
 // Something moves the production between the view read and the delete: the revision is the one record every enqueue and every finish bumps.
 const bumped = racing(db, async () => {
  await db.transaction(async (tx) => { const production = await tx.get<Production>(productionPath); tx.set(productionPath, { ...production!, revision: production!.revision + 1 }); });
 });
 await refreshStudioChecks(bumped.db, ADDRESS, runtime);
 expect(bumped.deleted).toEqual([]);
 expect(studioDigest(await actionOf(db, enqueued.action.id))).toBe(before);
 expect(spy.calls).toEqual([]);
 // Nothing moves now: the next pass withdraws the action and decides the check on B's binding, once.
 await refreshStudioChecks(db, ADDRESS, runtime);
 expect(await actionOf(db, enqueued.action.id)).toBeNull();
 const evidence = await stillEvidenceOf(db, moved);
 expect(evidence).toHaveLength(1);
 expect(evidence[0]?.binding).toBe(await liveStillBinding(db, moved));
}, 240_000);

test("[R4-3] an action that changed in any way after the withdrawal listed it is not the one judged obsolete, and is not deleted", async () => {
 const spy = port();
 const { db, runtime, enqueued } = await obsolete(spy.port);
 const changed = racing(db, async () => {
  const path = hostedActionPath(ADDRESS.accountId, enqueued.action.id);
  await db.transaction(async (tx) => { const action = await tx.get<Action>(path); tx.set(path, { ...action!, updatedAtMs: action!.updatedAtMs + 1 }); });
 });
 await refreshStudioChecks(changed.db, ADDRESS, runtime);
 expect(changed.deleted).toEqual([]);
 expect(await actionOf(db, enqueued.action.id)).not.toBeNull();
}, 240_000);

// ---- Round 3, R3-8: another sweep withdrew the action this sweep was about to claim -------------------------------------------------------------

test("[R4-8] an action deleted between this sweep's read and its claim is not claimed and not an error: a later pass enqueues the check again and decides it once", async () => {
 const spy = port();
 const { db, runtime, release } = await stale(spy.port);
 // The action is valid for this release: the withdrawal leaves it, the owed check names it, and the other sweep deletes it just before the claim.
 const queued = await enqueueStudioGateAction(db, ADDRESS, { unit: shotUnit("SH02"), gate: "still", authority: "instrument", cost: "free" }, { ...OPTIONS, release });
 let withdrawn = false;
 const deletes = racing(db, async () => {
  withdrawn = true;
  await db.transaction(async (tx) => tx.delete(hostedActionPath(ADDRESS.accountId, queued.action.id)));
 });
 // The claim finds the action gone: that is "not claimed", not an error, and a later pass of the same call enqueues the check again and decides it.
 const first = await refreshStudioChecks(deletes.db, ADDRESS, runtime);
 expect(withdrawn).toBe(true);
 expect(first.actions.filter((item) => item.step === "enqueued" && item.actionId === queued.action.id)).toHaveLength(1);
 const evidence = await stillEvidenceOf(db, release);
 expect(evidence).toHaveLength(1);
 expect(spy.calls.length).toBe(new Set(spy.calls).size);
 expect(await owedStudioFreeChecks(db, ADDRESS, runtime)).toEqual([]);
}, 240_000);

// ---- Finding 12: the deadline is read again right before the delete -------------------------------------------------------------------------

test("[R4-12] a deadline that passes while the withdrawal reads its commit fence leaves the action where it is", async () => {
 const spy = port();
 const { db, runtime, enqueued } = await obsolete(spy.port);
 let jumped = false, sawAction = false;
 const reading = racing(db, async () => undefined, (path, state) => {
  // The withdrawal's own reads of the action and the clock pass in time; the reads of the commit fence that follow spend the window.
  if (!state.inWithdrawal) return;
  if (path.includes(`/actions/`)) sawAction = true;
  else if (sawAction && (path.includes("/productions/") || path.includes("studio"))) jumped = true;
 });
 const advance = await refreshStudioChecks(reading.db, ADDRESS, { ...runtime, clock: () => clock() + (jumped ? 5_000 : 0), untilMs: clock() + 3_000 });
 expect(jumped).toBe(true);
 expect(advance.deferred).toBe(true);
 expect(reading.deleted).toEqual([]);
 expect(await actionOf(db, enqueued.action.id)).not.toBeNull();
}, 240_000);

// ---- Finding 13: a measurement that could not be made is not recorded ------------------------------------------------------------------------

test("[R4-13] a worker that was down records nothing and releases the claim; the next pass decides the check", async () => {
 let down = true;
 const spy = port(async (request) => down ? { unavailable: "instrument_unavailable: the inspection worker did not answer" } : passing(request));
 const { db, runtime, release } = await stale(spy.port);
 const advance = await refreshStudioChecks(db, ADDRESS, runtime);
 expect(spy.calls.length).toBeGreaterThan(0);
 // No verdict of any kind: the check is still owed, and the action it ran under is pending with no holder.
 expect(advance.actions.filter((item) => item.step === "finished")).toEqual([]);
 expect(await stillEvidenceOf(db, release)).toEqual([]);
 expect((await owedStudioFreeChecks(db, ADDRESS, runtime)).map((item) => `${item.unitId}/${item.gate}`)).toContain("shot/SH02/still");
 const left = await gateActionsOf(db);
 expect(left).toHaveLength(1);
 expect(left[0]).toMatchObject({ status: "pending", owner: null, claimId: null });
 down = false;
 await refreshStudioChecks(db, ADDRESS, runtime);
 const evidence = await stillEvidenceOf(db, release);
 expect(evidence).toHaveLength(1);
 expect(evidence[0]).toMatchObject({ result: "pass", instrumentAvailable: true });
 expect(await owedStudioFreeChecks(db, ADDRESS, runtime)).toEqual([]);
}, 240_000);

// ---- Finding 6: admitted inspections finish before the claim is released --------------------------------------------------------------------

test("[R4-6] a subject cut off while a sibling's request is still on the wire does not release the claim until that request has finished", async () => {
 const { db, release } = await stale(port().port);
 const state = (await readStudioProductionView(db, ADDRESS, release)).state;
 const node = studioEvidenceNodes(state).find((item) => item.unitKind === "shot" && item.gate === "still" && item.authority === "instrument" && STUDIO_INSTRUMENTS[item.instrument]?.kind === "media");
 expect(node).toBeDefined();
 const entry = STUDIO_INSTRUMENTS[node!.instrument] as StudioMediaInstrumentEntry;
 // The unit gives the instrument two subjects, as audio does (one per recording, one per take).
 const doubled: StudioMediaInstrumentEntry = { ...entry, subject: (inner, unit) => {
  const subjects = entry.subject(inner, unit);
  return "unavailable" in subjects ? subjects : { subjects: [subjects.subjects[0]!, subjects.subjects[0]!] };
 } };
 const onWire = Promise.withResolvers<void>();
 let requests = 0;
 const measure: StudioMeasurePort = { async measure(request) {
  requests++;
  if (requests === 1) { await onWire.promise; return passing(request); }
  throw new StudioSendCutoff();
 } };
 const confirmed = await loadStudioCheckCalls(db, release, loadProviderCatalog().entries);
 let settled = false;
 const running = Promise.resolve(instrumentOutcome(state, shotUnit("SH02"), "still", "action", release, { isProven: createIsProvenFromRegistry(loadControlsRegistry()), catalog: loadProviderCatalog().entries },
  { confirmed, nodes: [node!], measure, registry: { ...STUDIO_INSTRUMENTS, [node!.instrument]: doubled }, retryUnavailable: true })).then(() => "recorded", (error: unknown) => error).finally(() => { settled = true; });
 // Let the second subject fail: the first is still on the wire, so nothing has been returned yet.
 for (let turn = 0; turn < 50; turn++) await Promise.resolve();
 expect(requests).toBe(2);
 expect(settled).toBe(false);
 onWire.resolve();
 expect(await running).toBeInstanceOf(StudioSendCutoff);
}, 240_000);

// ---- Finding 1: the last boundary before a request ------------------------------------------------------------------------------------------

/** A port that does what the production port does at its boundary: it asks the cutoff's admission inside a transaction, reads the deadline, and only then counts the request. */
function admittingPort(db: StateDatabase, before: () => Promise<void>, after: () => Promise<void> = async () => undefined): { readonly port: StudioMeasurePort; readonly calls: string[] } {
 const sent = port(async (request) => { await after(); return passing(request); });
 return {
  calls: sent.calls,
  port: { async measure(request) {
   await before();
   await db.transaction(async (tx) => { await admitStudioSend(tx); });
   assertStudioSendCutoff();
   return sent.port.measure(request);
  } },
 };
}

test("[R4-1] a deploy that lands between the engine's last check and the request starts no request, and the claim is released", async () => {
 const { db, runtime, release } = await stale(port().port);
 await deploy(db, "101");
 const gate = admittingPort(db, async () => { await deploy(db, "102"); });
 const advance = await refreshStudioChecks(as(db, "101"), ADDRESS, { ...runtime, measure: gate.port, rolloutFence: fenceOf(db, "101"), releaseDb: db }).then(() => null, (error: unknown) => error);
 // The request was never counted: the admission read the new generation inside the port's own transaction.
 expect(gate.calls).toEqual([]);
 expect(advance === null || advance instanceof StudioRefreshSuperseded).toBe(true);
 expect(await stillEvidenceOf(db, release)).toEqual([]);
 const left = await gateActionsOf(db);
 expect(left).toHaveLength(1);
 expect(left[0]).toMatchObject({ status: "pending", owner: null, claimId: null });
}, 240_000);

test("[R4-1] a deploy that lands after the request started lets it finish, records nothing, and does not leave the claim held", async () => {
 const { db, runtime, release } = await stale(port().port);
 await deploy(db, "101");
 const gate = admittingPort(db, async () => undefined, async () => { await deploy(db, "102"); });
 const outcome: unknown = await refreshStudioChecks(as(db, "101"), ADDRESS, { ...runtime, measure: gate.port, rolloutFence: fenceOf(db, "101"), releaseDb: db }).then(() => null, (error: unknown) => error);
 // The request was admitted while the process was current, so it ran; its finish is refused and its result is never recorded.
 expect(gate.calls.length).toBe(1);
 expect(outcome).toBeInstanceOf(StudioRefreshSuperseded);
 expect(await stillEvidenceOf(db, release)).toEqual([]);
 const left = await gateActionsOf(db);
 expect(left).toHaveLength(1);
 expect(left[0]).toMatchObject({ status: "pending", owner: null, claimId: null });
}, 240_000);

// ---- Finding 2: a superseded process does not settle what a newer rollout enqueued -----------------------------------------------------------

test("[R4-2] release A's ordinary continuation cannot settle the check release B enqueued as moved: the action stays pending and B runs it", async () => {
 const spy = port();
 const { db, runtime, release } = await stale(spy.port);
 const moved = movedPins(release, "shot", ["still"], "release-b");
 // B is deployed and has enqueued its check on its own binding. A (the earlier rollout, its pins the earlier ones) is still serving and runs its ordinary loop.
 await deploy(db, "101");
 const queued = await enqueueStudioGateAction(db, ADDRESS, { unit: shotUnit("SH02"), gate: "still", authority: "instrument", cost: "free" }, { ...OPTIONS, release: moved });
 await advanceStudio(db, ADDRESS, { ...runtime, release, rolloutFence: fenceOf(db, "100") }).catch(() => undefined);
 const kept = await actionOf(db, queued.action.id);
 expect(kept?.status).toBe("pending");
 expect(await stillEvidenceOf(db, moved)).toEqual([]);
 expect(await stillEvidenceOf(db, release)).toEqual([]);
 // B runs its check on its own binding, once.
 await refreshStudioChecks(as(db, "101"), ADDRESS, { ...runtime, release: moved, rolloutFence: fenceOf(db, "101") });
 const evidence = await stillEvidenceOf(db, moved);
 expect(evidence).toHaveLength(1);
 expect(evidence[0]?.binding).toBe(await liveStillBinding(db, moved));
 expect(spy.calls.length).toBe(new Set(spy.calls).size);
}, 300_000);

// ---- Q1: who may record binding_moved --------------------------------------------------------------------------------------------------------

/** A claim with its own id each time, so a claim after a release is a new claim and not a replay of the first. */
async function claimFresh(db: StateDatabase, actionId: string): Promise<{ readonly lease: NonNullable<Awaited<ReturnType<ProductionRepository["claim"]>>>; readonly revision: number }> {
 const repository = new ProductionRepository(db, ADDRESS.accountId, { maxClockSkewMs: 1_000, clock });
 const production = await repository.getProduction(ADDRESS.productionId);
 const lease = await repository.claim(ADDRESS.productionId, actionId, production!.revision, "runner", randomUUID(), 60_000);
 if (lease === null) throw new Error(`${actionId} could not be claimed`);
 return { lease, revision: production!.revision };
}

/** A new attempt of SH02's still: the production moved under a claim that was enqueued on the earlier one. The pins are the same. */
async function moveStill(db: StateDatabase, release: StudioGateRelease): Promise<void> {
 const state = await loadStudioBindingState(db, ADDRESS, release);
 const latest = (await loadStudioArtifacts(db, ADDRESS)).filter((item) => item.artifactId.startsWith("shot-still/SH02/")).length;
 const inputs = studioArtifactInputDigest(state, `shot-still/SH02/${latest}`);
 if (!inputs.ok) throw new Error(`the new still has no input digest: ${inputs.reasons.join("; ")}`);
 const digest = studioDigest({ test: "another attempt of the SH02 still", latest });
 await ownMedia(db, digest, "image/png");
 await writeStudioArtifact(db, {
  ...ADDRESS, artifactId: `shot-still/SH02/${latest + 1}`, type: "shot-still", baseRevision: null, content: null, digest, summary: "Another attempt", inputDigest: inputs.digest,
  author: { kind: "system", component: "studio.render" }, origin: "generation", operationId: `operation-${studioDigest({ test: "attempt", latest }).slice(7)}`,
  generator: { provider: "fal", model: "flux", parametersDigest: studioDigest({ p: latest }), promptDigest: studioDigest({ q: latest }), catalogRevision: loadProviderCatalog().revision },
 }, { clock });
}

/** What a job is: a process with no rollout of its own, which the deploy generation never names. */
const jobFence = (db: StateDatabase) => studioRolloutFenceOf({ db, identity: undefined });

test("[R4-20] a job settles a move of the production itself as binding_moved on the action's own binding: the pins are the ones it runs, so the move is true under any release", async () => {
 const spy = port();
 const { db, runtime, release } = await stale(spy.port);
 await deploy(db, "101");
 const enqueued = await enqueueStudioGateAction(db, ADDRESS, { unit: shotUnit("SH02"), gate: "still", authority: "instrument", cost: "free" }, { ...OPTIONS, release });
 const { lease, revision } = await claimFresh(db, enqueued.action.id);
 await moveStill(db, release);
 const finished = await runStudioGate(db, ADDRESS, lease, revision, { ...runtime, rolloutFence: jobFence(db) });
 expect(finished.evidence.result).toBe("env_blocked");
 const settled = await actionOf(db, enqueued.action.id);
 expect(settled?.status).toBe("succeeded");
 expect(JSON.stringify(settled?.result)).toContain("binding_moved");
 expect(spy.calls).toEqual([]);
}, 240_000);

test("[R4-21] an action enqueued under newer pins is released by a job and by a service the generation no longer names, with no evidence; the current service then passes it", async () => {
 const spy = port();
 const { db, runtime, release } = await stale(spy.port);
 const newer = movedPins(release, "shot", ["still"], "release-b");
 await deploy(db, "101");
 const enqueued = await enqueueStudioGateAction(db, ADDRESS, { unit: shotUnit("SH02"), gate: "still", authority: "instrument", cost: "free" }, { ...OPTIONS, release: newer });
 // The older process rebuilds the binding under its own pins: they differ from the action's, so neither a job nor an older service may say the production moved.
 for (const [who, fence] of [["a job", jobFence(db)], ["a superseded service", fenceOf(db, "100")]] as const) {
  const { lease, revision } = await claimFresh(db, enqueued.action.id);
  const refused: unknown = await runStudioGate(db, ADDRESS, lease, revision, { ...runtime, release, rolloutFence: fence }).then(() => null, (error: unknown) => error);
  expect({ who, refused: refused instanceof StudioGateNotSettled }).toEqual({ who, refused: true });
  const pending = await actionOf(db, enqueued.action.id);
  expect({ who, status: pending?.status, owner: pending?.owner }).toEqual({ who, status: "pending", owner: null });
  expect(await stillEvidenceOf(db, newer)).toEqual([]);
 }
 // The current service runs it on the live binding.
 const { lease, revision } = await claimFresh(db, enqueued.action.id);
 const finished = await runStudioGate(db, ADDRESS, lease, revision, { ...runtime, release: newer, rolloutFence: fenceOf(db, "101") });
 expect(finished.evidence.result).toBe("pass");
 const evidence = await stillEvidenceOf(db, newer);
 expect(evidence).toHaveLength(1);
 expect(evidence[0]?.binding).toBe(await liveStillBinding(db, newer));
}, 300_000);

test("[R4-23] a runtime with no rollout fence does not settle a move of pins", async () => {
 const spy = port();
 const { db, runtime, release } = await stale(spy.port);
 const newer = movedPins(release, "shot", ["still"], "release-b");
 const enqueued = await enqueueStudioGateAction(db, ADDRESS, { unit: shotUnit("SH02"), gate: "still", authority: "instrument", cost: "free" }, { ...OPTIONS, release: newer });
 const { lease, revision } = await claimFresh(db, enqueued.action.id);
 const refused: unknown = await runStudioGate(db, ADDRESS, lease, revision, { ...runtime, release }).then(() => null, (error: unknown) => error);
 expect(refused).toBeInstanceOf(StudioGateNotSettled);
 expect((await actionOf(db, enqueued.action.id))?.status).toBe("pending");
 expect(await stillEvidenceOf(db, newer)).toEqual([]);
}, 240_000);

test("[R4-24] a generation written after the early read but before the finish commits refuses the settlement", async () => {
 const spy = port();
 const { db, runtime, release } = await stale(spy.port);
 const newer = movedPins(release, "shot", ["still"], "release-b");
 await deploy(db, "100");
 const enqueued = await enqueueStudioGateAction(db, ADDRESS, { unit: shotUnit("SH02"), gate: "still", authority: "instrument", cost: "free" }, { ...OPTIONS, release: newer });
 const { lease, revision } = await claimFresh(db, enqueued.action.id);
 let fired = false;
 // The service is current when the engine reads the generation first; a deploy lands right after that read, before the finish transaction.
 const racing: StateDatabase = {
  get: async <T>(path: string) => {
   const found = await db.get<T>(path);
   if (!fired && path === STUDIO_DEPLOY_GENERATION_PATH) { fired = true; await deploy(db, "101"); }
   return found;
  },
  listActions: (key, id) => db.listActions(key, id),
  transaction: (body) => db.transaction(body),
 };
 const refused: unknown = await runStudioGate(racing, ADDRESS, lease, revision, { ...runtime, release, rolloutFence: fenceOf(racing, "100") }).then(() => null, (error: unknown) => error);
 expect(fired).toBe(true);
 expect(refused).toBeInstanceOf(StudioGateNotSettled);
 expect((await actionOf(db, enqueued.action.id))?.status).toBe("pending");
 expect(await stillEvidenceOf(db, newer)).toEqual([]);
}, 240_000);
