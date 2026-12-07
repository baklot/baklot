import { expect, test } from "bun:test";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import type { StudioBindingState, StudioQualifiedEntry } from "../../src/hosted/studio/contract.ts";
import { loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import { STUDIO_DEPENDENCY_GRAPH } from "../../src/hosted/studio/dependency-graph.ts";
import { studioArtifactInputDigest } from "../../src/hosted/studio/graph.ts";
import { AUDIO_CLOCK, AUDIO_ID, audioRecordingFixture } from "./fixtures/audio-recording.ts";

const acceptedNoShots = (state: StudioBindingState): StudioBindingState => ({
  ...state, qualified: new Map([["accepted" as const, new Map<string, StudioQualifiedEntry>()]]),
});

function inputDigest(state: StudioBindingState, artifactId: string): string {
  const result = studioArtifactInputDigest(state, artifactId);
  if (!result.ok) throw new Error(`${artifactId}: ${result.reasons.join("; ")}`);
  return result.digest;
}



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
