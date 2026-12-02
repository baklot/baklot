import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultClassRoutingRecords } from "../../../core/src/default-class-routing.ts";
import { MemoryGcsStorageDriver } from "../../../core/src/gcs-driver.ts";
import { MODEL_CAPABILITIES, type CatalogEntry } from "../../../core/src/provider-catalog-entry.ts";
import { studioRouteFor } from "../../../core/src/provider-endpoints.ts";
import { syntheticPng } from "../../../providers/test/wire-fakes/png.ts";
import { productionBudgetPath } from "../../src/hosted/budget-state.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { operationInputDigest } from "../../src/hosted/operation-state.ts";
import type { ProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { hostedActionPath, hostedProductionPath, ProductionRepository, type Action, type Json, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import type { StudioMediaRequest, StudioMediaTransport, StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { outstandingStudioActions } from "../../src/hosted/studio/controller-core.ts";
import { writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { advanceStudioMediaJob, studioMediaJobIdentity, type StudioMediaRuntime } from "../../src/hosted/studio/media-jobs.ts";
import { enqueueFundedMediaJob as enqueueStudioMediaJob } from "./funding.ts";
import { STUDIO_GATE_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import { planStudioStudies, type StudioStudyJobPlan } from "../../src/hosted/studio/intent-generation.ts";
import { afterStudioAct } from "../../src/hosted/studio/after-act.ts";
import { deliverStudioJournalAct } from "../../src/hosted/studio/act-journal.ts";
import { resumeStudioStudyRequest } from "../../src/hosted/studio/study-work.ts";
import { readStudioStudyRequest, STUDIO_STUDY_REQUEST_FORMAT, studioStudyRequestPath } from "../../src/hosted/studio/study-request.ts";
import { createStudioMediaStore } from "../../src/hosted/studio/media-store.ts";
import { archiveStudioProduction, restoreStudioProduction } from "../../src/hosted/studio/production-archive.ts";
import { readStudioResumeView, resumeStudioProduction } from "../../src/hosted/studio/production-resume.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { ensureStudioIndexEntry } from "../../src/hosted/studio/commission.ts";
import { STUDIO_CHANGE_SEND_READINESS_FORMAT, studioChangeSendReadinessPath } from "../../src/hosted/studio/change-send-index.ts";
import { placeStudioProduction } from "../../src/hosted/studio/projects.ts";
import { readStudioWorkFence } from "../../src/hosted/studio/resume-hold.ts";
import { readStudioStageCallView, type StudioStageViewOptions } from "../../src/hosted/studio/stage-view.ts";
import { studioStageCall } from "../../src/hosted/studio/front-door.ts";
import { studioStageCallsHeadPath } from "../../src/hosted/studio/stage-calls.ts";
import { sweepStudioWork, type StudioWorkRuntime } from "../../src/hosted/studio/work-index.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { withSimulatedHoldWriterCutover, wrapSimulatedMemoryDatabase } from "./fixtures/hold-cutover-simulation.ts";
import { runtimeOver } from "./fixtures/change-harness.ts";
import { F3_ACCOUNT_ID, F3_PRODUCTION_ID, f3Documents, f3Policy, f3Release } from "./fixtures/produce-production.ts";

// Owner-direct hold controls. The world helper is copied from owner-accept-hold.test.ts, which this file retires.
//
// Fixture rule: a planned study job is only available in a fixture whose shot-plan is accepted, and an accept leaves an
// outstanding intent gate. Where a control needs a fixture with no outstanding action, the job is planned in an accepted
// fixture and enqueued into the control's own fixture. The enqueue checks that the control names (outstanding, work
// fence) run before the study authorization guard, so the refusal observed is the one the control names.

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
const STALE_EPOCH = "33333333-3333-4333-8333-333333333333";
/** The fake quote's maximumMicroUsd, which each study reserves against the production budget when it starts. */
const RESERVED_PER_STUDY_MICROS = 100;
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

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
    await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...address, artifactId: doc.artifactId, type: doc.type, baseRevision: null, content: doc.content, author: person, origin: "human_edit", summary: "Test production" }, { clock });
  }
  await db.transaction(async (tx) => {
    tx.create(studioChangeSendReadinessPath(address), { format: STUDIO_CHANGE_SEND_READINESS_FORMAT, sourceRevision: "a".repeat(40), verifiedAt: new Date(now).toISOString(), coverage: { changeSends: true, reviewMedia: true }, evidence: { kind: "post_cutover_create", writerDrain: "owner-direct-hold-fixture" } });
  });
  await db.transaction(async (tx) => {
    tx.create(studioTitlePath(address.accountId, address.productionId), { format: STUDIO_TITLE_FORMAT, title: "Owner direct hold proof" });
    tx.create(operationClassSettingsPath(address.accountId), { schemaVersion: 1, revision: 1, classes: { "board-study": { maxOperationMicroUsd: 1000 }, "poc-study": { maxOperationMicroUsd: 1000 } } });
    tx.create(`providerCredentials/${hostedCredentialDocumentId(address.accountId, "fal")}`, { schema: 1, revision: 1, state: "active" });
  });
  const dir = await mkdtemp(join(tmpdir(), "owner-direct-hold-"));
  dirs.push(dir);
  const store = createStudioMediaStore({ db, bucket: "owner-direct-hold", driver: new MemoryGcsStorageDriver(), cacheDir: dir, probe: async () => { throw new Error("images need no probe"); } });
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
    release: f3Release(), transport, quotes: { async quote({ candidate }) { return { ...candidate, accountId: address.accountId, ref: `${candidate.provider}/${candidate.model}`, maximumMicroUsd: RESERVED_PER_STUDY_MICROS, source: "provider_facts", current: true }; } },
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

/** The owner's shot-plan accept with the study path off, so the request is written and nothing is enqueued by the study step. */
async function acceptShotPlanWithoutStudy(w: World): Promise<string> {
  // Read with the runtime that makes the call: the stage's price depends on whether it has media to make a study with.
  const withoutMedia = { ...w.rt, media: undefined } as unknown as StudioRuntime;
  const shotPlan = await readStudioStageCallView(withoutMedia, address, person, "shot-plan", options);
  const { callId } = await studioStageCall(withoutMedia, address, { person, stageId: "shot-plan", call: "accept", viewDigest: shotPlan.viewDigest }, options) as { callId: string };
  return callId;
}

/**
 * Every storyboard study job the accepted shot-plan needs, planned as if nothing were outstanding. The plan reads only.
 * Every enqueue runs against the real store.
 */
async function plannedStudyJobs(w: World): Promise<readonly StudioStudyJobPlan[]> {
  const planDb = wrapSimulatedMemoryDatabase(w.db, { listActions: async () => [] } as unknown as Parameters<typeof wrapSimulatedMemoryDatabase>[1]);
  const plan = await planStudioStudies({ ...w.rt, db: planDb } as StudioRuntime, address, "storyboard");
  if (plan.kind !== "jobs" || plan.jobs.length === 0) throw new Error(`no study job to plan: ${plan.kind}${plan.kind === "waiting" ? `: ${plan.reason}` : ""}`);
  return plan.jobs;
}

/** The study jobs of an accepted, released fixture, for enqueue into a control fixture with no outstanding action. */
async function jobsFromAcceptedFixture(): Promise<readonly StudioStudyJobPlan[]> {
  const accepted = await world();
  await heldAndResumed(accepted);
  await acceptShotPlanWithoutStudy(accepted);
  return plannedStudyJobs(accepted);
}

/** A gate action enqueued through the production repository. The payload is not a gate format, so no agent can claim it. */
async function enqueueGate(w: World, id: string, releaseHoldId?: string, expectedWorkEpoch?: string): Promise<Action> {
  const repo = new ProductionRepository(w.db, address.accountId, { clock: w.clock, maxClockSkewMs: 0 });
  const production = await w.db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  if (!production) throw new Error("production missing");
  const { action } = await repo.enqueue({
    productionId: address.productionId, expectedRevision: production.revision, nextStatus: "active", nextState: production.state,
    ...(expectedWorkEpoch === undefined ? {} : { expectedWorkEpoch }),
    action: { id, kind: STUDIO_GATE_ACTION_KIND, paid: false, payload: { format: "owner-direct-hold-test-gate" }, ...(releaseHoldId === undefined ? {} : { releaseHoldId }) },
  });
  return action;
}

async function outstandingIds(w: World): Promise<string[]> {
  return (await outstandingStudioActions(w.db, address)).map((action) => action.id).sort();
}

async function revisionOf(w: World): Promise<number> {
  const production = await w.db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  if (!production) throw new Error("production missing");
  return production.revision;
}

/** The production budget's reserved micros, read from the budget state the way study-hold's settle check reads it. */
async function reservedMicrosOf(w: World): Promise<number | undefined> {
  return (await w.db.get<{ reservedMicros: number }>(productionBudgetPath(address.accountId, address.productionId)))?.reservedMicros;
}

/** The logical step a stored media action names, read through a shape check rather than a cast. */
function logicalStepOf(action: Action): unknown {
  const payload = action.payload;
  return payload !== null && typeof payload === "object" && !Array.isArray(payload) ? payload.logicalStepId : undefined;
}

/** The refusal message an enqueue gives, or "accepted" when it succeeds. */
function refusalOf(promise: Promise<unknown>): Promise<string> {
  return promise.then(() => "accepted", (error: Error) => error.message);
}

describe("owner direct study enqueue under a hold", () => {
  test("C1 never-held: an ordinary pending gate still blocks the study enqueue", async () => {
    const jobs = await jobsFromAcceptedFixture();
    const w = await world();
    // Never-held: the shot-plan accept is written with no recompile and no advance, as the owner ruled.
    await acceptShotPlanWithoutStudy(w);
    const gate = await enqueueGate(w, "gate-ordinary");
    expect(gate.authorizedEpoch).toBeNull();
    expect(gate.releaseHoldId).toBeUndefined();
    const before = await outstandingIds(w);
    expect(before).toContain(gate.id);
    const refusal = await refusalOf(enqueueStudioMediaJob(w.db, address, jobs[0]!.input, { expectedWorkEpoch: null }));
    expect(refusal).toBe("an action is outstanding for this production");
    expect(await outstandingIds(w)).toEqual(before);
    expect(w.sent).toHaveLength(0);
  });

  test("C2 held: an outstanding held follow-on gate does not block the owner's direct study enqueue", async () => {
    const w = await world();
    const epoch = await heldAndResumed(w);
    await acceptShotPlanWithoutStudy(w);
    // The held intent gate the owner's accept leaves: stamped with the hold id as authorization and release.
    const held = (await outstandingStudioActions(w.db, address)) as Action[];
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ authorizedEpoch: epoch, releaseHoldId: epoch });
    const gate = await enqueueGate(w, "gate-held-follow-on", epoch, epoch);
    expect(gate).toMatchObject({ authorizedEpoch: epoch, releaseHoldId: epoch, status: "pending", paid: false });
    const [job] = await plannedStudyJobs(w);
    const { actionId } = await enqueueStudioMediaJob(w.db, address, job!.input, { expectedWorkEpoch: epoch });
    // Three outstanding: the held intent gate, the held follow-on gate, and the owner's study.
    const outstanding = (await outstandingStudioActions(w.db, address)) as Action[];
    expect(outstanding.map((action) => action.id).sort()).toEqual([held[0]!.id, gate.id, actionId].sort());
    const study = outstanding.find((action) => action.id === actionId)!;
    expect(study).toMatchObject({ authorizedEpoch: epoch, paid: false });
    expect(study.releaseHoldId).toBeUndefined();
    expect(study.studioStudySource).toBeUndefined();
    expect(w.sent).toHaveLength(0);
  });

  test("C3 held: the held follow-on gate cannot be claimed by the study path", async () => {
    const w = await world();
    const epoch = await heldAndResumed(w);
    await acceptShotPlanWithoutStudy(w);
    const gate = await enqueueGate(w, "gate-held-follow-on", epoch, epoch);
    const repo = new ProductionRepository(w.db, address.accountId, { clock: w.clock, maxClockSkewMs: 0 });
    const production = await w.db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
    const lease = await repo.claim(address.productionId, gate.id, production!.revision, "study-path", "claim-study-path", 60_000, epoch);
    expect(lease).toBeNull();
    expect(await w.db.get<Action>(hostedActionPath(address.accountId, gate.id))).toMatchObject({ status: "pending", owner: null, claimId: null });
    expect(w.sent).toHaveLength(0);
  });

  test("C4 stale: a stale expected epoch is refused with no outstanding action, and with a held gate it is not exempt", async () => {
    const jobs = await jobsFromAcceptedFixture();
    const w = await world();
    const epoch = await heldAndResumed(w);
    // No accept, so no outstanding action: the stale caller meets the work-fence refusal.
    expect(await outstandingIds(w)).toEqual([]);
    const revision = await revisionOf(w);
    const refusal = await refusalOf(enqueueStudioMediaJob(w.db, address, jobs[0]!.input, { expectedWorkEpoch: STALE_EPOCH }));
    expect(refusal).toBe("work_epoch_changed");
    expect(await outstandingIds(w)).toEqual([]);
    expect(await revisionOf(w)).toBe(revision);

    // With the held follow-on gate outstanding, the stale caller is refused by the outstanding check, not exempted.
    await enqueueGate(w, "gate-held-follow-on", epoch, epoch);
    const withGate = await outstandingIds(w);
    const refusalWithGate = await refusalOf(enqueueStudioMediaJob(w.db, address, jobs[0]!.input, { expectedWorkEpoch: STALE_EPOCH }));
    expect(refusalWithGate).toBe("an action is outstanding for this production");
    expect(await outstandingIds(w)).toEqual(withGate);
    expect(await revisionOf(w)).toBe(revision + 1);
    expect(w.sent).toHaveLength(0);
  });

  test("C4 paused: an enqueue while paused is refused with production_paused and writes nothing", async () => {
    const jobs = await jobsFromAcceptedFixture();
    const w = await world();
    await heldAndResumed(w);
    await archiveStudioProduction(w.rt, address, person);
    await restoreStudioProduction(w.rt, address, person);
    expect(await readStudioWorkFence(w.db, address)).toMatchObject({ state: "paused" });
    // No accept, so no outstanding action: the paused caller meets the work-fence refusal.
    expect(await outstandingIds(w)).toEqual([]);
    const revision = await revisionOf(w);
    const refusal = await refusalOf(enqueueStudioMediaJob(w.db, address, jobs[0]!.input, {}));
    expect(refusal).toBe("production_paused");
    expect(await outstandingIds(w)).toEqual([]);
    expect(await revisionOf(w)).toBe(revision);
    expect(w.sent).toHaveLength(0);
  });

  test("C5 control: an owner accept in an ever-held, released production starts every storyboard study at once, with no further Resume", async () => {
    const w = await world();
    const epoch = await heldAndResumed(w);
    const shotPlan = await readStudioStageCallView(w.rt, address, person, "shot-plan", options);
    if (shotPlan.startsDigest === undefined) throw new Error("the shot plan did not show its study price");
    const recorded = recording(w.db);
    const { callId } = await studioStageCall({ ...w.rt, db: recorded.db } as StudioRuntime, address, { person, stageId: "shot-plan", call: "accept", viewDigest: shotPlan.viewDigest, startsDigest: shotPlan.startsDigest }, options) as { callId: string };

    // (a) The storyboard request is written by the accept's own commit, stamped with the hold id, and not released.
    const requestPath = studioStudyRequestPath(address, "storyboard");
    const request = await readStudioStudyRequest(w.db, address, "storyboard");
    expect(request).toMatchObject({ trigger: `call:${callId}`, callStageId: "shot-plan", state: "active", authorizedEpoch: epoch });
    expect(request?.releaseHoldId).toBeUndefined();
    expect(recorded.transactions.find((writes) => writes.includes(requestPath))).toContain(studioStageCallsHeadPath(address, "shot-plan"));

    // (b) The request's lastActionId is one enqueued action, written in the same transaction as the request.
    expect(request?.lastActionId).toBeDefined();
    const lastActionId = request!.lastActionId!;
    expect((await outstandingStudioActions(w.db, address)).map((action) => action.id)).toContain(lastActionId);
    expect(recorded.transactions.some((writes) => writes.includes(hostedActionPath(address.accountId, lastActionId)) && writes.includes(requestPath))).toBe(true);

    // (c) Every storyboard shot that needs a board study, planned from the accepted shot-plan: four for F3.
    const jobs = await plannedStudyJobs(w);
    expect(jobs).toHaveLength(4);
    expect(new Set(jobs.map((job) => job.logicalStepId)).size).toBe(4);
    expect(w.sent).toHaveLength(0);
    expect(await reservedMicrosOf(w)).toBe(0);

    // (d) One sweep starts each study exactly once: each send is reserved against the cap at start.
    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    expect((await readStudioWorkFence(w.db, address)).epoch).toBe(epoch);
    expect(w.sent).toHaveLength(4);
    expect(await reservedMicrosOf(w)).toBe(4 * RESERVED_PER_STUDY_MICROS);
    for (const job of jobs) {
      const { actionId } = await studioMediaJobIdentity(w.db, address, job.input);
      const action = await w.db.get<Action>(hostedActionPath(address.accountId, actionId));
      expect(action).toMatchObject({ status: "succeeded", authorizedEpoch: epoch });
      expect(action!.releaseHoldId).toBeUndefined();
      expect(action!.studioStudySource).toBeUndefined();
      expect(logicalStepOf(action!)).toBe(job.logicalStepId);
    }

    // No extras: no study is outstanding. The only outstanding action is the held hold-id gate the accept's intent step left
    // (kind studio.gate, authorizedEpoch and releaseHoldId both the hold id), and the claim path refuses it until the next Resume.
    const outstanding = (await outstandingStudioActions(w.db, address)) as Action[];
    expect(outstanding.filter((action) => action.kind !== STUDIO_GATE_ACTION_KIND)).toEqual([]);
    expect(outstanding).toHaveLength(1);
    const [heldGate] = outstanding;
    expect(heldGate).toMatchObject({ kind: STUDIO_GATE_ACTION_KIND, status: "pending", paid: false, authorizedEpoch: epoch, releaseHoldId: epoch });
    const gateRepo = new ProductionRepository(w.db, address.accountId, { clock: w.clock, maxClockSkewMs: 0 });
    const gateProduction = await w.db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
    expect(await gateRepo.claim(address.productionId, heldGate!.id, gateProduction!.revision, "study-path", "claim-held-gate", 60_000, epoch)).toBeNull();
    expect((await planStudioStudies(w.rt, address, "storyboard")).kind).toBe("complete");
    const heldIds = await outstandingIds(w);

    // A replay adds none, and reserves nothing more.
    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    expect(w.sent).toHaveLength(4);
    expect(await reservedMicrosOf(w)).toBe(4 * RESERVED_PER_STUDY_MICROS);
    expect(await outstandingIds(w)).toEqual(heldIds);
  });

  test("continuation control: a storyboard request produced without an owner act is held, is unclaimable, and enqueues nothing under a sweep", async () => {
    const jobs = await jobsFromAcceptedFixture();
    const w = await world();
    const epoch = await heldAndResumed(w);
    // A continuation-produced follow-on carries the same storyboard trigger with the continuation's stamp, not an owner act.
    // No production path writes it from a study completion, so the record is seeded with that shape, as owner-accept-hold did.
    await w.db.transaction(async (tx) => {
      tx.create(studioStudyRequestPath(address, "storyboard"), { format: STUDIO_STUDY_REQUEST_FORMAT, stageId: "storyboard", trigger: "call:call_shot_plan", state: "active", callStageId: "shot-plan", authorizedEpoch: epoch, releaseHoldId: epoch });
    });
    const request = await readStudioStudyRequest(w.db, address, "storyboard");
    expect(request).toMatchObject({ authorizedEpoch: epoch, releaseHoldId: epoch, state: "active" });
    expect(await outstandingIds(w)).toEqual([]);

    // Held: a sweep enqueues nothing for it and sends no image, and the request record is unchanged.
    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    expect(await outstandingIds(w)).toEqual([]);
    expect(w.sent).toHaveLength(0);
    expect(await readStudioStudyRequest(w.db, address, "storyboard")).toEqual(request);

    // Unclaimable: the continuation's study has no stored action, and its follow-on gate carries the same {B,B} stamp,
    // which the claim path refuses (C3's shape).
    const { actionId } = await studioMediaJobIdentity(w.db, address, jobs[0]!.input);
    expect(await w.db.get<Action>(hostedActionPath(address.accountId, actionId))).toBeNull();
    const gate = await enqueueGate(w, "gate-continuation-follow-on", epoch, epoch);
    const repo = new ProductionRepository(w.db, address.accountId, { clock: w.clock, maxClockSkewMs: 0 });
    const production = await w.db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
    expect(await repo.claim(address.productionId, gate.id, production!.revision, "study-path", "claim-continuation", 60_000, epoch)).toBeNull();
    expect(w.sent).toHaveLength(0);
  });

  test("planner control: an ordinary unstamped pending gate still makes planStudioStudies wait", async () => {
    const w = await world();
    const epoch = await heldAndResumed(w);
    await acceptShotPlanWithoutStudy(w);
    // The held intent gate is exempt; this ordinary gate carries the hold as authorization but no release, so it blocks.
    await enqueueGate(w, "gate-ordinary-held", undefined, epoch);
    const plan = await planStudioStudies(w.rt, address, "storyboard");
    expect(plan).toEqual({ kind: "waiting", reason: "Another action is running." });
    expect(w.sent).toHaveLength(0);
  });
});
