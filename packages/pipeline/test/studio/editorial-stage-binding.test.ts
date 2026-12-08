import { describe, expect, test } from "bun:test";
import { writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import { STUDIO_DEPENDENCY_GRAPH, type StudioEvidenceNode } from "../../src/hosted/studio/dependency-graph.ts";
import { studioCheckOnStage } from "../../src/hosted/studio/instruments/index.ts";
import { deriveEditDecision } from "../../src/hosted/studio/edit-decision.ts";
import { loadStageBindingSource, stageBindingFrom } from "../../src/hosted/studio/stage-calls.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import type { Json } from "../../src/hosted/production-state.ts";
import { ADDRESS, clock, startedProduction } from "./fixtures/change-harness.ts";
import { editorialFixture } from "./fixtures/editorial-engine.ts";

const matches = (id: string, pattern: string) => {
  const actual = id.split("/"), expected = pattern.split("/");
  return actual.length === expected.length && expected.every((part, index) => part === "*" || part === actual[index]);
};

describe("stage primary binding", () => {
  test("a derived edit-decision enters cut, continuity and sound-edit bindings without becoming a make target", async () => {
    const db = await startedProduction();
    const { timeline, sound } = editorialFixture();
    const decision = deriveEditDecision(timeline, sound);
    const written = await writeStudioArtifact(db, { lineage: { from: "sources", refs: [...timeline.items.flatMap((item) => item.kind === "take" ? [item.take] : []), ...Object.values(sound.placements).map((item) => item.artifact)] }, ...ADDRESS, artifactId: "edit-decision", type: "edit-decision", baseRevision: null,
      content: decision as unknown as Json, author: { kind: "system", component: "test.editorial" }, origin: "transform",
      inputs: [], inputDigest: studioDigest("fixture"), summary: "Derived cut" }, { clock });
    const source = await loadStageBindingSource(db, ADDRESS);
    const registry = loadStudioStageRegistry();
    for (const id of ["cut", "continuity", "sound-edit"] as const) {
      const stage = registry.byId[id];
      expect(stage.artifacts.patterns).not.toContain("edit-decision");
      const binding = await stageBindingFrom(db, ADDRESS, source, stage);
      expect(binding.artifacts).toContainEqual({ artifactId: "edit-decision", revision: 1, digest: written.digest });
    }
  });
  test("existing stages with a primary already selected by a pattern retain byte-identical bindings", async () => {
    const db = await startedProduction();
    const source = await loadStageBindingSource(db, ADDRESS);
    const registry = loadStudioStageRegistry();
    let compared = 0;
    for (const stage of registry.inPhaseOrder) {
      const primary = stage.artifacts.primary;
      if (!primary || !stage.artifacts.patterns.some((pattern) => matches(primary, pattern))) continue;
      const legacy = { ...stage, artifacts: { ...stage.artifacts, primary: null } };
      const [now, before] = await Promise.all([stageBindingFrom(db, ADDRESS, source, stage), stageBindingFrom(db, ADDRESS, source, legacy)]);
      expect(JSON.stringify(now)).toBe(JSON.stringify(before));
      expect(now.digest).toBe(before.digest);
      compared++;
    }
    expect(compared).toBeGreaterThan(0);
  });
  test("Final checks selects assembly rows without ignoring instrument or gate filters", () => {
    const qc = loadStudioStageRegistry().byId.qc;
    const nodes = STUDIO_DEPENDENCY_GRAPH().evidence.filter((node) => node.unitKind === "cut" && node.gate === "assembly") as unknown as readonly StudioEvidenceNode[];
    expect(studioCheckOnStage(qc, nodes, "assembly", "loudness-measured", "integrated")).toBe(true);
    expect(studioCheckOnStage(qc, nodes, "assembly", "caption-timing-vs-narration-cues", "timing")).toBe(true);
    const one = { ...qc, evidence: { selectors: [{ gate: "assembly" as const, authority: "instrument" as const, instrument: "loudness-measured" }] } };
    expect(studioCheckOnStage(one, nodes, "assembly", "loudness-measured", "integrated")).toBe(true);
    expect(studioCheckOnStage(one, nodes, "assembly", "caption-timing-vs-narration-cues", "timing")).toBe(false);
    expect(studioCheckOnStage(one, nodes, "cut_lock", "loudness-measured", "integrated")).toBe(false);
  });
});
