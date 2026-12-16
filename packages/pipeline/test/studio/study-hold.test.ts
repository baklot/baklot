import { newStudioCallBudget, readStudioCallBudget, studioCallBudgetId, studioCallBudgetPath } from "../../src/hosted/studio/call-budget.ts";
import { fundedCallBudget } from "./funding.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultClassRoutingRecords } from "../../../core/src/default-class-routing.ts";
import { MemoryGcsStorageDriver } from "../../../core/src/gcs-driver.ts";
import { MODEL_CAPABILITIES, type CatalogEntry } from "../../../core/src/provider-catalog-entry.ts";
import { studioRouteFor } from "../../../core/src/provider-endpoints.ts";
import { paidFetch } from "../../../core/src/spend-authority.ts";
import { syntheticPng } from "../../../providers/test/wire-fakes/png.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { productionBudgetPath, reservationPath } from "../../src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { hostedOperationId, hostedOperationPath, operationInputDigest, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import type { ProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, StateConflict, type Action, type Json, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { afterStudioAct } from "../../src/hosted/studio/after-act.ts";
import { deliverStudioJournalAct } from "../../src/hosted/studio/act-journal.ts";
import { deriveStudioBoard } from "../../src/hosted/studio/board.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import type { StudioMediaActionPayload, StudioMediaRequest, StudioMediaTransport, StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { studioDigest, studioSubjectKey } from "../../src/hosted/studio/contract.ts";
import { asJson, outstandingStudioActions } from "../../src/hosted/studio/controller-core.ts";
import { STUDIO_STAGE_CALL_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import { STUDIO_STAGE_NOTE_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import { advanceStudioMediaJob, enqueueStudioMediaJob, readStudioMediaJob, type StudioMediaRuntime } from "../../src/hosted/studio/media-jobs.ts";
import { createStudioMediaStore } from "../../src/hosted/studio/media-store.ts";
import { archiveStudioProduction, pauseStudioProduction, restoreStudioProduction } from "../../src/hosted/studio/production-archive.ts";
import { readStudioResumeView, resumeStudioProduction } from "../../src/hosted/studio/production-resume.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { readStudioPolicy } from "../../src/hosted/studio/production.ts";
import { ensureStudioIndexEntry } from "../../src/hosted/studio/commission.ts";
import { STUDIO_CHANGE_SEND_READINESS_FORMAT, studioChangeSendReadinessPath } from "../../src/hosted/studio/change-send-index.ts";
import { planStudioStudies } from "../../src/hosted/studio/intent-generation.ts";
import { placeStudioProduction } from "../../src/hosted/studio/projects.ts";
import { readStudioReviewedRelease, studioResumeActPath, studioResumeBalancePath } from "../../src/hosted/studio/resume-hold.ts";
import { settleStudioOperation, type StudioSettlementOptions } from "../../src/hosted/studio/settlement.ts";
import { readStageBinding, studioStageCallPath, studioStageCallsHeadPath } from "../../src/hosted/studio/stage-calls.ts";
import { studioShotAcceptanceCallPath, studioStageNotePath, studioStageNotesHeadPath } from "../../src/hosted/studio/stage-calls.ts";
import { studioShotAcceptancePath } from "../../src/hosted/studio/shot-acceptance.ts";
import { studioDecisionPriceQuote } from "../../src/hosted/studio/decision-price.ts";
import { openStudioReviewVersion, prepareStudioDecision, recordStudioDecision, studioLiveFence } from "../../src/hosted/studio/review.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { prepareStudioStudyRequest, readStudioStudyRequest, studioStudyRequestPath } from "../../src/hosted/studio/study-request.ts";
import { confirmStudioStudyPrice, studioStudyAwaitingPrice, studioStudyHeldPrice } from "../../src/hosted/studio/study-price.ts";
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
const falImage: CatalogEntry = {
  schemaVersion: 1, provider: "fal", model: "fal-ai/flux/dev", name: "Test image", identity: UNKNOWN, quoteRate: UNKNOWN,
  operationClasses: ["poc-study", "board-study"], capabilities: Object.fromEntries(MODEL_CAPABILITIES.map((key) => [key, { value: true, source: measured }])) as CatalogEntry["capabilities"],
  limits: { durationSeconds: UNKNOWN, aspectRatios: UNKNOWN, resolutions: UNKNOWN, inputBytes: UNKNOWN, promptChars: UNKNOWN },
  outputHosts: UNKNOWN, rate: { requestsPerMinute: UNKNOWN, concurrentJobs: UNKNOWN }, region: UNKNOWN,
  licence: { commercialUse: { value: "allowed" as const, source: measured } }, deprecation: UNKNOWN, listPrice: UNKNOWN, revision: `sha256:${"2".repeat(64)}`,
};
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
async function world(ownerCanDecide = false, entry: CatalogEntry = falImage): Promise<World> {
  const catalog: ProviderCatalog = {
    revision: `sha256:${"3".repeat(64)}`, entries: [entry],
    entry: (provider, model) => provider === entry.provider && model === entry.model ? entry : undefined,
    forClass: (operationClass) => entry.operationClasses.includes(operationClass) ? [entry] : [],
  };
  const db = new MemoryStateDatabase();
  const now = Date.now();
  const clock = () => now;
  const classRouting = defaultClassRoutingRecords({ productionId: address.productionId, catalog: catalog.entries }).records;
  await commissionStudioProduction(db, { ...address, budgetLimitMicros: 100_000, policy: ownerCanDecide ? f3Policy(person) : f3Policy(), classRouting }, { clock });
  await ensureStudioIndexEntry(db, address.accountId, address.productionId, new Date(now).toISOString());
  await placeStudioProduction(db, address, person, { client: { projectId: "own" }, part: null }, null, { clock });
  for (const doc of f3Documents()) {
    await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...address, artifactId: doc.artifactId, type: doc.type, baseRevision: null, content: doc.content, author: person, origin: "human_edit", summary: "Test production" }, { clock });
  }
  await db.transaction(async (tx) => {
    tx.create(studioChangeSendReadinessPath(address), { format: STUDIO_CHANGE_SEND_READINESS_FORMAT, sourceRevision: "a".repeat(40), verifiedAt: new Date(now).toISOString(), coverage: { changeSends: true, reviewMedia: true }, evidence: { kind: "post_cutover_create", writerDrain: "study-hold-fixture" } });
  });
  await db.transaction(async (tx) => {
    tx.create(studioTitlePath(address.accountId, address.productionId), { format: STUDIO_TITLE_FORMAT, title: "Study hold proof" });
    tx.create(operationClassSettingsPath(address.accountId), { schemaVersion: 1, revision: 1, classes: { "board-study": { maxOperationMicroUsd: 1000 }, "poc-study": { maxOperationMicroUsd: 1000 } } });
    tx.create(`providerCredentials/${hostedCredentialDocumentId(address.accountId, entry.provider)}`, { schema: 1, revision: 1, state: "active" });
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
    // A synchronous answer that names its provider request, as a fal still does, so its billing event can settle it.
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

/** A fake provider that exercises the same paid-fetch authorization immediately before its in-memory response. */
function wireTransport(w: World, onSend: () => Promise<void>): StudioMediaTransport {
  return {
    async prepare(request) {
      return { operationClass: request.operationClass, transport: { endpointId: "fal.flux", url: "https://fal.run/fal-ai/flux/dev", method: "POST", bodyDigest: operationInputDigest({}) }, handle: request };
    },
    async send(prepared) {
      await paidFetch(prepared.transport.endpointId, prepared.transport.url, { method: "POST", body: "{}" }, async () => {
        w.sent.push(prepared.handle as StudioMediaRequest);
        await onSend();
        return new Response("{}", { status: 200 });
      });
      return { providerJobId: null, result: { bytes: syntheticPng(320, 180), mediaType: "image/png" } };
    },
  };
}

/** The accepted shot plan, written as the stage-call commit writes it. */
async function acceptShotPlan(db: MemoryStateDatabase, id = "call_shot_plan"): Promise<void> {
  const binding = (await readStageBinding(db, address, loadStudioStageRegistry().byId["shot-plan"])).binding;
  const call = { schemaVersion: 1, id, productionId: address.productionId, stageId: "shot-plan", call: "accept", binding, version: null, noteIds: [], actor: person, createdAt: new Date(0).toISOString() };
  // The commit also records the price the call was confirmed at; its studies wait for one.
  const budget = fundedCallBudget(address, studioCallBudgetId("stage_call", id), 1_000_000_000_000);
  await db.transaction(async (tx) => {
    tx.create(budget.path, budget.value);
    tx.set(studioStageCallPath(address, "shot-plan", id), call);
    tx.set(studioStageCallsHeadPath(address, "shot-plan"), { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: address.productionId, stageId: "shot-plan", callIds: [id] });
  });
}

/** A recorded acceptance and a real signed Board rejection, priced by the production enumerator. */
async function pricedBoardRejection(w: World, withBudget = true) {
  const callId = `call_${"a".repeat(32)}`;
  const candidateId = `cand_${"b".repeat(32)}`;
  const digest = studioDigest("accepted shot-list fixture");
  await acceptShotPlan(w.db, callId);
  await w.db.transaction(async (tx) => {
    tx.create(studioShotAcceptancePath(address, candidateId), {
      format: "studio-shot-acceptance-v1", state: "recorded", productionId: address.productionId, candidateId, callId,
      owner: person, authorizedEpoch: null, acceptedAt: new Date(w.clock()).toISOString(), shotRefs: [], studies: [],
      studiesReady: true, offerDigest: digest, forecastDigest: digest, quoteDigest: digest, startsDigest: digest,
      ceilingMicros: 10_000, items: [],
    });
    tx.create(studioShotAcceptanceCallPath(address, callId), { format: "studio-shot-acceptance-call-v1", productionId: address.productionId, callId, candidateId });
  });
  const production = await w.db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  if (!production) throw new Error("production missing");
  const board = { kind: "production" } as const;
  const binding = {
    artifactDigest: studioDigest("board artifact"), inputDigest: studioDigest("board input"), rubricDigest: studioDigest("board rubric"),
    configDigest: studioDigest("board config"), controlDigest: studioDigest("board control"), implementationDigest: studioDigest("board implementation"),
  };
  const version = await openStudioReviewVersion(w.db, address, {
    stage: "board", subject: board, binding, eligibleReviewersByRole: { owner: [person] },
    viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: production.revision,
  }, { clock: w.clock });
  const stageBinding = (await readStageBinding(w.db, address, loadStudioStageRegistry().byId.storyboard)).binding;
  const noteId = "note_board_revision";
  await w.db.transaction(async (tx) => {
    tx.set(studioStageNotePath(address, "storyboard", noteId), {
      schemaVersion: 1, id: noteId, productionId: address.productionId, stageId: "storyboard",
      madeOn: { version: version.version, bindingDigest: stageBinding.digest }, anchor: null,
      author: person, body: "Move the lantern closer.", createdAt: new Date(w.clock() - 1000).toISOString(),
    });
    tx.set(studioStageNotesHeadPath(address, "storyboard"), {
      format: STUDIO_STAGE_NOTE_HEAD_FORMAT, productionId: address.productionId, stageId: "storyboard",
      notes: [{ id: noteId, answer: false, withdrawal: false }],
    });
  });
  const quote = await studioDecisionPriceQuote(w.rt, address, {
    stageId: "storyboard", call: "send_back", choice: null, reads: { release: f3Release(), agentGrants: [] },
  });
  if (typeof quote.ceiling !== "number" || !quote.boardStudies?.length) throw new Error(`Board rejection has no priced studies: ${quote.line}`);
  const challenge = await prepareStudioDecision(w.db, address, {
    actor: person, version: version.version, decision: { value: "reject", reason: "Move the lantern closer." },
  }, { clock: w.clock });
  const policy = await readStudioPolicy(w.db, address);
  const live = { artifactFence: await studioLiveFence(w.db, address, policy.version), bindings: { [studioSubjectKey("board", board)]: binding } };
  const budgetId = studioCallBudgetId("decision", challenge.challengeId);
  const budget = newStudioCallBudget(address, budgetId, quote.ceiling, quote.items);
  const decisions = await recordStudioDecision(w.db, address, { actor: person, challengeId: challenge.challengeId, response: {} }, {
    clock: w.clock, live, verifier: { verify: async () => ({ credentialId: "test-credential" }) },
    prepareWrites: async () => withBudget ? [{
      path: budget.path, create: true, value: asJson({ ...budget.value, stageId: "storyboard", decisionKind: "send_back", authorizedEpoch: null, boardStudies: quote.boardStudies }),
    }] : [],
  });
  return { callId, quote, budgetId, decisionId: decisions[0]!.id, version, binding, noteId };
}

/** The owner act's commit writes the storyboard request, stamped for the epoch that act ran in. */
async function requestStoryboard(db: MemoryStateDatabase, authorizedEpoch: string | null, callId = "call_shot_plan"): Promise<void> {
  await db.transaction(async (tx) => {
    const prepared = await prepareStudioStudyRequest(tx, address, { stageId: "storyboard", trigger: `call:${callId}`, authorizedEpoch, callStageId: "shot-plan" });
    prepared.write(tx);
  });
}

/** Start with an accepted shot list, hold its first sketch unsent, and confirm the real Make again price. */
async function pricedAcceptedStudyRetry(w: World): Promise<{ readonly actionId: string; readonly budgetId: string }> {
  const callId = `call_${"a".repeat(32)}`;
  const candidateId = `cand_${"b".repeat(32)}`;
  const digest = studioDigest("accepted shot-list fixture");
  await acceptShotPlan(w.db, callId);
  await requestStoryboard(w.db, null, callId);
  await deriveStudioBoard(w.rt, address, null);
  const plan = await planStudioStudies(w.rt, address, "storyboard", { preview: true });
  if (plan.kind !== "jobs" || plan.jobs.length < 2) throw new Error("multiple accepted sketches were not planned");
  const studies = plan.jobs.map(({ input, workDigest }) => {
    if (workDigest === undefined) throw new Error("accepted sketch has no work digest");
    return { artifactId: input.result.artifactId, workDigest };
  }).sort((a, b) => a.artifactId.localeCompare(b.artifactId));
  const items = studies.map(({ artifactId }) => ({
    stageId: "storyboard" as const, operationClass: "board-study" as const, subject: artifactId,
    quantity: 1, attempts: 1, state: "priced" as const, maximumMicros: 1000,
  }));
  const callBudgetId = studioCallBudgetId("stage_call", callId);
  const callBudget = await readStudioCallBudget(w.db, address, callBudgetId);
  if (callBudget === null) throw new Error("accepted call budget missing");
  await w.db.transaction(async (tx) => {
    tx.set(studioCallBudgetPath(address, callBudgetId), { ...callBudget, items: [...(callBudget.items ?? []), ...items] });
    tx.create(studioShotAcceptancePath(address, candidateId), {
      format: "studio-shot-acceptance-v1", state: "recorded", productionId: address.productionId, candidateId, callId,
      owner: person, authorizedEpoch: null, acceptedAt: new Date(w.clock()).toISOString(), shotRefs: [], studies,
      studiesReady: true, offerDigest: digest, forecastDigest: digest, quoteDigest: digest, startsDigest: digest,
      ceilingMicros: 10_000, items,
    });
    tx.create(studioShotAcceptanceCallPath(address, callId), { format: "studio-shot-acceptance-call-v1", productionId: address.productionId, callId, candidateId });
  });
  await advanceStudioStudyRequests(w.rt, address, null);
  const [queued] = await outstandingStudioActions(w.db, address);
  if (!queued) throw new Error("accepted sketch was not queued");
  const missing = { ...w.media, credentials: { ...w.media.credentials, forOperation: async () => null } };
  expect((await advanceStudioMediaJob(w.db, address, queued.id, missing)).kind).toBe("held");
  expect((await readStudioMediaJob(w.db, address, queued.id)).outcome).toMatchObject({ outcome: "held", reason: "credential_unavailable" });
  await advanceStudioStudyRequests(w.rt, address, null);
  const waiting = await studioStudyAwaitingPrice(w.db, address, "storyboard");
  if (waiting === null) throw new Error("credential hold has no Make again");
  const price = await studioStudyHeldPrice(w.rt, address, waiting.request);
  if (price.digest === null || price.ceilingMicros === null || price.jobs.length < 2) throw new Error(`multiple sketch prices missing: ${price.line}`);
  expect(await confirmStudioStudyPrice(w.rt, address, { person, stageId: "storyboard", priceDigest: price.digest, expectedEpoch: null })).toBe(true);
  const rearmed = await w.db.get<Action>(hostedActionPath(address.accountId, queued.id));
  if (rearmed?.status !== "pending" || rearmed.spendBudgetId === undefined) throw new Error("priced sketch was not rearmed");
  return { actionId: queued.id, budgetId: rearmed.spendBudgetId };
}

/** Both decision paths price several sketches, so one cannot consume its sibling's headroom. */
async function pricedSketchAdmission(w: World, source: "make_again" | "send_back") {
  let actionId: string;
  let budgetId: string;
  if (source === "make_again") {
    ({ actionId, budgetId } = await pricedAcceptedStudyRetry(w));
  } else {
    const rejection = await pricedBoardRejection(w);
    budgetId = rejection.budgetId;
    await advanceStudioStudyRequests(w.rt, address, null);
    const [queued] = await outstandingStudioActions(w.db, address);
    if (!queued) throw new Error("priced replacement sketch was not queued");
    actionId = queued.id;
  }
  const action = await w.db.get<Action>(hostedActionPath(address.accountId, actionId));
  if (action === null) throw new Error("priced sketch action missing");
  const payload = action.payload as unknown as StudioMediaActionPayload;
  const budget = await readStudioCallBudget(w.db, address, budgetId);
  const sketches = budget?.items?.filter((item) => item.stageId === "storyboard" && item.operationClass === "board-study" && item.state === "priced") ?? [];
  const item = sketches.find((candidate) => candidate.subject === payload.result.artifactId);
  if (budget?.ceilingMicros == null || item?.maximumMicros == null || sketches.length < 2) throw new Error("multiple priced sketches missing");
  expect(new Set(sketches.map((candidate) => candidate.subject)).size).toBeGreaterThan(1);
  expect(budget.ceilingMicros - budget.committedMicros).toBeGreaterThan(item.maximumMicros + 1);
  expect(item).toMatchObject({ quantity: 1, attempts: 1 });
  const operationId = hostedOperationId(address.productionId, payload.logicalStepId, payload.expectedOrdinal);
  expect(await w.db.get(hostedOperationPath(address.accountId, operationId))).toBeNull();
  expect(await w.db.get(reservationPath(address.accountId, operationId))).toBeNull();
  expect(w.sent).toHaveLength(0);
  return { actionId, budgetId, budget, item, operationId };
}

async function quoteSketchAt(w: World, maximumMicros: number): Promise<StudioMediaRuntime> {
  await w.db.transaction(async (tx) => {
    const path = operationClassSettingsPath(address.accountId);
    const settings = await tx.get<{ schemaVersion: number; revision: number; classes: Record<string, { maxOperationMicroUsd: number }> }>(path);
    if (settings === null) throw new Error("operation class settings missing");
    tx.set(path, { ...settings, revision: settings.revision + 1, classes: { ...settings.classes, "board-study": { maxOperationMicroUsd: maximumMicros } } });
  });
  return {
    ...w.media, transport: wireTransport(w, async () => {}),
    quotes: { async quote({ candidate }) { return { ...candidate, accountId: address.accountId, ref: `${candidate.provider}/${candidate.model}`, maximumMicroUsd: maximumMicros, source: "provider_facts", current: true }; } },
  };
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

/** A database view that records every document path a commit writes, before the write reaches the store. Also keeps each transaction's writes apart. */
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

/** The request id the first study's send returns (the sweep counts sends from 1). */
const FIRST_STUDY_REQUEST_ID = "fal-req-1";

/** Settle options for a fal still: the billing read is the test's own fetch, and no bytes or invoices are involved. */
function falSettlement(w: World, events: readonly Record<string, unknown>[]): StudioSettlementOptions {
  return {
    store: { put: async () => { throw new Error("a fal settlement stores nothing"); }, get: async () => null, verify: async () => false },
    readBytes: async () => { throw new Error("a fal settlement reads no bytes"); },
    resolveCredential: async (provider) => (provider === "fal" ? "fake-key" : null),
    fetchImpl: (async () => new Response(JSON.stringify({ billing_events: events, has_more: false }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch,
    clock: w.clock,
    maxClockSkewMs: 0,
  };
}

/** Makes study 1 as the first pass does, finishes it, and settles its reservation through the fal billing settle path. */
async function makeAndSettleFirstStudy(w: World): Promise<void> {
  // The first pass derives the storyboard board from the accepted shot plan (its revision changes) and queues study 1.
  expect(await advanceStudioStudyRequests(w.rt, address, null)).toBe(true);
  const outstanding = await outstandingStudioActions(w.db, address);
  expect(outstanding).toHaveLength(1);
  expect((await advanceStudioMediaJob(w.db, address, outstanding[0]!.id, w.media)).kind).toBe("finished");
  const job = await readStudioMediaJob(w.db, address, outstanding[0]!.id);
  expect(job.operationId).not.toBeNull();
  expect(await settleStudioOperation(w.db, address, job.operationId!, falSettlement(w, [{ request_id: FIRST_STUDY_REQUEST_ID, cost_total: 0.0001 }]))).toMatchObject({ status: "settled", basis: "provider_billed" });
  expect((await w.db.get<{ reservedMicros: number }>(productionBudgetPath(address.accountId, address.productionId)))?.reservedMicros).toBe(0);
}

/** The storyboard study the next pass would enqueue, exactly as the planner states it. */
async function nextStudyJob(w: World) {
  const plan = await planStudioStudies(w.rt, address, "storyboard");
  if (plan.kind !== "jobs") throw new Error(`expected the next storyboard study, got ${plan.kind}`);
  return plan.jobs[0]!;
}

/** Adds the study action the storyboard request last named, once, so the list holds every study the release started. */
async function recordStarted(db: StateDatabase, started: Action[]): Promise<void> {
  const named = await readStudioStudyRequest(db, address, "storyboard");
  if (named?.lastActionId === undefined || started.some((item) => item.id === named.lastActionId)) return;
  const action = await db.get<Action>(hostedActionPath(address.accountId, named.lastActionId));
  if (action === null) throw new Error(`the named action ${named.lastActionId} is missing`);
  started.push(action);
}

/** The reservation the settle path reads from the production budget, beside the release's own balance. */
async function reservedThroughBudget(db: StateDatabase, holdId: string): Promise<{ readonly production: number; readonly release: number }> {
  const budget = await db.get<{ reservedMicros: number }>(productionBudgetPath(address.accountId, address.productionId));
  const balance = await db.get<{ reservedMicros: number }>(studioResumeBalancePath(address, holdId));
  return { production: budget?.reservedMicros ?? 0, release: balance?.reservedMicros ?? 0 };
}

describe("study holds", () => {
  test("Restore leaves an active study request held and dispatches nothing; only Resume releases its named study, once", async () => {
    const w = await world();
    await acceptShotPlan(w.db);
    await requestStoryboard(w.db, null);
    await makeAndSettleFirstStudy(w);
    expect(w.sent).toHaveLength(1);
    expect(await outstandingStudioActions(w.db, address)).toEqual([]);
    expect(await readStudioStudyRequest(w.db, address, "storyboard")).toMatchObject({ state: "active" });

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
    // listActions returns only pending or running actions, so the finished study is read by the id its request names.
    const named = await readStudioStudyRequest(w.db, address, "storyboard");
    const finished = named?.lastActionId === undefined ? null : await w.db.get<Action>(hostedActionPath(address.accountId, named.lastActionId));
    expect(finished).not.toBeNull();
    expect(finished!.releaseHoldId).toBe(view.holdId);
    expect(finished!.studioStudySource).toMatchObject({ stageId: "storyboard", trigger: "call:call_shot_plan" });

    // The release names one study per study-needing shot (SH02 to SH04). Each sweep starts one of them, under this release.
    const manifest = (await readStudioReviewedRelease(w.db, address, view.holdId))?.studies?.find((item) => item.stageId === "storyboard")?.jobs ?? [];
    expect(manifest).toHaveLength(3);
    const started: Action[] = [];
    await recordStarted(w.db, started);
    const RESERVED_MICROS = 100; // The maximum the test quote gives each study (see world()).
    expect(started).toHaveLength(1);
    expect(await reservedThroughBudget(w.db, view.holdId)).toEqual({ production: RESERVED_MICROS, release: RESERVED_MICROS });

    // Replaying the Resume POST with its own token writes nothing, starts nothing and sends nothing.
    const replayPost = recording(w.db);
    await expect(resumeStudioProduction({ ...w.rt, db: replayPost.db } as StudioRuntime, address, person, { holdId: view.holdId, previewDigest: view.previewDigest }, async () => true)).resolves.toMatchObject({ holdId: view.holdId, changed: false });
    expect(replayPost.writes).toEqual([]);
    expect(w.sent).toHaveLength(2);

    // The replay sweep starts the second named study and no other. An input changed after Resume is not in the release, so it is never dispatched; the existing unnamed-job controls cover that.
    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    await recordStarted(w.db, started);
    expect(w.sent).toHaveLength(3);
    expect(started).toHaveLength(2);
    expect(await reservedThroughBudget(w.db, view.holdId)).toEqual({ production: 2 * RESERVED_MICROS, release: 2 * RESERVED_MICROS });

    // The sweep after that starts the third named study.
    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    await recordStarted(w.db, started);
    expect(w.sent).toHaveLength(4);
    expect(started).toHaveLength(3);
    expect(await reservedThroughBudget(w.db, view.holdId)).toEqual({ production: 3 * RESERVED_MICROS, release: 3 * RESERVED_MICROS });

    // A sweep with no outstanding named job sends nothing.
    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    await recordStarted(w.db, started);
    expect(w.sent).toHaveLength(4);
    expect(started).toHaveLength(3);

    // Every send names a manifest job, none repeats, and total sends are the pre-archive study plus the manifest.
    const steps = started.map((action) => action.studioStudySource!);
    expect(new Set(steps.map((source) => source.logicalStepId)).size).toBe(manifest.length);
    for (const source of steps) expect(manifest.some((job) => job.logicalStepId === source.logicalStepId && job.inputDigest === source.inputDigest)).toBe(true);
    expect(w.sent.length).toBe(1 + manifest.length);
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

  test("the study enqueue writes its action document and the request's lastActionId in one transaction", async () => {
    const w = await world();
    await acceptShotPlan(w.db);
    await requestStoryboard(w.db, null);
    const recorded = recording(w.db);
    expect(await advanceStudioStudyRequests({ ...w.rt, db: recorded.db } as StudioRuntime, address, null)).toBe(true);
    const [queued] = await outstandingStudioActions(w.db, address);
    expect(queued).toBeDefined();
    const actionPath = hostedActionPath(address.accountId, queued!.id);
    const requestPath = studioStudyRequestPath(address, "storyboard");
    expect(await w.db.get(actionPath)).not.toBeNull();
    expect(await readStudioStudyRequest(w.db, address, "storyboard")).toMatchObject({ lastActionId: queued!.id });
    const together = recorded.transactions.filter((writes) => writes.includes(actionPath));
    expect(together).toHaveLength(1);
    expect(together[0]).toContain(requestPath);
  });

  test("a study enqueue whose request guard throws leaves no action and the request unchanged; the throw is the guard's own", async () => {
    const w = await world();
    await acceptShotPlan(w.db);
    await requestStoryboard(w.db, null);
    await makeAndSettleFirstStudy(w);
    const job = await nextStudyJob(w);
    const before = await readStudioStudyRequest(w.db, address, "storyboard");
    const recorded = recording(w.db);
    await expect(enqueueStudioMediaJob(recorded.db, address, job.input, {
      expectedWorkEpoch: null, guard: async () => { throw new Error("request guard refused"); },
    })).rejects.toThrow("request guard refused");
    expect(recorded.writes).toEqual([]);
    expect(await outstandingStudioActions(w.db, address)).toEqual([]);
    expect(await readStudioStudyRequest(w.db, address, "storyboard")).toEqual(before);
    expect(w.sent).toHaveLength(1);
  });

  test("a study enqueue whose request stamp throws writes no action and leaves lastActionId unchanged", async () => {
    const w = await world();
    await acceptShotPlan(w.db);
    await requestStoryboard(w.db, null);
    await makeAndSettleFirstStudy(w);
    const job = await nextStudyJob(w);
    const before = await readStudioStudyRequest(w.db, address, "storyboard");
    expect(before?.lastActionId).toBeDefined();
    await expect(enqueueStudioMediaJob(w.db, address, job.input, {
      expectedWorkEpoch: null, guard: async () => () => { throw new Error("request stamp refused"); },
    })).rejects.toThrow("request stamp refused");
    expect(await outstandingStudioActions(w.db, address)).toEqual([]);
    expect((await readStudioStudyRequest(w.db, address, "storyboard"))?.lastActionId).toBe(before!.lastActionId);
    expect(await readStudioStudyRequest(w.db, address, "storyboard")).toEqual(before);
    expect(w.sent).toHaveLength(1);
  });

  test("a study enqueue under a stale work epoch is refused before any write, and no image is sent", async () => {
    const w = await world();
    await acceptShotPlan(w.db);
    await requestStoryboard(w.db, null);
    await makeAndSettleFirstStudy(w);
    const job = await nextStudyJob(w);
    const recorded = recording(w.db);
    await expect(enqueueStudioMediaJob(recorded.db, address, job.input, {
      expectedWorkEpoch: "00000000-0000-4000-8000-00000000000a",
    })).rejects.toThrow("work_epoch_changed");
    expect(recorded.writes).toEqual([]);
    expect(await outstandingStudioActions(w.db, address)).toEqual([]);
    expect(w.sent).toHaveLength(1);
  });

  test("after Resume, a changed shot contract starts no unnamed study and the storyboard study row stays listed", async () => {
    const w = await world();
    await acceptShotPlan(w.db);
    await requestStoryboard(w.db, null);
    await makeAndSettleFirstStudy(w);
    await archiveStudioProduction(w.rt, address, person);
    await restoreStudioProduction(w.rt, address, person);
    const view = await readStudioResumeView(w.rt, address, person, async () => true);
    await resumeStudioProduction(w.rt, address, person, { holdId: view.holdId, previewDigest: view.previewDigest }, async () => true);

    // Shot 2's contract changes after Resume, so the study the release named no longer matches its inputs.
    const contractId = "shot-contract/SH02";
    const current = await readStudioArtifact(w.db, { ...address, artifactId: contractId });
    const original = f3Documents().find((doc) => doc.artifactId === contractId)!;
    await writeStudioArtifact(w.db, { lineage: { from: "human_input" },
      ...address, artifactId: contractId, type: "shot-contract", baseRevision: current!.pointer.revision,
      content: { ...(original.content as Record<string, unknown>), prompt: "The room, the light moving across the floor, slower." },
      author: person, origin: "human_edit", summary: "Change shot 2 prompt",
    }, { clock: w.clock });

    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    expect(w.sent).toHaveLength(1);
    expect((await w.db.listActions(hostedAccountKey(address.accountId), address.productionId)).filter((action) => action.releaseHoldId === view.holdId)).toEqual([]);
    // A Resume view reads only a paused production. The owner's Pause re-opens the review, and the row is listed again.
    await pauseStudioProduction(w.rt, address, person, async () => true);
    const after = await readStudioResumeView(w.rt, address, person, async () => true);
    expect(after.items.find((item) => item.id === "study:storyboard")).toMatchObject({ kind: "study" });
  });

  test("a Resume preview's old hold token is refused as hold_changed after re-archive and restore, with no write", async () => {
    const w = await world();
    await acceptShotPlan(w.db);
    await requestStoryboard(w.db, null);
    await makeAndSettleFirstStudy(w);
    await archiveStudioProduction(w.rt, address, person);
    await restoreStudioProduction(w.rt, address, person);
    const first = await readStudioResumeView(w.rt, address, person, async () => true);
    await archiveStudioProduction(w.rt, address, person);
    await restoreStudioProduction(w.rt, address, person);
    const second = await readStudioResumeView(w.rt, address, person, async () => true);
    expect(second.holdId).not.toBe(first.holdId);

    const recorded = recording(w.db);
    await expect(resumeStudioProduction({ ...w.rt, db: recorded.db } as StudioRuntime, address, person, { holdId: first.holdId, previewDigest: first.previewDigest }, async () => true))
      .rejects.toMatchObject({ code: "hold_changed" });
    expect(recorded.writes).toEqual([]);
    expect(w.sent).toHaveLength(1);
  });

  test("a Resume release whose act names no study starts no study on the sweep", async () => {
    const w = await world();
    await acceptShotPlan(w.db);
    await requestStoryboard(w.db, null);
    await makeAndSettleFirstStudy(w);
    await archiveStudioProduction(w.rt, address, person);
    await restoreStudioProduction(w.rt, address, person);
    const view = await readStudioResumeView(w.rt, address, person, async () => true);
    await resumeStudioProduction(w.rt, address, person, { holdId: view.holdId, previewDigest: view.previewDigest }, async () => true);

    // The release as written names the storyboard study; remove that name from the act and the sweep must start nothing.
    const actPath = studioResumeActPath(address, view.holdId);
    await w.db.transaction(async (tx) => {
      const act = await tx.get<Record<string, unknown>>(actPath);
      if (!act || !Array.isArray(act.studies) || act.studies.length !== 1) throw new Error("the release act does not name the study");
      const unnamed: Record<string, unknown> = { ...act };
      delete unnamed.studies;
      tx.set(actPath, unnamed as unknown as Json);
    });
    expect(await w.db.get<Record<string, unknown>>(actPath)).not.toHaveProperty("studies");

    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    expect(w.sent).toHaveLength(1);
    expect((await w.db.listActions(hostedAccountKey(address.accountId), address.productionId)).filter((action) => action.releaseHoldId === view.holdId)).toEqual([]);
  });

  test("a released-looking action written straight into state is refused by the media step and sends nothing", async () => {
    const w = await world();
    await acceptShotPlan(w.db);
    await requestStoryboard(w.db, null);
    await makeAndSettleFirstStudy(w);
    const job = await nextStudyJob(w);
    const { actionId } = await enqueueStudioMediaJob(w.db, address, job.input, { expectedWorkEpoch: null });
    const forgedHold = "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f";
    await w.db.transaction(async (tx) => {
      const path = hostedActionPath(address.accountId, actionId);
      const action = await tx.get<Action>(path);
      if (!action) throw new Error("the queued study is missing");
      tx.set(path, { ...action, releaseHoldId: forgedHold, studioStudySource: { stageId: "storyboard", trigger: "call:forged", logicalStepId: job.logicalStepId, inputDigest: `sha256:${"0".repeat(64)}` } } as unknown as Json);
    });
    await expect(advanceStudioMediaJob(w.db, address, actionId, w.media)).rejects.toThrow(StateConflict);
    expect(w.sent).toHaveLength(1);
    expect((await outstandingStudioActions(w.db, address)).map((action) => action.id)).toEqual([actionId]);
  });
  test("a proven-unsent credential hold exposes a new price and rearms the same study once", async () => {
    const w = await world();
    await acceptShotPlan(w.db);
    await requestStoryboard(w.db, null);
    await advanceStudioStudyRequests(w.rt, address, null);
    const [queued] = await outstandingStudioActions(w.db, address);
    if (!queued) throw new Error("study was not queued");
    const missing = { ...w.media, credentials: { ...w.media.credentials, forOperation: async () => null } };
    expect((await advanceStudioMediaJob(w.db, address, queued.id, missing)).kind).toBe("held");
    const held = await readStudioMediaJob(w.db, address, queued.id);
    expect(held.outcome).toMatchObject({ outcome: "held", reason: "credential_unavailable" });
    expect((await w.db.get<ProviderOperation>(hostedOperationPath(address.accountId, held.operationId!)))?.state).toBe("not_submitted");
    expect(w.sent).toHaveLength(0);
    await advanceStudioStudyRequests(w.rt, address, null);
    const waiting = await studioStudyAwaitingPrice(w.db, address, "storyboard");
    if (!waiting) throw new Error("credential hold has no Make again");
    const price = await studioStudyHeldPrice(w.rt, address, waiting.request);
    if (price.digest === null || price.ceilingMicros === null) throw new Error(`no fresh price: ${price.line}`);
    expect(price.jobs.length).toBeGreaterThan(0);
    expect(await confirmStudioStudyPrice(w.rt, address, { person, stageId: "storyboard", priceDigest: price.digest, expectedEpoch: null })).toBe(true);
    const rearmed = await w.db.get<Action>(hostedActionPath(address.accountId, queued.id));
    expect(rearmed).toMatchObject({ status: "pending", result: null });
    expect(rearmed?.spendBudgetId).not.toBe(queued.spendBudgetId);
    expect((await advanceStudioMediaJob(w.db, address, queued.id, w.media)).kind).toBe("finished");
    expect(w.sent).toHaveLength(1);
    expect((await readStudioMediaJob(w.db, address, queued.id)).outcome?.outcome).toBe("result");
  });

  test("a credential hold with a possibly submitted operation cannot be repriced or sent", async () => {
    const w = await world();
    await acceptShotPlan(w.db);
    await requestStoryboard(w.db, null);
    await advanceStudioStudyRequests(w.rt, address, null);
    const [queued] = await outstandingStudioActions(w.db, address);
    if (!queued) throw new Error("study was not queued");
    await advanceStudioMediaJob(w.db, address, queued.id, { ...w.media, credentials: { ...w.media.credentials, forOperation: async () => null } });
    const held = await readStudioMediaJob(w.db, address, queued.id);
    await advanceStudioStudyRequests(w.rt, address, null);
    await w.db.transaction(async (tx) => {
      const path = hostedOperationPath(address.accountId, held.operationId!);
      const operation = await tx.get<ProviderOperation>(path);
      if (!operation) throw new Error("operation missing");
      tx.set(path, { ...operation, state: "acknowledged", providerJobId: "possibly-sent", dispatchConsumed: true });
    });
    const waiting = await studioStudyAwaitingPrice(w.db, address, "storyboard");
    if (!waiting) throw new Error("held request missing");
    const price = await studioStudyHeldPrice(w.rt, address, waiting.request);
    expect(price.ceilingMicros).toBeNull();
    expect(price.line).toContain("cannot be verified as unsent");
    await expect(confirmStudioStudyPrice(w.rt, address, { person, stageId: "storyboard", priceDigest: "forged", expectedEpoch: null })).rejects.toThrow("cannot be verified as unsent");
    expect(w.sent).toHaveLength(0);
  });

  test.each(["conflict", "moved"] as const)("an unconsumed study permit preserves generic conflicts and cancels a proven move: %s", async (condition) => {
    const w = await world();
    await acceptShotPlan(w.db);
    await requestStoryboard(w.db, null);
    await advanceStudioStudyRequests(w.rt, address, null);
    const [queued] = await outstandingStudioActions(w.db, address);
    if (!queued) throw new Error("study was not queued");
    let interrupted = false;
    const db = wrapSimulatedMemoryDatabase(w.db, {
      get: <T>(path: string) => w.db.get<T>(path),
      listActions: (accountKey, productionId) => w.db.listActions(accountKey, productionId),
      transaction: async <T>(body: (tx: StateTransaction) => Promise<T>) => {
        let issued = false;
        const result = await w.db.transaction((tx) => body({
          get: tx.get.bind(tx), create: tx.create.bind(tx), delete: tx.delete.bind(tx),
          set(path, value) {
            if (path.includes("/operations/") && value !== null && typeof value === "object" && "state" in value
              && value.state === "dispatching" && "dispatchConsumed" in value && value.dispatchConsumed === false) issued = true;
            if (condition === "conflict" && !interrupted && path.includes("/operations/") && value !== null && typeof value === "object"
              && "dispatchConsumed" in value && value.dispatchConsumed === true) {
              interrupted = true;
              throw new StateConflict("injected generic permit conflict");
            }
            tx.set(path, value);
          },
        }));
        if (issued && condition === "moved" && !interrupted) {
          interrupted = true;
          await w.db.transaction(async (tx) => {
            const request = await readStudioStudyRequest(tx, address, "storyboard");
            if (!request) throw new Error("study request missing");
            tx.set(studioStudyRequestPath(address, "storyboard"), { ...request, state: "held" });
          });
        }
        return result;
      },
    });
    const runtime = { ...w.media, transport: wireTransport(w, async () => {}) };
    if (condition === "conflict") {
      await expect(advanceStudioMediaJob(db, address, queued.id, runtime)).rejects.toThrow("injected generic permit conflict");
    } else {
      expect((await advanceStudioMediaJob(db, address, queued.id, runtime)).kind).toBe("held");
    }
    expect(interrupted).toBe(true);
    const job = await readStudioMediaJob(w.db, address, queued.id);
    const operation = await w.db.get<ProviderOperation>(hostedOperationPath(address.accountId, job.operationId!));
    const budget = await w.db.get<{ reservedMicros: number }>(productionBudgetPath(address.accountId, address.productionId));
    if (condition === "conflict") {
      expect(operation).toMatchObject({ state: "dispatching", dispatchConsumed: false });
      expect(budget?.reservedMicros).toBeGreaterThan(0);
      expect((await advanceStudioMediaJob(w.db, address, queued.id, runtime)).kind).toBe("finished");
      expect(w.sent).toHaveLength(1);
    } else {
      expect(operation).toMatchObject({ state: "not_submitted", dispatchConsumed: false });
      expect(budget?.reservedMicros).toBe(0);
      expect(w.sent).toHaveLength(0);
    }
  });

  test("a study request moved after permit consumption is refused before the provider send", async () => {
    const w = await world();
    await acceptShotPlan(w.db);
    await requestStoryboard(w.db, null);
    await advanceStudioStudyRequests(w.rt, address, null);
    const [queued] = await outstandingStudioActions(w.db, address);
    if (!queued) throw new Error("study was not queued");
    let moved = false;
    const db = wrapSimulatedMemoryDatabase(w.db, {
      get: <T>(path: string) => w.db.get<T>(path),
      listActions: (accountKey, productionId) => w.db.listActions(accountKey, productionId),
      transaction: async <T>(body: (tx: StateTransaction) => Promise<T>) => {
        let consumed = false;
        const result = await w.db.transaction((tx) => body({
          get: tx.get.bind(tx), create: tx.create.bind(tx), delete: tx.delete.bind(tx),
          set(path, value) {
            if (path.includes("/operations/") && value !== null && typeof value === "object" && "dispatchConsumed" in value && value.dispatchConsumed === true) consumed = true;
            tx.set(path, value);
          },
        }));
        if (consumed && !moved) {
          moved = true;
          await w.db.transaction(async (tx) => {
            const request = await readStudioStudyRequest(tx, address, "storyboard");
            if (!request) throw new Error("study request missing");
            tx.set(studioStudyRequestPath(address, "storyboard"), { ...request, state: "held" });
          });
        }
        return result;
      },
    });
    expect((await advanceStudioMediaJob(db, address, queued.id, { ...w.media, transport: wireTransport(w, async () => {}) })).kind).toBe("held");
    expect(moved).toBe(true);
    expect(w.sent).toHaveLength(0);
    expect((await readStudioMediaJob(w.db, address, queued.id)).outcome).toMatchObject({ outcome: "held", reason: "prohibition" });
  });

  test("a response to a superseded study is retained for cost without publishing a pointer", async () => {
    const w = await world();
    await acceptShotPlan(w.db);
    await requestStoryboard(w.db, null);
    await advanceStudioStudyRequests(w.rt, address, null);
    const [queued] = await outstandingStudioActions(w.db, address);
    if (!queued) throw new Error("study was not queued");
    const transport = wireTransport(w, async () => {
      await w.db.transaction(async (tx) => {
        const request = await readStudioStudyRequest(tx, address, "storyboard");
        if (!request) throw new Error("study request missing");
        tx.set(studioStudyRequestPath(address, "storyboard"), { ...request, state: "held" });
      });
    });
    expect((await advanceStudioMediaJob(w.db, address, queued.id, { ...w.media, transport })).kind).toBe("held");
    expect(w.sent).toHaveLength(1);
    expect(await readStudioArtifact(w.db, { ...address, artifactId: "board-study/SH01" })).toBeNull();
    const job = await readStudioMediaJob(w.db, address, queued.id);
    const operation = await w.db.get<ProviderOperation>(hostedOperationPath(address.accountId, job.operationId!));
    expect(operation).toMatchObject({ state: "result_ready", dispatchConsumed: true });
    expect(operation?.resultDigest).toMatch(/^sha256:/);
    expect((await advanceStudioMediaJob(w.db, address, queued.id, { ...w.media, transport })).kind).toBe("nothing");
    expect(w.sent).toHaveLength(1);
  });
  test("a submitted study polls its acknowledged job after the request moves and keeps the result for cost", async () => {
    // Atlas returns a pollable job. The fal still route returns its image in the submit response.
    const w = await world(false, { ...falImage, provider: "atlasCloud", model: "atlas:black-forest-labs/flux-dev" });
    await acceptShotPlan(w.db);
    await requestStoryboard(w.db, null);
    await advanceStudioStudyRequests(w.rt, address, null);
    const [queued] = await outstandingStudioActions(w.db, address);
    if (!queued) throw new Error("study was not queued");
    const polls: string[] = [];
    const transport: StudioMediaTransport = {
      async prepare(request) {
        return { operationClass: request.operationClass, transport: { endpointId: "atlas.image", url: "https://api.atlascloud.ai/api/v1/model/generateImage", method: "POST", bodyDigest: operationInputDigest({}) }, handle: request };
      },
      async send(prepared) {
        await paidFetch(prepared.transport.endpointId, prepared.transport.url, { method: "POST", body: "{}" }, async () => {
          w.sent.push(prepared.handle as StudioMediaRequest);
          return new Response("{}", { status: 200 });
        });
        return { providerJobId: "acknowledged-job", pending: true };
      },
      async poll(context) {
        polls.push(context.providerJobId);
        return { state: "result", bytes: syntheticPng(320, 180), mediaType: "image/png", evidence: null };
      },
    };
    expect((await advanceStudioMediaJob(w.db, address, queued.id, { ...w.media, transport })).kind).toBe("sent");
    await w.db.transaction(async (tx) => {
      const request = await readStudioStudyRequest(tx, address, "storyboard");
      if (!request) throw new Error("study request missing");
      tx.set(studioStudyRequestPath(address, "storyboard"), { ...request, state: "held" });
    });
    expect((await advanceStudioMediaJob(w.db, address, queued.id, { ...w.media, transport })).kind).toBe("held");
    expect(polls).toEqual(["acknowledged-job"]);
    expect(w.sent).toHaveLength(1);
    expect(await readStudioArtifact(w.db, { ...address, artifactId: "board-study/SH01" })).toBeNull();
    const job = await readStudioMediaJob(w.db, address, queued.id);
    expect(await w.db.get<ProviderOperation>(hostedOperationPath(address.accountId, job.operationId!))).toMatchObject({
      state: "result_ready", providerJobId: "acknowledged-job",
    });
  });

  test("a published study closes from its receipt after a crash even if the request moves", async () => {
    const w = await world();
    await acceptShotPlan(w.db);
    await requestStoryboard(w.db, null);
    await advanceStudioStudyRequests(w.rt, address, null);
    const [queued] = await outstandingStudioActions(w.db, address);
    if (!queued) throw new Error("study was not queued");
    let interrupted = false;
    const db = wrapSimulatedMemoryDatabase(w.db, {
      get: <T>(path: string) => w.db.get<T>(path),
      listActions: (accountKey, productionId) => w.db.listActions(accountKey, productionId),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => w.db.transaction((tx) => body({
        get: tx.get.bind(tx), create: tx.create.bind(tx), delete: tx.delete.bind(tx),
        set(path, value) {
          if (!interrupted && path.includes("/operations/") && value !== null && typeof value === "object" && "state" in value && value.state === "result_ready") {
            interrupted = true;
            throw new Error("interrupted after publication");
          }
          tx.set(path, value);
        },
      })),
    });
    const transport = wireTransport(w, async () => {});
    await expect(advanceStudioMediaJob(db, address, queued.id, { ...w.media, transport })).rejects.toThrow("interrupted after publication");
    const published = await readStudioArtifact(w.db, { ...address, artifactId: "board-study/SH01" });
    if (!published) throw new Error("study was not published before interruption");
    await w.db.transaction(async (tx) => {
      const request = await readStudioStudyRequest(tx, address, "storyboard");
      if (!request) throw new Error("study request missing");
      tx.set(studioStudyRequestPath(address, "storyboard"), { ...request, state: "held" });
    });
    expect((await advanceStudioMediaJob(w.db, address, queued.id, { ...w.media, transport })).kind).toBe("finished");
    expect((await readStudioMediaJob(w.db, address, queued.id)).outcome).toMatchObject({ outcome: "result", revision: published.revision.revision, digest: published.revision.digest });
    expect(w.sent).toHaveLength(1);
  });


  test.each(["make_again", "send_back"] as const)("%s refuses a sketch above its confirmed item maximum despite sibling headroom", async (source) => {
    const w = await world(true);
    const fixture = await pricedSketchAdmission(w, source);
    const productionBefore = await w.db.get(productionBudgetPath(address.accountId, address.productionId));
    const runtime = await quoteSketchAt(w, fixture.item.maximumMicros! + 1);
    expect((await advanceStudioMediaJob(w.db, address, fixture.actionId, runtime)).kind).toBe("held");
    expect((await readStudioMediaJob(w.db, address, fixture.actionId)).outcome).toMatchObject({ outcome: "held", reason: "spend_refused" });
    expect(await w.db.get(hostedOperationPath(address.accountId, fixture.operationId))).toBeNull();
    expect(await w.db.get(reservationPath(address.accountId, fixture.operationId))).toBeNull();
    expect(await readStudioCallBudget(w.db, address, fixture.budgetId)).toEqual(fixture.budget);
    expect(await w.db.get(productionBudgetPath(address.accountId, address.productionId))).toEqual(productionBefore);
    expect(w.sent).toHaveLength(0);
  });

  test.each(["make_again", "send_back"] as const)("%s admits a sketch priced exactly at its confirmed item maximum", async (source) => {
    const w = await world(true);
    const fixture = await pricedSketchAdmission(w, source);
    const runtime = await quoteSketchAt(w, fixture.item.maximumMicros!);
    expect((await advanceStudioMediaJob(w.db, address, fixture.actionId, runtime)).kind).toBe("finished");
    expect((await readStudioMediaJob(w.db, address, fixture.actionId)).outcome?.outcome).toBe("result");
    expect(w.sent).toHaveLength(1);
  });

  test.each([
    ["make_again", "quantity", 2], ["make_again", "attempts", 2], ["make_again", "maximumMicros", null],
    ["send_back", "quantity", 2], ["send_back", "attempts", 2], ["send_back", "maximumMicros", null],
  ] as const)("%s refuses an ambiguous sketch price with %s=%s", async (source, field, value) => {
    const w = await world(true);
    const fixture = await pricedSketchAdmission(w, source);
    const items = fixture.budget.items!.map((item) => item === fixture.item ? { ...item, [field]: value } : item);
    await w.db.transaction(async (tx) => tx.set(studioCallBudgetPath(address, fixture.budgetId), { ...fixture.budget, items }));
    const changed = await readStudioCallBudget(w.db, address, fixture.budgetId);
    const productionBefore = await w.db.get(productionBudgetPath(address.accountId, address.productionId));
    expect((await advanceStudioMediaJob(w.db, address, fixture.actionId, w.media)).kind).toBe("held");
    expect((await readStudioMediaJob(w.db, address, fixture.actionId)).outcome).toMatchObject({ outcome: "held", reason: "prohibition" });
    expect(await w.db.get(hostedOperationPath(address.accountId, fixture.operationId))).toBeNull();
    expect(await w.db.get(reservationPath(address.accountId, fixture.operationId))).toBeNull();
    expect(await readStudioCallBudget(w.db, address, fixture.budgetId)).toEqual(changed);
    expect(await w.db.get(productionBudgetPath(address.accountId, address.productionId))).toEqual(productionBefore);
    expect(w.sent).toHaveLength(0);
  });
  test("a signed Board rejection spends its quoted work, never the earlier Shot list budget", async () => {
    const w = await world(true);
    const rejection = await pricedBoardRejection(w);
    const plan = await planStudioStudies(w.rt, address, "storyboard", { preview: true });
    if (plan.kind !== "jobs") throw new Error("replacement studies missing");
    await expect(enqueueStudioMediaJob(w.db, address, plan.jobs[0]!.input, {
      spendBudgetId: studioCallBudgetId("stage_call", rejection.callId), expectedWorkEpoch: null,
    })).rejects.toThrow();
    expect(await outstandingStudioActions(w.db, address)).toEqual([]);
    await advanceStudioStudyRequests(w.rt, address, null);
    const [queued] = await outstandingStudioActions(w.db, address);
    if (!queued) throw new Error("priced study was not queued");
    expect(queued.spendBudgetId).toBe(rejection.budgetId);
    expect(await readStudioCallBudget(w.db, address, rejection.budgetId)).toMatchObject({
      ceilingMicros: rejection.quote.ceiling, boardStudies: rejection.quote.boardStudies,
    });
    const payload = queued.payload as unknown as StudioMediaActionPayload;
    const quoted = rejection.quote.boardStudies!.find((item) => item.artifactId === payload.result.artifactId);
    expect(payload.studyAuthorization?.request?.workDigest).toBe(quoted?.workDigest);
    expect((await advanceStudioMediaJob(w.db, address, queued.id, { ...w.media, transport: wireTransport(w, async () => {}) })).kind).toBe("finished");
    expect(w.sent).toHaveLength(1);
    const budget = await readStudioCallBudget(w.db, address, rejection.budgetId);
    expect(budget!.committedMicros).toBeGreaterThan(0);
    expect(budget!.committedMicros).toBeLessThanOrEqual(rejection.quote.ceiling as number);
  });

  test("a signed Board rejection with no decision price starts no study", async () => {
    const w = await world(true);
    const rejection = await pricedBoardRejection(w, false);
    await advanceStudioStudyRequests(w.rt, address, null);
    expect(await readStudioCallBudget(w.db, address, rejection.budgetId)).toBeNull();
    expect(await outstandingStudioActions(w.db, address)).toEqual([]);
    expect(w.sent).toHaveLength(0);
  });

  test("a held Board request cannot spend by omitting its study authorization", async () => {
    const w = await world(true);
    const rejection = await pricedBoardRejection(w);
    const plan = await planStudioStudies(w.rt, address, "storyboard", { preview: true });
    if (plan.kind !== "jobs") throw new Error("replacement studies missing");
    const { studyAuthorization: _omitted, ...unbound } = plan.jobs[0]!.input;
    await w.db.transaction(async (tx) => {
      const request = await readStudioStudyRequest(tx, address, "storyboard");
      if (!request) throw new Error("study request missing");
      tx.set(studioStudyRequestPath(address, "storyboard"), { ...request, state: "held" });
    });
    await expect(enqueueStudioMediaJob(w.db, address, unbound, { spendBudgetId: rejection.budgetId, expectedWorkEpoch: null }))
      .rejects.toThrow("storyboard rejection requires its recorded shot-plan acceptance");
    expect(await outstandingStudioActions(w.db, address)).toEqual([]);
    expect(w.sent).toHaveLength(0);
  });

  test("a Board budget missing the next shot refuses the replacement before enqueue", async () => {
    const w = await world(true);
    const rejection = await pricedBoardRejection(w);
    const budget = await readStudioCallBudget(w.db, address, rejection.budgetId);
    if (!budget?.boardStudies?.length) throw new Error("quoted studies missing");
    await w.db.transaction(async (tx) => {
      tx.set(`${hostedProductionPath(address.accountId, address.productionId)}/callBudgets/${rejection.budgetId.replace(":", "-")}`, {
        ...budget, boardStudies: budget.boardStudies!.slice(1),
      });
    });
    await advanceStudioStudyRequests(w.rt, address, null);
    expect((await readStudioStudyRequest(w.db, address, "storyboard"))?.priceNeeded).toBe(true);
    expect(await outstandingStudioActions(w.db, address)).toEqual([]);
    expect(w.sent).toHaveLength(0);
  });

  test("a changed Board note refuses the queued replacement before reserving", async () => {
    const w = await world(true);
    const rejection = await pricedBoardRejection(w);
    await advanceStudioStudyRequests(w.rt, address, null);
    const [queued] = await outstandingStudioActions(w.db, address);
    if (!queued) throw new Error("priced study was not queued");
    await w.db.transaction(async (tx) => {
      const path = studioStageNotePath(address, "storyboard", rejection.noteId);
      const note = await tx.get<Record<string, unknown>>(path);
      if (!note) throw new Error("Board note missing");
      tx.set(path, { ...note, body: "Change the framing instead." });
    });
    expect((await advanceStudioMediaJob(w.db, address, queued.id, { ...w.media, transport: wireTransport(w, async () => {}) })).kind).toBe("held");
    expect(w.sent).toHaveLength(0);
    expect((await readStudioCallBudget(w.db, address, rejection.budgetId))?.committedMicros).toBe(0);
  });

  test("a superseded Board decision refuses its queued replacement", async () => {
    const w = await world(true);
    const rejection = await pricedBoardRejection(w);
    await advanceStudioStudyRequests(w.rt, address, null);
    const [queued] = await outstandingStudioActions(w.db, address);
    if (!queued) throw new Error("priced study was not queued");
    const production = await w.db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
    if (!production) throw new Error("production missing");
    await openStudioReviewVersion(w.db, address, {
      stage: "board", subject: { kind: "production" }, binding: rejection.binding,
      eligibleReviewersByRole: { owner: [person] }, viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: production.revision,
    }, { clock: w.clock });
    expect((await advanceStudioMediaJob(w.db, address, queued.id, { ...w.media, transport: wireTransport(w, async () => {}) })).kind).toBe("held");
    expect(w.sent).toHaveLength(0);
    expect((await readStudioCallBudget(w.db, address, rejection.budgetId))?.committedMicros).toBe(0);
  });
});
