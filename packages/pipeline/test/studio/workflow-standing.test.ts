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

 test("an advisory-only gate remains nonblocking even when its old evidence is stale", () => {
  const unit = { ...base.units[0]!, nonDecidingAuthorities: { plan: ["agent" as const] } };
  const policy = { ...base.policies[0]!, authorities: ["agent" as const] };
  const advisory = { ...base, units: [unit], policies: [policy], evidence: [{ ...agent, binding: { ...binding, controlDigest: digest("9") }, decides: false as const }] };
  expect(gate(advisory)).toBe("passed");
  expect(gate({ ...advisory, evidence: [] }, null)).toBe("passed");
 });

 test("an advisory read never replaces a required human decision", () => {
  const unit = { ...base.units[0]!, nonDecidingAuthorities: { plan: ["agent" as const] } };
  const policy = { ...base.policies[0]!, authorities: ["agent" as const, "human" as const], humanStageId: "board", minimumHumanApprovals: 1 };
  expect(gate({ ...base, units: [unit], policies: [policy], evidence: [{ ...agent, decides: false }] })).toBe("waiting_human");
 });

 test("a required unconfirmed authority cannot be bypassed by an advisory marking", () => {
  const unit = { ...base.units[0]!, nonDecidingAuthorities: { plan: ["agent" as const] }, unarmedAuthorities: { plan: ["agent" as const] } };
  const policy = { ...base.policies[0]!, authorities: ["agent" as const] };
  expect(gate({ ...base, units: [unit], policies: [policy], evidence: [] })).toBe("held");
 });

 test("legacy aggregate evidence is stale, while each authority uses only its own slots", () => {
  const toolBinding = { ...binding, implementationDigest: digest("1") };
  const readBinding = { ...binding, implementationDigest: digest("2") };
  const changedTool = { ...toolBinding, implementationDigest: digest("3") };
  const unit = { ...base.units[0]!, authorityBindings: { plan: { instrument: toolBinding, agent: readBinding } } };
  const legacy = { ...base, units: [unit], evidence: [instrument, agent] };
  expect(gate({ ...legacy, policies: [{ ...base.policies[0]!, authorities: ["instrument"] }], evidence: [instrument] })).toBe("passed");
  expect(gate({ ...legacy, policies: [{ ...base.policies[0]!, authorities: ["agent"] }], evidence: [agent] })).toBe("stale");
  const current = { ...legacy, evidence: [{ ...instrument, binding: toolBinding }, { ...agent, binding: readBinding }] };
  expect(gate(current)).toBe("passed");
  const moved = { ...current, units: [{ ...unit, authorityBindings: { plan: { instrument: changedTool, agent: readBinding } } }] };
  expect(gate(moved)).toBe("stale");
  expect(gate({ ...moved, evidence: [{ ...instrument, binding: changedTool }, { ...agent, binding: readBinding }] })).toBe("passed");
 });

 test("legacy single instrument evidence survives only when the gate has no judged group", () => {
  const free = { ...binding, implementationDigest: digest("1") };
  const judged = { ...binding, implementationDigest: digest("2") };
  const unit = { ...base.units[0]!, instrumentBindings: { plan: { free } }, decidingInstrumentGroups: { plan: ["free" as const] } };
  const policy = { ...base.policies[0]!, authorities: ["instrument" as const] };
  const legacy = { ...base, units: [unit], policies: [policy], evidence: [instrument] };
  expect(gate(legacy)).toBe("passed");
  const mixed = { ...unit, instrumentBindings: { plan: { free, judged } }, decidingInstrumentGroups: { plan: ["free" as const, "judged" as const] } };
  expect(gate({ ...legacy, units: [mixed] })).toBe("stale");
  expect(gate({ ...legacy, units: [mixed], evidence: [{ ...instrument, cost: "free", binding: free }, { ...instrument, cost: "judged", binding: judged }] })).toBe("passed");
 });
});
