import { randomUUID } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { grantTestSpend, withSpendGrant } from "../../../packages/core/src/spend-authority.ts";
import { STUDIO_DEPENDENCY_GRAPH, type StudioEvidenceNode } from "../../../packages/pipeline/src/hosted/studio/dependency-graph.ts";
import { editorialRenderIndexPath } from "../../../packages/pipeline/src/hosted/studio/editorial/renders.ts";
import { CUT_UNIT, studioDigest } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { advanceCutGates } from "../../../packages/pipeline/src/hosted/studio/editorial/gates.ts";
import { STUDIO_GATE_ACTION_KIND } from "../../../packages/pipeline/src/hosted/studio/kind.ts";
import { hostedAccountKey, hostedActionPath, type Action, type StateDatabase, type StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../../packages/core/src/measurability.ts";
import type { StudioGateRelease } from "../../../packages/core/src/studio/gate-release.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { readOperationLedger } from "../../../packages/pipeline/src/hosted/operation-ledger.ts";
import { shotUnit, type StudioRuntime } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { enqueueStudioGateAction, readStudioProductionView } from "../../../packages/pipeline/src/hosted/studio/controller.ts";
import { assemblyEditJudge } from "../../../packages/pipeline/src/hosted/studio/instruments/edit-validity-judge.ts";
import type { StudioMeasurePort, StudioMeasureRequest } from "../../../packages/pipeline/src/hosted/studio/instruments/media/port.ts";
import { owedStudioFreeChecks } from "../../../packages/pipeline/src/hosted/studio/loop.ts";
import { StudioWorkStopped } from "../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { StudioRefreshDeferred, studioReleaseRefreshPath, sweepStudioWork } from "../../../packages/pipeline/src/hosted/studio/work-index.ts";
import { buildStudioDeployGeneration, buildStudioReleaseIncarnation, parseStudioReleaseIncarnation, STUDIO_DEPLOY_GENERATION_PATH, STUDIO_RELEASE_INCARNATION_PATH, studioReleaseIncarnationId } from "../../../packages/pipeline/src/hosted/studio/hold-writer-cutover.ts";
import { hostedProductionPath } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { STUDIO_PRODUCTION_INDEX_FORMAT, studioIndexPath } from "../../../packages/pipeline/src/hosted/studio/production-index.ts";
import type { StudioServerDeps } from "../server/deps.ts";
import { studioDeployedWorkOptions, studioWorkRuntime } from "../server/runtime.ts";
import { ADDRESS, claimAction, clock, FLOW_TAKE_FRAMES, generate, lockIntent, OPTIONS, passAllShots, passAssembly, passAudio, passCutLock, runtimeOf, seedWorld, takeRefs, writeCut, type Spend } from "../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { seedF3 } from "../../../packages/pipeline/test/studio/fixtures/produce-production.ts";
import { fixedAgentReadiness } from "../../../packages/pipeline/test/studio/fixtures/readiness-port.ts";
import { studioRefreshChecksOf } from "../server/refresh-checks.ts";

/**
 * The sweep's refresh executor over a real production: it re-runs the stale free checks, never starts anything metered, and resolves only
 * when none is owed. Each refusal is the error the sweep records it as (work-index.ts): incomplete is a failure with a backoff, deferred is
 * pending with no marker, and a stopped work epoch is pending.
 */

const MEASURES = { medium: "photoreal", renderStyle: "natural light", forbidText: false, clauses: [], tracks: [] };

const measure: StudioMeasurePort = {
  async measure(request: StudioMeasureRequest) {
    // The release refresh runs free checks only: a request that carries a judge is a metered read, and the refresh must never make one.
    if (request.judge !== null) throw new Error("the release refresh asked for a judged, metered read");
    return {
      checks: request.checks.map((check) => ({
        check, result: "pass" as const, reasons: [],
        measured: { command: ["fixture"], input: request.subject.files.map((file) => file.label), sha256: request.subject.files[0]!.digest, values: {}, ran: "2026-11-24T00:00:00.000Z", tool: "fixture", toolVersion: "1", read: null },
      })),
    };
  },
};

function studioOf(db: MemoryStateDatabase, release: StudioGateRelease): StudioRuntime {
  return { db, clock, leaseMs: 60_000, maxClockSkewMs: 1_000, isProven: createIsProvenFromRegistry(loadControlsRegistry()), interpreter: null, agentReadiness: fixedAgentReadiness(), release, measure };
}

/** F3 with its intent locked and one still made: the still's and the audio's free checks are owed, as after a pin moved. */
async function stale() {
  const db = new MemoryStateDatabase();
  const seeded = await seedF3(db, { clock, generatedTakeFrames: FLOW_TAKE_FRAMES, generatedMeasures: MEASURES });
  await lockIntent(db, seeded.release);
  await generate(db, runtimeOf(seeded.release, async (run) => run()), "SH02", "shot-still");
  const studio = studioOf(db, seeded.release);
  return { db, studio, release: seeded.release, refresh: studioRefreshChecksOf(studio) };
}

const owedOf = async (db: MemoryStateDatabase, studio: StudioRuntime) => owedStudioFreeChecks(db, ADDRESS, {
  isProven: studio.isProven, clock, leaseMs: 60_000, maxClockSkewMs: 1_000, release: studio.release, measure,
});
/** The attempts a production has before the refresh runs: none. A check that does not pass is deleted and the receipt goes nowhere (the sweep supplies the real one). */
const NO_ATTEMPTS = { actionIds: [] as string[], record: async () => undefined };
const options = { untilMs: clock() + 60_000, expectedEpoch: null, attempts: NO_ATTEMPTS } as const;

describe("the release refresh executor", () => {
  test("re-runs the stale free checks and resolves once none is owed, starting nothing metered", async () => {
    const { db, studio, refresh } = await stale();
    expect((await owedOf(db, studio)).length).toBeGreaterThan(0);
    const operations = (await readOperationLedger(db, ADDRESS.accountId, ADDRESS.productionId)).length;
    await refresh(db, ADDRESS, options);
    expect(await owedOf(db, studio)).toEqual([]);
    expect((await readOperationLedger(db, ADDRESS.accountId, ADDRESS.productionId)).length).toBe(operations);
    // A second pass finds nothing owed and does nothing.
    await refresh(db, ADDRESS, options);
  }, 120_000);

  test("defers a pass whose deadline has passed, starting nothing", async () => {
    const { db, studio, refresh } = await stale();
    const before = await owedOf(db, studio);
    expect(before.length).toBeGreaterThan(0);
    await expect(refresh(db, ADDRESS, { untilMs: clock(), expectedEpoch: null, attempts: NO_ATTEMPTS })).rejects.toBeInstanceOf(StudioRefreshDeferred);
    expect(await owedOf(db, studio)).toEqual(before);
  }, 120_000);

  test("defers when a live claim holds the production, so no owed check can start, and does not take the claim", async () => {
    const { db, studio, release, refresh } = await stale();
    // Another worker's claim on the still's action is running under a live lease; nothing else can be enqueued while it runs.
    const enqueued = await enqueueStudioGateAction(db, ADDRESS, { unit: shotUnit("SH02"), gate: "still", authority: "instrument", cost: "free" }, { ...OPTIONS, release });
    await claimAction(db, enqueued.action.id, enqueued.production.revision);
    await expect(refresh(db, ADDRESS, options)).rejects.toBeInstanceOf(StudioRefreshDeferred);
    expect((await owedOf(db, studio)).map((item) => `${item.unitId}/${item.gate}/${item.heldByLiveClaim}`)).toEqual(["shot/SH02/still/true", "audio/technical/true"]);
  }, 120_000);

  test("refuses work under a superseded epoch before any check runs", async () => {
    const { db, studio, refresh } = await stale();
    const before = await owedOf(db, studio);
    await expect(refresh(db, ADDRESS, { untilMs: clock() + 60_000, expectedEpoch: randomUUID(), attempts: NO_ATTEMPTS })).rejects.toBeInstanceOf(StudioWorkStopped);
    expect(await owedOf(db, studio)).toEqual(before);
  }, 120_000);
});

/** The release a deploy that moved the pins of the named gates' instruments leaves: those instruments' implementation digests changed. */
function movedPins(base: StudioGateRelease, unitKind: string, gates: readonly string[], tag: string): StudioGateRelease {
  const names = new Set((STUDIO_DEPENDENCY_GRAPH.evidence as readonly StudioEvidenceNode[])
    .filter((node) => node.unitKind === unitKind && gates.includes(node.gate) && node.authority === "instrument").map((node) => node.instrument));
  return { ...base, instruments: Object.fromEntries(Object.entries(base.instruments).map(([id, entry]) =>
    names.has(id) && entry.implementationDigest !== null ? [id, { ...entry, implementationDigest: studioDigest({ tag, id }) }] : [id, entry])) };
}

describe("the finished render's evidence reaches the assembly check when the refresh runs it", () => {
  test("the loop asks for it when it runs the cut's assembly check, from the state of the claimed binding", async () => {
    const spend: Spend = (run) => withSpendGrant(grantTestSpend(), run);
    const { db, release } = await seedWorld();
    await lockIntent(db, release);
    await passAllShots(db, runtimeOf(release, spend), release);
    await passAudio(db, release);
    const takes = await takeRefs(db, ["SH02", "SH03", "SH04"]);
    await writeCut(db, takes);
    await passCutLock(db, release, takes);
    await passAssembly(db, release);
    const moved = movedPins(release, "cut", ["assembly"], "release-b");
    // Every action document of the cut unit's gate, settled or not (`listActions` lists only the outstanding ones).
    const actionsOf = (gate: string): number => [...(db as unknown as { documents: Map<string, Action> }).documents.values()]
      .filter((doc) => doc.kind === STUDIO_GATE_ACTION_KIND && (doc.payload as { unitId?: string; gate?: string } | null)?.unitId === "cut" && (doc.payload as { gate?: string } | null)?.gate === gate).length;
    const assemblyBefore = actionsOf("assembly");
    let reads = 0;
    const watching: StateDatabase = {
      get: <T>(path: string) => {
        if (path === editorialRenderIndexPath(ADDRESS)) reads++;
        return db.get<T>(path);
      },
      listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction(body),
    };
    // The media port is present, so the finished-render reader goes as far as the render index; no render exists to read.
    const studio: StudioRuntime = { ...studioOf(db as MemoryStateDatabase, moved), editJudge: assemblyEditJudge, media: {} as NonNullable<StudioRuntime["media"]> };
    await studioRefreshChecksOf(studio)(watching, ADDRESS, { untilMs: clock() + 60_000, expectedEpoch: null, attempts: NO_ATTEMPTS }).catch(() => undefined);
    expect(actionsOf("assembly")).toBeGreaterThan(assemblyBefore);
    expect(reads).toBeGreaterThan(0);
  }, 180_000);

  // Round 3 test 21, the part that can be built on F3: on the release where cut_lock's instrument decides on committed controls, the refresh re-decides the cut lock after its pin moved.
  // The assembly half is not built: F3's cut opens with a composite (SH01), which programOtio refuses (timeline-file.ts:49), so no finished render the loader accepts exists for it.
  test("[R3-21a] after a deploy moves the cut lock's pins, the refresh re-decides it on committed controls, with no new approval", async () => {
    const spend: Spend = (run) => withSpendGrant(grantTestSpend(), run);
    const { db, release } = await seedWorld({ editorialPolicy: true });
    await lockIntent(db, release);
    await passAllShots(db, runtimeOf(release, spend), release);
    await passAudio(db, release);
    const takes = await takeRefs(db, ["SH02", "SH03", "SH04"]);
    await writeCut(db, takes);
    await passCutLock(db, release, takes);
    const moved = movedPins(release, "cut", ["cut_lock"], "release-b");
    const studio: StudioRuntime = { ...studioOf(db as MemoryStateDatabase, moved), editJudge: assemblyEditJudge };
    const before = await readStudioProductionView(db, ADDRESS, moved);
    const reviewBefore = JSON.stringify(before.review);
    const live = before.evaluation?.units.find((unit) => unit.unit.id === "cut")?.instrumentBindings["cut_lock"]?.free;
    expect((before.run?.evidence ?? []).some((item) => item.unitId === "cut" && item.gate === "cut_lock" && item.authority === "instrument" && studioDigest(item.binding) === studioDigest(live))).toBe(false);
    await studioRefreshChecksOf(studio)(db, ADDRESS, { untilMs: clock() + 60_000, expectedEpoch: null, attempts: NO_ATTEMPTS });
    const after = await readStudioProductionView(db, ADDRESS, moved);
    const evidence = (after.run?.evidence ?? []).filter((item) => item.unitId === "cut" && item.gate === "cut_lock" && item.authority === "instrument" && studioDigest(item.binding) === studioDigest(live));
    expect(evidence).toHaveLength(1);
    expect(evidence[0]?.instrumentAvailable).toBe(true);
    // It decides: the check is not advisory, so the displayed gate status can follow it.
    expect(evidence[0]?.decides).not.toBe(false);
    expect(JSON.stringify(after.review)).toBe(reviewBefore);
  }, 300_000);

  // Finding 11: a release refresh withdraws an obsolete queued check by deleting it. An editorial advance that read the action a moment earlier then loses its claim.
  test("[R4-11] an editorial advance whose observed cut gate is deleted between its lookup and its claim evaluates again and the lock is decided", async () => {
    const spend: Spend = (run) => withSpendGrant(grantTestSpend(), run);
    const { db, release } = await seedWorld({ editorialPolicy: true });
    await lockIntent(db, release);
    await passAllShots(db, runtimeOf(release, spend), release);
    await passAudio(db, release);
    const takes = await takeRefs(db, ["SH02", "SH03", "SH04"]);
    await writeCut(db, takes);
    await passCutLock(db, release, takes);
    const moved = movedPins(release, "cut", ["cut_lock"], "release-b");
    // The check is queued under the new pins and not yet claimed: the action the advance will find.
    const queued = await enqueueStudioGateAction(db, ADDRESS, { unit: CUT_UNIT, gate: "cut_lock", authority: "instrument", cost: "free" }, { ...OPTIONS, release: moved });
    let deleted = false;
    const racing: StateDatabase = {
      get: async <T>(path: string) => {
        const found = await db.get<T>(path);
        if (!deleted && found !== null && path === hostedActionPath(ADDRESS.accountId, queued.action.id)) { deleted = true; await db.transaction(async (tx) => tx.delete(path)); }
        return found;
      },
      listActions: (key, id) => db.listActions(key, id),
      transaction: (body) => db.transaction(body),
    };
    const studio: StudioRuntime = { ...studioOf(db, moved), db: racing, editJudge: assemblyEditJudge };
    await advanceCutGates(studio, ADDRESS);
    expect(deleted).toBe(true);
    const view = await readStudioProductionView(db, ADDRESS, moved);
    const live = view.evaluation?.units.find((unit) => unit.unit.id === "cut")?.instrumentBindings["cut_lock"]?.free;
    const evidence = (view.run?.evidence ?? []).filter((item) => item.unitId === "cut" && item.gate === "cut_lock" && item.authority === "instrument" && studioDigest(item.binding) === studioDigest(live));
    expect(evidence).toHaveLength(1);
  }, 300_000);
});

describe("the release refresh never makes a metered read", () => {
  test("a refresh of a production with an armed judged group enqueues no judged action and sends no judged request", async () => {
    const { db, studio, refresh } = await stale();
    await refresh(db, ADDRESS, options);
    const actions: Action[] = await db.listActions(hostedAccountKey(ADDRESS.accountId), ADDRESS.productionId);
    const judged = actions.filter((action) => action.kind === STUDIO_GATE_ACTION_KIND && JSON.stringify(action.payload).includes('"cost":"judged"'));
    expect(judged).toEqual([]);
    expect(actions.every((action) => !action.paid)).toBe(true);
    expect(await owedOf(db, studio)).toEqual([]);
  }, 120_000);
});

// ---- A deploy that returns to earlier pins, through the mounted sweep route (the app's own options, fence, incarnation reader and checker) -----------------

describe("a deploy that returns to earlier pins", () => {
  const REVISION = "0123456789abcdef0123456789abcdef01234567";
  const movedPins = (base: StudioGateRelease, tag: string): StudioGateRelease => {
    const names = new Set((STUDIO_DEPENDENCY_GRAPH.evidence as readonly StudioEvidenceNode[]).filter((node) => node.unitKind === "shot" && node.gate === "still" && node.authority === "instrument").map((node) => node.instrument));
    return { ...base, instruments: Object.fromEntries(Object.entries(base.instruments).map(([id, entry]) => names.has(id) && entry.implementationDigest !== null ? [id, { ...entry, implementationDigest: studioDigest({ tag, id }) }] : [id, entry])) };
  };

  test("[R4-32b] the returning incarnation measures a generated shot made while the other release served, on the restored pin, and overwrites its own marker in place", async () => {
    const requested: string[] = [];
    // The media port the instruments call: it records every image a request measures (stills), and every check passes.
    const recording: StudioMeasurePort = {
      async measure(request: StudioMeasureRequest) {
        if (request.judge !== null) throw new Error("the release refresh asked for a judged, metered read");
        if (request.subject.medium === "image") requested.push(...request.subject.files.map((file) => file.digest));
        return {
          checks: request.checks.map((check) => ({ check, result: "pass" as const, reasons: [], measured: { command: ["fixture"], input: request.subject.files.map((file) => file.label), sha256: request.subject.files[0]!.digest, values: {}, ran: "2026-11-24T00:00:00.000Z", tool: "fixture", toolVersion: "1", read: null } })),
        };
      },
    };
    const db = new MemoryStateDatabase();
    const seeded = await seedF3(db, { clock, generatedTakeFrames: FLOW_TAKE_FRAMES, generatedMeasures: MEASURES });
    await lockIntent(db, seeded.release);
    // The account's production index lists the production, as the real route reads it.
    await db.transaction(async (tx) => tx.set(studioIndexPath(ADDRESS.accountId), { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [{ productionId: ADDRESS.productionId, createdAt: new Date(clock()).toISOString() }] }));
    const releaseA = seeded.release, releaseB = movedPins(releaseA, "release-b");
    const keyA = studioDigest(releaseA), keyB = studioDigest(releaseB);
    expect(keyA).not.toBe(keyB);
    await generate(db, runtimeOf(releaseA, async (run) => run()), "SH02", "shot-still");
    const markerOf = (key: string) => `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/releaseRefresh/${key.slice(7)}`;
    const roll = (run: string, key: string) => db.transaction(async (tx) => {
      tx.set(STUDIO_DEPLOY_GENERATION_PATH, buildStudioDeployGeneration({ deployRunId: run, attempt: "1", at: "2026-11-30T10:00:00.000Z" }));
      tx.set(STUDIO_RELEASE_INCARNATION_PATH, buildStudioReleaseIncarnation({ releaseKey: key, deployRunId: run, attempt: "1", at: "2026-11-30T10:00:00.000Z" }));
    });
    /** One scheduled sweep of the app, as `studioWorkMountOf` composes it: the deployed options over the running process's runtime for `release` in rollout `run`. */
    const sweep = async (run: string, release: StudioGateRelease) => {
      const studio: StudioRuntime = {
        ...studioOf(db, release), measure: recording,
        identity: { database: "projects/p/databases/studio", sourceRevision: REVISION, rolloutId: `c${REVISION.slice(0, 12)}-${run}-1` },
      } as StudioRuntime;
      const deps = { config: { publicOrigin: "http://localhost:8080" }, db, clock: { now: clock }, studioAccountsPage: async (after: string | null) => (after === null ? [ADDRESS.accountId] : []) } as unknown as StudioServerDeps;
      const work = studioWorkRuntime(deps, studio, { ...studioDeployedWorkOptions(deps, studio), log: () => undefined });
      return sweepStudioWork(work, { budgetMs: 45_000 });
    };
    const evidenceOf = async (release: StudioGateRelease, unit: string) => ((await readStudioProductionView(db, ADDRESS, release)).run?.evidence ?? [])
      .filter((item) => item.unitId === unit && item.gate === "still" && item.authority === "instrument" && item.cost === "free")
      .map((item) => ({ binding: studioDigest(item.binding), result: item.result, instrumentAvailable: item.instrumentAvailable }));
    const liveBinding = async (release: StudioGateRelease, unit: string): Promise<string> =>
      studioDigest((await readStudioProductionView(db, ADDRESS, release)).evaluation?.units.find((item) => item.unit.id === unit)?.instrumentBindings["still"]?.free);
    const incarnationId = async () => studioReleaseIncarnationId(parseStudioReleaseIncarnation(await db.get(STUDIO_RELEASE_INCARNATION_PATH))!);

    // Release A: its sweep measures the one generated still and completes.
    await roll("900", keyA);
    expect((await sweep("900", releaseA)).refresh).toEqual({ state: "complete", refreshed: 1, failed: 0 });
    const measuresOfSh02 = requested.length;
    expect(measuresOfSh02).toBeGreaterThan(0);
    expect(await db.get(markerOf(keyA))).toMatchObject({ state: "done", incarnation: await incarnationId() });
    // Release B serves, and a generated shot's still is made meanwhile. B's sweep measures it on B's binding (and SH02's, which B's pins also owe).
    await roll("901", keyB);
    await generate(db, runtimeOf(releaseB, async (run) => run()), "SH03", "shot-still");
    requested.length = 0;
    expect((await sweep("901", releaseB)).refresh).toEqual({ state: "complete", refreshed: 1, failed: 0 });
    const measuresOfSh03 = requested.length - measuresOfSh02;
    expect(measuresOfSh03).toBeGreaterThan(0);
    expect(await evidenceOf(releaseB, "shot/SH03")).toEqual([{ binding: await liveBinding(releaseB, "shot/SH03"), result: "pass", instrumentAvailable: true }]);
    // A's pins have no evidence for that still yet: it is owed, and the evidence A holds for SH02 is untouched by B.
    const bindingA = await liveBinding(releaseA, "shot/SH03");
    expect(bindingA).not.toBe(await liveBinding(releaseB, "shot/SH03"));
    expect((await evidenceOf(releaseA, "shot/SH03")).map((item) => item.binding)).not.toContain(bindingA);
    // A deploys again with A's pins: a new incarnation of A's key. The scan reopens and measures the new still on A's binding, and not SH02 again.
    await roll("902", keyA);
    requested.length = 0;
    expect((await sweep("902", releaseA)).refresh).toEqual({ state: "complete", refreshed: 1, failed: 0 });
    // Only the new still was measured: SH02's evidence on A's pins from the first incarnation still stands.
    expect(requested.length).toBe(measuresOfSh03);
    expect(await evidenceOf(releaseA, "shot/SH03")).toContainEqual({ binding: bindingA, result: "pass", instrumentAvailable: true });
    const returned = await incarnationId();
    expect(returned).toBe("902-1");
    expect(await db.get(markerOf(keyA))).toMatchObject({ state: "done", incarnation: returned });
    expect(await db.get(studioReleaseRefreshPath(keyA))).toMatchObject({ complete: true, incarnation: returned });
  }, 300_000);
});
