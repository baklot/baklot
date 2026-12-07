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
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { productionBudgetPath } from "../../src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { operationInputDigest } from "../../src/hosted/operation-state.ts";
import type { ProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { hostedActionPath, hostedProductionPath, ProductionRepository, type Action, type Json, type Production, type StateDatabase } from "../../src/hosted/production-state.ts";
import { afterStudioAct } from "../../src/hosted/studio/after-act.ts";
import { agentWorkIndexPath, agentWorkOpenFits, agentWorkOpenPath, closeProductionAgentWork, emptyAgentWorkIndex, emptyAgentWorkOpen, readAgentWorkIndex } from "../../src/hosted/studio/agent-records.ts";
import { deliverStudioJournalAct } from "../../src/hosted/studio/act-journal.ts";
import { writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import type { StudioMediaRequest, StudioMediaTransport, StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { outstandingStudioActions } from "../../src/hosted/studio/controller-core.ts";
import { STUDIO_GATE_ACTION_KIND, STUDIO_MEDIA_ACTION_KIND, STUDIO_STAGE_CALL_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import { advanceStudioMediaJob, blockingStudioActions, enqueueStudioMediaJob, readStudioMediaJob, type StudioMediaRuntime } from "../../src/hosted/studio/media-jobs.ts";
import { createStudioMediaStore } from "../../src/hosted/studio/media-store.ts";
import { archiveStudioProduction, restoreStudioProduction } from "../../src/hosted/studio/production-archive.ts";
import { readStudioResumeView, resumeStudioProduction } from "../../src/hosted/studio/production-resume.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { ensureStudioIndexEntry } from "../../src/hosted/studio/commission.ts";
import { STUDIO_CHANGE_SEND_READINESS_FORMAT, studioChangeSendReadinessPath } from "../../src/hosted/studio/change-send-index.ts";
import { placeStudioProduction } from "../../src/hosted/studio/projects.ts";
import { readStudioWorkFence } from "../../src/hosted/studio/resume-hold.ts";
import { settleStudioOperation } from "../../src/hosted/studio/settlement.ts";
import { readStageBinding, studioStageCallPath, studioStageCallsHeadPath } from "../../src/hosted/studio/stage-calls.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { prepareStudioStudyRequest, readStudioStudyRequest } from "../../src/hosted/studio/study-request.ts";
import { advanceStudioStudyRequests, resumeStudioStudyRequest } from "../../src/hosted/studio/study-work.ts";
import { enqueueStudioGateAction, recompileStudioPlan, startStudioIntent } from "../../src/hosted/studio/controller.ts";
import { INTENT_UNIT } from "../../src/hosted/studio/contract.ts";
import { advanceStudio } from "../../src/hosted/studio/loop.ts";
import { studioStageCall } from "../../src/hosted/studio/front-door.ts";
import { planStudioStudies } from "../../src/hosted/studio/intent-generation.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { readStudioStageCallView, type StudioStageViewOptions } from "../../src/hosted/studio/stage-view.ts";
import { sweepStudioWork, type StudioWorkRuntime } from "../../src/hosted/studio/work-index.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { withSimulatedHoldWriterCutover } from "./fixtures/hold-cutover-simulation.ts";
import { runtimeOver } from "./fixtures/change-harness.ts";
import { F3_ACCOUNT_ID, F3_PRODUCTION_ID, f3Documents, f3Policy, f3Release } from "./fixtures/produce-production.ts";

// Study-engine liveness controls for review round 2 (findings 3, 6 and 7). Each control is run against the unfixed engine
// first and must fail there for the stated reason. The world is the F3 production used by study-hold.test.ts.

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
    tx.create(studioChangeSendReadinessPath(address), { format: STUDIO_CHANGE_SEND_READINESS_FORMAT, sourceRevision: "a".repeat(40), verifiedAt: new Date(now).toISOString(), coverage: { changeSends: true, reviewMedia: true }, evidence: { kind: "post_cutover_create", writerDrain: "study-work-liveness-fixture" } });
  });
  await db.transaction(async (tx) => {
    tx.create(studioTitlePath(address.accountId, address.productionId), { format: STUDIO_TITLE_FORMAT, title: "Study work liveness proof" });
    tx.create(operationClassSettingsPath(address.accountId), { schemaVersion: 1, revision: 1, classes: { "board-study": { maxOperationMicroUsd: 1000 }, "poc-study": { maxOperationMicroUsd: 1000 } } });
    tx.create(`providerCredentials/${hostedCredentialDocumentId(address.accountId, "fal")}`, { schema: 1, revision: 1, state: "active" });
  });
  const dir = await mkdtemp(join(tmpdir(), "study-work-liveness-"));
  dirs.push(dir);
  const store = createStudioMediaStore({ db, bucket: "study-work-liveness", driver: new MemoryGcsStorageDriver(), cacheDir: dir, probe: async () => { throw new Error("images need no probe"); } });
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

/** The accepted stage call, written as the stage-call commit writes it. */
async function acceptStage(db: MemoryStateDatabase, stageId: "shot-plan" | "directions", callId: string): Promise<void> {
  const binding = (await readStageBinding(db, address, loadStudioStageRegistry().byId[stageId])).binding;
  const call = { schemaVersion: 1, id: callId, productionId: address.productionId, stageId, call: "accept", binding, version: null, noteIds: [], actor: person, createdAt: new Date(0).toISOString() };
  // The commit also records the price the call was confirmed at; its studies wait for one.
  const budget = fundedCallBudget(address, studioCallBudgetId("stage_call", callId), 1_000_000_000_000);
  await db.transaction(async (tx) => {
    tx.create(budget.path, budget.value);
    tx.set(studioStageCallPath(address, stageId, callId), call);
    tx.set(studioStageCallsHeadPath(address, stageId), { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: address.productionId, stageId, callIds: [callId] });
  });
}

/** Premise and chosen direction, so a proof-of-concept study can be planned. */
async function writeDirections(w: World): Promise<void> {
  await writeStudioArtifact(w.db, { lineage: { from: "human_input" }, ...address, artifactId: "premise", type: "premise", baseRevision: null, content: { schemaVersion: 1, statement: "A room changes as the day passes." }, author: person, origin: "human_edit", summary: "Premise" }, { clock: w.clock });
  await writeStudioArtifact(w.db, { lineage: { from: "human_input" }, ...address, artifactId: "directions", type: "directions", baseRevision: null, content: { schemaVersion: 1, chosen: "warm", alternatives: { warm: { text: "Warm light across a quiet room." }, cold: { text: "Blue light." } } }, author: person, origin: "human_edit", summary: "Directions" }, { clock: w.clock });
}

/** A request as an owner act's commit writes it: stamped with the epoch the act ran in and never released. */
async function writeDirectRequest(db: MemoryStateDatabase, stageId: "storyboard" | "proof-of-concept", callId: string, authorizedEpoch: string | null, callStageId: "shot-plan" | "directions"): Promise<void> {
  await db.transaction(async (tx) => {
    (await prepareStudioStudyRequest(tx, address, { stageId, trigger: `call:${callId}`, authorizedEpoch, callStageId })).write(tx);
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

/** Fills the account's open-work batch to its limit with work in two other productions. */
async function fillAccount(db: MemoryStateDatabase): Promise<readonly string[]> {
  const production = (await db.get<Production>(hostedProductionPath(address.accountId, address.productionId)))!;
  const longId = "l".repeat(500), shortId = "s".repeat(address.productionId.length);
  const workId = (n: number) => `work_${(n + 1).toString(16).padStart(64, "0")}`;
  const items = Array.from({ length: 671 }, (_, n) => ({ productionId: longId, workId: workId(n) }));
  while (true) {
    const next = { productionId: shortId, workId: workId(items.length) };
    if (!agentWorkOpenFits({ ...emptyAgentWorkOpen(), items: [...items, next] })) break;
    items.push(next);
  }
  expect(agentWorkOpenFits({ ...emptyAgentWorkOpen(), items: [...items, { productionId: address.productionId, workId: workId(items.length) }] })).toBe(false);
  await db.transaction(async (tx) => {
    for (const productionId of [longId, shortId]) {
      tx.set(hostedProductionPath(address.accountId, productionId), { ...production, id: productionId });
      tx.set(agentWorkIndexPath({ accountId: address.accountId, productionId }), {
        ...emptyAgentWorkIndex(), open: items.filter((item) => item.productionId === productionId)
          .map((item) => ({ workId: item.workId, stageId: "brief", kind: "revise", executor: null, state: "queued" })),
      });
    }
    tx.set(agentWorkOpenPath(address.accountId), { ...emptyAgentWorkOpen(), items });
  });
  return [longId, shortId];
}

/** Cancels the filler productions and closes their work, so the account has its capacity back. */
async function releaseCapacity(db: MemoryStateDatabase, productionIds: readonly string[]): Promise<void> {
  for (const productionId of productionIds) {
    const target = { accountId: address.accountId, productionId };
    const path = hostedProductionPath(target.accountId, target.productionId);
    const production = (await db.get<Production>(path))!;
    await db.transaction(async (tx) => tx.set(path, { ...production, status: "cancelled" }));
    await closeProductionAgentWork(runtimeOver(db, null), target);
  }
}

/** Queues, finishes and settles one storyboard study per pass, as the after-act step and the sweep do. */
async function runStoryboardStudies(w: World, count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    expect(await advanceStudioStudyRequests(w.rt, address, null)).toBe(true);
    const [queued] = await outstandingStudioActions(w.db, address);
    expect(queued).toBeDefined();
    expect((await advanceStudioMediaJob(w.db, address, queued!.id, w.media)).kind).toBe("finished");
    const job = await readStudioMediaJob(w.db, address, queued!.id);
    const requestId = `fal-req-${w.sent.length}`;
    const settled = await settleStudioOperation(w.db, address, job.operationId!, {
      store: { put: async () => { throw new Error("a fal settlement stores nothing"); }, get: async () => null, verify: async () => false },
      readBytes: async () => { throw new Error("a fal settlement reads no bytes"); },
      resolveCredential: async (provider) => (provider === "fal" ? "fake-key" : null),
      fetchImpl: (async () => new Response(JSON.stringify({ billing_events: [{ request_id: requestId, cost_total: 0.0001 }], has_more: false }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch,
      clock: w.clock, maxClockSkewMs: 0,
    });
    expect(settled).toMatchObject({ status: "settled" });
  }
}

/** The ids of every open agent read in this production. */
async function openReadIds(db: StateDatabase): Promise<string[]> {
  return (await readAgentWorkIndex(db, address)).open.filter((entry) => entry.kind === "read").map((entry) => entry.workId).sort();
}

describe("study work liveness", () => {
  // Finding 6. The reads of a completing storyboard batch fail with a non-held error. The request must stay active until
  // its reads are queued, and the retry must queue them exactly once.
  test("finding 6: a completing request whose reads fail stays active, and its retry queues the reads exactly once", async () => {
    const reference = await world();
    await acceptStage(reference.db, "shot-plan", "call_shot_plan");
    await writeDirectRequest(reference.db, "storyboard", "call_shot_plan", null, "shot-plan");
    await runStoryboardStudies(reference, 4);
    await advanceStudioStudyRequests(reference.rt, address, null);
    const referenceReads = await openReadIds(reference.db);
    expect(referenceReads.length).toBeGreaterThan(0);
    expect(await readStudioStudyRequest(reference.db, address, "storyboard")).toMatchObject({ state: "complete" });

    const w = await world();
    await acceptStage(w.db, "shot-plan", "call_shot_plan");
    await writeDirectRequest(w.db, "storyboard", "call_shot_plan", null, "shot-plan");
    await runStoryboardStudies(w, 4);
    const fillers = await fillAccount(w.db);
    await expect(advanceStudioStudyRequests(w.rt, address, null)).rejects.toThrow("agent continuation is not fully handed off");
    expect(await readStudioStudyRequest(w.db, address, "storyboard")).toMatchObject({ state: "active" });
    expect(await openReadIds(w.db)).toEqual([]);

    await releaseCapacity(w.db, fillers);
    await advanceStudioStudyRequests(w.rt, address, null);
    expect(await readStudioStudyRequest(w.db, address, "storyboard")).toMatchObject({ state: "complete" });
    expect(await openReadIds(w.db)).toEqual(referenceReads);
    await advanceStudioStudyRequests(w.rt, address, null);
    expect(await openReadIds(w.db)).toEqual(referenceReads);
  }, 120_000);

  // Finding 3. In an ever-held production, a storyboard batch completes and its reads are held. The direct proof-of-concept
  // request that waited behind the study must still start under the direct stamp, and the held signal is raised afterwards.
  test("finding 3: held reads on a completing storyboard batch do not skip a waiting direct proof-of-concept request", async () => {
    const w = await world();
    const epoch = await heldAndResumed(w);
    await writeDirections(w);
    await acceptStage(w.db, "shot-plan", "call_shot_plan");
    await acceptStage(w.db, "directions", "call_directions");
    await writeDirectRequest(w.db, "storyboard", "call_shot_plan", epoch, "shot-plan");
    await writeDirectRequest(w.db, "proof-of-concept", "call_directions", epoch, "directions");

    const start = await afterStudioAct(w.rt, address, { kind: "stage_call", stageId: "shot-plan", callId: "call_shot_plan" }, epoch);
    const results: string[] = [start];
    for (let i = 0; i < 12 && (await readStudioStudyRequest(w.db, address, "storyboard"))?.state !== "complete"; i++) {
      const [queued] = (await outstandingStudioActions(w.db, address)).filter((action) => action.kind === STUDIO_MEDIA_ACTION_KIND);
      if (queued === undefined) throw new Error("no storyboard study is outstanding");
      expect((await advanceStudioMediaJob(w.db, address, queued.id, w.media)).kind).toBe("finished");
      results.push(await afterStudioAct(w.rt, address, { kind: "action_finished", actionId: queued.id }, epoch));
    }
    expect(await readStudioStudyRequest(w.db, address, "storyboard")).toMatchObject({ state: "complete" });
    expect(results.at(-1)).toBe("held");

    const poc = await readStudioStudyRequest(w.db, address, "proof-of-concept");
    expect(poc?.lastActionId).toBeDefined();
    const pocAction = await w.db.get<Action>(hostedActionPath(address.accountId, poc!.lastActionId!));
    expect(pocAction).toMatchObject({ authorizedEpoch: epoch });
    expect(pocAction?.releaseHoldId).toBeUndefined();
    expect(pocAction?.studioStudySource).toBeUndefined();
  }, 120_000);

  // Finding 7a. An owner accept's held free instrument gate is named by the Resume. The carried storyboard row waits for that
  // gate, the Resume is not refused, the gate runs, and the accept the study was planned from is now stale: no image is sent,
  // nothing is reserved, and the request stays listed for a fresh owner accept.
  test("finding 7a: a held instrument gate named by a Resume makes the row wait; the Resume succeeds; the stale accept sends nothing", async () => {
    const w = await world();
    const first = await heldAndResumed(w);
    await recompileStudioPlan(w.db, address, { clock: w.clock });
    const callId = await acceptShotPlanWithoutStudy(w);
    const [gate] = (await outstandingStudioActions(w.db, address)) as Action[];
    expect(gate).toMatchObject({ kind: STUDIO_GATE_ACTION_KIND, status: "pending", paid: false, authorizedEpoch: first, releaseHoldId: first });
    expect(gate!.payload).toMatchObject({ authority: "instrument", cost: "free" });

    await archiveStudioProduction(w.rt, address, person);
    await restoreStudioProduction(w.rt, address, person);
    const view = await readStudioResumeView(w.rt, address, person, async () => true);
    expect(view.items.find((item) => item.id === "study:storyboard")).toMatchObject({ kind: "study", availability: "waiting" });
    await resumeStudioProduction(w.rt, address, person, { holdId: view.holdId, previewDigest: view.previewDigest }, async () => true);
    expect(await readStudioWorkFence(w.db, address)).toEqual({ state: "active", epoch: view.holdId });

    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    expect(await w.db.get<Action>(hostedActionPath(address.accountId, gate!.id))).toMatchObject({ status: "succeeded" });
    expect(w.sent).toHaveLength(0);
    expect((await w.db.get<{ reservedMicros: number }>(productionBudgetPath(address.accountId, address.productionId)))?.reservedMicros ?? 0).toBe(0);
    expect(await readStudioStudyRequest(w.db, address, "storyboard")).toMatchObject({ state: "active", trigger: `call:${callId}`, authorizedEpoch: first });
    expect(await (await import("../../src/hosted/studio/intent-generation.ts")).planStudioStudies(w.rt, address, "storyboard")).toEqual({ kind: "waiting", reason: "The preceding stage has not been accepted." });
  }, 120_000);

  // Finding 7b (inverse). An agent-authority held gate from an earlier hold is outstanding beside the owner's accept. The accept
  // leaves its own free instrument gate, which the Resume names, so the row waits on that gate. The agent gate is not named by
  // the Resume and must not block: the preview's blocking set holds only the named instrument gate, and the agent gate stays
  // held and unclaimed.
  test("finding 7b: an earlier hold's held agent gate is outside the preview blocking set; only the named instrument gate blocks", async () => {
    const w = await world();
    const first = await heldAndResumed(w);
    await recompileStudioPlan(w.db, address, { clock: w.clock });
    await startStudioIntent(w.db, address, { clock: w.clock });
    const agent = await enqueueStudioGateAction(w.db, address, { unit: INTENT_UNIT, gate: "plan", authority: "agent" }, { release: f3Release(), expectedEpoch: first, releaseHoldId: first, clock: w.clock, maxClockSkewMs: 0 });
    expect(agent.action).toMatchObject({ kind: STUDIO_GATE_ACTION_KIND, status: "pending", authorizedEpoch: first, releaseHoldId: first });
    expect(agent.action.payload).toMatchObject({ authority: "agent" });
    await acceptShotPlanWithoutStudy(w);
    await archiveStudioProduction(w.rt, address, person);
    await restoreStudioProduction(w.rt, address, person);
    expect(await readStudioWorkFence(w.db, address)).toMatchObject({ state: "paused" });

    const outstanding = (await outstandingStudioActions(w.db, address)) as Action[];
    const instrument = outstanding.find((item) => item.id !== agent.action.id);
    expect(outstanding.map((item) => item.id).sort()).toEqual([agent.action.id, instrument!.id].sort());
    expect(instrument!.payload).toMatchObject({ authority: "instrument", cost: "free" });
    const previewBlocking = await blockingStudioActions(w.db, address, outstanding, undefined, true);
    expect(previewBlocking.map((item) => item.id)).toEqual([instrument!.id]);
    expect(await planStudioStudies(w.rt, address, "storyboard", { preview: true })).toEqual({ kind: "waiting", reason: "Another action is running." });
    expect(await w.db.get<Action>(hostedActionPath(address.accountId, agent.action.id))).toMatchObject({ status: "pending", owner: null, claimId: null, authorizedEpoch: first, releaseHoldId: first });
    expect(w.sent).toHaveLength(0);
  }, 120_000);

  // Finding 7c. An ordinary pending action, with no hold stamp, still makes the study row waiting and blocks the enqueue.
  test("finding 7c: an ordinary unstamped pending action still makes the study row waiting and blocks the enqueue", async () => {
    const w = await world();
    const first = await heldAndResumed(w);
    await acceptShotPlanWithoutStudy(w);
    const ordinary = await enqueueStampedGate(w, "gate-ordinary", first, false);
    expect(ordinary).toMatchObject({ status: "pending", authorizedEpoch: first });
    expect(ordinary.releaseHoldId).toBeUndefined();

    await archiveStudioProduction(w.rt, address, person);
    await restoreStudioProduction(w.rt, address, person);
    const view = await readStudioResumeView(w.rt, address, person, async () => true);
    expect(view.items.find((item) => item.id === "study:storyboard")).toMatchObject({ kind: "study", availability: "waiting" });
    const job = await storyboardJobFromAcceptedFixture();
    await expect(enqueueStudioMediaJob(w.db, address, job.input, {})).rejects.toThrow("an action is outstanding for this production");
    expect(w.sent).toHaveLength(0);
    expect((await outstandingStudioActions(w.db, address)).map((item) => item.id)).toContain(ordinary.id);
  }, 120_000);

  // Finding 7e. An earlier hold's held follow-on that is already claimed and running still blocks: the planner waits and the
  // enqueue is refused with the outstanding message.
  test("finding 7e: a held follow-on from an earlier hold that is running or claimed still blocks the planner and the enqueue", async () => {
    const w = await world();
    const first = await heldAndResumed(w);
    await recompileStudioPlan(w.db, address, { clock: w.clock });
    await acceptShotPlanWithoutStudy(w);
    const [gate] = (await outstandingStudioActions(w.db, address)) as Action[];
    expect(gate).toMatchObject({ authorizedEpoch: first, releaseHoldId: first, status: "pending" });
    await w.db.transaction(async (tx) => {
      tx.set(hostedActionPath(address.accountId, gate!.id), { ...gate!, status: "running", owner: "claim-owner", claimId: "claim-running", expiresAtMs: w.clock() + 600_000 } as unknown as Json);
    });
    expect(await planStudioStudies(w.rt, address, "storyboard")).toEqual({ kind: "waiting", reason: "Another action is running." });
    const job = await storyboardJobFromAcceptedFixture();
    await expect(enqueueStudioMediaJob(w.db, address, job.input, { expectedWorkEpoch: first })).rejects.toThrow("an action is outstanding for this production");
    expect(w.sent).toHaveLength(0);
  }, 120_000);
});

/** The owner's shot-plan accept with the study path off: the request is written and the held intent gate it leaves is outstanding. */
async function acceptShotPlanWithoutStudy(w: World): Promise<string> {
  // Read with the runtime that makes the call: the stage's price depends on whether it has media to make a study with.
  const withoutMedia = { ...w.rt, media: undefined } as unknown as StudioRuntime;
  const shotPlan = await readStudioStageCallView(withoutMedia, address, person, "shot-plan", options);
  const { callId } = await studioStageCall(withoutMedia, address, { person, stageId: "shot-plan", call: "accept", viewDigest: shotPlan.viewDigest }, options) as { callId: string };
  return callId;
}

/** A gate stamped with the given hold as its authorization, held (release equal to it) or ordinary (no release). */
async function enqueueStampedGate(w: World, id: string, epoch: string, held: boolean): Promise<Action> {
  const repo = new ProductionRepository(w.db, address.accountId, { clock: w.clock, maxClockSkewMs: 0 });
  const production = (await w.db.get<Production>(hostedProductionPath(address.accountId, address.productionId)))!;
  const { action } = await repo.enqueue({
    productionId: address.productionId, expectedRevision: production.revision, nextStatus: "active", nextState: production.state, expectedWorkEpoch: epoch,
    action: { id, kind: STUDIO_GATE_ACTION_KIND, paid: false, payload: { format: "study-work-liveness-gate" }, ...(held ? { releaseHoldId: epoch } : {}) },
  });
  return action;
}

/** The storyboard study job an accepted shot plan plans, planned in a world where nothing is outstanding. */
async function storyboardJobFromAcceptedFixture() {
  const planned = await world();
  await acceptStage(planned.db, "shot-plan", "call_shot_plan");
  const plan = await planStudioStudies(planned.rt, address, "storyboard");
  if (plan.kind !== "jobs") throw new Error(`expected a storyboard study, got ${plan.kind}`);
  return plan.jobs[0]!;
}

/** The stage view options the owner's accept reads with, as the owner-direct controls use them. */
const options: StudioStageViewOptions = { reads: { release: f3Release(), agentGrants: [] }, hasPasskey: false, timeZone: "UTC" };
