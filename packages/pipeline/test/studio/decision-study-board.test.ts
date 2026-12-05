import { queueMakeAgain } from "../../src/hosted/studio/agent-work.ts";
import { STUDIO_STUDY_PRICE_LINE } from "../../src/hosted/studio/study-price.ts";
import { setAgentExecutor } from "../../src/hosted/studio/agent-executor.ts";
import { readAgentWork, readAgentWorkIndex } from "../../src/hosted/studio/agent-records.ts";
import { ACCEPT_UPLOADS, ACCEPT_WRITING_COMMITS } from "./fixtures/decision-study-board-accept-writes.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { readStudioCallBudget, studioActionBudgetId, STUDIO_CALL_BUDGET_FORMAT, studioCallBudgetId, studioCallBudgetPath, studioStudyBudgetId } from "../../src/hosted/studio/call-budget.ts";
import { hostedAccountKey } from "../../src/hosted/production-state.ts";
import { productionBudgetPath, type Budget } from "../../src/hosted/budget-state.ts";
import { STUDIO_MEDIA_ACTION_KIND } from "../../src/hosted/studio/kind.ts";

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
import { hostedActionPath, hostedProductionPath, type Action, type Json, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { studioDigest, studioSubjectKey, type StudioMediaTransport, type StudioPerson, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { deriveStudioBoard } from "../../src/hosted/studio/board.ts";
import { readStudioBoardIndex, studioBoardIndexPath } from "../../src/hosted/studio/board-index-record.ts";
import { ensureStudioIndexEntry } from "../../src/hosted/studio/commission.ts";
import { deliverStudioJournalAct } from "../../src/hosted/studio/act-journal.ts";
import { readStudioActJournal } from "../../src/hosted/studio/act-journal-store.ts";
import { afterStudioAct } from "../../src/hosted/studio/after-act.ts";
import { STUDIO_CHANGE_SEND_READINESS_FORMAT, studioChangeSendReadinessPath } from "../../src/hosted/studio/change-send-index.ts";
import { studioStageCall } from "../../src/hosted/studio/front-door.ts";
import { planStudioStudies, type StudioStudyJobPlan } from "../../src/hosted/studio/intent-generation.ts";
import type { StudioCompileDocument } from "../../src/hosted/studio/plan-compile.ts";
import { createStudioMediaStore } from "../../src/hosted/studio/media-store.ts";
import { advanceStudioMediaJob, studioMediaJobIdentity, type StudioMediaRuntime } from "../../src/hosted/studio/media-jobs.ts";
import { archiveStudioProduction, restoreStudioProduction } from "../../src/hosted/studio/production-archive.ts";
import { readStudioResumeView, resumeStudioProduction } from "../../src/hosted/studio/production-resume.ts";
import { commissionStudioProduction, readStudioPolicy } from "../../src/hosted/studio/production.ts";
import { placeStudioProduction } from "../../src/hosted/studio/projects.ts";
import { openStudioReviewVersion, prepareStudioDecision, recordStudioDecision, studioLiveFence } from "../../src/hosted/studio/review.ts";
import { readStudioWorkFence } from "../../src/hosted/studio/resume-hold.ts";
import { readStudioStageCallView, type StudioStageViewOptions, readStudioStageView } from "../../src/hosted/studio/stage-view.ts";
import { advanceStudioStudyPass } from "../../src/hosted/studio/study-work.ts";
import { readStudioStudyRequest, studioStudyRequestPath } from "../../src/hosted/studio/study-request.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { fundedCallBudget } from "./funding.ts";
import { withSimulatedHoldWriterCutover, wrapSimulatedMemoryDatabase } from "./fixtures/hold-cutover-simulation.ts";
import { runtimeOver } from "./fixtures/change-harness.ts";
import { F3_ACCOUNT_ID, F3_PRODUCTION_ID, f3Documents, f3Policy, f3Release } from "./fixtures/produce-production.ts";

// Controls for the board index of a storyboard study that a decision starts. The board index is the storyboard's own index
// of studies, written by deriveStudioBoard. "Start" is the study's first pass. Expected results on 77b7954 (the PR head
// before the refinement): (a) fails, because the board exists right after the decision; (b), (c), (d) and the planner
// control pass. On 4f238f0fa (the refinement) all five pass. Helpers are copied from owner-direct-hold.test.ts,
// study-work-liveness.test.ts and approver-rejection-hold.test.ts.

const address = { accountId: F3_ACCOUNT_ID, productionId: F3_PRODUCTION_ID };
const person = { kind: "person", accountId: address.accountId } as const;
const OWNER: StudioPerson = { kind: "person", accountId: address.accountId };
const board = { kind: "production" } as const;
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
/** The fake quote's maximumMicroUsd, which each study reserves against the production budget when it starts. */
const RESERVED_PER_STUDY_MICROS = 100;
/** A fixed clock, so write paths and digests are the same on every run and on every checkout. */
const NOW = Date.parse("2026-11-16T12:00:00.000Z");
const INJECTED = "injected crash after the study's board derive";
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

interface World {
  readonly db: MemoryStateDatabase;
  readonly rt: StudioRuntime;
  readonly media: StudioMediaRuntime;
  readonly sent: unknown[];
  readonly uploads: string[];
  readonly clock: () => number;
}

/** The constraints document with one production-level generated-imagery prohibition, which makes every shot text-only. */
function withTextOnly(doc: StudioCompileDocument): StudioCompileDocument {
  if (doc.artifactId !== "constraints") return doc;
  const content = doc.content;
  if (content === null || typeof content !== "object" || Array.isArray(content) || !Array.isArray(content.prohibitions)) throw new Error("the constraints document has no prohibitions array");
  return { ...doc, content: { ...content, prohibitions: [...content.prohibitions, { kind: "generated_imagery", detail: "Generated imagery is prohibited in this production." }] } };
}

/** The F3 production with its shot contracts, board-study caps, a fake image route, and a counting transport. */
async function world(setup: { readonly textOnly?: boolean } = {}): Promise<World> {
  const db = new MemoryStateDatabase();
  const now = NOW;
  const clock = () => now;
  const classRouting = defaultClassRoutingRecords({ productionId: address.productionId, catalog: catalog.entries }).records;
  await commissionStudioProduction(db, { ...address, budgetLimitMicros: 100_000, policy: f3Policy(OWNER), classRouting }, { clock });
  await ensureStudioIndexEntry(db, address.accountId, address.productionId, new Date(now).toISOString());
  await placeStudioProduction(db, address, person, { client: { projectId: "own" }, part: null }, null, { clock });
  for (const doc of f3Documents()) {
    const document = setup.textOnly === true ? withTextOnly(doc) : doc;
    await writeStudioArtifact(db, { ...address, artifactId: document.artifactId, type: document.type, baseRevision: null, content: document.content, author: person, origin: "human_edit", summary: "Test production", lineage: { from: "seed" } }, { clock });
  }
  await db.transaction(async (tx) => {
    tx.create(studioChangeSendReadinessPath(address), { format: STUDIO_CHANGE_SEND_READINESS_FORMAT, sourceRevision: "a".repeat(40), verifiedAt: new Date(now).toISOString(), coverage: { changeSends: true, reviewMedia: true }, evidence: { kind: "post_cutover_create", writerDrain: "decision-study-board-fixture" } });
  });
  await db.transaction(async (tx) => {
    tx.create(studioTitlePath(address.accountId, address.productionId), { format: STUDIO_TITLE_FORMAT, title: "Decision study board controls" });
    tx.create(operationClassSettingsPath(address.accountId), { schemaVersion: 1, revision: 1, classes: { "board-study": { maxOperationMicroUsd: 1000 }, "poc-study": { maxOperationMicroUsd: 1000 } } });
    tx.create(`providerCredentials/${hostedCredentialDocumentId(address.accountId, "fal")}`, { schema: 1, revision: 1, state: "active" });
  });
  const dir = await mkdtemp(join(tmpdir(), "decision-study-board-"));
  dirs.push(dir);
  const driver = new MemoryGcsStorageDriver();
  const uploads: string[] = [];
  const upload = driver.upload.bind(driver);
  driver.upload = async (bucket, objectPath, data, uploadOptions) => {
    uploads.push(`${bucket}/${objectPath}`);
    return upload(bucket, objectPath, data, uploadOptions);
  };
  const store = createStudioMediaStore({ db, bucket: "decision-study-board", driver, cacheDir: dir, probe: async () => { throw new Error("images need no probe"); } });
  const sent: unknown[] = [];
  const transport: StudioMediaTransport = {
    async prepare(request) {
      if (!("kind" in request)) throw new Error("expected media request");
      const route = studioRouteFor(request.provider, request.operationClass);
      if (!route) throw new Error("missing fake route");
      return { operationClass: request.operationClass, transport: { endpointId: route.endpointId, url: "https://vendor.test.invalid/submit", method: "POST", bodyDigest: operationInputDigest(request as unknown as Json) }, handle: request };
    },
    async send(prepared) {
      sent.push(prepared.handle);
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
  return { db, rt, media, sent, uploads, clock };
}

/** A database view that records each commit's document writes, grouped by commit. */
function recording(db: MemoryStateDatabase): { readonly db: StateDatabase; readonly transactions: string[][] } {
  const transactions: string[][] = [];
  return {
    transactions,
    db: wrapSimulatedMemoryDatabase(db, {
      get: <T>(path: string) => db.get<T>(path),
      listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction<T>((tx) => {
        const own: string[] = [];
        transactions.push(own);
        return body({
          get: <V>(path: string) => tx.get<V>(path),
          create: (path, value) => { own.push(`create ${path}`); tx.create(path, value); },
          set: (path, value) => { own.push(`set ${path}`); tx.set(path, value); },
          delete: (path) => { own.push(`delete ${path}`); tx.delete(path); },
        });
      }),
    }),
  };
}

/** A database view whose first commit that completes the storyboard request throws before it writes anything. */
function crashingAtCompletion(db: MemoryStateDatabase): { readonly db: StateDatabase; readonly crashed: () => boolean } {
  let crashed = false;
  const requestPath = studioStudyRequestPath(address, "storyboard");
  return {
    crashed: () => crashed,
    db: wrapSimulatedMemoryDatabase(db, {
      get: <T>(path: string) => db.get<T>(path),
      listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction<T>((tx) => body({
        get: <V>(path: string) => tx.get<V>(path),
        create: (path, value) => tx.create(path, value),
        set: (path, value) => {
          const completesRequest = value !== null && typeof value === "object" && !Array.isArray(value) && "state" in value && value.state === "complete";
          if (!crashed && path === requestPath && completesRequest) {
            crashed = true;
            throw new Error(INJECTED);
          }
          tx.set(path, value);
        },
        delete: (path) => tx.delete(path),
      })),
    }),
  };
}

function callIdOf(value: unknown): string {
  if (value !== null && typeof value === "object" && "callId" in value && typeof value.callId === "string") return value.callId;
  throw new Error("the accept returned no call id");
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

/** The owner's shot-plan accept with the study path off, so the shot plan is accepted and no storyboard study is written. */
async function acceptShotPlanWithoutStudy(w: World): Promise<void> {
  const rt: StudioRuntime = { ...w.rt };
  delete rt.media;
  // Read with the runtime that makes the call: the stage's price depends on whether it has media to make a study with.
  const shotPlan = await readStudioStageCallView(rt, address, person, "shot-plan", options);
  await studioStageCall(rt, address, { person, stageId: "shot-plan", call: "accept", viewDigest: shotPlan.viewDigest }, options);
}

/** The study jobs the accepted shot plan needs now, planned from the live state. */
async function plannedJobs(w: World): Promise<readonly StudioStudyJobPlan[]> {
  const plan = await planStudioStudies(w.rt, address, "storyboard");
  if (plan.kind !== "jobs") throw new Error(`expected study jobs, got ${plan.kind}${plan.kind === "waiting" ? `: ${plan.reason}` : ""}`);
  return plan.jobs;
}

/**
 * The owner's rejection of the storyboard board, recorded through the review functions. The bindings are the version's own,
 * so the live check passes, as in approver-rejection-hold.test.ts. Returns the decision id.
 */
async function rejectStoryboard(w: World, db: StateDatabase): Promise<string> {
  const production = await w.db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  const binding = {
    artifactDigest: studioDigest("storyboard artifact"), inputDigest: studioDigest("storyboard input"), rubricDigest: studioDigest("storyboard rubric"),
    configDigest: studioDigest("storyboard config"), controlDigest: studioDigest("storyboard control"), implementationDigest: studioDigest("storyboard implementation"),
  };
  const version = await openStudioReviewVersion(db, address, {
    stage: "board", subject: board, binding, eligibleReviewersByRole: { owner: [OWNER] }, viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: production!.revision,
  }, { clock: w.clock });
  const prepared = await prepareStudioDecision(db, address, { actor: OWNER, version: version.version, decision: { value: "reject", reason: "Change the board." } }, { clock: w.clock });
  const policy = await readStudioPolicy(db, address);
  const live = { artifactFence: await studioLiveFence(db, address, policy.version), bindings: { [studioSubjectKey("board", board)]: binding } };
  const decisions = await recordStudioDecision(db, address, { actor: OWNER, challengeId: prepared.challengeId, response: {} }, {
    clock: w.clock, live, verifier: { verify: async () => ({ credentialId: "credential-owner" }) },
  });
  // The front door records the price the rejection was confirmed at with the decision; this lower-level path records it itself.
  const budget = fundedCallBudget(address, studioCallBudgetId("decision", prepared.challengeId), 100_000);
  await db.transaction(async (tx) => { tx.create(budget.path, budget.value); });
  expect(decisions).toHaveLength(1);
  return decisions[0]!.id;
}

/** The after-act step for the decision's journal entry, delivered as the front door delivers it. */
async function deliverDecisionAct(w: World, epoch: string | null, db: StateDatabase = w.db): Promise<void> {
  const journal = await readStudioActJournal(w.db, address);
  const decisions = Object.values(journal?.entries ?? {}).filter((item) => item.act.kind === "decision");
  expect(decisions).toHaveLength(1);
  const rt: StudioRuntime = { ...w.rt, db };
  await deliverStudioJournalAct(rt, address, decisions[0]!, epoch);
}

/** Runs one enqueued study job to its result, then delivers that result's after-act step, as the sweep does. */
async function completeJob(w: World, actionId: string, epoch: string | null): Promise<void> {
  for (let step = 0; step < 8; step++) {
    if ((await w.db.get<Action>(hostedActionPath(address.accountId, actionId)))?.status === "succeeded") break;
    await advanceStudioMediaJob(w.db, address, actionId, { ...w.media, claimDeadlineMs: w.clock() + 60_000, expectedWorkEpoch: epoch });
  }
  expect((await w.db.get<Action>(hostedActionPath(address.accountId, actionId)))?.status).toBe("succeeded");
  const rt: StudioRuntime = { ...w.rt, db: w.db };
  await afterStudioAct(rt, address, { kind: "action_finished", actionId }, epoch);
}

/** The board artifact's pointer and revision, or null when no board has been derived. */
async function boardOf(db: StateDatabase) {
  return readStudioArtifact(db, { ...address, artifactId: "board" });
}

describe("decision-started storyboard study: when the board index appears", () => {
  test("(a) first job: no board exists until a job result is applied; then exactly revision 1, naming the new study", async () => {
    const w = await world();
    const epoch = await heldAndResumed(w);
    await acceptShotPlanWithoutStudy(w);
    const jobs = await plannedJobs(w);
    const firstArtifact = jobs[0]!.input.result.artifactId;
    const shotId = firstArtifact.slice("board-study/".length);
    const recorded = recording(w.db);
    await rejectStoryboard(w, recorded.db);
    await deliverDecisionAct(w, epoch, recorded.db);

    // Right after the decision and its after-act: the study has started and is waiting for a job result.
    expect(await boardOf(w.db)).toBeNull();
    expect(await w.db.get(studioBoardIndexPath(address, 1))).toBeNull();
    const request = await readStudioStudyRequest(w.db, address, "storyboard");
    expect(request).toMatchObject({ trigger: expect.stringMatching(/^decision:/), state: "active", authorizedEpoch: epoch });
    expect(request?.releaseHoldId).toBeUndefined();
    const actionId = request?.lastActionId;
    expect(actionId).toBe((await studioMediaJobIdentity(w.db, address, jobs[0]!.input)).actionId);

    // After the first job's result and the next pass: exactly one board revision, and the index names the new study.
    await completeJob(w, actionId!, epoch);
    const derived = await boardOf(w.db);
    expect(derived?.pointer.revision).toBe(1);
    expect(await w.db.get(studioBoardIndexPath(address, 1))).not.toBeNull();
    expect(await w.db.get(studioBoardIndexPath(address, 2))).toBeNull();
    const index = await readStudioBoardIndex(w.db, address, 1, derived!.pointer.digest);
    const study = await readStudioArtifact(w.db, { ...address, artifactId: firstArtifact });
    expect(study?.pointer.revision).toBe(1);
    expect(index?.entries.find((item) => item.shotId === shotId)?.study).toMatchObject({ artifactId: firstArtifact, revision: 1, digest: study?.pointer.digest });
  });

  test("(b) complete without jobs: the board is derived once, in the decision's own request", async () => {
    const w = await world({ textOnly: true });
    const epoch = await heldAndResumed(w);
    await acceptShotPlanWithoutStudy(w);
    expect(await planStudioStudies(w.rt, address, "storyboard")).toEqual({ kind: "complete" });
    const recorded = recording(w.db);
    await rejectStoryboard(w, recorded.db);
    await deliverDecisionAct(w, epoch, recorded.db);

    const request = await readStudioStudyRequest(w.db, address, "storyboard");
    expect(request).toMatchObject({ state: "complete", authorizedEpoch: epoch });
    const derived = await boardOf(w.db);
    expect(derived?.pointer.revision).toBe(1);
    expect(await w.db.get(studioBoardIndexPath(address, 1))).not.toBeNull();
    expect(await w.db.get(studioBoardIndexPath(address, 2))).toBeNull();
    const index = await readStudioBoardIndex(w.db, address, 1, derived!.pointer.digest);
    expect(index?.entries.every((item) => item.textOnly && item.study === null)).toBe(true);
    expect(w.sent).toHaveLength(0);
  });

  test("(c) owner accept: the board is derived at start, before any job, with the write set the PR head writes", async () => {
    const w = await world();
    const epoch = await heldAndResumed(w);
    const shotPlan = await readStudioStageCallView(w.rt, address, person, "shot-plan", options);
    if (shotPlan.startsDigest === undefined) throw new Error("the shot plan did not show its study price");
    const recorded = recording(w.db);
    const uploadsBefore = w.uploads.length;
    const rt: StudioRuntime = { ...w.rt, db: recorded.db };
    const callId = callIdOf(await studioStageCall(rt, address, { person, stageId: "shot-plan", call: "accept", viewDigest: shotPlan.viewDigest, startsDigest: shotPlan.startsDigest }, options));

    const request = await readStudioStudyRequest(w.db, address, "storyboard");
    expect(request).toMatchObject({ trigger: `call:${callId}`, callStageId: "shot-plan", state: "active", authorizedEpoch: epoch });
    expect((await boardOf(w.db))?.pointer.revision).toBe(1);
    expect(await w.db.get(studioBoardIndexPath(address, 1))).not.toBeNull();
    expect(await w.db.get(studioBoardIndexPath(address, 2))).toBeNull();

    // The stage call id, and the study unit and action ids derived from it, are random per run: they are normalized to placeholders.
    const normalized = recorded.transactions.map((commit) => commit.map((path) => path.replace(/call_[0-9a-f]+/g, "call_<id>").replace(/actions\/[A-Za-z0-9_-]+/g, "actions/<id>")));
    // Read-only transactions are not pinned. Before the act-journal write, the #281 claim gate adds four empty transactions (105
    // against origin/main's 101) and two environment preparations (4 against 2), one per pin that finds a queued read.
    expect(normalized.filter((commit) => commit.length > 0)).toEqual(ACCEPT_WRITING_COMMITS);
    expect(w.uploads.slice(uploadsBefore)).toEqual(ACCEPT_UPLOADS);
  });

  test("(c2) the study an accept starts counts against the price the accept was confirmed at", async () => {
    const w = await world();
    const epoch = await heldAndResumed(w);
    const shotPlan = await readStudioStageCallView(w.rt, address, person, "shot-plan", options);
    const shown = shotPlan.startsCeilings?.accept ?? null;
    if (typeof shown !== "number") throw new Error("the shot list printed no price");
    const callId = callIdOf(await studioStageCall(w.rt, address, { person, stageId: "shot-plan", call: "accept", viewDigest: shotPlan.viewDigest, ...(shotPlan.startsDigest === undefined ? {} : { startsDigest: shotPlan.startsDigest }) }, options));
    // The call recorded the amount it showed, as the budget of the work it starts.
    const budgetId = studioCallBudgetId("stage_call", callId);
    expect(await readStudioCallBudget(w.db, address, budgetId)).toEqual({
      format: STUDIO_CALL_BUDGET_FORMAT, budgetId, ceilingMicros: shown, committedMicros: 0,
      allowance: [{ operationClass: "board-study", operations: 4, used: 0 }],
      items: ["SH01", "SH02", "SH03", "SH04"].map((shotId) => ({
        stageId: "storyboard", operationClass: "board-study", subject: `board-study/${shotId}`,
        quantity: 1, attempts: 1, state: "priced", maximumMicros: 1000,
      })),
    });
    // The study it queues names that budget.
    await advanceStudioStudyPass(w.rt, address, epoch);
    const actions = (await w.db.listActions(hostedAccountKey(address.accountId), address.productionId)).filter((action) => action.kind === STUDIO_MEDIA_ACTION_KIND);
    expect(actions.length).toBeGreaterThan(0);
    for (const action of actions) expect(action.spendBudgetId).toBe(budgetId);
    // Running it counts its reservation against the budget.
    const first = actions[0]!;
    await completeJob(w, first.id, epoch);
    const counted = await readStudioCallBudget(w.db, address, budgetId);
    expect(counted?.committedMicros).toBeGreaterThan(0);
    expect(counted!.committedMicros).toBeLessThanOrEqual(shown);
  });

  for (const priced of [true, false]) test(`(c4) the review of a proof-of-concept study made by ${priced ? "a priced" : "an unpriced"} action draws on ${priced ? "that action's budget, not the call the accepted inputs were rooted in" : "no budget, and is not charged to another call"}`, async () => {
    const w = await world();
    const epoch = await heldAndResumed(w);
    await writeStudioArtifact(w.db, { ...address, artifactId: "premise", type: "premise", baseRevision: null, content: { schemaVersion: 1, statement: "A room changes as the day passes." }, author: person, origin: "human_edit", summary: "Premise", lineage: { from: "human_input" } });
    await writeStudioArtifact(w.db, { ...address, artifactId: "directions", type: "directions", baseRevision: null, content: { schemaVersion: 1, chosen: "warm", alternatives: { warm: { text: "Warm light across a quiet room." }, cold: { text: "Blue light." } } }, author: person, origin: "human_edit", summary: "Directions", lineage: { from: "human_input" } });
    const shotPlan = await readStudioStageCallView(w.rt, address, person, "shot-plan", options);
    await studioStageCall(w.rt, address, { person, stageId: "shot-plan", call: "accept", viewDigest: shotPlan.viewDigest, ...(shotPlan.startsDigest === undefined ? {} : { startsDigest: shotPlan.startsDigest }) }, options);
    const directions = await readStudioStageCallView(w.rt, address, person, "directions", options);
    const callId = callIdOf(await studioStageCall(w.rt, address, { person, stageId: "directions", call: "accept", viewDigest: directions.viewDigest, ...(directions.startsDigest === undefined ? {} : { startsDigest: directions.startsDigest }) }, options));
    const rooted = studioCallBudgetId("stage_call", callId);
    const other = studioCallBudgetId("stage_call", "call_that_made_the_study");
    const otherBudget = fundedCallBudget(address, other, 100_000);
    await w.db.transaction(async (tx) => { tx.set(otherBudget.path, otherBudget.value); });
    await setAgentExecutor(w.rt, address, { person, executor: "studio", expectedRevision: 0 });
    for (let round = 0; round < 12; round++) {
      await advanceStudioStudyPass(w.rt, address, epoch);
      const pending = (await w.db.listActions(hostedAccountKey(address.accountId), address.productionId)).filter((item) => item.kind === STUDIO_MEDIA_ACTION_KIND && item.status !== "succeeded");
      if (pending.length === 0) break;
      const actionId = pending[0]!.id;
      // All new media runs under a finite owner-confirmed budget (spec C1).
      await w.db.transaction(async (tx) => { tx.set(hostedActionPath(address.accountId, actionId), { ...pending[0]!, spendBudgetId: other }); });
      for (let step = 0; step < 8 && (await w.db.get<Action>(hostedActionPath(address.accountId, actionId)))?.status !== "succeeded"; step++) {
        await advanceStudioMediaJob(w.db, address, actionId, { ...w.media, claimDeadlineMs: w.clock() + 60_000, expectedWorkEpoch: epoch });
      }
      expect((await w.db.get<Action>(hostedActionPath(address.accountId, actionId)))?.status).toBe("succeeded");
      if (!priced) await w.db.transaction(async (tx) => {
        // Model an operation made before the change, whose stored action named no call budget.
        const stored = await tx.get<Action>(hostedActionPath(address.accountId, actionId));
        if (!stored) throw new Error("completed study action missing");
        const { spendBudgetId: _removed, ...legacy } = stored;
        tx.set(hostedActionPath(address.accountId, actionId), legacy);
      });
      await afterStudioAct(w.rt, address, { kind: "action_finished", actionId }, epoch);
    }
    await advanceStudioStudyPass(w.rt, address, epoch);
    const index = await readAgentWorkIndex(w.db, address);
    const reads: (string | null)[] = [];
    for (const entry of index.open) {
      const work = await readAgentWork(w.db, address, entry.workId);
      if (work?.kind === "read" && work.subject?.kind === "revision" && work.subject.artifactId.startsWith("poc-study/")) {
        expect(work.startedBy.kind === "stage_call" && studioCallBudgetId("stage_call", work.startedBy.id)).toBe(rooted);
        reads.push(await studioActionBudgetId(w.db, address, { studioWorkId: work.workId }));
      }
    }
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((id) => id === (priced ? other : null))).toBe(true);
  });

  test("(c5) a study with no confirmed ceiling is not queued: the cap unset at the accept leaves no budget, setting it later does not start the study, and Make again on the held row prices and starts it", async () => {
    const w = await world();
    const epoch = await heldAndResumed(w);
    const settings = (classes: Record<string, { maxOperationMicroUsd: number }>, revision: number) => w.db.transaction(async (tx) => { tx.set(operationClassSettingsPath(address.accountId), { schemaVersion: 1, revision, classes }); });
    await settings({}, 2);
    const shotPlan = await readStudioStageCallView(w.rt, address, person, "shot-plan", options);
    expect(shotPlan.startsCeilings?.accept ?? null).toBeNull();
    const callId = callIdOf(await studioStageCall(w.rt, address, { person, stageId: "shot-plan", call: "accept", viewDigest: shotPlan.viewDigest }, options));
    // The accept held with nothing to confirm, so it recorded no budget.
    expect(await readStudioCallBudget(w.db, address, studioCallBudgetId("stage_call", callId))).toBeNull();
    const queued = async () => (await w.db.listActions(hostedAccountKey(address.accountId), address.productionId)).filter((item) => item.kind === STUDIO_MEDIA_ACTION_KIND);
    await advanceStudioStudyPass(w.rt, address, epoch);
    expect(await queued()).toEqual([]);
    const unpricedRow = await readStudioStageView(w.rt, address, person, "storyboard", options);
    expect(unpricedRow.status).toMatchObject({ stamp: "held", line: STUDIO_STUDY_PRICE_LINE });
    // The owner sets the cap afterwards: the study still waits for a price someone confirmed.
    await settings({ "board-study": { maxOperationMicroUsd: 1000 }, "poc-study": { maxOperationMicroUsd: 1000 } }, 3);
    await advanceStudioStudyPass(w.rt, address, epoch);
    expect(await queued()).toEqual([]);
    expect(await readStudioCallBudget(w.db, address, studioCallBudgetId("stage_call", callId))).toBeNull();
    // The held row says what to do, and doing it works: Make again prices the study at what it would be confirmed at now.
    const row = await readStudioStageView(w.rt, address, person, "storyboard", options);
    // A free follow-on held outside the applied release must not hide this active production's reprice.
    expect((await planStudioStudies(w.rt, address, "storyboard", { preview: true })).kind).toBe("jobs");
    expect(row.status).toMatchObject({ stamp: "held", line: "Make again starts the studies: at most $0.004 on your keys." });
    expect(row.call).toMatchObject({ kind: "waiting", line: row.status.line, retry: true });
    if (row.call.kind !== "waiting" || typeof row.call.priceDigest !== "string") throw new Error("held study has no price digest");
    const budgetId = studioStudyBudgetId("storyboard", `call:${callId}`);
    await expect(queueMakeAgain(w.rt, address, { person, stageId: "storyboard", viewDigest: row.viewDigest, priceDigest: "stale", options }, epoch)).rejects.toThrow("price changed");
    expect(await readStudioCallBudget(w.db, address, budgetId)).toBeNull();
    expect(await queued()).toEqual([]);
    const priced = await queueMakeAgain(w.rt, address, { person, stageId: "storyboard", viewDigest: row.viewDigest, priceDigest: row.call.priceDigest, options }, epoch);
    expect(priced).toMatchObject({ studyPriced: true });
    // Spec C5 and C6: the new confirmation writes a distinct study budget and never alters the old call.
    const budget = await readStudioCallBudget(w.db, address, budgetId);
    expect(budget?.ceilingMicros).toBe(4_000);
    expect(await readStudioCallBudget(w.db, address, studioCallBudgetId("stage_call", callId))).toBeNull();
    const started = await queued();
    expect(started.length).toBeGreaterThan(0);
    for (const action of started) expect(action.spendBudgetId).toBe(budgetId);
    // Nothing waits for a price any more, so the row no longer asks for one.
    expect((await readStudioStageView(w.rt, address, person, "storyboard", options)).call).not.toMatchObject({ retry: true });
  });

  test("(c6) the art director's read of a direction the owner wrote, which accepting Directions starts, draws on no call budget and is not in the price shown", async () => {
    const w = await world();
    const epoch = await heldAndResumed(w);
    await setAgentExecutor(w.rt, address, { person, executor: "studio", expectedRevision: 0 });
    await writeStudioArtifact(w.db, { ...address, artifactId: "premise", type: "premise", baseRevision: null, content: { schemaVersion: 1, statement: "A room changes as the day passes." }, author: person, origin: "human_edit", summary: "Premise", lineage: { from: "human_input" } });
    await writeStudioArtifact(w.db, { ...address, artifactId: "directions", type: "directions", baseRevision: null, content: { schemaVersion: 1, chosen: "warm", alternatives: { warm: { text: "Warm light across a quiet room." }, cold: { text: "Blue light." } } }, author: person, origin: "human_edit", summary: "Directions", lineage: { from: "human_input" } });
    const directions = await readStudioStageCallView(w.rt, address, person, "directions", options);
    const callId = callIdOf(await studioStageCall(w.rt, address, { person, stageId: "directions", call: "accept", viewDigest: directions.viewDigest }, options));
    const index = await readAgentWorkIndex(w.db, address);
    const reads: { readonly origin: string; readonly budget: string | null }[] = [];
    for (const entry of index.open) {
      const work = await readAgentWork(w.db, address, entry.workId);
      if (work?.kind === "read" && work.stageId === "directions" && work.subject?.kind === "revision" && work.subject.artifactId === "directions") reads.push({ origin: work.startedBy.kind, budget: await studioActionBudgetId(w.db, address, { studioWorkId: work.workId }) });
    }
    expect(epoch).toBeDefined();
    // The read is of a revision the owner wrote, so its origin is the version and admission debits no call budget for it.
    expect(reads).toEqual([{ origin: "version", budget: null }]);
    expect(callId).toBeDefined();
  });

  test("(c3) a study the confirmed price has no room for is held with a plain sentence and reserves nothing", async () => {
    const w = await world();
    const epoch = await heldAndResumed(w);
    const shotPlan = await readStudioStageCallView(w.rt, address, person, "shot-plan", options);
    if (shotPlan.startsDigest === undefined) throw new Error("the shot plan did not show its study price");
    const callId = callIdOf(await studioStageCall(w.rt, address, { person, stageId: "shot-plan", call: "accept", viewDigest: shotPlan.viewDigest, startsDigest: shotPlan.startsDigest }, options));
    const budgetId = studioCallBudgetId("stage_call", callId);
    const budget = await readStudioCallBudget(w.db, address, budgetId);
    if (budget === null || budget.ceilingMicros === null) throw new Error("the call recorded no bounded budget");
    await advanceStudioStudyPass(w.rt, address, epoch);
    // The price was spent: a class cap raised since, or any path the estimate missed, can ask for more than it has left.
    await w.db.transaction(async (tx) => { tx.set(studioCallBudgetPath(address, budgetId), { ...budget, committedMicros: budget.ceilingMicros }); });
    const action = (await w.db.listActions(hostedAccountKey(address.accountId), address.productionId)).find((item) => item.kind === STUDIO_MEDIA_ACTION_KIND)!;
    const before = await w.db.get<Budget>(productionBudgetPath(address.accountId, address.productionId));
    for (let step = 0; step < 8 && (await w.db.get<Action>(hostedActionPath(address.accountId, action.id)))?.status !== "failed" && (await w.db.get<Action>(hostedActionPath(address.accountId, action.id)))?.status !== "succeeded"; step++) {
      await advanceStudioMediaJob(w.db, address, action.id, { ...w.media, claimDeadlineMs: w.clock() + 60_000, expectedWorkEpoch: epoch });
    }
    const finished = await w.db.get<Action>(hostedActionPath(address.accountId, action.id));
    expect(JSON.stringify(finished?.result)).toContain("The price confirmed for this call has no room for this work");
    expect(JSON.stringify(finished?.result)).toContain("spend_refused");
    expect((await w.db.get<Budget>(productionBudgetPath(address.accountId, address.productionId)))?.reservedMicros).toBe(before?.reservedMicros);
    expect((await readStudioCallBudget(w.db, address, budgetId))?.committedMicros).toBe(budget.ceilingMicros);
  });

  test("(d) crash after the board derive: the retry leaves one revision and one index, completes once, and reports no board change", async () => {
    const w = await world({ textOnly: true });
    const epoch = await heldAndResumed(w);
    await acceptShotPlanWithoutStudy(w);
    await rejectStoryboard(w, w.db);
    const crash = crashingAtCompletion(w.db);
    await expect(advanceStudioStudyPass({ ...w.rt, db: crash.db }, address, epoch)).rejects.toThrow(INJECTED);
    expect(crash.crashed()).toBe(true);

    // The derive committed before the crash, and the request is still active.
    expect((await boardOf(w.db))?.pointer.revision).toBe(1);
    expect((await readStudioStudyRequest(w.db, address, "storyboard"))?.state).toBe("active");

    const retry = await advanceStudioStudyPass({ ...w.rt, db: w.db }, address, epoch);
    expect(retry.boardChanged).toBe(false);
    expect((await readStudioStudyRequest(w.db, address, "storyboard"))?.state).toBe("complete");
    expect((await boardOf(w.db))?.pointer.revision).toBe(1);
    expect(await w.db.get(studioBoardIndexPath(address, 1))).not.toBeNull();
    expect(await w.db.get(studioBoardIndexPath(address, 2))).toBeNull();
  });

  test("planner control: planStudioStudies gives the same jobs, or the same waiting reason, with the board index absent or derived", async () => {
    // Waiting: no accepted shot plan.
    const unaccepted = await world();
    const waitingAbsent = await planStudioStudies(unaccepted.rt, address, "storyboard");
    expect(waitingAbsent).toEqual({ kind: "waiting", reason: "The preceding stage has not been accepted." });
    expect(await boardOf(unaccepted.db)).toBeNull();
    await deriveStudioBoard(unaccepted.rt, address, null);
    expect((await boardOf(unaccepted.db))?.pointer.revision).toBe(1);
    expect(await planStudioStudies(unaccepted.rt, address, "storyboard")).toEqual(waitingAbsent);

    // Jobs: an accepted shot plan with every shot needing a study.
    const w = await world();
    const epoch = await heldAndResumed(w);
    await acceptShotPlanWithoutStudy(w);
    const absent = await plannedJobs(w);
    expect(await boardOf(w.db)).toBeNull();
    await deriveStudioBoard(w.rt, address, epoch);
    expect((await boardOf(w.db))?.pointer.revision).toBe(1);
    const derived = await plannedJobs(w);
    // Identity is the same with the index absent or derived: unit id, input digest, logical step id, and every authorization field
    // except the plan-time source fingerprint, which is the only field that moves.
    expect(derived.map((job) => [job.input.unit.id, job.inputDigest, job.logicalStepId])).toEqual(absent.map((job) => [job.input.unit.id, job.inputDigest, job.logicalStepId]));
    expect(derived.map((job) => ({ ...job.input, studyAuthorization: job.input.studyAuthorization && { ...job.input.studyAuthorization, source: null } }))).toEqual(absent.map((job) => ({ ...job.input, studyAuthorization: job.input.studyAuthorization && { ...job.input.studyAuthorization, source: null } })));
    expect(derived.map((job) => job.input.studyAuthorization?.source.artifacts)).not.toEqual(absent.map((job) => job.input.studyAuthorization?.source.artifacts));
  });
});
