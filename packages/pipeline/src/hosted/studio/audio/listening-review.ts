import type { StudioReviewSource } from "../../../../../core/src/studio/review-media.ts";
import { readStudioAnimaticEvidence } from "../animatic-record.ts";
import { readStudioArtifact } from "../artifact-store.ts";
import type { StudioRuntime } from "../contract.ts";
import type { StudioAddress } from "../controller-core.ts";

/** The source is stored with the exact animatic revision, so older versions stay reviewable. */
export async function readStudioListeningRoughReviewSource(rt: StudioRuntime, address: StudioAddress, version: number): Promise<StudioReviewSource | null> {
  const artifact = await readStudioArtifact(rt.db, { ...address, artifactId: "animatic", revision: version });
  if (!artifact || artifact.revision.revision !== version) return null;
  const evidence = await readStudioAnimaticEvidence(rt.db, address, version, artifact.revision.digest);
  const source = evidence?.audio?.reviewSource;
  if (!source || source.productionId !== address.productionId || source.version !== version ||
    !source.programs.some((program) => "digest" in program && program.digest === evidence.render.program.digest) ||
    !source.tracks.some((track) => track.items.some((item) => item.source?.artifactId === "animatic" && item.source.revision === version && item.source.digest === artifact.revision.digest))) return null;
  return source;
}
