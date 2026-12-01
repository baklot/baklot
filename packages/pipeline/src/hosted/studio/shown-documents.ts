import type { ArtifactRef, HumanStage } from "../../../../core/src/studio/common.ts";
import { validateCurrentDeliveryManifest } from "../../../../core/src/studio/documents/delivery-manifest.ts";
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
  stages: { board: ["script"], plan: ["script", "recording-plan"], still: ["direction-book"], cut: ["script"] },
  only: { screening: ["animatic"] },
};

/** Whether this artifact is one of the documents the decision is allowed to show. */
export function studioShownDocumentAllowed(stage: HumanStage, artifactId: string): boolean {
  const only = STUDIO_SHOWN_DOCUMENTS.only[stage];
  return only !== undefined ? only.includes(artifactId)
    : STUDIO_SHOWN_DOCUMENTS.common.includes(artifactId) || (STUDIO_SHOWN_DOCUMENTS.stages[stage]?.includes(artifactId) ?? false)
      || (stage === "package" && (artifactId === "delivery-manifest" || artifactId.startsWith("master-spec/")));
}

/** Current document revisions shown with this stage, in artifact ID order. */
export function studioShownDocuments(stage: HumanStage, artifacts: readonly StudioArtifactSnapshot[]): readonly ArtifactRef[] {
  const ids = new Set(STUDIO_SHOWN_DOCUMENTS.only[stage] ?? [...STUDIO_SHOWN_DOCUMENTS.common, ...(STUDIO_SHOWN_DOCUMENTS.stages[stage] ?? [])]);
  const refs = artifacts.filter((artifact) => ids.has(artifact.artifactId))
    .map(({ artifactId, revision, digest }) => ({ artifactId, revision, digest }));
  if (stage === "package") {
    const manifest = artifacts.find((artifact) => artifact.artifactId === "delivery-manifest");
    const parsed = validateCurrentDeliveryManifest(manifest?.content);
    if (manifest && parsed.valid) {
      refs.push({ artifactId: manifest.artifactId, revision: manifest.revision, digest: manifest.digest });
      refs.push(...Object.values(parsed.value.outputs).map((output) => output.specification));
    }
  }
  return refs.sort((a, b) => a.artifactId < b.artifactId ? -1 : a.artifactId > b.artifactId ? 1 : 0);
}
