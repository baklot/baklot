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
import { creativeStationSchema, type ControlMedium, type CreativeStation, type EngineGate, type UnitKind } from "../../../../core/src/studio/common.ts";
import type { IsProvenPredicate } from "../../../../core/src/measurability.ts";
import type { CatalogEntry } from "../../../../core/src/provider-catalog-entry.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import { ProductionRepository, StateConflict, hostedAccountKey, hostedActionPath, hostedProductionPath, type Action, type Lease, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { loadProviderCatalog } from "../provider-catalog.ts";
import { hostedActionId } from "../controller.ts";
import type { WorkflowBinding, WorkflowEvidence } from "../workflow-graph.ts";
import {
 compileStudioPlanFromState,
 enqueueStudioGateAction,
 finishStudioGateAction,
 gateStatusOf,
 isStudioStarted,
 loadStudioBindingState,
 readStudioProductionView,
 recompileStudioPlan,
 replanStudioProduction,
 startStudioIntent,
 StudioControllerRefused,
 StudioIntentBindingChanged,
 type StudioGateFinished,
 type StudioProductionView,
} from "./controller.ts";
import { assertStudioLease, fenceStudioWorkDatabase, outstandingStudioActions, readStudioHead, readStudioPlanPointer, sameStudioCommitFence, studioCommitFence, studioProduction, studioSerializingActions, type StudioAddress, type StudioCommitFence } from "./controller-core.ts";
import {
 CUT_UNIT,
 INTENT_UNIT,
 studioDigest,
 studioUnitOf,
 type StudioBindingState,
 type StudioCompileFailure,
 type StudioGateActionPayload,
 type StudioGateBindingResult,
 type StudioGateOutcome,
 type StudioInstrumentCheck,
 type StudioInstrumentResult,
 type StudioUnitRef,
 type StudioRuntime,
 type StudioRunValue,
} from "./contract.ts";
import { STUDIO_DEPENDENCY_GRAPH, type StudioEvidenceNode, type StudioProductionForm } from "./dependency-graph.ts";
import { isStudioState, STUDIO_GATE_ACTION_FORMAT, STUDIO_GATE_ACTION_KIND } from "./kind.ts";
import { enqueueStudioJoinGateActions, type StudioJoinGateSteps } from "./joins/gate-actions.ts";
import { StudioFollowOnWaiting, studioAuthorizedInFlight } from "./held-gates.ts";
import { parseStudioSelector, resolveStudioSelector, studioArtifactCurrency, studioArtifactInputDigest, studioBoundInputs, studioEvidenceNodes, studioGateBinding, studioMediumExcludedNodes } from "./graph.ts";
import { studioCandidate, type StudioEvaluation } from "./evaluation.ts";
import { studioStageRequiresRenderedGateInputs } from "./rendered-gate-inputs.ts";
import { STUDIO_INSTRUMENTS, type StudioInstrumentDeps, type StudioInstrumentRegistry } from "./instruments/index.ts";
import { executeStudioMediaOperation, expandStudioMediaOperation, type StudioMediaSubjects, type StudioMeasurePort, type StudioMeasureScope } from "./instruments/media/port.ts";
import type { EditJudge } from "./edit-judge.ts";
import type { StudioGenerationClaim } from "./generation-claim.ts";
import { loadStudioCheckCalls, studioAuthorityDecides, studioAuthorityUnarmed, studioCheckArming, studioCheckStanding, studioEmptyMeansNotApplicable, studioInstrumentCost, studioSubjectMedia, type StudioConfirmedChecks } from "./control-standing.ts";
import { readStudioProduction } from "./production.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { studioDrainAllowsFinish } from "./hold-writer-cutover.ts";
import { assertStudioWorkActive, readStudioReviewedRelease, studioReleaseScope, StudioWorkStopped, type StudioResumeGate } from "./resume-hold.ts";
import { assertStudioShotAcceptanceOrigin } from "./call-budget.ts";
import type { StudioResumeShotAcceptance } from "./resume-hold.ts";
import { studioShotAcceptedWorkIdentity, type StudioShotAcceptedWorkSlot } from "./shot-acceptance.ts";
import { studioActionSetRecorder, studioActionSetsHold, type StudioActionSetFact } from "./action-fence.ts";
import type { StudioReplayScope } from "./after-act.ts";
import { StudioSendCutoff, withStudioSendCutoff } from "./send-cutoff.ts";

/** The most passes one `advanceStudio` call runs before it refuses (L52, step 7). */
export const STUDIO_LOOP_MAX_PASSES = 16;

/** The owner the loop claims an action under. A claim id names one attempt (production-state.ts claim). */
export const STUDIO_LOOP_OWNER = "studio-loop";

/** The most passes one `refreshStudioChecks` call repeats while checks it ran make others owed. */
export const STUDIO_REFRESH_MAX_PASSES = 4;

const BRIEF_ARTIFACT = "brief";
const INTENT_STATION = "intent";
/** The station of the gates of a production's passages and bridges (production-policy.ts). */
const JOIN_STATION = "produce";
/** The graph's evidence nodes. */
function EVIDENCE(): readonly StudioEvidenceNode[] { return STUDIO_DEPENDENCY_GRAPH().evidence as readonly StudioEvidenceNode[]; }

/** What the loop needs from the runtime: the measurability predicate, the catalog, the clock and the lease bounds. */
export interface StudioAdvanceRuntime {
 readonly isProven: IsProvenPredicate;
 /** The provider catalog the routability checks read. Absent: the catalog the process loads. */
 readonly catalog?: readonly CatalogEntry[] | undefined;
 /** The gate release the process runs. Absent: the generated release (release-data.ts). */
 readonly release?: StudioGateRelease | undefined;
 /** Free media measurements use the process's port; the engine never imports a worker. */
 readonly measure?: StudioMeasurePort | undefined;
 /** Original accepted Shot list journal authority, supplied by the production continuation. */
 readonly shotAcceptance?: StudioResumeShotAcceptance | undefined;
 /** Assembly's build as the judge of a cut's edit validity (the engine never imports assembly). Absent: the cut's edit validity holds. */
 readonly editJudge?: EditJudge | undefined;
 /** Verified finished-render evidence supplied by the editorial job for this gate invocation. */
 readonly editorialEvidence?: StudioBindingState["editorialEvidence"];
 /** Reads the verified finished-render evidence for an assembly gate at the moment it runs, from the evaluated state the gate rebuilt. Used when `editorialEvidence` was not supplied up front. */
 readonly editorialEvidenceFor?: ((state: StudioBindingState) => Promise<StudioBindingState["editorialEvidence"]>) | undefined;
 readonly clock?: (() => number) | undefined;
 readonly leaseMs: number;
 /** Bind all advancement, including claims and publication, to this work epoch. */
 readonly expectedEpoch?: string | null;
 /** Set only for continuation of a retained, owner-reviewed source. */
 readonly scope?: StudioReplayScope;
 /** A post-release continuation may discover new gates but cannot authorize them. */
 readonly holdNewGates?: true;
 readonly maxClockSkewMs: number;
 /**
  * Whether the deploy generation names this process (hold-writer-cutover.ts studioRolloutFenceOf). Only the release refresh sets it (refresh-checks.ts), for its send admission:
  * ordinary work is never fenced by the rollout, so a serving revision keeps working after a failed deploy.
  */
 readonly rolloutFence?: ((reader: Pick<StateTransaction, "get">) => Promise<boolean>) | undefined;
 /** The process's own database, unfenced, which a refresh uses only to release a claim it holds: a process a later deploy superseded can still free its own claim. */
 readonly releaseDb?: StateDatabase | undefined;
 /**
  * Set only by the release refresh: the checks it already ran on this production in this incarnation and did not record, and the write that adds one inside the transaction that deletes
  * its action. The refresh records a pass and deletes anything else; an action id in `attempted` is never run again by it.
  */
 readonly refreshAttempts?: { readonly attempted: Set<string>; readonly record: (tx: StateTransaction, actionId: string) => Promise<void> } | undefined;
 /**
  * Set only by a service process (studioServiceDrainGuard: it has a rollout id; jobs have none): its ordinary moved-binding finish reads the drain record in the committing transaction and
  * is refused when the record names another release's incarnation than its own (final review finding 8).
  */
 readonly drainGuard?: true | undefined;
}

/** One action the call enqueued or finished. A finished action carries the result it recorded. */
export interface StudioAdvancedAction {
 readonly actionId: string;
 readonly gate: string;
 readonly authority: "instrument" | "agent";
 readonly step: "enqueued" | "finished" | "held";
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
 readonly shotAcceptance?: StudioResumeShotAcceptance | undefined;
 readonly editorialEvidence?: StudioBindingState["editorialEvidence"];
 readonly editorialEvidenceFor?: ((state: StudioBindingState) => Promise<StudioBindingState["editorialEvidence"]>) | undefined;
 readonly clock: () => number;
 readonly leaseMs: number;
 readonly maxClockSkewMs: number;
 readonly rolloutFence?: ((reader: Pick<StateTransaction, "get">) => Promise<boolean>) | undefined;
 readonly releaseDb?: StateDatabase | undefined;
 readonly refreshAttempts?: { readonly attempted: Set<string>; readonly record: (tx: StateTransaction, actionId: string) => Promise<void> } | undefined;
 readonly drainGuard?: true | undefined;
}

interface Loop {
 readonly db: StateDatabase;
 readonly address: StudioAddress;
 readonly rt: Resolved;
 readonly epoch: string | null;
 readonly scope?: StudioReplayScope;
 readonly holdNewGates?: true;
 readonly actions: StudioAdvancedAction[];
 waiting: StudioAdvanceWait[];
 intentStarted: boolean;
 /** Set by `refreshStudioChecks`: the release refresh runs free checks only, and finishes without adopting a newer plan. */
 readonly refresh?: true;
 /** The refresh deadline: no claim is taken and no instrument is dispatched at or after it. */
 readonly untilMs?: number;
 /** Set when a claim or a check was left unstarted because `untilMs` was reached. */
 deferred?: true;
 /** The action ids the refresh already ran and did not record: skipped by the owed predicate for the rest of the incarnation. Only the refresh fills it. */
 readonly attempted?: Set<string>;
 /** Counts the refresh claims released because the binding they were enqueued on moved before they ran: the next pass withdraws that action, so a pass that released one has not finished the call. */
 moved?: number;
}

let defaultCatalog: readonly CatalogEntry[] | undefined;

function resolve(runtime: StudioAdvanceRuntime): Resolved {
 if (defaultCatalog === undefined && (runtime.catalog === undefined || runtime.catalog === null)) defaultCatalog = loadProviderCatalog().entries;
 const catalog = runtime.catalog ?? defaultCatalog;
 return {
  release: runtime.release ?? STUDIO_GATE_RELEASE(),
  deps: { isProven: runtime.isProven, catalog, editJudge: runtime.editJudge },
  measure: runtime.measure,
  shotAcceptance: runtime.shotAcceptance,
  editorialEvidence: runtime.editorialEvidence,
  editorialEvidenceFor: runtime.editorialEvidenceFor,
  clock: runtime.clock ?? Date.now,
  leaseMs: runtime.leaseMs,
  maxClockSkewMs: runtime.maxClockSkewMs,
  rolloutFence: runtime.rolloutFence,
  releaseDb: runtime.releaseDb,
  refreshAttempts: runtime.refreshAttempts,
  drainGuard: runtime.drainGuard,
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
 const gates = EVIDENCE().filter((node) => node.unitKind === INTENT_UNIT.kind && node.authority === "instrument" && Object.hasOwn(STUDIO_INSTRUMENTS(), node.instrument)).map((node) => node.gate);
 return [...new Set(gates)];
}

/** The intent gates with an agent evidence node. Whether a gate's policy lists the agent is checked at each pass. */
export function studioAgentGates(): readonly string[] {
 return [...new Set(EVIDENCE().filter((node) => node.unitKind === INTENT_UNIT.kind && node.authority === "agent").map((node) => node.gate))];
}

/** Include the unresolved reference when the compiler names a field but omits its value. */
function contextualCompileFailure(binding: StudioBindingState, failure: StudioCompileFailure): StudioCompileFailure {
 if (!failure.artifactId || !failure.reason.startsWith("names no ")
  || !/^[A-Za-z_][A-Za-z0-9_]*(?:(?:\[\d+\])|(?:\.[A-Za-z_][A-Za-z0-9_]*))*$/.test(failure.field)) return failure;
 let value: unknown = binding.artifacts.get(failure.artifactId)?.content;
 for (const part of failure.field.replace(/\[(\d+)\]/g, ".$1").split(".")) {
  if (value === null || typeof value !== "object" || !Object.hasOwn(value, part)) return failure;
  value = Reflect.get(value, part);
 }
 if (typeof value !== "string") return failure;
 const shown = JSON.stringify(value);
 return { ...failure, reason: `${failure.reason}: ${shown.slice(1, -1)}` };
}

export interface StudioIntentContinuationProjection {
 readonly state: "none" | "possible" | "unresolved";
 readonly compiler: { readonly compiledDigest: string | null; readonly effectiveDigest: string | null; readonly pointer: { readonly revision: number; readonly digest: string } | null; readonly willChange: boolean; readonly inputDigest: string | null; readonly inputFailures: readonly string[]; readonly failures: readonly StudioCompileFailure[]; readonly placed: boolean; readonly sharedEditable: boolean; readonly inputsChanged: boolean | null } | null;
 readonly gates: readonly { readonly gate: string; readonly stationId: CreativeStation; readonly role: string; readonly operationClass: "model-review" }[];
 readonly evidence: readonly { readonly path: string; readonly digest: string }[];
 revalidate(reader: Pick<StateTransaction, "get">): Promise<boolean>;
}

/**
 * Whether a media instrument has a file to measure on the intent unit now. A node whose subjects are unavailable or empty runs no
 * measurement (it holds, or has nothing to check, without reaching the worker), so the preview has no measurement to bound for it:
 * the intent animatic's narration check sits on every production and measures nothing until the plan has narration and the animatic
 * holds its scratch takes. This asks whether a measurement happens, not whether the check holds: that is studioAuthorityUnarmed's.
 * A subject builder that throws counts as measuring.
 */
function measuresNow(state: StudioBindingState, node: StudioEvidenceNode): boolean {
 const entry = STUDIO_INSTRUMENTS()[node.instrument];
 if (entry === undefined || entry.kind !== "media") return false;
 try {
  const subjects = entry.subject(state, INTENT_UNIT);
  return "subjects" in subjects && subjects.subjects.length > 0;
 } catch { return true; }
}

/** Bound the ordinary intent pass's possible effects without performing the pass or publishing a plan. */
export async function prepareStudioIntentContinuation(rt: StudioRuntime, address: StudioAddress): Promise<StudioIntentContinuationProjection> {
 const observed = new Map<string, string>();
 const remember = <T>(path: string, value: T | null): T | null => {
  const digest = studioDigest(value), previous = observed.get(path);
  if (previous !== undefined && previous !== digest) throw new StateConflict("intent preview moved");
  observed.set(path, digest);
  return value;
 };
 const db: StateDatabase = {
  async get<T>(path: string) { return remember(path, await rt.db.get<T>(path)); },
  async listActions(accountKey, productionId) {
   if (accountKey !== hostedAccountKey(address.accountId) || productionId !== address.productionId) throw new StateConflict("intent preview scope changed");
   await db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
   const actions = await rt.db.listActions(accountKey, productionId);
   for (const action of actions) {
    if (action.productionId !== address.productionId || studioDigest(await db.get<Action>(hostedActionPath(address.accountId, action.id))) !== studioDigest(action)) throw new StateConflict("intent preview moved");
   }
   await db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
   return actions;
  },
  transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => rt.db.transaction((tx) => body({
   get: async <V>(path: string) => remember(path, await tx.get<V>(path)),
   create() { throw new StateConflict("intent preview cannot write"); },
   set() { throw new StateConflict("intent preview cannot write"); },
   delete() { throw new StateConflict("intent preview cannot write"); },
  })),
 };
 let state: StudioIntentContinuationProjection["state"] = "unresolved";
 let compiler: StudioIntentContinuationProjection["compiler"] = null;
 const gates: { gate: string; stationId: CreativeStation; role: string; operationClass: "model-review" }[] = [];
 try {
  const production = await db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  if (!production || production.id !== address.productionId || !isStudioState(production.state)
   || !Number.isSafeInteger(production.revision) || production.revision < 0
   || !["active", "awaiting_review", "completed", "cancelled"].includes(production.status)) throw new StateConflict("invalid intent production");
  if (production.status === "completed" || production.status === "cancelled") state = "none";
  else {
   const raw = production.state as { readonly engine?: unknown };
   if (raw.engine === undefined || (raw.engine !== null && (typeof raw.engine !== "object" || Array.isArray(raw.engine)))) throw new StateConflict("invalid intent engine");
   if (raw.engine !== null) {
    const engine = raw.engine as { readonly planRevision?: unknown; readonly planDigest?: unknown };
    if (typeof engine.planRevision !== "number" || !Number.isSafeInteger(engine.planRevision) || engine.planRevision < 1
     || typeof engine.planDigest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(engine.planDigest)) throw new StateConflict("invalid intent engine");
   }
   const release = rt.release ?? STUDIO_GATE_RELEASE();
   const binding = await loadStudioBindingState(db, address, release);
   const compiled = compileStudioPlanFromState(binding);
   const effectivePlan = binding.artifacts.get("production-plan");
   const pointer = await readStudioPlanPointer(db, address);
   const compiledPlanWillChange = compiled.ok && compiled.digest !== effectivePlan?.digest;
   const inputs = compiledPlanWillChange ? studioArtifactInputDigest(binding, "production-plan") : null;
   const currency = !compiled.ok && pointer !== null ? studioArtifactCurrency(binding, "production-plan") : null;
   compiler = {
    compiledDigest: compiled.ok ? compiled.digest : null, effectiveDigest: effectivePlan?.digest ?? null,
    pointer: pointer === null ? null : { revision: pointer.revision, digest: pointer.digest },
    willChange: compiledPlanWillChange, inputDigest: inputs !== null && inputs.ok ? inputs.digest : null,
    inputFailures: inputs !== null && !inputs.ok ? [...inputs.reasons] : [],
    failures: compiled.ok ? [] : compiled.failures.map((failure) => contextualCompileFailure(binding, failure)), placed: binding.layers !== undefined,
    sharedEditable: binding.layers !== undefined && binding.layers.freeze === null,
    inputsChanged: currency !== null && currency.recorded !== null && currency.recomputed !== null ? currency.recorded !== currency.recomputed : null,
   };
   if (inputs !== null && !inputs.ok) state = "unresolved";
   else if (!isStudioStarted(production) && pointer === null && !compiledPlanWillChange) state = "none";
   else {
    const actions = await outstandingStudioActions(db, address);
    const instrumentActions = actions.filter((action) => action.kind === STUDIO_GATE_ACTION_KIND && payloadOf(action, address.productionId)?.authority === "instrument");
    const instrumentGates = studioInstrumentGates().filter((gate) => binding.policy.gates.some((record) =>
     record.station === INTENT_STATION && record.unitKind === INTENT_UNIT.kind && record.gate === gate && record.authorities.includes("instrument")));
    state = instrumentActions.length > 0 || instrumentGates.length > 0 ? "possible" : "none";
    if (rt.measure !== undefined && (instrumentActions.some((action) => {
     const payload = payloadOf(action, address.productionId);
     if (payload?.cost === "judged") return false;
     const unit = typeof payload?.unitId === "string" ? studioUnitOf(payload.unitId) : null;
     return payload === null || unit === null || studioEvidenceNodes(binding).some((node) => node.unitKind === unit.kind
      && node.gate === payload.gate && node.authority === "instrument" && STUDIO_INSTRUMENTS()[node.instrument]?.kind === "media");
    }) || instrumentGates.some((gate) => studioEvidenceNodes(binding).some((node) => node.unitKind === INTENT_UNIT.kind
     && node.gate === gate && node.authority === "instrument" && measuresNow(binding, node)
     && studioInstrumentCost({ node, state: binding, unit: INTENT_UNIT, release, registry: STUDIO_INSTRUMENTS() }) !== "judged")))) {
     state = "unresolved";
    } else {
     const possible = studioAgentGates().filter((gate) => binding.policy.gates.some((record) =>
      record.station === INTENT_STATION && record.unitKind === INTENT_UNIT.kind && record.gate === gate && record.authorities.includes("agent")));
     if (possible.length > 0) {
      const [{ loadStageBindingSource }, { studioAgentStageScope }, { readStudioCommission }, { loadStudioAgentTasks }, agent] = await Promise.all([
       import("./stage-calls.ts"), import("./agent-context.ts"), import("./commission-store.ts"), import("./agent-instructions.ts"), import("./agent-work.ts"),
      ]);
      const source = await loadStageBindingSource(db, address, release);
      const [view, commission] = await Promise.all([source.productionView(), readStudioCommission(db, address)]);
      const scope = studioAgentStageScope(source, view.state, commission);
      const tasks = loadStudioAgentTasks();
      const resolved = resolve({ isProven: rt.isProven, catalog: rt.catalog, editJudge: rt.editJudge, release, clock: rt.clock, leaseMs: rt.leaseMs, maxClockSkewMs: rt.maxClockSkewMs });
      const confirmed = await loadStudioCheckCalls(db, release, resolved.deps.catalog ?? []);
      for (const gate of possible) {
       const nodes = studioEvidenceNodes(view.state).filter((node) => node.unitKind === INTENT_UNIT.kind && node.gate === gate && node.authority === "agent");
       if (nodes.some((node) => studioAuthorityUnarmed({ nodes: [node], release, confirmed, catalog: resolved.deps.catalog ?? [] }))) continue;
       const bound = studioGateBinding(view.state, INTENT_UNIT, gate as EngineGate, "agent");
       if (!bound.ok) {
        // The pass can change gate evidence and compile the plan, but it cannot
        // create any other missing unqualified source document.
        const fixedMissing = studioEvidenceNodes(view.state).filter((node) => node.unitKind === INTENT_UNIT.kind && node.gate === gate)
         .some((node) => studioBoundInputs(view.state, node).some((input) => {
          const selector = parseStudioSelector(input.selector);
          const projections = STUDIO_DEPENDENCY_GRAPH().projections;
          const slot = projections[selector.projectionKey as keyof typeof projections];
          if (selector.qualifier !== undefined || (compiledPlanWillChange && selector.type === "production-plan")
           || slot?.source === "policy" || slot?.source === "release") return false;
          return "unavailable" in resolveStudioSelector(view.state, input.selector, INTENT_UNIT.params);
         }));
        if (fixedMissing) continue;
       }
       if (!compiledPlanWillChange && bound.ok && evidenceOn(view.run, gate, "agent", bound.binding).length > 0) continue;
       const selected = agent.selectStudioAgentGateReader({ state: view.state, scope, gate: gate as EngineGate, unitKind: INTENT_UNIT.kind, taskFor: (stageId) => tasks[stageId] });
       if (selected === null) { state = "unresolved"; break; }
       const provenance = await agent.prepareStudioAgentGateProvenance({ ...rt, db }, address, {
        gate: gate as EngineGate, unit: INTENT_UNIT, stageId: selected.stageId, role: selected.role, compiledPlanWillChange,
       });
       for (const item of provenance.evidence) {
        const previous = observed.get(item.path);
        if (previous !== undefined && previous !== item.digest) throw new StateConflict("intent preview moved");
        observed.set(item.path, item.digest);
       }
       if (provenance.state !== "eligible") { state = "unresolved"; break; }
       state = "possible";
       gates.push({ gate, stationId: selected.stageId, role: selected.role, operationClass: "model-review" });
      }
     }
    }
   }
  }
 } catch (error) {
  if (error instanceof StateConflict && error.message === "intent preview moved") throw error;
  state = "unresolved";
 }
 const evidence = [...observed].map(([path, digest]) => ({ path, digest })).sort((a, b) => a.path.localeCompare(b.path));
 return {
  state, compiler, gates, evidence,
  async revalidate(reader) {
   for (const item of evidence) if (studioDigest(await reader.get(item.path)) !== item.digest) return false;
   return true;
  },
 };
}

function payloadOf(action: Action, productionId: string): StudioGateActionPayload | null {
 if (action.kind !== STUDIO_GATE_ACTION_KIND || action.productionId !== productionId) return null;
 const payload = action.payload as unknown as StudioGateActionPayload | null;
 return payload !== null && typeof payload === "object" && payload.format === STUDIO_GATE_ACTION_FORMAT ? payload : null;
}

async function outstandingGateActions(loop: Loop): Promise<Action[]> {
 return (await outstandingStudioActions(loop.db, loop.address)).filter((action) => action.kind === STUDIO_GATE_ACTION_KIND);
}
/** A named in-flight gate is already owner-authorized, not new follow-on. */
async function reviewedGate(loop: Loop, action: Action): Promise<boolean> {
 const release = loop.scope?.release ?? (loop.holdNewGates ? await readStudioReviewedRelease(loop.db, loop.address, loop.epoch) : null);
 if (release === null) return false;
 const shot = loop.rt.shotAcceptance;
 const gate = payloadOf(action, loop.address.productionId);
 if (shot !== undefined && gate?.authority === "instrument" && gate.cost === "judged" && studioDigest(gate.shotAcceptance ?? null) === studioDigest(shot)) {
  await assertStudioShotAcceptanceOrigin(loop.db, loop.address, shot, loop.epoch);
  return true;
 }
 if (release.instrumentGates.some((item) => item.actionId === action.id && item.fingerprint === action.fingerprint)) return true;
 if (release.approvalReads?.some((item) => item.actionId === action.id && item.fingerprint === action.fingerprint)) return true;
 const payload = payloadOf(action, loop.address.productionId);
 if (payload?.authority !== "agent") return false;
 const binding = studioDigest({ actionId: action.id, binding: payload.binding });
 const candidates = release.agentWork.filter((item) => item.inputBindingDigest === binding);
 // Agent work imports the loop graph; resolve its reader after initialization.
 const { readAgentWork } = await import("./agent-records.ts");
 for (const item of candidates) {
  const work = await readAgentWork(loop.db, loop.address, item.workId);
  if (work?.subject?.kind === "gate" && work.subject.actionId === action.id
   && work.inputBindingDigest === item.inputBindingDigest && (work.executor === null || work.executor === item.executor)) return true;
 }
 return false;
}

/** A reviewed replan behind only the owner's own in-flight work waits for it. Any other blocker keeps the replan held for a later Resume. */
async function reviewedReplanBlocked(loop: Loop): Promise<boolean> {
 const blockers = await studioSerializingActions(loop.db, loop.address);
 if (blockers.length === 0) return false;
 for (const blocker of blockers) {
  if (!studioAuthorizedInFlight(blocker, loop.epoch, blocker.kind === STUDIO_GATE_ACTION_KIND && await reviewedGate(loop, blocker))) return true;
 }
 throw new StudioFollowOnWaiting();
}

/** Do not treat independently accepted current-epoch gates as held follow-on. */
async function gateNeedsReview(loop: Loop, action: Action): Promise<boolean> {
 if (loop.scope === undefined && (!loop.holdNewGates || studioReleaseScope(action, loop.epoch) === null)) return false;
 return !await reviewedGate(loop, action);
}

/**
 * Claim-time lease epochs cannot authorize an older action. This is the one rule for whether a gate may be claimed: the loop claims by it,
 * and the production driver waits only for a gate it allows, so a gate a Resume left held (the release does not name it) is never waited for.
 */
export async function gateAuthorized(reader: Pick<StateTransaction, "get">, address: StudioAddress, action: Action, epoch: string | null, scope?: StudioReplayScope, reviewed?: StudioResumeGate, shotAcceptance?: StudioResumeShotAcceptance): Promise<boolean> {
 await assertStudioWorkActive(reader, address, epoch);
 if (scope !== undefined) {
  const { assertStudioReplayScope } = await import("./after-act.ts");
  await assertStudioReplayScope(reader, address, epoch, scope);
 }
 const shotPayload = payloadOf(action, address.productionId);
 if (shotAcceptance !== undefined && shotPayload?.authority === "instrument" && shotPayload.cost === "judged"
  && studioDigest(shotPayload.shotAcceptance ?? null) === studioDigest(shotAcceptance)) {
  const accepted = await assertStudioShotAcceptanceOrigin(reader, address, shotAcceptance, epoch);
  return accepted.slots?.some((slot) => slot.kind === "gate_instrument" && slot.unitId === shotPayload.unitId
   && slot.unitKind === shotPayload.unitKind && slot.gate === shotPayload.gate && slot.bindingDigest === studioDigest(shotPayload.binding)) === true;
 }
 if (shotPayload?.shotAcceptance !== undefined) return false;
 const origin = studioReleaseScope(action, epoch);
 if (epoch === null) return scope === undefined && reviewed === undefined && origin === null;
 const release = await readStudioReviewedRelease(reader, address, epoch);
 if (release === null) return false;
 const payload = payloadOf(action, address.productionId);
 const listed = release.instrumentGates.some((item) => item.actionId === action.id && item.fingerprint === action.fingerprint);
 if (reviewed !== undefined && (reviewed.actionId !== action.id || reviewed.fingerprint !== action.fingerprint)) return false;
 if (scope === undefined && reviewed === undefined && origin === null) return true;
 return listed && action.paid === false && payload?.authority === "instrument" && payload.cost === "free";
}


async function currentView(loop: Loop): Promise<StudioProductionView> {
 return readStudioProductionView(loop.db, loop.address, loop.rt.release);
}

function nodesOfCost(state: StudioBindingState, unit: StudioUnitRef, gate: string, cost: "free" | "judged"): StudioEvidenceNode[] {
 return studioEvidenceNodes(state).filter((node) => node.unitKind === unit.kind && node.gate === gate && node.authority === "instrument"
  && studioInstrumentCost({ node, state, unit, release: state.release, registry: STUDIO_INSTRUMENTS() }) === cost);
}

function requiredArtifactsCurrent(state: StudioBindingState, nodes: readonly StudioEvidenceNode[]): boolean {
 const needed = nodes.flatMap((node) => STUDIO_INSTRUMENTS()[node.instrument]?.requiredArtifacts ?? []);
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

class StudioWakeDeferred extends Error { }
/** A refresh claim whose binding moved between its scan and its run: released unfinished, so the next pass can withdraw the action and enqueue the live binding. */
class StudioRefreshMoved extends StudioWakeDeferred { }
/** A free check the refresh ran that did not pass: its action was deleted under the refresh's exact lease and the attempt recorded in the same transaction. The check stays owed. */
class StudioRefreshNotPassed extends StudioWakeDeferred { }
/** A service process's moved-binding finish the drain record refuses: the claim is released and nothing is recorded. */
export class StudioDrainRefused extends StudioWakeDeferred { }
/** A refresh claim whose gate the fresh read for the claimed binding no longer permits, or whose finished render that read cannot supply: released unfinished, and the visit is deferred. Nothing is measured, deleted or recorded. */
class StudioRefreshNotRunnable extends StudioWakeDeferred { }

/** The clock a refresh's writes read: at or after the deadline it throws, so a transaction that reads it aborts before it writes anything (the rule of the claim's own clock). */
function refreshClock(loop: Loop): number {
 const now = loop.rt.clock();
 if (loop.untilMs !== undefined && now >= loop.untilMs) throw new StudioWakeDeferred();
 return now;
}

/**
 * The lease a gate action is claimed for. A gate that runs a media instrument measures through the process's port, and the result
 * commits under the lease that claimed the action, so a lease shorter than the measurement would discard a finished measurement and
 * run it again. The port stops every measurement at its deadlineMs, so the claim is the runtime's lease plus that.
 */
function gateLeaseMs(rt: Resolved, unit: StudioUnitRef | null, payload: { readonly gate: string; readonly authority: string } | null): number {
 const allowance = rt.measure?.deadlineMs ?? 0;
 if (allowance <= 0 || unit === null || payload === null || payload.authority !== "instrument") return rt.leaseMs;
 const measures = EVIDENCE().some((node) => node.unitKind === unit.kind && node.gate === payload.gate && node.authority === "instrument" && STUDIO_INSTRUMENTS()[node.instrument]?.kind === "media");
 return measures ? rt.leaseMs + allowance : rt.leaseMs;
}

/** Claims one studio gate action and runs it. Returns false when the claim is unavailable. */
async function claimAndRun(loop: Loop, action: Action, gate: string, authority: "instrument" | "agent", freeOnly = false, wake?: { readonly reviewed: StudioResumeGate; readonly untilMs: number }): Promise<boolean> {
 const pastDeadline = (): boolean => loop.untilMs !== undefined && loop.rt.clock() >= loop.untilMs;
 if (pastDeadline()) { loop.deferred = true; return false; }
 const production = await studioProduction(loop.db, loop.address);
 const payload = payloadOf(action, loop.address.productionId);
 const unit = payload === null ? null : studioUnitOf(payload.unitId);
 const confirmed = freeOnly ? await loadStudioCheckCalls(loop.db, loop.rt.release, loop.rt.deps.catalog ?? []) : undefined;
 if (freeOnly && (unit === null || payload?.cost !== "free")) return false;
 const blockers = freeOnly ? (await studioSerializingActions(loop.db, loop.address)).filter((other) => other.id !== action.id
  && (other.status !== "pending" || payloadOf(other, loop.address.productionId)?.authority !== "agent")) : [];
 if (blockers.length > 0) {
  // Another worker's live lease holds the production: a refresh defers this visit and records nothing (Busy is for a blocker that will not clear by itself).
  if (loop.refresh === true && blockers.some((other) => other.status === "running" && other.expiresAtMs !== null && other.expiresAtMs > loop.rt.clock() - loop.rt.maxClockSkewMs)) loop.deferred = true;
  return false;
 }
 if (!await gateAuthorized(loop.db, loop.address, action, loop.epoch, loop.scope, wake?.reviewed, loop.rt.shotAcceptance)) return false;
 const claimDb: StateDatabase = {
  get: loop.db.get.bind(loop.db),
  listActions: loop.db.listActions.bind(loop.db),
  transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => loop.db.transaction(async (tx) => {
   const current = await tx.get<Action>(hostedActionPath(loop.address.accountId, action.id));
   const currentPayload = current === null ? null : payloadOf(current, loop.address.productionId);
   const now = loop.rt.clock();
   if (current?.id !== action.id || current.fingerprint !== action.fingerprint || currentPayload?.gate !== gate
    || currentPayload.authority !== authority || !await gateAuthorized(tx, loop.address, current, loop.epoch, loop.scope, wake?.reviewed, loop.rt.shotAcceptance)
    || (loop.untilMs !== undefined && now >= loop.untilMs)
    || (wake !== undefined && (now >= wake.untilMs || (current.status !== "pending" && !(current.status === "running"
     && current.expiresAtMs !== null && current.expiresAtMs <= now - loop.rt.maxClockSkewMs))))) throw new StudioWakeDeferred();
   return body(tx);
  }),
 };
 const repository = new ProductionRepository(claimDb, loop.address.accountId, {
  maxClockSkewMs: loop.rt.maxClockSkewMs,
  clock: () => {
   const now = loop.rt.clock();
   if ((wake !== undefined && now >= wake.untilMs) || (loop.untilMs !== undefined && now >= loop.untilMs)) throw new StudioWakeDeferred();
   return now;
  },
 });
 // A refresh claim names one invocation. The deterministic id of the advance path makes a second overlapping sweep's claim an idempotent replay of the first's live lease, so both would run the instrument.
 const claimId = `${STUDIO_LOOP_OWNER}:${action.id}:${action.epoch + 1}:${production.revision}${loop.refresh === true ? `:${globalThis.crypto.randomUUID()}` : ""}`;
 let lease: Lease | null;
 try { lease = await repository.claim(loop.address.productionId, action.id, production.revision, STUDIO_LOOP_OWNER, claimId, gateLeaseMs(loop.rt, unit, payload), loop.epoch); }
 catch (error) {
  if (error instanceof StudioWakeDeferred) { if (pastDeadline()) loop.deferred = true; return false; }
  // Another sweep withdrew the action between this sweep's read and its claim: nothing is claimed, and the check is the other sweep's to enqueue.
  if (loop.refresh === true && error instanceof StateConflict && error.message === "action not found") return false;
  throw error;
 }
 // The refresh's claim was refused because another worker holds a live lease: this visit is deferred (pending, no marker), whatever a later read of that lease says. The next sweep takes the action over once it lapses.
 if (lease === null) { if (loop.refresh === true) loop.deferred = true; return false; }
 try {
  const finished = await runGate(loop.db, loop.address, lease, production.revision, loop.rt, confirmed, loop.epoch, wake, loop.scope, loop.refresh === true ? { untilMs: loop.untilMs } : undefined);
  loop.actions.push({ actionId: action.id, gate, authority, step: "finished", result: finished.evidence.result });
  return true;
 } catch (error) {
  // The refresh ran this check and it did not pass: its action is deleted and its attempt recorded, so there is no claim left to release and no run to repeat.
  if (error instanceof StudioRefreshNotPassed) { loop.attempted?.add(action.id); return false; }
  if (error instanceof StudioWakeDeferred || (payload?.authority === "instrument" && payload.cost === "free")) {
   const current = await repository.getProduction(loop.address.productionId);
   if (current !== null) {
    const release = new ProductionRepository(loop.rt.releaseDb ?? loop.db, loop.address.accountId, { maxClockSkewMs: loop.rt.maxClockSkewMs, clock: loop.rt.clock });
    await release.release(loop.address.productionId, current.revision, lease).catch(() => undefined);
   }
  }
  if (error instanceof StudioWakeDeferred) {
   if (error instanceof StudioRefreshMoved) loop.moved = (loop.moved ?? 0) + 1;
   if (error instanceof StudioRefreshNotRunnable) loop.deferred = true;
   if (pastDeadline()) loop.deferred = true;
   return false;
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

/** Step: re-plan when the head binds an earlier plan revision and nothing that serializes work is outstanding: a held gate that never ran does not (L52, step 5; #283). */
async function replanIfBehind(loop: Loop): Promise<boolean> {
 const pointer = await readStudioPlanPointer(loop.db, loop.address);
 const head = await readStudioHead(loop.db, loop.address);
 if (pointer === null || head === null) return false;
 if (head.planRevision === pointer.revision && head.planDigest === pointer.digest) return false;
 if ((await studioSerializingActions(loop.db, loop.address)).length > 0) {
  loop.waiting.push({ step: "replan", reasons: ["an action is outstanding for this production"] });
  return false;
 }
 return (await replanStudioProduction(loop.db, loop.address, { clock: loop.rt.clock, expectedEpoch: loop.epoch })).replanned;
}

/** Enqueues one intent gate action. A refusal is recorded as a wait, and the step returns null. */
async function enqueueGate(loop: Loop, gate: string, authority: "instrument" | "agent", unit: StudioUnitRef = INTENT_UNIT, cost?: "free" | "judged"): Promise<Action | null> {
 if (loop.scope !== undefined && authority === "instrument" && cost === "judged" && loop.rt.shotAcceptance === undefined) {
  loop.waiting.push({ step: `${gate} instrument`, reasons: ["model-judged checks require metered admission"] });
  return null;
 }
 try {
  const origin = authority === "instrument" && cost === "judged" ? loop.rt.shotAcceptance : undefined;
  const accepted = origin === undefined ? null : await assertStudioShotAcceptanceOrigin(loop.db, loop.address, origin, loop.epoch);
  const holdId = accepted === null ? loop.scope?.release.holdId ?? (loop.holdNewGates ? loop.epoch : null)
   : accepted.authorizedEpoch === loop.epoch ? null : loop.scope?.release.holdId ?? loop.epoch;
  const enqueued = await enqueueStudioGateAction(
   loop.db,
   loop.address,
   { unit, gate: gate as EngineGate, authority, ...(cost === undefined ? {} : { cost }) },
   { release: loop.rt.release, clock: loop.refresh === true ? () => refreshClock(loop) : loop.rt.clock, maxClockSkewMs: loop.rt.maxClockSkewMs, expectedEpoch: loop.epoch, ...(holdId === null ? {} : { releaseHoldId: holdId }), ...(authority === "instrument" && cost === "judged" && loop.rt.shotAcceptance !== undefined ? { shotAcceptance: loop.rt.shotAcceptance } : {}) },
  );
  loop.actions.push({ actionId: enqueued.action.id, gate, authority, step: holdId === null ? "enqueued" : "held", result: null });
  return enqueued.action;
 } catch (error) {
  if (error instanceof StudioWorkStopped) throw error;
  // The refresh's deadline was reached inside the enqueue, before it wrote anything: the check is left for the next sweep.
  if (loop.refresh === true && error instanceof StudioWakeDeferred) { loop.deferred = true; return null; }
  // Another worker's live lease refuses the enqueue (an action is outstanding): this visit is deferred, whatever a later read of that lease says. Busy is for a blocker that will not clear by itself.
  if (loop.refresh === true && error instanceof StateConflict && error.message === "an action is outstanding for this production"
   && (await outstandingStudioActions(loop.db, loop.address)).some((other) => other.status === "running" && other.expiresAtMs !== null && other.expiresAtMs > loop.rt.clock() - loop.rt.maxClockSkewMs)) loop.deferred = true;
  if (error instanceof StudioControllerRefused || error instanceof StateConflict) {
   if ((loop.scope !== undefined || loop.holdNewGates) && error instanceof StateConflict && error.message === "an action is outstanding for this production") {
    const blocker = (await outstandingStudioActions(loop.db, loop.address))[0];
    if (blocker !== undefined && await gateNeedsReview(loop, blocker) && !loop.actions.some((item) => item.actionId === blocker.id && item.step === "held")) {
     loop.actions.push({ actionId: blocker.id, gate, authority, step: "held", result: null });
    }
   }
   loop.waiting.push({ step: `${gate} ${authority}`, reasons: reasonsOf(error) });
   return null;
  }
  throw error;
 }
}

/** How a wait names a gate: the gate for the intent, the unit and the gate for any other unit. */
const waitLabel = (unit: StudioUnitRef, gate: string): string => unit.id === INTENT_UNIT.id ? gate : `${unit.id} ${gate}`;

/** Step: run each intent instrument gate that has no evidence on its live binding (L51, L52 step 6). */
async function enqueueInstrumentGates(loop: Loop, costs: readonly ("free" | "judged")[] = ["free", "judged"]): Promise<boolean> {
 let changed = false;
 for (const gate of studioInstrumentGates()) {
  for (const cost of costs) {
   if (await enqueueUnitInstrumentGate(loop, INTENT_UNIT, INTENT_STATION, gate, cost)) changed = true;
  }
 }
 return changed;
}

/**
 * One gate of one unit, one cost class: enqueue its instrument action when the gate's binding is live and no evidence stands on it, and
 * run the action (L51, L52). Returns true when the pass wrote anything. The intent and the passages and bridges of a production use it.
 */
async function enqueueUnitInstrumentGate(loop: Loop, unit: StudioUnitRef, station: string, gate: string, cost: "free" | "judged"): Promise<boolean> {
 const view = await currentView(loop);
 if (!view.state.policy.gates.some((record) => record.station === station && record.unitKind === unit.kind && record.gate === gate && record.authorities.includes("instrument"))) return false;
 const nodes = nodesOfCost(view.state, unit, gate, cost);
 if (nodes.length === 0) return false;
 if (!requiredArtifactsCurrent(view.state, nodes)) return false;
 const bound = studioGateBinding(view.state, unit, gate as EngineGate, "instrument", { cost, instruments: nodes.map((node) => node.instrument) });
 if (!bound.ok) {
  loop.waiting.push({ step: `${waitLabel(unit, gate)} instrument`, reasons: bound.reasons });
  return false;
 }
 if (instrumentEvidenceOn(view, unit, gate, cost, bound.binding).length > 0) return false;
 if (loop.scope !== undefined && cost === "judged" && loop.rt.shotAcceptance === undefined) {
  loop.waiting.push({ step: `${waitLabel(unit, gate)} instrument`, reasons: ["model-judged checks require metered admission"] });
  return false;
 }
 if (loop.scope !== undefined || loop.holdNewGates) {
  const pending = (await outstandingGateActions(loop)).find((item) => {
   const payload = payloadOf(item, loop.address.productionId);
   return payload?.authority === "instrument" && payload.unitId === unit.id && payload.gate === gate
    && payload.cost === cost && digestOf(payload.binding) === digestOf(bound.binding);
  });
  if (pending !== undefined) {
   if (await gateNeedsReview(loop, pending)
    && !loop.actions.some((item) => item.actionId === pending.id && item.step === "held")) {
    loop.actions.push({ actionId: pending.id, gate, authority: "instrument", step: "held", result: null });
   }
   return false;
  }
 }
 const action = await enqueueGate(loop, gate, "instrument", unit, cost);
 if (action === null) return false;
 if (loop.scope !== undefined || loop.holdNewGates) return true;
 if (await claimAndRun(loop, action, gate, "instrument")) return true;
 loop.waiting.push({ step: `${waitLabel(unit, gate)} instrument`, reasons: ["the action could not be claimed"] });
 return false;
}

/**
 * Runs the free intent instruments whose live binding has no evidence, before an agent read is judged. The art-director
 * reads of a study need the board's instrument evidence for the binding the study finished on, and the refresh that
 * previously supplied it runs only from the release refresh. Free only: a judged (model) instrument never runs here.
 * Writes nothing once that evidence exists, and nothing under an epoch, a scope or a preview.
 */
export async function runFreeIntentInstruments(db: StateDatabase, address: StudioAddress, runtime: StudioAdvanceRuntime): Promise<void> {
 const fenced = await fenceStudioWorkDatabase(db, address, runtime.expectedEpoch);
 if (fenced.epoch !== null || runtime.scope !== undefined) return;
 const loop: Loop = { db: fenced.db, address, epoch: null, rt: resolve(runtime), actions: [], waiting: [], intentStarted: false };
 await requireStudio(loop.db, address);
 await enqueueInstrumentGates(loop, ["free"]);
}

/** Step: enqueue the agent assessment for each gate whose instruments passed on the live binding (L87). */
async function enqueueAgentGates(loop: Loop): Promise<boolean> {
 let changed = false;
 for (const gate of studioAgentGates()) {
  if (await enqueueUnitAgentGate(loop, INTENT_UNIT, INTENT_STATION, gate, gate)) changed = true;
 }
 return changed;
}

/**
 * One agent gate of one unit: enqueue its action once the instrument gate `after` has passed, deciding, on the live binding (L87). For an
 * intent gate that is the same gate; for the review of a passage or a bridge it is the gate that measures the join.
 */
async function enqueueUnitAgentGate(loop: Loop, unit: StudioUnitRef, station: string, gate: string, after: string): Promise<boolean> {
 const view = await currentView(loop);
 if (!view.state.policy.gates.some((record) => record.station === station && record.unitKind === unit.kind && record.gate === gate && record.authorities.includes("agent"))) return false;
 const bound = studioGateBinding(view.state, unit, gate as EngineGate, "agent");
 if (!bound.ok) {
  loop.waiting.push({ step: `${waitLabel(unit, gate)} agent`, reasons: bound.reasons });
  return false;
 }
 const groups = view.evaluation?.units.find((item) => item.unit.id === unit.id)?.instrumentBindings[after];
 if (groups === undefined || !Object.entries(groups).every(([cost, binding]) => instrumentEvidenceOn(view, unit, after, cost as "free" | "judged", binding).some((item) => item.result === "pass" && item.instrumentAvailable && item.decides !== false))) return false;
 if (evidenceOn(view.run, gate, "agent", bound.binding, unit.id).length > 0) return false;
 const confirmed = await loadStudioCheckCalls(loop.db, loop.rt.release, loop.rt.deps.catalog ?? []);
 const nodes = studioEvidenceNodes(view.state).filter((node) => node.unitKind === unit.kind && node.gate === gate && node.authority === "agent");
 const standing = { release: loop.rt.release, confirmed, catalog: loop.rt.deps.catalog ?? [], mediaOf: (node: StudioEvidenceNode) => studioSubjectMedia({ state: view.state, unit, node }) };
 const blocked = nodes.find((node) => studioAuthorityUnarmed({ ...standing, nodes: [node] }))
  // An unconfirmed join review requires a person instead of queueing a machine read.
  ?? (unit.kind === "passage" || unit.kind === "bridge"
   ? nodes.find((node) => !studioAuthorityDecides({ ...standing, nodes: [node] }))
   : undefined);
 if (blocked !== undefined) {
  loop.waiting.push({ step: `${waitLabel(unit, gate)} agent`, reasons: [`unarmed: ${blocked.instrument}`] });
  return false;
 }
 const key = digestOf(bound.binding);
 const outstanding = await outstandingGateActions(loop);
 const pending = outstanding.find((action) => {
  const payload = payloadOf(action, loop.address.productionId);
  return payload !== null && payload.unitId === unit.id && payload.gate === gate && payload.authority === "agent" && digestOf(payload.binding) === key;
 });
 if (pending) {
  if ((loop.scope !== undefined || loop.holdNewGates) && await gateNeedsReview(loop, pending)
   && !loop.actions.some((item) => item.actionId === pending.id && item.step === "held")) {
   loop.actions.push({ actionId: pending.id, gate, authority: "agent", step: "held", result: null });
  }
  return false;
 }
 if (outstanding.length > 0) {
  if ((loop.scope !== undefined || loop.holdNewGates) && await gateNeedsReview(loop, outstanding[0]!) && !loop.actions.some((item) => item.actionId === outstanding[0]!.id && item.step === "held")) {
   loop.actions.push({ actionId: outstanding[0]!.id, gate, authority: "agent", step: "held", result: null });
  }
  loop.waiting.push({ step: `${waitLabel(unit, gate)} agent`, reasons: ["an action is outstanding for this production"] });
  return false;
 }
 return (await enqueueGate(loop, gate, "agent", unit)) !== null;
}

/** What the passage and bridge gate step asks of the loop: the same two steps the intent uses, one unit at a time. */
function joinGateSteps(loop: Loop): StudioJoinGateSteps {
 return {
  instrument: async (unit, gate) => {
   let changed = false;
   for (const cost of ["free", "judged"] as const) if (await enqueueUnitInstrumentGate(loop, unit, JOIN_STATION, gate, cost)) changed = true;
   return changed;
  },
  agent: (unit, gate, after) => enqueueUnitAgentGate(loop, unit, JOIN_STATION, gate, after),
 };
}

/** One pass (L52). Returns true when the pass wrote anything. Every step reads the state it needs fresh. */
async function onePass(loop: Loop): Promise<boolean> {
 loop.waiting = [];
 let changed = false;
 let pendingIntent = false;
 if (loop.scope !== undefined) {
  const { assertStudioReplayScope } = await import("./after-act.ts");
  await assertStudioReplayScope(loop.db, loop.address, loop.epoch, loop.scope);
  try {
   const recompiled = await recompileStudioPlan(loop.db, loop.address, {
    clock: loop.rt.clock, expectedEpoch: loop.epoch, reviewedCompile: loop.scope.release.intent?.compile ?? null,
   });
   if (recompiled.changed) changed = true;
  } catch (error) {
   if (!(error instanceof StudioIntentBindingChanged)) throw error;
   pendingIntent = true;
  }
 } else {
  const recompiled = await recompileStudioPlan(loop.db, loop.address, { clock: loop.rt.clock, expectedEpoch: loop.epoch });
  if (recompiled.changed) changed = true;
 }
 let production = await requireStudio(loop.db, loop.address);
 if (!isStudioStarted(production)) {
  const pointer = await readStudioPlanPointer(loop.db, loop.address);
  if (pointer === null) {
   if (pendingIntent) throw new (await import("./after-act.ts")).StudioFollowOnHeld();
   return changed;
  }
  const approved = loop.scope?.release.intent?.start?.plan;
  if (loop.scope !== undefined && (!approved || approved.revision !== pointer.revision || approved.digest !== pointer.digest)) pendingIntent = true;
  else {
   try {
    await startStudioIntent(loop.db, loop.address, { clock: loop.rt.clock, expectedEpoch: loop.epoch, ...(approved === undefined ? {} : { reviewedPlan: approved }) });
    loop.intentStarted = true;
    changed = true;
   } catch (error) {
    if (error instanceof StudioWorkStopped || loop.scope === undefined || !(error instanceof StateConflict || error instanceof StudioControllerRefused)) throw error;
    production = await requireStudio(loop.db, loop.address);
    if (!isStudioStarted(production)) pendingIntent = true;
   }
  }
  if (!isStudioStarted(await requireStudio(loop.db, loop.address))) {
   if (pendingIntent) throw new (await import("./after-act.ts")).StudioFollowOnHeld();
   return changed;
  }
 }
 if (await finishStaleAgentActions(loop)) changed = true;
 if (await runOutstandingInstrumentActions(loop)) changed = true;
 if (loop.scope === undefined) {
  if (await replanIfBehind(loop)) changed = true;
 } else {
  const [head, pointer] = await Promise.all([readStudioHead(loop.db, loop.address), readStudioPlanPointer(loop.db, loop.address)]);
  if (head === null || pointer === null) pendingIntent = true;
  else if (head.planRevision !== pointer.revision || head.planDigest !== pointer.digest) {
   const approved = loop.scope.release.intent?.replan;
   if (!approved || approved.from.planRevision !== head.planRevision || approved.from.planDigest !== head.planDigest
    || approved.to.revision !== pointer.revision || approved.to.digest !== pointer.digest
    || await reviewedReplanBlocked(loop)) pendingIntent = true;
   else {
    try {
     if ((await replanStudioProduction(loop.db, loop.address, { clock: loop.rt.clock, expectedEpoch: loop.epoch, reviewedReplan: approved })).replanned) changed = true;
    } catch (error) {
     if (error instanceof StudioWorkStopped || !(error instanceof StateConflict || error instanceof StudioControllerRefused)) throw error;
     pendingIntent = true;
    }
   }
  }
 }
 if (!pendingIntent) {
  if (await enqueueInstrumentGates(loop)) changed = true;
  if (await enqueueAgentGates(loop)) changed = true;
  // Passages and bridges are produce units: the run holds them only once the intent is locked.
  const joined = await currentView(loop);
  if (joined.evaluation?.units.some((item) => item.unit.kind === "passage" || item.unit.kind === "bridge") === true
   && await enqueueStudioJoinGateActions(joinGateSteps(loop), joined.state)) changed = true;
 }
 if (pendingIntent) throw new (await import("./after-act.ts")).StudioFollowOnHeld();
 return changed;
}

/**
 * Advances a studio production by one call's worth of passes (L52). Refuses an outbox-v2 or absent production before
 * writing anything. Passes repeat until one changes nothing; a call that still changes the production after
 * STUDIO_LOOP_MAX_PASSES refuses. The facade calls this after the create and after an accepted proposal (B11).
 */
export async function advanceStudio(db: StateDatabase, address: StudioAddress, runtime: StudioAdvanceRuntime): Promise<StudioAdvance> {
 const fenced = await fenceStudioWorkDatabase(db, address, runtime.expectedEpoch);
 db = runtime.scope === undefined ? fenced.db : (await import("./after-act.ts")).fenceStudioReplayDatabase(fenced.db, address, fenced.epoch, runtime.scope);
 await requireStudio(db, address);
 const loop: Loop = { db, address, epoch: fenced.epoch, rt: resolve(runtime), actions: [], waiting: [], intentStarted: false, ...(runtime.scope === undefined ? {} : { scope: runtime.scope }), ...(runtime.holdNewGates && fenced.epoch !== null && runtime.scope === undefined ? { holdNewGates: true as const } : {}) };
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

/** Run only the instrument actions reviewed in one Resume act, never a loop pass or discovery. */
export async function resumeStudioInstrumentGates(
 db: StateDatabase, address: StudioAddress, gates: readonly StudioResumeGate[],
 runtime: StudioAdvanceRuntime & { readonly expectedEpoch: string | null; readonly untilMs: number },
): Promise<void> {
 if (!Number.isSafeInteger(runtime.untilMs) || runtime.untilMs < 0) throw new StateConflict("invalid resume wake deadline");
 const fenced = await fenceStudioWorkDatabase(db, address, runtime.expectedEpoch);
 const loop: Loop = { db: fenced.db, address, epoch: fenced.epoch, rt: resolve(runtime), actions: [], waiting: [], intentStarted: false, ...(runtime.scope === undefined ? {} : { scope: runtime.scope }) };
 await requireStudio(loop.db, address);
 const release = await readStudioReviewedRelease(loop.db, address, loop.epoch);
 if (release === null) return;
 for (const reviewed of gates) {
  if (loop.rt.clock() >= runtime.untilMs) return;
  await assertStudioWorkActive(loop.db, address, loop.epoch);
  const action = await loop.db.get<Action>(hostedActionPath(address.accountId, reviewed.actionId));
  const payload = action === null ? null : payloadOf(action, address.productionId);
  const now = loop.rt.clock();
  if (action?.id !== reviewed.actionId || action.fingerprint !== reviewed.fingerprint || action.paid !== false || payload?.authority !== "instrument" || payload.cost !== "free"
   || !release.instrumentGates.some((item) => item.actionId === reviewed.actionId && item.fingerprint === reviewed.fingerprint)
   || typeof payload.gate !== "string" || typeof payload.unitId !== "string"
   || (action.status !== "pending" && !(action.status === "running"
    && action.expiresAtMs !== null && action.expiresAtMs <= now - loop.rt.maxClockSkewMs))) continue;
  await claimAndRun(loop, action, payload.gate, "instrument", false, { reviewed, untilMs: runtime.untilMs });
 }
}

/** The free instrument gates a unit kind runs, in the graph's order. */
function freeInstrumentGatesOf(state: StudioBindingState, unit: StudioUnitRef): string[] {
 return [...new Set(studioEvidenceNodes(state).filter((node) => node.unitKind === unit.kind && node.authority === "instrument"
  && Object.hasOwn(STUDIO_INSTRUMENTS(), node.instrument)).map((node) => node.gate))];
}

/**
 * Whether a gate's free check may be enqueued on this unit now, apart from outstanding actions and the work epoch: the refusals
 * `enqueueStudioGateAction` meets that mean the unit has not begun (a wait, a still with no current still, a cut lock with no current edit
 * decision, an assembly before the cut lock has passed). It reads the same facts as the controller's own check of them (controller.ts
 * `gateRunReasons`, which this file cannot import without moving the technique pins), and the loop test that compares the two keeps them equal.
 */
function gateMayRun(view: StudioProductionView, evaluation: StudioEvaluation, unit: StudioUnitRef, gate: string): boolean {
 const judged = evaluation.units.find((item) => item.unit.id === unit.id);
 if (judged !== undefined && Object.hasOwn(judged.waiting, gate)) return false;
 const shotId = unit.params["shotId"];
 if (gate === "still" && unit.kind === "shot" && shotId !== undefined) {
  const candidate = studioCandidate(view.state, "shot-still", shotId);
  if (!candidate.ok || !candidate.current) return false;
 }
 if (gate === "cut_lock") {
  if (!studioArtifactCurrency(view.state, "edit-decision").current) return false;
  if (studioStageRequiresRenderedGateInputs("cut") && !studioArtifactCurrency(view.state, "cut-proxy").current) return false;
 }
 if (gate === "assembly") {
  if (gateStatusOf(evaluation.graph, CUT_UNIT.id, "cut_lock") !== "passed") return false;
  if (studioStageRequiresRenderedGateInputs("qc") && !["program-mix", "finished-cut"].every((artifactId) => studioArtifactCurrency(view.state, artifactId).current)) return false;
 }
 return true;
}

/**
 * `gateMayRun`, and for an assembly also a readable finished render (rt.editorialEvidence ?? the loader's read of the evaluated state): the refresh's one attempt at a check is never spent where the
 * check cannot run under the current pins (a cut lock held by its take, an assembly with no committed render). Refresh only: ordinary runners keep their behaviour.
 */
async function refreshMayRun(loop: Loop, view: StudioProductionView, evaluation: StudioEvaluation, unit: StudioUnitRef, gate: string): Promise<boolean> {
 if (!gateMayRun(view, evaluation, unit, gate)) return false;
 if (gate !== "assembly") return true;
 return (loop.rt.editorialEvidence ?? await loop.rt.editorialEvidenceFor?.(view.state)) !== undefined;
}
/**
 * Whether one unit's free instrument check is owed, and the outstanding action that would run it when one is enqueued already. This is the
 * one predicate the refresh pass and its post-check share: the unit has free instrument nodes for the gate under the live policy, their
 * required artifacts are current, the free binding exists, no instrument evidence sits on that binding, and either an action for that
 * binding is enqueued or the gate may be enqueued now. A gate that may not run yet (no current still, no current edit decision, a wait)
 * is not stale: it has not begun, so it owes nothing.
 */
async function owedFreeCheck(loop: Loop, unit: StudioUnitRef, gate: string): Promise<{ readonly pending: Action | undefined; readonly attempted: boolean } | null> {
 const view = await currentView(loop);
 if (!view.state.policy.gates.some((record) => record.unitKind === unit.kind && record.gate === gate && record.authorities.includes("instrument"))) return null;
 const nodes = nodesOfCost(view.state, unit, gate, "free");
 if (nodes.length === 0 || !requiredArtifactsCurrent(view.state, nodes)) return null;
 const bound = view.evaluation?.units.find((item) => item.unit.id === unit.id)?.instrumentBindings[gate]?.free;
 if (bound === undefined || instrumentEvidenceOn(view, unit, gate, "free", bound).length > 0) return null;
 if (view.evaluation === null || !await refreshMayRun(loop, view, view.evaluation, unit, gate)) return null;
 const pending = await outstandingFreeAction(loop, unit, gate, bound);
 // The id the enqueue would write (controller.ts), so a check the refresh already ran is recognised whether or not its action is still there.
 const id = pending?.id ?? hostedActionId(loop.address.productionId, `gate/${unit.id}/${gate}/instrument`, digestOf(bound));
 return { pending, attempted: loop.attempted?.has(id) === true };
}

/** The outstanding free instrument action already enqueued for this binding, if any. */
async function outstandingFreeAction(loop: Loop, unit: StudioUnitRef, gate: string, bound: WorkflowBinding): Promise<Action | undefined> {
 return (await outstandingGateActions(loop)).find((action) => {
  const payload = payloadOf(action, loop.address.productionId);
  return payload !== null && payload.authority === "instrument" && payload.unitId === unit.id
   && payload.gate === gate && payload.cost === "free" && digestOf(payload.binding) === digestOf(bound);
 });
}

/** A free instrument check a production owes, and whether another worker's live claim holds it back. */
export interface StudioOwedFreeCheck {
 readonly unitId: string;
 readonly gate: string;
 readonly heldByLiveClaim: boolean;
 /** The refresh already ran this check in this incarnation and it did not pass: it stays owed and is not run again. */
 readonly attempted: boolean;
}

/**
 * Every free instrument check a production owes now, by the predicate `refreshStudioChecks` runs by. It reads and never writes. An owed check
 * is held by a live claim when any action of the production is running under a lease that has not expired: a running action serializes
 * the production's other work (only a pending agent action coexists with a free check), so no owed check can start until it ends.
 */
export async function owedStudioFreeChecks(db: StateDatabase, address: StudioAddress, runtime: StudioAdvanceRuntime): Promise<readonly StudioOwedFreeCheck[]> {
 const fenced = await fenceStudioWorkDatabase(db, address, runtime.expectedEpoch);
 await requireStudio(fenced.db, address);
 const loop: Loop = { db: fenced.db, address, epoch: fenced.epoch, rt: resolve(runtime), actions: [], waiting: [], intentStarted: false, ...(runtime.refreshAttempts === undefined ? {} : { attempted: runtime.refreshAttempts.attempted }), ...(runtime.scope === undefined ? {} : { scope: runtime.scope }) };
 const initial = await currentView(loop);
 const owed: StudioOwedFreeCheck[] = [];
 if (initial.evaluation === null) return owed;
 const now = loop.rt.clock();
 const heldByLiveClaim = (await outstandingStudioActions(loop.db, address)).some((action) =>
  action.status === "running" && action.expiresAtMs !== null && action.expiresAtMs > now - loop.rt.maxClockSkewMs);
 for (const evaluated of initial.evaluation.units) {
  for (const gate of freeInstrumentGatesOf(initial.state, evaluated.unit)) {
   const owedCheck = await owedFreeCheck(loop, evaluated.unit, gate);
   if (owedCheck !== null) owed.push({ unitId: evaluated.unit.id, gate, heldByLiveClaim, attempted: owedCheck.attempted });
  }
 }
 return owed;
}

/** The free gate binding of one unit's gate as `runGate` rebuilds it for a free action. The withdrawal and the executor share it, so they cannot disagree on whether an action's binding is the live one. */
function freeGateBindingOf(state: StudioBindingState, unit: StudioUnitRef, gate: string): StudioGateBindingResult {
 const group = { cost: "free" as const, instruments: nodesOfCost(state, unit, gate, "free").map((node) => node.instrument) };
 return studioGateBinding(state, unit, gate as EngineGate, "instrument", group);
}

/**
 * Withdraws the free instrument actions an earlier release left enqueued on a binding that is no longer live, by deleting the action document: the
 * enqueue undone, with nothing settled and no evidence written. The controller refuses every new gate while any gate action is outstanding, and an
 * action is enqueued on the binding of the release that enqueued it, so a sweep that died after enqueueing under one release would otherwise leave
 * that action blocking every check the next release owes. A settled action can never be retried (its id is derived from the binding, and a settled
 * action stops the id being enqueued again), so the withdrawal leaves none: the id is free, and whichever release finds that binding live enqueues it.
 *
 * Only an action no one holds: a pending one, or a running one whose lease lapsed by this sweep's clock, which no work epoch, release hold or
 * agent work refers to, on a production under no work epoch. The transaction reads it again, and leaves it when it moved, when its lease is live
 * or when the production's artifacts or reviews moved since the binding was read. It is invisible to a person: an action document is outside the
 * production document the live feed and the stage views read.
 */
async function withdrawObsoleteFreeActions(loop: Loop): Promise<void> {
 if (loop.epoch !== null) return;
 // Everything the withdrawal decides by is read first and compared again in the deleting transaction: the production's revision and head move with every
 // enqueue and finish, so a check enqueued, or a prerequisite finished, between these reads and the delete leaves the action where it is.
 const productionBefore = await studioProduction(loop.db, loop.address);
 const headBefore = digestOf(await readStudioHead(loop.db, loop.address));
 const fence = await studioCommitFence(loop.db, loop.address);
 const view = await currentView(loop);
 for (const action of await outstandingGateActions(loop)) {
  const payload = payloadOf(action, loop.address.productionId);
  if (payload === null || payload.authority !== "instrument" || payload.cost !== "free" || action.paid !== false) continue;
  if ((action.authorizedEpoch ?? null) !== null || action.studioWorkId !== undefined || action.releaseHoldId !== undefined) continue;
  const unit = studioUnitOf(payload.unitId);
  if (unit === null) continue;
  if (action.status === "running" && !(action.expiresAtMs !== null && action.expiresAtMs <= loop.rt.clock() - loop.rt.maxClockSkewMs)) continue;
  const live = freeGateBindingOf(view.state, unit, payload.gate);
  if (live.ok && digestOf(live.binding) === digestOf(payload.binding) && (view.evaluation === null || await refreshMayRun(loop, view, view.evaluation, unit, payload.gate))) continue;
  try {
   await loop.db.transaction(async (tx) => {
    await assertStudioWorkActive(tx, loop.address, null);
    const path = hostedActionPath(loop.address.accountId, action.id);
    const current = await tx.get<Action>(path);
    if (current === null) return;
    // The whole document, not some of its fields: an action re-created under the same id, or one that moved in any way, is not the one that was judged obsolete.
    if (digestOf(current) !== digestOf(action)) return;
    const now = refreshClock(loop);
    if (current.status === "running" && !(current.expiresAtMs !== null && current.expiresAtMs <= now - loop.rt.maxClockSkewMs)) return;
    const productionNow = await tx.get<Production>(hostedProductionPath(loop.address.accountId, loop.address.productionId));
    if (productionNow === null || productionNow.revision !== productionBefore.revision || digestOf(await readStudioHead(tx, loop.address)) !== headBefore) return;
    if (!sameStudioCommitFence(await studioCommitFence(tx, loop.address), fence)) return;
    // The fence reads above can take the rest of the window: the deadline is read again right before the delete, so a withdrawal never lands after it.
    refreshClock(loop);
    tx.delete(path);
   });
  } catch (error) {
   if (error instanceof StudioWakeDeferred) { loop.deferred = true; return; }
   throw error;
  }
 }
}

/**
 * Refreshes only stale free instrument evidence. It never starts an agent read, paid model step, replan or decision. With `untilMs`, no
 * claim is taken and no instrument is dispatched once the clock reaches it, and the result says `deferred` when a check that was owed was left for that reason.
 */
export async function refreshStudioChecks(db: StateDatabase, address: StudioAddress, runtime: StudioAdvanceRuntime & { readonly untilMs?: number }): Promise<StudioAdvance & { readonly deferred?: true }> {
 const fenced = await fenceStudioWorkDatabase(db, address, runtime.expectedEpoch);
 db = fenced.db;
 await requireStudio(db, address);
 const loop: Loop = { db, address, epoch: fenced.epoch, rt: resolve(runtime), actions: [], waiting: [], intentStarted: false, refresh: true, attempted: runtime.refreshAttempts?.attempted ?? new Set<string>(), ...(runtime.untilMs === undefined ? {} : { untilMs: runtime.untilMs }), ...(runtime.scope === undefined ? {} : { scope: runtime.scope }) };
 // A check that runs can move the binding of a check that depends on it (a take reads its still's approval), so the pass repeats until it runs nothing. A check the refresh already ran in
 // this incarnation and did not record is attempted never again: it stays owed.
 let passes = 0, lastPassRan = false;
 for (; passes < STUDIO_REFRESH_MAX_PASSES && loop.deferred !== true; passes++) {
  // The deadline is checked before anything else of a pass: before the withdrawal, the scan and the clearing of the waits, so a wait an earlier attempt recorded survives it.
  if (loop.untilMs !== undefined && loop.rt.clock() >= loop.untilMs) { loop.deferred = true; break; }
  lastPassRan = false;
  await withdrawObsoleteFreeActions(loop);
  if (loop.deferred === true) break;
  const view = await currentView(loop);
  if (view.evaluation === null) break;
  // An action already enqueued for a live binding runs first: while it is outstanding no other check can be enqueued.
  const owedNow: { readonly unit: StudioUnitRef; readonly gate: string; readonly pending: Action | undefined }[] = [];
  for (const evaluated of view.evaluation.units) {
   for (const gate of freeInstrumentGatesOf(view.state, evaluated.unit)) {
    const owedCheck = await owedFreeCheck(loop, evaluated.unit, gate);
    if (owedCheck !== null && !owedCheck.attempted) owedNow.push({ unit: evaluated.unit, gate, pending: owedCheck.pending });
   }
  }
  if (owedNow.length === 0) break;
  owedNow.sort((a, b) => Number(a.pending === undefined) - Number(b.pending === undefined));
  loop.waiting = [];
  const movedBefore = loop.moved ?? 0;
  const ranBefore = loop.actions.length;
  for (const { unit, gate } of owedNow) {
   const owedCheck = await owedFreeCheck(loop, unit, gate);
   if (owedCheck === null || owedCheck.attempted) continue;
   if (loop.untilMs !== undefined && loop.rt.clock() >= loop.untilMs) {
    loop.deferred = true;
    break;
   }
   const pending = owedCheck.pending;
   if (pending !== undefined) {
    await claimAndRun(loop, pending, gate, "instrument", true);
   } else if (loop.epoch === null) {
    const action = await enqueueGate(loop, gate, "instrument", unit, "free");
    if (action !== null) await claimAndRun(loop, action, gate, "instrument", true);
   }
   if (loop.deferred === true) break;
  }
  lastPassRan = loop.actions.length > ranBefore || (loop.moved ?? 0) > movedBefore;
  if (!lastPassRan) break;
 }
 // A dependency chain longer than the pass limit is continued by the next visit, not abandoned: the pass that ran the last allowed round ran something, and more may now be owed.
 if (loop.deferred !== true && passes >= STUDIO_REFRESH_MAX_PASSES && lastPassRan) loop.deferred = true;
 await assertStudioWorkActive(db, address, loop.epoch);
 const pointer = await readStudioPlanPointer(db, address);
 return { passes: 1, intentStarted: false, planRevision: pointer?.revision ?? null, actions: loop.actions, waiting: loop.waiting, ...(loop.deferred === true ? { deferred: true as const } : {}) };
}

/**
 * One transaction that ends the refresh's attempt at a check that did not pass: the production is present and not terminal, the work epoch is the lease's, the action is held under exactly this
 * lease (epoch, owner, claim id, work epoch, unexpired: assertStudioLease) and unpaid, the attempt is recorded, and the action is deleted. Reads come before writes. A lease that lapsed and was
 * taken over cannot delete its replacement's action or write a receipt: the whole transaction fails and the caller releases what it holds (nothing, then).
 */
async function withdrawRefreshAttempt(db: StateDatabase, address: StudioAddress, lease: Lease, rt: Resolved): Promise<void> {
 try {
  await db.transaction(async (tx) => {
   const production = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
   if (production === null || production.status === "completed" || production.status === "cancelled") throw new StateConflict("production is terminal or absent");
   await assertStudioWorkActive(tx, address, lease.workEpoch ?? null);
   const path = hostedActionPath(address.accountId, lease.actionId);
   const current = await tx.get<Action>(path);
   assertStudioLease(current, lease, address.productionId, rt.clock(), rt.maxClockSkewMs);
   if (current.paid) throw new StateConflict("a paid action is never withdrawn");
   await rt.refreshAttempts?.record(tx, lease.actionId);
   tx.delete(path);
  });
 } catch (error) {
  if (error instanceof StateConflict) throw new StudioWakeDeferred();
  throw error;
 }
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

export type StudioGateInstrumentQuote =
 | { readonly hold: string }
 | { readonly slots: readonly Extract<StudioShotAcceptedWorkSlot, { kind: "gate_instrument" }>[];
     readonly evidence: readonly { readonly path: string; readonly digest: string }[];
     readonly actionFacts: readonly StudioActionSetFact[];
     revalidate(reader: StateTransaction): Promise<"holds" | "moved" | "unsupported"> };

/** Quote complete judged groups without dispatching an instrument or contacting a provider. */
export async function quoteStudioGateInstruments(
 rt: StudioRuntime, address: StudioAddress, state: StudioBindingState, unit: StudioUnitRef,
 required: readonly StudioEvidenceNode[], confirmed: StudioConfirmedChecks, catalog: readonly CatalogEntry[],
): Promise<StudioGateInstrumentQuote> {
 const quote = rt.measure?.quoteJudged;
 if (quote === undefined) return { hold: "The judged request quote is unavailable." };
 if (state.release === null) return { hold: "The judged gate release is unavailable." };
 const release = state.release;
 const actionRecorder = studioActionSetRecorder(address);
 const observed = new Map<string, string>();
 const remember = <T>(path: string, value: T | null): T | null => {
  const digest = studioDigest(value), previous = observed.get(path);
  if (previous !== undefined && previous !== digest) throw new StateConflict("judged quote moved");
  observed.set(path, digest);
  return value;
 };
 const db: StateDatabase = {
  async get<T>(path: string) { return remember(path, await rt.db.get<T>(path)); },
  async listActions(accountKey, productionId) {
   if (accountKey !== hostedAccountKey(address.accountId) || productionId !== address.productionId) throw new StateConflict("judged quote scope changed");
   await db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
   const actions = await rt.db.listActions(accountKey, productionId);
   actionRecorder.record(accountKey, productionId, actions);
   for (const action of actions) {
    if (action.productionId !== productionId || studioDigest(await db.get<Action>(hostedActionPath(address.accountId, action.id))) !== studioDigest(action)) throw new StateConflict("judged quote moved");
   }
   await db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
   return actions;
  },
  transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => rt.db.transaction((tx) => body({
   get: async <V>(path: string) => remember(path, await tx.get<V>(path)),
   create() { throw new StateConflict("judged quote cannot write"); },
   set() { throw new StateConflict("judged quote cannot write"); },
   delete() { throw new StateConflict("judged quote cannot write"); },
  })),
 };
 const slots: Extract<StudioShotAcceptedWorkSlot, { kind: "gate_instrument" }>[] = [];
 const identities = new Set<string>();
 try {
  const actions = await db.listActions(hostedAccountKey(address.accountId), address.productionId);
  for (const gate of new Set(required.map((node) => node.gate))) {
   const nodes = nodesOfCost(state, unit, gate, "judged");
   if (nodes.length === 0 || required.some((node) => node.gate === gate && !nodes.some((candidate) => studioDigest(candidate) === studioDigest(node)))) return { hold: "The judged gate group changed." };
   if (actions.some((action) => { const payload = payloadOf(action, address.productionId); return payload?.unitId === unit.id && payload.gate === gate && payload.authority === "instrument" && payload.cost === "judged"; })) return { hold: "An existing judged gate needs subject-level evidence before acceptance." };
   if (!requiredArtifactsCurrent(state, nodes)) return { hold: "A judged gate requires missing or stale inputs." };
   const bound = studioGateBinding(state, unit, gate as EngineGate, "instrument", { cost: "judged", instruments: nodes.map((node) => node.instrument) });
   if (!bound.ok) return { hold: "The judged gate binding is unavailable." };
   const bindingDigest = studioDigest(bound.binding);
   const ran = new Set<string>();
   for (const node of nodes) {
    const form = formOf(state);
    if (form !== null && node.requiredFor !== undefined && !node.requiredFor.includes(form as StudioProductionForm)) continue;
    if (ran.has(node.instrument)) continue;
    ran.add(node.instrument);
    const entry = STUDIO_INSTRUMENTS()[node.instrument];
    if (entry?.kind !== "media") return { hold: "A judged gate instrument has no media expansion." };
    const station = creativeStationSchema.safeParse(node.station);
    if (!station.success) return { hold: "A judged gate has no requesting station." };
    const subjects = entry.subject(state, unit);
    if ("unavailable" in subjects) return { hold: subjects.unavailable };
    if (subjects.subjects.length === 0) {
     if (entry.emptyMeansNotApplicable === true) continue;
     return { hold: "A judged gate has no required subject." };
    }
    for (const subject of subjects.subjects) {
     const standing = studioCheckStanding({ node, medium: subject.medium, release, confirmed, judgeModel: null, catalog, judged: false });
     const arming = studioCheckArming({ node, medium: subject.medium, release, confirmed, catalog });
     if ("holds" in standing || arming?.judge == null) return { hold: "A judged gate is not armed." };
     const checks = Object.keys(entry.labels).filter((check) => !entry.judged.includes(check) || (node.decides !== "never" && arming.checks.includes(check)));
     const expanded = expandStudioMediaOperation(entry, subject, { checks, judge: arming.judge });
     if (expanded === null) return { hold: "A judged instrument cannot expand its requests." };
     for (const request of expanded) {
      if (request.subject.medium !== subject.medium) return { hold: "A judged expansion changed its armed medium." };
      if (request.judge === null) continue;
      const price = await quote({ db, address, node, request });
      if ("unavailable" in price) return { hold: price.unavailable };
      if (price.armingDigest !== studioDigest(arming)) return { hold: "The judged gate confirmation changed." };
      const maximumMicros = price.maxAdmissionMicros * 2;
      if (!Number.isSafeInteger(maximumMicros) || maximumMicros <= 0) return { hold: "The judged request maximum is unbounded." };
      const slot = { kind: "gate_instrument" as const, stageId: station.data, operationClass: "gate-instrument" as const, unitId: unit.id,
       unitKind: unit.kind, gate: gate as EngineGate, instrument: node.instrument, medium: subject.medium, operation: request.operation,
       checks: [request.checks[0]!, ...request.checks.slice(1)] as [string, ...string[]], bindingDigest, armingDigest: price.armingDigest, identityDigest: price.identityDigest, requestDigest: price.requestDigest,
       preCall: true as const, attemptLimit: 2 as const, maxAdmissionMicros: price.maxAdmissionMicros, maximumMicros };
      const identity = studioShotAcceptedWorkIdentity(slot);
      if (identities.has(identity)) return { hold: "The judged gate repeats a request identity." };
      identities.add(identity);
      slots.push(slot);
     }
    }
   }
   if (!slots.some((slot) => slot.gate === gate)) return { hold: "The judged gate has no priced request." };
  }
  const evidence = [...observed].map(([path, digest]) => ({ path, digest })).sort((a, b) => a.path.localeCompare(b.path));
  return { slots, evidence, actionFacts: actionRecorder.facts(), async revalidate(reader) {
   const actionState = await studioActionSetsHold(reader, actionRecorder.facts());
   if (actionState !== "holds") return actionState;
   for (const item of evidence) if (studioDigest(await reader.get(item.path)) !== item.digest) return "moved";
   // The quote already recorded every state read outside the transaction. Checking
   // those reads here keeps artifact hydration and provider preparation outside it.
   return "holds";
  } };
 } catch { return { hold: "The judged gate cannot be priced from the current inputs." }; }
}

/** Optional dependencies used while running a gate's instrument nodes. */
export interface StudioInstrumentOutcomeOptions {
 readonly confirmed?: StudioConfirmedChecks;
 readonly measure?: StudioMeasurePort;
 readonly registry?: StudioInstrumentRegistry;
 readonly nodes?: readonly StudioEvidenceNode[];
 /** Where the measurement runs: the production whose grants the files are read through, the gate action's claim a paid read is metered under, and the state fence the gate's binding was read from (#279). */
 readonly scope?: { readonly address: StudioAddress; readonly claim?: StudioGenerationClaim | undefined; readonly fence?: StudioCommitFence | undefined };
}

/** A unit-kind-only call is synchronous for the document-only legacy callers. */
export function instrumentOutcome(state: StudioBindingState, unit: UnitKind, gate: string, actionId: string, release: StudioGateRelease, deps: StudioInstrumentDeps, options?: StudioInstrumentOutcomeOptions): StudioGateOutcome;
export function instrumentOutcome(state: StudioBindingState, unit: StudioUnitRef, gate: string, actionId: string, release: StudioGateRelease, deps: StudioInstrumentDeps, options?: StudioInstrumentOutcomeOptions): StudioGateOutcome | Promise<StudioGateOutcome>;
export function instrumentOutcome(state: StudioBindingState, unitInput: UnitKind | StudioUnitRef, gate: string, actionId: string, release: StudioGateRelease, deps: StudioInstrumentDeps, options: StudioInstrumentOutcomeOptions = {}): StudioGateOutcome | Promise<StudioGateOutcome> {
 const unit: StudioUnitRef = typeof unitInput === "string" ? { kind: unitInput, id: unitInput, params: {} } : unitInput;
 const registry = options.registry ?? STUDIO_INSTRUMENTS();
 const confirmed = options.confirmed ?? new Map();
 const catalog = deps.catalog ?? [];
 const form = formOf(state);
 const notRequired: { instrument: string; form: string; medium?: "audio" }[] = [];
 const parts: (StudioInstrumentCheck[] | Promise<StudioInstrumentCheck[]>)[] = [];
 const ran = new Set<string>();
 const nodes = (options.nodes ?? studioEvidenceNodes(state)).filter((node) => node.unitKind === unit.kind && node.gate === gate && node.authority === "instrument");
 if (options.nodes === undefined) {
  // A node outside the production's medium is listed as not required, never counted as passed.
  for (const node of studioMediumExcludedNodes(state)) {
   if (node.unitKind === unit.kind && node.gate === gate && node.authority === "instrument") notRequired.push({ instrument: node.instrument, form: form ?? "audio", medium: "audio" });
  }
 }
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
  if (subjects.subjects.length === 0 && node.decides === "required" && !studioEmptyMeansNotApplicable(registry, node.instrument)) {
   // The evaluated view holds such a check (studioAuthorityUnarmed). The run records the same hold, never a pass that measured nothing.
   parts.push([{
    instrument: node.instrument, check: "measure", result: "held",
    reasons: [`no_subject: ${node.instrument} found nothing to measure for this unit, and its entry does not say that means the check does not apply`]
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
   const arming = studioCheckArming({ node, medium, release, confirmed, catalog });
   if (node.decides === "required" && arming !== null && arming.judge === null
    && arming.checks.some((check) => entry.judged.includes(check))) {
    parts.push([{ instrument: node.instrument, check: "judge", medium, result: "held", reasons: ["unarmed: the confirmed read has no judge"] }]);
    continue;
   }
   const checks = Object.keys(entry.labels).filter((check) => !entry.judged.includes(check)
    || (node.decides !== "never" && arming?.judge != null && arming.checks.includes(check)));
   // An unarmed optional judged check has no request. It is not an instrument failure.
   if (checks.length === 0) continue;
   const measure = options.measure;
   if (measure === undefined) {
    parts.push([{
     instrument: node.instrument, check: "measure", medium, result: "held", reasons: ["measure_unavailable: the measurement port is not configured"],
     ...(standing.decides === false ? { decides: false as const } : {})
    }]);
    continue;
   }
   const judge = checks.some((check) => entry.judged.includes(check)) ? arming?.judge ?? null : null;
   const scope: StudioMeasureScope | undefined = options.scope === undefined ? undefined
    : { ...options.scope, node, step: studioDigest({ actionId, instrument: node.instrument, medium, files: subject.files.map((file) => file.digest), checks }) };
   parts.push(Promise.resolve().then(() => executeStudioMediaOperation(entry, subject, { measure, checks, judge, ...(scope === undefined ? {} : { scope }) })).then((measured): StudioInstrumentCheck[] => {
    if ("unavailable" in measured) {
     return [{
      instrument: node.instrument, check: "measure", medium, result: "held", reasons: [measured.unavailable],
      ...(standing.decides === false ? { decides: false as const } : {})
     }];
    }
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
   }).catch((error: unknown) => {
    // A refresh whose deadline passed before this request was sent sent nothing: the whole check is deferred, never recorded as a held verdict.
    if (error instanceof StudioSendCutoff) throw error;
    return [{
     instrument: node.instrument, check: "run", medium, result: "held" as const, reasons: [`instrument_error: ${node.instrument} threw`],
     ...(standing.decides === false ? { decides: false as const } : {})
    }];
   }));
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
 if (parts.some((part) => part instanceof Promise)) {
  // Every part is waited for before the outcome, or its failure, is returned: a request already sent finishes (or reaches its own deadline) while the claim that sent it is still held, so no other sweep claims the action and sends it again.
  return Promise.allSettled(parts).then((settled) => {
   const failed = settled.find((part): part is PromiseRejectedResult => part.status === "rejected");
   if (failed !== undefined) throw failed.reason;
   return finish(settled.map((part) => (part as PromiseFulfilledResult<StudioInstrumentCheck[]>).value));
  });
 }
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
 try { return await runGate(fenced.db, address, lease, expectedRevision, resolve(runtime), undefined, fenced.epoch, undefined, runtime.scope); }
 catch (error) {
  // A refused finish leaves the claim this caller took: it is released here, so the exact lease is not held until it expires.
  if (error instanceof StudioDrainRefused) {
   const repository = new ProductionRepository(db, address.accountId, { maxClockSkewMs: runtime.maxClockSkewMs, clock: runtime.clock ?? Date.now });
   const current = await repository.getProduction(address.productionId);
   if (current !== null) await repository.release(address.productionId, current.revision, lease).catch(() => undefined);
  }
  throw error;
 }
}

async function runGate(db: StateDatabase, address: StudioAddress, lease: Lease, expectedRevision: number, rt: Resolved, knownCalls: StudioConfirmedChecks | undefined, expectedEpoch: string | null, wake?: { readonly reviewed: StudioResumeGate; readonly untilMs: number }, scope?: StudioReplayScope, refresh?: { readonly untilMs: number | undefined }): Promise<StudioGateFinished> {
 await assertStudioWorkActive(db, address, expectedEpoch);
 await assertStudioWorkActive(db, address, lease.workEpoch ?? null);
 const action = await db.get<Action>(hostedActionPath(address.accountId, lease.actionId));
 const payload = action === null ? null : payloadOf(action, address.productionId);
 if (payload === null) throw new StudioControllerRefused("not a studio gate action", [`action ${lease.actionId} is not a studio gate action`]);
 if (action === null || !await gateAuthorized(db, address, action, expectedEpoch, scope, wake?.reviewed, rt.shotAcceptance)) throw new StudioWakeDeferred();
 if (wake !== undefined && (action?.id !== wake.reviewed.actionId || action.fingerprint !== wake.reviewed.fingerprint || payload.authority !== "instrument")) throw new StudioWakeDeferred();
 const unit = studioUnitOf(payload.unitId);
 if (unit === null) throw new StudioControllerRefused("unknown unit", [`action ${lease.actionId} names no studio unit`]);
 const fence = await studioCommitFence(db, address);
 // The state the gate was enqueued on: the evaluated one. A take gate's `@approved` still and a cut gate's accepted takes exist only in the evaluation's qualified table, so a plain binding state could neither rebuild their binding nor give an instrument its subject.
 const view = await readStudioProductionView(db, address, rt.release);
 const state = view.state;
 const selected = payload.authority === "instrument" && payload.cost !== undefined ? nodesOfCost(state, unit, payload.gate, payload.cost) : undefined;
 const group = selected === undefined ? undefined : { cost: payload.cost!, instruments: selected.map((node) => node.instrument) };
 const aggregate = payload.authority === "instrument" && payload.cost === undefined && nodesOfCost(state, unit, payload.gate, "judged").length === 0
  ? studioGateBinding(state, unit, payload.gate) : null;
 const live = payload.authority === "instrument" && payload.cost === "free" ? freeGateBindingOf(state, unit, payload.gate)
  : aggregate !== null && aggregate.ok && digestOf(aggregate.binding) === digestOf(payload.binding)
   ? aggregate : studioGateBinding(state, unit, payload.gate, payload.authority, group);
 const moved = !live.ok || digestOf(live.binding) !== digestOf(payload.binding);
 // A refresh never settles an action whose binding moved: it releases the claim, and the next pass withdraws the action. Nothing is recorded on a binding nobody reads.
 if (moved && refresh !== undefined) throw new StudioRefreshMoved();
 // The fresh read for the claimed binding no longer permits the gate (an upstream check lost its pass since the scan): release and defer, no measurement, no delete, no receipt.
 if (refresh !== undefined && payload.authority === "instrument" && view.evaluation !== null && !gateMayRun(view, view.evaluation, unit, payload.gate)) throw new StudioRefreshNotRunnable();
 const stopAt = wake?.untilMs ?? refresh?.untilMs;
 if (stopAt !== undefined) {
  await assertStudioWorkActive(db, address, expectedEpoch);
  if (rt.clock() >= stopAt) throw new StudioWakeDeferred();
 }
 let outcome: StudioGateOutcome;
 if (moved) {
  outcome = bindingMoved(lease.actionId, live);
 } else if (payload.authority === "agent") {
  throw new StudioControllerRefused("the loop never runs an agent action", [`action ${lease.actionId} is a live agent action`]);
 } else {
  if (!await gateAuthorized(db, address, action!, expectedEpoch, scope, wake?.reviewed, rt.shotAcceptance)) throw new StudioWakeDeferred();
  const confirmed = knownCalls ?? await loadStudioCheckCalls(db, rt.release, rt.deps.catalog ?? []);
  // Finished-render evidence is read for the binding this claim runs, after it was claimed and found live, never earlier: an assembly that became runnable only in this call (the cut lock passed a moment ago) has no evidence from a scan that excluded it.
  const evidence = payload.gate === "assembly" ? rt.editorialEvidence ?? await rt.editorialEvidenceFor?.(state) : undefined;
  // The eligibility read accepted a render that this read cannot supply (a later media read failed): the claim is released and nothing is recorded, so the check's only attempt is not spent on it.
  if (refresh !== undefined && payload.gate === "assembly" && evidence === undefined) throw new StudioRefreshNotRunnable();
  if (stopAt !== undefined) {
   await assertStudioWorkActive(db, address, expectedEpoch);
   if (rt.clock() >= stopAt) throw new StudioWakeDeferred();
  }
  const measuredState = evidence !== undefined ? { ...state, editorialEvidence: evidence } : state;
  const measureInstruments = () => Promise.resolve(instrumentOutcome(measuredState, unit, payload.gate, lease.actionId, rt.release, rt.deps,
   { confirmed, scope: { address, claim: { lease, expectedRevision }, fence }, ...(selected === undefined ? {} : { nodes: selected }), ...(rt.measure === undefined ? {} : { measure: rt.measure }) }));
  // A refresh starts no request once its deadline has passed, once a later deploy has superseded the process, or once its claim is gone. The port asks for this at the last
  // boundary before the request, inside the consent read, and again for the deadline after that read: a failed admission turns into a deferral (the claim is released and no
  // verdict is recorded). A request admitted before the move may complete; what it measured is never recorded. A measurement that could not be made is not recorded either:
  // the action is deleted under the refresh's lease and its id receipted (the refresh records passes only), and the check stays owed for the owner's next act.
  const admit = async (reader: Pick<StateTransaction, "get">): Promise<void> => {
   if (rt.rolloutFence !== undefined && !await rt.rolloutFence(reader)) throw new StudioSendCutoff("a later deploy superseded this process before the request was sent");
   const held = await reader.get<Action>(hostedActionPath(address.accountId, lease.actionId));
   if (held === null || held.status !== "running" || held.claimId !== lease.claimId || held.expiresAtMs === null || held.expiresAtMs <= rt.clock() - rt.maxClockSkewMs) throw new StudioSendCutoff("the refresh's claim is no longer held");
  };
  try {
   outcome = refresh === undefined ? await measureInstruments() : await withStudioSendCutoff({ untilMs: refresh.untilMs ?? Number.POSITIVE_INFINITY, clock: rt.clock, admit }, measureInstruments);
  } catch (error) {
   if (error instanceof StudioSendCutoff) throw new StudioWakeDeferred();
   throw error;
  }
  // The refresh records a pass and nothing else: a fail, a hold or an unavailable check is deleted under the refresh's lease and listed, and stays owed for the owner's next act.
  if (refresh !== undefined && outcome.result !== "pass") {
   await withdrawRefreshAttempt(db, address, lease, rt);
   throw new StudioRefreshNotPassed();
  }
 }
 return finishStudioGateAction(db, address, { lease, expectedRevision, outcome }, {
  clock: rt.clock, maxClockSkewMs: rt.maxClockSkewMs, fence, expectedEpoch,
  ...((wake !== undefined || scope !== undefined || refresh !== undefined || (expectedEpoch !== null && action!.authorizedEpoch !== expectedEpoch)) ? { preservePlanOnFinish: true } : {}),
  within: async (tx) => {
   const current = await tx.get<Action>(hostedActionPath(address.accountId, lease.actionId));
   if (current === null || current.fingerprint !== action!.fingerprint || !await gateAuthorized(tx, address, current, expectedEpoch, scope, wake?.reviewed, rt.shotAcceptance)) throw new StudioWakeDeferred();
   // A service process refuses an ordinary moved-binding result, and releases its claim, when the drain record names another release's incarnation than its own: it is a stalled handler of an earlier release, and the new release measures that check itself.
   if (moved && refresh === undefined && rt.drainGuard === true && !await studioDrainAllowsFinish(tx, studioDigest(rt.release))) throw new StudioDrainRefused();
  },
 });
}
