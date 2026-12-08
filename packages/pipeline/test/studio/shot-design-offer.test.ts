import { describe, expect, test } from "bun:test";
import { validateShotContract } from "../../../core/src/studio/documents/shot-contract.ts";
import fixture from "../../../../contracts/studio/agent-candidate/valid-made.json";
import { studioAgentCandidateSchema } from "../../../core/src/studio/agent-work.ts";
import { publishJsonValue } from "../../src/hosted/state-values.ts";
import { studioProductionScope } from "../../src/hosted/studio/contract.ts";
import { studioShotCandidateQuote } from "../../src/hosted/studio/shot-plan-quote.ts";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import { studioAgentWorkRecordSchema } from "../../../core/src/studio/agent-work.ts";
import { assembleAgentContext } from "../../src/hosted/studio/agent-context.ts";
import { acceptStudioAgentCandidate, readStudioAgentCandidateView } from "../../src/hosted/studio/agent-candidates.ts";
import { agentCandidateHeadPath, agentCandidatePath, agentWorkPath } from "../../src/hosted/studio/agent-records.ts";
import { readStudioShotAcceptance } from "../../src/hosted/studio/shot-acceptance.ts";
import { readStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import type { StateDatabase, StateTransaction } from "../../src/hosted/production-state.ts";
import { studioRecordingsThrough } from "../../src/hosted/studio/audio/recording-gate.ts";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import { studioAfterChange } from "../../src/hosted/studio/change.ts";
import { loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import { planProspectiveShotStudies, planStudioStudies } from "../../src/hosted/studio/intent-generation.ts";
import { checkShotDesign, studioShotDesignForecast, studioShotElementOffer } from "../../src/hosted/studio/shot-elements.ts";
import { loadStudioShotElementRegistry } from "../../src/hosted/studio/shot-element-registry.ts";
import { ADDRESS, ACCOUNT, seedWorld } from "./fixtures/produce-flow.ts";
import { acceptStage, setOperationCaps, studioRuntime } from "./fixtures/l-prod-world.ts";

const camera = { size: "close", angle: "eye", lensMm: 50, move: { kind: "dolly", direction: "in", speed: "slow" } };

describe("shot design offers", () => {
 test("accepts an offered phase and refuses unavailable phases and moved offers without starting work", async () => {
  const world = await seedWorld();
  const rt = studioRuntime(world.db, world.release);
  const state = await loadStudioBindingState(world.db, ADDRESS, world.release);
  const artifact = state.artifacts.get("shot-contract/SH02")!;
  const parsed = validateShotContract({ ...artifact.content as object, design: { elements: [{ element: "camera", reason: "Plan the reveal.", params: camera }] } });
  if (!parsed.valid) throw new Error("invalid synthetic shot");
  const before = await world.db.listActions(ACCOUNT, ADDRESS.productionId);
  const registry = loadStudioShotElementRegistry();
  const offer = await studioShotElementOffer(rt, ADDRESS);
  expect(checkShotDesign(parsed.value, registry, offer)).toEqual([]);
  const blocked = validateShotContract({ ...parsed.value, design: { elements: [{ element: "end-frame", reason: "End on the reveal.", params: { shows: "A light", from: "edit-of-start" } }] } });
  if (!blocked.valid) throw new Error("invalid blocked shot");
  expect(checkShotDesign(blocked.value, registry, offer)[0]?.reason).toBe("implementation_missing");
  const forecast = await studioShotDesignForecast(rt, ADDRESS, [parsed.value], 24);
  expect(forecast.shots[0]?.forecast.rows.find((row) => row.element === "camera")?.price.kind).toBe("free");
  expect(forecast.maximumMicros).toBeNull();
  await setOperationCaps(world.db, { "shot-still": 700000 }, 99);
  expect((await studioShotElementOffer(rt, ADDRESS)).digest).not.toBe(offer.digest);
  expect(await world.db.listActions(ACCOUNT, ADDRESS.productionId)).toEqual(before);
 });

 test("prices studies from the prospective shot, with stable work identity", async () => {
  const world = await seedWorld();
  const rt = studioRuntime(world.db, world.release);
  const before = await loadStudioBindingState(world.db, ADDRESS, world.release);
  const original = await planProspectiveShotStudies(rt, ADDRESS, before, "call_preview");
  const artifact = before.artifacts.get("shot-contract/SH02")!;
  const content = { ...artifact.content as object, prompt: "A lantern turns on a plain table." };
  const candidate = studioAfterChange(before, [{ ...artifact, revision: artifact.revision + 1, content, digest: studioDigest(content) }]);
  const planned = await planProspectiveShotStudies(rt, ADDRESS, candidate, "call_preview");
  expect(original.kind).toBe("complete");
  expect(planned.kind).toBe("jobs");
  if (planned.kind !== "jobs") throw new Error("missing study");
  expect(planned.jobs.map((job) => job.input.result.artifactId)).toEqual(["board-study/SH02"]);
  const same = await planProspectiveShotStudies(rt, ADDRESS, candidate, "call_other");
  if (same.kind !== "jobs") throw new Error("missing study");
  expect(same.jobs[0]?.workDigest).toBe(planned.jobs[0]?.workDigest);
  const persisted = await planStudioStudies(rt, ADDRESS, "storyboard", { assume: { callId: "call_preview", accepts: "shot-plan", sends: [] } });
  expect(persisted.kind).toBe(original.kind);
 });
 test("quotes the proposed shot rather than the persisted list", async () => {
  const world = await seedWorld();
  const rt = studioRuntime(world.db, world.release);
  const before = await loadStudioBindingState(world.db, ADDRESS, world.release);
  const base = before.artifacts.get("shot-contract/SH02")!;
  const content = { ...base.content as object, prompt: "A lantern turns on a plain table." };
  const value = await publishJsonValue(world.db, studioProductionScope(ADDRESS.accountId, ADDRESS.productionId), "studio-document", content);
  const candidate = studioAgentCandidateSchema.parse({ ...fixture, productionId: ADDRESS.productionId, stageId: "shot-plan", role: "art-director", documents: [{ artifactId: base.artifactId, base: { revision: base.revision, digest: base.digest }, content: value }] });
  const actions = await world.db.listActions(ACCOUNT, ADDRESS.productionId);
  const quote = await studioShotCandidateQuote(rt, ADDRESS, candidate);
  expect(quote.studies.map((study) => study.artifactId)).toEqual(["board-study/SH02"]);
  expect(quote.shotRefs.find((ref) => ref.artifactId === base.artifactId)?.digest).toBe(value.digest);
  expect(await world.db.listActions(ACCOUNT, ADDRESS.productionId)).toEqual(actions);
 });
 test("accepts a selected camera into a pending, unfunded owner act", async () => {
  const world = await seedWorld({ ownerAccountId: ACCOUNT });
  const rt = studioRuntime(world.db, world.release);
  const owner = { kind: "person", accountId: ACCOUNT } as const;
  await acceptStage(world.db, "pages", world.release, ADDRESS, owner);
  await acceptStage(world.db, "direction-book", world.release, ADDRESS, owner);
  const base = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "shot-contract/SH02" });
  if (!base?.content || typeof base.content !== "object" || Array.isArray(base.content)) throw new Error("missing shot");
  const baseRef = { artifactId: base.pointer.artifactId, revision: base.revision.revision, digest: base.revision.digest };
  const content = { ...base.content, prompt: "A lantern turns on a plain table.", design: { elements: [{ element: "camera", reason: "Plan the reveal.", params: camera }] } };
  const contentRef = await publishJsonValue(world.db, studioProductionScope(ACCOUNT, ADDRESS.productionId), "studio-document", content);
  const work = studioAgentWorkRecordSchema.parse({ ...workFixture, productionId: ADDRESS.productionId, stageId: "shot-plan", role: "art-director", bases: [baseRef], startedBy: { kind: "commission", stageId: "shot-plan", id: ADDRESS.productionId, at: workFixture.createdAt, person: owner } });
  await world.db.transaction(async (tx) => tx.set(agentWorkPath(ADDRESS, work.workId), work));
  const assembled = await assembleAgentContext(rt, ADDRESS, work);
  if (assembled.kind !== "ready") throw new Error(assembled.detail);
  const instructionsDigest = studioDigest("synthetic instructions");
  const candidate = studioAgentCandidateSchema.parse({ ...fixture, productionId: ADDRESS.productionId, stageId: "shot-plan", role: "art-director", workId: work.workId, documents: [{ artifactId: baseRef.artifactId, base: { revision: baseRef.revision, digest: baseRef.digest }, content: contentRef }], context: assembled.context, instructionsDigest, answerDigest: studioDigest("synthetic answer") });
  await world.db.transaction(async (tx) => {
   tx.set(agentWorkPath(ADDRESS, work.workId), { ...work, executor: "assistant", state: "done", resultId: candidate.candidateId, context: assembled.context, contextDigest: assembled.context.digest, instructionsDigest });
   tx.set(agentCandidatePath(ADDRESS, candidate.candidateId), candidate);
   tx.set(agentCandidateHeadPath(ADDRESS, "shot-plan"), { schemaVersion: 1, format: "studio-agent-candidate-head-v1", candidateId: candidate.candidateId });
  });
  const view = await readStudioAgentCandidateView(rt, ADDRESS, { person: owner, candidateId: candidate.candidateId });
  const actions = await world.db.listActions(ACCOUNT, ADDRESS.productionId);
  const authorityBefore = [...world.db.exportDocuments()].filter(([path]) => path.includes("/callBudgets/") || path.includes("/studyRequests/"));
  const settingsPath = operationClassSettingsPath(ACCOUNT);
  const oldSettings = await world.db.get(settingsPath);
  await setOperationCaps(world.db, { "shot-still": 777777 }, 91);
  await expect(acceptStudioAgentCandidate(rt, ADDRESS, { person: owner, candidateId: candidate.candidateId, viewDigest: view.viewDigest })).rejects.toMatchObject({ code: "view_changed" });
  expect((await readStudioArtifact(world.db, { ...ADDRESS, artifactId: baseRef.artifactId }))?.revision.revision).toBe(baseRef.revision);
  expect(await readStudioShotAcceptance(world.db, ADDRESS, candidate.candidateId)).toBeNull();
  expect(await world.db.listActions(ACCOUNT, ADDRESS.productionId)).toEqual(actions);
  await world.db.transaction(async (tx) => { if (oldSettings === null) tx.delete(settingsPath); else tx.set(settingsPath, oldSettings); });
  let raced = false;
  const racingDb: StateDatabase = {
   get: world.db.get.bind(world.db), listActions: world.db.listActions.bind(world.db),
   async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
    const caller = new Error().stack?.split("\n")[2] ?? "";
    if (!raced && caller.includes("acceptStudioAgentCandidate")) {
     raced = true;
     await setOperationCaps(world.db, { "shot-still": 888888 }, 92);
    }
    return world.db.transaction(body);
   },
  };
  studioRecordingsThrough(racingDb, world.db);
  await expect(acceptStudioAgentCandidate({ ...rt, db: racingDb }, ADDRESS, { person: owner, candidateId: candidate.candidateId, viewDigest: view.viewDigest, ...(view.shotQuote?.startsDigest ? { confirmedStartsDigest: view.shotQuote.startsDigest } : {}) })).rejects.toMatchObject({ code: "price_changed" });
  expect(raced).toBe(true);
  expect((await readStudioArtifact(world.db, { ...ADDRESS, artifactId: baseRef.artifactId }))?.revision.revision).toBe(baseRef.revision);
  expect(await readStudioShotAcceptance(world.db, ADDRESS, candidate.candidateId)).toBeNull();
  expect(await world.db.listActions(ACCOUNT, ADDRESS.productionId)).toEqual(actions);
  expect([...world.db.exportDocuments()].filter(([path]) => path.includes("/callBudgets/") || path.includes("/studyRequests/"))).toEqual(authorityBefore);
  await world.db.transaction(async (tx) => { if (oldSettings === null) tx.delete(settingsPath); else tx.set(settingsPath, oldSettings); });
  await acceptStudioAgentCandidate(rt, ADDRESS, { person: owner, candidateId: candidate.candidateId, viewDigest: view.viewDigest, ...(view.shotQuote?.startsDigest ? { confirmedStartsDigest: view.shotQuote.startsDigest } : {}) });
  const pending = await readStudioShotAcceptance(world.db, ADDRESS, candidate.candidateId);
  expect(pending?.state).toBe("pending");
  if (!pending) throw new Error("missing pending acceptance");
  expect(pending.studies.map((study) => study.artifactId)).toEqual(["board-study/SH02"]);
  const due = await planStudioStudies(rt, ADDRESS, "storyboard", { assume: { callId: pending.callId, accepts: "shot-plan", sends: [] } });
  if (due.kind !== "jobs") throw new Error(`expected the accepted shot's study, got ${due.kind}`);
  expect(due.jobs.map((job) => ({ artifactId: job.input.result.artifactId, workDigest: job.workDigest }))).toEqual(pending.studies);
  expect(pending?.shotRefs.find((ref) => ref.artifactId === baseRef.artifactId)?.digest).toBe(contentRef.digest);
  expect(await world.db.listActions(ACCOUNT, ADDRESS.productionId)).toEqual(actions);
 });
});
