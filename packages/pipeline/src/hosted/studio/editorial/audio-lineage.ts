import type { ArtifactRef } from "../../../../../core/src/studio/common.ts";

/**
 * The recordings a sound-only program carries, as the exact immutable revisions it was made from. A revision's inputs are what
 * the consent hold walks, and the documents an edit is made from (the timeline, the sound edit, the edit decision) name no
 * recording in their own inputs, so a program that cites only them could not be held when a recording's grant is withdrawn.
 * Every sound-only render that writes a revision cites these beside its documents.
 */
export function studioRecordingLineage(refs: readonly ArtifactRef[]): ArtifactRef[] {
  const recordings = new Map<string, ArtifactRef>();
  for (const { artifactId, revision, digest } of refs) {
    if (artifactId.startsWith("recording/")) recordings.set(`${artifactId}@${revision}`, { artifactId, revision, digest });
  }
  return [...recordings.values()].sort((a, b) => a.artifactId.localeCompare(b.artifactId) || a.revision - b.revision);
}
