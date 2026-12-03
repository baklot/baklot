import { describe, expect, test } from "bun:test";
import { readJson, schemaIdOf, validatorFor } from "./contracts/harness.ts";
import { composedHouseGraph } from "./house-pack.ts";

/**
 * Phase E contract D and 0017 D1: routing is an input to no evidence and no decision. A routing change therefore voids
 * no approved still and no accepted take. The guard reads every selector and voidedBy entry in the committed graph.
 */

const GRAPH_SCHEMA = "contracts/studio-dependency-graph.schema.json";

interface Edge {
  readonly selector: string;
  readonly edge: string;
}

interface Graph {
  readonly artifactTypes: Record<string, { readonly inputs: Edge[] }>;
  readonly evidence: { readonly inputs: Edge[] }[];
  readonly decisions: { readonly inputs: Edge[]; readonly voidedBy: string[] }[];
}

/** `[series:]pattern[@qualifier][#[projection][(args)]]`, as the graph schema describes selectors. */
const SELECTOR = /^(series:)?([^@#()]+)(?:@([a-z]+))?(?:#([a-z-]*)(?:\(([^()]*)\))?)?$/;

/** Every artifact type a selector names: its pattern's type, and the types in a projection's argument. */
function namedTypes(selector: string): string[] {
  const match = SELECTOR.exec(selector);
  if (match === null) return [`unparsed:${selector}`];
  const type = (match[2] ?? "").split("/")[0] ?? "";
  return match[5] === undefined ? [type] : [type, ...namedTypes(match[5])];
}

/** Every place the graph lets routing reach an evidence node or a decision. An empty list is the guarantee. */
function routingReferences(graph: Graph): string[] {
  const found: string[] = [];
  const routing = graph.artifactTypes["routing"];
  if (routing === undefined || routing.inputs.length !== 0) found.push("artifactTypes.routing.inputs is not empty");
  for (const [name, node] of Object.entries(graph.artifactTypes)) {
    for (const input of node.inputs) if (namedTypes(input.selector).includes("routing")) found.push(`artifactTypes.${name} input ${input.selector}`);
  }
  graph.evidence.forEach((node, index) => {
    for (const input of node.inputs) if (namedTypes(input.selector).includes("routing")) found.push(`evidence[${index}] input ${input.selector}`);
  });
  graph.decisions.forEach((node, index) => {
    for (const input of node.inputs) if (namedTypes(input.selector).includes("routing")) found.push(`decisions[${index}] input ${input.selector}`);
    for (const selector of node.voidedBy) if (namedTypes(selector).includes("routing")) found.push(`decisions[${index}] voidedBy ${selector}`);
  });
  return found;
}

/** A fresh read of the committed graph, checked against its schema first. The guard reads only fields that schema names. */
function committedGraph(): Graph {
  const graph = composedHouseGraph();
  if (!validatorFor(schemaIdOf(GRAPH_SCHEMA))(graph)) throw new Error(`the composed house graph does not match ${GRAPH_SCHEMA}`);
  return graph as Graph;
}

describe("routing voids nothing (0017 D1)", () => {
  test("the committed graph has no selector, voidedBy or routing input that names routing", () => {
    expect(routingReferences(committedGraph())).toEqual([]);
  });

  test("the routing artifact type declares no inputs", () => {
    expect(committedGraph().artifactTypes["routing"]?.inputs).toEqual([]);
  });

  test("a copy with routing/shot/{shotId} added to take's inputs is flagged", () => {
    const graph = committedGraph();
    graph.artifactTypes["take"]?.inputs.push({ selector: "routing/shot/{shotId}", edge: "generated_from" });
    expect(routingReferences(graph)).toEqual(["artifactTypes.take input routing/shot/{shotId}"]);
  });

  test("a routing selector inside a projection argument is flagged", () => {
    const graph = committedGraph();
    graph.artifactTypes["take"]?.inputs.push({ selector: "cast#present(routing/shot/{shotId})", edge: "generated_from" });
    expect(routingReferences(graph)).toEqual(["artifactTypes.take input cast#present(routing/shot/{shotId})"]);
  });

  test("a routing input on an evidence node is flagged", () => {
    const graph = committedGraph();
    graph.evidence[0]?.inputs.push({ selector: "routing/class/{operationClass}", edge: "binds" });
    expect(routingReferences(graph)).toEqual(["evidence[0] input routing/class/{operationClass}"]);
  });

  test("a routing entry in a decision's voidedBy is flagged", () => {
    const graph = committedGraph();
    graph.decisions[0]?.voidedBy.push("routing/shot/{shotId}");
    expect(routingReferences(graph)).toEqual(["decisions[0] voidedBy routing/shot/{shotId}"]);
  });
});
