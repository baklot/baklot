import type { ArtifactRef } from "../../../../../core/src/studio/common.ts";
import { validateRecordingSet } from "../../../../../core/src/studio/documents/recording-set.ts";
import { validateSoundEdit } from "../../../../../core/src/studio/documents/sound-edit.ts";
import { studioFinalProgramArtifact, type StudioBindingState } from "../contract.ts";
import { studioRecordingLineage } from "../editorial/audio-lineage.ts";

/**
 * The exact recording revisions the locked cut is made from: those its sound edit places, and the program mix it made, whose
 * inputs name them. A take that was replaced stays indexed under its old artifact id, and is not part of the cut. Until a cut
 * exists there is nothing to name, so the current takes stand in for it.
 */
export function lockedCutRecordings(state: StudioBindingState): ArtifactRef[] {
 const program = state.artifacts.get(studioFinalProgramArtifact(state.medium));
 const sound = validateSoundEdit(state.artifacts.get("sound-edit")?.content);
 const placed = studioRecordingLineage(sound.valid ? Object.values(sound.value.placements).map((placement) => placement.artifact) : []);
 if (program === undefined && placed.length === 0) {
  const set = validateRecordingSet(state.artifacts.get("recording-set")?.content);
  return studioRecordingLineage(set.valid ? set.value.items.flatMap((item) => item.file === null ? [] : [item.file]) : []);
 }
 return [...placed, ...(program === undefined ? [] : [{ artifactId: program.artifactId, revision: program.revision, digest: program.digest }])];
}
