import type { ArtifactRef } from "../../../../core/src/studio/common.ts";
import { studioDigest, type StudioArtifactSnapshot } from "./contract.ts";

/**
 * What a proof-of-concept study is made from: the direction, the premise and the constraints, each at its current
 * revision. A study carries no graph inputs, so its currency is this: it is current when the inputs it recorded are the
 * ones now in force. Null when any of the three is not yet written.
 */
export function studioPocStudyInputs(artifacts: ReadonlyMap<string, Pick<StudioArtifactSnapshot, "artifactId" | "revision" | "digest">>): readonly ArtifactRef[] | null {
  const refs: ArtifactRef[] = [];
  for (const artifactId of ["directions", "premise", "constraints"]) {
    const snapshot = artifacts.get(artifactId);
    if (snapshot === undefined) return null;
    refs.push({ artifactId: snapshot.artifactId, revision: snapshot.revision, digest: snapshot.digest });
  }
  return refs;
}

/** Whether a study's recorded inputs are the inputs now in force. */
export function studioPocStudyCurrent(recorded: readonly ArtifactRef[], inForce: readonly ArtifactRef[] | null): boolean {
  return inForce !== null && studioDigest(recorded) === studioDigest(inForce);
}
