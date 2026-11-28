import { describe, expect, test } from "bun:test";
import { writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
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
    const written = await writeStudioArtifact(db, { ...ADDRESS, artifactId: "edit-decision", type: "edit-decision", baseRevision: null,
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
});
