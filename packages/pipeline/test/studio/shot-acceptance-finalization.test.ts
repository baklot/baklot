import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import candidateFixture from "../../../../contracts/studio/agent-candidate/valid-made.json";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import { TEST_READINESS } from "../../../../apps/studio/proof/archive-readiness-fixture.ts";
import { studioAgentCandidateSchema, studioAgentWorkRecordSchema } from "../../../core/src/studio/agent-work.ts";
import type { StateDatabase, StateTransaction } from "../../src/hosted/production-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { publishJsonValue } from "../../src/hosted/state-values.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../src/hosted/artifact-grants.ts";
import { loadProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { studioArtifactInputDigest } from "../../src/hosted/studio/graph.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { acceptStudioAgentCandidate, readStudioAgentCandidateView, sendBackStudioAgentCandidate } from "../../src/hosted/studio/agent-candidates.ts";
import { assembleAgentContext } from "../../src/hosted/studio/agent-context.ts";
import { agentCandidateHeadPath, agentCandidatePath, agentWorkPath, readAgentWorkIndex } from "../../src/hosted/studio/agent-records.ts";
import { readAgentExecutor, setAgentExecutor } from "../../src/hosted/studio/agent-executor.ts";
import { ensureStudioIndexEntry, ensureStudioTitle } from "../../src/hosted/studio/commission.ts";
import { studioChangeSendReadinessPath } from "../../src/hosted/studio/change-send-index.ts";
import { archiveStudioProduction, restoreStudioProduction } from "../../src/hosted/studio/production-archive.ts";
import { readStudioResumeView, resumeStudioProduction } from "../../src/hosted/studio/production-resume.ts";
import { readStudioResumeAct, STUDIO_RESUME_HOLD_FORMAT, studioResumeHoldPath, studioResumeShotAcceptanceMatches } from "../../src/hosted/studio/resume-hold.ts";
import { studioJournalEntryHeld } from "../../src/hosted/studio/follow-on.ts";
import { runtimeWithFixedReadiness } from "./fixtures/readiness-port.ts";
import { withSimulatedHoldWriterCutover } from "./fixtures/hold-cutover-simulation.ts";
import { readStudioActJournal, studioActJournalPath } from "../../src/hosted/studio/act-journal-store.ts";
import { deliverStudioJournalAct } from "../../src/hosted/studio/act-journal.ts";
import { afterStudioAct, assertStudioReplayScope, STUDIO_AFTER_ACT_STEPS } from "../../src/hosted/studio/after-act.ts";
import { StudioProductionWaiting, STUDIO_WAITING_RETRY_MS } from "../../src/hosted/studio/held-gates.ts";
import { readStudioCallBudget, studioCallBudgetId, studioCallBudgetPath } from "../../src/hosted/studio/call-budget.ts";
import { INTENT_UNIT, studioDigest, studioProductionScope, type StudioMediaRequest } from "../../src/hosted/studio/contract.ts";
import { outstandingStudioActions } from "../../src/hosted/studio/controller-core.ts";
import { planStudioStudies } from "../../src/hosted/studio/intent-generation.ts";
import { enqueueStudioGateAction, loadStudioBindingState, recompileStudioPlan, replanStudioProduction } from "../../src/hosted/studio/controller.ts";
import { runStudioGate } from "../../src/hosted/studio/loop.ts";
import { enqueueStudioMediaJob } from "../../src/hosted/studio/media-jobs.ts";
import { STUDIO_MEDIA_ACTION_KIND, STUDIO_STAGE_CALL_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import { readStudioShotAcceptance, studioShotAcceptancePath } from "../../src/hosted/studio/shot-acceptance.ts";
import { finalizeStudioShotAcceptance, noteStates, pinStageNote, studioShotCallExecutorMatches, readStageBinding, readStageCalls, readStageCallsHead, readStageNotes, readStageNotesHead, readStageNoteSends, readStudioCallExecutor, readStudioShotAcceptanceForCall, stageCallFence, stageCallState, stageViewDigest, studioCallExecutorPath, studioStageCallPath, studioStageCallsHeadPath } from "../../src/hosted/studio/stage-calls.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { assertStudioStudyRequestCurrent, readStudioStudyRequest, studioStudyRequestPath } from "../../src/hosted/studio/study-request.ts";
import { confirmStudioStudyPrice, studioStudyAwaitingPrice, studioStudyHeldPrice } from "../../src/hosted/studio/study-price.ts";
import { advanceStudioStudyPass, advanceStudioStudyRequests, prepareStudioStudyContinuation, resumeStudioStudyRequest } from "../../src/hosted/studio/study-work.ts";
import { sweepStudioWork, type StudioWorkRuntime } from "../../src/hosted/studio/work-index.ts";
import { ADDRESS, ACCOUNT, claimAction, clock, FLOW_TAKE_FRAMES } from "./fixtures/produce-flow.ts";
import { seedF3 } from "./fixtures/produce-production.ts";
import { acceptStage, setOperationCaps, studioRuntime } from "./fixtures/l-prod-world.ts";
import { f3Documents, f3Policy, f3Release } from "./fixtures/produce-production.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { placeStudioProduction } from "../../src/hosted/studio/projects.ts";
import { defaultClassRoutingRecords } from "../../../core/src/default-class-routing.ts";
import { studioRouteFor } from "../../../core/src/provider-endpoints.ts";
import { productionBudgetPath, reservationPath, type Budget } from "../../src/hosted/budget-state.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { hostedOperationId, hostedOperationPath, operationInputDigest } from "../../src/hosted/operation-state.ts";
import { hostedProductionPath, type Json, type Production } from "../../src/hosted/production-state.ts";
import { advanceStudioMediaJob, readStudioMediaJob, type StudioMediaRuntime } from "../../src/hosted/studio/media-jobs.ts";
import { MemoryArtifacts } from "./fixtures/produce-flow.ts";
import { studioStageCall, studioPinStageNote } from "../../src/hosted/studio/front-door.ts";
import { readStudioStageCallView, readStudioStageView, type StudioStageViewOptions } from "../../src/hosted/studio/stage-view.ts";
import { syntheticPng } from "../../../providers/test/wire-fakes/png.ts";
import { tmpdir } from "node:os";
import { MemoryGcsStorageDriver } from "../../../core/src/gcs-driver.ts";
import { createStudioMediaStore } from "../../src/hosted/studio/media-store.ts";

const owner = { kind: "person", accountId: ACCOUNT } as const;
const camera = { size: "close", angle: "eye", lensMm: 50, move: { kind: "dolly", direction: "in", speed: "slow" } };

/** A candidate built from the real shot list and owner-visible offer. */
async function draftCandidate(priced: boolean, secondStudy = false) {
 const db = new MemoryStateDatabase();
 const seeded = await seedF3(db, { clock, generatedTakeFrames: FLOW_TAKE_FRAMES, ownerAccountId: ACCOUNT, unarmedInstruments: ["basic-plan-schema"] });
 const world = { db, seeded, release: seeded.release };
 const { release } = world;
 const rt = studioRuntime(db, release);
 await acceptStage(db, "pages", release, ADDRESS, owner);
 await acceptStage(db, "direction-book", release, ADDRESS, owner);
 if (priced) await setOperationCaps(db, { "board-study": 40_000, "model-review": 40_000, "agent-authoring": 40_000, "shot-still": 1_000_000, "shot-video": 8_000_000 }, 22);
 if (secondStudy) {
  const other = await readStudioArtifact(db, { ...ADDRESS, artifactId: "shot-contract/SH03" });
  if (!other?.content || typeof other.content !== "object" || Array.isArray(other.content)) throw new Error("second shot fixture missing");
  await writeStudioArtifact(db, { ...ADDRESS, artifactId: other.revision.artifactId, type: "shot-contract", baseRevision: other.revision.revision,
   content: { ...other.content, prompt: "A second lantern turns on the table." }, author: owner, origin: "human_edit",
   summary: "Change the second shot", lineage: { from: "human_input" } });
 }
 const base = await readStudioArtifact(db, { ...ADDRESS, artifactId: "shot-contract/SH02" });
 if (!base?.content || typeof base.content !== "object" || Array.isArray(base.content)) throw new Error("shot fixture missing");
 const baseRef = { artifactId: base.revision.artifactId, revision: base.revision.revision, digest: base.revision.digest };
 const content = { ...base.content, prompt: "A lantern turns on a plain table.", design: { elements: [{ element: "camera", reason: "Plan the reveal.", params: camera }] } };
 const contentRef = await publishJsonValue(db, studioProductionScope(ACCOUNT, ADDRESS.productionId), "studio-document", content);
 const work = studioAgentWorkRecordSchema.parse({ ...workFixture, productionId: ADDRESS.productionId, stageId: "shot-plan", role: "art-director", bases: [baseRef], startedBy: { kind: "commission", stageId: "shot-plan", id: ADDRESS.productionId, at: workFixture.createdAt, person: owner } });
 await db.transaction(async (tx) => tx.set(agentWorkPath(ADDRESS, work.workId), work));
 const assembled = await assembleAgentContext(rt, ADDRESS, work);
 if (assembled.kind !== "ready") throw new Error(assembled.detail);
 const instructionsDigest = studioDigest("finalizer test instructions");
 const candidate = studioAgentCandidateSchema.parse({ ...candidateFixture, productionId: ADDRESS.productionId, stageId: "shot-plan", role: "art-director", workId: work.workId, documents: [{ artifactId: baseRef.artifactId, base: { revision: baseRef.revision, digest: baseRef.digest }, content: contentRef }], context: assembled.context, instructionsDigest, answerDigest: studioDigest("finalizer test answer") });
 await db.transaction(async (tx) => {
  tx.set(agentWorkPath(ADDRESS, work.workId), { ...work, executor: "assistant", state: "done", resultId: candidate.candidateId, context: assembled.context, contextDigest: assembled.context.digest, instructionsDigest });
  tx.set(agentCandidatePath(ADDRESS, candidate.candidateId), candidate);
  tx.set(agentCandidateHeadPath(ADDRESS, "shot-plan"), { schemaVersion: 1, format: "studio-agent-candidate-head-v1", candidateId: candidate.candidateId });
 });
 return { ...world, rt, candidate, baseRef };
}

async function acceptedCandidate(priced: boolean, secondStudy = false) {
 const draft = await draftCandidate(priced, secondStudy);
 const { db, rt, candidate, baseRef } = draft;
 const page = await readStudioAgentCandidateView(rt, ADDRESS, { person: owner, candidateId: candidate.candidateId });
 if (priced && typeof page.shotQuote?.starts?.ceilings.accept !== "number") throw new Error("fixture did not produce a finite study price");
 if (priced) {
  await expect(acceptStudioAgentCandidate(rt, ADDRESS, { person: owner, candidateId: candidate.candidateId, viewDigest: page.viewDigest })).rejects.toMatchObject({ code: "price_unconfirmed" });
  expect((await readStudioArtifact(db, { ...ADDRESS, artifactId: baseRef.artifactId }))?.revision.revision).toBe(baseRef.revision);
 }
 const accepted = await acceptStudioAgentCandidate(rt, ADDRESS, { person: owner, candidateId: candidate.candidateId, viewDigest: page.viewDigest, ...(page.shotQuote?.startsDigest ? { confirmedStartsDigest: page.shotQuote.startsDigest } : {}) });
 const pending = await readStudioShotAcceptance(db, ADDRESS, candidate.candidateId);
 if (pending === null) throw new Error("pending acceptance missing");
 const act = { kind: "version", stageId: "shot-plan", artifactId: baseRef.artifactId, revision: baseRef.revision + 1 } as const;
 return { ...draft, pending, accepted, act };
}

async function pinOrdinaryShotNote(w: Awaited<ReturnType<typeof draftCandidate>>) {
 const stage = loadStudioStageRegistry().byId["shot-plan"];
 const { binding, source } = await readStageBinding(w.db, ADDRESS, stage, w.release);
 const callsHead = await readStageCallsHead(w.db, ADDRESS, stage.id);
 const notesHead = await readStageNotesHead(w.db, ADDRESS, stage.id);
 const calls = await readStageCalls(w.db, ADDRESS, stage.id, callsHead);
 const records = await readStageNotes(w.db, ADDRESS, stage.id, notesHead);
 const notes = noteStates(records, await readStageNoteSends(w.db, ADDRESS, stage.id, calls));
 const current = stageCallState(calls, binding.digest);
 const status = current === null ? { stamp: "waiting_human" as const, word: "Waiting for you" } : current.call === "accept" ? { stamp: "passed" as const, word: "Accepted" } : { stamp: "held" as const, word: "Sent back" };
 const view = { stageId: stage.id, decisionStage: false, waiting: current === null, version: null, binding,
  viewDigest: stageViewDigest({ binding, status, notes, current, decisionViewDigest: null }), fence: stageCallFence(binding, callsHead, notesHead, source) };
 return pinStageNote(w.rt, ADDRESS, { expectedEpoch: null, person: owner, clientViewDigest: view.viewDigest, view, body: "Clarify the shot list." });
}

async function runIntent(w: Awaited<ReturnType<typeof acceptedCandidate>>) {
 const compiled = await recompileStudioPlan(w.db, ADDRESS, { clock, expectedEpoch: null });
 expect(compiled.failures).toEqual([]);
 await replanStudioProduction(w.db, ADDRESS, { clock, expectedEpoch: null });
 const queued = await enqueueStudioGateAction(w.db, ADDRESS, { unit: INTENT_UNIT, gate: "plan", authority: "instrument", cost: "free" }, { clock, maxClockSkewMs: w.rt.maxClockSkewMs, release: w.release, expectedEpoch: null });
 const lease = await claimAction(w.db, queued.action.id, queued.production.revision);
 const finished = await runStudioGate(w.db, ADDRESS, lease, queued.production.revision, { isProven: w.rt.isProven, release: w.release, clock, leaseMs: w.rt.leaseMs, maxClockSkewMs: w.rt.maxClockSkewMs, expectedEpoch: null });
 expect(finished.action.result).toMatchObject({ result: "pass", instrumentAvailable: true, checks: expect.arrayContaining([{ instrument: "basic-plan-schema", check: "valid", result: "pass", reasons: [] }]) });
}

async function noAuthority(w: Awaited<ReturnType<typeof acceptedCandidate>>) {
 expect(await readStudioCallBudget(w.db, ADDRESS, studioCallBudgetId("stage_call", w.pending.callId))).toBeNull();
 expect((await readStageCalls(w.db, ADDRESS, "shot-plan")).some((call) => call.id === w.pending.callId)).toBe(false);
 expect((await readStudioStudyRequest(w.db, ADDRESS, "storyboard"))?.trigger).not.toBe(`call:${w.pending.callId}`);
 expect(Object.values((await readStudioActJournal(w.db, ADDRESS))?.entries ?? {}).some((entry) => entry.act.kind === "stage_call" && entry.act.callId === w.pending.callId)).toBe(false);
 expect((await w.db.listActions(ACCOUNT, ADDRESS.productionId)).some((action) => action.kind === STUDIO_MEDIA_ACTION_KIND)).toBe(false);
}

if (process.env.BAKLOT_SHOT_FINALIZER_PACK !== "1") {
 test("shot acceptance finalization against the local proof pack", async () => {
  const child = Bun.spawn({
   cmd: [process.execPath, "test", "--preload", resolve(import.meta.dir, "shot-acceptance-finalization-preload.ts"), fileURLToPath(import.meta.url)],
   cwd: resolve(import.meta.dir, "../../../.."), env: { ...process.env, BAKLOT_SHOT_FINALIZER_PACK: "1" }, stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`shot acceptance proof exited ${code}\n${stdout}\n${stderr}`);
 }, 75_000);
} else describe("pending shot-list acceptance", () => {
 test("an ordinary open note refuses the first acceptance transaction", async () => {
  const w = await draftCandidate(true);
  await pinOrdinaryShotNote(w);
  const page = await readStudioAgentCandidateView(w.rt, ADDRESS, { person: owner, candidateId: w.candidate.candidateId });
  await expect(acceptStudioAgentCandidate(w.rt, ADDRESS, { person: owner, candidateId: w.candidate.candidateId, viewDigest: page.viewDigest,
   ...(page.shotQuote?.startsDigest ? { confirmedStartsDigest: page.shotQuote.startsDigest } : {}) })).rejects.toMatchObject({ code: "notes_open" });
  expect((await readStudioArtifact(w.db, { ...ADDRESS, artifactId: w.baseRef.artifactId }))?.revision.revision).toBe(w.baseRef.revision);
  expect(await readStudioShotAcceptance(w.db, ADDRESS, w.candidate.candidateId)).toBeNull();
 });

 test("an ordinary note opened after acceptance keeps its original journal and starts nothing", async () => {
  const w = await acceptedCandidate(true);
  await runIntent(w);
  await pinOrdinaryShotNote(w);
  await expect(finalizeStudioShotAcceptance(w.rt, ADDRESS, w.act, null)).rejects.toMatchObject({ name: "StudioProductionWaiting" });
  expect((await readStudioActJournal(w.db, ADDRESS))?.entries[w.accepted.token.key]?.tokenId).toBe(w.accepted.token.tokenId);
  await noAuthority(w);
 });

 test("a pending plan check retains the original version journal token", async () => {
  const w = await acceptedCandidate(true);
  const instrument = w.release.instruments["basic-plan-schema"];
  if (instrument === undefined) throw new Error("plan check missing");
  const release = { ...w.release, instruments: { ...w.release.instruments, "basic-plan-schema": { ...instrument, controls: {} } } };
  expect(await deliverStudioJournalAct({ ...w.rt, release }, ADDRESS, w.accepted.token, null)).toBe("waiting");
  expect((await readStudioActJournal(w.db, ADDRESS))?.entries[w.accepted.token.key]).toMatchObject({
   tokenId: w.accepted.token.tokenId, dueAtMs: clock() + STUDIO_WAITING_RETRY_MS, failures: 0,
  });
  expect((await readStudioShotAcceptance(w.db, ADDRESS, w.candidate.candidateId))?.state).toBe("pending");
  await noAuthority(w);
 });
 test("keeps the version due until checks pass, then writes the exact call, price, request and continuation once", async () => {
  const w = await acceptedCandidate(true);
  expect(w.pending.slots).toEqual(w.pending.studies.map((study) => {
   const item = w.pending.items.find((item) => item.operationClass === "board-study" && item.subject === study.artifactId);
   if (item?.maximumMicros == null) throw new Error("confirmed study price missing");
   return { kind: "study", stageId: "storyboard", operationClass: "board-study", artifactId: study.artifactId, workDigest: study.workDigest, attemptLimit: 1, maximumMicros: item.maximumMicros };
  }));
  expect(w.pending.executor).toEqual({ choice: "assistant", revision: 0 });
  await noAuthority(w);
  await expect(finalizeStudioShotAcceptance(w.rt, ADDRESS, w.act, null)).rejects.toMatchObject({ name: "StudioProductionWaiting" });
  expect((await readStudioActJournal(w.db, ADDRESS))?.entries[w.accepted.token.key]?.tokenId).toBe(w.accepted.token.tokenId);
  await runIntent(w);
  const budgetPath = studioCallBudgetPath(ADDRESS, studioCallBudgetId("stage_call", w.pending.callId));
  const interrupted: StateDatabase = {
   get: w.db.get.bind(w.db), listActions: w.db.listActions.bind(w.db),
   transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => w.db.transaction((tx) => body({
    get: tx.get.bind(tx), set: tx.set.bind(tx), delete: tx.delete.bind(tx),
    create(path, value) { if (path === budgetPath) throw new Error("interrupted before budget"); tx.create(path, value); },
   })),
  };
  await expect(finalizeStudioShotAcceptance({ ...w.rt, db: interrupted }, ADDRESS, w.act, null)).rejects.toThrow("interrupted before budget");
  await noAuthority(w);
  expect((await readStudioShotAcceptance(w.db, ADDRESS, w.candidate.candidateId))?.state).toBe("pending");
  await finalizeStudioShotAcceptance(w.rt, ADDRESS, w.act, null);
  const call = (await readStageCalls(w.db, ADDRESS, "shot-plan")).find((item) => item.id === w.pending.callId);
  expect(call?.call).toBe("accept");
  expect(call?.actor).toEqual(owner);
  expect(call?.binding).toEqual((await readStageBinding(w.db, ADDRESS, loadStudioStageRegistry().byId["shot-plan"], w.release)).binding);
  expect(call?.binding.artifacts).toEqual(w.pending.shotRefs);
  const budget = await readStudioCallBudget(w.db, ADDRESS, studioCallBudgetId("stage_call", w.pending.callId));
  expect(budget?.ceilingMicros).toBe(w.pending.ceilingMicros);
  expect(budget?.items).toEqual(w.pending.items);
  expect((await readStudioStudyRequest(w.db, ADDRESS, "storyboard"))?.trigger).toBe(`call:${w.pending.callId}`);
  expect((await readStudioShotAcceptanceForCall(w.db, ADDRESS, w.pending.callId))?.state).toBe("recorded");
  const journal = await readStudioActJournal(w.db, ADDRESS);
  expect(Object.values(journal?.entries ?? {}).filter((entry) => entry.act.kind === "stage_call" && entry.act.callId === w.pending.callId)).toHaveLength(1);
  await finalizeStudioShotAcceptance(w.rt, ADDRESS, w.act, null);
  expect((await readStageCalls(w.db, ADDRESS, "shot-plan")).filter((item) => item.id === w.pending.callId)).toHaveLength(1);
  expect(await readStudioCallBudget(w.db, ADDRESS, studioCallBudgetId("stage_call", w.pending.callId))).toEqual(budget);
  const planned = await planStudioStudies(w.rt, ADDRESS, "storyboard");
  if (planned.kind !== "jobs" || planned.jobs[0]?.input.draft.kind !== "image") throw new Error("confirmed study is not due");
  const job = planned.jobs[0];
  const input = job.input;
  if (input.draft.kind !== "image") throw new Error("study is not an image request");
  await expect(enqueueStudioMediaJob(w.db, ADDRESS, { ...input, draft: { ...input.draft, prompt: `${input.draft.prompt} Changed.` } }, { clock, expectedWorkEpoch: null })).rejects.toThrow("shot study changed since its price was confirmed");
  for (const changed of [
   { ...input, technique: "different-technique" },
   { ...input, pin: { provider: "fal", model: "different-model" } },
   { ...input, requiredCapabilities: ["seedControl"] as const },
  ]) {
   await expect(enqueueStudioMediaJob(w.db, ADDRESS, changed, { clock, expectedWorkEpoch: null })).rejects.toThrow("shot study changed since its price was confirmed");
  }
  const { studyAuthorization: _omitted, ...withoutAuthorization } = input;
  await expect(enqueueStudioMediaJob(w.db, ADDRESS, withoutAuthorization, {
   clock, expectedWorkEpoch: null, spendBudgetId: studioCallBudgetId("stage_call", "call_pages"),
  })).rejects.toThrow("the shot study budget requires its recorded acceptance");
  expect((await w.db.listActions(ACCOUNT, ADDRESS.productionId)).some((action) => action.kind === STUDIO_MEDIA_ACTION_KIND)).toBe(false);
  const request = await readStudioStudyRequest(w.db, ADDRESS, "storyboard");
  if (request === null) throw new Error("study request missing");
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, input, {
   clock, expectedWorkEpoch: null,
   guard: async (tx, actionId) => {
    const current = await assertStudioStudyRequestCurrent(tx, ADDRESS, request);
    return () => tx.set(studioStudyRequestPath(ADDRESS, "storyboard"), { ...current, lastActionId: actionId });
   },
  });
  expect(queued.payload.studyAuthorization?.shotStudy).toEqual({ candidateId: w.pending.candidateId, workDigest: w.pending.studies[0]!.workDigest });
  expect((await readStudioStudyRequest(w.db, ADDRESS, "storyboard"))?.lastActionId).toBe(queued.actionId);
 });

 test("the accepted version finalizes after intent and before the study step", async () => {
  const w = await acceptedCandidate(true);
  await runIntent(w);
  if (w.rt.media === undefined) throw new Error("media fixture missing");
  const crashing = {
   ...w.rt, media: { ...w.rt.media, store: { ...w.rt.media.store, async put() { throw new Error("study step reached"); } } },
  };
  await expect(deliverStudioJournalAct(crashing, ADDRESS, w.accepted.token, null)).rejects.toThrow("study step reached");
  expect((await readStudioShotAcceptance(w.db, ADDRESS, w.candidate.candidateId))?.state).toBe("recorded");
  expect((await readStageCalls(w.db, ADDRESS, "shot-plan")).filter((call) => call.id === w.pending.callId)).toHaveLength(1);
  expect(await readStudioCallBudget(w.db, ADDRESS, studioCallBudgetId("stage_call", w.pending.callId))).toMatchObject({ ceilingMicros: w.pending.ceilingMicros, items: w.pending.items });
  expect((await readStudioStudyRequest(w.db, ADDRESS, "storyboard"))?.trigger).toBe(`call:${w.pending.callId}`);
 });

 test("an unpriced acceptance records the call but cannot enqueue its study", async () => {
  const w = await acceptedCandidate(false);
  expect(w.pending.ceilingMicros).toBeNull();
  await noAuthority(w);
  await runIntent(w);
  await finalizeStudioShotAcceptance(w.rt, ADDRESS, w.act, null);
  expect((await readStudioShotAcceptance(w.db, ADDRESS, w.candidate.candidateId))?.state).toBe("recorded");
  expect((await readStudioStudyRequest(w.db, ADDRESS, "storyboard"))?.trigger).toBe(`call:${w.pending.callId}`);
  expect(await readStudioCallBudget(w.db, ADDRESS, studioCallBudgetId("stage_call", w.pending.callId))).toBeNull();
  const due = await planStudioStudies(w.rt, ADDRESS, "storyboard");
  if (due.kind !== "jobs") throw new Error(`expected an unfunded study, got ${due.kind}`);
  await expect(enqueueStudioMediaJob(w.db, ADDRESS, due.jobs[0]!.input, { clock, expectedWorkEpoch: null })).rejects.toThrow();
  expect((await w.db.listActions(ACCOUNT, ADDRESS.productionId)).some((action) => action.kind === STUDIO_MEDIA_ACTION_KIND)).toBe(false);
 });

 test("a superseded shot or a corrupted frozen work record cannot create a funded call", async () => {
  const changedRefs = await acceptedCandidate(true);
  const other = await readStudioArtifact(changedRefs.db, { ...ADDRESS, artifactId: "shot-contract/SH03" });
  if (!other?.content || typeof other.content !== "object" || Array.isArray(other.content)) throw new Error("other shot missing");
  await writeStudioArtifact(changedRefs.db, { ...ADDRESS, artifactId: other.revision.artifactId, type: "shot-contract", baseRevision: other.revision.revision, content: { ...other.content, prompt: "A different shot." }, author: owner, origin: "human_edit", summary: "Change the shot", lineage: { from: "human_input" } });
  await finalizeStudioShotAcceptance(changedRefs.rt, ADDRESS, changedRefs.act, null);
  await noAuthority(changedRefs);
  const changedWork = await acceptedCandidate(true);
  await runIntent(changedWork);
  await changedWork.db.transaction(async (tx) => {
   const current = await readStudioShotAcceptance(tx, ADDRESS, changedWork.candidate.candidateId);
   if (!current || current.studies.length === 0) throw new Error("quoted study missing");
   tx.set(studioShotAcceptancePath(ADDRESS, current.candidateId), { ...current, studies: [{ ...current.studies[0]!, workDigest: studioDigest("different work") }, ...current.studies.slice(1)] });
  });
  await expect(finalizeStudioShotAcceptance(changedWork.rt, ADDRESS, changedWork.act, null)).rejects.toThrow("invalid shot acceptance");
  await noAuthority(changedWork);
 });

 test("executor changes keep the pending quote held without starting production", async () => {
  const w = await acceptedCandidate(true);
  expect(w.pending.executor).toEqual({ choice: "assistant", revision: 0 });
  const candidateBefore = await w.db.get(agentCandidatePath(ADDRESS, w.candidate.candidateId));
  const revisionBefore = await readStudioArtifact(w.db, { ...ADDRESS, artifactId: w.baseRef.artifactId });
  await setAgentExecutor(w.rt, { accountId: ACCOUNT }, { person: owner, executor: "studio", expectedRevision: 0 });
  await ensureStudioTitle(w.db, ADDRESS, "A local production");
  let productionDispatches = 0;
  const store = createStudioMediaStore({ db: w.db, bucket: "acceptance-test", driver: new MemoryGcsStorageDriver(), cacheDir: tmpdir(), probe: async () => ({ durationSeconds: 1 }) });
  const safeRt = { ...w.rt, media: { ...w.rt.media!, store, jobs: { start: async () => true } },
   production: { afterAct: async () => { productionDispatches++; return { enqueued: [], opened: [], held: [] }; } } };
  const before = await w.db.listActions(ACCOUNT, ADDRESS.productionId);
  const callsBefore = await readStageCalls(w.db, ADDRESS, "shot-plan");
  expect(await deliverStudioJournalAct(safeRt, ADDRESS, w.accepted.token, null)).toBe("waiting");
  expect((await readStudioShotAcceptance(w.db, ADDRESS, w.candidate.candidateId))?.state).toBe("pending");
  expect((await readStudioActJournal(w.db, ADDRESS))?.entries[w.accepted.token.key]?.tokenId).toBe(w.accepted.token.tokenId);
  expect(await w.db.get(agentCandidatePath(ADDRESS, w.candidate.candidateId))).toEqual(candidateBefore);
  expect(await readStudioArtifact(w.db, { ...ADDRESS, artifactId: w.baseRef.artifactId })).toEqual(revisionBefore);
  const options = { reads: { release: w.release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" };
  const view = await readStudioStageCallView(safeRt, ADDRESS, owner, "shot-plan", options);
  await expect(studioStageCall(safeRt, ADDRESS, { person: owner, stageId: "shot-plan", call: "accept", viewDigest: view.viewDigest }, options))
   .rejects.toMatchObject({ code: "not_ready" });
  expect(view.startsDigest).toBeUndefined();
  expect(await readStageCalls(w.db, ADDRESS, "shot-plan")).toEqual(callsBefore);
  expect(await w.db.listActions(ACCOUNT, ADDRESS.productionId)).toEqual(before);
  expect(productionDispatches).toBe(0);
  await noAuthority(w);
  await setAgentExecutor(w.rt, { accountId: ACCOUNT }, { person: owner, executor: "assistant", expectedRevision: 1 });
  const retryRt = { ...safeRt, clock: () => clock() + STUDIO_WAITING_RETRY_MS };
  expect(await deliverStudioJournalAct(retryRt, ADDRESS, w.accepted.token, null)).toBe("waiting");
  expect((await readStudioShotAcceptance(w.db, ADDRESS, w.candidate.candidateId))?.state).toBe("pending");
  expect((await readStudioActJournal(w.db, ADDRESS))?.entries[w.accepted.token.key]?.tokenId).toBe(w.accepted.token.tokenId);
  expect(await w.db.listActions(ACCOUNT, ADDRESS.productionId)).toEqual(before);
  expect(productionDispatches).toBe(0);
  await noAuthority(w);
 });

 test("a recorded acceptance waits after an executor change without starting its continuation", async () => {
  const w = await acceptedCandidate(true);
  await runIntent(w);
  await finalizeStudioShotAcceptance(w.rt, ADDRESS, w.act, null);
  const call = Object.values((await readStudioActJournal(w.db, ADDRESS))?.entries ?? {})
   .find((entry) => entry.act.kind === "stage_call" && entry.act.callId === w.pending.callId);
  if (call === undefined) throw new Error("recorded call continuation missing");
  const beforeActions = await w.db.listActions(ACCOUNT, ADDRESS.productionId);
  const beforeBudget = await readStudioCallBudget(w.db, ADDRESS, studioCallBudgetId("stage_call", w.pending.callId));
  const beforeRequest = await readStudioStudyRequest(w.db, ADDRESS, "storyboard");
  await setAgentExecutor(w.rt, { accountId: ACCOUNT }, { person: owner, executor: "studio", expectedRevision: 0 });
  let productionDispatches = 0;
  const store = createStudioMediaStore({ db: w.db, bucket: "recorded-test", driver: new MemoryGcsStorageDriver(), cacheDir: tmpdir(), probe: async () => ({ durationSeconds: 1 }) });
  const safeRt = { ...w.rt, media: { ...w.rt.media!, store, jobs: { start: async () => true } },
   production: { afterAct: async () => { productionDispatches++; return { enqueued: [], opened: [], held: [] }; } } };
  expect(await deliverStudioJournalAct(safeRt, ADDRESS, call, null)).toBe("waiting");
  expect((await readStudioShotAcceptance(w.db, ADDRESS, w.candidate.candidateId))?.state).toBe("recorded");
  expect((await readStudioActJournal(w.db, ADDRESS))?.entries[call.key]?.tokenId).toBe(call.tokenId);
  expect(await w.db.listActions(ACCOUNT, ADDRESS.productionId)).toEqual(beforeActions);
  expect(await readStudioCallBudget(w.db, ADDRESS, studioCallBudgetId("stage_call", w.pending.callId))).toEqual(beforeBudget);
  expect(await readStudioStudyRequest(w.db, ADDRESS, "storyboard")).toEqual(beforeRequest);
  expect(productionDispatches).toBe(0);
 });

 test("a raised class cap cannot spend another accepted sketch's headroom", async () => {
  const w = await acceptedCandidate(true, true);
  const slots = w.pending.slots?.filter((slot) => slot.kind === "study") ?? [];
  expect(slots.length).toBeGreaterThan(1);
  await runIntent(w);
  await finalizeStudioShotAcceptance(w.rt, ADDRESS, w.act, null);
  const planned = await planStudioStudies(w.rt, ADDRESS, "storyboard");
  if (planned.kind !== "jobs" || planned.jobs.length < 2) throw new Error("multiple studies were not planned");
  const job = planned.jobs[0]!;
  const slot = slots.find((item) => item.artifactId === job.input.result.artifactId);
  if (slot === undefined) throw new Error("planned study has no frozen slot");
  const budgetId = studioCallBudgetId("stage_call", w.pending.callId);
  const before = await readStudioCallBudget(w.db, ADDRESS, budgetId);
  if (before?.ceilingMicros == null || before.ceilingMicros - before.committedMicros <= slot.maximumMicros) throw new Error("fixture has no sibling headroom");
  const recorded = await readStudioShotAcceptance(w.db, ADDRESS, w.candidate.candidateId);
  if (recorded?.slots === undefined) throw new Error("recorded slots missing");
  await w.db.transaction(async (tx) => tx.set(studioShotAcceptancePath(ADDRESS, recorded.candidateId), {
   ...recorded, slots: recorded.slots!.filter((item) => item.kind !== "study" || item.artifactId !== slot.artifactId),
  }));
  await expect(enqueueStudioMediaJob(w.db, ADDRESS, job.input, { clock, expectedWorkEpoch: null, release: w.release, spendBudgetId: budgetId }))
   .rejects.toThrow("shot study has no confirmed slot");
  await w.db.transaction(async (tx) => tx.set(studioShotAcceptancePath(ADDRESS, recorded.candidateId), recorded));
  const request = await readStudioStudyRequest(w.db, ADDRESS, "storyboard");
  if (request === null || job.input.studyAuthorization === undefined || job.workDigest === undefined) throw new Error("study request is unavailable");
  const input = {
   ...job.input, studyAuthorization: {
    ...job.input.studyAuthorization, request: {
     stageId: request.stageId, trigger: request.trigger, epoch: request.authorizedEpoch, budgetId, workDigest: job.workDigest,
    }
   }
  };
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, input, {
   clock, expectedWorkEpoch: null, release: w.release, spendBudgetId: budgetId,
   guard: async (tx, id) => {
    const current = await assertStudioStudyRequestCurrent(tx, ADDRESS, request);
    return () => tx.set(studioStudyRequestPath(ADDRESS, "storyboard"), { ...current, lastActionId: id });
   },
  });
  const actionId = queued.actionId;
  await setOperationCaps(w.db, { "board-study": slot.maximumMicros + 1, "model-review": 40_000, "agent-authoring": 40_000, "shot-still": 1_000_000, "shot-video": 8_000_000 }, 23);
  let sends = 0;
  const media: StudioMediaRuntime = {
   release: w.release, clock, maxClockSkewMs: 1000, workerId: "cap-test", leaseMs: 60_000,
   transport: {
    async prepare(request) {
     const route = studioRouteFor(request.provider, request.operationClass);
     if (route === null) throw new Error("fake route unavailable");
     return { operationClass: request.operationClass, transport: { endpointId: route.endpointId, url: "https://vendor.test.invalid/submit", method: "POST", bodyDigest: operationInputDigest(request as unknown as Json) }, handle: request };
    },
    async send() { sends++; return { providerJobId: "fake", pending: true }; },
   },
   quotes: { async quote({ candidate }) { return { ...candidate, accountId: ACCOUNT, ref: `${candidate.provider}/${candidate.model}`, maximumMicroUsd: slot.maximumMicros + 1, source: "provider_facts", current: true }; } },
   artifacts: new MemoryArtifacts(), credentials: { forOperation: async () => "fake", forRead: async () => "fake" },
   pricing: { trustedTariffKeys: {}, quoteMaxAgeMs: null }, measuredDuration: async () => null, downloadMedia: async () => { throw new Error("unexpected download"); },
  };
  const opId = hostedOperationId(ADDRESS.productionId, job.logicalStepId, 0);
  expect((await advanceStudioMediaJob(w.db, ADDRESS, actionId, media)).kind).toBe("held");
  expect((await readStudioMediaJob(w.db, ADDRESS, actionId)).outcome).toMatchObject({ outcome: "held", reason: "spend_refused" });
  expect(await w.db.get(hostedOperationPath(ACCOUNT, opId))).toBeNull();
  expect(await w.db.get(reservationPath(ACCOUNT, opId))).toBeNull();
  expect(await readStudioCallBudget(w.db, ADDRESS, budgetId)).toEqual(before);
  expect(sends).toBe(0);
 });

 test("changed study inputs record the call but hold the changed work for a new price", async () => {
  const w = await acceptedCandidate(true);
  const current = await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "constraints" });
  const content = current?.content;
  if (!current || content === null || typeof content !== "object" || Array.isArray(content)
   || content.timebase === null || typeof content.timebase !== "object" || Array.isArray(content.timebase)) throw new Error("picture constraints missing");
  await writeStudioArtifact(w.db, {
   ...ADDRESS, artifactId: "constraints", type: "constraints", baseRevision: current.revision.revision,
   content: { ...content, timebase: { ...content.timebase, resolution: { width: 640, height: 360 } } }, author: owner, origin: "human_edit",
   summary: "Change picture resolution", lineage: { from: "human_input" }
  });
  await runIntent(w);
  await finalizeStudioShotAcceptance(w.rt, ADDRESS, w.act, null);
  expect((await readStudioShotAcceptance(w.db, ADDRESS, w.candidate.candidateId))?.state).toBe("recorded");
  expect((await readStageCalls(w.db, ADDRESS, "shot-plan")).filter((call) => call.id === w.pending.callId)).toHaveLength(1);
  expect(await readStudioCallBudget(w.db, ADDRESS, studioCallBudgetId("stage_call", w.pending.callId))).toMatchObject({ ceilingMicros: w.pending.ceilingMicros });
  expect(await readStudioStudyRequest(w.db, ADDRESS, "storyboard")).toMatchObject({ trigger: `call:${w.pending.callId}`, state: "held", priceNeeded: true });
  expect((await w.db.listActions(ACCOUNT, ADDRESS.productionId)).some((action) => action.kind === STUDIO_MEDIA_ACTION_KIND)).toBe(false);
 });

 test("a completed quoted study may shrink the work without changing the accepted ceiling", async () => {
  const w = await acceptedCandidate(true);
  const study = w.pending.studies[0];
  if (study === undefined) throw new Error("quoted study missing");
  const previous = await readStudioArtifact(w.db, { ...ADDRESS, artifactId: study.artifactId });
  const state = await loadStudioBindingState(w.db, ADDRESS, w.release);
  const input = studioArtifactInputDigest(state, study.artifactId);
  if (!input.ok) throw new Error("study inputs unavailable");
  const digest = studioDigest("a completed previously authorized sketch");
  await w.db.transaction(async (tx) => {
   tx.create(hostedArtifactPath(ACCOUNT, digest), { digest, mediaType: "image/png", bytes: 4096, verifiedAtMs: clock() });
   tx.create(hostedArtifactProductionGrantPath(ACCOUNT, digest, ADDRESS.productionId), { digest, productionId: ADDRESS.productionId });
  });
  await writeStudioArtifact(w.db, {
   ...ADDRESS, artifactId: study.artifactId, type: "board-study", baseRevision: previous?.revision.revision ?? null,
   content: null, digest, inputDigest: input.digest, summary: "The already authorized study finished", author: { kind: "system", component: "studio.render" },
   origin: "generation", operationId: `operation-${studioDigest("prior study").slice(7)}`, lineage: { from: "no_recording_content" },
   generator: { provider: "fal", model: "fal-ai/flux/dev", parametersDigest: studioDigest("parameters"), promptDigest: studioDigest("prompt"), catalogRevision: loadProviderCatalog().revision }
  }, { clock });
  await runIntent(w);
  await finalizeStudioShotAcceptance(w.rt, ADDRESS, w.act, null);
  expect((await readStudioShotAcceptance(w.db, ADDRESS, w.candidate.candidateId))?.state).toBe("recorded");
  expect(await readStudioCallBudget(w.db, ADDRESS, studioCallBudgetId("stage_call", w.pending.callId))).toMatchObject({ ceilingMicros: w.pending.ceilingMicros });
  expect(await readStudioStudyRequest(w.db, ADDRESS, "storyboard")).toMatchObject({ trigger: `call:${w.pending.callId}`, state: "active" });
  expect((await readStudioStudyRequest(w.db, ADDRESS, "storyboard"))?.priceNeeded).toBeUndefined();
 });

 test("an executor change remains held within a reviewed epoch and its exact journal token", async () => {
  const w = await acceptedCandidate(true);
  await runIntent(w);
  await ensureStudioTitle(w.db, ADDRESS, "A local production");
  await ensureStudioIndexEntry(w.db, ACCOUNT, ADDRESS.productionId, new Date(clock()).toISOString());
  await w.db.transaction(async (tx) => tx.set(studioChangeSendReadinessPath(ADDRESS), TEST_READINESS));
  const rt = withSimulatedHoldWriterCutover(runtimeWithFixedReadiness(w.rt));
  const allowed = async () => true;
  await w.db.transaction(async (tx) => tx.set(studioResumeHoldPath(ADDRESS), { format: STUDIO_RESUME_HOLD_FORMAT, holdId: randomUUID(), archivedAt: new Date(clock()).toISOString(), archivedBy: owner, source: { kind: "legacy_archive_entry" }, state: "held" }));
  const preview = await readStudioResumeView(rt, ADDRESS, owner, allowed);
  await resumeStudioProduction(rt, ADDRESS, owner, preview, allowed);
  const release = await readStudioResumeAct(w.db, ADDRESS, preview.holdId);
  if (release?.format !== "studio-resume-act-v2") throw new Error("reviewed release missing");
  await setAgentExecutor(rt, { accountId: ACCOUNT }, { person: owner, executor: "studio", expectedRevision: 0 });
  const source = { kind: "journal" as const, ...w.accepted.token };
  const before = await w.db.listActions(ACCOUNT, ADDRESS.productionId);
  expect(await afterStudioAct(rt, ADDRESS, w.act, null, { release, source })).toBe("stopped");
  await expect(afterStudioAct(rt, ADDRESS, w.act, preview.holdId, { release, source: { ...source, tokenId: randomUUID() } }))
   .rejects.toThrow("reviewed journal token changed");
  expect((await readStudioShotAcceptance(w.db, ADDRESS, w.candidate.candidateId))?.state).toBe("pending");
  expect((await readStudioActJournal(w.db, ADDRESS))?.entries[w.accepted.token.key]?.tokenId).toBe(w.accepted.token.tokenId);
  await noAuthority(w);
  expect(await deliverStudioJournalAct(rt, ADDRESS, w.accepted.token, preview.holdId)).toBe("waiting");
  expect((await readStudioShotAcceptance(w.db, ADDRESS, w.candidate.candidateId))?.state).toBe("pending");
  expect((await readStudioActJournal(w.db, ADDRESS))?.entries[w.accepted.token.key]?.tokenId).toBe(w.accepted.token.tokenId);
  expect(await w.db.listActions(ACCOUNT, ADDRESS.productionId)).toEqual(before);
  await noAuthority(w);
 });

 test("reviewed Resume from a persisted pending hold names only its exact acceptance and token", async () => {
  const w = await acceptedCandidate(true);
  await runIntent(w);
  await ensureStudioTitle(w.db, ADDRESS, "A local production");
  await ensureStudioIndexEntry(w.db, ACCOUNT, ADDRESS.productionId, new Date(clock()).toISOString());
  await w.db.transaction(async (tx) => tx.set(studioChangeSendReadinessPath(ADDRESS), TEST_READINESS));
  const rt = withSimulatedHoldWriterCutover(runtimeWithFixedReadiness(w.rt));
  const allowed = async () => true;
  // A persisted retained hold exercises the recovery rail without pretending Pause permits active continuations.
  await w.db.transaction(async (tx) => tx.set(studioResumeHoldPath(ADDRESS), { format: STUDIO_RESUME_HOLD_FORMAT, holdId: randomUUID(), archivedAt: new Date(clock()).toISOString(), archivedBy: owner, source: { kind: "legacy_archive_entry" }, state: "held" }));
  const preview = await readStudioResumeView(rt, ADDRESS, owner, allowed);
  expect(preview.refusal).toBeNull();
  await resumeStudioProduction(rt, ADDRESS, owner, preview, allowed);
  const release = await readStudioResumeAct(w.db, ADDRESS, preview.holdId);
  if (release?.format !== "studio-resume-act-v2") throw new Error("reviewed release missing");
  const named = release.shotAcceptances?.find((item) => item.candidateId === w.candidate.candidateId);
  if (named === undefined) throw new Error("pending acceptance was not named");
  expect(named).toMatchObject({ callId: w.pending.callId, journal: w.accepted.token });
  expect(studioResumeShotAcceptanceMatches(release, preview.holdId, named)).toBe(true);
  expect(studioResumeShotAcceptanceMatches(release, preview.holdId, { ...named, acceptanceDigest: studioDigest("other") })).toBe(false);
  expect(studioResumeShotAcceptanceMatches(release, preview.holdId, { ...named, journal: { ...named.journal, tokenId: "00000000-0000-4000-8000-000000000000" } })).toBe(false);
  const source = { kind: "journal" as const, ...w.accepted.token };
  await expect(finalizeStudioShotAcceptance(rt, ADDRESS, w.act, preview.holdId, { release, source: { ...source, tokenId: "00000000-0000-4000-8000-000000000000" } })).rejects.toMatchObject({ name: "StudioProductionWaiting" });
  await noAuthority(w);
  await finalizeStudioShotAcceptance(rt, ADDRESS, w.act, preview.holdId, { release, source });
  const callAct = { kind: "stage_call", stageId: "shot-plan", callId: w.pending.callId } as const;
  const derived = (await readStudioActJournal(w.db, ADDRESS))?.entries[studioDigest(callAct)];
  if (derived === undefined) throw new Error("derived call journal missing");
  expect(derived.shotAcceptanceOrigin).toEqual(named);
  expect(studioJournalEntryHeld(derived, preview.holdId, release)).toBe(false);
  expect(studioJournalEntryHeld({ ...derived, shotAcceptanceOrigin: { ...named, acceptanceDigest: studioDigest("other") } }, preview.holdId, release)).toBe(true);
  expect(await deliverStudioJournalAct(rt, ADDRESS, w.accepted.token, preview.holdId)).toBe("delivered");
  expect((await readStudioActJournal(w.db, ADDRESS))?.entries[w.accepted.token.key]).toBeUndefined();
  const resumedScope = { release, source: { kind: "journal" as const, key: derived.key, tokenId: derived.tokenId, shotAcceptance: named } };
  await assertStudioReplayScope(w.db, ADDRESS, preview.holdId, resumedScope);
  await expect(assertStudioReplayScope(w.db, ADDRESS, preview.holdId, { release, source: { ...resumedScope.source, shotAcceptance: { ...named, acceptanceDigest: studioDigest("other") } } })).rejects.toThrow("reviewed shot acceptance changed");
  await finalizeStudioShotAcceptance(rt, ADDRESS, w.act, preview.holdId, { release, source });
  expect((await readStageCalls(w.db, ADDRESS, "shot-plan")).filter((call) => call.id === w.pending.callId)).toHaveLength(1);
 });
});


if (process.env.BAKLOT_SHOT_FINALIZER_PACK === "1") {
 describe("shot-plan call executor fence", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
   for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function confirmedPrice(view: { startsDigest?: string }) {
   if (!view.startsDigest) throw new Error("the owner was not offered a price to confirm");
   return view.startsDigest;
  }

  function boardStore(db: MemoryStateDatabase) {
   const cacheDir = mkdtempSync(join(tmpdir(), "shot-exec-fence-"));
   tempDirs.push(cacheDir);
   return createStudioMediaStore({ db, bucket: "shot-exec-fence", driver: new MemoryGcsStorageDriver(), cacheDir, probe: async () => { throw new Error("images need no probe"); } });
  }

  async function ordinaryWorld() {
   const db = new MemoryStateDatabase();
   const catalog = loadProviderCatalog();
   const classRouting = defaultClassRoutingRecords({ productionId: ADDRESS.productionId, catalog: (c) => catalog.forClass(c) }).records;
   await commissionStudioProduction(db, { ...ADDRESS, budgetLimitMicros: 20_000_000, policy: f3Policy(), classRouting }, { clock });
   await ensureStudioIndexEntry(db, ACCOUNT, ADDRESS.productionId, new Date(clock()).toISOString());
   await placeStudioProduction(db, ADDRESS, owner, { client: { projectId: "own" }, part: null }, null, { clock });
   for (const doc of f3Documents()) {
    await writeStudioArtifact(db, {
     lineage: { from: "human_input" }, ...ADDRESS, artifactId: doc.artifactId, type: doc.type,
     baseRevision: null, content: doc.content, author: owner, origin: "human_edit", summary: "Ordinary world",
    }, { clock });
   }
   const release = f3Release();
   await acceptStage(db, "pages", release, ADDRESS, owner);
   await acceptStage(db, "direction-book", release, ADDRESS, owner);
   await setOperationCaps(db, { "board-study": 40_000, "poc-study": 40_000, "model-review": 40_000, "agent-authoring": 40_000, "shot-still": 1_000_000, "shot-video": 8_000_000 }, 22);
   await ensureStudioTitle(db, ADDRESS, "Ordinary shot executor world");
   await db.transaction(async (tx) => {
    tx.set(studioChangeSendReadinessPath(ADDRESS), TEST_READINESS);
    tx.set(`providerCredentials/${hostedCredentialDocumentId(ACCOUNT, "fal")}`, { schema: 1, revision: 1, state: "active" });
   });
   const store = boardStore(db);
   const providerSends: StudioMediaRequest[] = [];
   let productionDispatches = 0;
   const baseRt = withSimulatedHoldWriterCutover(runtimeWithFixedReadiness(studioRuntime(db, release)));
   const rt = {
    ...baseRt,
    media: { ...baseRt.media!, store, jobs: { start: async () => true } },
    production: { afterAct: async () => { productionDispatches++; return { enqueued: [], opened: [], held: [] }; } },
   };
   const mediaRt: StudioMediaRuntime = {
    release, clock, maxClockSkewMs: 1_000, workerId: "shot-exec-fence-worker", leaseMs: 60_000,
    transport: {
     async prepare(request) {
      if (!("kind" in request)) throw new Error("expected media request");
      const route = studioRouteFor(request.provider, request.operationClass);
      if (route === null) throw new Error("missing fake route");
      return { operationClass: request.operationClass, transport: { endpointId: route.endpointId, url: "https://vendor.test.invalid/submit", method: "POST", bodyDigest: operationInputDigest(request as unknown as Json) }, handle: request };
     },
     async send(prepared) {
      providerSends.push(prepared.handle as StudioMediaRequest);
      return { providerJobId: `fal-req-${providerSends.length}`, result: { bytes: syntheticPng(320, 180), mediaType: "image/png" } };
     },
    },
    quotes: { async quote({ candidate }) { return { ...candidate, accountId: ACCOUNT, ref: `${candidate.provider}/${candidate.model}`, maximumMicroUsd: 10_000, source: "provider_facts", current: true }; } },
    artifacts: store.artifactStore({ ...ADDRESS, unitId: "test", operation: "fixture" }),
    resultStore: (grant, guard) => store.artifactStore(grant, guard),
    credentials: { forOperation: async () => "fake-key", forRead: async () => "fake-key" },
    pricing: { trustedTariffKeys: {}, quoteMaxAgeMs: null },
    catalog: () => loadProviderCatalog(),
    measuredDuration: async () => null,
    downloadMedia: async () => { throw new Error("unexpected download"); },
   };
   const options: StudioStageViewOptions = { reads: { release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" };
   return {
    db, release, rt, mediaRt, options,
    providerSends: () => providerSends.length,
    productionDispatches: () => productionDispatches,
   };
  }

  /** Commit a real front-door call whose journal delivery is interrupted right after the commit transaction. */
  async function commitFrontDoorInterrupted(
   w: Awaited<ReturnType<typeof ordinaryWorld>>,
   stageId: "shot-plan" | "directions",
   call: "accept" | "send_back",
   requireFiniteCeiling = true,
  ) {
   const view = await readStudioStageCallView(w.rt, ADDRESS, owner, stageId, w.options);
   if (requireFiniteCeiling && call === "accept") expect(typeof view.startsCeilings?.accept).toBe("number");
   let committed = false;
   const journalPath = studioActJournalPath(ADDRESS);
   const interruptedDb: StateDatabase = {
    get: <T>(path: string) => {
     if (committed && path === journalPath) return Promise.reject(new Error("interrupted after commit"));
     return w.db.get<T>(path);
    },
    listActions: w.db.listActions.bind(w.db),
    transaction: async <T>(body: (tx: StateTransaction) => Promise<T>) => {
     const out = await w.db.transaction(body);
     committed = true;
     return out;
    },
   };
   const result = await studioStageCall({ ...w.rt, db: interruptedDb }, ADDRESS, {
    person: owner, stageId, call, viewDigest: view.viewDigest, startsDigest: confirmedPrice(view), expectedEpoch: null,
   }, w.options);
   expect(committed).toBe(true);
   if (result.callId === null) throw new Error("expected stage call id");
   const journal = await readStudioActJournal(w.db, ADDRESS);
   const token = Object.values(journal?.entries ?? {}).find((entry) => entry.act.kind === "stage_call" && entry.act.stageId === stageId && entry.act.callId === result.callId);
   if (token === undefined) throw new Error("expected committed act journal token");
   return { callId: result.callId, token, view };
  }

  test("ordinary front-door accept interrupted after commit waits across Studio switch and switch-back with zero dispatches or reservations", async () => {
   const w = await ordinaryWorld();
   const { callId, token } = await commitFrontDoorInterrupted(w, "shot-plan", "accept");
   expect(await readStudioCallExecutor(w.db, ADDRESS, callId, "shot-plan")).toEqual({
    format: "studio-call-executor-v1", productionId: ADDRESS.productionId, callId, stageId: "shot-plan", executor: { choice: "assistant", revision: 0 },
   });
   const budgetId = studioCallBudgetId("stage_call", callId);
   const budgetBefore = await readStudioCallBudget(w.db, ADDRESS, budgetId);
   expect(budgetBefore?.ceilingMicros).toBeGreaterThan(0);
   const requestBefore = await readStudioStudyRequest(w.db, ADDRESS, "storyboard");
   expect(requestBefore).toMatchObject({ trigger: `call:${callId}`, state: "active", callStageId: "shot-plan" });
   const productionBefore = await w.db.get<Production>(hostedProductionPath(ACCOUNT, ADDRESS.productionId));
   const prodBudgetBefore = await w.db.get<Budget>(productionBudgetPath(ACCOUNT, ADDRESS.productionId));
   expect(prodBudgetBefore?.reservedMicros).toBe(0);
   expect(w.productionDispatches()).toBe(0);
   expect(w.providerSends()).toBe(0);

   await setAgentExecutor(w.rt, { accountId: ACCOUNT }, { person: owner, executor: "studio", expectedRevision: 0 });
   expect(await deliverStudioJournalAct(w.rt, ADDRESS, token, null)).toBe("waiting");
   expect(w.productionDispatches()).toBe(0);
   expect(w.providerSends()).toBe(0);
   expect(await w.db.get<Production>(hostedProductionPath(ACCOUNT, ADDRESS.productionId))).toEqual(productionBefore);
   expect(await outstandingStudioActions(w.db, ADDRESS)).toEqual([]);
   expect(await readStudioCallBudget(w.db, ADDRESS, budgetId)).toEqual(budgetBefore);
   expect(await readStudioStudyRequest(w.db, ADDRESS, "storyboard")).toEqual(requestBefore);
   expect((await readStudioActJournal(w.db, ADDRESS))?.entries[token.key]).toMatchObject({
    tokenId: token.tokenId, dueAtMs: clock() + STUDIO_WAITING_RETRY_MS, failures: 0,
   });
   expect((await w.db.get<Budget>(productionBudgetPath(ACCOUNT, ADDRESS.productionId)))?.reservedMicros).toBe(0);

   // Direct study pass waits and queues nothing.
   expect(await advanceStudioStudyPass(w.rt, ADDRESS, null)).toEqual({ boardChanged: false, held: false });
   expect(await advanceStudioStudyRequests(w.rt, ADDRESS, null)).toBe(false);
   expect((await outstandingStudioActions(w.db, ADDRESS)).some((action) => action.kind === STUDIO_MEDIA_ACTION_KIND)).toBe(false);
   expect(w.providerSends()).toBe(0);

   // Sweep of a re-priced request (priceWake set on storyboard request) also waits and queues nothing.
   const planned = await planStudioStudies(w.rt, ADDRESS, "storyboard", { preview: true });
   if (planned.kind !== "jobs" || planned.jobs.length === 0) throw new Error("expected planned storyboard jobs");
   await w.db.transaction(async (tx) => {
    const current = await readStudioStudyRequest(tx, ADDRESS, "storyboard");
    if (current === null) throw new Error("storyboard request missing");
    tx.set(studioStudyRequestPath(ADDRESS, "storyboard"), {
     ...current,
     priceWake: {
      epoch: null, budgetId,
      jobs: planned.jobs.map((job) => ({ logicalStepId: job.logicalStepId, inputDigest: job.inputDigest, ...(job.workDigest === undefined ? {} : { workDigest: job.workDigest }) })),
     },
    });
   });
   expect(await resumeStudioStudyRequest(w.rt, ADDRESS, (await readStudioStudyRequest(w.db, ADDRESS, "storyboard"))!, null, clock() + 60_000)).toEqual({
    outcome: "waiting", reason: "the executor changed after this Shot list was accepted",
   });
   expect((await outstandingStudioActions(w.db, ADDRESS)).some((action) => action.kind === STUDIO_MEDIA_ACTION_KIND)).toBe(false);
   expect(w.providerSends()).toBe(0);

   // Continuation preview is blocked with no study jobs; switching back (revision 2) remains held across every rail.
   const blockedContinuation = await prepareStudioStudyContinuation(w.rt, ADDRESS, (await readStudioStudyRequest(w.db, ADDRESS, "storyboard"))!);
   expect(blockedContinuation).toMatchObject({ availability: "blocked", jobs: [] });
   await setAgentExecutor(w.rt, { accountId: ACCOUNT }, { person: owner, executor: "assistant", expectedRevision: 1 });
   const retryRt = { ...w.rt, clock: () => clock() + STUDIO_WAITING_RETRY_MS };
   expect(await deliverStudioJournalAct(retryRt, ADDRESS, token, null)).toBe("waiting");
   expect(await advanceStudioStudyRequests(retryRt, ADDRESS, null)).toBe(false);
   expect(await resumeStudioStudyRequest(retryRt, ADDRESS, (await readStudioStudyRequest(w.db, ADDRESS, "storyboard"))!, null, clock() + STUDIO_WAITING_RETRY_MS + 60_000)).toEqual({
    outcome: "waiting", reason: "the executor changed after this Shot list was accepted",
   });
   expect(await prepareStudioStudyContinuation(retryRt, ADDRESS, (await readStudioStudyRequest(w.db, ADDRESS, "storyboard"))!)).toMatchObject({
    availability: "blocked", jobs: [],
   });
   expect(w.productionDispatches()).toBe(0);
   expect(w.providerSends()).toBe(0);
   expect((await w.db.get<Budget>(productionBudgetPath(ACCOUNT, ADDRESS.productionId)))?.reservedMicros).toBe(0);
   expect((await outstandingStudioActions(w.db, ADDRESS)).some((action) => action.kind === STUDIO_MEDIA_ACTION_KIND)).toBe(false);

   // Archive, restore, and Resume under the new revision also keeps the study blocked and the scoped journal delivery waiting.
   const resumedRt = { ...w.rt, clock: () => clock() + 2 * STUDIO_WAITING_RETRY_MS };
   await archiveStudioProduction(resumedRt, ADDRESS, owner);
   await restoreStudioProduction(resumedRt, ADDRESS, owner);
   const resumeView = await readStudioResumeView(resumedRt, ADDRESS, owner, async () => true);
   expect(resumeView.items).toContainEqual(expect.objectContaining({ id: "study:storyboard", availability: "blocked" }));
   await resumeStudioProduction(resumedRt, ADDRESS, owner, resumeView, async () => true);
   const release = await readStudioResumeAct(w.db, ADDRESS, resumeView.holdId);
   if (release?.format !== "studio-resume-act-v2") throw new Error("expected resume release");
   expect(release.studies ?? []).toEqual([]);
   expect(await deliverStudioJournalAct(resumedRt, ADDRESS, token, resumeView.holdId)).toBe("waiting");
   expect(await resumeStudioStudyRequest(resumedRt, ADDRESS, (await readStudioStudyRequest(w.db, ADDRESS, "storyboard"))!, resumeView.holdId, clock() + 2 * STUDIO_WAITING_RETRY_MS + 60_000)).toMatchObject({
    outcome: "waiting",
   });
   expect(w.productionDispatches()).toBe(0);
   expect(w.providerSends()).toBe(0);
  });

  test("a switch after viewing the price refuses the call before writing", async () => {
   const front = await ordinaryWorld();
   const frontView = await readStudioStageCallView(front.rt, ADDRESS, owner, "shot-plan", front.options);
   const callsBefore = await readStageCalls(front.db, ADDRESS, "shot-plan");
   const journalBefore = await readStudioActJournal(front.db, ADDRESS);
   await setAgentExecutor(front.rt, { accountId: ACCOUNT }, { person: owner, executor: "studio", expectedRevision: 0 });
   await expect(studioStageCall(front.rt, ADDRESS, {
    person: owner, stageId: "shot-plan", call: "accept", viewDigest: frontView.viewDigest, startsDigest: confirmedPrice(frontView), expectedEpoch: null,
   }, front.options)).rejects.toMatchObject({ code: "price_changed" });
   expect(await readStageCalls(front.db, ADDRESS, "shot-plan")).toEqual(callsBefore);
   expect(await readStudioActJournal(front.db, ADDRESS)).toEqual(journalBefore);
   expect(await readStudioStudyRequest(front.db, ADDRESS, "storyboard")).toBeNull();
  });

  test("a switch after the Resume preview invalidates the study snapshot", async () => {
   const snap = await ordinaryWorld();
   const { callId: snapCallId } = await commitFrontDoorInterrupted(snap, "shot-plan", "accept");
   await archiveStudioProduction(snap.rt, ADDRESS, owner);
   await restoreStudioProduction(snap.rt, ADDRESS, owner);
   const continuationAtPreview = await prepareStudioStudyContinuation(snap.rt, ADDRESS, (await readStudioStudyRequest(snap.db, ADDRESS, "storyboard"))!);
   expect(continuationAtPreview?.availability).toBe("ready");
   const preview = await readStudioResumeView(snap.rt, ADDRESS, owner, async () => true);
   expect(preview.refusal).toBeNull();
   expect(preview.items).toContainEqual(expect.objectContaining({ id: "study:storyboard", availability: "ready" }));
   await setAgentExecutor(snap.rt, { accountId: ACCOUNT }, { person: owner, executor: "studio", expectedRevision: 0 });
   await expect(snap.db.transaction((tx) => continuationAtPreview!.revalidate(tx))).rejects.toThrow("resume snapshot moved");
   await expect(resumeStudioProduction(snap.rt, ADDRESS, owner, preview, async () => true)).rejects.toMatchObject({ code: "preview_changed" });
   expect(await readStudioResumeAct(snap.db, ADDRESS, preview.holdId)).toBeNull();
   expect(snap.providerSends()).toBe(0);
   expect(await readStudioCallExecutor(snap.db, ADDRESS, snapCallId, "shot-plan")).toMatchObject({ executor: { choice: "assistant", revision: 0 } });
  });

  test("a switch before enqueue stops the study even when the input omits its authorization", async () => {
   const mut = await ordinaryWorld();
   const { callId: mutCallId } = await commitFrontDoorInterrupted(mut, "shot-plan", "accept");
   let switchedBeforeEnqueue = false;
   const racingDb: StateDatabase = {
    get: mut.db.get.bind(mut.db),
    listActions: mut.db.listActions.bind(mut.db),
    transaction: async <T>(body: (tx: StateTransaction) => Promise<T>) => {
     if (!switchedBeforeEnqueue) {
      switchedBeforeEnqueue = true;
      await setAgentExecutor(mut.rt, { accountId: ACCOUNT }, { person: owner, executor: "studio", expectedRevision: 0 });
     }
     return mut.db.transaction(body);
    },
   };
   await expect(advanceStudioStudyRequests({ ...mut.rt, db: racingDb }, ADDRESS, null)).rejects.toThrow("the executor changed after this Shot list was accepted");
   expect(switchedBeforeEnqueue).toBe(true);
   expect((await outstandingStudioActions(mut.db, ADDRESS)).some((action) => action.kind === STUDIO_MEDIA_ACTION_KIND)).toBe(false);
   expect((await readStudioStudyRequest(mut.db, ADDRESS, "storyboard"))?.lastActionId).toBeUndefined();
   expect(mut.providerSends()).toBe(0);
   const jobs = await planStudioStudies(mut.rt, ADDRESS, "storyboard", { preview: true });
   if (jobs.kind !== "jobs" || jobs.jobs.length === 0) throw new Error("expected planned jobs");
   const { studyAuthorization, ...unbound } = jobs.jobs[0]!.input;
   expect(studyAuthorization?.callId).toBe(mutCallId);
   for (const input of [jobs.jobs[0]!.input, unbound]) {
    await expect(enqueueStudioMediaJob(mut.db, ADDRESS, input, {
     clock, expectedWorkEpoch: null, spendBudgetId: studioCallBudgetId("stage_call", mutCallId),
    })).rejects.toThrow("the executor changed after this Shot list was accepted");
   }
   expect((await outstandingStudioActions(mut.db, ADDRESS)).some((action) => action.kind === STUDIO_MEDIA_ACTION_KIND)).toBe(false);
   expect(mut.providerSends()).toBe(0);
  });

  test("a switch between the journal check and production handoff stops dispatch", async () => {
   const w = await ordinaryWorld();
   const { token } = await commitFrontDoorInterrupted(w, "shot-plan", "accept");
   const production = STUDIO_AFTER_ACT_STEPS.find((step) => step.name === "production")!;
   await setAgentExecutor(w.rt, { accountId: ACCOUNT }, { person: owner, executor: "studio", expectedRevision: 0 });
   await expect(production.run(w.rt, ADDRESS, token.act, null)).rejects.toBeInstanceOf(StudioProductionWaiting);
   expect(w.productionDispatches()).toBe(0);
  });

  test("a changed executor blocks candidate studies with or without a separate call record", async () => {
   const cand = await acceptedCandidate(true);
   await runIntent(cand);
   await finalizeStudioShotAcceptance(cand.rt, ADDRESS, cand.act, null);
   expect(await readStudioCallExecutor(cand.db, ADDRESS, cand.pending.callId, "shot-plan")).toEqual({
    format: "studio-call-executor-v1", productionId: ADDRESS.productionId, callId: cand.pending.callId, stageId: "shot-plan", executor: { choice: "assistant", revision: 0 },
   });
   await setAgentExecutor(cand.rt, { accountId: ACCOUNT }, { person: owner, executor: "studio", expectedRevision: 0 });
   expect(await advanceStudioStudyRequests(cand.rt, ADDRESS, null)).toBe(false);
   expect(await prepareStudioStudyContinuation(cand.rt, ADDRESS, (await readStudioStudyRequest(cand.db, ADDRESS, "storyboard"))!)).toMatchObject({
    availability: "blocked", jobs: [],
   });
   // Legacy candidate acceptance without callExecutors record still waits via shotAcceptance.executor.
   await cand.db.transaction(async (tx) => tx.delete(studioCallExecutorPath(ADDRESS, cand.pending.callId)));
   expect(await readStudioCallExecutor(cand.db, ADDRESS, cand.pending.callId, "shot-plan")).toBeNull();
   expect(await advanceStudioStudyRequests(cand.rt, ADDRESS, null)).toBe(false);
   expect(await prepareStudioStudyContinuation(cand.rt, ADDRESS, (await readStudioStudyRequest(cand.db, ADDRESS, "storyboard"))!)).toMatchObject({
    availability: "blocked", jobs: [],
   });

   // The earliest candidates recorded sketch prices but no authority for executor-dependent work.
   const prior = await readStudioShotAcceptance(cand.db, ADDRESS, cand.candidate.candidateId);
   if (prior?.state !== "recorded") throw new Error("expected a recorded shot acceptance");
   const { slots: _slots, executor: _executor, readSlotsComplete: _reads, ...preSlot } = prior;
   await cand.db.transaction(async (tx) => tx.set(studioShotAcceptancePath(ADDRESS, prior.candidateId), preSlot));
   await expect(afterStudioAct(cand.rt, ADDRESS, { kind: "stage_call", stageId: "shot-plan", callId: prior.callId }, null)).rejects.toBeInstanceOf(StudioProductionWaiting);
   expect((await readAgentWorkIndex(cand.db, ADDRESS)).open).toEqual([]);
  });

  test("a Shot list sent back under the previous executor queues no agent work", async () => {
   const ordinaryBack = await ordinaryWorld();
   const stage = loadStudioStageRegistry().byId["shot-plan"];
   const { binding, source } = await readStageBinding(ordinaryBack.db, ADDRESS, stage, ordinaryBack.release);
   const callsHead = await readStageCallsHead(ordinaryBack.db, ADDRESS, "shot-plan");
   const notesHead = await readStageNotesHead(ordinaryBack.db, ADDRESS, "shot-plan");
   const calls = await readStageCalls(ordinaryBack.db, ADDRESS, "shot-plan", callsHead);
   const records = await readStageNotes(ordinaryBack.db, ADDRESS, "shot-plan", notesHead);
   const notes = noteStates(records, await readStageNoteSends(ordinaryBack.db, ADDRESS, "shot-plan", calls));
   const current = stageCallState(calls, binding.digest);
   const noteView = {
    stageId: "shot-plan" as const, decisionStage: false, waiting: true, version: null, binding,
    viewDigest: stageViewDigest({ binding, status: { stamp: "waiting_human", word: "Waiting for you" }, notes, current, decisionViewDigest: null }),
    fence: stageCallFence(binding, callsHead, notesHead, source),
   };
   await pinStageNote(ordinaryBack.rt, ADDRESS, { expectedEpoch: null, person: owner, clientViewDigest: noteView.viewDigest, view: noteView, body: "Tighten the opening shot." });
   const { callId: ordBackCallId, token: ordBackToken } = await commitFrontDoorInterrupted(ordinaryBack, "shot-plan", "send_back");
   expect(await readStudioCallExecutor(ordinaryBack.db, ADDRESS, ordBackCallId, "shot-plan")).toMatchObject({
    stageId: "shot-plan", callId: ordBackCallId, executor: { choice: "assistant", revision: 0 },
   });
   await setAgentExecutor(ordinaryBack.rt, { accountId: ACCOUNT }, { person: owner, executor: "studio", expectedRevision: 0 });
   expect(await deliverStudioJournalAct(ordinaryBack.rt, ADDRESS, ordBackToken, null)).toBe("waiting");
   expect((await readAgentWorkIndex(ordinaryBack.db, ADDRESS)).open).toEqual([]);
   expect(ordinaryBack.productionDispatches()).toBe(0);
  });

  test("sending a candidate back checks the executor at confirmation and replay", async () => {
   const candBack = await draftCandidate(true);
   await ensureStudioTitle(candBack.db, ADDRESS, "Candidate send back test");
   const candStageView = await readStudioStageView(candBack.rt, ADDRESS, owner, "shot-plan", { reads: { release: candBack.release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" });
   await studioPinStageNote(candBack.rt, ADDRESS, {
    person: owner, stageId: "shot-plan", viewDigest: candStageView.candidate!.viewDigest, body: "Revise shot 2 camera.",
    expectedEpoch: null, candidate: { candidateId: candBack.candidate.candidateId, viewDigest: candStageView.candidate!.viewDigest },
   }, { reads: { release: candBack.release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" });
   const sentView = await readStudioStageCallView(candBack.rt, ADDRESS, owner, "shot-plan", { reads: { release: candBack.release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" });
   const candPage = await readStudioAgentCandidateView(candBack.rt, ADDRESS, { person: owner, candidateId: candBack.candidate.candidateId });
   // Front-door race check on candidate send_back: switching executor after reading view refuses with price_changed.
   await setAgentExecutor(candBack.rt, { accountId: ACCOUNT }, { person: owner, executor: "studio", expectedRevision: 0 });
   await expect(studioStageCall(candBack.rt, ADDRESS, {
    person: owner, stageId: "shot-plan", call: "send_back", viewDigest: sentView.viewDigest,
    ...(sentView.startsDigest === undefined ? {} : { startsDigest: sentView.startsDigest }),
    candidate: { candidateId: candBack.candidate.candidateId, viewDigest: candPage.viewDigest }, expectedEpoch: null,
   }, { reads: { release: candBack.release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" })).rejects.toMatchObject({ code: "price_changed" });
   // Now send back cleanly under studio, interrupt before delivery, switch back to assistant (rev 2), and confirm waiting.
   const candBackPage = await readStudioAgentCandidateView(candBack.rt, ADDRESS, { person: owner, candidateId: candBack.candidate.candidateId });
   const candSent = await sendBackStudioAgentCandidate(candBack.rt, ADDRESS, {
    person: owner, candidateId: candBack.candidate.candidateId, viewDigest: candBackPage.viewDigest, expectedEpoch: null,
   });
   expect((await readStudioActJournal(candBack.db, ADDRESS))?.entries[candSent.token.key]?.tokenId).toBe(candSent.token.tokenId);
   expect(await readStudioCallExecutor(candBack.db, ADDRESS, candSent.callId, "shot-plan")).toMatchObject({
    format: "studio-call-executor-v1", callId: candSent.callId, stageId: "shot-plan", executor: { choice: "studio", revision: 1 },
   });
   await setAgentExecutor(candBack.rt, { accountId: ACCOUNT }, { person: owner, executor: "assistant", expectedRevision: 1 });
   expect(await deliverStudioJournalAct(candBack.rt, ADDRESS, candSent.token, candSent.epoch)).toBe("waiting");
   expect((await readAgentWorkIndex(candBack.db, ADDRESS)).open).toEqual([]);
  });

  test("malformed callExecutors identities and records fail closed across every reader and consumer", async () => {
   const w = await ordinaryWorld();
   const { callId, token } = await commitFrontDoorInterrupted(w, "shot-plan", "accept");
   expect(await readStudioCallExecutor(w.db, ADDRESS, `call_${"9".repeat(32)}`)).toBeNull();
   for (const badId of ["", "not_a_call", "call_../bad", "call_has spaces"]) {
    await expect(readStudioCallExecutor(w.db, ADDRESS, badId)).rejects.toThrow("invalid call executor identity");
   }
   const path = studioCallExecutorPath(ADDRESS, callId);
   for (const badValue of [
    "bad",
    { format: "other-v1", productionId: ADDRESS.productionId, callId, stageId: "shot-plan", executor: { choice: "assistant", revision: 0 } },
    { format: "studio-call-executor-v1", productionId: "other-prod", callId, stageId: "shot-plan", executor: { choice: "assistant", revision: 0 } },
    { format: "studio-call-executor-v1", productionId: ADDRESS.productionId, callId: "call_other", stageId: "shot-plan", executor: { choice: "assistant", revision: 0 } },
    { format: "studio-call-executor-v1", productionId: ADDRESS.productionId, callId, stageId: "brief", executor: { choice: "assistant", revision: 0 } },
    { format: "studio-call-executor-v1", productionId: ADDRESS.productionId, callId, stageId: "shot-plan", executor: { choice: "assistant", revision: -1 } },
    { format: "studio-call-executor-v1", productionId: ADDRESS.productionId, callId, stageId: "shot-plan", executor: { choice: "assistant", revision: 0 }, extra: true },
   ]) {
    await w.db.transaction(async (tx) => tx.set(path, badValue as unknown as Json));
    await expect(readStudioCallExecutor(w.db, ADDRESS, callId, "shot-plan")).rejects.toThrow("invalid call executor record");
    await expect(afterStudioAct(w.rt, ADDRESS, token.act, null)).rejects.toThrow("invalid call executor record");
    await expect(advanceStudioStudyRequests(w.rt, ADDRESS, null)).rejects.toThrow("invalid call executor record");
    await expect(prepareStudioStudyContinuation(w.rt, ADDRESS, (await readStudioStudyRequest(w.db, ADDRESS, "storyboard"))!)).rejects.toThrow("invalid call executor record");
   }
   // Malformed trigger identity on active storyboard study request fails closed.
   await w.db.transaction(async (tx) => {
    const current = await readStudioStudyRequest(tx, ADDRESS, "storyboard");
    tx.set(path, { format: "studio-call-executor-v1", productionId: ADDRESS.productionId, callId, stageId: "shot-plan", executor: { choice: "assistant", revision: 0 } });
    tx.set(studioStudyRequestPath(ADDRESS, "storyboard"), { ...current!, trigger: "call:bad_identity" });
   });
   await expect(advanceStudioStudyRequests(w.rt, ADDRESS, null)).rejects.toThrow("invalid call executor identity");
   await expect(prepareStudioStudyContinuation(w.rt, ADDRESS, (await readStudioStudyRequest(w.db, ADDRESS, "storyboard"))!)).rejects.toThrow("invalid call executor identity");
  });

  test("selecting the same executor preserves the price and delivers the storyboard once", async () => {
   const same = await ordinaryWorld();
   const { callId: sameCallId, token: sameToken } = await commitFrontDoorInterrupted(same, "shot-plan", "accept");
   const unchanged = await setAgentExecutor(same.rt, { accountId: ACCOUNT }, { person: owner, executor: "assistant", expectedRevision: 0 });
   expect(unchanged.revision).toBe(0);
   expect(await readAgentExecutor(same.db, ACCOUNT)).toEqual({ choice: "assistant", revision: 0 });
   expect(await deliverStudioJournalAct(same.rt, ADDRESS, sameToken, null)).toBe("delivered");
   expect(same.productionDispatches()).toBe(1);
   const [queuedAction] = await outstandingStudioActions(same.db, ADDRESS);
   expect(queuedAction?.kind).toBe(STUDIO_MEDIA_ACTION_KIND);
   expect((await advanceStudioMediaJob(same.db, ADDRESS, queuedAction!.id, same.mediaRt)).kind).toBe("finished");
   expect(same.providerSends()).toBe(1);
   expect(await readStudioCallExecutor(same.db, ADDRESS, sameCallId, "shot-plan")).toMatchObject({ executor: { choice: "assistant", revision: 0 } });
  });

  test("a held Shot list does not block the proof-of-concept studies", async () => {
   const mixed = await ordinaryWorld();
   await writeStudioArtifact(mixed.db, {
    lineage: { from: "human_input" }, ...ADDRESS, artifactId: "premise", type: "premise", baseRevision: null,
    content: { schemaVersion: 1, statement: "A quiet studio room changes with the light." }, author: owner, origin: "human_edit", summary: "Premise",
   }, { clock });
   await writeStudioArtifact(mixed.db, {
    lineage: { from: "human_input" }, ...ADDRESS, artifactId: "directions", type: "directions", baseRevision: null,
    content: { schemaVersion: 1, chosen: "warm", alternatives: { warm: { text: "Warm amber light." }, cold: { text: "Cold blue light." } } }, author: owner, origin: "human_edit", summary: "Directions",
   }, { clock });
   const { callId: heldCallId, token: heldToken } = await commitFrontDoorInterrupted(mixed, "shot-plan", "accept");
   await setAgentExecutor(mixed.rt, { accountId: ACCOUNT }, { person: owner, executor: "studio", expectedRevision: 0 });
   expect(await deliverStudioJournalAct(mixed.rt, ADDRESS, heldToken, null)).toBe("waiting");
   // Unrelated stage (directions) accepted after switch delivers and completes its proof-of-concept study despite held storyboard.
   const { callId: dirCallId, token: dirToken } = await commitFrontDoorInterrupted(mixed, "directions", "accept", false);
   expect(await readStudioCallExecutor(mixed.db, ADDRESS, dirCallId)).toBeNull();
   const sweepRt: StudioWorkRuntime = {
    db: mixed.db, clock, maxClockSkewMs: 1_000, workerId: "sweep-unrelated", leaseMs: 60_000, releaseKey: "release-key",
    async stepMedia(target, actionId, untilMs, epoch) { return (await advanceStudioMediaJob(mixed.db, target, actionId, { ...mixed.mediaRt, claimDeadlineMs: untilMs, expectedWorkEpoch: epoch ?? null })).kind; },
    async stepGeneration() { return "nothing"; },
    async afterWork(target, actionId, epoch, scope) { return afterStudioAct(mixed.rt, target, { kind: "action_finished", actionId }, epoch, scope); },
    deliverJournalAct: (target, token, epoch) => deliverStudioJournalAct(mixed.rt, target, token, epoch),
    async resumeGates() { },
    async reconcileUnknown() { return "held"; },
    async settle() { return 0; },
    async productions() { return [ADDRESS.productionId]; },
    resumeStudyRequest: (target, request, epoch, untilMs) => resumeStudioStudyRequest(mixed.rt, target, request, epoch, untilMs),
    log() { },
   };
   await sweepStudioWork(sweepRt, { budgetMs: 60_000 });
   expect((await readStudioActJournal(mixed.db, ADDRESS))?.entries[dirToken.key]).toBeUndefined();
   expect((await readStudioActJournal(mixed.db, ADDRESS))?.entries[heldToken.key]?.tokenId).toBe(heldToken.tokenId);
   expect(mixed.productionDispatches()).toBe(1);
   // Confirming the proof-of-concept study price under Studio completes proof-of-concept while storyboard stays held.
   const pocWaiting = await studioStudyAwaitingPrice(mixed.db, ADDRESS, "proof-of-concept");
   if (pocWaiting === null) throw new Error("expected proof-of-concept study awaiting price");
   const pocPrice = await studioStudyHeldPrice(mixed.rt, ADDRESS, pocWaiting.request);
   expect(typeof pocPrice.ceilingMicros).toBe("number");
   expect(await confirmStudioStudyPrice(mixed.rt, ADDRESS, { person: owner, stageId: "proof-of-concept", priceDigest: pocPrice.digest!, expectedEpoch: null })).toBe(true);
   await sweepStudioWork(sweepRt, { budgetMs: 60_000 });
   expect((await readStudioStudyRequest(mixed.db, ADDRESS, "proof-of-concept"))?.state).toBe("complete");
   expect(mixed.providerSends()).toBe(1);
   expect((await readStudioStudyRequest(mixed.db, ADDRESS, "storyboard"))?.trigger).toBe(`call:${heldCallId}`);
  });

  test("a new confirmation after a Shot list edit starts work under the selected executor", async () => {
   const freshWorld = await ordinaryWorld();
   const { callId: obsoleteCallId, token: obsoleteToken } = await commitFrontDoorInterrupted(freshWorld, "shot-plan", "accept");
   await setAgentExecutor(freshWorld.rt, { accountId: ACCOUNT }, { person: owner, executor: "studio", expectedRevision: 0 });
   expect(await deliverStudioJournalAct(freshWorld.rt, ADDRESS, obsoleteToken, null)).toBe("waiting");
   const shot2 = await readStudioArtifact(freshWorld.db, { ...ADDRESS, artifactId: "shot-contract/SH02" });
   if (!shot2?.content || typeof shot2.content !== "object" || Array.isArray(shot2.content)) throw new Error("SH02 missing");
   await writeStudioArtifact(freshWorld.db, {
    lineage: { from: "human_input" }, ...ADDRESS, artifactId: "shot-contract/SH02", type: "shot-contract",
    baseRevision: shot2.revision.revision, content: { ...shot2.content, prompt: "A warm lantern flickers on the table." },
    author: owner, origin: "human_edit", summary: "Update SH02",
   }, { clock });
   const freshView = await readStudioStageCallView(freshWorld.rt, ADDRESS, owner, "shot-plan", freshWorld.options);
   expect(freshView.waiting).toBe(true);
   const dispatchesBeforeFresh = freshWorld.productionDispatches();
   const fresh = await studioStageCall(freshWorld.rt, ADDRESS, {
    person: owner, stageId: "shot-plan", call: "accept", viewDigest: freshView.viewDigest, startsDigest: confirmedPrice(freshView), expectedEpoch: null,
   }, freshWorld.options);
   expect(fresh.callId).toBeDefined();
   expect(fresh.callId).not.toBe(obsoleteCallId);
   expect(await readStudioCallExecutor(freshWorld.db, ADDRESS, fresh.callId!, "shot-plan")).toMatchObject({
    executor: { choice: "studio", revision: 1 },
   });
   expect(freshWorld.productionDispatches()).toBe(dispatchesBeforeFresh + 1);
   expect((await readStudioStudyRequest(freshWorld.db, ADDRESS, "storyboard"))?.trigger).toBe(`call:${fresh.callId}`);
   const boardWaiting = await studioStudyAwaitingPrice(freshWorld.db, ADDRESS, "storyboard");
   if (boardWaiting !== null) {
    const boardPrice = await studioStudyHeldPrice(freshWorld.rt, ADDRESS, boardWaiting.request);
    expect(typeof boardPrice.ceilingMicros).toBe("number");
    expect(await confirmStudioStudyPrice(freshWorld.rt, ADDRESS, { person: owner, stageId: "storyboard", priceDigest: boardPrice.digest!, expectedEpoch: null })).toBe(true);
   } else {
    await advanceStudioStudyRequests(freshWorld.rt, ADDRESS, null);
   }
   expect((await outstandingStudioActions(freshWorld.db, ADDRESS)).some((action) => action.kind === STUDIO_MEDIA_ACTION_KIND)).toBe(true);
  });

  test("editing a held candidate permits a fresh confirmation without enabling unquoted hosted work", async () => {
   const candBlocked = await acceptedCandidate(true);
   await ensureStudioTitle(candBlocked.db, ADDRESS, "Candidate blocked world");
   await setAgentExecutor(candBlocked.rt, { accountId: ACCOUNT }, { person: owner, executor: "studio", expectedRevision: 0 });
   const nextCandidateView = await readStudioAgentCandidateView(candBlocked.rt, ADDRESS, { person: owner, candidateId: candBlocked.candidate.candidateId }).catch(() => null);
   expect(nextCandidateView).toBeNull();
   const candDraftUnderStudio = await draftCandidate(true);
   await setAgentExecutor(candDraftUnderStudio.rt, { accountId: ACCOUNT }, { person: owner, executor: "studio", expectedRevision: 0 });
   const hostedQuotePage = await readStudioAgentCandidateView(candDraftUnderStudio.rt, ADDRESS, { person: owner, candidateId: candDraftUnderStudio.candidate.candidateId });
   expect(hostedQuotePage.shotQuote?.hold?.line).toBe("Hosted Shot list checks need an exact confirmed price before this candidate can be accepted.");
   await expect(acceptStudioAgentCandidate(candDraftUnderStudio.rt, ADDRESS, {
    person: owner, candidateId: candDraftUnderStudio.candidate.candidateId, viewDigest: hostedQuotePage.viewDigest,
   })).rejects.toMatchObject({ code: "not_ready" });
   const candShot2 = await readStudioArtifact(candBlocked.db, { ...ADDRESS, artifactId: "shot-contract/SH02" });
   if (!candShot2?.content || typeof candShot2.content !== "object" || Array.isArray(candShot2.content)) throw new Error("SH02 missing");
   await writeStudioArtifact(candBlocked.db, {
    lineage: { from: "human_input" }, ...ADDRESS, artifactId: "shot-contract/SH02", type: "shot-contract",
    baseRevision: candShot2.revision.revision, content: { ...candShot2.content, prompt: "Fresh owner shot after held candidate." },
    author: owner, origin: "human_edit", summary: "Change shot plan after held candidate",
   }, { clock });
   const candidateRt = { ...candBlocked.rt, media: { ...candBlocked.rt.media!, store: boardStore(candBlocked.db) } };
   const options: StudioStageViewOptions = { reads: { release: candBlocked.release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" };
   const freshAfterCand = await readStudioStageCallView(candidateRt, ADDRESS, owner, "shot-plan", options);
   const committedAfterCand = await studioStageCall(candidateRt, ADDRESS, {
    person: owner, stageId: "shot-plan", call: "accept", viewDigest: freshAfterCand.viewDigest, startsDigest: confirmedPrice(freshAfterCand), expectedEpoch: null,
   }, options);
   expect(committedAfterCand.callId).not.toBeNull();
   const retained = Object.values((await readStudioActJournal(candBlocked.db, ADDRESS))?.entries ?? {});
   expect(retained.some(({ act }) => act.kind === "stage_call" && act.callId === committedAfterCand.callId)).toBe(false);
   expect(await readStudioCallExecutor(candBlocked.db, ADDRESS, committedAfterCand.callId!, "shot-plan")).toMatchObject({
    executor: { choice: "studio", revision: 1 },
   });
  });

  test("an ordinary call recorded before executor tracking keeps its prior replay behavior", async () => {
   const legacy = await ordinaryWorld();
   const legacyCallId = `call_${"e".repeat(32)}`;
   const legacyBinding = (await readStageBinding(legacy.db, ADDRESS, loadStudioStageRegistry().byId["shot-plan"], legacy.release)).binding;
   const legacyCall = {
    schemaVersion: 1 as const, id: legacyCallId, productionId: ADDRESS.productionId, stageId: "shot-plan" as const,
    call: "accept" as const, binding: legacyBinding, version: null, noteIds: [], actor: owner, createdAt: new Date(clock()).toISOString(),
   };
   await legacy.db.transaction(async (tx) => {
    tx.create(studioStageCallPath(ADDRESS, "shot-plan", legacyCallId), legacyCall);
    tx.set(studioStageCallsHeadPath(ADDRESS, "shot-plan"), { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: ADDRESS.productionId, stageId: "shot-plan", callIds: [legacyCallId] });
   });
   await setAgentExecutor(legacy.rt, { accountId: ACCOUNT }, { person: owner, executor: "studio", expectedRevision: 0 });
   expect(await readStudioCallExecutor(legacy.db, ADDRESS, legacyCallId, "shot-plan")).toBeNull();
   expect(await studioShotCallExecutorMatches(legacy.db, ADDRESS, legacyCallId, "follow-on")).toBe(true);
   expect(await afterStudioAct(legacy.rt, ADDRESS, { kind: "stage_call", stageId: "shot-plan", callId: legacyCallId }, null)).toBe("delivered");
   expect(legacy.productionDispatches()).toBe(1);
  });
 });
}
