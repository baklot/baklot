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
import { hostedActionPath, type Action, type Json } from "../../src/hosted/production-state.ts";
import { writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { ensureStudioIndexEntry } from "../../src/hosted/studio/commission.ts";
import { STUDIO_CHANGE_SEND_READINESS_FORMAT, studioChangeSendReadinessPath } from "../../src/hosted/studio/change-send-index.ts";
import { INTENT_UNIT, type StudioMediaRequest, type StudioMediaTransport, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { outstandingStudioActions } from "../../src/hosted/studio/controller-core.ts";
import { enqueueStudioGateAction, recompileStudioPlan, startStudioIntent } from "../../src/hosted/studio/controller.ts";
import { afterStudioAct } from "../../src/hosted/studio/after-act.ts";
import { deliverStudioJournalAct } from "../../src/hosted/studio/act-journal.ts";
import { advanceStudio } from "../../src/hosted/studio/loop.ts";
import { advanceStudioMediaJob, type StudioMediaRuntime } from "../../src/hosted/studio/media-jobs.ts";
import { createStudioMediaStore } from "../../src/hosted/studio/media-store.ts";
import { archiveStudioProduction, restoreStudioProduction } from "../../src/hosted/studio/production-archive.ts";
import { readStudioResumeView, resumeStudioProduction } from "../../src/hosted/studio/production-resume.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { placeStudioProduction } from "../../src/hosted/studio/projects.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { readStudioWorkFence } from "../../src/hosted/studio/resume-hold.ts";
import { STUDIO_GATE_ACTION_KIND, STUDIO_STAGE_CALL_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import { readStageBinding, studioStageCallPath, studioStageCallsHeadPath } from "../../src/hosted/studio/stage-calls.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { prepareStudioStudyRequest, readStudioStudyRequest } from "../../src/hosted/studio/study-request.ts";
import { resumeStudioStudyRequest } from "../../src/hosted/studio/study-work.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { sweepStudioWork, type StudioWorkRuntime } from "../../src/hosted/studio/work-index.ts";
import { studioCallBudgetId } from "../../src/hosted/studio/call-budget.ts";
import { fundedCallBudget } from "./funding.ts";
import { runtimeOver } from "./fixtures/change-harness.ts";
import { withSimulatedHoldWriterCutover } from "./fixtures/hold-cutover-simulation.ts";
import { F3_ACCOUNT_ID, F3_PRODUCTION_ID, f3Documents, f3Policy, f3Release } from "./fixtures/produce-production.ts";

// Resume controls for held follow-ons that the Resume preview must not block on (review round 3, P1). Each control runs
// against the unfixed Resume first and must fail there with the message it records. The world is the F3 production used by
// study-work-liveness.test.ts.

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

/** The F3 production with its shot contracts, board-study and poc-study caps, a fake image route, and a counting transport. */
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
    tx.create(studioChangeSendReadinessPath(address), { format: STUDIO_CHANGE_SEND_READINESS_FORMAT, sourceRevision: "a".repeat(40), verifiedAt: new Date(now).toISOString(), coverage: { changeSends: true, reviewMedia: true }, evidence: { kind: "post_cutover_create", writerDrain: "resume-held-gates-fixture" } });
  });
  await db.transaction(async (tx) => {
    tx.create(studioTitlePath(address.accountId, address.productionId), { format: STUDIO_TITLE_FORMAT, title: "Resume held gates proof" });
    tx.create(operationClassSettingsPath(address.accountId), { schemaVersion: 1, revision: 1, classes: { "board-study": { maxOperationMicroUsd: 1000 }, "poc-study": { maxOperationMicroUsd: 1000 } } });
    tx.create(`providerCredentials/${hostedCredentialDocumentId(address.accountId, "fal")}`, { schema: 1, revision: 1, state: "active" });
  });
  const dir = await mkdtemp(join(tmpdir(), "resume-held-gates-"));
  dirs.push(dir);
  const store = createStudioMediaStore({ db, bucket: "resume-held-gates", driver: new MemoryGcsStorageDriver(), cacheDir: dir, probe: async () => { throw new Error("images need no probe"); } });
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
function sweepOf(w: World): StudioWorkRuntime {
  const rt = { ...w.rt, db: w.db } as StudioRuntime;
  return {
    db: w.db, clock: w.clock, maxClockSkewMs: 0, workerId: "sweep", leaseMs: 60_000, releaseKey: "release-key",
    async stepMedia(target, actionId, untilMs, expectedEpoch) {
      return (await advanceStudioMediaJob(w.db, target, actionId, { ...w.media, claimDeadlineMs: untilMs, expectedWorkEpoch: expectedEpoch ?? null })).kind;
    },
    async stepGeneration() { return "nothing"; },
    async afterWork(target, actionId, epoch, scope) { return afterStudioAct(rt, target, { kind: "action_finished", actionId }, epoch, scope); },
    deliverJournalAct: (target, token, epoch) => deliverStudioJournalAct(rt, target, token, epoch),
    async resumeGates(target, _gates, epoch, untilMs) {
      if (untilMs <= w.clock()) return;
      await advanceStudio(w.db, target, { isProven: w.rt.isProven, catalog: w.rt.catalog, measure: w.rt.measure, clock: w.clock, release: w.rt.release ?? STUDIO_GATE_RELEASE(), leaseMs: 60_000, maxClockSkewMs: 0, expectedEpoch: epoch });
    },
    async reconcileUnknown() { return "held"; },
    async settle() { return 0; },
    async productions() { return [address.productionId]; },
    resumeStudyRequest: (target, request, epoch, untilMs) => resumeStudioStudyRequest(rt, target, request, epoch, untilMs),
    log() { },
  };
}

/** The accepted shot-plan stage call, written as the stage-call commit writes it. */
async function acceptShotPlan(db: MemoryStateDatabase, callId: string): Promise<void> {
  const binding = (await readStageBinding(db, address, loadStudioStageRegistry().byId["shot-plan"])).binding;
  const call = { schemaVersion: 1, id: callId, productionId: address.productionId, stageId: "shot-plan", call: "accept", binding, version: null, noteIds: [], actor: person, createdAt: new Date(0).toISOString() };
  const budget = fundedCallBudget(address, studioCallBudgetId("stage_call", callId), 100_000);
  await db.transaction(async (tx) => {
    tx.create(budget.path, budget.value);
    tx.set(studioStageCallPath(address, "shot-plan", callId), call);
    tx.set(studioStageCallsHeadPath(address, "shot-plan"), { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: address.productionId, stageId: "shot-plan", callIds: [callId] });
  });
}

/** The carried storyboard request an owner's shot-plan accept wrote while the production was never held. */
async function writeCarriedStoryboardRequest(db: MemoryStateDatabase, callId: string): Promise<void> {
  await db.transaction(async (tx) => {
    (await prepareStudioStudyRequest(tx, address, { stageId: "storyboard", trigger: `call:${callId}`, authorizedEpoch: null, callStageId: "shot-plan" })).write(tx);
  });
}

/** Archive, restore and Resume with nothing named: the production is ever-held and its hold is released. */
async function heldAndResumed(w: World): Promise<string> {
  await archiveStudioProduction(w.rt, address, person);
  await restoreStudioProduction(w.rt, address, person);
  const view = await readStudioResumeView(w.rt, address, person, async () => true);
  await resumeStudioProduction(w.rt, address, person, { holdId: view.holdId, previewDigest: view.previewDigest }, async () => true);
  expect(await readStudioWorkFence(w.db, address)).toEqual({ state: "active", epoch: view.holdId });
  return view.holdId;
}

/**
 * Ever-held production: an earlier hold `first` is released. The shot plan is accepted and a storyboard request is carried
 * (never named). One held follow-on stamped with `first` as both authorization and release is outstanding. The next hold
 * pauses the production. The follow-on is an agent gate, which the Resume POST binds through its approval reads.
 */
async function pausedWithCarriedStudyAndHeldFollowOn(w: World): Promise<Action> {
  const first = await heldAndResumed(w);
  await recompileStudioPlan(w.db, address, { clock: w.clock });
  await startStudioIntent(w.db, address, { clock: w.clock });
  const request = { unit: INTENT_UNIT, gate: "plan" as const, authority: "agent" as const };
  const held = await enqueueStudioGateAction(w.db, address, request, { release: f3Release(), expectedEpoch: first, releaseHoldId: first, clock: w.clock, maxClockSkewMs: 0 });
  expect(held.action).toMatchObject({ kind: STUDIO_GATE_ACTION_KIND, status: "pending", authorizedEpoch: first, releaseHoldId: first });
  await acceptShotPlan(w.db, "call_shot_plan");
  await writeCarriedStoryboardRequest(w.db, "call_shot_plan");
  await archiveStudioProduction(w.rt, address, person);
  await restoreStudioProduction(w.rt, address, person);
  expect(await readStudioWorkFence(w.db, address)).toMatchObject({ state: "paused" });
  expect((await outstandingStudioActions(w.db, address)).map((item) => item.id)).toEqual([held.action.id]);
  expect(await readStudioStudyRequest(w.db, address, "storyboard")).toMatchObject({ state: "active", authorizedEpoch: null });
  return held.action;
}

/**
 * The Resume's view and POST, then the sweep. Returns the view, the POST's refusal message (null when it released), and the
 * follow-on's stored state before and after the sweep. The view and POST outcomes are collected into one object so the
 * before run records both messages together.
 */
async function resumeAndSweep(w: World, gate: Action, expectStart: boolean): Promise<void> {
  const view = await readStudioResumeView(w.rt, address, person, async () => true);
  const study = view.items.find((item) => item.id === "study:storyboard");
  const posted = await resumeStudioProduction(w.rt, address, person, { holdId: view.holdId, previewDigest: view.previewDigest }, async () => true).then(() => null, (error: unknown) => (error instanceof Error ? error.message : String(error)));
  expect({ refusal: view.refusal, study, posted }).toEqual({
    refusal: null, study: { id: "study:storyboard", kind: "study", label: "Storyboard: 4 studies", availability: "ready", cost: "priced_at_start" }, posted: null,
  });
  expect(await readStudioWorkFence(w.db, address)).toEqual({ state: "active", epoch: view.holdId });

  await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
  expect(w.sent).toHaveLength(expectStart ? 1 : 0);
  expect(await readStudioStudyRequest(w.db, address, "storyboard")).toMatchObject({ authorizedEpoch: view.holdId, releaseHoldId: view.holdId });
  expect(await w.db.get<Action>(hostedActionPath(address.accountId, gate.id))).toMatchObject({ status: "pending", owner: null, claimId: null, authorizedEpoch: gate.authorizedEpoch, releaseHoldId: gate.releaseHoldId });
  expect((await w.db.get<{ reservedMicros: number }>(productionBudgetPath(address.accountId, address.productionId)))?.reservedMicros ?? 0).toBe(expectStart ? RESERVED_PER_STUDY_MICROS : 0);
}

describe("resume held gates", () => {
  // Control R1 (P1, approvalReads). An unbound held agent gate from an earlier hold beside a carried ready study. Before the fix
  // the Resume GET showed unresolved_work and the POST refused. After it, the GET shows the study ready and the POST releases.
  // The Resume POST binds the agent gate through its approval reads, so from the first sweep the gate blocks the study until an
  // agent completes it. Nothing is sent or reserved: the study is deferred, and the preview label "ready" is a mislabel.
  test("R1: an unbound held agent gate does not refuse the Resume; the approval-read gate it becomes blocks the study", async () => {
    const w = await world();
    const gate = await pausedWithCarriedStudyAndHeldFollowOn(w);
    await resumeAndSweep(w, gate, false);
    expect((await w.db.get<Action>(hostedActionPath(address.accountId, gate.id)))?.studioWorkId).toBeDefined();
    expect(await (await import("../../src/hosted/studio/intent-generation.ts")).planStudioStudies(w.rt, address, "storyboard")).toEqual({ kind: "waiting", reason: "Another action is running." });
  }, 120_000);
});
