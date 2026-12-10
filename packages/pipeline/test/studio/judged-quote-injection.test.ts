import { describe, expect, test } from "bun:test";
import fixture from "../../../../contracts/studio/agent-candidate/valid-made.json";
import { studioAgentCandidateSchema, studioAgentWorkRecordSchema } from "../../../core/src/studio/agent-work.ts";
import { setAgentExecutor } from "../../src/hosted/studio/agent-executor.ts";
import { DryRunStateDatabase } from "../../src/hosted/dry-run-state.ts";
import { FirestoreStateDatabase } from "../../src/hosted/firestore-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { publishJsonValue } from "../../src/hosted/state-values.ts";
import { studioDigest, studioProductionScope } from "../../src/hosted/studio/contract.ts";
import { loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import { studioLiveInner } from "../../src/hosted/studio/live-inner.ts";
import { studioShotCandidateQuote } from "../../src/hosted/studio/shot-plan-quote.ts";
import { acceptStage, studioRuntime } from "./fixtures/l-prod-world.ts";
import { ADDRESS, seedWorld, type Seeded } from "./fixtures/produce-flow.ts";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import { assembleAgentContext } from "../../src/hosted/studio/agent-context.ts";
import { acceptStudioAgentCandidate, readStudioAgentCandidateView } from "../../src/hosted/studio/agent-candidates.ts";
import { agentCandidateHeadPath, agentCandidatePath, agentWorkPath } from "../../src/hosted/studio/agent-records.ts";
import { readStudioShotAcceptance } from "../../src/hosted/studio/shot-acceptance.ts";

/** The production hold on a hosted Shot list quote. Only the in-memory injection may move past it. */
const HOSTED_HOLD = "Hosted Shot list checks need an exact confirmed price before this candidate can be accepted.";
const owner = { kind: "person" as const, accountId: ADDRESS.accountId };

async function proposedShotCandidate(world: Seeded, prompt = "A lantern turns on a plain table.") {
 const before = await loadStudioBindingState(world.db, ADDRESS, world.release);
 const base = before.artifacts.get("shot-contract/SH02")!;
 const content = { ...base.content as object, prompt };
 const value = await publishJsonValue(world.db, studioProductionScope(ADDRESS.accountId, ADDRESS.productionId), "studio-document", content);
 return studioAgentCandidateSchema.parse({ ...fixture, productionId: ADDRESS.productionId, stageId: "shot-plan", role: "art-director", documents: [{ artifactId: base.artifactId, base: { revision: base.revision, digest: base.digest }, content: value }] });
}

describe("judged shot quote injection", () => {
 test("without the injection the hosted quote stays held", async () => {
  const world = await seedWorld();
  const rt = studioRuntime(world.db, world.release);
  await setAgentExecutor(rt, ADDRESS, { person: owner, executor: "studio", expectedRevision: 0 });
  const candidate = await proposedShotCandidate(world);
  const quote = await studioShotCandidateQuote(rt, ADDRESS, candidate);
  expect(quote.executor.choice).toBe("studio");
  expect(quote.hold?.line).toBe(HOSTED_HOLD);
 });

 test("in memory the injection runs the real quote past the hosted hold", async () => {
  const world = await seedWorld();
  const rt = studioRuntime(world.db, world.release);
  await setAgentExecutor(rt, ADDRESS, { person: owner, executor: "studio", expectedRevision: 0 });
  const candidate = await proposedShotCandidate(world);
  const quote = await studioShotCandidateQuote({ ...rt, testOnlyShotJudgedQuote: true }, ADDRESS, candidate);
  expect(quote.hold).toBeUndefined();
  expect(quote.executor.choice).toBe("studio");
  expect(quote.studies.map((study) => study.artifactId)).toEqual(["board-study/SH02"]);
 });

 test("studio acceptances with no judged slots do not block the next shot list", async () => {
  const world = await seedWorld({ ownerAccountId: ADDRESS.accountId });
  const rt = { ...studioRuntime(world.db, world.release), testOnlyShotJudgedQuote: true as const };
  await acceptStage(world.db, "pages", world.release, ADDRESS, owner);
  await acceptStage(world.db, "direction-book", world.release, ADDRESS, owner);
  await setAgentExecutor(rt, ADDRESS, { person: owner, executor: "studio", expectedRevision: 0 });

  const acceptCandidate = async (digit: string) => {
   const proposal = await proposedShotCandidate(world, `A lantern turns on a plain table, scene ${digit}.`);
   const document = proposal.documents[0]!;
   if (document.base === null) throw new Error("missing shot base");
   const base = { artifactId: document.artifactId, ...document.base };
   const work = studioAgentWorkRecordSchema.parse({
    ...workFixture, workId: `work_${digit.repeat(64)}`, productionId: ADDRESS.productionId, stageId: "shot-plan", role: "art-director", bases: [base],
    startedBy: { kind: "commission", stageId: "shot-plan", id: ADDRESS.productionId, at: workFixture.createdAt, person: owner },
   });
   await world.db.transaction(async (tx) => tx.set(agentWorkPath(ADDRESS, work.workId), work));
   const assembled = await assembleAgentContext(rt, ADDRESS, work);
   if (assembled.kind !== "ready") throw new Error(assembled.detail);
   const instructionsDigest = studioDigest(`synthetic instructions ${digit}`);
   const candidate = studioAgentCandidateSchema.parse({
    ...proposal, candidateId: `cand_${digit.repeat(32)}`, workId: work.workId, context: assembled.context,
    instructionsDigest, answerDigest: studioDigest(`synthetic answer ${digit}`),
   });
   await world.db.transaction(async (tx) => {
    tx.set(agentWorkPath(ADDRESS, work.workId), { ...work, executor: "assistant", state: "done", resultId: candidate.candidateId, context: assembled.context, contextDigest: assembled.context.digest, instructionsDigest });
    tx.set(agentCandidatePath(ADDRESS, candidate.candidateId), candidate);
    tx.set(agentCandidateHeadPath(ADDRESS, "shot-plan"), { schemaVersion: 1, format: "studio-agent-candidate-head-v1", candidateId: candidate.candidateId });
   });
   const view = await readStudioAgentCandidateView(rt, ADDRESS, { person: owner, candidateId: candidate.candidateId });
   if (view.shotQuote === undefined) throw new Error("missing shot quote");
   expect(view.shotQuote.hold).toBeUndefined();
   expect(view.shotQuote.executor.choice).toBe("studio");
   expect(view.shotQuote.slots.some((slot) => slot.kind === "gate_instrument")).toBe(false);
   await acceptStudioAgentCandidate(rt, ADDRESS, {
    person: owner, candidateId: candidate.candidateId, viewDigest: view.viewDigest,
    ...(view.shotQuote.startsDigest === null ? {} : { confirmedStartsDigest: view.shotQuote.startsDigest }),
   });
   return readStudioShotAcceptance(world.db, ADDRESS, candidate.candidateId);
  };

  const first = await acceptCandidate("3");
  expect(first?.state).toBe("pending");
  expect(first?.readSlotsComplete).toBe(true);
  const second = await acceptCandidate("4");
  expect(second?.state).toBe("pending");
  expect(second?.readSlotsComplete).toBe(true);
 });

 test("a non-memory store ignores the injection and the hosted hold stays", async () => {
  const world = await seedWorld();
  const rt = studioRuntime(world.db, world.release);
  await setAgentExecutor(rt, ADDRESS, { person: owner, executor: "studio", expectedRevision: 0 });
  const candidate = await proposedShotCandidate(world);
  const quote = await studioShotCandidateQuote({ ...rt, db: new DryRunStateDatabase(world.db), testOnlyShotJudgedQuote: true }, ADDRESS, candidate);
  expect(quote.hold?.line).toBe(HOSTED_HOLD);
 });

 test("the production store class is never the memory store the injection requires", () => {
  const firestore = new FirestoreStateDatabase({} as never);
  expect(studioLiveInner(firestore) instanceof MemoryStateDatabase).toBe(false);
  expect(studioLiveInner(firestore)).toBe(firestore);
 });
});
