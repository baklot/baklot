import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { evaluateWorkflowGraph, type WorkflowGraphView } from "../../src/hosted/workflow-graph.ts";
import { outboxV2Cases } from "./golden/outbox-v2-inputs.ts";

// Captured from the evaluator before the unit-kind and waiting change. Every
// outbox-v2 input keeps its exact view: outbox-v2 has no unit kind and no waiting map.
const golden = JSON.parse(readFileSync(resolve(import.meta.dir, "golden/outbox-v2-views.json"), "utf8")) as Record<string, WorkflowGraphView>;

describe("outbox-v2 workflow graph characterization", () => {
 test("every outbox-v2 graph input keeps its view", () => {
  const actual = Object.fromEntries(outboxV2Cases().map(({ name, input }) => [name, evaluateWorkflowGraph(input)]));
  expect(actual).toEqual(golden);
 });
});
