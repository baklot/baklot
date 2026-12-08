/**
 * The studio evaluation (Phase C3 and C4 slice S3). It joins the binding state, the persisted run and the human authority
 * and evidence into one workflow graph view, through the shared evaluator in `workflow-graph.ts`.
 *
 * Pure: it reads its inputs and calls no storage, clock or network. Shot approvals and accepted takes resolve in bounded
 * passes: a stitched segment's still reads the previous segment's accepted take, while a take reads its approved still.
 * Each pass judges approvals, then accepted takes; at most one additional passage link settles per pass.
 * The cut's locked qualifier is resolved after the shot qualifiers.
 * A gate whose binding is unavailable only because a qualified input is, or whose candidate is stale, is in its unit's
 * `waiting` map and is pending. It is never enqueued (L20).
 */
import type { ControlMedium, EngineGate } from "../../../../core/src/studio/common.ts";
import type { StudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import type { BacklotRunState, UnitRunState } from "../../run.ts";
import type { PipelineSpec } from "../../schema.ts";
import {
 AUDIO_UNIT,
 CUT_UNIT,
 UNIT_KIND_STATION,
 shotUnit,
 studioMissingJoinUnits,
 studioPassageResolve,
 studioPassageSegments,
 bridgeUnit,
 studioDigest,
 studioUnitOf,
 type StudioBindingState,
 type StudioQualifiedEntry,
 type StudioQualifiedTable,
 type StudioQualifier,
 type StudioRunValue,
 type StudioUnitRef,
} from "./contract.ts";
import { studioArtifactCurrency, studioDecisionBinding, studioEvidenceNodes, studioGateBinding } from "./graph.ts";
import type { StudioEvidenceNode } from "./dependency-graph.ts";
import { studioAuthorityDecides, studioAuthorityUnarmed, studioInstrumentCost, studioSubjectMedia, type StudioConfirmedChecks, type StudioJudgeCatalogOffer } from "./control-standing.ts";
import { STUDIO_INSTRUMENTS } from "./instruments/index.ts";
import type { StudioHumanAuthority } from "./review.ts";
import { HUMAN_CURRENCY_KEYS } from "./human-currency.ts";
import {
 evaluateWorkflowGraph,
 type GatePolicy,
 type WorkflowBinding,
 type WorkflowGraphInput,
 type WorkflowGraphView,
 type WorkflowStatus,
 type WorkflowUnitInput,
 type WorkflowEvidence,
} from "../workflow-graph.ts";

/** The candidate of one shot: the revision with the highest canonical numeric `n`, or why there is none (L19). */
export type StudioCandidate =
 | { readonly ok: true; readonly artifactId: string; readonly digest: string; readonly current: boolean; readonly reasons: readonly string[] }
 | { readonly ok: false; readonly reasons: readonly string[] };

/** One unit of the run as the evaluation sees it: its bindings, the reasons its unavailable gates are unavailable, and its waits. */
export interface StudioUnitEvaluation {
 readonly unit: StudioUnitRef;
 readonly bindings: Readonly<Record<string, WorkflowBinding>>;
 readonly authorityBindings: Readonly<Record<string, Partial<Record<"instrument" | "agent" | "human", WorkflowBinding>>>>;
 readonly instrumentBindings: Readonly<Record<string, Partial<Record<"free" | "judged", WorkflowBinding>>>>;
 readonly unavailable: Readonly<Record<string, readonly string[]>>;
 readonly waiting: Readonly<Record<string, string>>;
}

export interface StudioEvaluation {
 readonly qualified: StudioQualifiedTable;
 /** The candidate still and take of each shot unit, keyed by unit id, judged under the final qualified table. */
 readonly candidates: Readonly<Record<string, { readonly still: StudioCandidate; readonly take: StudioCandidate }>>;
 readonly units: readonly StudioUnitEvaluation[];
 readonly graph: WorkflowGraphView;
}

export interface EvaluateStudioInput {
 readonly state: StudioBindingState;
 /** The persisted run value: its run, and the instrument and agent evidence it holds (StudioRunValue.evidence). */
 readonly run: StudioRunValue;
 /** The human reviews and human evidence of studioHumanAuthority. Workflow evidence is the run's plus this human evidence. */
 readonly human: StudioHumanAuthority;
 readonly policy: StudioPolicySnapshot;
 readonly pipeline: PipelineSpec;
 readonly productionId: string;
 readonly confirmed: StudioConfirmedChecks;
 readonly catalog?: readonly StudioJudgeCatalogOffer[];
 readonly mediaOf?: (state: StudioBindingState, unit: StudioUnitRef, node: StudioEvidenceNode) => readonly ControlMedium[] | null;
}

/** A canonical number: decimal from 1, with no leading zero. Any other `n` makes a candidate unavailable (L19). */
const CANONICAL_N = /^[1-9][0-9]*$/;
/** A qualified selector's reason, as the binding reads it: `<selector>@<qualifier>: <reason>`. */
const UPSTREAM_REASON = /^([^\s:]+@(approved|accepted|locked)): /;

const unresolved = (reason: string): StudioQualifiedEntry => ({ unavailable: reason });

/** Every studio unit of the run, in run order. A unit with no studio id is not evaluated. */
function unitRefsOf(run: BacklotRunState): StudioUnitRef[] {
 const refs: StudioUnitRef[] = [];
 for (const station of run.stations) {
  for (const unit of station.units) {
   const ref = studioUnitOf(unit.id);
   if (ref !== null) refs.push(ref);
  }
 }
 return refs;
}

/** The unit of the run with this id, if the run holds one. */
function runUnitOf(run: BacklotRunState, unitId: string) {
 for (const station of run.stations) {
  const unit = station.units.find((item) => item.id === unitId);
  if (unit !== undefined) return unit;
 }
 return undefined;
}

/** The status a gate has in a graph view. A gate the view does not list is pending. */
function gateStatusIn(view: WorkflowGraphView, unitId: string, gate: string): WorkflowStatus {
 for (const station of view.stations) {
  const unit = station.units.find((item) => item.id === unitId);
  if (unit !== undefined) return unit.gates.find((item) => item.id === gate)?.status ?? "pending";
 }
 return "pending";
}

/**
 * The candidate of a shot for one type (L19): the current revision with the highest numeric `n`. A non-canonical `n` on
 * any revision of the type makes the candidate unavailable, because an order over such ids cannot be trusted. Currency is
 * read from the state as given, so a take's currency reads the `@approved` entries the state's table holds.
 */
export function studioCandidate(state: StudioBindingState, type: "shot-still" | "take", shotId: string): StudioCandidate {
 const prefix = `${type}/${shotId}/`;
 const found = [...state.artifacts.values()]
  .filter((artifact) => artifact.type === type && artifact.artifactId.startsWith(prefix))
  .map((artifact) => ({ artifactId: artifact.artifactId, digest: artifact.digest, n: artifact.artifactId.slice(prefix.length) }));
 if (found.length === 0) return { ok: false, reasons: [`no ${type} of ${shotId} exists`] };
 const nonCanonical = found.filter((entry) => !CANONICAL_N.test(entry.n));
 if (nonCanonical.length > 0) return { ok: false, reasons: nonCanonical.map((entry) => `${entry.artifactId} has a non-canonical n`) };
 const best = found.reduce((top, entry) => (Number(entry.n) > Number(top.n) ? entry : top));
 const currency = studioArtifactCurrency(state, best.artifactId);
 return { ok: true, artifactId: best.artifactId, digest: best.digest, current: currency.current, reasons: currency.reasons };
}

/**
 * The gate policies of every gate record, each with its unit kind (L41). `studioGatePolicies` in controller.ts reads one
 * station and unit kind; this keeps every record, so two unit kinds that share a gate name stay apart.
 */
export function studioUnitPolicies(policy: StudioPolicySnapshot): GatePolicy[] {
 return policy.gates.map((record) => {
  const joinReview = record.station === "produce" && record.gate === "review" && (record.unitKind === "passage" || record.unitKind === "bridge");
  return {
   gate: record.gate,
   station: record.station,
   unitKind: record.unitKind,
   authorities: joinReview && !record.authorities.includes("human") ? [...record.authorities, "human"] : [...record.authorities],
   ...(joinReview && !record.authorities.includes("human") ? { minimumHumanApprovals: 1, humanStageId: "take" }
    : {
     ...(record.minimumHumanApprovals !== undefined ? { minimumHumanApprovals: record.minimumHumanApprovals } : {}),
     ...(record.humanStage !== undefined ? { humanStageId: record.humanStage } : {})
    }),
  };
 });
}

/** The qualified table of the three strata: one map per qualifier, keyed by unit id. */
function tableOf(
 approved: ReadonlyMap<string, StudioQualifiedEntry>,
 accepted: ReadonlyMap<string, StudioQualifiedEntry>,
 locked: ReadonlyMap<string, StudioQualifiedEntry>,
): StudioQualifiedTable {
 return new Map<StudioQualifier, ReadonlyMap<string, StudioQualifiedEntry>>([
  ["approved", approved],
  ["accepted", accepted],
  ["locked", locked],
 ]);
}

/**
 * The qualifier of one shot (L20): its candidate, when every gate the qualifier names is passed on the view and the
 * candidate is current. A candidate that is not current is recorded in `stale`, which the waits read.
 */
function resolveShot(
 state: StudioBindingState,
 unitId: string,
 qualifier: "approved" | "accepted",
 view: WorkflowGraphView,
 stale: Map<string, string>,
): StudioQualifiedEntry {
 const candidate = studioCandidate(state, qualifier === "approved" ? "shot-still" : "take", unitId.slice("shot/".length));
 stale.delete(`${qualifier}|${unitId}`);
 if (!candidate.ok) return unresolved(`@${qualifier} for ${unitId}: ${candidate.reasons.join("; ")}`);
 if (!candidate.current) {
  stale.set(`${qualifier}|${unitId}`, candidate.artifactId);
  return unresolved(`@${qualifier} for ${unitId}: candidate_stale: ${candidate.artifactId}`);
 }
 const gates = qualifier === "approved" ? ["still"] : ["still", "technical", "review"];
 for (const gate of gates) {
  const status = gateStatusIn(view, unitId, gate);
  if (status !== "passed") return unresolved(`@${qualifier} for ${unitId}: ${gate} is ${status}, not passed`);
 }
 return { artifactId: candidate.artifactId, digest: candidate.digest };
}

/** The edit decision under `@locked` (L20): current, and only once `cut_lock` is passed on the view. */
function resolveLocked(state: StudioBindingState, run: BacklotRunState, view: WorkflowGraphView): StudioQualifiedEntry {
 const unit = CUT_UNIT.id;
 if (runUnitOf(run, unit) === undefined) return unresolved(`@locked for ${unit}: the run holds no ${unit} unit`);
 const decision = state.artifacts.get("edit-decision");
 if (decision === undefined) return unresolved(`@locked for ${unit}: no current edit-decision`);
 const status = gateStatusIn(view, unit, "cut_lock");
 if (status !== "passed") return unresolved(`@locked for ${unit}: cut_lock is ${status}, not passed`);
 return { artifactId: decision.artifactId, digest: decision.digest };
}

/**
 * The human evidence under the live gate bindings (phase C2 L23, decision 1). A human decision is current on the four
 * digests that judge the bytes and their inputs. Where a person's evidence carries those four and they equal the gate's
 * live binding, the evidence takes the live release digests, so an engine release that changes only instruments does not
 * make a person decide again. Evidence whose four digests differ is left as recorded, and reads stale.
 */
function humanEvidenceAgainstLive(state: StudioBindingState, evidence: readonly WorkflowEvidence[]): WorkflowEvidence[] {
 const live = new Map<string, WorkflowBinding | null>();
 return evidence.map((item) => {
  if (item.authority !== "human") return item;
  const key = `${item.unitId}|${item.gate}`;
  if (!live.has(key)) {
   const ref = studioUnitOf(item.unitId);
   const result = ref === null ? null : studioGateBinding(state, ref, item.gate as EngineGate);
   live.set(key, result !== null && result.ok ? result.binding : null);
  }
  const bound = live.get(key);
  if (!bound || !HUMAN_CURRENCY_KEYS.every((digest) => bound[digest] === item.binding[digest])) return item;
  return { ...item, binding: { ...item.binding, controlDigest: bound.controlDigest, implementationDigest: bound.implementationDigest } };
 });
}

/** The binding of each gate of a unit under the state, and the reasons each gate's binding is unavailable. */
function bindingsOf(state: StudioBindingState, ref: StudioUnitRef, gates: readonly string[]) {
 const bindings: Record<string, WorkflowBinding> = {};
 const unavailable: Record<string, readonly string[]> = {};
 for (const gate of gates) {
  const result = studioGateBinding(state, ref, gate as EngineGate);
  if (result.ok) bindings[gate] = result.binding;
  else unavailable[gate] = [...result.reasons];
 }
 return { bindings, unavailable };
}

/**
 * The wait of each gate whose binding is unavailable only through a qualifier (L20). A gate reads `candidate_stale` when
 * the qualifier's candidate is stale, and `upstream_not_passed` otherwise. A gate with any other unavailable reason waits
 * on nothing: it is held, and the reason stays in `unavailable`.
 */
function waitsOf(ref: StudioUnitRef, unavailable: Readonly<Record<string, readonly string[]>>, stale: ReadonlyMap<string, string>): Record<string, string> {
 const waiting: Record<string, string> = {};
 for (const [gate, reasons] of Object.entries(unavailable)) {
  const matches = reasons.map((reason) => UPSTREAM_REASON.exec(reason));
  const first = matches[0];
  if (first === null || first === undefined || matches.some((match) => match === null)) continue;
  const artifactId = stale.get(`${first[2]}|${ref.id}`);
  waiting[gate] = artifactId === undefined ? `upstream_not_passed: ${first[1]}` : `candidate_stale: ${artifactId}`;
 }
 return waiting;
}

/** The audio media a unit resolves to (03 section 1.2): the voice, score and sound artifacts of the production. */
const AUDIO_MEDIA_TYPES: readonly string[] = ["voice-take", "score-take", "sound", "recording"];

/** The shot ids a passage unit joins, in order. Null when nothing names the passage. */
function passageSegments(state: StudioBindingState, unit: StudioUnitRef): readonly string[] | null {
 const id = unit.params["id"];
 return id === undefined ? null : studioPassageSegments(state, id);
}

/**
 * What a passage or bridge unit waits for (L-IJ 3.3): a passage on the shot unit of each segment, and on the bridge unit of each
 * join of a bridged passage; a bridge on the shot units either side of it. Every other unit depends on nothing here.
 */
function joinDependencies(ref: StudioUnitRef, state: StudioBindingState): string[] {
 if (ref.kind === "bridge") return [shotUnit(ref.params["from"] ?? "").id, shotUnit(ref.params["to"] ?? "").id];
 if (ref.kind !== "passage") return [];
 const segments = passageSegments(state, ref) ?? [];
 const planned = state.plan.ok ? state.plan.plan.passages.find((passage) => passage.id === ref.params["id"]) : undefined;
 const bridges = planned?.construction === "bridged" ? segments.slice(1).map((to, index) => bridgeUnit(segments[index]!, to).id) : [];
 return [...segments.map((shotId) => shotUnit(shotId).id), ...bridges];
}

/**
 * The outputs a unit resolves to under the live state (L35): the plan, board and animatic digests for intent, the accepted
 * take for a shot, the current edit decision for cut, and the sorted audio media for audio. Null when an input does not
 * resolve, so the unit cannot resolve.
 */
export function liveResolveOutputs(unit: StudioUnitRef, state: StudioBindingState): readonly string[] | null {
 switch (unit.kind) {
  case "intent": {
   // A sound-only production has no board: its intent is the plan and the listening rough (the animatic artifact).
   const ids = (state.medium ?? "picture") === "audio" ? ["production-plan", "animatic"] : ["production-plan", "board", "animatic"];
   const digests = ids.map((artifactId) => state.artifacts.get(artifactId)?.digest);
   return digests.every((digest): digest is string => digest !== undefined) ? digests : null;
  }
  case "shot":
  case "cut": {
   const entry = state.qualified?.get(unit.kind === "shot" ? "accepted" : "locked")?.get(unit.id);
   return entry !== undefined && "digest" in entry ? [entry.digest] : null;
  }
  case "passage": {
   // The passage document's revision and the accepted take of each segment in segment order; null until every segment has one (L-IJ 3.3).
   const resolved = studioPassageResolve(state, unit.params["id"] ?? "");
   return resolved === null ? null : [resolved.digest];
  }
  case "bridge": {
   // The bridge's accepted take. No qualifier resolves one while the bridge check is unarmed, so a bridge never resolves in this build.
   const entry = state.qualified?.get("accepted")?.get(unit.id);
   return entry !== undefined && "digest" in entry ? [entry.digest] : null;
  }
  case "audio": {
   const media = [...state.artifacts.values()]
    .filter((artifact) => AUDIO_MEDIA_TYPES.includes(artifact.type))
    .sort((a, b) => (a.artifactId < b.artifactId ? -1 : a.artifactId > b.artifactId ? 1 : 0))
    .map((artifact) => ({ artifactId: artifact.artifactId, digest: artifact.digest }));
   return [studioDigest(media)];
  }
  default:
   return null;
 }
}

/** A unit's input status (L34, L35): passed only while its pass loop is complete and its outputs are the live resolve. */
function resolvedStatus(runUnit: UnitRunState | undefined, ref: StudioUnitRef, state: StudioBindingState): "passed" | "pending" {
 if (runUnit === undefined || runUnit.beats.map((beat) => beat.kind).join(",") !== "make,challenge,resolve") return "pending";
 const live = liveResolveOutputs(ref, state);
 const resolved = live !== null && live.length === runUnit.outputs.length && live.every((digest, index) => digest === runUnit.outputs[index]);
 return resolved ? "passed" : "pending";
}

/**
 * The units the graph is judged over, under the state's qualified table. The cut unit depends on every shot unit and on
 * audio (03 section 1.2), and only on the units the run holds.
 */
/** The reason each gate of the cut unit is held on while a prerequisite has not passed (S8 decisions 3 and 5). */
type CutHolds = Readonly<Record<string, string>>;

function workflowUnits(run: BacklotRunState, state: StudioBindingState, stale: ReadonlyMap<string, string>, holds: CutHolds, input: EvaluateStudioInput): { units: WorkflowUnitInput[]; evaluations: StudioUnitEvaluation[] } {
 const refs = unitRefsOf(run);
 const cutDependencies = refs.filter((ref) => ref.kind === "shot" || ref.kind === "passage" || ref.kind === "bridge" || ref.id === AUDIO_UNIT.id).map((ref) => ref.id);
 const units: WorkflowUnitInput[] = [];
 const evaluations: StudioUnitEvaluation[] = [];
 for (const ref of refs) {
  const runUnit = runUnitOf(run, ref.id);
  const gates = runUnit?.requiredGates ?? [];
  const { bindings: bound, unavailable: unavailableBound } = bindingsOf(graphStateOf(state), ref, gates);
  const heldGates: CutHolds = ref.kind === CUT_UNIT.kind ? holds : {};
  const bindings = Object.fromEntries(Object.entries(bound).filter(([gate]) => !Object.hasOwn(heldGates, gate)));
  const unavailable: Record<string, readonly string[]> = { ...unavailableBound };
  for (const [gate, reason] of Object.entries(heldGates)) unavailable[gate] = [reason];
  const waiting = waitsOf(ref, unavailable, stale);
  for (const [gate, reason] of Object.entries(heldGates)) waiting[gate] = reason;
  const authorityBindings: Record<string, Partial<Record<"instrument" | "agent" | "human", WorkflowBinding>>> = {};
  for (const gate of Object.keys(bindings)) {
   const perAuthority: Partial<Record<"instrument" | "agent" | "human", WorkflowBinding>> = {};
   for (const authority of ["instrument", "agent", "human"] as const) {
    const result = authority === "human" && ref.kind === "cut" && gate === "cut_lock"
     ? studioDecisionBinding(graphStateOf(state), "cut", { kind: "production" })
     : authority === "human" && ref.kind === "deliver" && gate === "package"
      ? studioDecisionBinding(graphStateOf(state), "package", { kind: "production" })
      : studioGateBinding(graphStateOf(state), ref, gate as EngineGate, authority);
    if (result.ok) perAuthority[authority] = result.binding;
   }
   authorityBindings[gate] = perAuthority;
  }
  const nonDecidingAuthorities: Record<string, ("instrument" | "agent" | "human")[]> = {};
  const unarmedAuthorities: Record<string, ("instrument" | "agent")[]> = {};
  const instrumentBindings: Record<string, Partial<Record<"free" | "judged", WorkflowBinding>>> = {};
  const decidingInstrumentGroups: Record<string, ("free" | "judged")[]> = {};
  const nodes = studioEvidenceNodes(graphStateOf(state));
  const brief = state.artifacts.get("brief")?.content;
  const form = brief !== null && brief !== undefined && typeof brief === "object" && !Array.isArray(brief) ? brief.form : null;
  for (const gate of gates) {
   for (const authority of ["instrument", "agent"] as const) {
    const matching = nodes.filter((node) => node.unitKind === ref.kind && node.gate === gate && node.authority === authority
     && (typeof form !== "string" || node.requiredFor === undefined || (node.requiredFor as readonly string[]).includes(form)));
    const standing = {
     nodes: matching, release: state.release, confirmed: input.confirmed,
     catalog: input.catalog ?? [], mediaOf: (node: StudioEvidenceNode) => input.mediaOf === undefined ? studioSubjectMedia({ state, unit: ref, node }) : input.mediaOf(state, ref, node), registry: STUDIO_INSTRUMENTS()
    };
    if (authority === "instrument") {
     for (const cost of ["free", "judged"] as const) {
      const all = nodes.filter((node) => node.unitKind === ref.kind && node.gate === gate && node.authority === "instrument"
       && studioInstrumentCost({ node, state, unit: ref, release: state.release, registry: STUDIO_INSTRUMENTS() }) === cost);
      if (all.length === 0) continue;
      const result = studioGateBinding(graphStateOf(state), ref, gate as EngineGate, "instrument", { cost, instruments: all.map((node) => node.instrument) });
      if (result.ok) (instrumentBindings[gate] ??= {})[cost] = result.binding;
      const applicable = matching.filter((node) => all.includes(node));
      if (applicable.length > 0 && studioAuthorityDecides({ ...standing, nodes: applicable })) (decidingInstrumentGroups[gate] ??= []).push(cost);
     }
    }
    if (studioAuthorityUnarmed(standing)) (unarmedAuthorities[gate] ??= []).push(authority);
    const decides = studioAuthorityDecides(standing);
    if (!decides) (nonDecidingAuthorities[gate] ??= []).push(authority);
    if (authority === "agent" && matching.length > 0 && decides && gate === "review"
     && (ref.kind === "passage" || ref.kind === "bridge")) (nonDecidingAuthorities[gate] ??= []).push("human");
   }
  }
  evaluations.push({ unit: ref, bindings, authorityBindings, instrumentBindings, unavailable, waiting });
  units.push({
   station: UNIT_KIND_STATION[ref.kind],
   unitId: ref.id,
   dependsOn: ref.kind === CUT_UNIT.kind ? cutDependencies : joinDependencies(ref, state),
   bindings,
   authorityBindings,
   instrumentBindings,
   decidingInstrumentGroups,
   status: resolvedStatus(runUnit, ref, state),
   unitKind: ref.kind,
   ...(Object.keys(nonDecidingAuthorities).length === 0 ? {} : { nonDecidingAuthorities }),
   ...(Object.keys(unarmedAuthorities).length === 0 ? {} : { unarmedAuthorities }),
   ...(Object.keys(waiting).length > 0 ? { waiting } : {}),
  });
 }
 return { units, evaluations };
}

/**
 * The run a gate view reads, with a read-time status for each human-only gate that a person has decided (L98). A gate whose
 * policy lists exactly the human authority, and that the run holds no entry for, reads `pass` with "Human decisions
 * recorded" once a human evidence record names its station, unit and gate. The run value is not changed and nothing is
 * written. The entry is not the verdict: the human path of the shared evaluator decides it, so an approval passes on the live
 * binding, a reject reads failed, and a decision on an older binding reads stale. Outbox-v2 writes the same entry at wake
 * (controller-wake-v2.ts:41). A gate that also lists an instrument gets no entry here: its instrument runs it.
 */
export function withHumanGateRunStatus(run: BacklotRunState, policies: readonly GatePolicy[], humanEvidence: readonly WorkflowEvidence[]): BacklotRunState {
 const humanOnly = policies.filter((policy) => policy.authorities.includes("human")
  && (policy.authorities.length === 1 || (policy.gate === "review" && (policy.unitKind === "passage" || policy.unitKind === "bridge"))));
 const decided = new Set(humanEvidence.map((item) => `${item.station}\0${item.unitId}\0${item.gate}`));
 if (humanOnly.length === 0 || decided.size === 0) return run;
 let changed = false;
 const stations = run.stations.map((station) => ({
  ...station,
  units: station.units.map((unit) => {
   const ref = studioUnitOf(unit.id);
   if (ref === null) return unit;
   const gates = humanOnly
    .filter((policy) => policy.station === station.slug && policy.unitKind === ref.kind && unit.requiredGates.includes(policy.gate)
     && !Object.hasOwn(unit.gates, policy.gate) && decided.has(`${station.slug}\0${unit.id}\0${policy.gate}`))
    .map((policy) => policy.gate);
   if (gates.length === 0) return unit;
   changed = true;
   const entries = Object.fromEntries(gates.map((gate) => [gate, { status: "pass" as const, detail: "Human decisions recorded" }]));
   return { ...unit, gates: { ...unit.gates, ...entries } };
  }),
 }));
 return changed ? { ...run, stations } : run;
}

/**
 * Evaluates a studio production (L19, L20). Pure. The result holds the qualified table, every unit's bindings, unavailable
 * reasons and waits, and the graph view the shared evaluator gives over the run and the given human authority and evidence.
 *
 * A unit's input status is `passed` only while its pass loop is complete and its outputs are the live resolve (L34, L35).
 * Otherwise it is `pending`: the controller's lock and resolve transitions write the pass loop. A gate's status is the
 * shared evaluator's and is complete in this view.
 */
export function evaluateStudio(input: EvaluateStudioInput): StudioEvaluation {
 const { state, policy, pipeline, productionId, human } = input;
 const run = input.run.run;
 const gatePolicies = studioUnitPolicies(policy);
 const graphRun = withHumanGateRunStatus(run, gatePolicies, human.evidence);
 const shots = unitRefsOf(run).filter((ref) => ref.kind === "shot").map((ref) => ref.id);
 const stale = new Map<string, string>();
 const approved = new Map<string, StudioQualifiedEntry>();
 const accepted = new Map<string, StudioQualifiedEntry>();
 const locked = new Map<string, StudioQualifiedEntry>();

 const judge = (table: StudioQualifiedTable, holds: CutHolds = {}): WorkflowGraphView => {
  const { units } = workflowUnits(run, { ...state, qualified: table }, stale, holds, input);
  const graphInput: WorkflowGraphInput = {
   productionId,
   pipeline,
   run: graphRun,
   units,
   evidence: [...input.run.evidence, ...humanEvidenceAgainstLive({ ...state, qualified: table }, human.evidence)],
   policies: gatePolicies,
   humanAuthority: human.humanAuthority,
  };
  return evaluateWorkflowGraph(graphInput);
 };
 const stateOver = (): StudioBindingState => ({ ...state, qualified: tableOf(approved, accepted, locked) });

 // Seed approvals with no accepted takes, then propagate accepted predecessors through stitched passages.
 let viewApproved = judge(tableOf(approved, accepted, locked));
 for (const unitId of shots) approved.set(unitId, resolveShot(stateOver(), unitId, "approved", viewApproved, stale));
 for (let pass = 0; pass <= shots.length; pass++) {
  const beforeApproved = studioDigest([...approved]);
  const beforeAccepted = studioDigest([...accepted]);
  const viewAccepted = judge(tableOf(approved, accepted, locked));
  for (const unitId of shots) accepted.set(unitId, resolveShot(stateOver(), unitId, "accepted", viewAccepted, stale));
  viewApproved = judge(tableOf(approved, accepted, locked));
  for (const unitId of shots) approved.set(unitId, resolveShot(stateOver(), unitId, "approved", viewApproved, stale));
  if (studioDigest([...approved]) === beforeApproved && studioDigest([...accepted]) === beforeAccepted) break;
 }

 // Stratum 3, locked: cut_lock reads no qualifier, so it is judged over the first two strata alone.
 const cutHold = cutHoldOf(run, judge(tableOf(approved, accepted, locked)), state);
 const lockHolds: CutHolds = cutHold === undefined ? {} : { cut_lock: cutHold };
 // The assembly cuts the picture, so it waits for cut_lock to pass (02 section 5.2): pending, with the upstream reason.
 const cutLock = gateStatusIn(judge(tableOf(approved, accepted, locked), lockHolds), CUT_UNIT.id, "cut_lock");
 const holds: CutHolds = cutLock === "passed" ? lockHolds : { ...lockHolds, assembly: `upstream_not_passed: cut_lock is ${cutLock}` };
 const viewLocked = judge(tableOf(approved, accepted, locked), holds);
 locked.set(CUT_UNIT.id, resolveLocked(state, run, viewLocked));

 const qualified = tableOf(approved, accepted, locked);
 const final: StudioBindingState = { ...state, qualified };
 const candidates: Record<string, { still: StudioCandidate; take: StudioCandidate }> = {};
 for (const unitId of shots) {
  const shotId = unitId.slice("shot/".length);
  candidates[unitId] = { still: studioCandidate(final, "shot-still", shotId), take: studioCandidate(final, "take", shotId) };
 }
 const { evaluations } = workflowUnits(run, final, stale, holds, input);
 return { qualified, candidates, units: evaluations, graph: judge(qualified, holds) };
}

/** The status of a unit in a graph view, or pending when the view holds no such unit. */
function unitStatusIn(view: WorkflowGraphView, unitId: string): WorkflowStatus {
 for (const station of view.stations) {
  const unit = station.units.find((item) => item.id === unitId);
  if (unit !== undefined) return unit.status;
 }
 return "pending";
}

/**
 * The hold on `cut_lock` (S8 decision 3). The cut cuts the shots and the audio, so cut_lock is admitted only once every shot
 * unit and audio have passed on the view. Undefined when they all have; otherwise the reason names each that has not.
 */
function cutHoldOf(run: BacklotRunState, view: WorkflowGraphView, state: StudioBindingState): string | undefined {
 // A run locked before its plan named passages or generated bridges holds no unit for them. The cut still waits on each: a join
 // the plan requires and the run lacks is a join nobody has judged (L-IJ 3.3).
 const missing = studioMissingJoinUnits(state, unitRefsOf(run).map((ref) => ref.id)).map((id) => `${id} has no unit in the run`);
 const pending = unitRefsOf(run)
  .filter((ref) => ref.kind === "shot" || ref.kind === "passage" || ref.kind === "bridge" || ref.id === AUDIO_UNIT.id)
  .flatMap((ref) => {
   const status = unitStatusIn(view, ref.id);
   return status === "passed" ? [] : [`${ref.id} is ${status}`];
  });
 const reasons = [...pending, ...missing];
 return reasons.length === 0 ? undefined : `upstream_not_passed: ${reasons.join("; ")}`;
}

/**
 * The qualified table with each unavailable reason stripped of its `@<q> for <unit>: ` prefix. The graph adds that prefix to
 * every reason it takes from the table (graph.ts), so a state the graph or an input digest reads holds the bare reason.
 */
export function bareQualifiedTable(table: StudioQualifiedTable): StudioQualifiedTable {
 const bare = new Map<StudioQualifier, ReadonlyMap<string, StudioQualifiedEntry>>();
 for (const [qualifier, entries] of table) {
  const stripped = new Map<string, StudioQualifiedEntry>();
  for (const [unit, entry] of entries) {
   stripped.set(unit, "unavailable" in entry ? { unavailable: entry.unavailable.replace(`@${qualifier} for ${unit}: `, "") } : entry);
  }
  bare.set(qualifier, stripped);
 }
 return bare;
}

/**
 * The state as the graph reads it. The qualified table keeps each unavailable entry's reason with its `@<q> for <unit>: `
 * prefix (resolveShot and resolveLocked), which admission reports. The graph adds that same prefix to every reason it takes
 * from the table (graph.ts), so it reads the bare reason and the prefix appears once in a gate's reason.
 */
export function graphStateOf(state: StudioBindingState): StudioBindingState {
 if (state.qualified === undefined) return state;
 return { ...state, qualified: bareQualifiedTable(state.qualified) };
}
