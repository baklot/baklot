import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultClassRoutingRecords } from "../../../core/src/default-class-routing.ts";
import { MemoryGcsStorageDriver } from "../../../core/src/gcs-driver.ts";
import { MODEL_CAPABILITIES, type CatalogEntry } from "../../../core/src/provider-catalog-entry.ts";
import { studioRouteFor } from "../../../core/src/provider-endpoints.ts";
import { syntheticPng } from "../../../providers/test/wire-fakes/png.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { operationInputDigest } from "../../src/hosted/operation-state.ts";
import type { ProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { hostedAccountKey, type Json, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { afterStudioAct } from "../../src/hosted/studio/after-act.ts";
import { deliverStudioJournalAct } from "../../src/hosted/studio/act-journal.ts";
import { writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import type { StudioMediaRequest, StudioMediaTransport, StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { outstandingStudioActions } from "../../src/hosted/studio/controller-core.ts";
import { STUDIO_STAGE_CALL_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import { advanceStudioMediaJob, enqueueStudioMediaJob, type StudioMediaRuntime } from "../../src/hosted/studio/media-jobs.ts";
import { createStudioMediaStore } from "../../src/hosted/studio/media-store.ts";
import { archiveStudioProduction, restoreStudioProduction } from "../../src/hosted/studio/production-archive.ts";
import { readStudioResumeView, resumeStudioProduction } from "../../src/hosted/studio/production-resume.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { ensureStudioIndexEntry } from "../../src/hosted/studio/commission.ts";
import { STUDIO_CHANGE_SEND_READINESS_FORMAT, studioChangeSendReadinessPath } from "../../src/hosted/studio/change-send-index.ts";
import { placeStudioProduction } from "../../src/hosted/studio/projects.ts";
import { readStageBinding, studioStageCallPath, studioStageCallsHeadPath } from "../../src/hosted/studio/stage-calls.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { prepareStudioStudyRequest, readStudioStudyRequest } from "../../src/hosted/studio/study-request.ts";
import { advanceStudioStudyRequests, resumeStudioStudyRequest } from "../../src/hosted/studio/study-work.ts";
import { sweepStudioWork, type StudioWorkRuntime } from "../../src/hosted/studio/work-index.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { withSimulatedHoldWriterCutover, wrapSimulatedMemoryDatabase } from "./fixtures/hold-cutover-simulation.ts";
import { runtimeOver } from "./fixtures/change-harness.ts";
import { F3_ACCOUNT_ID, F3_PRODUCTION_ID, f3Documents, f3Policy, f3Release } from "./fixtures/produce-production.ts";

const address = { accountId: F3_ACCOUNT_ID, productionId: F3_PRODUCTION_ID };
const person = { kind: "person", accountId: address.accountId } as const;
const UNKNOWN = { unknown: true } as const;
const measured = { kind: "measurement" as const, observedAt: "2026-11-16T00:00:00Z" };
const entry: CatalogEntry = {
  schemaVersion: 1, provider: "fal", model: "fal-ai/flux/dev", name: "Test image", identity: UNKNOWN, quoteRate: UNKNOWN,
  operationClasses: ["poc-study", "board-study"], capabilities: Object.fromEntries(MODEL_CAPABILITIES.map((key) => [key, { value: true, source: measured }])) as CatalogEntry["capabilities"],
  limits: { durationSeconds: UNKNOWN, aspectRatios: UNKNOWN, resolutions: UNKNOWN, inputBytes: UNKNOWN, promptChars: UNKNOWN },
  outputHosts: UNKNOWN, rate: { requestsPerMinute: UNKNOWN, concurrentJobs: UNKNOWN }, region: UNKNOWN,
  licence: { commercialUse: { value: "allowed" as const, source: measured } }, deprecation: UNKNOWN, listPrice: UNKNOWN, revision: `sha256:${"2".repeat(64)}`,
};
const catalog: ProviderCatalog = { revision: `sha256:${"3".repeat(64)}`, entries: [entry], entry: (provider, model) => provider === entry.provider && model === entry.model ? entry : undefined, forClass: (operationClass) => entry.operationClasses.includes(operationClass) ? [entry] : [] };
let dir: string | undefined;
afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); dir = undefined; });

interface World {
  readonly db: MemoryStateDatabase;
  readonly rt: StudioRuntime;
  readonly media: StudioMediaRuntime;
  readonly sent: StudioMediaRequest[];
  readonly clock: () => number;
}

/** The F3 production with its shot contracts, board-study caps, a fake image route, and a counting transport. */
async function world(): Promise<World> {
  const db = new MemoryStateDatabase();
  const now = Date.now();
  const clock = () => now;
  const classRouting = defaultClassRoutingRecords({ productionId: address.productionId, catalog: catalog.entries }).records;
  await commissionStudioProduction(db, { ...address, budgetLimitMicros: 100_000, policy: f3Policy(), classRouting }, { clock });
  await ensureStudioIndexEntry(db, address.accountId, address.productionId, new Date(now).toISOString());
  await placeStudioProduction(db, address, person, { client: { projectId: "own" }, part: null }, null, { clock });
  for (const doc of f3Documents()) {
    await writeStudioArtifact(db, { ...address, artifactId: doc.artifactId, type: doc.type, baseRevision: null, content: doc.content, author: person, origin: "human_edit", summary: "Test production" }, { clock });
  }
  await db.transaction(async (tx) => {
    tx.create(studioChangeSendReadinessPath(address), { format: STUDIO_CHANGE_SEND_READINESS_FORMAT, sourceRevision: "a".repeat(40), verifiedAt: new Date(now).toISOString(), coverage: { changeSends: true, reviewMedia: true }, evidence: { kind: "post_cutover_create", writerDrain: "study-hold-fixture" } });
  });
  await db.transaction(async (tx) => {
    tx.create(studioTitlePath(address.accountId, address.productionId), { format: STUDIO_TITLE_FORMAT, title: "Study hold proof" });
    tx.create(operationClassSettingsPath(address.accountId), { schemaVersion: 1, revision: 1, classes: { "board-study": { maxOperationMicroUsd: 1000 }, "poc-study": { maxOperationMicroUsd: 1000 } } });
    tx.create(`providerCredentials/${hostedCredentialDocumentId(address.accountId, "fal")}`, { schema: 1, revision: 1, state: "active" });
  });
  dir = await mkdtemp(join(tmpdir(), "study-hold-"));
  const store = createStudioMediaStore({ db, bucket: "study-hold", driver: new MemoryGcsStorageDriver(), cacheDir: dir, probe: async () => { throw new Error("images need no probe"); } });
  const sent: StudioMediaRequest[] = [];
  const transport: StudioMediaTransport = {
    async prepare(request) {
      if (!("kind" in request)) throw new Error("expected media request");
      const route = studioRouteFor(request.provider, request.operationClass);
      if (!route) throw new Error("missing fake route");
      return { operationClass: request.operationClass, transport: { endpointId: route.endpointId, url: "https://vendor.test.invalid/submit", method: "POST", bodyDigest: operationInputDigest(request as unknown as Json) }, handle: request };
    },
    async send(prepared) { sent.push(prepared.handle as StudioMediaRequest); return { providerJobId: null, result: { bytes: syntheticPng(320, 180), mediaType: "image/png" } }; },
  };
  const media: StudioMediaRuntime = {
    release: f3Release(), transport, quotes: { async quote({ candidate }) { return { ...candidate, accountId: address.accountId, ref: `${candidate.provider}/${candidate.model}`, maximumMicroUsd: 100, source: "provider_facts", current: true }; } },
    artifacts: store.artifactStore({ ...address, unitId: "test", operation: "fixture" }), resultStore: (owner, guard) => store.artifactStore(owner, guard),
    credentials: { forOperation: async () => "fake-key", forRead: async () => "fake-key" }, pricing: { trustedTariffKeys: {}, quoteMaxAgeMs: null }, catalog: () => catalog,
    maxClockSkewMs: 0, workerId: "test", leaseMs: 60_000, clock, measuredDuration: async () => null, downloadMedia: async () => { throw new Error("unexpected download"); },
  };
  const base = runtimeOver(db, null, clock);
  const rt = withSimulatedHoldWriterCutover({ ...base, release: f3Release(), media: { store, tool: null, jobs: { start: async () => true }, notify: async () => { } } } as StudioRuntime);
  return { db, rt, media, sent, clock };
}

/** The accepted shot plan, written as the stage-call commit writes it. */
async function acceptShotPlan(db: MemoryStateDatabase): Promise<void> {
  const binding = (await readStageBinding(db, address, loadStudioStageRegistry().byId["shot-plan"])).binding;
  const id = "call_shot_plan";
  const call = { schemaVersion: 1, id, productionId: address.productionId, stageId: "shot-plan", call: "accept", binding, version: null, noteIds: [], actor: person, createdAt: new Date(0).toISOString() };
  await db.transaction(async (tx) => {
    tx.set(studioStageCallPath(address, "shot-plan", id), call);
    tx.set(studioStageCallsHeadPath(address, "shot-plan"), { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: address.productionId, stageId: "shot-plan", callIds: [id] });
  });
}

/** The owner act's commit writes the storyboard request, stamped for the epoch that act ran in. */
async function requestStoryboard(db: MemoryStateDatabase, authorizedEpoch: string | null): Promise<void> {
  await db.transaction(async (tx) => {
    const prepared = await prepareStudioStudyRequest(tx, address, { stageId: "storyboard", trigger: "call:call_shot_plan", authorizedEpoch, callStageId: "shot-plan" });
    prepared.write(tx);
  });
}

/** A sweep runtime over the same store, with the media, after-work and study ports wired as the server wires them. */
function sweepOf(w: World, db: StateDatabase = w.db): StudioWorkRuntime {
  const rt = { ...w.rt, db } as StudioRuntime;
  return {
    db, clock: w.clock, maxClockSkewMs: 0, workerId: "sweep", leaseMs: 60_000, releaseKey: "release-key",
    async stepMedia(target, actionId, untilMs, expectedEpoch) {
      return (await advanceStudioMediaJob(db, target, actionId, { ...w.media, claimDeadlineMs: untilMs, expectedWorkEpoch: expectedEpoch ?? null })).kind;
    },
    async stepGeneration() { return "nothing"; },
    async afterWork(target, actionId, epoch, scope) { return afterStudioAct(rt, target, { kind: "action_finished", actionId }, epoch, scope); },
    deliverJournalAct: (target, token, epoch) => deliverStudioJournalAct(rt, target, token, epoch),
    async resumeGates() { },
    async reconcileUnknown() { return "held"; },
    async settle() { return 0; },
    async productions() { return [address.productionId]; },
    resumeStudyRequest: (target, request, epoch, untilMs) => resumeStudioStudyRequest(rt, target, request, epoch, untilMs),
    log() { },
  };
}

/** A database view that records every document path a commit writes, before the write reaches the store. */
function recording(db: MemoryStateDatabase): { readonly db: StateDatabase; readonly writes: string[] } {
  const writes: string[] = [];
  return {
    writes,
    db: wrapSimulatedMemoryDatabase(db, {
      get: <T>(path: string) => db.get<T>(path),
      listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction<T>((tx) => body({
        get: <V>(path: string) => tx.get<V>(path),
        create: (path, value) => { writes.push(path); tx.create(path, value); },
        set: (path, value) => { writes.push(path); tx.set(path, value); },
        delete: (path) => { writes.push(path); tx.delete(path); },
      })),
    }),
  };
}

describe("study holds", () => {
  test("Restore leaves an active study request held and dispatches nothing; only Resume releases its named study, once", async () => {
    const w = await world();
    await acceptShotPlan(w.db);
    await requestStoryboard(w.db, null);
    // The first pass derives the storyboard board from the accepted shot plan (its revision changes) and queues study 1.
    expect(await advanceStudioStudyRequests(w.rt, address, null)).toBe(true);
    const first = await outstandingStudioActions(w.db, address);
    expect(first).toHaveLength(1);
    expect((await advanceStudioMediaJob(w.db, address, first[0]!.id, w.media)).kind).toBe("finished");
    expect(w.sent).toHaveLength(1);
    expect(await outstandingStudioActions(w.db, address)).toEqual([]);

    // Archive, then restore: restore writes its membership and act, and dispatches nothing.
    await archiveStudioProduction(w.rt, address, person);
    const restoring = recording(w.db);
    await restoreStudioProduction({ ...w.rt, db: restoring.db } as StudioRuntime, address, person);
    expect(restoring.writes.some((path) => path.includes("/studyRequests/") || path.includes("/studioWork/afterWork"))).toBe(false);
    expect(w.sent).toHaveLength(1);
    expect(await outstandingStudioActions(w.db, address)).toEqual([]);
    expect(await readStudioStudyRequest(w.db, address, "storyboard")).toMatchObject({ state: "active", authorizedEpoch: null });
    const replay = recording(w.db);
    await restoreStudioProduction({ ...w.rt, db: replay.db } as StudioRuntime, address, person);
    expect(replay.writes).toEqual([]);

    // Resume GET lists the storyboard study, priced at start.
    const view = await readStudioResumeView(w.rt, address, person, async () => true);
    expect(view.items.find((item) => item.id === "study:storyboard")).toMatchObject({ kind: "study", availability: "ready", cost: "priced_at_start" });

    // Resume POST releases it. No image call.
    const releasing = recording(w.db);
    await resumeStudioProduction({ ...w.rt, db: releasing.db } as StudioRuntime, address, person, { holdId: view.holdId, previewDigest: view.previewDigest }, async () => true);
    expect(w.sent).toHaveLength(1);
    expect(releasing.writes.some((path) => path.includes("/archiveActs/resume-"))).toBe(true);

    // One sweep runs the named study once, under the release.
    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    expect(w.sent).toHaveLength(2);
    const scoped = (await w.db.listActions(hostedAccountKey(address.accountId), address.productionId)).filter((action) => action.releaseHoldId === view.holdId);
    expect(scoped).toHaveLength(1);
    expect(scoped[0]!.studioStudySource).toMatchObject({ stageId: "storyboard", trigger: "call:call_shot_plan" });

    // The replay adds none.
    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    expect(w.sent).toHaveLength(2);
  });

  test("while paused, the after-act step, an enqueue and the sweep write nothing and make no image call", async () => {
    const w = await world();
    await acceptShotPlan(w.db);
    await requestStoryboard(w.db, null);
    await archiveStudioProduction(w.rt, address, person);
    const paused = recording(w.db);
    const pausedRt = { ...w.rt, db: paused.db } as StudioRuntime;
    expect(await afterStudioAct(pausedRt, address, { kind: "stage_call", stageId: "shot-plan", callId: "call_shot_plan" }, null)).toBe("stopped");
    await expect(enqueueStudioMediaJob(paused.db, address, {
      operationClass: "board-study", unit: { kind: "storyboard", id: "study-paused" }, stationId: "storyboard", scope: null,
      draft: { kind: "image", prompt: "Paused study", steering: [], width: 320, height: 180, aspect: "16:9" }, technique: null, pin: null, attempt: 1,
      result: { artifactId: "board-study/SH01", type: "board-study", summary: "Paused", inputs: [] },
    }, { expectedWorkEpoch: null })).rejects.toThrow();
    await sweepStudioWork(sweepOf(w, paused.db), { budgetMs: 60_000 });
    expect(w.sent).toHaveLength(0);
    expect(paused.writes).toEqual([]);
  });

  test("a forged study source is refused at enqueue, and nothing is sent", async () => {
    const w = await world();
    await acceptShotPlan(w.db);
    await requestStoryboard(w.db, null);
    await archiveStudioProduction(w.rt, address, person);
    await restoreStudioProduction(w.rt, address, person);
    const view = await readStudioResumeView(w.rt, address, person, async () => true);
    await expect(enqueueStudioMediaJob(w.db, address, {
      operationClass: "board-study", unit: { kind: "storyboard", id: "forged" }, stationId: "storyboard", scope: null,
      draft: { kind: "image", prompt: "Forged", steering: [], width: 320, height: 180, aspect: "16:9" }, technique: null, pin: null, attempt: 1,
      result: { artifactId: "board-study/SH01", type: "board-study", summary: "Forged", inputs: [] },
    }, { expectedWorkEpoch: view.holdId, releaseHoldId: view.holdId, studioStudySource: { stageId: "storyboard", trigger: "call:call_shot_plan", logicalStepId: "media/storyboard/forged/board-study/1", inputDigest: `sha256:${"0".repeat(64)}` } })).rejects.toThrow();
    expect(w.sent).toHaveLength(0);
  });
});
