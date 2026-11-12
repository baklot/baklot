/**
 * The studio controller (Phase C1 slice S8): start intent, re-plan at a step boundary, gate actions and the workflow view.
 *
 * The fence. The production document, the controller head and the outbox actions are the only state the controller moves.
 * The artifact store never writes them (S7), so an autosave during a running action moves no fence. Start and re-plan move
 * the head and the production in one transaction. Finish verifies the lease its claim issued (the rules of
 * production-state.ts currentLease), and re-plans in the same transaction when the plan pointer has moved.
 *
 * Still first. C1 admits intent gates only. A gate on any other unit is refused, and every @approved, @accepted and
 * @locked input resolves unavailable until C3 and C4 write approval records, so no take is admitted in C1.
 *
 * Nothing here writes outbox-v2 state (`controllerConfig`, `mcp_readouts`, `stateFormat: "immutable-pages-v1"`).
 */
import type { EngineGate, EngineStation, UnitKind } from "../../../../core/src/studio/common.ts";
import type { StudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import type { StudioPointer } from "../../../../core/src/studio/revision.ts";
import { getDefaultPipelineSpec } from "../../gates.ts";
import type { BacklotRunState, StationRunState } from "../../run.ts";
import type { PipelineSpec, StationSlug } from "../../schema.ts";
import { hostedActionId } from "../controller.ts";
import {
 ProductionRepository,
 StateConflict,
 hostedAccountKey,
 hostedActionPath,
 hostedProductionPath,
 type Action,
 type Json,
 type Lease,
 type Production,
 type StateDatabase,
 type StateTransaction,
} from "../production-state.ts";
import { prepareHistoryAppend, type HistoryHead } from "../state-history.ts";
import { canonicalStateJson, loadJsonValueByDigest, publishJsonValue, verifyPublishedJsonValueByDigest } from "../state-values.ts";
import { evaluateWorkflowGraph, type GatePolicy, type WorkflowBinding, type WorkflowEvidence, type WorkflowGraphView, type WorkflowUnitInput } from "../workflow-graph.ts";
import { loadStudioArtifacts, writeStudioArtifact } from "./artifact-store.ts";
import { buildStudioBindingState } from "./binding-state.ts";
import {
 INTENT_UNIT,
 STUDIO_COMPILED_CONTRACT_TYPES,
 UNIT_KIND_STATION,
 studioArtifactPointerPath,
 studioDigest,
 studioHeadPath,
 studioProductionScope,
 type StudioArtifactSnapshot,
 type StudioBindingState,
 type StudioCompileFailure,
 type StudioControllerHead,
 type StudioGateActionPayload,
 type StudioGateBindingResult,
 type StudioGateOutcome,
 type StudioProductionState,
 type StudioRunValue,
 type StudioUnitRef,
} from "./contract.ts";
import { STUDIO_DEPENDENCY_GRAPH } from "./dependency-graph.ts";
import { studioArtifactCurrency, studioArtifactInputDigest, studioGateBinding } from "./graph.ts";
import { STUDIO_GATE_ACTION_FORMAT, STUDIO_GATE_ACTION_KIND, STUDIO_HEAD_FORMAT, STUDIO_RUN_FORMAT, isStudioState } from "./kind.ts";
import { compileStudioPlan, type StudioCompileDocument } from "./plan-compile.ts";
import { readStudioPolicy, readStudioProduction } from "./production.ts";

export interface StudioAddress {
 readonly accountId: string;
 readonly productionId: string;
}

export interface StudioClockOptions {
 readonly clock?: () => number;
}

export interface StudioLeaseOptions extends StudioClockOptions {
 /** The same bound the claim used. Lease checks allow for this much clock skew, as production-state.ts does. */
 readonly maxClockSkewMs: number;
}

/** The options of a gate action: the lease bounds, and the gate release whose slots the binding reads (L19, L20). */
export type StudioGateLeaseOptions = StudioLeaseOptions & { readonly release: StudioGateRelease };

/** The controller refuses a move the state does not allow, with the reasons. Nothing was written. */
export class StudioControllerRefused extends Error {
 constructor(
  message: string,
  readonly reasons: readonly string[],
 ) {
  super(message);
  this.name = "StudioControllerRefused";
 }
}

export interface StudioPlanPointer {
 readonly revision: number;
 readonly digest: string;
}

export interface StudioRecompile {
 readonly changed: boolean;
 readonly pointer: StudioPlanPointer | null;
 readonly failures: readonly StudioCompileFailure[];
}

export interface StudioStart {
 readonly production: Production;
 readonly head: StudioControllerHead;
}

export interface StudioReplan {
 readonly replanned: boolean;
 readonly head: StudioControllerHead;
}

export interface StudioGateRequest {
 readonly unit: StudioUnitRef;
 readonly gate: EngineGate;
 /** A human gate is never enqueued: its decision is a native review record, not an outbox action. */
 readonly authority: "instrument" | "agent";
}

export interface StudioGateEnqueued {
 readonly production: Production;
 readonly action: Action;
 readonly binding: WorkflowBinding;
}

export interface StudioGateFinish {
 readonly lease: Lease;
 /** The production revision the claim read. The finish is refused if the production moved since. */
 readonly expectedRevision: number;
 readonly outcome: StudioGateOutcome;
}

export interface StudioGateFinished {
 readonly production: Production;
 readonly action: Action;
 readonly head: StudioControllerHead;
 readonly evidence: WorkflowEvidence;
 readonly replanned: boolean;
}

/** The currency of one artifact (graph.ts studioArtifactCurrency). */
export interface StudioArtifactCurrency {
 readonly artifactId: string;
 readonly current: boolean;
 readonly recorded: string | null;
 readonly recomputed: string | null;
 readonly reasons: readonly string[];
}

export interface StudioWorkflowView {
 readonly productionId: string;
 readonly started: boolean;
 /** Null until intent starts: the graph is evaluated over the persisted run, and there is none before that. */
 readonly graph: WorkflowGraphView | null;
 /** Live bindings of the intent gates that resolve. A gate whose binding is unavailable is absent here. */
 readonly bindings: Readonly<Record<string, WorkflowBinding>>;
 /** The reasons each unavailable intent gate binding is unavailable. */
 readonly unavailableBindings: Readonly<Record<string, readonly string[]>>;
 readonly policies: readonly GatePolicy[];
 /** Currency of every artifact whose type has graph inputs. Types with no graph inputs are not reported. */
 readonly currency: readonly StudioArtifactCurrency[];
 readonly plan: { readonly ok: boolean; readonly digest: string | null; readonly failures: readonly StudioCompileFailure[] };
 readonly head: { readonly planRevision: number; readonly planDigest: string; readonly current: boolean } | null;
}

const PLAN_ARTIFACT = "production-plan";
const INTENT_STATION: StationSlug = "intent";

/** Reads the state a controller decision depends on. Both the database and a transaction satisfy this. */
type Reader = Pick<StateTransaction, "get">;
type Engine = NonNullable<StudioProductionState["engine"]>;

const asJson = (value: unknown): Json => JSON.parse(canonicalStateJson(value)) as Json;
const iso = (ms: number): string => new Date(ms).toISOString();
const nowOf = (options: StudioClockOptions): number => (options.clock ?? Date.now)();
const scopeOf = (address: StudioAddress) => studioProductionScope(address.accountId, address.productionId);
const productionPathOf = (address: StudioAddress): string => hostedProductionPath(address.accountId, address.productionId);
const headPathOf = (address: StudioAddress): string => studioHeadPath(address.accountId, address.productionId);

function engineOf(production: Production): Engine | null {
 // isStudioState checked the discriminators; the engine is written only by this controller.
 const state = production.state as unknown as StudioProductionState;
 return state.engine;
}

function stateWithEngine(production: Production, engine: Engine): Json {
 const state = production.state as unknown as StudioProductionState;
 return asJson({ ...state, engine });
}

function assertActive(production: Production): void {
 if (production.status === "cancelled" || production.status === "completed") throw new StateConflict("production is terminal");
}

/** A studio production, read outside any transaction. */
async function studioProduction(db: StateDatabase, address: StudioAddress): Promise<Production> {
 const production = await readStudioProduction(db, address);
 if (production === null || !isStudioState(production.state)) throw new StateConflict("studio production not found");
 return production;
}

async function readHead(reader: Reader, address: StudioAddress): Promise<StudioControllerHead | null> {
 return reader.get<StudioControllerHead>(headPathOf(address));
}

async function readPlanPointer(reader: Reader, address: StudioAddress): Promise<StudioPointer | null> {
 return reader.get<StudioPointer>(studioArtifactPointerPath(address.accountId, address.productionId, PLAN_ARTIFACT));
}

/** Outstanding actions of a production: pending or running. The store lists only those. */
async function outstandingActions(db: StateDatabase, address: StudioAddress): Promise<Action[]> {
 return db.listActions(hostedAccountKey(address.accountId), address.productionId);
}

function hasGraphInputs(type: string): boolean {
 const types = STUDIO_DEPENDENCY_GRAPH.artifactTypes as Readonly<Record<string, { readonly inputs: readonly unknown[] }>>;
 return Object.hasOwn(types, type) && types[type]!.inputs.length > 0;
}

/**
 * The binding state of a studio production, read against the current revisions of every artifact and the production's
 * policy snapshot and the gate release the caller runs (L20; null when none is supplied). The reads are not one snapshot; the fence re-checks whatever a transition writes.
 */
export async function loadStudioBindingState(db: StateDatabase, address: StudioAddress, release: StudioGateRelease | null = null): Promise<StudioBindingState> {
 const policy = await readStudioPolicy(db, address);
 const artifacts = await loadStudioArtifacts(db, address);
 return buildStudioBindingState({ productionId: address.productionId, artifacts, policy, release });
}

function pointerOf(state: StudioBindingState): StudioPlanPointer | null {
 const plan: StudioArtifactSnapshot | undefined = state.artifacts.get(PLAN_ARTIFACT);
 return plan === undefined ? null : { revision: plan.revision, digest: plan.digest };
}

/**
 * Compiles the current contract documents into plan v3. When the plan compiles and its digest differs from the pointer,
 * writes a new production-plan revision (origin transform, authored by the system). Never touches the production document.
 */
export async function recompileStudioPlan(db: StateDatabase, address: StudioAddress, options: StudioClockOptions = {}): Promise<StudioRecompile> {
 const state = await loadStudioBindingState(db, address);
 const pointer = pointerOf(state);
 const documents: StudioCompileDocument[] = [];
 for (const artifact of state.artifacts.values()) {
  if (!(STUDIO_COMPILED_CONTRACT_TYPES as readonly string[]).includes(artifact.type) || artifact.content === null) continue;
  documents.push({ artifactId: artifact.artifactId, type: artifact.type, revision: artifact.revision, digest: artifact.digest, content: artifact.content });
 }
 const compiled = compileStudioPlan(documents);
 if (!compiled.ok) return { changed: false, pointer, failures: compiled.failures };
 if (pointer !== null && pointer.digest === compiled.digest) return { changed: false, pointer, failures: [] };

 const inputs = studioArtifactInputDigest(state, PLAN_ARTIFACT);
 if (!inputs.ok) throw new StudioControllerRefused(`${PLAN_ARTIFACT} has no current input digest`, inputs.reasons);
 const written = await writeStudioArtifact(
  db,
  {
   accountId: address.accountId,
   productionId: address.productionId,
   artifactId: PLAN_ARTIFACT,
   type: PLAN_ARTIFACT,
   baseRevision: pointer?.revision ?? null,
   content: asJson(compiled.plan),
   digest: compiled.digest,
   author: { kind: "system", component: "studio.compile" },
   origin: "transform",
   summary: "Compiled the contract documents into plan v3",
   inputs: compiled.inputs,
   inputDigest: inputs.digest,
  },
  options.clock ? { clock: options.clock } : {},
 );
 return { changed: true, pointer: { revision: written.revision, digest: written.digest }, failures: [] };
}

/** The intent run at its start: the intent station active with its one unit; produce and deliver pending, with no units. */
function intentRun(productionId: string, pipeline: PipelineSpec, at: string): StudioRunValue {
 if (!pipeline.stations.some((station) => station.slug === INTENT_STATION)) throw new StudioControllerRefused("the pipeline has no intent station", [INTENT_STATION]);
 const stations: StationRunState[] = pipeline.stations.map((station): StationRunState =>
  station.slug === INTENT_STATION
   ? { slug: station.slug, status: "active", lockedAt: null, units: [{ id: INTENT_UNIT.id, outputs: [], requiredGates: [...station.gates], beats: [], gates: {} }] }
   : { slug: station.slug, status: "pending", lockedAt: null, units: [] },
 );
 const run: BacklotRunState = { schemaVersion: 1, id: `run-${productionId}`, pipelineId: pipeline.id, status: "active", activeStationIndex: 0, stations, createdAt: at, updatedAt: at };
 return { format: STUDIO_RUN_FORMAT, run, evidence: [] };
}

/**
 * Starts intent on the compiled plan. Requires no engine yet and a production-plan revision. The run value is published
 * outside the transaction; the transaction creates the head and sets the production's engine.
 */
export async function startStudioIntent(db: StateDatabase, address: StudioAddress, options: StudioClockOptions = {}): Promise<StudioStart> {
 const before = await studioProduction(db, address);
 if (engineOf(before) !== null) throw new StateConflict("intent is already started");
 if ((await readPlanPointer(db, address)) === null) throw new StudioControllerRefused("no production-plan to start intent on", ["production-plan has no revision"]);

 const scope = scopeOf(address);
 const at = nowOf(options);
 const published = await publishJsonValue(db, scope, "studio-run", asJson(intentRun(address.productionId, getDefaultPipelineSpec(), iso(at))));
 const productionPath = productionPathOf(address);
 const headPath = headPathOf(address);

 return db.transaction(async (tx) => {
  const production = await tx.get<Production>(productionPath);
  if (!production || !isStudioState(production.state)) throw new StateConflict("studio production not found");
  assertActive(production);
  if (engineOf(production) !== null) throw new StateConflict("intent is already started");
  const pointer = await readPlanPointer(tx, address);
  if (pointer === null) throw new StudioControllerRefused("no production-plan to start intent on", ["production-plan has no revision"]);
  const runRef = await verifyPublishedJsonValueByDigest(tx, scope, "studio-run", published.digest);

  const revision = production.revision + 1;
  const engine: Engine = { planRevision: pointer.revision, planDigest: pointer.digest };
  const head: StudioControllerHead = {
   sequence: 0,
   tailDigest: null,
   format: STUDIO_HEAD_FORMAT,
   accountId: address.accountId,
   productionId: address.productionId,
   productionRevision: revision,
   planRevision: pointer.revision,
   planDigest: pointer.digest,
   runRef,
   held: null,
  };
  const prepared = await prepareHistoryAppend(tx, {
   scope,
   headPath,
   expectedHead: { sequence: 0, tailDigest: null },
   eventId: `studio.start-intent:${revision}`,
   kind: "studio.start-intent",
   payload: asJson(engine),
   initialHead: asJson(head) as Record<string, Json> & HistoryHead,
   productionRevisionBefore: production.revision,
   productionRevisionAfter: revision,
  });
  const next: Production = { ...production, revision, state: stateWithEngine(production, engine), updatedAtMs: at };
  tx.set(productionPath, next);
  prepared.commit();
  return { production: next, head };
 });
}

/**
 * Moves the head to the current plan pointer at a step boundary. A no-op when the head already binds the pointer. Refuses
 * while any action is pending or running (L14), and refuses if the production moved between the check and the transaction.
 */
export async function replanStudioProduction(db: StateDatabase, address: StudioAddress, options: StudioClockOptions = {}): Promise<StudioReplan> {
 const production = await studioProduction(db, address);
 if (engineOf(production) === null) throw new StateConflict("intent is not started");
 assertActive(production);
 const plan = await readPlanPointer(db, address);
 if (plan === null) throw new StudioControllerRefused("no production-plan to re-plan onto", ["production-plan has no revision"]);
 const head = await readHead(db, address);
 if (head === null) throw new StateConflict("controller head is missing");
 if (head.planRevision === plan.revision && head.planDigest === plan.digest) return { replanned: false, head };
 if ((await outstandingActions(db, address)).length > 0) throw new StateConflict("an action is pending or running; re-plan waits for it");

 const scope = scopeOf(address);
 const productionPath = productionPathOf(address);
 const headPath = headPathOf(address);
 return db.transaction(async (tx) => {
  const current = await tx.get<Production>(productionPath);
  if (!current || current.revision !== production.revision) throw new StateConflict("production moved; re-plan again");
  const persisted = await readHead(tx, address);
  if (persisted === null) throw new StateConflict("controller head is missing");
  const pointer = await readPlanPointer(tx, address);
  if (pointer === null) throw new StudioControllerRefused("no production-plan to re-plan onto", ["production-plan has no revision"]);
  if (persisted.planRevision === pointer.revision && persisted.planDigest === pointer.digest) return { replanned: false, head: persisted };

  const revision = current.revision + 1;
  const engine: Engine = { planRevision: pointer.revision, planDigest: pointer.digest };
  const prepared = await prepareHistoryAppend(tx, {
   scope,
   headPath,
   expectedHead: { sequence: persisted.sequence, tailDigest: persisted.tailDigest },
   eventId: `studio.replan:${revision}`,
   kind: "studio.replan",
   payload: asJson({ from: { planRevision: persisted.planRevision, planDigest: persisted.planDigest }, to: engine }),
   productionRevisionBefore: current.revision,
   productionRevisionAfter: revision,
  });
  tx.set(productionPath, { ...current, revision, state: stateWithEngine(current, engine), updatedAtMs: nowOf(options) });
  prepared.commit({ productionRevision: revision, planRevision: pointer.revision, planDigest: pointer.digest });
  return { replanned: true, head: { ...persisted, productionRevision: revision, planRevision: pointer.revision, planDigest: pointer.digest } };
 });
}

/**
 * Enqueues one gate action for one authority of a unit's gate. The action id binds the gate, the authority and the binding
 * digest (L16), so a gate is enqueued at most once per binding and authority. Refuses while the head is behind the plan
 * pointer, while any action is outstanding, and while the binding is unavailable.
 */
export async function enqueueStudioGateAction(db: StateDatabase, address: StudioAddress, request: StudioGateRequest, options: StudioGateLeaseOptions): Promise<StudioGateEnqueued> {
 const production = await studioProduction(db, address);
 if (engineOf(production) === null) throw new StateConflict("intent is not started");
 assertActive(production);
 const state = await loadStudioBindingState(db, address, options.release);
 const plan = pointerOf(state);
 const head = await readHead(db, address);
 if (plan === null || head === null) throw new StateConflict("re-plan required: no plan pointer or controller head");
 if (head.planRevision !== plan.revision || head.planDigest !== plan.digest) throw new StateConflict("re-plan required: the head binds an earlier plan revision");
 if ((await outstandingActions(db, address)).length > 0) throw new StateConflict("an action is outstanding for this production");

 const { unit, gate, authority } = request;
 const reasons: string[] = [];
 if (unit.kind !== INTENT_UNIT.kind) reasons.push(`a ${unit.kind} unit is not admitted before C3`);
 const record = state.policy.gates.find((item) => item.station === UNIT_KIND_STATION[unit.kind] && item.unitKind === unit.kind && item.gate === gate);
 if (record === undefined) reasons.push(`no policy record for ${unit.kind} gate ${gate}`);
 else if (!record.authorities.includes(authority)) reasons.push(`${authority} is not an authority of ${gate}`);
 const bound: StudioGateBindingResult = studioGateBinding(state, unit, gate);
 if (!bound.ok) reasons.push(...bound.reasons);
 if (!bound.ok || reasons.length > 0) throw new StudioControllerRefused(`gate ${gate} on ${unit.kind} ${unit.id} is not admitted`, reasons);

 const payload: StudioGateActionPayload = {
  format: STUDIO_GATE_ACTION_FORMAT,
  unitId: unit.id,
  unitKind: unit.kind,
  gate,
  authority,
  binding: bound.binding,
  planRevision: plan.revision,
  planDigest: plan.digest,
 };
 const actionId = hostedActionId(address.productionId, `gate/${unit.id}/${gate}/${authority}`, studioDigest(bound.binding));
 const repository = new ProductionRepository(db, address.accountId, {
  maxClockSkewMs: options.maxClockSkewMs,
  ...(options.clock ? { clock: options.clock } : {}),
 });
 const enqueued = await repository.enqueue({
  productionId: address.productionId,
  expectedRevision: production.revision,
  nextStatus: production.status === "awaiting_review" ? "awaiting_review" : "active",
  nextState: production.state,
  action: { id: actionId, kind: STUDIO_GATE_ACTION_KIND, paid: false, payload: asJson(payload) },
 });
 return { production: enqueued.production, action: enqueued.action, binding: bound.binding };
}

/** The lease rules of production-state.ts currentLease: the action is running under exactly this claim and not expiring. */
function assertLease(action: Action | null, lease: Lease, productionId: string, now: number, skew: number): asserts action is Action & { expiresAtMs: number } {
 if (
  !action ||
  lease.productionId !== productionId ||
  action.id !== lease.actionId ||
  action.productionId !== productionId ||
  action.status !== "running" ||
  action.epoch !== lease.epoch ||
  action.owner !== lease.owner ||
  action.claimId !== lease.claimId ||
  action.expiresAtMs === null ||
  action.expiresAtMs !== lease.expiresAtMs ||
  action.expiresAtMs <= now + skew
 ) {
  throw new StateConflict("stale or expired lease");
 }
}

function gatePayloadOf(action: Action, productionId: string): StudioGateActionPayload {
 const payload = action.payload as unknown as StudioGateActionPayload;
 if (action.kind !== STUDIO_GATE_ACTION_KIND || action.productionId !== productionId || payload.format !== STUDIO_GATE_ACTION_FORMAT) {
  throw new StateConflict("action is not a studio gate action");
 }
 if (payload.unitKind !== INTENT_UNIT.kind) throw new StateConflict("only intent gates are finished in C1");
 return payload;
}

/**
 * Finishes a claimed gate action. The evidence records the binding the action was enqueued with. The run value is
 * published outside the transaction. A stale or expired lease is refused before anything is published, so it writes nothing.
 * The transaction re-checks the production revision, the lease and the head's run, and re-plans when the pointer moved.
 */
export async function finishStudioGateAction(db: StateDatabase, address: StudioAddress, finish: StudioGateFinish, options: StudioLeaseOptions): Promise<StudioGateFinished> {
 const { lease, expectedRevision, outcome } = finish;
 const { productionId } = address;
 const scope = scopeOf(address);
 const productionPath = productionPathOf(address);
 const headPath = headPathOf(address);
 const actionPath = hostedActionPath(address.accountId, lease.actionId);

 // Preflight: a refused finish writes nothing.
 const before = await studioProduction(db, address);
 if (before.revision !== expectedRevision) throw new StateConflict("production revision moved since the claim");
 assertActive(before);
 const claimed = await db.get<Action>(actionPath);
 assertLease(claimed, lease, productionId, nowOf(options), options.maxClockSkewMs);
 const payload = gatePayloadOf(claimed, productionId);
 const head = await readHead(db, address);
 if (head === null) throw new StateConflict("controller head is missing");
 const run = (await loadJsonValueByDigest(db, scope, "studio-run", head.runRef.digest)) as unknown as StudioRunValue;

 const at = nowOf(options);
 const evidence: WorkflowEvidence = {
  station: INTENT_STATION,
  unitId: payload.unitId,
  gate: payload.gate,
  binding: payload.binding,
  evidenceId: outcome.evidenceId,
  instrumentAvailable: outcome.instrumentAvailable,
  result: outcome.result,
  authority: payload.authority,
  recordedAt: iso(at),
 };
 const nextRun: StudioRunValue = {
  ...run,
  run: {
   ...run.run,
   updatedAt: iso(at),
   stations: run.run.stations.map((station) =>
    station.slug !== INTENT_STATION
     ? station
     : { ...station, units: station.units.map((unit) => (unit.id === payload.unitId ? { ...unit, gates: { ...unit.gates, [payload.gate]: { status: outcome.result, detail: outcome.detail } } } : unit)) },
   ),
  },
  evidence: [...run.evidence, evidence],
 };
 const published = await publishJsonValue(db, scope, "studio-run", asJson(nextRun));

 return db.transaction(async (tx) => {
  const production = await tx.get<Production>(productionPath);
  if (!production || !isStudioState(production.state)) throw new StateConflict("studio production not found");
  if (production.revision !== expectedRevision) throw new StateConflict("production revision moved since the claim");
  assertActive(production);
  const action = await tx.get<Action>(actionPath);
  assertLease(action, lease, productionId, nowOf(options), options.maxClockSkewMs);
  const current = await readHead(tx, address);
  if (current === null) throw new StateConflict("controller head is missing");
  if (current.runRef.digest !== head.runRef.digest) throw new StateConflict("controller run changed; the action is not finished");
  const pointer = await readPlanPointer(tx, address);
  if (pointer === null) throw new StudioControllerRefused("no production-plan to finish onto", ["production-plan has no revision"]);
  const runRef = await verifyPublishedJsonValueByDigest(tx, scope, "studio-run", published.digest);

  const replanned = pointer.revision !== current.planRevision || pointer.digest !== current.planDigest;
  const engine: Engine = { planRevision: pointer.revision, planDigest: pointer.digest };
  const revision = production.revision + 1;
  const prepared = await prepareHistoryAppend(tx, {
   scope,
   headPath,
   expectedHead: { sequence: current.sequence, tailDigest: current.tailDigest },
   eventId: `studio.finish:${lease.actionId}`,
   kind: "studio.finish",
   payload: asJson({
    actionId: lease.actionId,
    evidence,
    replan: replanned ? { from: { planRevision: current.planRevision, planDigest: current.planDigest }, to: engine } : null,
   }),
   productionRevisionBefore: production.revision,
   productionRevisionAfter: revision,
  });
  const doneAction: Action = { ...action, status: "succeeded", result: asJson(outcome), owner: null, claimId: null, expiresAtMs: null, updatedAtMs: at };
  const nextProduction: Production = { ...production, revision, state: stateWithEngine(production, engine), updatedAtMs: at };
  const nextHead: StudioControllerHead = { ...current, productionRevision: revision, planRevision: pointer.revision, planDigest: pointer.digest, runRef };
  tx.set(productionPath, nextProduction);
  tx.set(actionPath, doneAction);
  prepared.commit({ productionRevision: revision, planRevision: pointer.revision, planDigest: pointer.digest, runRef: asJson(runRef) });
  return { production: nextProduction, action: doneAction, head: nextHead, evidence, replanned };
 });
}

/** The gate policies of a station and unit kind, as the graph evaluator reads them. */
export function studioGatePolicies(policy: StudioPolicySnapshot, station: EngineStation, unitKind: UnitKind): GatePolicy[] {
 return policy.gates
  .filter((record) => record.station === station && record.unitKind === unitKind)
  .map((record) => ({
   gate: record.gate,
   station: record.station,
   authorities: [...record.authorities],
   ...(record.minimumHumanApprovals !== undefined ? { minimumHumanApprovals: record.minimumHumanApprovals } : {}),
   ...(record.humanStage !== undefined ? { humanStageId: record.humanStage } : {}),
  }));
}

/**
 * The workflow view of a studio production: the graph over the persisted run with live intent bindings, the persisted
 * evidence, the gate policies, the currency of artifacts with graph inputs, the plan resolution and the head binding.
 */
export async function readStudioWorkflow(db: StateDatabase, address: StudioAddress, options: { readonly release: StudioGateRelease }): Promise<StudioWorkflowView> {
 const production = await studioProduction(db, address);
 const state = await loadStudioBindingState(db, address, options.release);
 const pipeline = getDefaultPipelineSpec();
 const intent = pipeline.stations.find((station) => station.slug === INTENT_STATION);
 if (intent === undefined) throw new StudioControllerRefused("the pipeline has no intent station", [INTENT_STATION]);

 const bindings: Record<string, WorkflowBinding> = {};
 const unavailableBindings: Record<string, readonly string[]> = {};
 for (const gate of intent.gates) {
  const result = studioGateBinding(state, INTENT_UNIT, gate as EngineGate);
  if (result.ok) bindings[gate] = result.binding;
  else unavailableBindings[gate] = [...result.reasons];
 }
 const policies = studioGatePolicies(state.policy, "intent", "intent");
 const currency = [...state.artifacts.values()]
  .filter((artifact) => hasGraphInputs(artifact.type))
  .sort((a, b) => (a.artifactId < b.artifactId ? -1 : a.artifactId > b.artifactId ? 1 : 0))
  .map((artifact) => studioArtifactCurrency(state, artifact.artifactId));

 const pointer = pointerOf(state);
 const head = await readHead(db, address);
 let graph: WorkflowGraphView | null = null;
 if (head !== null) {
  const run = (await loadJsonValueByDigest(db, scopeOf(address), "studio-run", head.runRef.digest)) as unknown as StudioRunValue;
  const units: WorkflowUnitInput[] = [{ station: INTENT_STATION, unitId: INTENT_UNIT.id, dependsOn: [], bindings, status: "pending" }];
  graph = evaluateWorkflowGraph({ productionId: address.productionId, pipeline, run: run.run, units, evidence: run.evidence, policies });
 }

 const plan = state.plan;
 return {
  productionId: address.productionId,
  started: engineOf(production) !== null,
  graph,
  bindings,
  unavailableBindings,
  policies,
  currency,
  plan: plan.ok ? { ok: true, digest: plan.digest, failures: [] } : { ok: false, digest: null, failures: plan.failures },
  head:
   head === null
    ? null
    : { planRevision: head.planRevision, planDigest: head.planDigest, current: pointer !== null && head.planRevision === pointer.revision && head.planDigest === pointer.digest },
 };
}
