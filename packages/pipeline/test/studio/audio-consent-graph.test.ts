import { expect, test } from "bun:test";
import { STUDIO_SHARED_ASSETS } from "../../../core/src/studio/shared-assets.ts";
import { studioProjectKindSchema } from "../../../core/src/studio/projects.ts";
import { STUDIO_DEPENDENCY_GRAPH, type StudioArtifactTypeNode } from "../../src/hosted/studio/dependency-graph.ts";
import { sharedLayerTypes } from "../../src/hosted/studio/scope-store.ts";

function reachable(types: Readonly<Record<string, Pick<StudioArtifactTypeNode, "inputs">>>, start: string): Set<string> {
 const seen = new Set<string>(), pending = [start];
 while (pending.length) {
  const type = pending.pop()!;
  if (seen.has(type)) continue;
  seen.add(type);
  for (const input of types[type]?.inputs ?? []) pending.push(input.selector.replace(/^series:/, "").split(/[\/@#]/)[0]!);
 }
 return seen;
}

test("planning-only lineage barriers cannot reach recordings or transcripts in the declared graph", () => {
 for (const start of ["production-plan", "audio-relation"]) {
  const reached = reachable(STUDIO_DEPENDENCY_GRAPH().artifactTypes, start);
  expect(reached.has("recording")).toBe(false);
  expect(reached.has("transcript")).toBe(false);
 }
 const changed = { ...STUDIO_DEPENDENCY_GRAPH().artifactTypes, script: { inputs: [{ selector: "transcript/{recordingId}/{n}", edge: "derives" }] } };
 expect(reachable(changed, "production-plan").has("transcript")).toBe(true);
 expect(reachable(changed, "audio-relation").has("transcript")).toBe(true);
});

test("shared project layers cannot directly contain recording or transcript types", () => {
 for (const kind of studioProjectKindSchema.options) {
  expect(sharedLayerTypes(kind)).not.toContain("recording");
  expect(sharedLayerTypes(kind)).not.toContain("transcript");
 }
 expect(Object.keys(STUDIO_SHARED_ASSETS.types)).not.toContain("recording");
 expect(Object.keys(STUDIO_SHARED_ASSETS.types)).not.toContain("transcript");
});
