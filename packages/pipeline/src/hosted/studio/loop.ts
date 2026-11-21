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
import type { ControlMedium, EngineGate, UnitKind } from "../../../../core/src/studio/common.ts";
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
import { fenceStudioWorkDatabase, outstandingStudioActions, readStudioHead, readStudioPlanPointer, studioCommitFence, studioProduction, type StudioAddress } from "./controller-core.ts";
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
 type StudioUnitRef,
 type StudioRunValue,
} from "./contract.ts";
import { STUDIO_DEPENDENCY_GRAPH, type StudioEvidenceNode, type StudioProductionForm } from "./dependency-graph.ts";
import { isStudioState, STUDIO_GATE_ACTION_FORMAT, STUDIO_GATE_ACTION_KIND } from "./kind.ts";
import { studioArtifactCurrency, studioEvidenceNodes, studioGateBinding } from "./graph.ts";
import { STUDIO_INSTRUMENTS, type StudioInstrumentDeps, type StudioInstrumentRegistry } from "./instruments/index.ts";
import type { StudioMediaSubjects, StudioMeasurePort } from "./instruments/media/port.ts";
import { loadStudioCheckCalls, studioAuthorityUnarmed, studioCheckArming, studioCheckStanding, studioInstrumentCost, type StudioConfirmedChecks } from "./control-standing.ts";
import { readStudioProduction } from "./production.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { assertStudioWorkActive, StudioWorkStopped } from "./resume-hold.ts";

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
 /** Free media measurements use the process's port; the engine never imports a worker. */
 readonly measure?: StudioMeasurePort | undefined;
 readonly clock?: (() => number) | undefined;
 readonly leaseMs: number;
 /** Bind all advancement, including claims and publication, to this work epoch. */
 readonly expectedEpoch?: string | null;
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
 readonly measure?: StudioMeasurePort | undefined;
 readonly clock: () => number;
 readonly leaseMs: number;
 readonly maxClockSkewMs: number;
}

interface Loop {
 readonly db: StateDatabase;
 readonly address: StudioAddress;
 readonly rt: Resolved;
 readonly epoch: string | null;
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
  measure: runtime.measure,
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

function nodesOfCost(state: StudioBindingState, unit: StudioUnitRef, gate: string, cost: "free" | "judged"): StudioEvidenceNode[] {
 return studioEvidenceNodes(state).filter((node) => node.unitKind === unit.kind && node.gate === gate && node.authority === "instrument"
  && studioInstrumentCost({ node, state, unit, release: state.release, registry: STUDIO_INSTRUMENTS }) === cost);
}

function requiredArtifactsCurrent(state: StudioBindingState, nodes: readonly StudioEvidenceNode[]): boolean {
 const needed = nodes.flatMap((node) => STUDIO_INSTRUMENTS[node.instrument]?.requiredArtifacts ?? []);
 return !needed.some((type) => ![...state.artifacts.values()].some((artifact) => artifact.type === type && studioArtifactCurrency(state, artifact.artifactId).current));
}

/** The digest of a gate's binding as the state reads it now, or null when that binding is unavailable. */
async function liveDigest(loop: Loop, payload: StudioGateActionPayload): Promise<string | null> {
 const unit = studioUnitOf(payload.unitId);
 if (unit === null) return null;
 const state = await loadStudioBindingState(loop.db, loop.address, loop.rt.release);
 const group = payload.authority === "instrument" && payload.cost !== undefined
  ? { cost: payload.cost, instruments: nodesOfCost(state, unit, payload.gate, payload.cost).map((node) => node.instrument) } : undefined;
 const bound = studioGateBinding(state, unit, payload.gate, payload.authority, group);
 return bound.ok ? digestOf(bound.binding) : null;
}

/** The run's evidence for one intent gate, authority and binding. */
function evidenceOn(run: StudioRunValue | null, gate: string, authority: "instrument" | "agent", binding: WorkflowBinding, unitId = INTENT_UNIT.id, cost?: "free" | "judged"): WorkflowEvidence[] {
 if (run === null) return [];
 const key = digestOf(binding);
 return run.evidence.filter((item) => item.unitId === unitId && item.gate === gate && item.authority === authority
  && (cost === undefined || item.cost === cost) && digestOf(item.binding) === key);
}

function instrumentEvidenceOn(view: StudioProductionView, unit: StudioUnitRef, gate: string, cost: "free" | "judged", binding: WorkflowBinding): WorkflowEvidence[] {
 const current = evidenceOn(view.run, gate, "instrument", binding, unit.id, cost);
 if (cost !== "free" || nodesOfCost(view.state, unit, gate, "judged").length > 0 || view.run === null) return current;
 const aggregate = studioGateBinding(view.state, unit, gate as EngineGate);
 const previous = studioGateBinding(view.state, unit, gate as EngineGate, "instrument");
 return [...current, ...view.run.evidence.filter((item) => item.unitId === unit.id && item.gate === gate
  && item.authority === "instrument" && item.cost === undefined && ((aggregate.ok && digestOf(item.binding) === digestOf(aggregate.binding))
   || (previous.ok && digestOf(item.binding) === digestOf(previous.binding))))];
}


function reasonsOf(error: unknown): string[] {
 if (error instanceof StudioControllerRefused) return error.reasons.length > 0 ? [...error.reasons] : [error.message];
 return [error instanceof Error ? error.message : String(error)];
}

/** Claims one studio gate action and runs it. Returns false when the claim is not available (held, finished or running). */
async function claimAndRun(loop: Loop, action: Action, gate: string, authority: "instrument" | "agent", freeOnly = false): Promise<boolean> {
 const production = await studioProduction(loop.db, loop.address);
 const payload = payloadOf(action, loop.address.productionId);
 const unit = payload === null ? null : studioUnitOf(payload.unitId);
 const confirmed = freeOnly ? await loadStudioCheckCalls(loop.db, loop.rt.release, loop.rt.deps.catalog ?? []) : undefined;
 if (freeOnly && (unit === null || payload?.cost !== "free")) return false;
 if (freeOnly && (await outstandingStudioActions(loop.db, loop.address)).some((other) => other.id !== action.id
  && (other.status !== "pending" || payloadOf(other, loop.address.productionId)?.authority !== "agent"))) return false;
 const repository = new ProductionRepository(loop.db, loop.address.accountId, { maxClockSkewMs: loop.rt.maxClockSkewMs, clock: loop.rt.clock });
 const claimId = `${STUDIO_LOOP_OWNER}:${action.id}:${action.epoch + 1}:${production.revision}`;
 const lease = await repository.claim(loop.address.productionId, action.id, production.revision, STUDIO_LOOP_OWNER, claimId, loop.rt.leaseMs, loop.epoch);
 if (lease === null) return false;
 try {
  const finished = await runGate(loop.db, loop.address, lease, production.revision, loop.rt, confirmed, loop.epoch);
  loop.actions.push({ actionId: action.id, gate, authority, step: "finished", result: finished.evidence.result });
  return true;
 } catch (error) {
  if (payload?.authority === "instrument" && payload.cost === "free") {
   const current = await repository.getProduction(loop.address.productionId);
   if (current !== null) await repository.release(loop.address.productionId, current.revision, lease).catch(() => undefined);
  }
  throw error;
 }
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
 return (await replanStudioProduction(loop.db, loop.address, { clock: loop.rt.clock, expectedEpoch: loop.epoch })).replanned;
}

/** Enqueues one intent gate action. A refusal is recorded as a wait, and the step returns null. */
async function enqueueGate(loop: Loop, gate: string, authority: "instrument" | "agent", unit: StudioUnitRef = INTENT_UNIT, cost?: "free" | "judged"): Promise<Action | null> {
 try {
  const enqueued = await enqueueStudioGateAction(
   loop.db,
   loop.address,
   { unit, gate: gate as EngineGate, authority, ...(cost === undefined ? {} : { cost }) },
   { release: loop.rt.release, clock: loop.rt.clock, maxClockSkewMs: loop.rt.maxClockSkewMs, expectedEpoch: loop.epoch },
  );
  loop.actions.push({ actionId: enqueued.action.id, gate, authority, step: "enqueued", result: null });
  return enqueued.action;
 } catch (error) {
  if (error instanceof StudioWorkStopped) throw error;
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
  for (const cost of ["free", "judged"] as const) {
   const view = await currentView(loop);
   if (!view.state.policy.gates.some((record) => record.station === INTENT_STATION && record.unitKind === INTENT_UNIT.kind && record.gate === gate && record.authorities.includes("instrument"))) continue;
   const nodes = nodesOfCost(view.state, INTENT_UNIT, gate, cost);
   if (nodes.length === 0) continue;
   if (!requiredArtifactsCurrent(view.state, nodes)) continue;
   const bound = studioGateBinding(view.state, INTENT_UNIT, gate as EngineGate, "instrument", { cost, instruments: nodes.map((node) => node.instrument) });
   if (!bound.ok) {
    loop.waiting.push({ step: `${gate} instrument`, reasons: bound.reasons });
    continue;
   }
   if (instrumentEvidenceOn(view, INTENT_UNIT, gate, cost, bound.binding).length > 0) continue;
   const action = await enqueueGate(loop, gate, "instrument", INTENT_UNIT, cost);
   if (action === null) continue;
   if (await claimAndRun(loop, action, gate, "instrument")) changed = true;
   else loop.waiting.push({ step: `${gate} instrument`, reasons: ["the action could not be claimed"] });
  }
 }
 return changed;
}

/** Step: enqueue the agent assessment for each gate whose instruments passed on the live binding (L87). */
async function enqueueAgentGates(loop: Loop): Promise<boolean> {
 let changed = false;
 for (const gate of studioAgentGates()) {
  const view = await currentView(loop);
  if (!view.state.policy.gates.some((record) => record.station === INTENT_STATION && record.unitKind === INTENT_UNIT.kind && record.gate === gate && record.authorities.includes("agent"))) continue;
  const bound = studioGateBinding(view.state, INTENT_UNIT, gate as EngineGate, "agent");
  if (!bound.ok) {
   loop.waiting.push({ step: `${gate} agent`, reasons: bound.reasons });
   continue;
  }
  const groups = view.evaluation?.units.find((item) => item.unit.id === INTENT_UNIT.id)?.instrumentBindings[gate];
  if (groups === undefined || !Object.entries(groups).every(([cost, binding]) => instrumentEvidenceOn(view, INTENT_UNIT, gate, cost as "free" | "judged", binding).some((item) => item.result === "pass" && item.instrumentAvailable && item.decides !== false))) continue;
  if (evidenceOn(view.run, gate, "agent", bound.binding).length > 0) continue;
  const confirmed = await loadStudioCheckCalls(loop.db, loop.rt.release, loop.rt.deps.catalog ?? []);
  const nodes = studioEvidenceNodes(view.state).filter((node) => node.unitKind === INTENT_UNIT.kind && node.gate === gate && node.authority === "agent");
  const blocked = nodes.find((node) => studioAuthorityUnarmed({ nodes: [node], release: loop.rt.release, confirmed, catalog: loop.rt.deps.catalog ?? [] }));
  if (blocked !== undefined) {
   loop.waiting.push({ step: `${gate} agent`, reasons: [`unarmed: ${blocked.instrument}`] });
   continue;
  }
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
 const recompiled = await recompileStudioPlan(loop.db, loop.address, { clock: loop.rt.clock, expectedEpoch: loop.epoch });
 if (recompiled.changed) changed = true;
 const production = await requireStudio(loop.db, loop.address);
 if (!isStudioStarted(production)) {
  if ((await readStudioPlanPointer(loop.db, loop.address)) === null) return changed;
  await startStudioIntent(loop.db, loop.address, { clock: loop.rt.clock, expectedEpoch: loop.epoch });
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
 const fenced = await fenceStudioWorkDatabase(db, address, runtime.expectedEpoch);
 db = fenced.db;
 await requireStudio(db, address);
 const loop: Loop = { db, address, epoch: fenced.epoch, rt: resolve(runtime), actions: [], waiting: [], intentStarted: false };
 for (let passes = 1; passes <= STUDIO_LOOP_MAX_PASSES; passes++) {
  const changed = await onePass(loop);
  if (!changed) {
   await assertStudioWorkActive(db, address, loop.epoch);
   const pointer = await readStudioPlanPointer(db, address);
   return { passes, intentStarted: loop.intentStarted, planRevision: pointer?.revision ?? null, actions: loop.actions, waiting: loop.waiting };
  }
 }
 throw new StudioControllerRefused("advanceStudio did not settle", [`a pass still changed the production after ${STUDIO_LOOP_MAX_PASSES} passes`]);
}

/**
 * Refreshes only stale free instrument evidence. It never starts an agent read, paid model step, replan or decision.
 */
export async function refreshStudioChecks(db: StateDatabase, address: StudioAddress, runtime: StudioAdvanceRuntime): Promise<StudioAdvance> {
 const fenced = await fenceStudioWorkDatabase(db, address, runtime.expectedEpoch);
 db = fenced.db;
 await requireStudio(db, address);
 const loop: Loop = { db, address, epoch: fenced.epoch, rt: resolve(runtime), actions: [], waiting: [], intentStarted: false };
 const initial = await currentView(loop);
 if (initial.evaluation !== null) {
  for (const evaluated of initial.evaluation.units) {
   const unit = evaluated.unit;
   const gates = [...new Set(studioEvidenceNodes(initial.state).filter((node) => node.unitKind === unit.kind && node.authority === "instrument"
    && Object.hasOwn(STUDIO_INSTRUMENTS, node.instrument)).map((node) => node.gate))];
   for (const gate of gates) {
    const view = await currentView(loop);
    if (!view.state.policy.gates.some((record) => record.unitKind === unit.kind && record.gate === gate && record.authorities.includes("instrument"))) continue;
    const nodes = nodesOfCost(view.state, unit, gate, "free");
    if (nodes.length === 0 || !requiredArtifactsCurrent(view.state, nodes)) continue;
    const bound = view.evaluation?.units.find((item) => item.unit.id === unit.id)?.instrumentBindings[gate]?.free;
    if (bound === undefined || instrumentEvidenceOn(view, unit, gate, "free", bound).length > 0) continue;
    const outstanding = await outstandingGateActions(loop);
    const pending = outstanding.find((action) => {
     const payload = payloadOf(action, address.productionId);
     return payload !== null && payload.authority === "instrument" && payload.unitId === unit.id
      && payload.gate === gate && payload.cost === "free" && digestOf(payload.binding) === digestOf(bound);
    });
    if (pending !== undefined) {
     await claimAndRun(loop, pending, gate, "instrument", true);
    } else {
     const action = await enqueueGate(loop, gate, "instrument", unit, "free");
     if (action !== null) await claimAndRun(loop, action, gate, "instrument", true);
    }
   }
  }
 }
 await assertStudioWorkActive(db, address, loop.epoch);
 const pointer = await readStudioPlanPointer(db, address);
 return { passes: 1, intentStarted: false, planRevision: pointer?.revision ?? null, actions: loop.actions, waiting: loop.waiting };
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

/** Optional dependencies used while running a gate's instrument nodes. */
export interface StudioInstrumentOutcomeOptions {
 readonly confirmed?: StudioConfirmedChecks;
 readonly measure?: StudioMeasurePort;
 readonly registry?: StudioInstrumentRegistry;
 readonly nodes?: readonly StudioEvidenceNode[];
}

/** A unit-kind-only call is synchronous for the document-only legacy callers. */
export function instrumentOutcome(state: StudioBindingState, unit: UnitKind, gate: string, actionId: string, release: StudioGateRelease, deps: StudioInstrumentDeps, options?: StudioInstrumentOutcomeOptions): StudioGateOutcome;
export function instrumentOutcome(state: StudioBindingState, unit: StudioUnitRef, gate: string, actionId: string, release: StudioGateRelease, deps: StudioInstrumentDeps, options?: StudioInstrumentOutcomeOptions): StudioGateOutcome | Promise<StudioGateOutcome>;
export function instrumentOutcome(state: StudioBindingState, unitInput: UnitKind | StudioUnitRef, gate: string, actionId: string, release: StudioGateRelease, deps: StudioInstrumentDeps, options: StudioInstrumentOutcomeOptions = {}): StudioGateOutcome | Promise<StudioGateOutcome> {
 const unit: StudioUnitRef = typeof unitInput === "string" ? { kind: unitInput, id: unitInput, params: {} } : unitInput;
 const registry = options.registry ?? STUDIO_INSTRUMENTS;
 const confirmed = options.confirmed ?? new Map();
 const catalog = deps.catalog ?? [];
 const form = formOf(state);
 const notRequired: { instrument: string; form: string }[] = [];
 const parts: (StudioInstrumentCheck[] | Promise<StudioInstrumentCheck[]>)[] = [];
 const ran = new Set<string>();
 const nodes = (options.nodes ?? studioEvidenceNodes(state)).filter((node) => node.unitKind === unit.kind && node.gate === gate && node.authority === "instrument");
 for (const node of nodes) {
  if (form !== null && node.requiredFor !== undefined && !node.requiredFor.includes(form as StudioProductionForm)) {
   notRequired.push({ instrument: node.instrument, form });
   continue;
  }
  if (ran.has(node.instrument)) continue;
  ran.add(node.instrument);
  const entry = registry[node.instrument];
  if (entry === undefined) {
   parts.push([{
    instrument: node.instrument, check: "release", result: "held", reasons: [`unimplemented: ${node.instrument} has no registry entry`],
    ...(node.decides === "required" ? {} : { decides: false as const })
   }]);
   continue;
  }
  if (entry.requiredArtifacts?.some((type) => ![...state.artifacts.values()].some((artifact) => artifact.type === type))) continue;
  if (entry.kind !== "media") {
   const medium: ControlMedium = "document";
   const standing = studioCheckStanding({ node, medium, release, confirmed, judgeModel: null, catalog, judged: false });
   if ("holds" in standing) {
    parts.push([{ instrument: node.instrument, check: "release", result: "held", reasons: [`${standing.holds}: ${node.instrument}`] }]);
    continue;
   }
   let result: StudioInstrumentResult;
   try { result = entry.run(state, deps); }
   catch { result = { instrument: node.instrument, result: "held", checks: [{ instrument: node.instrument, check: "run", result: "held", reasons: [`instrument_error: ${node.instrument} threw`] }] }; }
   const checks = result.checks.map((check) => {
    const checkStanding = studioCheckStanding({ node, medium, release, confirmed, judgeModel: null, catalog, check: check.check, judged: false });
    return "decides" in checkStanding && checkStanding.decides === true ? check : { ...check, decides: false as const };
   });
   if (result.result !== "pass" && !result.checks.some((check) => check.result === result.result)) {
    checks.push({
     instrument: node.instrument, check: "instrument", result: result.result, reasons: [`${node.instrument} ${result.result}`],
     ...(standing.decides === false ? { decides: false as const } : {})
    });
   }
   parts.push(checks);
   continue;
  }
  if (typeof unitInput === "string") throw new Error("a media instrument requires a complete unit reference");
  let subjects: StudioMediaSubjects;
  try { subjects = entry.subject(state, unit); }
  catch { subjects = { unavailable: `instrument_error: ${node.instrument} threw` }; }
  if ("unavailable" in subjects) {
   const medium = node.media.length === 1 ? node.media[0] : undefined;
   const standing = medium === undefined ? null : studioCheckStanding({ node, medium, release, confirmed, judgeModel: null, catalog, judged: false });
   parts.push([{
    instrument: node.instrument, check: "measure", result: "held", reasons: [subjects.unavailable],
    ...(node.decides !== "required" && (standing === null || ("decides" in standing && standing.decides === false)) ? { decides: false as const } : {})
   }]);
   continue;
  }
  for (const subject of subjects.subjects) {
   const medium = subject.medium;
   const standing = studioCheckStanding({ node, medium, release, confirmed, judgeModel: null, catalog, judged: false });
   if ("holds" in standing) {
    parts.push([{ instrument: node.instrument, check: "release", medium, result: "held", reasons: [`${standing.holds}: ${node.instrument}`] }]);
    continue;
   }
   const measure = options.measure;
   if (measure === undefined) {
    parts.push([{
     instrument: node.instrument, check: "measure", medium, result: "held", reasons: ["measure_unavailable: the measurement port is not configured"],
     ...(standing.decides === false ? { decides: false as const } : {})
    }]);
    continue;
   }
   const arming = studioCheckArming({ node, medium, release, confirmed, catalog });
   if (node.decides === "required" && arming !== null && arming.judge === null
    && arming.checks.some((check) => entry.judged.includes(check))) {
    parts.push([{ instrument: node.instrument, check: "judge", medium, result: "held", reasons: ["unarmed: the confirmed read has no judge"] }]);
    continue;
   }
   const checks = Object.keys(entry.labels).filter((check) => !entry.judged.includes(check)
    || (node.decides !== "never" && arming?.judge != null && arming.checks.includes(check)));
   const judge = checks.some((check) => entry.judged.includes(check)) ? arming?.judge ?? null : null;
   parts.push(Promise.resolve().then(() => entry.operation(subject, { measure, checks, judge })).then((measured): StudioInstrumentCheck[] => {
    if ("unavailable" in measured) return [{
     instrument: node.instrument, check: "measure", medium, result: "held", reasons: [measured.unavailable],
     ...(standing.decides === false ? { decides: false as const } : {})
    }];
    const reported: StudioInstrumentCheck[] = measured.checks.map((check) => {
     const checkStanding = studioCheckStanding({
      node, medium, release, confirmed, judgeModel: check.measured.read, catalog,
      check: check.check, judged: entry.judged.includes(check.check)
     });
     return {
      instrument: node.instrument, medium, ...check,
      ...(!checks.includes(check.check) || !("decides" in checkStanding) || checkStanding.decides === false ? { decides: false as const } : {})
     };
    });
    if (node.decides === "required" && reported.some((check) => entry.judged.includes(check.check)
     && arming?.checks.includes(check.check) && check.decides === false)) {
     reported.push({ instrument: node.instrument, check: "judge", medium, result: "held", reasons: ["judge_mismatch: the read does not match the confirmed judge"] });
    }
    return reported;
   }).catch(() => [{
    instrument: node.instrument, check: "run", medium, result: "held", reasons: [`instrument_error: ${node.instrument} threw`],
    ...(standing.decides === false ? { decides: false as const } : {})
   }]));
  }
 }
 const finish = (groups: StudioInstrumentCheck[][]): StudioGateOutcome => {
  const checks = groups.flat();
  const deciding = checks.filter((check) => check.decides !== false);
  const held = deciding.filter((check) => check.result === "held");
  const failed = deciding.filter((check) => check.result === "fail");
  const result: StudioGateOutcome["result"] = failed.length > 0 ? "fail" : held.length > 0 ? "env_blocked" : "pass";
  const reasons = [...held, ...failed].flatMap((check) => check.reasons);
  return {
   result, evidenceId: actionId, instrumentAvailable: held.length === 0,
   detail: reasons.length > 0 ? reasons.join("; ") : "every required instrument passed", checks, notRequired,
   ...(checks.length > 0 && deciding.length === 0 ? { decides: false as const } : {})
  };
 };
 if (parts.some((part) => part instanceof Promise)) return Promise.all(parts).then(finish);
 return finish(parts as StudioInstrumentCheck[][]);
}

/**
 * The executor (L52). Finishes a claimed studio gate action. It rebuilds the gate binding from the state it loads: when that
 * equals the action's binding the instruments run, otherwise the action finishes env_blocked with binding_moved. It never
 * runs a live agent action: a connected agent finishes that one through its own tool (L87).
 */
export async function runStudioGate(db: StateDatabase, address: StudioAddress, lease: Lease, expectedRevision: number, runtime: StudioAdvanceRuntime): Promise<StudioGateFinished> {
 const fenced = await fenceStudioWorkDatabase(db, address, runtime.expectedEpoch);
 await assertStudioWorkActive(fenced.db, address, lease.workEpoch ?? null);
 return runGate(fenced.db, address, lease, expectedRevision, resolve(runtime), undefined, fenced.epoch);
}

async function runGate(db: StateDatabase, address: StudioAddress, lease: Lease, expectedRevision: number, rt: Resolved, knownCalls: StudioConfirmedChecks | undefined, expectedEpoch: string | null): Promise<StudioGateFinished> {
 await assertStudioWorkActive(db, address, expectedEpoch);
 await assertStudioWorkActive(db, address, lease.workEpoch ?? null);
 const action = await db.get<Action>(hostedActionPath(address.accountId, lease.actionId));
 const payload = action === null ? null : payloadOf(action, address.productionId);
 if (payload === null) throw new StudioControllerRefused("not a studio gate action", [`action ${lease.actionId} is not a studio gate action`]);
 const unit = studioUnitOf(payload.unitId);
 if (unit === null) throw new StudioControllerRefused("unknown unit", [`action ${lease.actionId} names no studio unit`]);
 const fence = await studioCommitFence(db, address);
 const state = await loadStudioBindingState(db, address, rt.release);
 const selected = payload.authority === "instrument" && payload.cost !== undefined ? nodesOfCost(state, unit, payload.gate, payload.cost) : undefined;
 const group = selected === undefined ? undefined : { cost: payload.cost!, instruments: selected.map((node) => node.instrument) };
 const aggregate = payload.authority === "instrument" && payload.cost === undefined && nodesOfCost(state, unit, payload.gate, "judged").length === 0
  ? studioGateBinding(state, unit, payload.gate) : null;
 const live = aggregate !== null && aggregate.ok && digestOf(aggregate.binding) === digestOf(payload.binding)
  ? aggregate : studioGateBinding(state, unit, payload.gate, payload.authority, group);
 const moved = !live.ok || digestOf(live.binding) !== digestOf(payload.binding);
 let outcome: StudioGateOutcome;
 if (moved) {
  outcome = bindingMoved(lease.actionId, live);
 } else if (payload.authority === "agent") {
  throw new StudioControllerRefused("the loop never runs an agent action", [`action ${lease.actionId} is a live agent action`]);
 } else {
  const confirmed = knownCalls ?? await loadStudioCheckCalls(db, rt.release, rt.deps.catalog ?? []);
  outcome = await instrumentOutcome(state, unit, payload.gate, lease.actionId, rt.release, rt.deps,
   { confirmed, ...(selected === undefined ? {} : { nodes: selected }), ...(rt.measure === undefined ? {} : { measure: rt.measure }) });
 }
 return finishStudioGateAction(db, address, { lease, expectedRevision, outcome }, { clock: rt.clock, maxClockSkewMs: rt.maxClockSkewMs, fence, expectedEpoch });
}
