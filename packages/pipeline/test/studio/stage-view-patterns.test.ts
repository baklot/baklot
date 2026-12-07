import { expect, test } from "bun:test";
import { STUDIO_DEPENDENCY_GRAPH } from "../../src/hosted/studio/dependency-graph.ts";
import { effectiveStageDefinition, loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { prepareStudioStageDocumentHold, studioStagePatternMatches as matches, studioStageStatusOf, type StudioStageView } from "../../src/hosted/studio/stage-view.ts";
import { STUDIO_STAGE_DOCUMENT_INPUTS, studioStageDocumentInputs } from "../../src/hosted/studio/stages/modules.ts";
import { loadStageBindingSource, type StudioStageBinding } from "../../src/hosted/studio/stage-calls.ts";
import { loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import { studioArtifactCurrency } from "../../src/hosted/studio/graph.ts";
import { ADDRESS, CLOCK_MS, OWNER, runtimeOver, startedProduction } from "./fixtures/change-harness.ts";

test("stage view matches every registered artifact, document and unit pattern in both media", () => {
  const registry = loadStudioStageRegistry();
  const patterns = new Set<string>(STUDIO_DEPENDENCY_GRAPH().evidence.map((node) => node.unit));
  for (const medium of ["picture", "audio"] as const) {
    for (const stage of registry.inPhaseOrder) {
      const effective = effectiveStageDefinition(registry, stage.id, { medium, form: null, story: null });
      for (const pattern of effective.definition.artifacts.patterns) patterns.add(pattern);
      for (const pattern of studioStageDocumentInputs(stage.id, medium)) {
        if (!pattern.startsWith("@")) patterns.add(pattern);
      }
    }
  }
  expect(patterns.has("board-study/*")).toBe(true);
  expect(patterns.has("shot-contract/*")).toBe(true);
  expect(patterns.has("source/*")).toBe(true);
  expect(patterns.has("recording/*/*")).toBe(true);
  expect(patterns.has("bridge/{from}~{to}")).toBe(true);
  for (const pattern of patterns) {
    const id = pattern.split("/").map((part) => {
      // Fail rather than silently invent a representative for an unrecognized new pattern syntax.
      const literal = part.replace(/\{[^{}]+\}/g, "SH02");
      expect(literal === "*" || /^[A-Za-z0-9._~-]+$/.test(literal), pattern).toBe(true);
      return literal === "*" ? "SH02" : literal;
    }).join("/");
    expect(matches(id, pattern), `${pattern} should match ${id}`).toBe(true);
    expect(matches(`${id}/extra`, pattern), `${pattern} must not match an extra segment`).toBe(false);
  }
});

test("wildcards stay in one segment and placeholders preserve literal separators", () => {
  expect(matches("bridge/SH02~SH03", "bridge/{from}~{to}")).toBe(true);
  expect(matches("bridge/SH02-SH03", "bridge/{from}~{to}")).toBe(false);
  expect(matches("bridge/~SH03", "bridge/{from}~{to}")).toBe(false);
  expect(matches("recording/interview/1", "recording/*/*")).toBe(true);
  expect(matches("recording/interview/1/extra", "recording/*/*")).toBe(false);
  expect(matches("source/abc", "source/a.c")).toBe(false);
});

test("transactional document scope selects embedded placeholders but not a different separator", async () => {
  const db = await startedProduction();
  const state = await loadStudioBindingState(db, ADDRESS, null);
  const shot = [...state.artifacts.values()].find((artifact) => artifact.type === "shot-contract");
  if (!shot) throw new Error("starter has no shot");
  const inputs = STUDIO_STAGE_DOCUMENT_INPUTS as unknown as Record<string, readonly string[]>;
  const original = inputs.storyboard!;
  const view = { stage: { id: "storyboard" }, notes: [], versions: [] } as unknown as StudioStageView;
  const binding = { artifacts: [] } as unknown as StudioStageBinding;
  inputs.storyboard = ["transition-intent/{from}~{to}"];
  try {
    const scoped = (artifactId: string) => ({ ...state, artifacts: new Map([[artifactId, { ...shot, artifactId }]]) });
    await expect(prepareStudioStageDocumentHold(runtimeOver(db, null), ADDRESS, view, binding, scoped("transition-intent/SH02~SH03"), ""))
      .rejects.toMatchObject({ code: "view_changed" });
    await expect(prepareStudioStageDocumentHold(runtimeOver(db, null), ADDRESS, view, binding, scoped("transition-intent/SH02-SH03"), ""))
      .resolves.toMatchObject({ view: { stage: { id: "storyboard" } } });
  } finally { inputs.storyboard = original; }
});

test("an accepted First cut with stale inputs is out of date", async () => {
  const db = await startedProduction();
  const source = await loadStageBindingSource(db, ADDRESS);
  const production = await source.productionView();
  const shot = [...production.state.artifacts.values()].find((artifact) => artifact.type === "shot-contract");
  if (!shot) throw new Error("starter has no shot");
  const timeline = { ...shot, artifactId: "timeline", type: "timeline" as const, inputDigest: `sha256:${"0".repeat(64)}` };
  const artifacts = new Map(production.state.artifacts);
  artifacts.set("timeline", timeline);
  const changed = { ...production, state: { ...production.state, artifacts } };
  expect(studioArtifactCurrency(changed.state, "timeline")).toMatchObject({ recorded: timeline.inputDigest, current: false });
  const stage = loadStudioStageRegistry().byId.cut;
  expect(stage.flow.waitsForLock).toBe(false);
  const accepted = { outcome: "accepted" as const, by: "you", at: new Date(CLOCK_MS).toISOString() };
  const binding = { artifacts: [{ artifactId: "timeline", revision: timeline.revision, digest: timeline.digest }], evidence: [] };
  expect(studioStageStatusOf(stage, null, null, accepted, binding, 1, changed, OWNER, [])).toMatchObject({ stamp: "stale", word: "Out of date" });
  artifacts.set("timeline", { ...timeline, inputDigest: null });
  expect(studioStageStatusOf(stage, null, null, accepted, binding, 1, changed, OWNER, []).word).toBe("Accepted");
});
