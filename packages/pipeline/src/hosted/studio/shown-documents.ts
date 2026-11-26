import type { ArtifactRef, HumanStage } from "../../../../core/src/studio/common.ts";
import type { StudioArtifactSnapshot } from "./contract.ts";

/**
 * Artifact IDs shown alongside a decision. Later lanes add their stage-specific rows here. `only` names a stage that shows
 * nothing but what it lists: the common documents are not added to it, so a person who is invited for that one decision
 * reaches no other document through it. The screening shows the animatic alone.
 */
export const STUDIO_SHOWN_DOCUMENTS: {
  readonly common: readonly string[];
  readonly stages: Readonly<Partial<Record<HumanStage, readonly string[]>>>;
  readonly only: Readonly<Partial<Record<HumanStage, readonly string[]>>>;
} = {
  common: ["audience", "premise", "synopsis", "treatment", "episode-arc"],
  stages: { board: ["script"], still: ["direction-book"], cut: ["script"] },
  only: { screening: ["animatic"] },
};

/** Current document revisions shown with this stage, in artifact ID order. */
export function studioShownDocuments(stage: HumanStage, artifacts: readonly StudioArtifactSnapshot[]): readonly ArtifactRef[] {
  const ids = new Set(STUDIO_SHOWN_DOCUMENTS.only[stage] ?? [...STUDIO_SHOWN_DOCUMENTS.common, ...(STUDIO_SHOWN_DOCUMENTS.stages[stage] ?? [])]);
  return artifacts.filter((artifact) => ids.has(artifact.artifactId))
    .map(({ artifactId, revision, digest }) => ({ artifactId, revision, digest }))
    .sort((a, b) => a.artifactId < b.artifactId ? -1 : a.artifactId > b.artifactId ? 1 : 0);
}
