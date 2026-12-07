import { hostedGatePolicies } from "../../../src/hosted/controller-bootstrap.ts";
import type { GatePolicy, HumanReviewBinding, WorkflowBinding, WorkflowEvidence, WorkflowGraphInput, WorkflowHumanReview, WorkflowUnitInput } from "../../../src/hosted/workflow-graph.ts";
import type { PipelineSpec } from "../../../src/schema.ts";
import type { BacklotRunState } from "../../../src/run.ts";

/*
 * Inputs for the outbox-v2 characterization golden. The film cases are the
 * inputs built by hosted-workflow-graph.test.ts, copied verbatim. The bootstrap
 * cases are built in the shape controller-bootstrap-v2.ts gives an outbox-v2
 * production, with the policies from the real hostedGatePolicies.
 */

export interface OutboxV2Case { readonly name: string; readonly input: WorkflowGraphInput }

const digest = (character: string) => `sha256:${character.repeat(64)}`;
const binding: WorkflowBinding = {
 artifactDigest: digest("a"), inputDigest: digest("b"), rubricDigest: digest("c"),
 configDigest: digest("d"), controlDigest: digest("e"), implementationDigest: digest("f"),
};

const station = (slug: "intent" | "produce" | "deliver", label: string, lockedArtifact: string, gates: readonly string[]) => ({
 slug, label, lockedArtifact, gates, description: "Synthetic station", kills: "fixture", inputs: [], workers: [], reviewers: [],
});
export const fixturePipeline: PipelineSpec = {
 id: "film", description: "Synthetic workflow fixture", defaultRubricPack: "fixture",
 scaleGuidance: { spot: "shot", episode: "scene", feature: "sequence" },
 stations: [
  station("intent", "Intent", "intent.json", ["plan", "board", "greenlight", "animatic", "screening"]),
  station("produce", "Produce", "cut_manifest.json", ["technical", "review", "assembly"]),
  station("deliver", "Deliver", "delivery_manifest.json", ["package"]),
 ],
};
const pipeline = fixturePipeline;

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

function changedArtifactInput(): WorkflowGraphInput {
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
 return { ...input, run, units, evidence };
}

function filmCases(): OutboxV2Case[] {
 const base = fixture();
 const cases: OutboxV2Case[] = [
  { name: "film: fixture passes", input: base },
  { name: "film: plan evidence missing", input: { ...base, evidence: base.evidence.filter((e) => e.gate !== "plan") } },
  { name: "film: plan evidence fails", input: { ...base, evidence: base.evidence.map((e) => e.gate === "plan" ? { ...e, result: "fail" as const } : e) } },
 ];
 for (const key of ["artifactDigest", "inputDigest", "rubricDigest", "configDigest", "controlDigest", "implementationDigest"] as const) {
  cases.push({ name: `film: plan ${key} changed`, input: { ...base, evidence: base.evidence.map((e) => e.gate === "plan" ? { ...e, binding: { ...binding, [key]: digest("0") } } : e) } });
 }
 cases.push(
  { name: "film: plan instrument unavailable", input: { ...base, evidence: base.evidence.map((e) => e.gate === "plan" ? { ...e, instrumentAvailable: false } : e) } },
  { name: "film: plan evidence id empty", input: { ...base, evidence: base.evidence.map((e) => e.gate === "plan" ? { ...e, evidenceId: "" } : e) } },
  { name: "film: plan evidence dated", input: { ...base, evidence: base.evidence.map((e) => e.gate === "plan" ? { ...e, recordedAt: "2026-11-05T12:00:00Z" } : e) } },
  { name: "film: plan evidence date invalid", input: { ...base, evidence: base.evidence.map((e) => e.gate === "plan" ? { ...e, recordedAt: "invalid" } : e) } },
 );
 const first = base.run.stations[0]!;
 const firstUnit = first.units[0]!;
 cases.push({ name: "film: board gate undeclared", input: { ...base, run: { ...base.run, stations: [{ ...first, units: [{ ...firstUnit, requiredGates: firstUnit.requiredGates.filter((g) => g !== "board") }] }, ...base.run.stations.slice(1)] } } });
 const withoutHuman = base.evidence.filter((e) => !(e.gate === "greenlight" && e.authority === "human"));
 cases.push(
  { name: "film: agent verdict in place of human decision", input: { ...base, evidence: [...withoutHuman, { ...withoutHuman.find((e) => e.gate === "greenlight")!, authority: "agent" as const }] } },
  { name: "film: human decision by non-reviewer", input: { ...base, evidence: base.evidence.map((e) => e.gate === "greenlight" && e.authority === "human" ? { ...e, reviewerId: "stranger" } : e) } },
  { name: "film: human decision on superseded review version", input: { ...base, evidence: base.evidence.map((e) => e.gate === "greenlight" && e.authority === "human" ? { ...e, reviewVersion: "old" } : e) } },
  { name: "film: changed artifact invalidates dependents", input: changedArtifactInput() },
 );
 return cases;
}

const bootstrapPolicy: Parameters<typeof hostedGatePolicies>[1] = {
 version: "policy-v1", reviewMode: "connected-agent", digest: digest("1"), rubricDigest: digest("2"), configDigest: digest("3"),
 implementationDigest: digest("4"), approvers: ["owner"], screeners: ["reviewer"], minimumScreeners: 1, independentScreeners: false,
};

interface BootstrapOptions {
 readonly passed: boolean;
 readonly minimumScreeners?: number;
 readonly evidence?: (evidence: WorkflowEvidence[]) => WorkflowEvidence[];
 readonly reviews?: (reviews: WorkflowHumanReview[]) => WorkflowHumanReview[];
}

/** Shape of controller-bootstrap-v2.ts: pending units with no bindings and no evidence, then the passed graph when `passed`. */
function bootstrapInput(options: BootstrapOptions): WorkflowGraphInput {
 const spec = fixturePipeline;
 const policy = { ...bootstrapPolicy, minimumScreeners: options.minimumScreeners ?? bootstrapPolicy.minimumScreeners };
 const policies = hostedGatePolicies(spec, policy);
 const evidence: WorkflowEvidence[] = [];
 const reviews: WorkflowHumanReview[] = [];
 if (options.passed) {
  for (const station of spec.stations) {
   const unitId = `${station.slug}-unit`;
   for (const gate of station.gates) {
    const gatePolicy = policies.find((p) => p.station === station.slug && p.gate === gate)!;
    for (const authority of gatePolicy.authorities) {
     if (authority === "human") {
      const reviewBinding: HumanReviewBinding = { stageId: gatePolicy.humanStageId!, artifactDigest: binding.artifactDigest, inputDigest: binding.inputDigest, rubricDigest: binding.rubricDigest, configDigest: binding.configDigest, eligibleReviewers: ["reviewer"], ownerId: "owner", policyVersion: "policy-1" };
      reviews.push({ station: station.slug, unitId, gate, binding: reviewBinding, productionId: "production", productionRevision: 1, reviewVersion: "1", currentReviewVersion: "1" });
      evidence.push({ station: station.slug, unitId, gate, binding, evidenceId: `${unitId}-${gate}-human`, instrumentAvailable: true, result: "pass", authority, reviewerId: "reviewer", policyVersion: "policy-1", productionId: "production", productionRevision: 1, reviewVersion: "1" });
     } else {
      evidence.push({ station: station.slug, unitId, gate, binding, evidenceId: `${unitId}-${gate}-${authority}`, instrumentAvailable: true, result: "pass", authority });
     }
    }
   }
  }
 }
 const stations = spec.stations.map((station) => {
  const id = `${station.slug}-unit`;
  if (!options.passed) return { slug: station.slug, status: "pending" as const, lockedAt: null, units: [{ id, outputs: [], requiredGates: station.gates, beats: [], gates: {} }] };
  return { slug: station.slug, status: "locked" as const, lockedAt: "2026-11-12T00:00:00.000Z", units: [{ id, outputs: [station.lockedArtifact], requiredGates: station.gates, beats: (["make", "challenge", "resolve"] as const).map((kind) => ({ kind, worker: "worker", note: "done", at: "2026-11-12T00:00:00.000Z" })), gates: Object.fromEntries(station.gates.map((gate) => [gate, { status: "pass" as const, detail: "verified" }])) }] };
 });
 const run = { schemaVersion: 1, id: "run-production", pipelineId: spec.id, status: options.passed ? "completed" : "active", activeStationIndex: options.passed ? 2 : 0, stations, createdAt: "2026-11-12T00:00:00.000Z", updatedAt: "2026-11-12T00:00:00.000Z" } as BacklotRunState;
 const units: WorkflowUnitInput[] = spec.stations.map((station) => ({ station: station.slug, unitId: `${station.slug}-unit`, dependsOn: [], status: options.passed ? "passed" : "pending", bindings: options.passed ? Object.fromEntries(station.gates.map((gate) => [gate, binding])) : {} }));
 return {
  productionId: "production", pipeline: spec, run, units, evidence: options.evidence ? options.evidence(evidence) : evidence, policies,
  humanAuthority: { production: { id: "production", revision: 2, ownerId: "owner" }, reviews: options.reviews ? options.reviews(reviews) : reviews },
 };
}

function bootstrapCases(): OutboxV2Case[] {
 return [
  { name: "bootstrap-v2: pristine pending graph", input: bootstrapInput({ passed: false }) },
  { name: "bootstrap-v2: fully evidenced graph passes", input: bootstrapInput({ passed: true }) },
  { name: "bootstrap-v2: produce agent verdict missing", input: bootstrapInput({ passed: true, evidence: (e) => e.filter((item) => !(item.gate === "review" && item.authority === "agent")) }) },
  { name: "bootstrap-v2: greenlight human decision missing", input: bootstrapInput({ passed: true, evidence: (e) => e.filter((item) => !(item.gate === "greenlight" && item.authority === "human")) }) },
  { name: "bootstrap-v2: plan instrument fails", input: bootstrapInput({ passed: true, evidence: (e) => e.map((item) => item.gate === "plan" && item.authority === "instrument" ? { ...item, result: "fail" as const } : item) }) },
  { name: "bootstrap-v2: produce evidence bound to older artifact", input: bootstrapInput({ passed: true, evidence: (e) => e.map((item) => item.station === "produce" ? { ...item, binding: { ...binding, artifactDigest: digest("0") } } : item) }) },
  { name: "bootstrap-v2: screening needs two screeners", input: bootstrapInput({ passed: true, minimumScreeners: 2 }) },
  { name: "bootstrap-v2: human review superseded", input: bootstrapInput({ passed: true, reviews: (r) => r.map((item) => ({ ...item, currentReviewVersion: "2" })) }) },
 ];
}

/** Every outbox-v2 input the characterization covers, in a fixed order. */
export function outboxV2Cases(): OutboxV2Case[] {
 return [...filmCases(), ...bootstrapCases()];
}
