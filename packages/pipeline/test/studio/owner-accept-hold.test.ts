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
import { hostedActionPath, type Action, type Json, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import type { StudioMediaRequest, StudioMediaTransport, StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { outstandingStudioActions } from "../../src/hosted/studio/controller-core.ts";
import { writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { advanceStudioMediaJob, type StudioMediaRuntime } from "../../src/hosted/studio/media-jobs.ts";
import { afterStudioAct } from "../../src/hosted/studio/after-act.ts";
import { deliverStudioJournalAct } from "../../src/hosted/studio/act-journal.ts";
import { resumeStudioStudyRequest } from "../../src/hosted/studio/study-work.ts";
import { createStudioMediaStore } from "../../src/hosted/studio/media-store.ts";
import { archiveStudioProduction, restoreStudioProduction } from "../../src/hosted/studio/production-archive.ts";
import { readStudioResumeView, resumeStudioProduction } from "../../src/hosted/studio/production-resume.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { ensureStudioIndexEntry } from "../../src/hosted/studio/commission.ts";
import { STUDIO_CHANGE_SEND_READINESS_FORMAT, studioChangeSendReadinessPath } from "../../src/hosted/studio/change-send-index.ts";
import { placeStudioProduction } from "../../src/hosted/studio/projects.ts";
import { readStudioWorkFence } from "../../src/hosted/studio/resume-hold.ts";
import { studioStageCallsHeadPath } from "../../src/hosted/studio/stage-calls.ts";
import { readStudioStageCallView, type StudioStageViewOptions } from "../../src/hosted/studio/stage-view.ts";
import { studioStageCall } from "../../src/hosted/studio/front-door.ts";
import { readStudioStudyRequest, STUDIO_STUDY_REQUEST_FORMAT, studioStudyRequestPath } from "../../src/hosted/studio/study-request.ts";
import { sweepStudioWork, type StudioWorkRuntime } from "../../src/hosted/studio/work-index.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { withSimulatedHoldWriterCutover, wrapSimulatedMemoryDatabase } from "./fixtures/hold-cutover-simulation.ts";
import { runtimeOver } from "./fixtures/change-harness.ts";
import { F3_ACCOUNT_ID, F3_PRODUCTION_ID, f3Documents, f3Policy, f3Release } from "./fixtures/produce-production.ts";

// Control for the owner's own accept in a production that has ever been held. The world helper is copied from
// study-hold.test.ts, which stays unedited.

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
const options: StudioStageViewOptions = { reads: { release: f3Release(), agentGrants: [] }, hasPasskey: false, timeZone: "UTC" };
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
  dir = await mkdtemp(join(tmpdir(), "owner-accept-hold-"));
  const store = createStudioMediaStore({ db, bucket: "owner-accept-hold", driver: new MemoryGcsStorageDriver(), cacheDir: dir, probe: async () => { throw new Error("images need no probe"); } });
  const sent: StudioMediaRequest[] = [];
  const transport: StudioMediaTransport = {
    async prepare(request) {
      if (!("kind" in request)) throw new Error("expected media request");
      const route = studioRouteFor(request.provider, request.operationClass);
      if (!route) throw new Error("missing fake route");
      return { operationClass: request.operationClass, transport: { endpointId: route.endpointId, url: "https://vendor.test.invalid/submit", method: "POST", bodyDigest: operationInputDigest(request as unknown as Json) }, handle: request };
    },
    async send(prepared) {
      sent.push(prepared.handle as StudioMediaRequest);
      return { providerJobId: `fal-req-${sent.length}`, result: { bytes: syntheticPng(320, 180), mediaType: "image/png" } };
    },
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

/** A sweep runtime over the same store, wired as the server wires the media and after-work ports. */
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

/** A database view that records every document path each commit writes, grouped by transaction. */
function recording(db: MemoryStateDatabase): { readonly db: StateDatabase; readonly writes: string[]; readonly transactions: string[][] } {
  const writes: string[] = [];
  const transactions: string[][] = [];
  return {
    writes,
    transactions,
    db: wrapSimulatedMemoryDatabase(db, {
      get: <T>(path: string) => db.get<T>(path),
      listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction<T>((tx) => {
        const own: string[] = [];
        transactions.push(own);
        return body({
          get: <V>(path: string) => tx.get<V>(path),
          create: (path, value) => { writes.push(path); own.push(path); tx.create(path, value); },
          set: (path, value) => { writes.push(path); own.push(path); tx.set(path, value); },
          delete: (path) => { writes.push(path); own.push(path); tx.delete(path); },
        });
      }),
    }),
  };
}

/** Archive, restore and Resume with nothing named: the production is ever-held, its hold released, and no study is named. */
async function heldAndResumed(w: World): Promise<string> {
  await archiveStudioProduction(w.rt, address, person);
  await restoreStudioProduction(w.rt, address, person);
  const view = await readStudioResumeView(w.rt, address, person, async () => true);
  await resumeStudioProduction(w.rt, address, person, { holdId: view.holdId, previewDigest: view.previewDigest }, async () => true);
  const fence = await readStudioWorkFence(w.db, address);
  expect(fence).toEqual({ state: "active", epoch: view.holdId });
  return view.holdId;
}

describe("owner accept in an ever-held production", () => {
  test("control: the owner's accept writes its storyboard request in its own commit and starts study 1 with no further Resume", async () => {
    const w = await world();
    const epoch = await heldAndResumed(w);
    const shotPlan = await readStudioStageCallView(w.rt, address, person, "shot-plan", options);
    const recorded = recording(w.db);
    const { callId } = await studioStageCall({ ...w.rt, db: recorded.db } as StudioRuntime, address, { person, stageId: "shot-plan", call: "accept", viewDigest: shotPlan.viewDigest }, options) as { callId: string };

    // (a) The request is written by the accept's own commit, stamped with the current epoch and direct.
    const requestPath = studioStudyRequestPath(address, "storyboard");
    const request = await readStudioStudyRequest(w.db, address, "storyboard");
    expect(request).toMatchObject({ trigger: `call:${callId}`, callStageId: "shot-plan", state: "active", authorizedEpoch: epoch });
    expect(request?.releaseHoldId).toBeUndefined();
    const commit = recorded.transactions.find((writes) => writes.includes(requestPath));
    expect(commit).toBeDefined();
    expect(commit).toContain(studioStageCallsHeadPath(address, "shot-plan"));

    // (b) Exactly one outstanding storyboard study, enqueued with the epoch scope the enqueue stored; no image yet.
    const outstanding = (await outstandingStudioActions(w.db, address)) as Action[];
    expect(outstanding).toHaveLength(1);
    const action = outstanding[0]!;
    expect(action.authorizedEpoch).toBe(epoch);
    expect(action.releaseHoldId).toBeUndefined();
    expect(action.studioStudySource).toBeUndefined();
    expect(request?.lastActionId).toBe(action.id);
    expect(recorded.transactions.some((writes) => writes.includes(hostedActionPath(address.accountId, action.id)) && writes.includes(requestPath))).toBe(true);
    expect(w.sent).toHaveLength(0);

    // (c) One sweep sends exactly one image for it.
    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    expect(w.sent).toHaveLength(1);
    expect((await readStudioWorkFence(w.db, address)).epoch).toBe(epoch);
  });

  test("continuation control: a request produced without an owner act stays held under the hold, enqueues nothing, and sends no image", async () => {
    const w = await world();
    const epoch = await heldAndResumed(w);
    // A continuation-produced follow-on carries the same storyboard trigger, with the continuation's origin stamp.
    // No production code path writes a study request from a study completion, so this record is seeded with that stamp.
    await w.db.transaction(async (tx) => {
      tx.create(studioStudyRequestPath(address, "storyboard"), { format: STUDIO_STUDY_REQUEST_FORMAT, stageId: "storyboard", trigger: "call:call_shot_plan", state: "active", callStageId: "shot-plan", authorizedEpoch: epoch, releaseHoldId: epoch });
    });
    const request = await readStudioStudyRequest(w.db, address, "storyboard");
    expect(request).toMatchObject({ authorizedEpoch: epoch, releaseHoldId: epoch });
    expect(await outstandingStudioActions(w.db, address)).toEqual([]);
    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    expect(await outstandingStudioActions(w.db, address)).toEqual([]);
    expect(w.sent).toHaveLength(0);
    expect(await readStudioStudyRequest(w.db, address, "storyboard")).toEqual(request);
  });
});
