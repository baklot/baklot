import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import candidateFixture from "../../../../contracts/studio/agent-candidate/valid-made.json";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import { studioAgentCandidateSchema, studioAgentWorkRecordSchema } from "../../../core/src/studio/agent-work.ts";
import type { StateDatabase, StateTransaction } from "../../src/hosted/production-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { publishJsonValue } from "../../src/hosted/state-values.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { acceptStudioAgentCandidate, readStudioAgentCandidateView } from "../../src/hosted/studio/agent-candidates.ts";
import { assembleAgentContext } from "../../src/hosted/studio/agent-context.ts";
import { agentCandidateHeadPath, agentCandidatePath, agentWorkPath } from "../../src/hosted/studio/agent-records.ts";
import { readStudioActJournal } from "../../src/hosted/studio/act-journal-store.ts";
import { deliverStudioJournalAct } from "../../src/hosted/studio/act-journal.ts";
import { STUDIO_WAITING_RETRY_MS } from "../../src/hosted/studio/held-gates.ts";
import { readStudioCallBudget, studioCallBudgetId, studioCallBudgetPath } from "../../src/hosted/studio/call-budget.ts";
import { INTENT_UNIT, studioDigest, studioProductionScope } from "../../src/hosted/studio/contract.ts";
import { planStudioStudies } from "../../src/hosted/studio/intent-generation.ts";
import { enqueueStudioGateAction, recompileStudioPlan, replanStudioProduction } from "../../src/hosted/studio/controller.ts";
import { runStudioGate } from "../../src/hosted/studio/loop.ts";
import { enqueueStudioMediaJob } from "../../src/hosted/studio/media-jobs.ts";
import { STUDIO_MEDIA_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import { readStudioShotAcceptance, studioShotAcceptancePath } from "../../src/hosted/studio/shot-acceptance.ts";
import { finalizeStudioShotAcceptance, readStageBinding, readStageCalls, readStudioShotAcceptanceForCall } from "../../src/hosted/studio/stage-calls.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { assertStudioStudyRequestCurrent, readStudioStudyRequest, studioStudyRequestPath } from "../../src/hosted/studio/study-request.ts";
import { ADDRESS, ACCOUNT, claimAction, clock, FLOW_TAKE_FRAMES } from "./fixtures/produce-flow.ts";
import { seedF3 } from "./fixtures/produce-production.ts";
import { acceptStage, setOperationCaps, studioRuntime } from "./fixtures/l-prod-world.ts";

const owner = { kind: "person", accountId: ACCOUNT } as const;
const camera = { size: "close", angle: "eye", lensMm: 50, move: { kind: "dolly", direction: "in", speed: "slow" } };

/** A real candidate and one owner acceptance. The resulting version is still unfunded. */
async function acceptedCandidate(priced: boolean) {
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
 return { ...world, rt, candidate, pending, accepted, act };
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

 test("a superseded shot or a changed work fingerprint cannot create a funded call", async () => {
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
  await finalizeStudioShotAcceptance(changedWork.rt, ADDRESS, changedWork.act, null);
  await noAuthority(changedWork);
 });
});
