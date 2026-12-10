import { expect, test } from "bun:test";
import candidateFixture from "../../../../contracts/studio/agent-candidate/valid-made.json";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import { studioAgentCandidateSchema, studioAgentWorkRecordSchema } from "../../../core/src/studio/agent-work.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { publishJsonValue } from "../../src/hosted/state-values.ts";
import { readStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { agentCandidateHeadPath, agentCandidatePath, agentWorkPath } from "../../src/hosted/studio/agent-records.ts";
import { studioArtifactPointerPath, studioDigest, studioProductionScope } from "../../src/hosted/studio/contract.ts";
import { evaluateProspectiveShotSource } from "../../src/hosted/studio/controller.ts";
import { assertStageBindingSourceCurrent, loadStageBindingSource, prepareProspectiveShotSource, readStageBinding, readStageCallsHead, readStageNotesHead, recordStageCall, stageBindingFrom, stageCallFence } from "../../src/hosted/studio/stage-calls.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { ADDRESS, ACCOUNT, clock, FLOW_TAKE_FRAMES } from "./fixtures/produce-flow.ts";
import { seedF3 } from "./fixtures/produce-production.ts";
import { studioRuntime } from "./fixtures/l-prod-world.ts";

async function candidateWorld() {
 const db = new MemoryStateDatabase();
 const { release } = await seedF3(db, { clock, generatedTakeFrames: FLOW_TAKE_FRAMES, ownerAccountId: ACCOUNT, unarmedInstruments: ["basic-plan-schema"] });
 const documents = [];
 for (const artifactId of ["shot-contract/SH01", "shot-contract/SH02"]) {
  const artifact = await readStudioArtifact(db, { ...ADDRESS, artifactId });
  if (!artifact?.content || typeof artifact.content !== "object" || Array.isArray(artifact.content)) throw new Error("shot fixture missing");
  const content = { ...artifact.content, prompt: `Changed ${artifactId}` };
  const published = await publishJsonValue(db, studioProductionScope(ACCOUNT, ADDRESS.productionId), "studio-document", content);
  documents.push({ artifactId, base: { revision: artifact.revision.revision, digest: artifact.revision.digest }, content: published });
 }
 const candidate = studioAgentCandidateSchema.parse({ ...candidateFixture, productionId: ADDRESS.productionId, stageId: "shot-plan", role: "art-director", documents });
 const work = studioAgentWorkRecordSchema.parse({ ...workFixture, productionId: ADDRESS.productionId, workId: candidate.workId,
  stageId: "shot-plan", role: "art-director", state: "done", executor: "assistant", resultId: candidate.candidateId,
  context: candidate.context, contextDigest: candidate.context.digest, instructionsDigest: candidate.instructionsDigest, operationIds: candidate.operationIds });
 await db.transaction(async (tx) => {
  tx.set(agentWorkPath(ADDRESS, work.workId), work);
  tx.set(agentCandidatePath(ADDRESS, candidate.candidateId), candidate);
  tx.set(agentCandidateHeadPath(ADDRESS, "shot-plan"), { schemaVersion: 1, format: "studio-agent-candidate-head-v1", candidateId: candidate.candidateId });
 });
 return { db, candidate, release };
}

test("a prospective source projects both candidate revisions without changing stored artifacts", async () => {
 const { db, candidate, release } = await candidateWorld();
 const preview = await prepareProspectiveShotSource(db, ADDRESS, candidate.candidateId, release);
 expect(await db.transaction((tx) => preview.revalidatePreimage(tx))).toBe(true);
 const stage = loadStudioStageRegistry().byId["shot-plan"];
 const binding = await stageBindingFrom(preview.database, ADDRESS, preview.bindingSource, stage);
 for (const document of candidate.documents) {
  expect(binding.artifacts).toContainEqual({ artifactId: document.artifactId, revision: document.base!.revision + 1, digest: document.content.digest });
  expect((await readStudioArtifact(db, { ...ADDRESS, artifactId: document.artifactId }))?.pointer.revision).toBe(document.base!.revision);
 }
});

test("a projection is not a live mutation authority and cannot be forged or moved", async () => {
 const { db, candidate, release } = await candidateWorld();
 const preview = await prepareProspectiveShotSource(db, ADDRESS, candidate.candidateId, release);
 await expect(assertStageBindingSourceCurrent(preview.database, ADDRESS, preview.bindingSource)).rejects.toThrow("cannot authorize a mutation");
 await expect(preview.database.listActions("account", ADDRESS.productionId)).rejects.toThrow("cannot be transactionally fenced");
 await expect(preview.database.transaction(async (tx) => { tx.set(agentCandidatePath(ADDRESS, candidate.candidateId), candidate); })).rejects.toThrow("read only");
 const fake = { ...preview.bindingSource };
 await expect(evaluateProspectiveShotSource(preview.database, ADDRESS, fake)).rejects.toThrow("another database or production");
 const live = await loadStageBindingSource(db, ADDRESS, release);
 await expect(evaluateProspectiveShotSource(db, ADDRESS, live)).rejects.toThrow("not a prospective shot candidate");
 await db.transaction(async (tx) => { tx.set(agentCandidatePath(ADDRESS, candidate.candidateId), { ...candidate, state: "accepted" }); });
 expect(await db.transaction((tx) => preview.revalidatePreimage(tx))).toBe(false);
 await expect(preview.bindingSource.productionView()).rejects.toThrow("prospective shot source moved");
});

test("a moved base or mutated projection invalidates the preview capability", async () => {
 const { db, candidate, release } = await candidateWorld();
 const preview = await prepareProspectiveShotSource(db, ADDRESS, candidate.candidateId, release);
 const first = candidate.documents[0]!;
 const pointerPath = studioArtifactPointerPath(ADDRESS.accountId, ADDRESS.productionId, first.artifactId);
 await db.transaction(async (tx) => {
  const pointer = await tx.get<Record<string, unknown>>(pointerPath);
  if (pointer === null) throw new Error("fixture pointer missing");
  tx.set(pointerPath, { ...pointer, digest: studioDigest("changed base") });
 });
 expect(await db.transaction((tx) => preview.revalidatePreimage(tx))).toBe(false);
 await expect(preview.bindingSource.productionView()).rejects.toThrow("prospective shot source moved");

 const fresh = await candidateWorld();
 const other = await prepareProspectiveShotSource(fresh.db, ADDRESS, fresh.candidate.candidateId, fresh.release);
 const view = await other.bindingSource.productionView();
 const artifacts = view.state.artifacts as Map<string, unknown>;
 artifacts.delete(fresh.candidate.documents[0]!.artifactId);
 await expect(evaluateProspectiveShotSource(other.database, ADDRESS, other.bindingSource)).rejects.toThrow("prospective stage source was changed");

 const third = await candidateWorld();
 const thirdPreview = await prepareProspectiveShotSource(third.db, ADDRESS, third.candidate.candidateId, third.release);
 const thirdView = await thirdPreview.bindingSource.productionView();
 (thirdView.review.versions as unknown[]).push({});
 await expect(thirdPreview.bindingSource.productionView()).rejects.toThrow("prospective stage view was changed");
});

test("a preview binding cannot record a real stage call", async () => {
 const { db, candidate, release } = await candidateWorld();
 const preview = await prepareProspectiveShotSource(db, ADDRESS, candidate.candidateId, release);
 const binding = await stageBindingFrom(preview.database, ADDRESS, preview.bindingSource, loadStudioStageRegistry().byId["shot-plan"]);
 const [calls, notes] = await Promise.all([readStageCallsHead(db, ADDRESS, "shot-plan"), readStageNotesHead(db, ADDRESS, "shot-plan")]);
 const view = { stageId: "shot-plan" as const, decisionStage: false, waiting: true, version: null, binding,
  viewDigest: "prospective", fence: stageCallFence(binding, calls, notes, preview.bindingSource.source) };
 await expect(recordStageCall(studioRuntime(db, release), ADDRESS, { person: { kind: "person", accountId: ACCOUNT },
  call: "accept", clientViewDigest: view.viewDigest, view })).rejects.toThrow("a prospective stage binding cannot authorize a mutation");
 const copied = { ...view, binding: structuredClone(binding) };
 await expect(recordStageCall(studioRuntime(db, release), ADDRESS, { person: { kind: "person", accountId: ACCOUNT },
  call: "accept", clientViewDigest: copied.viewDigest, view: copied })).rejects.toThrow("shot list binding is not from a live stage source");
 const live = await readStageBinding(db, ADDRESS, loadStudioStageRegistry().byId["shot-plan"], release);
 Object.assign(live.binding, structuredClone(binding));
 const tampered = { ...view, binding: live.binding, fence: stageCallFence(live.binding, calls, notes, live.source) };
 await expect(recordStageCall(studioRuntime(db, release), ADDRESS, { person: { kind: "person", accountId: ACCOUNT },
  call: "accept", clientViewDigest: tampered.viewDigest, view: tampered })).rejects.toThrow("shot list binding is not from a live stage source");
 expect(await readStageCallsHead(db, ADDRESS, "shot-plan")).toEqual(calls);
});

test("a document absent during projection cannot appear before the preimage is committed", async () => {
 const { db, candidate, release } = await candidateWorld();
 const preview = await prepareProspectiveShotSource(db, ADDRESS, candidate.candidateId, release);
 const path = agentCandidatePath(ADDRESS, `cand_${"9".repeat(32)}`);
 expect(await preview.database.get(path)).toBeNull();
 await db.transaction(async (tx) => { tx.create(path, { appeared: true }); });
 expect(await db.transaction((tx) => preview.revalidatePreimage(tx))).toBe(false);
});
