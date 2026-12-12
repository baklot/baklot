import { describe, expect, test } from "bun:test";
import graph from "../../../../contracts/studio-dependency-graph.json";
import compileMap from "../../../../contracts/studio/plan-compile-map.json";
import { declareArtifact, declareGate, selectorsDeclaring, type OracleGraph, type OracleInput } from "./parity/oracle.ts";

const shot = "shot-contract/one";
const study = "board-study/one";
const artifacts = [
  { artifactId: shot, type: "shot-contract", content: { design: { elements: [{ element: "camera", reason: "Frame the scene", params: { size: "close" } }] } } },
  { artifactId: "shot-contract/two", type: "shot-contract", content: { design: { elements: [] } } },
  { artifactId: study, type: "board-study", content: null },
  { artifactId: "board-study/two", type: "board-study", content: null },
  { artifactId: "shot-still/one/1", type: "shot-still", content: null },
  { artifactId: "take/one/1", type: "take", content: null },
  { artifactId: "board", type: "board", content: null },
];
const cases = [
  { type: "board-study", id: study, projection: "shot-contract#design-for-board-study", artifact: shot, pointer: "/design/elements/0/params/size" },
  { type: "shot-still", id: "shot-still/one/1", projection: "shot-contract#design-for-shot-still", artifact: shot, pointer: "/design/elements/0/params/size" },
  { type: "take", id: "take/one/1", projection: "shot-contract#design-for-take", artifact: shot, pointer: "/design/elements/0/params/size" },
  { type: "shot-still", id: "shot-still/one/1", projection: "board-study#revision", artifact: study, pointer: "/revision" },
] as const;

describe("compiled shot contract declarations", () => {
  const input: OracleInput = { graph: graph as OracleGraph, compileMap, artifacts, policy: {}, release: {} };
  const reason = "/design/elements/0/reason";

  for (const [name, declaration] of [
    ["production plan", declareArtifact(input, "production-plan")],
    ["board", declareArtifact(input, "board")],
    ["intent/board", declareGate({
      ...input,
      graph: { ...input.graph, evidence: [{
        unitKind: "intent", gate: "board", instrument: "board-check", authority: "agent",
        media: [], inputs: [{ selector: "shot-contract", edge: "binds" }],
      }] },
    }, "intent", "board")],
  ] as const) {
    test(`${name} excludes design stripped from compiled shot contracts`, () => {
      expect(selectorsDeclaring(declaration, shot, "/design/elements/0/params/size", undefined)).toEqual([]);
    });
  }

  test("board-study excludes editorial reason but includes camera data", () => {
    const declaration = declareArtifact(input, study);
    expect(selectorsDeclaring(declaration, shot, reason, undefined)).toEqual([]);
    expect(selectorsDeclaring(declaration, shot, "/design/elements/0/params/size", undefined)).toEqual([
      "shot-contract#design-for-board-study(shot-contract/one)",
    ]);
  });

  test("an absent design and an element with no picture bindings add no design inputs", () => {
    for (const design of [undefined, { elements: [{ element: "sound-notes", reason: "Audio only" }] }]) {
      const changed: OracleInput = {
        ...input,
        artifacts: artifacts.map((artifact) => artifact.artifactId === shot
          ? { ...artifact, content: { design } }
          : artifact),
      };
      const declaration = declareArtifact(changed, study);
      expect(selectorsDeclaring(declaration, shot, "/design/elements/0/element", undefined)).toEqual([]);
      expect(selectorsDeclaring(declaration, shot, "/design/elements/0/reason", undefined)).toEqual([]);
    }
  });
});

describe("shot design projection declarations", () => {
  for (const item of cases) {
    test(`${item.projection} declares only the named shot`, () => {
      const node = graph.artifactTypes[item.type];
      const input: OracleInput = {
        graph: { ...graph, artifactTypes: { ...graph.artifactTypes, [item.type]: { ...node, inputs: node.inputs.filter((edge) => edge.selector.startsWith(`${item.projection}(`)) } } } as OracleGraph,
        compileMap,
        artifacts,
        policy: {},
        release: {},
      };
      const declaration = declareArtifact(input, item.id);
      expect(declaration.selectors).toHaveLength(1);
      expect(selectorsDeclaring(declaration, item.artifact, item.pointer, undefined)).toEqual([declaration.selectors[0]!.name]);
      const other = item.artifact.replace("/one", "/two");
      expect(selectorsDeclaring(declaration, other, item.pointer, undefined)).toEqual([]);
      expect(selectorsDeclaring(declaration, item.artifact, "/unrelated", undefined)).toEqual([]);
      if (item.artifact === shot) {
        expect(selectorsDeclaring(declaration, shot, "/design/elements/0/reason", undefined)).toEqual([]);
      }
    });
  }
});
