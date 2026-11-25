import type { ArtifactRef, HumanStage } from "../../../../core/src/studio/common.ts";
import type { StudioArtifactSnapshot } from "./contract.ts";

/** Artifact IDs shown alongside a decision. Later lanes add their stage-specific rows here. */
export const STUDIO_SHOWN_DOCUMENTS: {
  readonly common: readonly string[];
  readonly stages: Readonly<Partial<Record<HumanStage, readonly string[]>>>;
} = {
  common: ["audience", "premise", "synopsis", "treatment", "episode-arc"],
  stages: { board: ["script"], still: ["direction-book"], cut: ["script"], screening: ["animatic"] },
};

/** Current document revisions shown with this stage, in artifact ID order. */
export function studioShownDocuments(stage: HumanStage, artifacts: readonly StudioArtifactSnapshot[]): readonly ArtifactRef[] {
  const ids = new Set([...STUDIO_SHOWN_DOCUMENTS.common, ...(STUDIO_SHOWN_DOCUMENTS.stages[stage] ?? [])]);
  return artifacts.filter((artifact) => ids.has(artifact.artifactId))
    .map(({ artifactId, revision, digest }) => ({ artifactId, revision, digest }))
    .sort((a, b) => a.artifactId < b.artifactId ? -1 : a.artifactId > b.artifactId ? 1 : 0);
}
