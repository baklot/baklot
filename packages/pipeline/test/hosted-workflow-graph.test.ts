import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { loadPipeline } from "../src/load.ts";
import type { BacklotRunState } from "../src/run.ts";
import {
  evaluateWorkflowGraph,
  type GatePolicy,
  type HumanReviewBinding,
  type WorkflowBinding,
  type WorkflowEvidence,
  type WorkflowGraphInput,
  type WorkflowHumanReview,
  type WorkflowUnitInput,
} from "../src/hosted/workflow-graph.ts";

const loaded = loadPipeline(resolve(import.meta.dir, "../../../factories/film"));
if (!loaded.ok) throw new Error(JSON.stringify(loaded.problems));
const pipeline = loaded.spec;
const digest = (character: string) => `sha256:${character.repeat(64)}`;
const binding: WorkflowBinding = {
  artifactDigest: digest("a"), inputDigest: digest("b"), rubricDigest: digest("c"),
  configDigest: digest("d"), controlDigest: digest("e"), implementationDigest: digest("f"),
};

function fixture(): WorkflowGraphInput {
  const units: WorkflowUnitInput[] = [];
  const evidence: WorkflowEvidence[] = [];
  const policies: GatePolicy[] = [];
  const reviews: WorkflowHumanReview[] = [];
  const stations = pipeline.stations.map((station) => {
    const id = `${station.slug}-unit`;
    units.push({ station: station.slug, unitId: id, dependsOn: [], status: "passed", bindings: Object.fromEntries(station.gates.map((gate) => [gate, binding])) });
    for (const gate of station.gates) {
      const humanStageId = station.slug === "intent" && gate === "greenlight" ? "board"
        : station.slug === "intent" && gate === "screening" ? "screening"
          : station.slug === "deliver" && gate === "package" ? "package" : undefined;
      policies.push({ station: station.slug, gate, authorities: humanStageId ? ["instrument", "human"] : ["instrument"], ...(humanStageId ? { humanStageId, minimumHumanApprovals: 1 } : {}) });
      evidence.push({ station: station.slug, unitId: id, gate, binding, evidenceId: `${id}-${gate}`, instrumentAvailable: true, result: "pass", authority: "instrument" });
      if (humanStageId) {
        const reviewBinding: HumanReviewBinding = { stageId: humanStageId, artifactDigest: binding.artifactDigest, inputDigest: binding.inputDigest, rubricDigest: binding.rubricDigest, configDigest: binding.configDigest, eligibleReviewers: ["reviewer"], ownerId: "owner", policyVersion: "policy-1" };
        reviews.push({ station: station.slug, unitId: id, gate, binding: reviewBinding, productionId: "production", productionRevision: 1, reviewVersion: "1", currentReviewVersion: "1" });
        evidence.push({ station: station.slug, unitId: id, gate, binding, evidenceId: `${id}-${gate}-decision`, instrumentAvailable: true, result: "pass", authority: "human", reviewerId: "reviewer", policyVersion: "policy-1", productionId: "production", productionRevision: 1, reviewVersion: "1" });
      }
    }
    return { slug: station.slug, status: "locked" as const, lockedAt: "now", units: [{ id, outputs: [station.lockedArtifact], requiredGates: station.gates, beats: (["make", "challenge", "resolve"] as const).map((kind) => ({ kind, worker: "worker", note: "done", at: "now" })), gates: Object.fromEntries(station.gates.map((gate) => [gate, { status: "pass" as const, detail: "verified" }])) }] };
  });
  const run: BacklotRunState = { schemaVersion: 1, id: "run", pipelineId: pipeline.id, status: "completed", activeStationIndex: 2, stations, createdAt: "now", updatedAt: "now" };
  return { productionId: "production", pipeline, run, units, evidence, policies, humanAuthority: { production: { id: "production", revision: 2, ownerId: "owner" }, reviews } };
}

function gate(input: WorkflowGraphInput, station: number, id: string) {
  return evaluateWorkflowGraph(input).stations[station]!.units[0]!.gates.find((item) => item.id === id)!;
}

describe("factory workflow graph", () => {
  test("passes the declared stations and gates with current independent evidence", () => {
    const graph = evaluateWorkflowGraph(fixture());
    expect(graph.stations.map((s) => s.id)).toEqual(["intent", "produce", "deliver"]);
    expect(graph.stations.map((s) => s.status)).toEqual(["passed", "passed", "passed"]);
    expect(graph.status).toBe("passed");
  });

  test("missing, failed, stale, and unavailable gate evidence cannot pass", () => {
    const input = fixture();
    expect(gate({ ...input, evidence: input.evidence.filter((e) => e.gate !== "plan") }, 0, "plan").status).toBe("held");
    expect(gate({ ...input, evidence: input.evidence.map((e) => e.gate === "plan" ? { ...e, result: "fail" as const } : e) }, 0, "plan").status).toBe("failed");
    for (const key of ["artifactDigest", "inputDigest", "rubricDigest", "configDigest", "controlDigest", "implementationDigest"] as const) {
      const evidence = input.evidence.map((e) => e.gate === "plan" ? { ...e, binding: { ...binding, [key]: digest("0") } } : e);
      expect(gate({ ...input, evidence }, 0, "plan").status).toBe("stale");
    }
    expect(gate({ ...input, evidence: input.evidence.map((e) => e.gate === "plan" ? { ...e, instrumentAvailable: false } : e) }, 0, "plan").status).toBe("held");
    expect(gate({ ...input, evidence: input.evidence.map((e) => e.gate === "plan" ? { ...e, evidenceId: "" } : e) }, 0, "plan").status).toBe("held");
  });

  test("projects only current evidence timestamps and never invents a date", () => {
    const input = fixture();
    expect(gate(input, 0, "plan").recordedAt).toBeUndefined();
    const evidence = input.evidence.map((e) => e.gate === "plan" ? { ...e, recordedAt: "2026-11-05T12:00:00Z" } : e);
    expect(gate({ ...input, evidence }, 0, "plan").recordedAt).toBe("2026-11-05T12:00:00Z");
    expect(gate({ ...input, evidence: evidence.map((e) => e.gate === "plan" ? { ...e, recordedAt: "invalid" } : e) }, 0, "plan").recordedAt).toBeUndefined();
  });

  test("all factory gates must be declared even if the run claims completion", () => {
    const input = fixture();
    const first = input.run.stations[0]!;
    const unit = first.units[0]!;
    const run = { ...input.run, stations: [{ ...first, units: [{ ...unit, requiredGates: unit.requiredGates.filter((g) => g !== "board") }] }, ...input.run.stations.slice(1)] };
    const graph = evaluateWorkflowGraph({ ...input, run });
    expect(graph.stations[0]!.missingGates).toEqual(["board"]);
    expect(graph.stations[0]!.status).toBe("held");
    expect(graph.stations[1]!.status).toBe("stale");
  });

  test("agent verdict cannot replace a current eligible human decision", () => {
    const input = fixture();
    const withoutHuman = input.evidence.filter((e) => !(e.gate === "greenlight" && e.authority === "human"));
    expect(gate({ ...input, evidence: [...withoutHuman, { ...withoutHuman.find((e) => e.gate === "greenlight")!, authority: "agent" }] }, 0, "greenlight").status).toBe("waiting_human");
    expect(gate({ ...input, evidence: input.evidence.map((e) => e.gate === "greenlight" && e.authority === "human" ? { ...e, reviewerId: "stranger" } : e) }, 0, "greenlight").status).toBe("waiting_human");
    expect(gate({ ...input, evidence: input.evidence.map((e) => e.gate === "greenlight" && e.authority === "human" ? { ...e, reviewVersion: "old" } : e) }, 0, "greenlight").status).toBe("waiting_human");
  });

  test("human reviews use their authority binding and still reject stale approvals", () => {
    const input = fixture();
    const human = { ...binding, artifactDigest: digest("1"), inputDigest: digest("2") };
    const units = input.units.map((unit) => unit.unitId === "intent-unit"
      ? { ...unit, authorityBindings: { greenlight: { human } } } : unit);
    const evidence = input.evidence.map((entry) => entry.gate === "greenlight" && entry.authority === "human"
      ? { ...entry, binding: human } : entry);
    const reviews = input.humanAuthority!.reviews.map((review) => review.gate === "greenlight"
      ? { ...review, binding: { ...review.binding, artifactDigest: human.artifactDigest, inputDigest: human.inputDigest } } : review);
    const current = { ...input, units, evidence, humanAuthority: { ...input.humanAuthority!, reviews } };
    expect(gate(current, 0, "greenlight").status).toBe("passed");
    const stale = evidence.map((entry) => entry.gate === "greenlight" && entry.authority === "human"
      ? { ...entry, binding: { ...human, artifactDigest: digest("3") } } : entry);
    expect(gate({ ...current, evidence: stale }, 0, "greenlight").status).not.toBe("passed");
    const staleReview = reviews.map((review) => review.gate === "greenlight"
      ? { ...review, binding: { ...review.binding, inputDigest: digest("3") } } : review);
    expect(gate({ ...current, humanAuthority: { ...input.humanAuthority!, reviews: staleReview } }, 0, "greenlight").status).not.toBe("passed");
  });

  test("changed artifact invalidates its dependents but preserves an unaffected sibling", () => {
    const input = fixture();
    const produce = input.run.stations[1]!;
    const original = produce.units[0]!;
    const sibling = { ...original, id: "sibling" };
    const dependent = { ...original, id: "dependent" };
    const run = { ...input.run, stations: [input.run.stations[0]!, { ...produce, units: [original, sibling, dependent] }, input.run.stations[2]!] };
    const source = input.units.find((u) => u.unitId === original.id)!;
    const units = input.units.map((u) => u === source ? { ...u, bindings: Object.fromEntries(Object.keys(u.bindings).map((key) => [key, { ...binding, artifactDigest: digest("0") }])) } : u);
    units.push({ ...source, unitId: "sibling" }, { ...source, unitId: "dependent", dependsOn: [original.id] });
    const sourceEvidence = input.evidence.filter((e) => e.unitId === original.id);
    const evidence = [...input.evidence, ...sourceEvidence.map((e) => ({ ...e, unitId: "sibling" })), ...sourceEvidence.map((e) => ({ ...e, unitId: "dependent" }))];
    const graph = evaluateWorkflowGraph({ ...input, run, units, evidence });
    expect(graph.stations[1]!.units.map((u) => u.status)).toEqual(["stale", "passed", "stale"]);
    expect(graph.stations[2]!.status).toBe("stale");
  });
});
