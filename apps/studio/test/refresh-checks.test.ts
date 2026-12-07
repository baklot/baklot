import { studioGateControlsDir } from '../../../packages/pipeline/src/hosted/studio/pack/load.ts';
import { upgradeStudioCutPolicy } from "../../../packages/pipeline/src/hosted/studio/production-policy.ts";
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
import { StudioRefreshBusy, StudioRefreshDeferred, studioReleaseRefreshPath, sweepStudioWork } from "../../../packages/pipeline/src/hosted/studio/work-index.ts";
import { buildStudioDeployGeneration, buildStudioReleaseDrained, buildStudioReleaseIncarnation, STUDIO_RELEASE_DRAINED_PATH, parseStudioReleaseIncarnation, STUDIO_DEPLOY_GENERATION_PATH, STUDIO_RELEASE_INCARNATION_PATH, studioReleaseIncarnationId } from "../../../packages/pipeline/src/hosted/studio/hold-writer-cutover.ts";
import { hostedProductionPath, ProductionRepository } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { hostedActionId } from "../../../packages/pipeline/src/hosted/controller.ts";
import { STUDIO_GENERATE_ACTION_KIND } from "../../../packages/pipeline/src/hosted/studio/kind.ts";
import { STUDIO_PRODUCTION_INDEX_FORMAT, studioIndexPath } from "../../../packages/pipeline/src/hosted/studio/production-index.ts";
import type { StudioServerDeps } from "../server/deps.ts";
import { studioDeployedWorkOptions, studioWorkRuntime } from "../server/runtime.ts";
import { ADDRESS, claimAction, clock, FLOW_TAKE_FRAMES, generate, judgeStillGate, lockIntent, OPTIONS, passAllShots, passAssembly, passAudio, passCutLock, requireGenerated, reviewStills, runtimeOf, seedWorld, takeRefs, writeCut, type Spend } from "../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { F3_SHOT_IDS, seedF3 } from "../../../packages/pipeline/test/studio/fixtures/produce-production.ts";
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
  return { db, clock, leaseMs: 60_000, maxClockSkewMs: 1_000, isProven: createIsProvenFromRegistry(loadControlsRegistry(studioGateControlsDir())), interpreter: null, agentReadiness: fixedAgentReadiness(), release, measure };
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

/** The binding an action was enqueued on. */
const queuedBinding = (action: Action): unknown => (action.payload as { binding?: unknown } | null)?.binding;

/** The release a deploy that moved the pins of the named gates' instruments leaves: those instruments' implementation digests changed. */
function movedPins(base: StudioGateRelease, unitKind: string, gates: readonly string[], tag: string): StudioGateRelease {
  const names = new Set((STUDIO_DEPENDENCY_GRAPH().evidence as readonly StudioEvidenceNode[])
    .filter((node) => node.unitKind === unitKind && gates.includes(node.gate) && node.authority === "instrument").map((node) => node.instrument));
  return {
    ...base, instruments: Object.fromEntries(Object.entries(base.instruments).map(([id, entry]) =>
      names.has(id) && entry.implementationDigest !== null ? [id, { ...entry, implementationDigest: studioDigest({ tag, id }) }] : [id, entry]))
  };
}

describe("the finished render's evidence reaches the assembly check when the refresh runs it", () => {
  test("[R4-56] the loop asks for it when it considers the cut's assembly check, from the state of the claimed binding, and runs, attempts and counts nothing without a render", async () => {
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
    const receipts: string[] = [];
    await studioRefreshChecksOf(studio)(watching, ADDRESS, { untilMs: clock() + 60_000, expectedEpoch: null, attempts: { actionIds: [], record: async (_tx, id) => { receipts.push(id); } } });
    // [R4-56] No finished render is readable, so the assembly is neither enqueued, nor run, nor attempted (no receipt), nor counted as owed: the one attempt is not spent where the check cannot run.
    expect(actionsOf("assembly")).toBe(assemblyBefore);
    expect(receipts).toEqual([]);
    expect((await owedStudioFreeChecks(db, ADDRESS, { isProven: studio.isProven, clock, leaseMs: 60_000, maxClockSkewMs: 1_000, release: moved, measure, editorialEvidenceFor: async () => undefined })).filter((item) => item.gate === "assembly")).toEqual([]);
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
  for (const advances of [false, true]) {
    test(`[R4-11] an editorial advance whose observed cut gate is deleted${advances ? " and whose production revision the refresh then advances" : ""} between its lookup and its claim evaluates again and the lock is decided`, async () => {
      const spend: Spend = (run) => withSpendGrant(grantTestSpend(), run);
      const { db, release } = await seedWorld({ editorialPolicy: true });
      // The seeded policy predates Passages' join gates for a human reviewer; the upgrade needs a step boundary, so it is made before any check is queued.
      await upgradeStudioCutPolicy(db, ADDRESS, null);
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
      const productionPath = hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId);
      const racing: StateDatabase = {
        get: async <T>(path: string) => {
          const found = await db.get<T>(path);
          if (!deleted && found !== null && path === hostedActionPath(ADDRESS.accountId, queued.action.id)) {
            deleted = true;
            await db.transaction(async (tx) => {
              const production = advances ? await tx.get<{ revision: number }>(productionPath) : null;
              tx.delete(path);
              // The refresh's own next write after the withdrawal (it enqueued a prerequisite) moves the production on: the claim the advance is about to make reads a stale revision.
              if (production !== null) tx.set(productionPath, { ...production, revision: production.revision + 1 });
            });
          }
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
  }

  // Q-D: the refresh never spends its one attempt on a gate that may not run. A cut lock queued before an upstream check's pins moved waits for that upstream, and the upstream's review is owed again too.
  test("[R4-55] a cut lock queued before the audio check's pins moved is withdrawn with no receipt, the audio check runs and passes, and the cut lock is then decided on its binding with the same edit", async () => {
    const spend: Spend = (run) => withSpendGrant(grantTestSpend(), run);
    const { db, release } = await seedWorld({ editorialPolicy: true, unarmed: ["audio-duration-transcript-continuity", "score-duration-continuity"] });
    await lockIntent(db, release);
    await passAllShots(db, runtimeOf(release, spend), release);
    await passAudio(db, release);
    const takes = await takeRefs(db, ["SH02", "SH03", "SH04"]);
    await writeCut(db, takes);
    await passCutLock(db, release, takes);
    // Release B moves the cut lock's pins: its check is owed and is queued under B. Release C moves the audio check's pins as well: the audio is owed again, its review with it, and the cut lock waits for both.
    const releaseB = movedPins(release, "cut", ["cut_lock"], "release-b");
    const releaseC = movedPins(releaseB, "audio", ["technical"], "release-c");
    const queued = await enqueueStudioGateAction(db, ADDRESS, { unit: CUT_UNIT, gate: "cut_lock", authority: "instrument", cost: "free" }, { ...OPTIONS, release: releaseB });
    const lockBinding = studioDigest(queuedBinding(queued.action));
    const viewC = () => readStudioProductionView(db, ADDRESS, releaseC);
    const bindingOf = (view: Awaited<ReturnType<typeof viewC>>, unitId: string, gate: string) => studioDigest(view.evaluation?.units.find((unit) => unit.unit.id === unitId)?.instrumentBindings[gate]?.free);
    const before = await viewC();
    // The queued action is on the live binding, and the gate may not run: nothing but the withdrawal can tell it from a check that is due.
    expect(bindingOf(before, "cut", "cut_lock")).toBe(lockBinding);
    expect(Object.hasOwn(before.evaluation?.units.find((unit) => unit.unit.id === "cut")?.waiting ?? {}, "cut_lock")).toBe(true);
    const editBefore = before.state.artifacts.get("edit-decision");
    const receipts: string[] = [];
    const studio: StudioRuntime = { ...studioOf(db as MemoryStateDatabase, releaseC), editJudge: assemblyEditJudge };
    const refreshC = () => studioRefreshChecksOf(studio)(db, ADDRESS, { untilMs: clock() + 60_000, expectedEpoch: null, attempts: { actionIds: [], record: async (_tx, id) => { receipts.push(id); } } });
    const evidenceOf = (view: Awaited<ReturnType<typeof viewC>>, unitId: string, gate: string) => (view.run?.evidence ?? []).filter((item) => item.unitId === unitId && item.gate === gate && item.authority === "instrument");
    const owedC = () => owedStudioFreeChecks(db, ADDRESS, { isProven: studio.isProven, clock, leaseMs: 60_000, maxClockSkewMs: 1_000, release: releaseC, measure });
    // One sweep: the cut lock is withdrawn with no receipt, the audio check runs and passes, and the cut lock is then run on its binding and passes.
    await refreshC();
    expect(receipts).toEqual([]);
    const after = await viewC();
    expect(evidenceOf(after, "audio", "technical").filter((item) => studioDigest(item.binding) === bindingOf(after, "audio", "technical") && item.result === "pass")).toHaveLength(1);
    const lock = evidenceOf(after, "cut", "cut_lock").filter((item) => studioDigest(item.binding) === lockBinding);
    expect(lock).toHaveLength(1);
    expect(lock[0]).toMatchObject({ result: "pass", instrumentAvailable: true });
    expect(await owedC()).toEqual([]);
    const editAfter = after.state.artifacts.get("edit-decision");
    expect({ revision: editAfter?.revision, digest: editAfter?.digest }).toEqual({ revision: editBefore?.revision, digest: editBefore?.digest });
  }, 600_000);
});

describe("the owed predicate alone keeps a blocked check from running", () => {
  // Final review finding 13: the withdrawal runs first in every pass and removes a blocked queued check. A check enqueued after the withdrawal's read (another process's enqueue) is outside it, so only the owed
  // predicate and the claim's own read stand between it and a measurement while its prerequisite stays unresolved.
  test("[R4-68] a cut lock enqueued after the withdrawal's read, while the audio check it waits for is owed, is neither claimed, run, receipted nor counted owed, and the refresh ends busy", async () => {
    const spend: Spend = (run) => withSpendGrant(grantTestSpend(), run);
    const { db, release } = await seedWorld({ editorialPolicy: true, unarmed: ["audio-duration-transcript-continuity", "score-duration-continuity"] });
    await lockIntent(db, release);
    await passAllShots(db, runtimeOf(release, spend), release);
    await passAudio(db, release);
    const takes = await takeRefs(db, ["SH02", "SH03", "SH04"]);
    await writeCut(db, takes);
    await passCutLock(db, release, takes);
    const releaseB = movedPins(release, "cut", ["cut_lock"], "release-b");
    const releaseC = movedPins(releaseB, "audio", ["technical"], "release-c");
    let queued: Action | null = null;
    // The enqueue happens right after the first listing of the production's outstanding actions the refresh reads: that listing is the withdrawal's snapshot and does not contain it.
    const lateEnqueue: StateDatabase = {
      get: (path) => db.get(path),
      listActions: async (key, id) => {
        const listed = await db.listActions(key, id);
        if (queued === null) queued = (await enqueueStudioGateAction(db, ADDRESS, { unit: CUT_UNIT, gate: "cut_lock", authority: "instrument", cost: "free" }, { ...OPTIONS, release: releaseB })).action;
        return listed;
      },
      transaction: (body) => db.transaction(body),
    };
    const studio: StudioRuntime = { ...studioOf(db as MemoryStateDatabase, releaseC), editJudge: assemblyEditJudge };
    const receipts: string[] = [];
    const ran = await studioRefreshChecksOf(studio)(lateEnqueue, ADDRESS, { untilMs: clock() + 60_000, expectedEpoch: null, attempts: { actionIds: [], record: async (_tx, id) => { receipts.push(id); } } }).then(() => null, (error: unknown) => error);
    // The pending blocked check holds the production's one outstanding-action slot, so the audio check cannot be enqueued beside it: the refresh ends busy (nothing live holds the rest), not deferred, and makes no attempt.
    expect(ran).toBeInstanceOf(StudioRefreshBusy);
    expect(receipts).toEqual([]);
    if (queued === null) throw new Error("the cut lock was never enqueued");
    const lock: Action = queued;
    const view = await readStudioProductionView(db, ADDRESS, releaseC);
    const lockEvidence = (view.run?.evidence ?? []).filter((item) => item.unitId === "cut" && item.gate === "cut_lock" && item.authority === "instrument" && studioDigest(item.binding) === studioDigest(queuedBinding(lock)));
    // Still waiting for the audio check: the blocked action is untouched by the withdrawal (no check of this call was attempted, so nothing is receipted), unclaimed, unrun and not owed.
    expect(lockEvidence).toEqual([]);
    expect(receipts).not.toContain(lock.id);
    const after = await db.get<Action>(hostedActionPath(ADDRESS.accountId, lock.id));
    expect(after).toMatchObject({ status: "pending", epoch: lock.epoch, claimId: null });
    expect(Object.hasOwn(view.evaluation?.units.find((unit) => unit.unit.id === "cut")?.waiting ?? {}, "cut_lock")).toBe(true);
    expect((await owedStudioFreeChecks(db, ADDRESS, { isProven: studio.isProven, clock, leaseMs: 60_000, maxClockSkewMs: 1_000, release: releaseC, measure })).map((item) => `${item.unitId}/${item.gate}`)).toEqual(["audio/technical"]);
  }, 600_000);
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
    const names = new Set((STUDIO_DEPENDENCY_GRAPH().evidence as readonly StudioEvidenceNode[]).filter((node) => node.unitKind === "shot" && node.gate === "still" && node.authority === "instrument").map((node) => node.instrument));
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

// ---- The refresh records passes only and runs each check once per incarnation (through the mounted sweep route) ------------------------------------------------

type MeasureAnswer = Awaited<ReturnType<StudioMeasurePort["measure"]>>;
const measuredOf = (request: StudioMeasureRequest) => ({ command: ["fixture"], input: request.subject.files.map((file) => file.label), sha256: request.subject.files[0]!.digest, values: {}, ran: "2026-11-24T00:00:00.000Z", tool: "fixture", toolVersion: "1", read: null });
/** A worker-shaped answer: one row per requested check, all with this result and these reasons. */
const rows = (request: StudioMeasureRequest, result: "pass" | "fail" | "held", reasons: string[] = []): MeasureAnswer => ({ checks: request.checks.map((check) => ({ check, result, reasons, measured: measuredOf(request) })) });
const REV = "0123456789abcdef0123456789abcdef01234567";

/** F3 with its intent locked and SH02's still made, mounted behind the app's own sweep. `answer` decides each request; undefined passes it. */
async function mountedWorld(answer: (request: StudioMeasureRequest) => Promise<MeasureAnswer | undefined> | MeasureAnswer | undefined = () => undefined, options: { readonly takes?: boolean; readonly unarmed?: readonly string[] } = {}) {
  const db = new MemoryStateDatabase();
  const seeded = await seedF3(db, { clock, generatedTakeFrames: FLOW_TAKE_FRAMES, generatedMeasures: MEASURES, ...(options.unarmed === undefined ? {} : { unarmed: options.unarmed }) });
  await lockIntent(db, seeded.release);
  const release = seeded.release, key = studioDigest(release);
  if (options.takes === true) {
    const world = runtimeOf(release, (run) => withSpendGrant(grantTestSpend(), run));
    for (const shotId of F3_SHOT_IDS) { await requireGenerated(db, world, shotId, "shot-still"); await judgeStillGate(db, world, release, shotId); }
    await reviewStills(db, release, F3_SHOT_IDS, Object.fromEntries(F3_SHOT_IDS.map((shotId) => [shotId, "approve" as const])));
    await requireGenerated(db, world, "SH02", "take");
  } else {
    await generate(db, runtimeOf(release, async (run) => run()), "SH02", "shot-still");
  }
  await db.transaction(async (tx) => tx.set(studioIndexPath(ADDRESS.accountId), { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [{ productionId: ADDRESS.productionId, createdAt: new Date(clock()).toISOString() }] }));
  await db.transaction(async (tx) => {
    tx.set(STUDIO_DEPLOY_GENERATION_PATH, buildStudioDeployGeneration({ deployRunId: "900", attempt: "1", at: "2026-11-30T10:00:00.000Z" }));
    tx.set(STUDIO_RELEASE_INCARNATION_PATH, buildStudioReleaseIncarnation({ releaseKey: key, deployRunId: "900", attempt: "1", at: "2026-11-30T10:00:00.000Z" }));
    // The deploy's drain step has run: a store that is not a bare memory store (the failing view a test wraps it in) opens the refresh only on this record.
    tx.set(STUDIO_RELEASE_DRAINED_PATH, buildStudioReleaseDrained({ incarnation: "900-1", deployRunId: "900", attempt: "1", at: "2026-11-30T10:05:00.000Z" }));
  });
  const calls: string[] = [];
  const state = { now: clock() };
  const port: StudioMeasurePort = {
    async measure(request) {
      if (request.judge !== null) throw new Error("the release refresh asked for a judged, metered read");
      calls.push(`${request.subject.medium}|${request.operation}|${request.checks.join(",")}`);
      return (await answer(request)) ?? rows(request, "pass");
    },
  };
  /** One scheduled sweep of the app; `wrap` gives it a view of the store that can fail. */
  const sweep = (wrap: (inner: StateDatabase) => StateDatabase = (inner) => inner) => {
    const store = wrap(db);
    const studio = {
      ...studioOf(db, release), db: store, clock: () => state.now, measure: port,
      identity: { database: "projects/p/databases/studio", sourceRevision: REV, rolloutId: `c${REV.slice(0, 12)}-900-1` },
    } as StudioRuntime;
    const deps = { config: { publicOrigin: "http://localhost:8080" }, db: store, clock: { now: () => state.now }, studioAccountsPage: async (after: string | null) => (after === null ? [ADDRESS.accountId] : []) } as unknown as StudioServerDeps;
    return sweepStudioWork(studioWorkRuntime(deps, studio, { ...studioDeployedWorkOptions(deps, studio), log: () => undefined }), { budgetMs: 45_000 });
  };
  const prod = hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId);
  const view = () => readStudioProductionView(db, ADDRESS, release);
  const evidenceOf = async (unitId: string, gate: string) => ((await view()).run?.evidence ?? []).filter((item) => item.unitId === unitId && item.gate === gate && item.authority === "instrument" && item.cost === "free");
  const liveBinding = async (unitId: string, gate: string): Promise<string> => studioDigest((await view()).evaluation?.units.find((item) => item.unit.id === unitId)?.instrumentBindings[gate]?.free);
  const actionIdOf = async (unitId: string, gate: string): Promise<string> => hostedActionId(ADDRESS.productionId, `gate/${unitId}/${gate}/instrument`, await liveBinding(unitId, gate));
  return {
    db, release, key, calls, state, sweep, evidenceOf, actionIdOf, liveBinding, prod,
    marker: () => db.get<{ state: string; incarnation: string }>(`${prod}/releaseRefresh/${key.slice(7)}`),
    attempts: () => db.get<{ actionIds: string[]; incarnation: string }>(`${prod}/releaseRefreshAttempts/${key.slice(7)}`),
    cursor: () => db.get<{ complete: boolean; owed: number; waiting: number; pending: number; refreshed: number }>(studioReleaseRefreshPath(key)),
    imageCalls: () => calls.filter((call) => call.startsWith("image|")).length,
  };
}

describe("the refresh records passes and runs each check once", () => {
  // The answers hit SH02's still check, the one a test can make deciding. R4-51 uses its take check, whose shot_inspection is the unarmed one.
  const TAKE = { unit: "shot/SH02", gate: "still" } as const;
  /** The still instrument is left to decide on its committed controls (D3(c)), so a held or failing row from the worker decides. */
  const DECIDING = { unarmed: ["still-decode-dimensions"] } as const;
  const variants: readonly [string, (request: StudioMeasureRequest) => MeasureAnswer | undefined][] = [
    ["a held row measurement_failed", (request) => (request.subject.medium === "image" ? rows(request, "held", ["measurement_failed"]) : undefined)],
    ["a deciding fail row does_not_decode with no held row beside it", (request) => (request.subject.medium === "image" ? rows(request, "fail", ["does_not_decode"]) : undefined)],
    ["a measure-unavailable answer", (request) => (request.subject.medium === "image" ? { unavailable: "instrument_unavailable: the inspection worker did not answer" } : undefined)],
  ];
  for (const [label, answer] of variants) {
    test(`[R4-50] ${label}: no evidence, no action document, the id in the attempts document, the marker owed, the cursor owed 1, and a second sweep makes no port call`, async () => {
      const w = await mountedWorld(answer, DECIDING);
      const actionId = await w.actionIdOf(TAKE.unit, TAKE.gate);
      const result = await w.sweep();
      expect(result.refresh).toMatchObject({ state: "complete", refreshed: 0, failed: 0 });
      expect(await w.evidenceOf(TAKE.unit, TAKE.gate)).toEqual([]);
      expect(await w.db.get(hostedActionPath(ADDRESS.accountId, actionId))).toBeNull();
      expect((await w.attempts())?.actionIds).toContain(actionId);
      expect(await w.marker()).toMatchObject({ state: "owed", incarnation: "900-1" });
      expect(await w.cursor()).toMatchObject({ complete: true, owed: 1 });
      const before = w.calls.length;
      await w.sweep();
      expect(w.calls.length).toBe(before);
    }, 300_000);
  }

  test("[R4-51] a deciding pass beside an unarmed shot_inspection that answers measure-unavailable is recorded as a pass", async () => {
    const w = await mountedWorld((request) => (request.operation === "shot_inspection" ? { unavailable: "instrument_unavailable: the inspection worker did not answer" } : undefined), { takes: true });
    await w.sweep();
    expect(w.calls.some((call) => call.includes("|shot_inspection|"))).toBe(true);
    const technical = await w.evidenceOf("shot/SH02", "technical");
    expect(technical).toHaveLength(1);
    expect(technical[0]).toMatchObject({ result: "pass" });
  }, 300_000);

  // Final review finding 13, the take side: a deploy moves the technical check's pins for a generated take with a declared medium. The refresh re-decides it on the new binding and touches nothing a person decided.
  test("[R4-69] after a deploy moves a take's technical pins, the refresh re-decides it on the new binding with a pass, and the review state is untouched", async () => {
    const w = await mountedWorld(() => undefined, { takes: true });
    await w.sweep();
    const first = await w.evidenceOf("shot/SH02", "technical");
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ result: "pass" });
    const releaseB = movedPins(w.release, "shot", ["technical"], "release-b");
    const viewOf = (release: StudioGateRelease) => readStudioProductionView(w.db, ADDRESS, release);
    const liveOf = (view: Awaited<ReturnType<typeof viewOf>>) => studioDigest(view.evaluation?.units.find((unit) => unit.unit.id === "shot/SH02")?.instrumentBindings["technical"]?.free);
    const before = await viewOf(releaseB);
    const live = liveOf(before);
    expect(live).not.toBe(liveOf(await viewOf(w.release)));
    const onLive = (view: Awaited<ReturnType<typeof viewOf>>) => (view.run?.evidence ?? []).filter((item) => item.unitId === "shot/SH02" && item.gate === "technical" && item.authority === "instrument" && studioDigest(item.binding) === live);
    expect(onLive(before)).toEqual([]);
    const reviewBefore = JSON.stringify(before.review);
    await studioRefreshChecksOf({ ...studioOf(w.db, releaseB), measure })(w.db, ADDRESS, { untilMs: clock() + 60_000, expectedEpoch: null, attempts: NO_ATTEMPTS });
    const after = await viewOf(releaseB);
    expect(onLive(after)).toHaveLength(1);
    expect(onLive(after)[0]).toMatchObject({ result: "pass", instrumentAvailable: true });
    expect(JSON.stringify(after.review)).toBe(reviewBefore);
    expect((await owedStudioFreeChecks(w.db, ADDRESS, { isProven: createIsProvenFromRegistry(loadControlsRegistry(studioGateControlsDir())), clock, leaseMs: 60_000, maxClockSkewMs: 1_000, release: releaseB, measure })).filter((item) => item.unitId === "shot/SH02")).toEqual([]);
  }, 300_000);

  test("[R4-52] a check that fails fast runs once per call, and a second check of the same production still runs and passes in that call", async () => {
    const w = await mountedWorld((request) => (request.subject.medium === "image" ? rows(request, "fail", ["does_not_decode"]) : undefined), DECIDING);
    await w.sweep();
    expect(w.imageCalls()).toBe(1);
    expect(await w.evidenceOf(TAKE.unit, TAKE.gate)).toEqual([]);
    const audio = await w.evidenceOf("audio", "technical");
    expect(audio).toHaveLength(1);
    expect(audio[0]).toMatchObject({ result: "pass" });
  }, 300_000);

  /** A world whose first request (SH02's still measurement) waits inside the worker until released, then answers with a failing row. */
  const blockedWorld = async () => {
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let blocked = false;
    const w = await mountedWorld(async (request) => {
      if (request.subject.medium !== "image" || blocked) return undefined;
      blocked = true;
      entered();
      await held;
      return rows(request, "fail", ["does_not_decode"]);
    }, DECIDING);
    return { w, inside, release };
  };

  test("[R4-53] a sweep that fails after its delete loses its cursor write, and a later sweep makes no port call and records owed", async () => {
    const { w, inside, release } = await blockedWorld();
    const actionId = await w.actionIdOf(TAKE.unit, TAKE.gate);
    // Sweep 1 claims the check and holds it inside the worker. Its writes to the cursor fail from here on: the process dies after its delete commits.
    let dying = false;
    const cursorPath = studioReleaseRefreshPath(w.key);
    const dies = (inner: StateDatabase): StateDatabase => ({
      get: (path) => inner.get(path), listActions: (key, id) => inner.listActions(key, id),
      transaction: (body) => inner.transaction((tx) => body(new Proxy(tx, {
        get: (target, property) => {
          if (dying && (property === "set" || property === "create")) return (path: string, value: unknown) => { if (path === cursorPath) throw new Error("the process died"); return (target as unknown as Record<string, (p: string, v: unknown) => void>)[property as string]!(path, value); };
          const member: unknown = Reflect.get(target, property);
          return typeof member === "function" ? member.bind(target) : member;
        },
      }))),
    });
    const first = w.sweep(dies).then(() => null, (error: unknown) => error);
    await inside;
    dying = true;
    // Sweep 2 visits while the live claim is held: pending, no marker.
    expect((await w.sweep()).refresh).toMatchObject({ state: "partial", refreshed: 0 });
    expect(await w.marker()).toBeNull();
    expect(await w.cursor()).toMatchObject({ complete: false });
    release();
    expect(String(await first)).toContain("the process died");
    expect((await w.attempts())?.actionIds).toContain(actionId);
    expect(await w.marker()).toBeNull();
    const before = w.calls.length;
    await w.sweep();
    expect(w.calls.length).toBe(before);
    expect(await w.marker()).toMatchObject({ state: "owed" });
    expect(await w.cursor()).toMatchObject({ owed: 1 });
  }, 300_000);

  test("[R4-54] a refresh whose lease lapsed and was taken over cannot delete the action or write a receipt, and the takeover's lease is intact", async () => {
    const { w, inside, release } = await blockedWorld();
    const actionId = await w.actionIdOf(TAKE.unit, TAKE.gate);
    const first = w.sweep().then(() => null, (error: unknown) => error);
    await inside;
    const running = await w.db.get<Action>(hostedActionPath(ADDRESS.accountId, actionId));
    expect(running).toMatchObject({ status: "running" });
    // The lease lapses by the clock and another runner takes the action over under the very same claim id (the repository gives the takeover the next lease epoch).
    w.state.now = clock() + 10 * 60_000;
    const production = await w.db.get<{ revision: number }>(w.prod);
    const takeover = await new ProductionRepository(w.db, ADDRESS.accountId, { maxClockSkewMs: 1_000, clock: () => w.state.now }).claim(ADDRESS.productionId, actionId, production!.revision, "studio-loop", running!.claimId!, 60_000, null);
    expect(takeover).not.toBeNull();
    expect(takeover!.epoch).toBe(running!.epoch + 1);
    release();
    await first;
    const after = await w.db.get<Action>(hostedActionPath(ADDRESS.accountId, actionId));
    expect(after).toMatchObject({ status: "running", epoch: takeover!.epoch, claimId: running!.claimId });
    expect(await w.attempts()).toBeNull();
  }, 300_000);

  // Final review finding 18: the receipt and the delete are one transaction. A failure inside it leaves neither a receipt without the delete nor a delete without the receipt.
  test("[R4-67] a store failure at the delete, after the receipt was staged, rolls both back: no receipt, the action kept, nothing recorded; a later healthy visit then makes its one attempt and both commit together", async () => {
    const w = await mountedWorld((request) => (request.subject.medium === "image" ? rows(request, "fail", ["does_not_decode"]) : undefined), DECIDING);
    const actionId = await w.actionIdOf(TAKE.unit, TAKE.gate);
    const actionPath = hostedActionPath(ADDRESS.accountId, actionId);
    let failing = true;
    const breaks = (inner: StateDatabase): StateDatabase => ({
      get: (path) => inner.get(path), listActions: (key, id) => inner.listActions(key, id),
      transaction: (body) => inner.transaction((tx) => body(new Proxy(tx, {
        get: (target, property) => {
          if (failing && property === "delete") return (path: string) => { if (path === actionPath) throw new Error("the store failed at the delete"); return target.delete(path); };
          const member: unknown = Reflect.get(target, property);
          return typeof member === "function" ? member.bind(target) : member;
        },
      }))),
    });
    await w.sweep(breaks).catch(() => undefined);
    // The measurement ran once and the transaction failed after staging the receipt: the receipt is not there, and neither is a delete.
    expect(w.imageCalls()).toBe(1);
    expect(await w.attempts()).toBeNull();
    const kept = await w.db.get<Action>(actionPath);
    expect(kept).not.toBeNull();
    expect(kept?.status).not.toBe("succeeded");
    expect(await w.evidenceOf(TAKE.unit, TAKE.gate)).toEqual([]);
    // The store works again and the backoff has passed: the visit makes its attempt, and the receipt and the delete commit together.
    failing = false;
    w.state.now += 60 * 60_000;
    await w.sweep();
    expect(w.imageCalls()).toBe(2);
    expect((await w.attempts())?.actionIds).toContain(actionId);
    expect(await w.db.get(actionPath)).toBeNull();
    expect(await w.marker()).toMatchObject({ state: "owed" });
    // And a committed receipt suppresses any later visit: no port call.
    await w.sweep();
    expect(w.imageCalls()).toBe(2);
  }, 300_000);

  // Final review finding 2: a claim another worker's live lease refuses defers the visit, whatever a later read of that lease says.
  test("[R4-57b] a claim refused by another worker's live lease, whose lease then lapses before the final owed read, is deferred, not marked waiting: the lapsed action is taken over and decided once", async () => {
    const w = await mountedWorld();
    const queued = await enqueueStudioGateAction(w.db, ADDRESS, { unit: shotUnit("SH02"), gate: "still", authority: "instrument", cost: "free" }, { ...OPTIONS, release: w.release });
    // Another worker's claim, under a short lease: live when the sweep tries it, lapsed ten seconds later, inside the sweep's own window.
    await new ProductionRepository(w.db, ADDRESS.accountId, { maxClockSkewMs: 1_000, clock: () => w.state.now }).claim(ADDRESS.productionId, queued.action.id, queued.production.revision, "runner", `claim-${queued.action.id}`, 5_000);
    const actionPath = hostedActionPath(ADDRESS.accountId, queued.action.id);
    // The clock barrier: a transaction that reads the held action and returns nothing is the sweep's refused claim; the lease then lapses before the next listing. When it has been refused, the lease lapses.
    let refused = false, barrier = false;
    const lapsing = (inner: StateDatabase): StateDatabase => ({
      get: (path) => inner.get(path),
      // The first listing after the refused claim is the executor's final owed read: the lease lapses just before it.
      listActions: (key, id) => { if (refused && !barrier) { barrier = true; w.state.now += 10_000; } return inner.listActions(key, id); },
      transaction: async (body) => {
        let touched = false;
        const result = await inner.transaction((tx) => body(new Proxy(tx, {
          get: (target, property) => {
            if (property === "get") return (path: string) => { if (path === actionPath) touched = true; return target.get(path); };
            const member: unknown = Reflect.get(target, property);
            return typeof member === "function" ? member.bind(target) : member;
          },
        })));
        if (touched && result === null) refused = true;
        return result;
      },
    });
    const result = await w.sweep(lapsing);
    expect(barrier).toBe(true);
    // The refused claim deferred the visit: no waiting marker was written for a blocker that cleared by itself, the same sweep's next visit took the lapsed action over, and the check was decided once.
    expect(result.refresh).toMatchObject({ failed: 0 });
    expect(await w.marker()).toMatchObject({ state: "done" });
    expect(w.imageCalls()).toBe(1);
  }, 300_000);

  test("[R4-57] a production whose only blocker is a suspended paid dispatch is marked waiting: no measurement request, the scan completes", async () => {
    const w = await mountedWorld();
    // A paid dispatch that may already have reached its provider: running, its lease long lapsed. Nothing may be enqueued beside it and nothing live holds it.
    await w.db.transaction(async (tx) => tx.create(hostedActionPath(ADDRESS.accountId, "paid-dispatch"), {
      id: "paid-dispatch", productionId: ADDRESS.productionId, kind: STUDIO_GENERATE_ACTION_KIND, paid: true, payload: null, fingerprint: "paid-dispatch",
      status: "running", epoch: 1, owner: "worker", claimId: "claim", expiresAtMs: clock() - 10_000_000, createdAtMs: clock(), updatedAtMs: clock(), result: null,
    } as unknown as Action));
    const result = await w.sweep();
    expect(w.calls).toEqual([]);
    expect(result.refresh).toMatchObject({ state: "complete", refreshed: 0, failed: 0, waiting: 1 });
    expect(await w.marker()).toMatchObject({ state: "waiting" });
    expect(await w.cursor()).toMatchObject({ complete: true, waiting: 1 });
    await w.sweep();
    expect(w.calls).toEqual([]);
  }, 300_000);
});
