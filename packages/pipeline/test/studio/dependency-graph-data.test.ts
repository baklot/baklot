import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { STUDIO_DEPENDENCY_GRAPH_BASE, STUDIO_DEPENDENCY_GRAPH_BASE_SHA256, STUDIO_DEPENDENCY_GRAPH_SCHEMA_SHA256 } from "../../src/hosted/studio/dependency-graph-base.ts";
import { STUDIO_DEPENDENCY_GRAPH } from "../../src/hosted/studio/dependency-graph.ts";
import { composeStudioGraph, studioGraphSha256 } from "../../src/hosted/studio/pack/graph-compose.ts";
import { matchStudioArtifactId, parseStudioSelector } from "../../src/hosted/studio/graph.ts";

/** Phase C1 slice P0: the embedded base graph is the committed base JSON file, byte for byte in content. */
const GRAPH_FILE = new URL("../../../../contracts/studio-dependency-graph.json", import.meta.url);
const BASE_FILE = new URL("../../../../contracts/studio-dependency-graph.base.json", import.meta.url);
const GRAPH_SCHEMA_FILE = new URL("../../../../contracts/studio-dependency-graph.schema.json", import.meta.url);
const HOUSE_EVIDENCE = new URL("../../../../packs/house/content/evidence.json", import.meta.url);

describe("the embedded studio dependency graph", () => {
  test("the sha256 of the base JSON file is the pinned constant", () => {
    expect(createHash("sha256").update(readFileSync(BASE_FILE)).digest("hex")).toBe(STUDIO_DEPENDENCY_GRAPH_BASE_SHA256);
  });

  test("the sha256 of the schema file is the pinned constant", () => {
    expect(createHash("sha256").update(readFileSync(GRAPH_SCHEMA_FILE)).digest("hex")).toBe(STUDIO_DEPENDENCY_GRAPH_SCHEMA_SHA256);
  });

  test("the parsed base file deep-equals the typed base constant", () => {
    expect(JSON.parse(readFileSync(BASE_FILE, "utf8"))).toEqual(STUDIO_DEPENDENCY_GRAPH_BASE);
  });

  // contracts/studio-dependency-graph.json is the graph as it was before the split. It goes when the pack carries the evidence alone.
  test("the house evidence composed onto the base deep-equals the graph before the split", () => {
    const composed = composeStudioGraph(JSON.parse(readFileSync(HOUSE_EVIDENCE, "utf8")));
    expect(composed.graph).toEqual(JSON.parse(readFileSync(GRAPH_FILE, "utf8")));
    expect(composed.graph.evidence.filter((node) => node.authority === "instrument")).toHaveLength(36);
    expect(composed.sha256).toBe(studioGraphSha256(composed.graph));
  });

  test("authoring checks bind the plan and every document they read", () => {
    expect(STUDIO_DEPENDENCY_GRAPH.evidence.filter((node) => node.instrument === "authoring-checks")).toEqual([{
      station: "shot-plan", unitKind: "intent", unit: "intent", gate: "plan", instrument: "authoring-checks",
      authority: "instrument", decides: "required", requiredForMedium: ["picture"], media: ["document"], inputs: [
        { selector: "production-plan", edge: "binds" }, { selector: "claims", edge: "binds" },
        { selector: "references", edge: "binds" }, { selector: "script", edge: "binds" }, { selector: "deliverables", edge: "binds" },
      ],
    }]);
  });

  test("scratch narration and temp score identify production media", () => {
    const narration = STUDIO_DEPENDENCY_GRAPH.artifactTypes["scratch-narration"];
    const score = STUDIO_DEPENDENCY_GRAPH.artifactTypes["temp-score"];
    expect({ idPatterns: narration.idPatterns, class: narration.class, form: narration.form, scopes: narration.scopes, schema: narration.schema }).toEqual({
      idPatterns: ["scratch-narration/{lineId}"], class: "P", form: "media", scopes: ["production"], schema: null,
    });
    expect({ idPatterns: score.idPatterns, class: score.class, form: score.form, scopes: score.scopes, schema: score.schema }).toEqual({
      idPatterns: ["temp-score"], class: "P", form: "media", scopes: ["production"], schema: null,
    });
    expect(matchStudioArtifactId("scratch-narration", "scratch-narration/line-1")).toEqual({ lineId: "line-1" });
    expect(matchStudioArtifactId("temp-score", "temp-score")).toEqual({});
    expect(matchStudioArtifactId("temp-score", "temp-score/line-1")).toBeNull();
  });

  test("narration, score and animatic declare every authoring input and line projection", () => {
    expect(STUDIO_DEPENDENCY_GRAPH.artifactTypes["scratch-narration"].inputs).toEqual([
      { selector: "script#line({lineId})", edge: "generated_from" },
      { selector: "voice-direction#line({lineId})", edge: "generated_from" },
      { selector: "cast", edge: "generated_from" },
      { selector: "recording-plan", edge: "generated_from", requiredForMedium: ["audio"] },
    ]);
    expect(STUDIO_DEPENDENCY_GRAPH.artifactTypes["temp-score"].inputs).toEqual([
      { selector: "production-plan", edge: "generated_from" },
      { selector: "directions", edge: "generated_from" },
    ]);
    expect(STUDIO_DEPENDENCY_GRAPH.artifactTypes.animatic.inputs).toEqual([
      { selector: "production-plan", edge: "derives" },
      { selector: "voice-direction", edge: "derives" },
      { selector: "board", edge: "derives" },
      { selector: "scratch-narration", edge: "derives" },
      { selector: "temp-score", edge: "derives" },
      { selector: "transition-intent", edge: "derives" },
      { selector: "script", edge: "derives", requiredForMedium: ["audio"] },
      { selector: "recording-plan", edge: "derives", requiredForMedium: ["audio"] },
      { selector: "audio-relation", edge: "derives", requiredForMedium: ["audio"] },
    ]);
    expect(STUDIO_DEPENDENCY_GRAPH.projections["script#line"]).toEqual({
      source: "artifact", args: "selector", description: "The script line with the id named by the argument.",
    });
    expect(STUDIO_DEPENDENCY_GRAPH.projections["voice-direction#line"]).toEqual({
      source: "artifact", args: "selector", description: "The voice direction for the line with the id named by the argument.",
    });
  });
  test("delivery's destinations and master derive from the registered finished inputs", () => {
    expect(STUDIO_DEPENDENCY_GRAPH.artifactTypes.destinations).toEqual({
      idPatterns: ["destinations"], class: "P", form: "document", scopes: ["production"],
      schema: "contracts/studio/documents/destinations.schema.json",
      inputs: [{ selector: "deliverables", edge: "derives" }],
    });
    expect(matchStudioArtifactId("destinations", "destinations")).toEqual({});
    expect(matchStudioArtifactId("destinations", "destinations/other")).toBeNull();
    expect(STUDIO_DEPENDENCY_GRAPH.artifactTypes["master-spec"].inputs).toEqual([{ selector: "deliverables", edge: "derives" }]);
    expect(STUDIO_DEPENDENCY_GRAPH.artifactTypes.master.inputs).toEqual([
      { selector: "edit-decision@locked", edge: "derives" },
      { selector: "finished-cut", edge: "derives" },
      { selector: "program-mix", edge: "derives" },
      { selector: "master-spec", edge: "derives" },
      { selector: "captions", edge: "derives" },
      { selector: "script", edge: "derives" },
    ]);
    expect(Object.hasOwn(STUDIO_DEPENDENCY_GRAPH.artifactTypes, "program")).toBe(false);
  });
});

describe("the series lock selector in the embedded graph", () => {
  test("series:series-state/{episodeNumber} parses with an unbound placeholder, and matches each episode's lock id", () => {
    const selector = parseStudioSelector("series:series-state/{episodeNumber}");
    expect({ series: selector.series, type: selector.type, pattern: selector.pattern, qualifier: selector.qualifier, projection: selector.projection }).toStrictEqual({
      series: true,
      type: "series-state",
      pattern: "series-state/{episodeNumber}",
      qualifier: undefined,
      projection: undefined,
    });
    expect(matchStudioArtifactId("series-state", "series-state/3")).toStrictEqual({ episodeNumber: "3" });
    expect(matchStudioArtifactId("series-state", "series-state")).toStrictEqual({});
    expect(matchStudioArtifactId("series-state", "series-state/3/4")).toBeNull();
  });
});
