import { describe, expect, test } from "bun:test";
import { evaluateWorkflowGate, type WorkflowBinding, type WorkflowEvidence, type WorkflowGraphInput } from "../../src/hosted/workflow-graph.ts";

const digest = (value: string) => `sha256:${value.repeat(64)}`;
const binding: WorkflowBinding = { artifactDigest: digest("a"), inputDigest: digest("b"), rubricDigest: digest("c"), configDigest: digest("d"), controlDigest: digest("e"), implementationDigest: digest("f") };
const instrument: WorkflowEvidence = { station: "intent", unitId: "intent", gate: "plan", binding, evidenceId: "instrument", instrumentAvailable: true, result: "pass", authority: "instrument" };
const agent: WorkflowEvidence = { ...instrument, evidenceId: "agent", authority: "agent" };
const base = {
 productionId: "p", pipeline: { id: "test" }, run: {},
 units: [{ station: "intent", unitId: "intent", unitKind: "intent", dependsOn: [], bindings: { plan: binding }, status: "pending" }],
 policies: [{ station: "intent", unitKind: "intent", gate: "plan", authorities: ["instrument", "agent"] }],
 evidence: [instrument, agent],
} as unknown as WorkflowGraphInput;
const gate = (input: WorkflowGraphInput, status: "pass" | "fail" | "env_blocked" | null = "pass") =>
 evaluateWorkflowGate(input, "intent", "intent", "plan", binding, status ?? undefined).status;

describe("workflow evidence standing", () => {
 test("unmarked records retain each existing evaluator state", () => {
  expect(gate(base, null)).toBe("pending");
  expect(gate({ ...base, evidence: [] })).toBe("held");
  expect(gate({ ...base, evidence: [instrument] })).toBe("waiting_agent");
  expect(gate(base)).toBe("passed");
  expect(gate(base, "fail")).toBe("failed");
  expect(gate(base, "env_blocked")).toBe("held");
  expect(gate({ ...base, evidence: [{ ...instrument, binding: { ...binding, inputDigest: digest("a") } }] })).toBe("stale");
 });

 test("an optional authority never holds or fails a deciding instrument, with or without advice", () => {
  const unit = { ...base.units[0]!, nonDecidingAuthorities: { plan: ["agent" as const] } };
  const optional = { ...base, units: [unit], evidence: [instrument] };
  expect(gate(optional)).toBe("passed");
  for (const result of ["pass", "fail", "env_blocked"] as const) {
   const advice: WorkflowEvidence = { ...agent, result, decides: false };
   expect(gate({ ...optional, evidence: [instrument, advice] })).toBe("passed");
  }
  const oldRejected: WorkflowEvidence = { ...agent, result: "fail" };
  expect(gate({ ...optional, evidence: [instrument, oldRejected] }, "fail")).toBe("passed");
 });

 test("required authorities are never satisfied by nondeciding evidence and deciding rejections fail", () => {
  for (const result of ["pass", "fail", "env_blocked"] as const) {
   const advice: WorkflowEvidence = { ...agent, result, decides: false };
   expect(gate({ ...base, evidence: [instrument, advice] })).toBe("held");
  }
  expect(gate({ ...base, evidence: [instrument, { ...agent, result: "fail" }] })).toBe("failed");
 });
});
