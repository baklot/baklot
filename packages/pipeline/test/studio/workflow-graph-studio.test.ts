import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import * as workflow from "../../src/hosted/workflow-graph.ts";
import type { GatePolicy, WorkflowBinding, WorkflowEvidence, WorkflowGraphInput, WorkflowUnitInput } from "../../src/hosted/workflow-graph.ts";
import { loadPipeline } from "../../src/load.ts";
import type { BacklotRunState } from "../../src/run.ts";
import { outboxV2Cases } from "./golden/outbox-v2-inputs.ts";

const loaded = loadPipeline(resolve(import.meta.dir, "../../../../factories/film"));
if (!loaded.ok) throw new Error(JSON.stringify(loaded.problems));
const film = loaded.spec;
type Spec = typeof film;

const digest = (character: string) => `sha256:${character.repeat(64)}`;
const binding: WorkflowBinding = {
 artifactDigest: digest("a"), inputDigest: digest("b"), rubricDigest: digest("c"),
 configDigest: digest("d"), controlDigest: digest("e"), implementationDigest: digest("f"),
};
const passed = { status: "pass" as const, detail: "verified" };
const FILM_RULE = "Film factory human or instrument authority policy is incomplete";

function withGates(slug: string, gates: string[]): Spec {
 return { ...film, stations: film.stations.map((station) => station.slug === slug ? { ...station, gates } : station) };
}

interface UnitRun { readonly id: string; readonly requiredGates: readonly string[]; readonly gates?: Readonly<Record<string, typeof passed>> }

/** Run state in the shape controller-bootstrap-v2.ts writes. Stations not named get one unit with all their gates. */
function runFor(spec: Spec, units: Readonly<Record<string, readonly UnitRun[]>>): BacklotRunState {
 return {
  schemaVersion: 1, id: "run", pipelineId: spec.id, status: "active", activeStationIndex: 0,
  stations: spec.stations.map((station) => ({
   slug: station.slug, status: "pending", lockedAt: null,
   units: (units[station.slug] ?? [{ id: `${station.slug}-unit`, requiredGates: station.gates }]).map((unit) => ({
    id: unit.id, outputs: [], requiredGates: [...unit.requiredGates], beats: [], gates: unit.gates ?? {},
   })),
  })),
  createdAt: "2026-11-12T00:00:00.000Z", updatedAt: "2026-11-12T00:00:00.000Z",
 } as unknown as BacklotRunState;
}

function gateOf(input: WorkflowGraphInput, station: number, unitId: string, gateId: string) {
 const unit = workflow.evaluateWorkflowGraph(input).stations[station]!.units.find((u) => u.id === unitId)!;
 return { unit, gate: unit.gates.find((g) => g.id === gateId)! };
}

function instrument(station: string, unitId: string, gate: string): WorkflowEvidence {
 return { station: station as WorkflowEvidence["station"], unitId, gate, binding, evidenceId: `${unitId}-${gate}`, instrumentAvailable: true, result: "pass", authority: "instrument" };
}

// Two produce units of kinds shot and audio, each declaring technical, under policies of different authorities.
const twoKindSpec = withGates("produce", ["technical"]);
const twoKindUnits: WorkflowUnitInput[] = [
 { station: "produce", unitId: "SH01", unitKind: "shot", dependsOn: [], status: "pending", bindings: { technical: binding } },
 { station: "produce", unitId: "AU01", unitKind: "audio", dependsOn: [], status: "pending", bindings: { technical: binding } },
];
const twoKindInput: WorkflowGraphInput = {
 productionId: "production", pipeline: twoKindSpec,
 run: runFor(twoKindSpec, { produce: [{ id: "SH01", requiredGates: ["technical"], gates: { technical: passed } }, { id: "AU01", requiredGates: ["technical"], gates: { technical: passed } }] }),
 units: twoKindUnits,
 evidence: [instrument("produce", "SH01", "technical"), instrument("produce", "AU01", "technical")],
 policies: [
  { station: "produce", unitKind: "shot", gate: "technical", authorities: ["instrument"] },
  { station: "produce", unitKind: "audio", gate: "technical", authorities: ["agent"] },
 ],
};

// A waiting gate on the intent station, the first station, so the unit is not held by an unpassed predecessor.
const waitingSpec = withGates("intent", ["technical", "still"]);
const waitingInput: WorkflowGraphInput = {
 productionId: "production", pipeline: waitingSpec,
 run: runFor(waitingSpec, { intent: [{ id: "SH01", requiredGates: ["technical", "still"], gates: { still: passed } }] }),
 units: [{ station: "intent", unitId: "SH01", unitKind: "shot", dependsOn: [], status: "pending", bindings: { still: binding }, waiting: { technical: "upstream_not_passed: shot-still/SH01@approved" } }],
 evidence: [instrument("intent", "SH01", "still")],
 policies: [
  { station: "intent", unitKind: "shot", gate: "technical", authorities: ["instrument"] },
  { station: "intent", unitKind: "shot", gate: "still", authorities: ["instrument", "human"], humanStageId: "still", minimumHumanApprovals: 1 },
 ],
};

describe("unit-kind policies", () => {
 test("each gate evaluates under its own unit kind's policy", () => {
  const view = gateOf(twoKindInput, 1, "SH01", "technical");
  expect(view.gate.status).toBe("passed");
  expect(gateOf(twoKindInput, 1, "AU01", "technical").gate).toMatchObject({ status: "waiting_agent", reason: "agent evidence or instrument unavailable" });
  const withAgent: WorkflowGraphInput = { ...twoKindInput, evidence: [...twoKindInput.evidence, { ...instrument("produce", "AU01", "technical"), authority: "agent", evidenceId: "AU01-agent" }] };
  expect(gateOf(withAgent, 1, "AU01", "technical").gate.status).toBe("passed");
 });

 test("two policies for the same station, unit kind and gate are refused", () => {
  const policy: GatePolicy = { station: "produce", unitKind: "shot", gate: "technical", authorities: ["instrument"] };
  expect(() => workflow.evaluateWorkflowGraph({ ...twoKindInput, policies: [policy, { ...policy }] })).toThrow("Duplicate workflow unit or gate policy");
 });
});

describe("waiting gates", () => {
 test("an upstream wait is a pending gate with its reason, and the unit is pending", () => {
  const input: WorkflowGraphInput = { ...waitingInput, run: runFor(waitingSpec, { intent: [{ id: "SH01", requiredGates: ["technical"] }] }), units: [{ ...waitingInput.units[0]!, bindings: {} }], evidence: [], policies: [waitingInput.policies[0]!] };
  const { unit, gate } = gateOf(input, 0, "SH01", "technical");
  expect(gate).toMatchObject({ status: "pending", reason: "upstream_not_passed: shot-still/SH01@approved" });
  expect(unit.status).toBe("pending");
 });

 test("the same unit is waiting_human while its still gate awaits a person", () => {
  const { unit, gate } = gateOf(waitingInput, 0, "SH01", "still");
  expect(gate.status).toBe("waiting_human");
  expect(gateOf(waitingInput, 0, "SH01", "technical").gate.status).toBe("pending");
  expect(unit.status).toBe("waiting_human");
 });
});

describe("film produce still and cut_lock authority", () => {
 const produceSpec = withGates("produce", ["still", "cut_lock"]);
 const produceRun = runFor(produceSpec, { produce: [{ id: "SH01", requiredGates: ["still", "cut_lock"], gates: { still: passed, cut_lock: passed } }] });
 const produceUnits: WorkflowUnitInput[] = [{ station: "produce", unitId: "SH01", unitKind: "shot", dependsOn: [], status: "pending", bindings: { still: binding, cut_lock: binding } }];
 const produceEvidence = [instrument("produce", "SH01", "still"), instrument("produce", "SH01", "cut_lock")];
 const stillComplete: GatePolicy = { station: "produce", unitKind: "shot", gate: "still", authorities: ["instrument", "human"], humanStageId: "still", minimumHumanApprovals: 1 };
 const cutComplete: GatePolicy = { station: "produce", unitKind: "shot", gate: "cut_lock", authorities: ["instrument", "human"], humanStageId: "cut", minimumHumanApprovals: 1 };
 const evaluate = (policies: GatePolicy[], gate: "still" | "cut_lock") => gateOf({ productionId: "production", pipeline: produceSpec, run: produceRun, units: produceUnits, evidence: produceEvidence, policies }, 1, "SH01", gate).gate;

 test("a still policy without its human stage, or without an instrument, is held", () => {
  expect(evaluate([{ ...stillComplete, authorities: ["instrument"] }, cutComplete], "still")).toMatchObject({ status: "held", reason: FILM_RULE });
  expect(evaluate([{ ...stillComplete, authorities: ["human"] }, cutComplete], "still")).toMatchObject({ status: "held", reason: FILM_RULE });
  expect(evaluate([{ ...stillComplete, humanStageId: "board" }, cutComplete], "still")).toMatchObject({ status: "held", reason: FILM_RULE });
 });

 test("a complete still policy is not refused by the film rule", () => {
  expect(evaluate([stillComplete, cutComplete], "still").reason).not.toBe(FILM_RULE);
 });

 test("a cut_lock policy without its cut stage, or without an instrument, is held", () => {
  expect(evaluate([stillComplete, { ...cutComplete, authorities: ["instrument"] }], "cut_lock")).toMatchObject({ status: "held", reason: FILM_RULE });
  expect(evaluate([stillComplete, { ...cutComplete, authorities: ["human"] }], "cut_lock")).toMatchObject({ status: "held", reason: FILM_RULE });
  expect(evaluate([stillComplete, { ...cutComplete, humanStageId: "still" }], "cut_lock")).toMatchObject({ status: "held", reason: FILM_RULE });
 });

 test("a complete cut_lock policy is not refused by the film rule", () => {
  expect(evaluate([stillComplete, cutComplete], "cut_lock").reason).not.toBe(FILM_RULE);
 });
});

describe("evaluateWorkflowGate", () => {
 test("equals the unit view's gate for the same inputs, for every outbox-v2 input and the new cases", () => {
  const inputs = [...outboxV2Cases().map((c) => c.input), twoKindInput, waitingInput];
  for (const input of inputs) {
   const graph = workflow.evaluateWorkflowGraph(input);
   for (const station of graph.stations) {
    const index = input.run.stations.findIndex((s) => s.slug === station.id);
    for (const unit of station.units) {
     for (const gate of unit.gates) {
      const current = input.units.find((u) => u.station === station.id && u.unitId === unit.id);
      const runUnit = input.run.stations[index]!.units.find((u) => u.id === unit.id)!;
      const direct = workflow.evaluateWorkflowGate(input, station.id, unit.id, gate.id, current?.bindings[gate.id], runUnit.gates[gate.id]?.status);
      expect(direct).toEqual(gate);
     }
    }
   }
  }
 });
});
