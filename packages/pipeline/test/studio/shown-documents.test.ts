import { describe, expect, test } from "bun:test";
import type { ArtifactType } from "../../../core/src/studio/common.ts";
import type { StudioArtifactSnapshot } from "../../src/hosted/studio/contract.ts";
import { studioVisibleStages } from "../../src/hosted/studio/scope.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { STUDIO_SHOWN_DOCUMENTS, studioShownDocuments } from "../../src/hosted/studio/shown-documents.ts";

const DIGEST = `sha256:${"a".repeat(64)}`;

function snapshot(artifactId: string, type: ArtifactType): StudioArtifactSnapshot {
  return { artifactId, type, revision: 1, digest: DIGEST, content: null, inputDigest: null };
}

/** The animatic, every document that is common to the decisions, and the script a board and a cut also show. */
const ARTIFACTS: readonly StudioArtifactSnapshot[] = [
  snapshot("animatic", "animatic"), snapshot("audience", "audience"), snapshot("premise", "premise"), snapshot("synopsis", "synopsis"),
  snapshot("treatment", "treatment"), snapshot("episode-arc", "episode-arc"), snapshot("script", "script"),
];
const ids = (stage: Parameters<typeof studioShownDocuments>[0]): string[] => studioShownDocuments(stage, ARTIFACTS).map((ref) => ref.artifactId);

describe("the documents a decision shows", () => {
  test("the screening shows the animatic and nothing else, so a screener reaches no other document through it", () => {
    // The negative control: every common document is present in this production, and the table does name them.
    expect(STUDIO_SHOWN_DOCUMENTS.common.every((id) => ARTIFACTS.some((artifact) => artifact.artifactId === id))).toBe(true);
    expect(ids("screening")).toEqual(["animatic"]);
    const visible = studioVisibleStages(loadStudioStageRegistry(), { kind: "member", role: "screener" }, studioShownDocuments("screening", ARTIFACTS));
    expect([...visible].sort()).toEqual(["animatic", "screening"]);
  });

  test("the other decisions keep the common documents and their own", () => {
    expect(ids("board")).toEqual(["audience", "episode-arc", "premise", "script", "synopsis", "treatment"]);
    expect(ids("cut")).toEqual(["audience", "episode-arc", "premise", "script", "synopsis", "treatment"]);
    expect(ids("still")).toEqual(["audience", "episode-arc", "premise", "synopsis", "treatment"]);
  });
});
