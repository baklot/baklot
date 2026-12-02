import { studioCallBudgetId } from "../../src/hosted/studio/call-budget.ts";
import { fundedCallBudget } from "./funding.ts";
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
import { OperationRepository, operationInputDigest, type OperationAuthority } from "../../src/hosted/operation-state.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath } from "../../src/hosted/operation-index.ts";
import type { ProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { hostedActionPath, hostedProductionPath, ProductionRepository, type Action, type Json, type Lease, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import type { StudioMediaRequest, StudioMediaTransport, StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { outstandingStudioActions } from "../../src/hosted/studio/controller-core.ts";
import { writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { advanceStudioMediaJob, type StudioMediaRuntime } from "../../src/hosted/studio/media-jobs.ts";
import { enqueueFundedMediaJob as enqueueStudioMediaJob } from "./funding.ts";
import { planStudioStudies, type StudioStudyJobPlan } from "../../src/hosted/studio/intent-generation.ts";
import { STUDIO_STAGE_CALL_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import { createStudioMediaStore } from "../../src/hosted/studio/media-store.ts";
import { archiveStudioProduction, restoreStudioProduction } from "../../src/hosted/studio/production-archive.ts";
import { readStudioResumeView, resumeStudioProduction } from "../../src/hosted/studio/production-resume.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { ensureStudioIndexEntry } from "../../src/hosted/studio/commission.ts";
import { STUDIO_CHANGE_SEND_READINESS_FORMAT, studioChangeSendReadinessPath } from "../../src/hosted/studio/change-send-index.ts";
import { placeStudioProduction } from "../../src/hosted/studio/projects.ts";
import { readStudioReviewedRelease, readStudioWorkFence } from "../../src/hosted/studio/resume-hold.ts";
import { readStudioStageCallView, type StudioStageViewOptions } from "../../src/hosted/studio/stage-view.ts";
import { studioStageCall } from "../../src/hosted/studio/front-door.ts";
import { readStageBinding, studioStageCallPath, studioStageCallsHeadPath } from "../../src/hosted/studio/stage-calls.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { prepareStudioStudyRequest } from "../../src/hosted/studio/study-request.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { withSimulatedHoldWriterCutover, wrapSimulatedMemoryDatabase } from "./fixtures/hold-cutover-simulation.ts";
import { runtimeOver } from "./fixtures/change-harness.ts";
import { F3_ACCOUNT_ID, F3_PRODUCTION_ID, f3Documents, f3Policy, f3Release } from "./fixtures/produce-production.ts";

// Send-edge controls for a released study. The send edge is OperationRepository.beginOperation, which refuses a study whose
// stored action the current Resume release does not name, or whose operation class is not the class the release names.
// Enqueue refuses an unnamed study outright, and enqueue refuses a class that disagrees with its stage, so the actions that
// reach the send edge in these controls are state-written: a named action is enqueued for real, then its payload is rewritten
// to the wrong class, or a direct-stamped action gets the release provenance added. Each such write is labelled where it occurs.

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
const RESERVED_PER_STUDY_MICROS = 100;
const TRIGGER_CALL_ID = "call_shot_plan";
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
    tx.create(studioChangeSendReadinessPath(address), { format: STUDIO_CHANGE_SEND_READINESS_FORMAT, sourceRevision: "a".repeat(40), verifiedAt: new Date(now).toISOString(), coverage: { changeSends: true, reviewMedia: true }, evidence: { kind: "post_cutover_create", writerDrain: "send-edge-release-fixture" } });
  });
  await db.transaction(async (tx) => {
    tx.create(studioTitlePath(address.accountId, address.productionId), { format: STUDIO_TITLE_FORMAT, title: "Send edge release proof" });
    tx.create(operationClassSettingsPath(address.accountId), { schemaVersion: 1, revision: 1, classes: { "board-study": { maxOperationMicroUsd: 1000 }, "poc-study": { maxOperationMicroUsd: 1000 } } });
    tx.create(`providerCredentials/${hostedCredentialDocumentId(address.accountId, "fal")}`, { schema: 1, revision: 1, state: "active" });
  });
  const dir = await mkdtemp(join(tmpdir(), "send-edge-release-"));
  dirs.push(dir);
  const store = createStudioMediaStore({ db, bucket: "send-edge-release", driver: new MemoryGcsStorageDriver(), cacheDir: dir, probe: async () => { throw new Error("images need no probe"); } });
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

/** The accepted shot plan, written as the stage-call commit writes it (the study path is not run). */
async function acceptShotPlan(db: MemoryStateDatabase): Promise<void> {
  const binding = (await readStageBinding(db, address, loadStudioStageRegistry().byId["shot-plan"])).binding;
  const call = { schemaVersion: 1, id: TRIGGER_CALL_ID, productionId: address.productionId, stageId: "shot-plan", call: "accept", binding, version: null, noteIds: [], actor: person, createdAt: new Date(0).toISOString() };
  // The commit also records the price the call was confirmed at; its studies wait for one.
  const budget = fundedCallBudget(address, studioCallBudgetId("stage_call", TRIGGER_CALL_ID), 1_000_000_000_000);
  await db.transaction(async (tx) => {
    tx.create(budget.path, budget.value);
    tx.set(studioStageCallPath(address, "shot-plan", TRIGGER_CALL_ID), call);
    tx.set(studioStageCallsHeadPath(address, "shot-plan"), { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: address.productionId, stageId: "shot-plan", callIds: [TRIGGER_CALL_ID] });
  });
}

/** The owner act's commit writes the storyboard request, stamped for the epoch that act ran in. */
async function requestStoryboard(db: MemoryStateDatabase, authorizedEpoch: string | null): Promise<void> {
  await db.transaction(async (tx) => {
    const prepared = await prepareStudioStudyRequest(tx, address, { stageId: "storyboard", trigger: `call:${TRIGGER_CALL_ID}`, authorizedEpoch, callStageId: "shot-plan" });
    prepared.write(tx);
  });
}

/**
 * A released production: an active storyboard request is held by an archive and restore, and the Resume names its
 * study jobs. The release is real; nothing is seeded into it.
 */
async function releasedWorld(): Promise<{ readonly w: World; readonly epoch: string }> {
  const w = await world();
  await acceptShotPlan(w.db);
  await requestStoryboard(w.db, null);
  await archiveStudioProduction(w.rt, address, person);
  await restoreStudioProduction(w.rt, address, person);
  const view = await readStudioResumeView(w.rt, address, person, async () => true);
  await resumeStudioProduction(w.rt, address, person, { holdId: view.holdId, previewDigest: view.previewDigest }, async () => true);
  expect(await readStudioWorkFence(w.db, address)).toEqual({ state: "active", epoch: view.holdId });
  const release = await readStudioReviewedRelease(w.db, address, view.holdId);
  expect(release?.studies?.find((item) => item.stageId === "storyboard")?.jobs.length).toBeGreaterThan(0);
  return { w, epoch: view.holdId };
}

/** An ever-held production whose Resume names no study, then the owner's shot-plan accept, which leaves a held intent gate. */
async function heldWorldAfterAccept(): Promise<{ readonly w: World; readonly epoch: string; readonly callId: string; readonly jobs: readonly StudioStudyJobPlan[] }> {
  const w = await world();
  await archiveStudioProduction(w.rt, address, person);
  await restoreStudioProduction(w.rt, address, person);
  const view = await readStudioResumeView(w.rt, address, person, async () => true);
  await resumeStudioProduction(w.rt, address, person, { holdId: view.holdId, previewDigest: view.previewDigest }, async () => true);
  // Read with the runtime that makes the call: the stage's price depends on whether it has media to make a study with.
  const withoutMedia = { ...w.rt, media: undefined } as unknown as StudioRuntime;
  const shotPlan = await readStudioStageCallView(withoutMedia, address, person, "shot-plan", options);
  const { callId } = await studioStageCall(withoutMedia, address, { person, stageId: "shot-plan", call: "accept", viewDigest: shotPlan.viewDigest }, options) as { callId: string };
  const planDb = wrapSimulatedMemoryDatabase(w.db, { listActions: async () => [] } as unknown as Parameters<typeof wrapSimulatedMemoryDatabase>[1]);
  const plan = await planStudioStudies({ ...w.rt, db: planDb } as StudioRuntime, address, "storyboard");
  if (plan.kind !== "jobs" || plan.jobs.length === 0) throw new Error(`no study job to plan: ${plan.kind}`);
  return { w, epoch: view.holdId, callId, jobs: plan.jobs };
}

/** The send edge: the same repository the media path uses, with an authority that quotes a bounded price and never dispatches. */
function sendEdge(w: World): OperationRepository {
  const authority: OperationAuthority = {
    async quote() {
      return { provider: "fal", model: "fal-ai/flux/dev", credentialRevision: 1, requestDigest: `sha256:${"4".repeat(64)}`, quoteDigest: `sha256:${"5".repeat(64)}`, maximumMicros: RESERVED_PER_STUDY_MICROS, quoteKind: "bounded", quoteSource: "provider_facts" };
    },
    async dispatch() { throw new Error("the send edge control never dispatches"); },
    async cost() { throw new Error("the send edge control never settles"); },
  };
  return new OperationRepository(w.db, address.accountId, { clock: w.clock, maxClockSkewMs: 0, authority });
}

async function claim(w: World, actionId: string, epoch: string): Promise<Lease> {
  const repo = new ProductionRepository(w.db, address.accountId, { clock: w.clock, maxClockSkewMs: 0 });
  const production = await w.db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  const lease = await repo.claim(address.productionId, actionId, production!.revision, "send-edge", `claim-${actionId}`, 60_000, epoch);
  if (lease === null) throw new Error(`claim refused for ${actionId}`);
  return lease;
}

/** The action operation index the admission step creates before the send edge, as admitAndDispatch does. */
async function openOperationIndex(w: World, actionId: string): Promise<void> {
  await w.db.transaction(async (tx) => {
    const path = hostedActionOperationIndexPath(address.accountId, actionId);
    if ((await tx.get(path)) === null) tx.create(path, emptyActionOperationIndex(address.productionId, actionId));
  });
}

async function storedAction(w: World, actionId: string): Promise<Action> {
  const action = await w.db.get<Action>(hostedActionPath(address.accountId, actionId));
  if (action === null) throw new Error(`action ${actionId} is missing`);
  return action;
}

async function revisionOf(w: World): Promise<number> {
  const production = await w.db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  if (!production) throw new Error("production missing");
  return production.revision;
}


/** The refusal message a call gives, or "accepted" when it succeeds. */
function refusalOf(promise: Promise<unknown>): Promise<string> {
  return promise.then(() => "accepted", (error: Error) => error.message);
}

/** A stored study whose payload is rewritten with a new operation class. The rewrite stands in for a state write of the wrong class. */
async function rewriteOperationClass(w: World, actionId: string, operationClass: string): Promise<void> {
  await w.db.transaction(async (tx: StateTransaction) => {
    const action = await tx.get<Action>(hostedActionPath(address.accountId, actionId));
    if (!action || action.payload === null || typeof action.payload !== "object" || Array.isArray(action.payload)) throw new Error("action payload missing");
    tx.set(hostedActionPath(address.accountId, actionId), { ...action, payload: { ...action.payload, operationClass } });
  });
}

/** Adds the release provenance a named study carries to an action enqueued as a plain owner study. The release itself is not changed. */
async function stampAsReleasedStudy(w: World, actionId: string, epoch: string, callId: string, job: StudioStudyJobPlan): Promise<void> {
  await w.db.transaction(async (tx: StateTransaction) => {
    const action = await tx.get<Action>(hostedActionPath(address.accountId, actionId));
    if (!action) throw new Error("action missing");
    tx.set(hostedActionPath(address.accountId, actionId), { ...action, releaseHoldId: epoch, studioStudySource: { stageId: "storyboard", trigger: `call:${callId}`, logicalStepId: job.logicalStepId, inputDigest: job.inputDigest } });
  });
}

describe("send edge: a released study is refused unless its release names it and its class", () => {
  test("A1 enqueue: a planned study the release does not name is refused at enqueue", async () => {
    const { w, epoch, callId, jobs } = await heldWorldAfterAccept();
    const [job] = jobs;
    const before = (await outstandingStudioActions(w.db, address)).map((action) => action.id).sort();
    const revision = await revisionOf(w);
    const refusal = await refusalOf(enqueueStudioMediaJob(w.db, address, job!.input, {
      expectedWorkEpoch: epoch, releaseHoldId: epoch,
      studioStudySource: { stageId: "storyboard", trigger: `call:${callId}`, logicalStepId: job!.logicalStepId, inputDigest: job!.inputDigest },
    }));
    expect(refusal).toBe("study release identity changed");
    expect((await outstandingStudioActions(w.db, address)).map((action) => action.id).sort()).toEqual(before);
    expect(await revisionOf(w)).toBe(revision);
    expect(w.sent).toHaveLength(0);
  });

  test("A2 begin: a stored study the release does not name is refused at the claim admission, before any claim", async () => {
    const { w, epoch, callId, jobs } = await heldWorldAfterAccept();
    const [job] = jobs;
    const { actionId } = await enqueueStudioMediaJob(w.db, address, job!.input, { expectedWorkEpoch: epoch });
    await stampAsReleasedStudy(w, actionId, epoch, callId, job!);
    const before = await storedAction(w, actionId);
    expect(before).toMatchObject({ status: "pending", owner: null, claimId: null, authorizedEpoch: epoch, releaseHoldId: epoch });
    const refusal = await refusalOf(advanceStudioMediaJob(w.db, address, actionId, { ...w.media, expectedWorkEpoch: epoch }));
    expect(refusal).toBe("released study is not admitted");
    expect(await storedAction(w, actionId)).toEqual(before);
    expect(w.sent).toHaveLength(0);
  });

  test("A3 beginOperation: a stored study the release does not name is refused at the send edge", async () => {
    const { w, epoch, callId, jobs } = await heldWorldAfterAccept();
    const [job] = jobs;
    const { actionId } = await enqueueStudioMediaJob(w.db, address, job!.input, { expectedWorkEpoch: epoch });
    await stampAsReleasedStudy(w, actionId, epoch, callId, job!);
    const lease = await claim(w, actionId, epoch);
    await openOperationIndex(w, actionId);
    const refusal = await refusalOf(sendEdge(w).beginOperation({ productionId: address.productionId, expectedRevision: await revisionOf(w), lease, logicalStepId: job!.logicalStepId, inputBindingDigest: job!.inputDigest }));
    expect(refusal).toBe("study release provenance unavailable");
    expect(await w.db.get(hostedActionPath(address.accountId, actionId))).toMatchObject({ status: "running", owner: "send-edge" });
    expect(w.sent).toHaveLength(0);
  });

  test("B0 positive: a named board study with the class its release names passes the send edge", async () => {
    const { w, epoch } = await releasedWorld();
    const [job] = (await planStudioStudies(w.rt, address, "storyboard") as { readonly kind: "jobs"; readonly jobs: readonly StudioStudyJobPlan[] }).jobs;
    const { actionId } = await enqueueStudioMediaJob(w.db, address, job!.input, {
      expectedWorkEpoch: epoch, releaseHoldId: epoch,
      studioStudySource: { stageId: "storyboard", trigger: `call:${TRIGGER_CALL_ID}`, logicalStepId: job!.logicalStepId, inputDigest: job!.inputDigest },
    });
    expect((await storedAction(w, actionId)).payload).toMatchObject({ operationClass: "board-study" });
    const lease = await claim(w, actionId, epoch);
    await openOperationIndex(w, actionId);
    const result = await sendEdge(w).beginOperation({ productionId: address.productionId, expectedRevision: await revisionOf(w), lease, logicalStepId: job!.logicalStepId, inputBindingDigest: job!.inputDigest });
    expect(result.disposition).toBe("send");
    expect(result.operation).toMatchObject({ operationClass: "board-study", releaseHoldId: epoch, workEpoch: epoch, state: "reserved" });
    expect(w.sent).toHaveLength(0);
  });

  test("B1 operation class: a board-study action written with operationClass poc-study is refused at the send edge", async () => {
    const { w, epoch } = await releasedWorld();
    const [job] = (await planStudioStudies(w.rt, address, "storyboard") as { readonly kind: "jobs"; readonly jobs: readonly StudioStudyJobPlan[] }).jobs;
    const { actionId } = await enqueueStudioMediaJob(w.db, address, job!.input, {
      expectedWorkEpoch: epoch, releaseHoldId: epoch,
      studioStudySource: { stageId: "storyboard", trigger: `call:${TRIGGER_CALL_ID}`, logicalStepId: job!.logicalStepId, inputDigest: job!.inputDigest },
    });
    await rewriteOperationClass(w, actionId, "poc-study");
    const lease = await claim(w, actionId, epoch);
    await openOperationIndex(w, actionId);
    const refusal = await refusalOf(sendEdge(w).beginOperation({ productionId: address.productionId, expectedRevision: await revisionOf(w), lease, logicalStepId: job!.logicalStepId, inputBindingDigest: job!.inputDigest }));
    expect(refusal).toBe("study operation class does not match its release");
    expect(await w.db.get(hostedActionPath(address.accountId, actionId))).toMatchObject({ status: "running", owner: "send-edge" });
    expect(w.sent).toHaveLength(0);
  });
});
