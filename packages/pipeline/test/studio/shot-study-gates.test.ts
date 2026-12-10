import { describe, expect, test } from "bun:test";
import { syntheticPng } from "../../../providers/test/wire-fakes/png.ts";
import { BudgetRepository } from "../../src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedOperationPath, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { hostedActionPath, ProductionRepository, StateConflict, type Action, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { openStudioIntentReview, readStudioProductionView, type StudioProductionView } from "../../src/hosted/studio/controller.ts";
import { beginStudioGeneration, executeStudioGeneration, resumeStudioRendererWait } from "../../src/hosted/studio/generation.ts";
import { studioApprovedShotStudy } from "../../src/hosted/studio/graph.ts";
import { extractStudioPassageStill, passageStillSource } from "../../src/hosted/studio/joins/passage-stills.ts";
import { studioArtifactPointerPath, studioDigest, type StudioMediaTransport, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { readStudioRendererWait } from "../../src/hosted/studio/renderer-wait.ts";
import { readStudioOperationResult } from "../../src/hosted/studio/operation-result.ts";
import type { StudioBoardIndex } from "../../src/hosted/studio/board-index-record.ts";
import { enqueueFundedGeneration } from "./funding.ts";
import { seedJoinsProduction, driveJoinsToPassage } from "./fixtures/joins-world.ts";
import { spend, studioRuntime, type World } from "./fixtures/l-prod-world.ts";
import { probePort } from "./fixtures/l-prod-technique-world.ts";
import { ADDRESS, APPROVER, CLOCK_MS, LEASE_MS, OPTIONS, SKEW_MS, claimAction, clock, decide, lockIntent, opening, runtimeOf, seedWorld } from "./fixtures/produce-flow.ts";

/** Advance a study's revision without changing its bytes: the queued reference must include the revision. */
async function replaceStudy(db: StateDatabase, shotId: string) {
 const artifactId = `board-study/${shotId}`;
 const previous = await readStudioArtifact(db, { ...ADDRESS, artifactId });
 if (previous === null || previous.revision.inputDigest === undefined) throw new Error("the fixture study is missing");
 await writeStudioArtifact(db, {
  ...ADDRESS, artifactId, type: "board-study", baseRevision: previous.pointer.revision, content: null,
  digest: previous.pointer.digest, inputDigest: previous.revision.inputDigest,
  author: { kind: "person", accountId: ADDRESS.accountId }, origin: "human_edit", summary: "Revised study",
  lineage: { from: "human_input" },
 }, { clock });
}

async function readyWorld() {
 const { db, release } = await seedWorld();
 await lockIntent(db, release);
 return { db, release, runtime: runtimeOf(release, spend) };
}

/** Change only an in-memory board index, keeping its checksum consistent for the pure approval resolver. */
function withBoardIndex(view: StudioProductionView, change: (index: StudioBoardIndex) => void): StudioProductionView {
 const board = view.state.artifacts.get("board");
 if (board?.boardIndex === undefined) throw new Error("fixture board has no index");
 const index = structuredClone(board.boardIndex);
 change(index);
 const artifacts = new Map(view.state.artifacts);
 artifacts.set("board", { ...board, boardIndex: index, digest: studioDigest(index) });
 return { ...view, state: { ...view.state, artifacts } };
}

describe("still work requires the approved study", () => {
 test("the approval resolver refuses missing, rejected, wrong-shot, text-only and retired studies", async () => {
  const { db, release } = await readyWorld();
  const view = await readStudioProductionView(db, ADDRESS, release);
  const approved = studioApprovedShotStudy(view, "SH02");
  if (!approved.ok) throw new Error(`fixture has no approved study: ${approved.reason}`);
  expect(studioApprovedShotStudy(view, "SH03")).toMatchObject({ ok: true, study: { artifactId: "board-study/SH03" } });

  const artifacts = new Map(view.state.artifacts);
  artifacts.delete(approved.study.artifactId);
  expect(studioApprovedShotStudy({ ...view, state: { ...view.state, artifacts } }, "SH02")).toEqual({ ok: false, reason: "sketch_missing" });
  const empty = withBoardIndex(view, (index) => { index.entries.find((item) => item.shotId === "SH02")!.study = null; });
  expect(studioApprovedShotStudy(empty, "SH02")).toEqual({ ok: false, reason: "sketch_missing" });
  const wrong = withBoardIndex(view, (index) => { index.entries.find((item) => item.shotId === "SH02")!.study = index.entries.find((item) => item.shotId === "SH03")!.study; });
  expect(studioApprovedShotStudy(wrong, "SH02")).toEqual({ ok: false, reason: "sketch_wrong_shot" });
  const words = withBoardIndex(view, (index) => { const entry = index.entries.find((item) => item.shotId === "SH02")!; entry.textOnly = true; entry.study = null; });
  expect(studioApprovedShotStudy(words, "SH02")).toEqual({ ok: false, reason: "sketch_text_only" });

  const plan = view.state.artifacts.get("production-plan");
  const prohibition = view.state.artifacts.get("constraints");
  if (plan === undefined || prohibition === undefined) throw new Error("fixture has no plan or constraints");
  const retired = withBoardIndex(view, (index) => {
   index.retiredStudies.push({
    shotId: "SH02", study: approved.study,
    plan: { artifactId: plan.artifactId, revision: plan.revision, digest: plan.digest },
    prohibition: { artifactId: prohibition.artifactId, revision: prohibition.revision, digest: prohibition.digest },
    actor: { kind: "person", accountId: ADDRESS.accountId }, at: new Date(CLOCK_MS).toISOString(), origin: "human_edit",
   });
  });
  expect(studioApprovedShotStudy(retired, "SH02")).toEqual({ ok: false, reason: "sketch_retired" });

  const review = { ...view.review, versions: view.review.versions.map((record) => record.version.stage !== "board" ? record : {
   ...record, decisions: record.decisions.map((decision) => decision.decision === "approve" ? { ...decision, decision: "reject" as const, reason: "Use another study." } : decision),
  }) };
  expect(studioApprovedShotStudy({ ...view, review }, "SH02")).toEqual({ ok: false, reason: "board_unapproved" });
 });

 test("generated still records the exact study without sending it as a reference", async () => {
  const { db, release, runtime: base } = await readyWorld();
  const approved = studioApprovedShotStudy(await readStudioProductionView(db, ADDRESS, release), "SH02");
  if (!approved.ok) throw new Error(`fixture has no approved study: ${approved.reason}`);
  const requests: Parameters<typeof base.transport.prepare>[0][] = [];
  const transport = {
   prepare: async (...args: Parameters<typeof base.transport.prepare>) => { requests.push(args[0]); return base.transport.prepare(...args); },
   send: base.transport.send.bind(base.transport),
   poll: base.transport.poll!.bind(base.transport),
  };
  const runtime = { ...base, transport };
  const queued = await enqueueFundedGeneration(db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release, clock });
  let lease = await claimAction(db, queued.actionId, queued.production.revision);
  let finished = await executeStudioGeneration(db, ADDRESS, { lease, expectedRevision: queued.production.revision }, runtime);
  for (let n = 0; n < 5 && finished.outcome.outcome === "waiting_provider"; n++) {
   lease = await claimAction(db, queued.actionId, finished.production.revision);
   finished = await executeStudioGeneration(db, ADDRESS, { lease, expectedRevision: finished.production.revision }, runtime);
  }
  expect(finished.outcome.outcome).toBe("result");
  const still = await readStudioArtifact(db, { ...ADDRESS, artifactId: "shot-still/SH02/1" });
  expect(still?.revision.inputs).toContainEqual(approved.study);
  expect(requests.length).toBeGreaterThan(0);
  expect(requests.every((request) => "startFrame" in request && request.startFrame === null && !JSON.stringify(request).includes(approved.study.artifactId))).toBe(true);
 });

 test("a revised study after queue prevents renderer and provider work", async () => {
  const { db, release, runtime: base } = await readyWorld();
  const queued = await enqueueFundedGeneration(db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release, clock });
  await replaceStudy(db, "SH02");
  expect(studioApprovedShotStudy(await readStudioProductionView(db, ADDRESS, release), "SH02")).toEqual({ ok: false, reason: "sketch_stale" });
  let sends = 0;
  const runtime = { ...base, transport: { ...base.transport, prepare: base.transport.prepare.bind(base.transport), send: async () => { sends++; throw new Error("must not send"); } } };
  const lease = await claimAction(db, queued.actionId, queued.production.revision);
  const finished = await executeStudioGeneration(db, ADDRESS, { lease, expectedRevision: queued.production.revision }, runtime);
  expect(finished.outcome).toMatchObject({ outcome: "not_submitted", operationId: null, reason: "request_changed" });
  expect(await db.get<Action>(hostedActionPath(ADDRESS.accountId, queued.actionId))).toMatchObject({ status: "succeeded" });
  expect(sends).toBe(0);
  expect(await readStudioArtifact(db, { ...ADDRESS, artifactId: "shot-still/SH02/1" })).toBeNull();
 });

 test("a real board rejection after queue prevents still dispatch", async () => {
  const { db, release, runtime } = await readyWorld();
  const queued = await enqueueFundedGeneration(db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release, clock });
  const board = await openStudioIntentReview(db, ADDRESS, "board", opening(release), OPTIONS);
  await decide(db, release, APPROVER, board.version, { decision: { value: "reject", reason: "The composition needs to change." } }, ADDRESS, { unpriced: true });
  expect(studioApprovedShotStudy(await readStudioProductionView(db, ADDRESS, release), "SH02")).toEqual({ ok: false, reason: "board_unapproved" });
  const lease = await claimAction(db, queued.actionId, queued.production.revision);
  const finished = await executeStudioGeneration(db, ADDRESS, { lease, expectedRevision: queued.production.revision }, runtime);
  expect(finished.outcome).toMatchObject({ outcome: "not_submitted", operationId: null, reason: "request_changed" });
  expect(await db.get<Action>(hostedActionPath(ADDRESS.accountId, queued.actionId))).toMatchObject({ status: "succeeded" });
  expect(runtime.routed.stills.fal.requests).toHaveLength(0);
  expect(runtime.routed.stills.atlas.requests).toHaveLength(0);
  expect(await readStudioArtifact(db, { ...ADDRESS, artifactId: "shot-still/SH02/1" })).toBeNull();
 });

 test("a moved study at the wire fence releases the consumed permit without a provider request", async () => {
  const { db, release, runtime: base } = await readyWorld();
  const queued = await enqueueFundedGeneration(db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release, clock });
  const budgets = new BudgetRepository(db, ADDRESS.accountId);
  const beforeProduction = await budgets.getProductionBudget(ADDRESS.productionId);
  const beforeSources = await budgets.getStationBudget(ADDRESS.productionId, "sources");
  let enteredTransport = 0;
  const transport = {
   prepare: base.transport.prepare.bind(base.transport),
   async send(...args: Parameters<typeof base.transport.send>) {
    enteredTransport++;
    await replaceStudy(db, "SH02");
    return base.transport.send(...args);
   },
   poll: base.transport.poll!.bind(base.transport),
  };
  const lease = await claimAction(db, queued.actionId, queued.production.revision);
  const finished = await executeStudioGeneration(db, ADDRESS, { lease, expectedRevision: queued.production.revision }, { ...base, transport });
  expect(enteredTransport).toBe(1);
  expect(finished.outcome).toMatchObject({ outcome: "not_submitted", reason: "dispatch_refused", detail: "the approved board study or review moved before dispatch" });
  if (finished.outcome.outcome !== "not_submitted" || finished.outcome.operationId === null) throw new Error("the refused request has no operation");
  const operation = await db.get<ProviderOperation>(hostedOperationPath(ADDRESS.accountId, finished.outcome.operationId));
  expect(operation).toMatchObject({ state: "not_submitted", dispatchConsumed: true, actualMicros: 0, costEvidenceDigest: "hosted:refused-before-wire" });
  expect(base.routed.stills.fal.requests).toHaveLength(0);
  expect(base.routed.stills.atlas.requests).toHaveLength(0);
  const afterProduction = await budgets.getProductionBudget(ADDRESS.productionId);
  const afterSources = await budgets.getStationBudget(ADDRESS.productionId, "sources");
  expect(afterProduction).toMatchObject({ reservedMicros: beforeProduction?.reservedMicros, spentMicros: beforeProduction?.spentMicros });
  expect(afterSources).toMatchObject({ reservedMicros: beforeSources?.reservedMicros, spentMicros: beforeSources?.spentMicros });
  expect(await readStudioArtifact(db, { ...ADDRESS, artifactId: "shot-still/SH02/1" })).toBeNull();
 });

 test("a stale study cancels an already-reserved retry without a provider request", async () => {
  const { db, release, runtime } = await readyWorld();
  const queued = await enqueueFundedGeneration(db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release, clock });
  const lease = await claimAction(db, queued.actionId, queued.production.revision);
  const claim = { lease, expectedRevision: queued.production.revision };
  const begun = await beginStudioGeneration(db, ADDRESS, claim, runtime);
  expect(begun.operation.state).toBe("reserved");
  await replaceStudy(db, "SH02");
  const finished = await executeStudioGeneration(db, ADDRESS, claim, runtime);
  expect(finished.outcome).toMatchObject({ outcome: "not_submitted", operationId: begun.operation.id });
  expect(await db.get<ProviderOperation>(hostedOperationPath(ADDRESS.accountId, begun.operation.id))).toMatchObject({ state: "not_submitted", actualMicros: 0 });
  expect(await new BudgetRepository(db, ADDRESS.accountId).getProductionBudget(ADDRESS.productionId)).toMatchObject({ reservedMicros: 0, spentMicros: 0 });
  expect(runtime.routed.stills.fal.requests).toHaveLength(0);
  expect(runtime.routed.stills.atlas.requests).toHaveLength(0);
 });

 test("a renderer-wait retry cannot resume after its study revision moves", async () => {
  const { db, release, runtime: base } = await readyWorld();
  const queued = await enqueueFundedGeneration(db, ADDRESS, { shotId: "SH01", artifact: "shot-still" }, { release, clock });
  const lease = await claimAction(db, queued.actionId, queued.production.revision);
  const finished = await executeStudioGeneration(db, ADDRESS, { lease, expectedRevision: queued.production.revision }, { ...base, renderer: undefined });
  expect(finished.outcome).toMatchObject({ outcome: "held", reason: "renderer_unavailable" });
  const waits = await readStudioRendererWait(db, ADDRESS);
  expect(waits).toHaveLength(1);
  await replaceStudy(db, "SH01");
  expect(await resumeStudioRendererWait(db, ADDRESS, waits[0]!, { release, clock })).toBe("deferred");
  expect(await readStudioRendererWait(db, ADDRESS)).toEqual(waits);
  expect(await readStudioArtifact(db, { ...ADDRESS, artifactId: "shot-still/SH01/1" })).toBeNull();
 });

 test("a passage-frame extraction stops when its study moves during the tool call and cannot retry", async () => {
  const db = new MemoryStateDatabase();
  const release = await seedJoinsProduction(db, undefined, ADDRESS, "human");
  await lockIntent(db, release);
  const base = studioRuntime(db, release);
  const world: World = { db, release, rt: base, runtime: runtimeOf(release, spend) };
  await driveJoinsToPassage(world, undefined, async () => { throw new StateConflict("leave the passage still for this test"); }, true);
  const source = passageStillSource((await readStudioProductionView(db, ADDRESS, release)).state, "SH04");
  expect(source).toMatchObject({ kind: "previous_take", fromShotId: "SH03" });
  if (source === null || "unavailable" in source) throw new Error("the preceding take is not accepted");
  const probe = probePort({ during: async (job) => {
   if (job.command !== "ffprobe/review-count") throw new Error("the cut should not start");
   await replaceStudy(db, "SH04");
  } });
  const tools: NonNullable<StudioRuntime["tools"]> = {
   async run(address, job, owner, epoch, guard) {
    const receipt = await probe.port.run(address, job, owner, epoch, guard);
    return { ...receipt, values: { streams: [{ codec_type: "video", nb_read_frames: "120", width: 320, height: 180 }] } };
   },
  };
  const rt = { ...base, tools, media: { store: { async stat(_address: unknown, digest: string) {
   const blob = world.runtime.artifacts.bytesOf(digest);
   return { digest, bytes: blob.bytes.byteLength, mediaType: blob.mediaType, durationSeconds: null };
  } } } } as unknown as StudioRuntime;
  await expect(extractStudioPassageStill(rt, ADDRESS, "SH04")).rejects.toThrow("moved while the still was cut");
  expect(probe.jobs.map((job) => job.command)).toEqual(["ffprobe/review-count"]);
  await expect(extractStudioPassageStill(rt, ADDRESS, "SH04")).rejects.toThrow("approved board study");
  expect(probe.jobs).toHaveLength(1);
  expect(await readStudioArtifact(db, { ...ADDRESS, artifactId: "shot-still/SH04/1" })).toBeNull();
 });

 test("a crash after preserving a stale paid result resumes accounting without resending", async () => {
  const { db, release, runtime: base } = await readyWorld();
  const queued = await enqueueFundedGeneration(db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release, clock });
  let markerWritten = false;
  let crashed = false;
  const crashDb: StateDatabase = {
   get: (path) => db.get(path),
   listActions: (account, production) => db.listActions(account, production),
   async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
    if (markerWritten && !crashed) { crashed = true; throw new Error("simulated crash after stale marker"); }
    let madeMarker = false;
    const result = await db.transaction((tx) => body({ ...tx, create(path, value) { if (path.endsWith("/studioStaleResult/current")) madeMarker = true; tx.create(path, value); } }));
    if (madeMarker) markerWritten = true;
    return result;
   },
  };
  let now = CLOCK_MS;
  let sends = 0;
  const transport = {
   prepare: base.transport.prepare.bind(base.transport),
   async send() {
    sends++;
    await replaceStudy(db, "SH02");
    return { providerJobId: "fake-job", result: { bytes: syntheticPng(320, 180, "gradient"), mediaType: "image/png" } };
   },
  };
  const runtime = { ...base, transport, clock: () => now };
  const lease = await claimAction(db, queued.actionId, queued.production.revision);
  await expect(executeStudioGeneration(crashDb, ADDRESS, { lease, expectedRevision: queued.production.revision }, runtime)).rejects.toThrow("simulated crash after stale marker");
  expect(markerWritten).toBe(true);
  expect(sends).toBe(1);
  now += LEASE_MS + SKEW_MS + 1;
  const retry = await new ProductionRepository(db, ADDRESS.accountId, { clock: () => now, maxClockSkewMs: SKEW_MS }).claim(ADDRESS.productionId, queued.actionId, queued.production.revision, "retry", "claim-retry", LEASE_MS);
  if (retry === null) throw new Error("could not reclaim the action");
  const finished = await executeStudioGeneration(db, ADDRESS, { lease: retry, expectedRevision: queued.production.revision }, runtime);
  expect(finished.outcome).toMatchObject({ outcome: "failed", reason: "approved_board_study_changed" });
  expect(sends).toBe(1);
  expect(await readStudioArtifact(db, { ...ADDRESS, artifactId: "shot-still/SH02/1" })).toBeNull();
  if (finished.outcome.outcome !== "failed" || finished.outcome.operationId === null) throw new Error("the stale result has no operation");
  const operationId = finished.outcome.operationId;
  const operation = await db.get<ProviderOperation>(hostedOperationPath(ADDRESS.accountId, operationId));
  expect(operation?.state).toBe("result_ready");
  expect(operation?.resultDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
 });

 for (const mode of ["sync", "poll"] as const) {
  test(`${mode} bytes survive approval movement between publication guards`, async () => {
   const { db, release, runtime: base } = await readyWorld();
   const queued = await enqueueFundedGeneration(db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release, clock });
   let receiptWritten = false;
   let moved = false;
   const outputPath = studioArtifactPointerPath(ADDRESS.accountId, ADDRESS.productionId, "shot-still/SH02/1");
   let outputReads = 0;
   const racing: StateDatabase = {
    async get<V>(path: string): Promise<V | null> {
     const value = await db.get<V>(path);
     if (receiptWritten && path === outputPath && ++outputReads === 2) { moved = true; await replaceStudy(db, "SH02"); }
     return value;
    },
    listActions: db.listActions.bind(db),
    async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
     let madeReceipt = false;
     const result = await db.transaction((tx) => body({
      ...tx,
      create(path, value) {
       if (path.endsWith("/studioResultReceipt/current")) madeReceipt = true;
       tx.create(path, value);
      },
     }));
     if (madeReceipt) receiptWritten = true;
     return result;
    },
   };
   let sends = 0;
   let polls = 0;
   const bytes = syntheticPng(320, 180, "gradient");
   const transport: StudioMediaTransport = {
    prepare: base.transport.prepare.bind(base.transport),
    async send() {
     sends++;
     return mode === "sync" ? { providerJobId: null, result: { bytes, mediaType: "image/png" } } : { providerJobId: "fake-job", pending: true };
    },
    async poll() { polls++; return { state: "result", bytes, mediaType: "image/png", evidence: null }; },
   };
   const lease = await claimAction(db, queued.actionId, queued.production.revision);
   const finished = await executeStudioGeneration(racing, ADDRESS, { lease, expectedRevision: queued.production.revision }, { ...base, transport });
   expect(receiptWritten).toBe(true);
   expect(moved).toBe(true);
   expect(finished.outcome).toMatchObject({ outcome: "failed", reason: "approved_board_study_changed" });
   expect(sends).toBe(1);
   expect(polls).toBe(mode === "poll" ? 1 : 0);
   expect(await readStudioArtifact(db, { ...ADDRESS, artifactId: "shot-still/SH02/1" })).toBeNull();
   if (finished.outcome.outcome !== "failed" || finished.outcome.operationId === null) throw new Error("missing paid operation");
   const operation = await db.get<ProviderOperation>(hostedOperationPath(ADDRESS.accountId, finished.outcome.operationId));
   if (operation === null) throw new Error("missing operation");
   const receipt = await readStudioOperationResult(db, ADDRESS, operation);
   expect(operation).toMatchObject({ state: "result_ready", resultDigest: receipt?.digest });
   expect(receipt).toMatchObject({ operationId: operation.id, actionId: queued.actionId, requestDigest: operation.requestDigest, dispatchNonce: operation.dispatchNonce });
   expect((await new BudgetRepository(db, ADDRESS.accountId).getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBeGreaterThan(0);
  });
 }
});
