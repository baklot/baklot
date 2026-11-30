import { ORDERED_STATION_SLUGS, type PipelineSpec, type StationSlug } from "../schema.ts";
import type { BacklotRunState, RunGateStatus } from "../run.ts";

/** Current server-owned bindings, not values copied from a verdict. */
export interface WorkflowBinding {
 readonly artifactDigest: string;
 readonly inputDigest: string;
 readonly rubricDigest: string;
 readonly configDigest: string;
 readonly controlDigest: string;
 readonly implementationDigest: string;
}

/** Matches production.state.humanReview. Only the server may supply this policy. */
export interface HumanReviewBinding {
 readonly stageId: string;
 readonly artifactDigest: string;
 readonly inputDigest: string;
 readonly rubricDigest: string;
 readonly configDigest: string;
 readonly eligibleReviewers: readonly string[];
 readonly ownerId: string;
 readonly policyVersion: string;
}

export type WorkflowStatus = "pending" | "running" | "waiting_provider" | "waiting_agent" | "waiting_human" | "held" | "passed" | "failed" | "stale" | "cancelled";
export type WorkStatus = Exclude<WorkflowStatus, "passed" | "failed" | "stale">;
export type Authority = "instrument" | "agent" | "human";

/** One entry per declared run unit. Dependencies are unit IDs within the same station. */
export interface WorkflowUnitInput {
 readonly station: StationSlug;
 readonly unitId: string;
 readonly dependsOn: readonly string[];
 readonly bindings: Readonly<Record<string, WorkflowBinding>>;
 /** Release slots specific to each evidence authority. */
 readonly authorityBindings?: Readonly<Record<string, Partial<Record<Authority, WorkflowBinding>>>>;
 readonly instrumentBindings?: Readonly<Record<string, Partial<Record<"free" | "judged", WorkflowBinding>>>>;
 readonly decidingInstrumentGroups?: Readonly<Record<string, readonly ("free" | "judged")[]>>;
 readonly status: WorkflowStatus;
 /** Units of one kind share one policy per gate. Absent for outbox-v2 units. */
 readonly unitKind?: string;
 /** A gate with no current binding that waits on an upstream input: the reason, read as pending. */
 readonly waiting?: Readonly<Record<string, string>>;
 /** Authorities whose graph nodes do not decide on this unit under the live release. */
 readonly nonDecidingAuthorities?: Readonly<Record<string, readonly Authority[]>>;
 /** Required authorities whose confirmation is unavailable. */
 readonly unarmedAuthorities?: Readonly<Record<string, readonly Authority[]>>;
}

export interface WorkflowEvidence {
 readonly station: StationSlug;
 readonly unitId: string;
 readonly gate: string;
 readonly binding: WorkflowBinding;
 readonly evidenceId: string;
 readonly instrumentAvailable: boolean;
 readonly result: RunGateStatus;
 readonly authority: Authority;
 /** Absent on legacy single-record instrument evidence. */
 readonly cost?: "free" | "judged";
 /** False when non-human evidence is recorded as advice rather than a deciding result. */
 readonly decides?: false;
 /** Required for human decisions; never populated from an agent verdict. */
 readonly reviewerId?: string;
 readonly policyVersion?: string;
 readonly productionId?: string;
 readonly productionRevision?: number;
 readonly reviewVersion?: string;
 readonly recordedAt?: string;
}

/** Persisted review version and policy snapshot for this gate, verified by the adapter. */
export interface WorkflowHumanReview {
 readonly station: StationSlug;
 readonly unitId: string;
 readonly gate: string;
 readonly binding: HumanReviewBinding;
 readonly productionId: string;
 readonly productionRevision: number;
 readonly reviewVersion: string;
 readonly currentReviewVersion: string;
}

export interface WorkflowProduction {
 readonly id: string;
 readonly revision: number;
 readonly ownerId: string;
 readonly humanReview?: HumanReviewBinding;
}
/*
 * Human review snapshots must come from native review records, never an agent
 * result. The current production policy is also checked when it targets the gate.
 */
export interface WorkflowHumanAuthority {
 readonly production: WorkflowProduction;
 readonly reviews: readonly WorkflowHumanReview[];
}

export interface GatePolicy {
 readonly gate: string;
 readonly station: StationSlug;
 /** Applies to units of this kind only. Absent applies to units that declare no kind. */
 readonly unitKind?: string;
 /** Every listed authority must supply a passing, current record. */
 readonly authorities: readonly Authority[];
 /** For a human gate, the required count of distinct eligible approvals. */
 readonly minimumHumanApprovals?: number;
 readonly humanStageId?: string;
}

export interface WorkflowGraphInput {
 readonly productionId: string;
 readonly pipeline: PipelineSpec;
 readonly run: BacklotRunState;
 readonly units: readonly WorkflowUnitInput[];
 readonly evidence: readonly WorkflowEvidence[];
 readonly policies: readonly GatePolicy[];
 readonly humanAuthority?: WorkflowHumanAuthority;
}

export interface GateView { readonly id: string; readonly status: WorkflowStatus; readonly reason: string; readonly binding?: WorkflowBinding; readonly recordedAt?: string; }
export interface UnitView { readonly id: string; readonly status: WorkflowStatus; readonly gates: readonly GateView[]; readonly reason: string; }
export interface StationView { readonly id: StationSlug; readonly label: string; readonly lockedArtifact: string; readonly status: WorkflowStatus; readonly units: readonly UnitView[]; readonly missingGates: readonly string[]; }
export interface WorkflowGraphView { readonly productionId: string; readonly runId: string; readonly pipelineId: string; readonly stations: readonly StationView[]; readonly status: WorkflowStatus; }

const digest = /^sha256:[0-9a-f]{64}$/;
const bindingKeys: readonly (keyof WorkflowBinding)[] = ["artifactDigest", "inputDigest", "rubricDigest", "configDigest", "controlDigest", "implementationDigest"];
const validBinding = (value: WorkflowBinding | undefined): value is WorkflowBinding =>
 !!value && bindingKeys.every((key) => typeof value[key] === "string" && digest.test(value[key]));
const sameBinding = (a: WorkflowBinding, b: WorkflowBinding): boolean => bindingKeys.every((key) => a[key] === b[key]);
const matchesAuthority = (record: WorkflowEvidence, binding: WorkflowBinding, unit: WorkflowUnitInput | undefined, gate: string): boolean => {
 const groups = unit?.instrumentBindings?.[gate];
 if (record.authority === "instrument") {
  if (!validBinding(record.binding)) return false;
  if (record.cost === undefined) return groups?.judged === undefined && (sameBinding(record.binding, binding)
   || (unit?.authorityBindings?.[gate]?.instrument !== undefined && sameBinding(record.binding, unit.authorityBindings[gate]!.instrument!)));
  if (groups !== undefined) {
   const expected = groups[record.cost];
   return expected !== undefined && sameBinding(record.binding, expected);
  }
 }
 const expected = unit?.authorityBindings?.[gate]?.[record.authority] ?? binding;
 return validBinding(record.binding) && (record.authority === "human"
  ? bindingKeys.slice(0, 4).every((key) => record.binding[key] === expected[key])
  : sameBinding(record.binding, expected));
};
const nonempty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

function unique<T>(items: readonly T[]): boolean { return new Set(items).size === items.length; }

function humanPolicyMatches(review: HumanReviewBinding | undefined, stageId: string, binding: WorkflowBinding): review is HumanReviewBinding {
 return !!review && review.stageId === stageId && nonempty(review.ownerId) && nonempty(review.policyVersion)
  && Buffer.byteLength(review.policyVersion, "utf8") <= 500
  && review.eligibleReviewers.length > 0 && unique(review.eligibleReviewers)
  && review.eligibleReviewers.every(nonempty)
  && review.artifactDigest === binding.artifactDigest && review.inputDigest === binding.inputDigest
  && review.rubricDigest === binding.rubricDigest && review.configDigest === binding.configDigest;
}

const PIPELINE_HUMAN_STAGES: Readonly<Record<"film" | "audio", Partial<Record<StationSlug, Readonly<Record<string, string>>>>>> = {
 film: {
  intent: { greenlight: "board", screening: "screening" },
  produce: { still: "still", cut_lock: "cut" },
  deliver: { package: "package" },
 },
 audio: {
  intent: { greenlight: "plan", screening: "screening" },
  produce: { cut_lock: "cut" },
  deliver: { package: "package" },
 },
};

function pipelineHumanStage(pipelineId: string, station: StationSlug, gate: string): string | undefined {
 if (pipelineId !== "film" && pipelineId !== "audio") return undefined;
 return PIPELINE_HUMAN_STAGES[pipelineId][station]?.[gate];
}

function gateView(input: WorkflowGraphInput, station: StationSlug, unitId: string, gate: string, binding: WorkflowBinding | undefined, runStatus: RunGateStatus | undefined): GateView {
 const unit = input.units.find((u) => u.station === station && u.unitId === unitId);
 const policy = input.policies.find((p) => p.station === station && p.unitKind === unit?.unitKind && p.gate === gate);
 if (!policy || policy.authorities.length === 0 || !unique(policy.authorities)
  || policy.authorities.some((a) => !["instrument", "agent", "human"].includes(a))) {
  return { id: gate, status: "held", reason: "Gate authority policy unavailable or invalid" };
 }
 // Human authority is fixed by the factory, not verdict metadata.
 const humanStage = pipelineHumanStage(input.pipeline.id, station, gate);
 if (humanStage && (!policy.authorities.includes("human") || policy.humanStageId !== humanStage
  || ((gate === "screening" || gate === "package" || gate === "still" || gate === "cut_lock") && !policy.authorities.includes("instrument")))) {
  const factory = input.pipeline.id === "film" ? "Film" : "Audio";
  return { id: gate, status: "held", reason: `${factory} factory human or instrument authority policy is incomplete` };
 }
 if (!validBinding(binding)) {
  const waiting = unit?.waiting && Object.hasOwn(unit.waiting, gate) ? unit.waiting[gate] : undefined;
  return nonempty(waiting) ? { id: gate, status: "pending", reason: waiting } : { id: gate, status: "held", reason: "Current evidence binding unavailable or invalid" };
 }
 const records = input.evidence.filter((e) => e.station === station && e.unitId === unitId && e.gate === gate);
 const decidingAuthorities = policy.authorities.filter((authority) => {
  if (authority !== "human") return !unit?.nonDecidingAuthorities?.[gate]?.includes(authority);
  return !((unit?.unitKind === "passage" || unit?.unitKind === "bridge") && gate === "review"
   && unit.nonDecidingAuthorities?.[gate]?.includes("human"));
 });
 if (decidingAuthorities.length === 0) {
  if (policy.authorities.some((authority) => unit?.unarmedAuthorities?.[gate]?.includes(authority))) return { id: gate, status: "held", reason: "unarmed" };
  return { id: gate, status: "passed", reason: "No deciding authority is required" };
 }
 if (!runStatus) return { id: gate, status: "pending", reason: "Gate has not run" };
 if (policy.authorities.some((authority) => unit?.unarmedAuthorities?.[gate]?.includes(authority))) {
  return { id: gate, status: "held", reason: "unarmed" };
 }
 const current = records.filter((record) => matchesAuthority(record, binding, unit, gate));
 const last = records.filter((record) => record.authority === "human" || (record.decides !== false
  && unit?.nonDecidingAuthorities?.[gate]?.includes(record.authority) !== true)).at(-1);
 const tail = records.at(-1);
 const advisoryStatus = tail !== undefined && tail.authority !== "human" && tail.result === runStatus
  && (tail.decides === false || unit?.nonDecidingAuthorities?.[gate]?.includes(tail.authority) === true);
 const staleStatus = last !== undefined && last.result === runStatus && !matchesAuthority(last, binding, unit, gate);
 if (runStatus === "fail" && !staleStatus && !advisoryStatus) return { id: gate, status: "failed", reason: "Persisted gate failed" };
 if (runStatus === "env_blocked" && !staleStatus && !advisoryStatus) return { id: gate, status: "held", reason: "Gate instrument unavailable" };
 if (!records.length) return { id: gate, status: "held", reason: "Gate evidence is missing" };
 if (!current.some((record) => decidingAuthorities.includes(record.authority))
  && records.some((record) => decidingAuthorities.includes(record.authority))) return { id: gate, status: "stale", reason: "Evidence does not match current bindings" };
 for (const authority of decidingAuthorities) {
  const candidates = current.filter((record) => record.authority === authority && nonempty(record.evidenceId));
  if (authority === "human") {
   const minimum = policy.minimumHumanApprovals;
   if (!Number.isSafeInteger(minimum) || !minimum || minimum < 1 || !nonempty(policy.humanStageId)) return { id: gate, status: "held", reason: "Human approval threshold or stage unavailable" };
   const context = input.humanAuthority;
   const reviews = context?.reviews.filter((r) => r.station === station && r.unitId === unitId && r.gate === gate) ?? [];
   const review = reviews.length === 1 ? reviews[0] : undefined;
   const humanBinding = unit?.authorityBindings?.[gate]?.human ?? binding;
   if (!context || !review || !humanPolicyMatches(review.binding, policy.humanStageId, humanBinding)
    || !nonempty(context.production.id) || !Number.isSafeInteger(context.production.revision)
    || context.production.revision < 0 || review.productionId !== context.production.id
    || !Number.isSafeInteger(review.productionRevision) || review.productionRevision < 0
    || review.productionRevision > context.production.revision || review.binding.ownerId !== context.production.ownerId
    || !nonempty(review.reviewVersion) || review.reviewVersion !== review.currentReviewVersion
    || (context.production.humanReview?.stageId === policy.humanStageId
     && (!humanPolicyMatches(context.production.humanReview, policy.humanStageId, humanBinding)
      || context.production.humanReview.ownerId !== review.binding.ownerId
      || context.production.humanReview.policyVersion !== review.binding.policyVersion
      || context.production.humanReview.eligibleReviewers.length !== review.binding.eligibleReviewers.length
      || context.production.humanReview.eligibleReviewers.some((id) => !review.binding.eligibleReviewers.includes(id))))) {
    return { id: gate, status: "waiting_human", reason: "Current human review policy or version unavailable or stale" };
   }
   const eligible = candidates.filter((r) => r.instrumentAvailable && r.policyVersion === review.binding.policyVersion
    && r.productionId === review.productionId && r.productionRevision === review.productionRevision
    && r.reviewVersion === review.reviewVersion && nonempty(r.reviewerId) && review.binding.eligibleReviewers.includes(r.reviewerId));
   if (eligible.some((r) => r.result === "fail")) return { id: gate, status: "failed", reason: "Human review rejected" };
   if (new Set(eligible.filter((r) => r.result === "pass").map((r) => r.reviewerId)).size < minimum) return { id: gate, status: "waiting_human", reason: "Required eligible human approvals missing" };
  } else {
   const deciding = candidates.filter((record) => record.decides !== false);
   if (deciding.some((r) => r.instrumentAvailable && r.result === "fail")) return { id: gate, status: "failed", reason: `${authority} evidence failed` };
   const requiredGroups = authority === "instrument" ? unit?.decidingInstrumentGroups?.[gate] : undefined;
   const missingGroup = requiredGroups?.find((cost) => !deciding.some((item) => (item.cost ?? "free") === cost && item.instrumentAvailable && item.result === "pass"));
   if (missingGroup !== undefined) {
    const stale = records.some((item) => item.authority === "instrument" && (item.cost ?? "free") === missingGroup
     && !matchesAuthority(item, binding, unit, gate));
    return { id: gate, status: stale ? "stale" : "held", reason: stale ? "Evidence does not match current bindings" : "instrument evidence or instrument unavailable" };
   }
   if (!deciding.some((r) => r.instrumentAvailable && r.result === "pass")) {
    const stale = records.some((record) => record.authority === authority && record.decides !== false
     && !matchesAuthority(record, binding, unit, gate));
    return {
     id: gate, status: stale ? "stale" : candidates.length ? "held" : authority === "agent" ? "waiting_agent" : "held",
     reason: stale ? "Evidence does not match current bindings" : `${authority} evidence or instrument unavailable`
    };
   }
  }
 }
 return { id: gate, status: "passed", reason: "All required evidence matches current bindings" };
}

/** One gate under the current inputs. A unit view's gate is this result for the same inputs. */
export function evaluateWorkflowGate(input: WorkflowGraphInput, station: StationSlug, unitId: string, gate: string, binding: WorkflowBinding | undefined, runStatus: RunGateStatus | undefined): GateView {
 const view = gateView(input, station, unitId, gate, binding, runStatus);
 if (!validBinding(binding)) return view;
 const unit = input.units.find((u) => u.station === station && u.unitId === unitId);
 const policy = input.policies.find((p) => p.station === station && p.unitKind === unit?.unitKind && p.gate === gate);
 const review = input.humanAuthority?.reviews.find((item) => item.station === station && item.unitId === unitId && item.gate === gate);
 const records = input.evidence.filter((item) => item.station === station && item.unitId === unitId && item.gate === gate
  && matchesAuthority(item, binding, unit, gate) && item.instrumentAvailable
  && item.result === "pass" && item.decides !== false && nonempty(item.evidenceId) && policy?.authorities.includes(item.authority)
  && (item.authority !== "human" || (!!review && item.productionId === review.productionId
   && item.productionRevision === review.productionRevision && item.reviewVersion === review.reviewVersion
   && item.policyVersion === review.binding.policyVersion && nonempty(item.reviewerId)
   && review.binding.eligibleReviewers.includes(item.reviewerId))));
 const dated = records.filter((item) => typeof item.recordedAt === "string"
  && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(item.recordedAt)
  && Number.isFinite(Date.parse(item.recordedAt)));
 const recordedAt = view.status === "passed" && records.length > 0 && dated.length === records.length
  ? dated.map((item) => item.recordedAt!).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1) : undefined;
 return { ...view, binding: { ...binding }, ...(recordedAt ? { recordedAt } : {}) };
}

const priority: readonly WorkflowStatus[] = ["failed", "stale", "held", "cancelled", "waiting_human", "waiting_provider", "waiting_agent", "running", "pending", "passed"];
function combined(statuses: readonly WorkflowStatus[]): WorkflowStatus {
 return priority.find((status) => statuses.includes(status)) ?? "pending";
}

/** Project persisted run state plus independently persisted bindings and evidence into a fail-closed view. */
export function evaluateWorkflowGraph(input: WorkflowGraphInput): WorkflowGraphView {
 const { pipeline, run } = input;
 if (!nonempty(input.productionId) || (input.humanAuthority && input.humanAuthority.production.id !== input.productionId)) throw new Error("Workflow production identity mismatch");
 if (pipeline.id !== run.pipelineId || pipeline.stations.length !== ORDERED_STATION_SLUGS.length
  || run.stations.length !== ORDERED_STATION_SLUGS.length
  || ORDERED_STATION_SLUGS.some((slug, index) => pipeline.stations[index]?.slug !== slug || run.stations[index]?.slug !== slug)) {
  throw new Error("Run and factory stations do not match the ordered workflow");
 }
 if (!unique(input.units.map((u) => `${u.station}\0${u.unitId}`)) || !unique(input.policies.map((p) => JSON.stringify([p.station, p.unitKind ?? null, p.gate])))) throw new Error("Duplicate workflow unit or gate policy");
 const stations: StationView[] = [];
 for (let index = 0; index < pipeline.stations.length; index++) {
  const spec = pipeline.stations[index]!;
  const state = run.stations[index]!;
  if (!unique(state.units.map((u) => u.id)) || !unique(spec.gates) || spec.gates.length === 0) throw new Error(`Invalid unit or gate declarations for ${spec.slug}`);
  const unitIds = new Set(state.units.map((u) => u.id));
  const declared = new Set(state.units.flatMap((u) => [...u.requiredGates]));
  const missingGates = spec.gates.filter((gate) => !declared.has(gate));
  const views = new Map<string, UnitView>();
  const visiting = new Set<string>();
  const evaluateUnit = (id: string): UnitView => {
   const cached = views.get(id); if (cached) return cached;
   const record = state.units.find((unit) => unit.id === id)!;
   const current = input.units.find((unit) => unit.station === spec.slug && unit.unitId === id);
   if (visiting.has(id)) throw new Error(`Cyclic unit dependencies in ${spec.slug}`);
   visiting.add(id);
   if (current && (!unique(current.dependsOn) || current.dependsOn.some((dependency) => !unitIds.has(dependency)))) throw new Error(`Invalid unit dependencies for ${id}`);
   if (!unique(record.requiredGates)) throw new Error(`Duplicate gate for ${id}`);
   const gates = record.requiredGates.map((gate) => evaluateWorkflowGate(input, spec.slug, id, gate, current?.bindings[gate], record.gates[gate]?.status));
   const dependencies = (current?.dependsOn ?? []).map(evaluateUnit);
   const gateStatus = gates.length ? combined(gates.map((gate) => gate.status)) : "held";
   const hasProgress = Object.keys(record.gates).length > 0 || record.beats.length > 0;
   let status: WorkflowStatus = !current ? "held" : gateStatus === "passed" ? current.status : gateStatus === "pending" && current.status !== "passed" ? current.status : gateStatus === "pending" ? "held" : gateStatus;
   let reason = !current ? "Current unit bindings unavailable" : gates.length === 0 ? "Unit declares no gates" : "Current gate evaluation";
   if (status === "passed" && (record.outputs.length === 0 || record.outputs.some((output) => !nonempty(output))
    || record.beats.map((beat) => beat.kind).join(",") !== "make,challenge,resolve")) {
    status = "held"; reason = "Persisted unit outputs or pass loop are incomplete";
   }
   if (dependencies.some((dependency) => dependency.status !== "passed")) {
    status = hasProgress ? "stale" : "pending"; reason = "A prerequisite unit has not passed with current evidence";
   }
   if (index > 0 && stations[index - 1]?.status !== "passed") {
    status = hasProgress ? "stale" : "pending"; reason = "Previous station has not passed with current evidence";
   }
   const view: UnitView = { id, status, gates, reason }; views.set(id, view); visiting.delete(id); return view;
  };
  const units = state.units.map((unit) => evaluateUnit(unit.id));
  let status: WorkflowStatus = missingGates.length || !units.length ? "held" : combined(units.map((unit) => unit.status));
  if (status === "passed" && (state.status !== "locked" || !nonempty(state.lockedAt))) status = "held";
  stations.push({ id: spec.slug, label: spec.label, lockedArtifact: spec.lockedArtifact, status, units, missingGates });
 }
 return { productionId: input.productionId, runId: run.id, pipelineId: pipeline.id, stations, status: combined(stations.map((station) => station.status)) };
}
