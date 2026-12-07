import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import type { Json } from "../../src/hosted/production-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import type { BacklotRunState } from "../../src/run.ts";
import type { WorkflowEvidence } from "../../src/hosted/workflow-graph.ts";
import { addStudioRecording } from "../../src/hosted/studio/audio/recordings.ts";
import { CUT_UNIT, studioDigest, type StudioBindingState, type StudioQualifiedEntry } from "../../src/hosted/studio/contract.ts";
import { loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import { STUDIO_DEPENDENCY_GRAPH } from "../../src/hosted/studio/dependency-graph.ts";
import { evaluateStudio } from "../../src/hosted/studio/evaluation.ts";
import { rederiveStudioEditDecision } from "../../src/hosted/studio/edit-decision.ts";
import { studioAudioFirstCut } from "../../src/hosted/studio/editorial/audio-cut.ts";
import { studioArtifactCurrency, studioArtifactInputDigest, studioDecisionBinding, studioGateBinding } from "../../src/hosted/studio/graph.ts";
import { STUDIO_RUN_FORMAT } from "../../src/hosted/studio/kind.ts";
import { studioPipelineFor } from "../../src/hosted/studio/pipelines.ts";
import { AUDIO_CLOCK, AUDIO_ID, audioRecordingFixture } from "./fixtures/audio-recording.ts";
import { confirmedProduceRelease, gateReleaseFor } from "./fixtures/synthetic-production.ts";

const acceptedNoShots = (state: StudioBindingState): StudioBindingState => ({
  ...state, qualified: new Map([["accepted" as const, new Map<string, StudioQualifiedEntry>()]]),
});

function inputDigest(state: StudioBindingState, artifactId: string): string {
  const result = studioArtifactInputDigest(state, artifactId);
  if (!result.ok) throw new Error(`${artifactId}: ${result.reasons.join("; ")}`);
  return result.digest;
}

function cutBinding(state: StudioBindingState) {
  const result = studioGateBinding(state, CUT_UNIT, "cut_lock");
  if (!result.ok) throw new Error(`cut_lock: ${result.reasons.join("; ")}`);
  return result;
}

test("replacing an audio take makes the authored cut stale and moves its cut-lock binding", async () => {
  const w = await audioRecordingFixture();
  try {
    await w.grant();
    const original = await addStudioRecording(w.rt, w.address, w.input);
    const file = { artifactId: original.artifactId, revision: original.revision, digest: `sha256:${w.input.hex}` };
    const cut = studioAudioFirstCut([{ recordingId: AUDIO_ID, order: 1, file, frames: 60 }], new Map(), 30);
    if (!cut) throw new Error("no audio cut");
    const release = confirmedProduceRelease(gateReleaseFor(w.address.productionId));
    const state = async () => acceptedNoShots(await loadStudioBindingState(w.db, w.address, release.release));
    for (const [artifactId, content] of [["timeline", cut.timeline], ["sound-edit", cut.soundEdit]] as const) {
      const before = await state();
      await writeStudioArtifact(w.db, {
        lineage: { from: "sources", refs: [file] },
        ...w.address, artifactId, type: artifactId, baseRevision: null,
        content: content as unknown as Json, inputDigest: inputDigest(before, artifactId),
        author: w.person, origin: "human_edit", summary: `First ${artifactId}`
      }, { clock: AUDIO_CLOCK });
    }
    await rederiveStudioEditDecision(w.db, w.address, { clock: AUDIO_CLOCK });
    const before = await state();
    expect(before.medium).toBe("audio");
    for (const id of ["timeline", "sound-edit", "edit-decision"]) expect(studioArtifactCurrency(before, id).current).toBe(true);
    const beforeSet = before.artifacts.get("recording-set")!;
    const gateBefore = cutBinding(before);
    const instrument = studioGateBinding(before, CUT_UNIT, "cut_lock", "instrument");
    const agent = studioGateBinding(before, CUT_UNIT, "cut_lock", "agent");
    const decision = studioDecisionBinding(before, "cut", { kind: "production" });
    if (!instrument.ok || !agent.ok || !decision.ok) throw new Error("cut evidence cannot bind");
    const at = new Date(AUDIO_CLOCK()).toISOString();
    const pipeline = studioPipelineFor("audio");
    const run: BacklotRunState = {
      schemaVersion: 1, id: "run-audio-cut", pipelineId: pipeline.id, status: "active", activeStationIndex: 1,
      stations: [
        { slug: "intent", status: "locked", lockedAt: at, units: [] },
        {
          slug: "produce", status: "active", lockedAt: null, units: [{
            id: "cut", outputs: [], requiredGates: ["cut_lock", "assembly"], beats: [],
            gates: { cut_lock: { status: "pass", detail: "fixture pass" } },
          }]
        },
        { slug: "deliver", status: "pending", lockedAt: null, units: [] },
      ], createdAt: at, updatedAt: at,
    };
    const instrumentEvidence: WorkflowEvidence = {
      station: "produce", unitId: "cut", gate: "cut_lock", binding: instrument.binding, evidenceId: "cut-instrument",
      instrumentAvailable: true, result: "pass", authority: "instrument", recordedAt: at,
    };
    const agentEvidence: WorkflowEvidence = {
      station: "produce", unitId: "cut", gate: "cut_lock", binding: agent.binding, evidenceId: "cut-agent",
      instrumentAvailable: true, result: "pass", authority: "agent", recordedAt: at,
    };
    const humanEvidence: WorkflowEvidence = {
      station: "produce", unitId: "cut", gate: "cut_lock", binding: decision.binding, evidenceId: "cut-human",
      instrumentAvailable: true, result: "pass", authority: "human", reviewerId: w.person.accountId,
      policyVersion: "1", productionId: w.address.productionId, productionRevision: 1, reviewVersion: "1", recordedAt: at,
    };
    const human = {
      humanAuthority: {
        production: { id: w.address.productionId, revision: 1, ownerId: w.person.accountId }, reviews: [{
          station: "produce" as const, unitId: "cut", gate: "cut_lock", binding: {
            stageId: "cut", artifactDigest: decision.binding.artifactDigest, inputDigest: decision.binding.inputDigest,
            rubricDigest: decision.binding.rubricDigest, configDigest: decision.binding.configDigest,
            eligibleReviewers: [w.person.accountId], ownerId: w.person.accountId, policyVersion: "1",
          }, productionId: w.address.productionId, productionRevision: 1, reviewVersion: "1", currentReviewVersion: "1",
        }]
      }, evidence: [humanEvidence],
    };
    const evaluate = (current: StudioBindingState) => evaluateStudio({
      state: current, policy: current.policy, pipeline, productionId: w.address.productionId, confirmed: release.confirmed,
      run: { format: STUDIO_RUN_FORMAT, run, evidence: [instrumentEvidence, agentEvidence] }, human,
    });
    const locked = evaluate(before);
    const edit = before.artifacts.get("edit-decision")!;
    expect(locked.qualified.get("locked")?.get("cut")).toEqual({ artifactId: "edit-decision", digest: edit.digest });
    const bound = { ...before, qualified: locked.qualified };
    const program = await w.store.put({ ...w.address, unitId: "audio", operation: "graph-fixture" }, Buffer.from("mixed program"), "audio/wav");
    await writeStudioArtifact(w.db, {
      lineage: { from: "sources", refs: [{ artifactId: "edit-decision", revision: edit.revision, digest: edit.digest }, file] },
      ...w.address, artifactId: "program-mix", type: "program-mix", baseRevision: null,
      content: null, digest: program.digest, author: { kind: "system", component: "test" }, origin: "transform",
      inputs: [{ artifactId: "edit-decision", revision: edit.revision, digest: edit.digest }, file],
      inputDigest: inputDigest(bound, "program-mix"), summary: "Mixed program"
    }, { clock: AUDIO_CLOCK });
    expect(studioArtifactCurrency({ ...await state(), qualified: locked.qualified }, "program-mix").current).toBe(true);
    const captionState = { ...await state(), qualified: locked.qualified };
    await writeStudioArtifact(w.db, {
      lineage: { from: "human_input" },
      ...w.address, artifactId: "captions", type: "captions", baseRevision: null,
      content: { schemaVersion: 1, timingSource: "narration_cues", cues: [{ cueId: "first", text: "Original words", fromFrame: 0, toFrame: 30 }] },
      author: w.person, origin: "human_edit", inputDigest: inputDigest(captionState, "captions"), summary: "Captions"
    }, { clock: AUDIO_CLOCK });
    expect(studioArtifactCurrency({ ...await state(), qualified: locked.qualified }, "captions").current).toBe(true);
    await writeStudioArtifact(w.db, {
      lineage: { from: "sources", refs: [file] },
      ...w.address, artifactId: `transcript/${AUDIO_ID}/1`, type: "transcript", baseRevision: null,
      content: { schemaVersion: 1, recordingId: AUDIO_ID, recording: file, words: [{ text: "Corrected", startMs: 0, endMs: 300 }], text: "Corrected" },
      author: { kind: "system", component: "test" }, origin: "transform", inputs: [file], inputDigest: studioDigest(file), summary: "Transcript"
    }, { clock: AUDIO_CLOCK });
    expect(studioArtifactCurrency({ ...await state(), qualified: locked.qualified }, "captions").current).toBe(false);

    const bytes = Buffer.from("replacement recording, not the old take");
    const replacement = await addStudioRecording(w.rt, w.address, { ...w.input, bytes, hex: createHash("sha256").update(bytes).digest("hex") });
    expect(replacement).toMatchObject({ artifactId: `recording/${AUDIO_ID}/2`, setRevision: 2 });
    const after = await state();
    expect(after.artifacts.get("recording-set")?.revision).toBe(2);
    expect(after.artifacts.get("recording-set")?.digest).not.toBe(beforeSet.digest);
    expect(studioArtifactCurrency(after, "timeline").current).toBe(false);
    expect(studioArtifactCurrency(after, "sound-edit").current).toBe(false);
    const gateAfter = cutBinding(after);
    expect(gateAfter.binding.inputDigest).not.toBe(gateBefore.binding.inputDigest);
    expect(studioDigest(gateAfter.binding)).not.toBe(studioDigest(gateBefore.binding));
    const stale = evaluate(after);
    expect(stale.qualified.get("locked")?.get("cut")).toMatchObject({ unavailable: expect.stringContaining("cut_lock is") });
    expect(studioArtifactCurrency({ ...after, qualified: stale.qualified }, "program-mix").current).toBe(false);
    expect(gateBefore.resolutions.find((item) => item.selector === "recording-set")?.entries).toEqual([
      { id: "recording-set", digest: beforeSet.digest },
    ]);
  } finally { await w.close(); }
});

test("a picture timeline does not derive from a recording set", async () => {
  const w = await audioRecordingFixture({ picture: true });
  try {
    const state = acceptedNoShots(await loadStudioBindingState(w.db, w.address));
    expect(state.medium).toBe("picture");
    const timelineInput = STUDIO_DEPENDENCY_GRAPH().artifactTypes.timeline.inputs.find((input) => input.selector === "recording-set");
    expect(timelineInput).toMatchObject({ edge: "derives", requiredForMedium: ["audio"] });
    const before = inputDigest(state, "timeline");
    await writeStudioArtifact(w.db, {
      lineage: { from: "human_input" },
      ...w.address, artifactId: "recording-set", type: "recording-set", baseRevision: null,
      content: { schemaVersion: 1, items: [{ recordingId: AUDIO_ID, file: null }] }, author: w.person, origin: "human_edit", summary: "An unrelated recording set"
    }, { clock: AUDIO_CLOCK });
    const after = acceptedNoShots(await loadStudioBindingState(w.db, w.address));
    expect((await readStudioArtifact(w.db, { ...w.address, artifactId: "recording-set" }))?.revision.revision).toBe(1);
    expect(inputDigest(after, "timeline")).toBe(before);
  } finally { await w.close(); }
});
