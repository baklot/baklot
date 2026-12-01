import { describe, expect, test } from "bun:test";
import { assertStudioConsentFence, prepareStudioDecisionConsent, STUDIO_RECORDING_HELD_LINE } from "../../src/hosted/studio/audio/consent-fence.ts";
import { studioDigest, studioHeadPath } from "../../src/hosted/studio/contract.ts";
import { writeStudioLayerArtifacts } from "../../src/hosted/studio/scope-store.ts";
import { readStageBinding, readStageCalls, readStageCallsHead, readStageNotesHead, recordStageCall, stageCallFence, studioStageDecisionSubject, type StudioStageCallView } from "../../src/hosted/studio/stage-calls.ts";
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
   expect(subject.layered?.map((source) => source.layer.kind)).toEqual(["project"]);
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
});
