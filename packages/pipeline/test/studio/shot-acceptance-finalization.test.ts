import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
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
import { acceptStudioAgentCandidate, readStudioAgentCandidateView } from "../../src/hosted/studio/agent-candidates.ts";
import { assembleAgentContext } from "../../src/hosted/studio/agent-context.ts";
import { agentCandidateHeadPath, agentCandidatePath, agentWorkPath } from "../../src/hosted/studio/agent-records.ts";
import { setAgentExecutor } from "../../src/hosted/studio/agent-executor.ts";
import { ensureStudioIndexEntry, ensureStudioTitle } from "../../src/hosted/studio/commission.ts";
import { studioChangeSendReadinessPath } from "../../src/hosted/studio/change-send-index.ts";
import { readStudioResumeView, resumeStudioProduction } from "../../src/hosted/studio/production-resume.ts";
import { readStudioResumeAct, STUDIO_RESUME_HOLD_FORMAT, studioResumeHoldPath, studioResumeShotAcceptanceMatches } from "../../src/hosted/studio/resume-hold.ts";
import { studioJournalEntryHeld } from "../../src/hosted/studio/follow-on.ts";
import { runtimeWithFixedReadiness } from "./fixtures/readiness-port.ts";
import { withSimulatedHoldWriterCutover } from "./fixtures/hold-cutover-simulation.ts";
import { readStudioActJournal } from "../../src/hosted/studio/act-journal-store.ts";
import { deliverStudioJournalAct } from "../../src/hosted/studio/act-journal.ts";
import { assertStudioReplayScope } from "../../src/hosted/studio/after-act.ts";
import { STUDIO_WAITING_RETRY_MS } from "../../src/hosted/studio/held-gates.ts";
import { readStudioCallBudget, studioCallBudgetId, studioCallBudgetPath } from "../../src/hosted/studio/call-budget.ts";
import { INTENT_UNIT, studioDigest, studioProductionScope } from "../../src/hosted/studio/contract.ts";
import { planStudioStudies } from "../../src/hosted/studio/intent-generation.ts";
import { enqueueStudioGateAction, loadStudioBindingState, recompileStudioPlan, replanStudioProduction } from "../../src/hosted/studio/controller.ts";
import { runStudioGate } from "../../src/hosted/studio/loop.ts";
import { enqueueStudioMediaJob } from "../../src/hosted/studio/media-jobs.ts";
import { STUDIO_MEDIA_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import { readStudioShotAcceptance, studioShotAcceptancePath } from "../../src/hosted/studio/shot-acceptance.ts";
import { finalizeStudioShotAcceptance, noteStates, pinStageNote, readStageBinding, readStageCalls, readStageCallsHead, readStageNotes, readStageNotesHead, readStageNoteSends, readStudioShotAcceptanceForCall, stageCallFence, stageCallState, stageViewDigest } from "../../src/hosted/studio/stage-calls.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { assertStudioStudyRequestCurrent, readStudioStudyRequest, studioStudyRequestPath } from "../../src/hosted/studio/study-request.ts";
import { ADDRESS, ACCOUNT, claimAction, clock, FLOW_TAKE_FRAMES } from "./fixtures/produce-flow.ts";
import { seedF3 } from "./fixtures/produce-production.ts";
import { acceptStage, setOperationCaps, studioRuntime } from "./fixtures/l-prod-world.ts";

const owner = { kind: "person", accountId: ACCOUNT } as const;
const camera = { size: "close", angle: "eye", lensMm: 50, move: { kind: "dolly", direction: "in", speed: "slow" } };

/** A candidate built from the real shot list and owner-visible offer. */
async function draftCandidate(priced: boolean) {
 const db = new MemoryStateDatabase();
 const seeded = await seedF3(db, { clock, generatedTakeFrames: FLOW_TAKE_FRAMES, ownerAccountId: ACCOUNT, unarmedInstruments: ["basic-plan-schema"] });
 const world = { db, seeded, release: seeded.release };
 const { release } = world;
 const rt = studioRuntime(db, release);
 await acceptStage(db, "pages", release, ADDRESS, owner);
 await acceptStage(db, "direction-book", release, ADDRESS, owner);
 if (priced) await setOperationCaps(db, { "board-study": 40_000, "model-review": 40_000, "agent-authoring": 40_000, "shot-still": 1_000_000, "shot-video": 8_000_000 }, 22);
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

async function acceptedCandidate(priced: boolean) {
 const draft = await draftCandidate(priced);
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
 }, 30_000);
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

 test("switching an accepted assistant quote to hosted cannot start or reserve work", async () => {
  const w = await acceptedCandidate(true);
  expect(w.pending.executor).toEqual({ choice: "assistant", revision: 0 });
  await setAgentExecutor(w.rt, { accountId: ACCOUNT }, { person: owner, executor: "studio", expectedRevision: 0 });
  const before = await w.db.listActions(ACCOUNT, ADDRESS.productionId);
  expect(await deliverStudioJournalAct(w.rt, ADDRESS, w.accepted.token, null)).toBe("waiting");
  expect(await w.db.listActions(ACCOUNT, ADDRESS.productionId)).toEqual(before);
  expect((await readStudioShotAcceptance(w.db, ADDRESS, w.candidate.candidateId))?.state).toBe("pending");
  await noAuthority(w);
 });

 test("changed study inputs record the call but hold the changed work for a new price", async () => {
  const w = await acceptedCandidate(true);
  const current = await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "constraints" });
  const content = current?.content;
  if (!current || content === null || typeof content !== "object" || Array.isArray(content)
   || content.timebase === null || typeof content.timebase !== "object" || Array.isArray(content.timebase)) throw new Error("picture constraints missing");
  await writeStudioArtifact(w.db, { ...ADDRESS, artifactId: "constraints", type: "constraints", baseRevision: current.revision.revision,
   content: { ...content, timebase: { ...content.timebase, resolution: { width: 640, height: 360 } } }, author: owner, origin: "human_edit",
   summary: "Change picture resolution", lineage: { from: "human_input" } });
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
  await writeStudioArtifact(w.db, { ...ADDRESS, artifactId: study.artifactId, type: "board-study", baseRevision: previous?.revision.revision ?? null,
   content: null, digest, inputDigest: input.digest, summary: "The already authorized study finished", author: { kind: "system", component: "studio.render" },
   origin: "generation", operationId: `operation-${studioDigest("prior study").slice(7)}`, lineage: { from: "no_recording_content" },
   generator: { provider: "fal", model: "fal-ai/flux/dev", parametersDigest: studioDigest("parameters"), promptDigest: studioDigest("prompt"), catalogRevision: loadProviderCatalog().revision } }, { clock });
  await runIntent(w);
  await finalizeStudioShotAcceptance(w.rt, ADDRESS, w.act, null);
  expect((await readStudioShotAcceptance(w.db, ADDRESS, w.candidate.candidateId))?.state).toBe("recorded");
  expect(await readStudioCallBudget(w.db, ADDRESS, studioCallBudgetId("stage_call", w.pending.callId))).toMatchObject({ ceilingMicros: w.pending.ceilingMicros });
  expect(await readStudioStudyRequest(w.db, ADDRESS, "storyboard")).toMatchObject({ trigger: `call:${w.pending.callId}`, state: "active" });
  expect((await readStudioStudyRequest(w.db, ADDRESS, "storyboard"))?.priceNeeded).toBeUndefined();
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
