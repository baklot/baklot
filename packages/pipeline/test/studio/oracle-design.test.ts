import { describe, expect, test } from "bun:test";
import graph from "../../../../contracts/studio-dependency-graph.json";
import compileMap from "../../../../contracts/studio/plan-compile-map.json";
import { declareArtifact, selectorsDeclaring, type OracleGraph, type OracleInput } from "./parity/oracle.ts";

const shot = "shot-contract/one";
const study = "board-study/one";
const artifacts = [
  { artifactId: shot, type: "shot-contract", content: { design: { elements: [{ element: "camera", reason: "Frame the scene", params: { size: "close" } }] } } },
  { artifactId: "shot-contract/two", type: "shot-contract", content: { design: { elements: [] } } },
  { artifactId: study, type: "board-study", content: null },
  { artifactId: "board-study/two", type: "board-study", content: null },
  { artifactId: "shot-still/one/1", type: "shot-still", content: null },
  { artifactId: "take/one/1", type: "take", content: null },
];
const cases = [
  { type: "board-study", id: study, projection: "shot-contract#design-for-board-study", artifact: shot, pointer: "/design/elements/0/params/size" },
  { type: "shot-still", id: "shot-still/one/1", projection: "shot-contract#design-for-shot-still", artifact: shot, pointer: "/design/elements/0/params/size" },
  { type: "take", id: "take/one/1", projection: "shot-contract#design-for-take", artifact: shot, pointer: "/design/elements/0/params/size" },
  { type: "shot-still", id: "shot-still/one/1", projection: "board-study#revision", artifact: study, pointer: "/revision" },
] as const;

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
    });
  }
});
