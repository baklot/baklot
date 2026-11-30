import { expect, test } from "bun:test";
import type { Json } from "../../src/hosted/production-state.ts";
import { writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { addStudioRecording } from "../../src/hosted/studio/audio/recordings.ts";
import { bindCandidateInputDigests } from "../../src/hosted/studio/agent-candidates.ts";
import { studioAfterChange } from "../../src/hosted/studio/change.ts";
import { loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import { studioAudioFirstCut } from "../../src/hosted/studio/editorial/audio-cut.ts";
import { studioArtifactCurrency, studioArtifactInputDigest } from "../../src/hosted/studio/graph.ts";
import type { StudioBindingState, StudioQualifiedEntry } from "../../src/hosted/studio/contract.ts";
import { AUDIO_CLOCK, AUDIO_ID, audioRecordingFixture } from "./fixtures/audio-recording.ts";

/** A sound-only production has no shots, so nothing is accepted: the qualified table the engine would hold, empty. */
const noShots = (state: StudioBindingState): StudioBindingState => ({ ...state, qualified: new Map([["accepted" as const, new Map<string, StudioQualifiedEntry>()]]) });

/**
 * A candidate is recorded under the input digest of the state it would leave behind, and read current against the state it did
 * leave behind. The state a candidate would leave must therefore be of the same medium: a sound-only production's timeline and
 * sound edit derive the recording set only for audio, and a hypothetical state that forgot the medium recorded a digest the
 * real one could never reproduce, so the accepted cut read "out of date" and Continuity never started.
 */
test("a candidate's recorded input digest equals the digest of the audio production it lands in", async () => {
  const w = await audioRecordingFixture();
  try {
    await w.grant();
    const added = await addStudioRecording(w.rt, w.address, w.input);
    const file = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` };
    const cut = studioAudioFirstCut([{ recordingId: AUDIO_ID, order: 1, file, frames: 60 }], new Map(), 30);
    if (!cut) throw new Error("no audio cut");
    const before = noShots(await loadStudioBindingState(w.db, w.address));
    expect(before.medium).toBe("audio");

    // The hypothetical state keeps the medium and the audio plan.
    const hypothetical = studioAfterChange(before, []);
    expect(hypothetical.medium).toBe("audio");
    expect(hypothetical.artifacts.has("production-plan")).toBe(before.artifacts.has("production-plan"));

    const writes = (["timeline", "sound-edit"] as const).map((artifactId) => ({
      lineage: { from: "sources" as const, refs: [file] }, ...w.address, artifactId, type: artifactId, baseRevision: null,
      content: (artifactId === "timeline" ? cut.timeline : cut.soundEdit) as unknown as Json,
      author: w.person, origin: "human_edit" as const, summary: `First ${artifactId}`,
    }));
    const bound = bindCandidateInputDigests(before, writes);
    for (const write of bound) await writeStudioArtifact(w.db, { ...write, lineage: { from: "sources", refs: [file] } }, { clock: AUDIO_CLOCK });

    const after = noShots(await loadStudioBindingState(w.db, w.address));
    for (const artifactId of ["timeline", "sound-edit"] as const) {
      const recorded = bound.find((write) => write.artifactId === artifactId)!.inputDigest;
      const current = studioArtifactInputDigest(after, artifactId);
      expect(current.ok).toBe(true);
      const landed: string | null = current.ok ? current.digest : null;
      expect(recorded === undefined ? null : recorded).toEqual(landed);
      expect(studioArtifactCurrency(after, artifactId).current).toBe(true);
    }
  } finally { await w.close(); }
});
