/**
 * The studio loop and gate executor (Phase D slice B6; decisions L50 to L52, as amended by L84, L87 and L98).
 *
 * `advanceStudio` runs passes until one changes nothing (at most STUDIO_LOOP_MAX_PASSES). A pass recompiles the plan,
 * starts intent, finishes stale agent actions, runs the outstanding instrument actions, re-plans when the head is behind,
 * runs every intent instrument gate on its live binding, and then enqueues the agent plan assessment once instrument
 * evidence has passed on that binding. It never claims a live agent action, never writes a human-only gate's run status,
 * and never touches an outbox-v2 production. A second call with nothing changed writes nothing.
 *
 * `runStudioGate` is the executor. It rebuilds the gate binding from the state it loads, runs the instruments only when
 * that equals the action's binding (L52), composes their checks into the outcome (L50), and finishes the action.
 *
 * Pure engine code: it reads no file and imports no provider, gate or assembly package. The registry, the release and the
 * instrument predicates come in through the runtime or the generated release value.
 */
import type { EngineGate, UnitKind } from "../../../../core/src/studio/common.ts";
import type { IsProvenPredicate } from "../../../../core/src/measurability.ts";
import type { CatalogEntry } from "../../../../core/src/provider-catalog-entry.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import { ProductionRepository, StateConflict, hostedActionPath, type Action, type Lease, type Production, type StateDatabase } from "../production-state.ts";
import { loadProviderCatalog } from "../provider-catalog.ts";
import type { WorkflowBinding, WorkflowEvidence } from "../workflow-graph.ts";
import {
 enqueueStudioGateAction,
 finishStudioGateAction,
 isStudioStarted,
 loadStudioBindingState,
 readStudioProductionView,
 recompileStudioPlan,
 replanStudioProduction,
 startStudioIntent,
 StudioControllerRefused,
 type StudioGateFinished,
 type StudioProductionView,
} from "./controller.ts";
import { outstandingStudioActions, readStudioHead, readStudioPlanPointer, studioProduction, type StudioAddress } from "./controller-core.ts";
import {
 INTENT_UNIT,
 studioDigest,
 studioUnitOf,
 type StudioBindingState,
 type StudioGateActionPayload,
 type StudioGateBindingResult,
 type StudioGateOutcome,
 type StudioInstrumentCheck,
 type StudioInstrumentResult,
 type StudioRunValue,
} from "./contract.ts";
import { STUDIO_DEPENDENCY_GRAPH, STUDIO_DEPENDENCY_GRAPH_SHA256, type StudioEvidenceNode, type StudioProductionForm } from "./dependency-graph.ts";
import { isStudioState, STUDIO_GATE_ACTION_FORMAT, STUDIO_GATE_ACTION_KIND } from "./kind.ts";
import { studioArtifactCurrency, studioEvidenceNodes, studioGateBinding } from "./graph.ts";
import { STUDIO_INSTRUMENTS, type StudioInstrumentDeps } from "./instruments/index.ts";
import { readStudioProduction } from "./production.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";

/** The most passes one `advanceStudio` call runs before it refuses (L52, step 7). */
export const STUDIO_LOOP_MAX_PASSES = 16;

/** The owner the loop claims an action under. A claim id names one attempt (production-state.ts claim). */
export const STUDIO_LOOP_OWNER = "studio-loop";

const BRIEF_ARTIFACT = "brief";
const INTENT_STATION = "intent";
/** The graph's evidence nodes. The graph is a generated constant, so the element type is stated once here. */
const EVIDENCE = STUDIO_DEPENDENCY_GRAPH.evidence as unknown as readonly StudioEvidenceNode[];

/** What the loop needs from the runtime: the measurability predicate, the catalog, the clock and the lease bounds. */
export interface StudioAdvanceRuntime {
 readonly isProven: IsProvenPredicate;
 /** The provider catalog the routability checks read. Absent: the catalog the process loads. */
 readonly catalog?: readonly CatalogEntry[] | undefined;
 /** The gate release the process runs. Absent: the generated release (release-data.ts). */
 readonly release?: StudioGateRelease | undefined;
 readonly clock?: (() => number) | undefined;
 readonly leaseMs: number;
 readonly maxClockSkewMs: number;
}

/** One action the call enqueued or finished. A finished action carries the result it recorded. */
export interface StudioAdvancedAction {
 readonly actionId: string;
 readonly gate: string;
 readonly authority: "instrument" | "agent";
 readonly step: "enqueued" | "finished";
 readonly result: "pass" | "fail" | "env_blocked" | null;
}

/** A step that could not run on this pass, with the reasons it gave. A later call tries it again. */
export interface StudioAdvanceWait {
 readonly step: string;
 readonly reasons: readonly string[];
}

/** What one `advanceStudio` call did, and what its last pass left waiting. */
export interface StudioAdvance {
 readonly passes: number;
 readonly intentStarted: boolean;
 readonly planRevision: number | null;
 readonly actions: readonly StudioAdvancedAction[];
 readonly waiting: readonly StudioAdvanceWait[];
}

interface Resolved {
 readonly release: StudioGateRelease;
 readonly deps: StudioInstrumentDeps;
 readonly clock: () => number;
 readonly leaseMs: number;
 readonly maxClockSkewMs: number;
}

interface Loop {
 readonly db: StateDatabase;
 readonly address: StudioAddress;
 readonly rt: Resolved;
 readonly actions: StudioAdvancedAction[];
 waiting: StudioAdvanceWait[];
 intentStarted: boolean;
}

let defaultCatalog: readonly CatalogEntry[] | undefined;

function resolve(runtime: StudioAdvanceRuntime): Resolved {
 if (defaultCatalog === undefined && (runtime.catalog === undefined || runtime.catalog === null)) defaultCatalog = loadProviderCatalog().entries;
 const catalog = runtime.catalog ?? defaultCatalog;
 return {
  release: runtime.release ?? STUDIO_GATE_RELEASE,
  deps: { isProven: runtime.isProven, catalog },
  clock: runtime.clock ?? Date.now,
  leaseMs: runtime.leaseMs,
  maxClockSkewMs: runtime.maxClockSkewMs,
 };
}

/** The digest every binding and payload comparison uses. */
const digestOf = (value: unknown): string => studioDigest(value);

/** The studio production, or a refusal. An outbox-v2 or absent production is refused before anything is written. */
async function requireStudio(db: StateDatabase, address: StudioAddress): Promise<Production> {
 const production = await readStudioProduction(db, address);
 if (production === null || !isStudioState(production.state)) {
  throw new StudioControllerRefused("not a studio production", ["the production is absent or is not a studio production"]);
 }
 return production;
}

/** The intent gates the instrument path runs: a gate with at least one implemented instrument node (L51). */
export function studioInstrumentGates(): readonly string[] {
 const gates = EVIDENCE.filter((node) => node.unitKind === INTENT_UNIT.kind && node.authority === "instrument" && Object.hasOwn(STUDIO_INSTRUMENTS, node.instrument)).map((node) => node.gate);
 return [...new Set(gates)];
}

/** The intent gates with an agent evidence node. Whether a gate's policy lists the agent is checked at each pass. */
export function studioAgentGates(): readonly string[] {
 return [...new Set(EVIDENCE.filter((node) => node.unitKind === INTENT_UNIT.kind && node.authority === "agent").map((node) => node.gate))];
}

function payloadOf(action: Action, productionId: string): StudioGateActionPayload | null {
 if (action.kind !== STUDIO_GATE_ACTION_KIND || action.productionId !== productionId) return null;
 const payload = action.payload as unknown as StudioGateActionPayload;
 return payload.format === STUDIO_GATE_ACTION_FORMAT ? payload : null;
}

async function outstandingGateActions(loop: Loop): Promise<Action[]> {
 return (await outstandingStudioActions(loop.db, loop.address)).filter((action) => action.kind === STUDIO_GATE_ACTION_KIND);
}

async function currentView(loop: Loop): Promise<StudioProductionView> {
 return readStudioProductionView(loop.db, loop.address, loop.rt.release);
}

/** The digest of a gate's binding as the state reads it now, or null when that binding is unavailable. */
async function liveDigest(loop: Loop, payload: StudioGateActionPayload): Promise<string | null> {
 const unit = studioUnitOf(payload.unitId);
 if (unit === null) return null;
 const state = await loadStudioBindingState(loop.db, loop.address, loop.rt.release);
 const bound = studioGateBinding(state, unit, payload.gate);
 return bound.ok ? digestOf(bound.binding) : null;
}

/** The run's evidence for one intent gate, authority and binding. */
function evidenceOn(run: StudioRunValue | null, gate: string, authority: "instrument" | "agent", binding: WorkflowBinding): WorkflowEvidence[] {
 if (run === null) return [];
 const key = digestOf(binding);
 return run.evidence.filter((item) => item.unitId === INTENT_UNIT.id && item.gate === gate && item.authority === authority && digestOf(item.binding) === key);
}

function reasonsOf(error: unknown): string[] {
 if (error instanceof StudioControllerRefused) return error.reasons.length > 0 ? [...error.reasons] : [error.message];
 return [error instanceof Error ? error.message : String(error)];
}

/** Claims one studio gate action and runs it. Returns false when the claim is not available (held, finished or running). */
async function claimAndRun(loop: Loop, action: Action, gate: string, authority: "instrument" | "agent"): Promise<boolean> {
 const production = await studioProduction(loop.db, loop.address);
 const repository = new ProductionRepository(loop.db, loop.address.accountId, { maxClockSkewMs: loop.rt.maxClockSkewMs, clock: loop.rt.clock });
 const claimId = `${STUDIO_LOOP_OWNER}:${action.id}:${action.epoch + 1}:${production.revision}`;
 const lease = await repository.claim(loop.address.productionId, action.id, production.revision, STUDIO_LOOP_OWNER, claimId, loop.rt.leaseMs);
 if (lease === null) return false;
 const finished = await runGate(loop.db, loop.address, lease, production.revision, loop.rt);
 loop.actions.push({ actionId: action.id, gate, authority, step: "finished", result: finished.evidence.result });
 return true;
}

/** Step: finish every outstanding agent action whose binding is no longer live (L87). A live one is left to its agent. */
async function finishStaleAgentActions(loop: Loop): Promise<boolean> {
 let changed = false;
 for (const action of await outstandingGateActions(loop)) {
  const payload = payloadOf(action, loop.address.productionId);
  if (payload === null || payload.authority !== "agent") continue;
  if ((await liveDigest(loop, payload)) === digestOf(payload.binding)) continue;
  if (await claimAndRun(loop, action, payload.gate, "agent")) changed = true;
 }
 return changed;
}

/** Step: run every outstanding instrument action, pending or with an expired lease (L52, step 4). */
async function runOutstandingInstrumentActions(loop: Loop): Promise<boolean> {
 let changed = false;
 for (const action of await outstandingGateActions(loop)) {
  const payload = payloadOf(action, loop.address.productionId);
  if (payload === null || payload.authority !== "instrument") continue;
  if (await claimAndRun(loop, action, payload.gate, "instrument")) changed = true;
 }
 return changed;
}

/** Step: re-plan when the head binds an earlier plan revision and nothing is outstanding (L52, step 5). */
async function replanIfBehind(loop: Loop): Promise<boolean> {
 const pointer = await readStudioPlanPointer(loop.db, loop.address);
 const head = await readStudioHead(loop.db, loop.address);
 if (pointer === null || head === null) return false;
 if (head.planRevision === pointer.revision && head.planDigest === pointer.digest) return false;
 if ((await outstandingStudioActions(loop.db, loop.address)).length > 0) {
  loop.waiting.push({ step: "replan", reasons: ["an action is outstanding for this production"] });
  return false;
 }
 return (await replanStudioProduction(loop.db, loop.address, { clock: loop.rt.clock })).replanned;
}

/** Enqueues one intent gate action. A refusal is recorded as a wait, and the step returns null. */
async function enqueueGate(loop: Loop, gate: string, authority: "instrument" | "agent"): Promise<Action | null> {
 try {
  const enqueued = await enqueueStudioGateAction(
   loop.db,
   loop.address,
   { unit: INTENT_UNIT, gate: gate as EngineGate, authority },
   { release: loop.rt.release, clock: loop.rt.clock, maxClockSkewMs: loop.rt.maxClockSkewMs },
  );
  loop.actions.push({ actionId: enqueued.action.id, gate, authority, step: "enqueued", result: null });
  return enqueued.action;
 } catch (error) {
  if (error instanceof StudioControllerRefused || error instanceof StateConflict) {
   loop.waiting.push({ step: `${gate} ${authority}`, reasons: reasonsOf(error) });
   return null;
  }
  throw error;
 }
}

/** Step: run each intent instrument gate that has no evidence on its live binding (L51, L52 step 6). */
async function enqueueInstrumentGates(loop: Loop): Promise<boolean> {
 let changed = false;
 for (const gate of studioInstrumentGates()) {
  const view = await currentView(loop);
  if (!view.state.policy.gates.some((record) => record.station === INTENT_STATION && record.unitKind === INTENT_UNIT.kind && record.gate === gate && record.authorities.includes("instrument"))) continue;
  const needed = studioEvidenceNodes(view.state).filter((node) => node.gate === gate && node.unitKind === INTENT_UNIT.kind && node.authority === "instrument")
   .flatMap((node) => STUDIO_INSTRUMENTS[node.instrument]?.requiredArtifacts ?? []);
  if (needed.some((type) => ![...view.state.artifacts.values()].some((artifact) => artifact.type === type && studioArtifactCurrency(view.state, artifact.artifactId).current))) continue;
  const bound = studioGateBinding(view.state, INTENT_UNIT, gate as EngineGate);
  if (!bound.ok) {
   loop.waiting.push({ step: `${gate} instrument`, reasons: bound.reasons });
   continue;
  }
  if (evidenceOn(view.run, gate, "instrument", bound.binding).length > 0) continue;
  const action = await enqueueGate(loop, gate, "instrument");
  if (action === null) continue;
  if (await claimAndRun(loop, action, gate, "instrument")) changed = true;
  else loop.waiting.push({ step: `${gate} instrument`, reasons: ["the action could not be claimed"] });
 }
 return changed;
}

/** Step: enqueue the agent assessment for each gate whose instruments passed on the live binding (L87). */
async function enqueueAgentGates(loop: Loop): Promise<boolean> {
 let changed = false;
 for (const gate of studioAgentGates()) {
  const view = await currentView(loop);
  if (!view.state.policy.gates.some((record) => record.station === INTENT_STATION && record.unitKind === INTENT_UNIT.kind && record.gate === gate && record.authorities.includes("agent"))) continue;
  const bound = studioGateBinding(view.state, INTENT_UNIT, gate as EngineGate);
  if (!bound.ok) {
   loop.waiting.push({ step: `${gate} agent`, reasons: bound.reasons });
   continue;
  }
  if (!evidenceOn(view.run, gate, "instrument", bound.binding).some((item) => item.result === "pass" && item.instrumentAvailable)) continue;
  if (evidenceOn(view.run, gate, "agent", bound.binding).length > 0) continue;
  const key = digestOf(bound.binding);
  const outstanding = await outstandingGateActions(loop);
  const pending = outstanding.some((action) => {
   const payload = payloadOf(action, loop.address.productionId);
   return payload !== null && payload.gate === gate && payload.authority === "agent" && digestOf(payload.binding) === key;
  });
  if (pending) continue;
  if (outstanding.length > 0) {
   loop.waiting.push({ step: `${gate} agent`, reasons: ["an action is outstanding for this production"] });
   continue;
  }
  if ((await enqueueGate(loop, gate, "agent")) !== null) changed = true;
 }
 return changed;
}

/** One pass (L52). Returns true when the pass wrote anything. Every step reads the state it needs fresh. */
async function onePass(loop: Loop): Promise<boolean> {
 loop.waiting = [];
 let changed = false;
 const recompiled = await recompileStudioPlan(loop.db, loop.address, { clock: loop.rt.clock });
 if (recompiled.changed) changed = true;
 const production = await requireStudio(loop.db, loop.address);
 if (!isStudioStarted(production)) {
  if ((await readStudioPlanPointer(loop.db, loop.address)) === null) return changed;
  await startStudioIntent(loop.db, loop.address, { clock: loop.rt.clock });
  loop.intentStarted = true;
  changed = true;
 }
 if (await finishStaleAgentActions(loop)) changed = true;
 if (await runOutstandingInstrumentActions(loop)) changed = true;
 if (await replanIfBehind(loop)) changed = true;
 if (await enqueueInstrumentGates(loop)) changed = true;
 if (await enqueueAgentGates(loop)) changed = true;
 return changed;
}

/**
 * Advances a studio production by one call's worth of passes (L52). Refuses an outbox-v2 or absent production before
 * writing anything. Passes repeat until one changes nothing; a call that still changes the production after
 * STUDIO_LOOP_MAX_PASSES refuses. The facade calls this after the create and after an accepted proposal (B11).
 */
export async function advanceStudio(db: StateDatabase, address: StudioAddress, runtime: StudioAdvanceRuntime): Promise<StudioAdvance> {
 await requireStudio(db, address);
 const loop: Loop = { db, address, rt: resolve(runtime), actions: [], waiting: [], intentStarted: false };
 for (let passes = 1; passes <= STUDIO_LOOP_MAX_PASSES; passes++) {
  const changed = await onePass(loop);
  if (!changed) {
   const pointer = await readStudioPlanPointer(db, address);
   return { passes, intentStarted: loop.intentStarted, planRevision: pointer?.revision ?? null, actions: loop.actions, waiting: loop.waiting };
  }
 }
 throw new StudioControllerRefused("advanceStudio did not settle", [`a pass still changed the production after ${STUDIO_LOOP_MAX_PASSES} passes`]);
}

/** The outcome of a gate action whose binding moved, or whose binding is unavailable now (L52). */
function bindingMoved(actionId: string, live: StudioGateBindingResult): StudioGateOutcome {
 const reason = live.ok ? "the live binding differs from the action's binding" : live.reasons.join("; ");
 return { result: "env_blocked", evidenceId: actionId, instrumentAvailable: false, detail: `binding_moved: ${reason}` };
}

/** The brief's form, read from the state the binding reads. Null when the brief carries none. */
function formOf(state: StudioBindingState): string | null {
 const content = state.artifacts.get(BRIEF_ARTIFACT)?.content;
 if (content === null || content === undefined || typeof content !== "object" || Array.isArray(content)) return null;
 const form = content["form"];
 return typeof form === "string" ? form : null;
}

/** Why an evidence node cannot run: its instrument is not implemented, or the release holds no slot for it (L50). */
function unarmedReason(node: StudioEvidenceNode, release: StudioGateRelease): string | null {
 if (release.graphSha256 !== STUDIO_DEPENDENCY_GRAPH_SHA256) return `unarmed: the release names another dependency graph, for ${node.instrument}`;
 if (!Object.hasOwn(STUDIO_INSTRUMENTS, node.instrument)) return `unimplemented: ${node.instrument} has no registry entry`;
 if (!Object.hasOwn(release.instruments, node.instrument)) return `unarmed: the release has no entry for ${node.instrument}`;
 const entry = release.instruments[node.instrument]!;
 if (entry.implementationDigest === null) return `unarmed: ${node.instrument} has no implementation digest in the release`;
 for (const medium of node.media) {
  if (typeof entry.controls[medium] !== "string") return `unarmed: ${node.instrument} has no ${medium} control digest in the release`;
 }
 return null;
}

/** Runs one registered instrument over the state. A throwing instrument is a held check, and the run continues. */
function runInstrument(name: string, state: StudioBindingState, deps: StudioInstrumentDeps): StudioInstrumentResult {
 const entry = STUDIO_INSTRUMENTS[name]!;
 try {
  return entry.run(state, deps);
 } catch {
  return { instrument: name, result: "held", checks: [{ instrument: name, check: "run", result: "held", reasons: [`instrument_error: ${name} threw`] }] };
 }
}

/**
 * The composed outcome of an instrument action (L50, L84). Every instrument node of the gate that the production's form
 * requires runs, each once; every other node is listed as not required and never counted. A node the release cannot arm,
 * or an instrument that holds, makes the gate env_blocked with its reasons first. A failing instrument fails the gate.
 * Only when neither happens does the gate pass.
 */
export function instrumentOutcome(state: StudioBindingState, unitKind: UnitKind, gate: string, actionId: string, release: StudioGateRelease, deps: StudioInstrumentDeps): StudioGateOutcome {
 const form = formOf(state);
 const notRequired: { instrument: string; form: string }[] = [];
 const checks: StudioInstrumentCheck[] = [];
 const ran = new Set<string>();
 for (const node of studioEvidenceNodes(state).filter((item) => item.unitKind === unitKind && item.gate === gate && item.authority === "instrument")) {
  if (form !== null && node.requiredFor !== undefined && !node.requiredFor.includes(form as StudioProductionForm)) {
   notRequired.push({ instrument: node.instrument, form });
   continue;
  }
  const unarmed = unarmedReason(node, release);
  if (unarmed !== null) {
   checks.push({ instrument: node.instrument, check: "release", result: "held", reasons: [unarmed] });
   continue;
  }
  if (ran.has(node.instrument)) continue;
  ran.add(node.instrument);
  const result = runInstrument(node.instrument, state, deps);
  checks.push(...result.checks);
  if (result.result !== "pass" && !result.checks.some((check) => check.result === result.result)) {
   checks.push({ instrument: node.instrument, check: "instrument", result: result.result, reasons: [`${node.instrument} ${result.result}`] });
  }
 }
 const held = checks.filter((check) => check.result === "held");
 const failed = checks.filter((check) => check.result === "fail");
 const result: StudioGateOutcome["result"] = failed.length > 0 ? "fail" : held.length > 0 ? "env_blocked" : "pass";
 const reasons = [...held, ...failed].flatMap((check) => check.reasons);
 return {
  result,
  evidenceId: actionId,
  instrumentAvailable: held.length === 0,
  detail: reasons.length > 0 ? reasons.join("; ") : "every required instrument passed",
  checks,
  notRequired,
 };
}

/**
 * The executor (L52). Finishes a claimed studio gate action. It rebuilds the gate binding from the state it loads: when that
 * equals the action's binding the instruments run, otherwise the action finishes env_blocked with binding_moved. It never
 * runs a live agent action: a connected agent finishes that one through its own tool (L87).
 */
export async function runStudioGate(db: StateDatabase, address: StudioAddress, lease: Lease, expectedRevision: number, runtime: StudioAdvanceRuntime): Promise<StudioGateFinished> {
 return runGate(db, address, lease, expectedRevision, resolve(runtime));
}

async function runGate(db: StateDatabase, address: StudioAddress, lease: Lease, expectedRevision: number, rt: Resolved): Promise<StudioGateFinished> {
 const action = await db.get<Action>(hostedActionPath(address.accountId, lease.actionId));
 const payload = action === null ? null : payloadOf(action, address.productionId);
 if (payload === null) throw new StudioControllerRefused("not a studio gate action", [`action ${lease.actionId} is not a studio gate action`]);
 const unit = studioUnitOf(payload.unitId);
 if (unit === null) throw new StudioControllerRefused("unknown unit", [`action ${lease.actionId} names no studio unit`]);
 const state = await loadStudioBindingState(db, address, rt.release);
 const live = studioGateBinding(state, unit, payload.gate);
 const moved = !live.ok || digestOf(live.binding) !== digestOf(payload.binding);
 let outcome: StudioGateOutcome;
 if (moved) {
  outcome = bindingMoved(lease.actionId, live);
 } else if (payload.authority === "agent") {
  throw new StudioControllerRefused("the loop never runs an agent action", [`action ${lease.actionId} is a live agent action`]);
 } else {
  outcome = instrumentOutcome(state, unit.kind, payload.gate, lease.actionId, rt.release, rt.deps);
 }
 return finishStudioGateAction(db, address, { lease, expectedRevision, outcome }, { clock: rt.clock, maxClockSkewMs: rt.maxClockSkewMs });
}
