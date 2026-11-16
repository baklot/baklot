import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { STUDIO_DEPENDENCY_GRAPH, STUDIO_DEPENDENCY_GRAPH_SHA256 } from "../../src/hosted/studio/dependency-graph.ts";
import { matchStudioArtifactId, parseStudioSelector } from "../../src/hosted/studio/graph.ts";

/** Phase C1 slice P0: the embedded graph is the committed JSON file, byte for byte in content. */
const GRAPH_FILE = new URL("../../../../contracts/studio-dependency-graph.json", import.meta.url);

describe("the embedded studio dependency graph", () => {
  test("the sha256 of the JSON file is the pinned constant", () => {
    expect(createHash("sha256").update(readFileSync(GRAPH_FILE)).digest("hex")).toBe(STUDIO_DEPENDENCY_GRAPH_SHA256);
  });

  test("the parsed file deep-equals the typed constant", () => {
    expect(JSON.parse(readFileSync(GRAPH_FILE, "utf8"))).toEqual(STUDIO_DEPENDENCY_GRAPH);
  });

  test("authoring checks bind the plan and every document they read", () => {
    expect(STUDIO_DEPENDENCY_GRAPH.evidence.filter((node) => node.instrument === "authoring-checks")).toEqual([{
      station: "shot-plan", unitKind: "intent", unit: "intent", gate: "plan", instrument: "authoring-checks",
      authority: "instrument", media: ["document"], inputs: [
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
