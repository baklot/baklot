import { describe, expect, test } from "bun:test";
import { assertStudioConsentFence, prepareStudioDecisionConsent, STUDIO_RECORDING_HELD_LINE } from "../../src/hosted/studio/audio/consent-fence.ts";
import { studioArtifactRevisionPath, studioDigest, studioHeadPath } from "../../src/hosted/studio/contract.ts";
import { readStudioLayerArtifact, studioLayerArtifactRevisionPath, writeStudioLayerArtifacts } from "../../src/hosted/studio/scope-store.ts";
import { readStageBinding, readStageCalls, readStageCallsHead, readStageNotesHead, recordStageCall, stageCallFence, studioStageBindingOf, studioStageDecisionSubject, type StudioStageCallView } from "../../src/hosted/studio/stage-calls.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { AUDIO_CLOCK, AUDIO_NOW, audioRecordingFixture } from "./fixtures/audio-recording.ts";
import { inheritedRecordingPlan } from "./fixtures/audio-plan-lineage.ts";
import type { AudioWorld } from "./fixtures/audio-world.ts";

const projectLayer = { kind: "project" as const, projectId: "own" };
const at = new Date(AUDIO_NOW).toISOString();
const otherCast = { schemaVersion: 1, members: [{ role: "known_person", id: "other", name: "Other Guest", personId: "other-person", rightsRequired: { likeness: false, voice: true } }] };

/** The People stage's call view as the stage page reads it: an ordinary Accept, with no review copy. */
async function peopleView(w: AudioWorld): Promise<StudioStageCallView> {
 const { binding, source } = await readStageBinding(w.db, w.address, loadStudioStageRegistry().byId.people);
 const [calls, notes] = await Promise.all([readStageCallsHead(w.db, w.address, "people"), readStageNotesHead(w.db, w.address, "people")]);
 return {
  stageId: "people", decisionStage: false, waiting: true, version: null, binding,
  viewDigest: studioDigest({ stageId: "people", binding }), fence: stageCallFence(binding, calls, notes, source),
 };
}

describe("an ordinary People acceptance on a merged stage", () => {
 test("is accepted before any recording exists", async () => {
  const w: AudioWorld = await audioRecordingFixture();
  try {
   // A project cast member the production inherits: the effective cast merges it with the production's own cast.
   await writeStudioLayerArtifacts(w.db, w.address.accountId, [{
    lineage: { from: "human_input" }, layer: projectLayer, artifactId: "cast", type: "cast", baseRevision: null, content: otherCast,
    author: w.person, origin: "human_edit", summary: "A project cast member.",
   }], { clock: AUDIO_CLOCK });
   // The fixture's run has no units, so a production view cannot be evaluated with its head in place. As audio-decision-consent does, drop the head after setup.
   await w.db.transaction(async (tx) => tx.delete(studioHeadPath(w.address.accountId, w.address.productionId)));
   const view = await peopleView(w);
   await recordStageCall(w.rt, w.address, { person: w.person, call: "accept", clientViewDigest: view.viewDigest, view });
   expect((await readStageCalls(w.db, w.address, "people")).map((call) => call.call)).toEqual(["accept"]);
   const subject = await studioStageDecisionSubject(w.rt, w.address, view);
   expect(subject.sources?.map((source) => source.layer.kind)).toEqual(["project", "production"]);
  } finally { await w.close(); }
 });

 test("stays held when a layer source cites a withdrawn take", async () => {
  const w: AudioWorld = await audioRecordingFixture();
  try {
   await inheritedRecordingPlan(w);
   await w.db.transaction(async (tx) => tx.delete(studioHeadPath(w.address.accountId, w.address.productionId)));
   const view = await peopleView(w);
   await w.withdraw("ana-ruiz");
   const subject = await studioStageDecisionSubject(w.rt, w.address, view);
   const fence = await prepareStudioDecisionConsent(w.rt, w.address, subject);
   await expect(w.db.transaction((tx) => assertStudioConsentFence(tx, w.address, at, fence))).rejects.toMatchObject({
    name: "StudioConsentHeld", reason: "rights_withdrawn",
   });
   await expect(recordStageCall(w.rt, w.address, { person: w.person, call: "accept", clientViewDigest: view.viewDigest, view })).rejects.toMatchObject({
    code: "not_ready", line: STUDIO_RECORDING_HELD_LINE,
   });
   expect(await readStageCalls(w.db, w.address, "people")).toEqual([]);
  } finally { await w.close(); }
 });

 test("an incomplete copied source holds the People call", async () => {
  const w: AudioWorld = await audioRecordingFixture();
  try {
   await writeStudioLayerArtifacts(w.db, w.address.accountId, [{
    lineage: { from: "human_input" }, layer: projectLayer, artifactId: "cast", type: "cast", baseRevision: null, content: otherCast,
    author: w.person, origin: "human_edit", summary: "Project cast",
   }], { clock: AUDIO_CLOCK });
   const shared = await readStudioLayerArtifact(w.db, w.address.accountId, projectLayer, "cast");
   if (!shared) throw new Error("project cast missing");
   const copy = { productionId: w.address.productionId, artifactId: "cast", revision: 999, digest: studioDigest("missing copy") };
   await w.db.transaction(async (tx) => tx.set(studioLayerArtifactRevisionPath(w.address.accountId, projectLayer, "cast", 1), {
    ...shared.revision, origin: "change_request", proposalId: "share-test",
    inputs: [{ artifactId: copy.artifactId, revision: copy.revision, digest: copy.digest }], copiedFrom: copy,
   }));
   await w.db.transaction(async (tx) => tx.delete(studioHeadPath(w.address.accountId, w.address.productionId)));
   const view = await peopleView(w);
   const subject = await studioStageDecisionSubject(w.rt, w.address, view);
   expect(subject.sources?.find((source) => source.layer.kind === "project")?.complete).toBe(false);
   await expect(recordStageCall(w.rt, w.address, { person: w.person, call: "accept", clientViewDigest: view.viewDigest, view }))
    .rejects.toMatchObject({ code: "not_ready", line: STUDIO_RECORDING_HELD_LINE });
   expect(await readStageCalls(w.db, w.address, "people")).toEqual([]);
  } finally { await w.close(); }
 });

 test("a project source with a tampered stored digest holds", async () => {
  const w: AudioWorld = await audioRecordingFixture();
  try {
   await writeStudioLayerArtifacts(w.db, w.address.accountId, [{
    lineage: { from: "human_input" }, layer: projectLayer, artifactId: "cast", type: "cast", baseRevision: null, content: otherCast,
    author: w.person, origin: "human_edit", summary: "Project cast",
   }], { clock: AUDIO_CLOCK });
   await w.db.transaction(async (tx) => tx.delete(studioHeadPath(w.address.accountId, w.address.productionId)));
   const view = await peopleView(w);
   const subject = await studioStageDecisionSubject(w.rt, w.address, view);
   const fence = await prepareStudioDecisionConsent(w.rt, w.address, subject);
   const path = studioLayerArtifactRevisionPath(w.address.accountId, projectLayer, "cast", 1);
   const shared = await w.db.get<Record<string, unknown>>(path);
   if (!shared) throw new Error("project cast missing");
   await w.db.transaction(async (tx) => tx.set(path, { ...shared, digest: studioDigest("tampered project digest") }));
   await expect(w.db.transaction((tx) => assertStudioConsentFence(tx, w.address, at, fence)))
    .rejects.toMatchObject({ name: "StudioConsentHeld", reason: "rights_missing" });
   expect(await readStageCalls(w.db, w.address, "people")).toEqual([]);
  } finally { await w.close(); }
 });

 test("a primary without source rows is checked against its stored production digest", async () => {
  const w: AudioWorld = await audioRecordingFixture();
  try {
   await w.db.transaction(async (tx) => tx.delete(studioHeadPath(w.address.accountId, w.address.productionId)));
   const original = await peopleView(w);
   const primary = { artifactId: "recording-set", revision: 1, digest: studioDigest("wrong production digest") };
   const path = studioArtifactRevisionPath(w.address.accountId, w.address.productionId, primary.artifactId, primary.revision);
   await w.db.transaction(async (tx) => tx.set(path, {
    ...primary, digest: studioDigest("actual production digest"), type: "recording-set", parentRevision: null, baseDigest: null,
    schemaVersion: null, createdAt: at, author: w.person, origin: "human_edit", summary: "Unindexed recording set", inputs: [],
   }));
   const binding = studioStageBindingOf([primary], []);
   const [calls, notes] = await Promise.all([readStageCallsHead(w.db, w.address, "voice"), readStageNotesHead(w.db, w.address, "voice")]);
   const view = { ...original, stageId: "voice" as const, binding, viewDigest: studioDigest({ stageId: "voice", binding }), fence: stageCallFence(binding, calls, notes, original.fence.source) };
   const subject = await studioStageDecisionSubject(w.rt, w.address, view);
   expect(subject.refs).toEqual([primary]);
   expect(await w.db.get(path)).not.toBeNull();
   await expect(recordStageCall(w.rt, w.address, { person: w.person, call: "accept", clientViewDigest: view.viewDigest, view }))
    .rejects.toMatchObject({ code: "not_ready", line: STUDIO_RECORDING_HELD_LINE });
   expect(await readStageCalls(w.db, w.address, "people")).toEqual([]);
  } finally { await w.close(); }
 });
});
