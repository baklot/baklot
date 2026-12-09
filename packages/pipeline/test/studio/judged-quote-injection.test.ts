import { describe, expect, test } from "bun:test";
import fixture from "../../../../contracts/studio/agent-candidate/valid-made.json";
import { studioAgentCandidateSchema } from "../../../core/src/studio/agent-work.ts";
import { setAgentExecutor } from "../../src/hosted/studio/agent-executor.ts";
import { DryRunStateDatabase } from "../../src/hosted/dry-run-state.ts";
import { FirestoreStateDatabase } from "../../src/hosted/firestore-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { publishJsonValue } from "../../src/hosted/state-values.ts";
import { studioProductionScope } from "../../src/hosted/studio/contract.ts";
import { loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import { studioLiveInner } from "../../src/hosted/studio/live-inner.ts";
import { studioShotCandidateQuote } from "../../src/hosted/studio/shot-plan-quote.ts";
import { studioRuntime } from "./fixtures/l-prod-world.ts";
import { ADDRESS, seedWorld, type Seeded } from "./fixtures/produce-flow.ts";

/** The production hold on a hosted Shot list quote. Only the in-memory injection may move past it. */
const HOSTED_HOLD = "Hosted Shot list checks need an exact confirmed price before this candidate can be accepted.";
const owner = { kind: "person" as const, accountId: ADDRESS.accountId };

async function proposedShotCandidate(world: Seeded) {
 const before = await loadStudioBindingState(world.db, ADDRESS, world.release);
 const base = before.artifacts.get("shot-contract/SH02")!;
 const content = { ...base.content as object, prompt: "A lantern turns on a plain table." };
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
