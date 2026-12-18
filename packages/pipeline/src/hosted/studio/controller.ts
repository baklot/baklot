/**
 * The studio controller: start intent, re-plan at a step boundary, gate actions, review openings and the workflow view.
 * Phase C1 slice S8, extended by Phase C3 and C4 slice S8 (L17, L18, L22, L32 to L35 of phase-c3-c4/DISPATCH.md).
 *
 * The fence. The production document, the controller head and the outbox actions are the only state the controller moves.
 * The artifact store never writes them (S7), so an autosave during a running action moves no fence. Start and re-plan move
 * the head and the production in one transaction. Finish verifies the lease its claim issued (the rules of
 * production-state.ts currentLease), and re-plans in the same transaction when the plan pointer has moved.
 *
 * Units. A gate is admitted on any unit the run holds. Admission reads the evaluation (evaluation.ts): a gate that waits on
 * an upstream input is refused, and so are a still gate with no current still, a cut lock while the edit decision is not
 * current, and an assembly before the cut lock has passed. Review openings and decisions never move the production
 * revision, the head or an action (L18). Transitions that do move them (lock.ts) refuse while an action is outstanding.
 *
 * Nothing here writes outbox-v2 state (`controllerConfig`, `mcp_readouts`, `stateFormat: "immutable-pages-v1"`).
 */
import type { ArtifactRef, EngineGate, EngineStation, HumanStage, UnitKind } from "../../../../core/src/studio/common.ts";
import type { StudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import type { ProductionPlanV3 } from "../../../../core/src/production-plan-v3.ts";
import type { StudioConsumedSharedAsset, StudioRevision } from "../../../../core/src/studio/revision.ts";
import type { StudioReviewVersion } from "../../../../core/src/studio/review.ts";
import { studioPipelineFor } from "./pipelines.ts";
import type { BacklotRunState, StationRunState } from "../../run.ts";
import type { PipelineSpec, StationSlug } from "../../schema.ts";
import { hostedActionId } from "../controller.ts";
import { studioArtifactFence } from "./artifact-store.ts";
import { sameStudioCommitFence, studioCommitFence, type StudioCommitFence } from "./controller-core.ts";
import { ProductionRepository, StateConflict, hostedActionPath, type Action, type Json, type Lease, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { loadProviderCatalog } from "../provider-catalog.ts";
import { prepareHistoryAppend, type HistoryHead } from "../state-history.ts";
import { assertStateMutationBudget, canonicalStateJson, loadJsonValueByDigest, publishJsonValue, verifyPublishedJsonValueByDigest } from "../state-values.ts";
import type { GatePolicy, UnitView, WorkflowBinding, WorkflowEvidence, WorkflowGraphView, WorkflowStatus } from "../workflow-graph.ts";
import { loadStudioBindingArtifacts, StudioArtifactConflict, StudioArtifactRefused, writeStudioArtifact } from "./artifact-store.ts";
import { loadStudioSeriesLink } from "./scope-store.ts";
import { effectiveStudioArtifacts, loadStudioLayers, studioAssetVersionRefs } from "./effective.ts";
import { readStudioProjects, studioPlacementOf } from "./projects.ts";
import { assertStudioWorkActive, type StudioResumeIntent, type StudioResumePlanRef } from "./resume-hold.ts";
import { loadStudioAppliedEscalations } from "./applied-escalations.ts";
import { studioShotAttempts, type StudioShotAttempts } from "./attempts.ts";
import { buildStudioBindingState } from "./binding-state.ts";
import {
 CUT_UNIT,
 DELIVER_UNIT,
 INTENT_UNIT,
 STUDIO_AUDIO_COMPILED_CONTRACT_TYPES,
 STUDIO_COMPILED_CONTRACT_TYPES,
 UNIT_KIND_STATION,
 shotUnit,
 studioSubjectKey,
 studioUnitOf,
 studioDigest,
 studioArtifactRevisionPath,
 type StudioArtifactSnapshot,
 type StudioBindingState,
 type StudioCompileFailure,
 type StudioControllerHead,
 type StudioGateActionPayload,
 type StudioGateBindingResult,
 type StudioGateOutcome,
 type StudioProductionState,
 type StudioQualifiedEntry,
 type StudioQualifiedTable,
 type StudioQualifier,
 type StudioRunValue,
 type StudioUnitRef,
} from "./contract.ts";
import { STUDIO_DEPENDENCY_GRAPH } from "./dependency-graph.ts";
import type { StudioStageBindingSource } from "./stage-calls.ts";
import { evaluateStudio, graphStateOf, studioCandidate, studioUnitPolicies, type StudioEvaluation, type StudioUnitEvaluation } from "./evaluation.ts";
import { loadStudioCheckCalls, studioInstrumentCost, studioSubjectMedia, type StudioConfirmedChecks, type StudioJudgeCatalogOffer } from "./control-standing.ts";
import { STUDIO_INSTRUMENTS } from "./instruments/index.ts";
import { readStudioJoinHumanAuthority } from "./joins/gate-actions.ts";
import { resolveStudioSelector, studioArtifactCurrency, studioArtifactInputDigest, studioDecisionBinding, studioEvidenceNodes, studioGateBinding } from "./graph.ts";
import { STUDIO_GATE_ACTION_FORMAT, STUDIO_GATE_ACTION_KIND, STUDIO_HEAD_FORMAT, STUDIO_RUN_FORMAT, isStudioState } from "./kind.ts";
import { compileStudioPlan, type StudioCompileDocument, type StudioPlanCompileResult } from "./plan-compile.ts";
import { compileStudioAudioPlan, type StudioAudioPlanCompileResult } from "./plan-compile-audio.ts";
import { readStudioAudioPlanProvenance, studioAudioPlanProvenancePath, studioAudioPlanSources } from "./audio/plan-provenance.ts";
import { studioContentLineage } from "./audio/lineage.ts";
import { productionMedium } from "./commission-store.ts";
import { readStudioPolicy } from "./production.ts";
import { loadStudioReviewState, openStudioReviewVersion, readStudioReviewChallenge, reviewTargetsOf, studioHumanAuthority, studioLiveFenceOf, studioReviewSequence, studioRoundArtifactDigest, type StudioHumanAuthority, type StudioLiveReview, type StudioReviewBinding, type StudioReviewState, type StudioRoundItem } from "./review.ts";
import { readStudioReviewVersion } from "./review-records.ts";
import { studioStageRequiresRenderedGateInputs } from "./rendered-gate-inputs.ts";
import { assertStudioShotAcceptanceOrigin, studioCallBudgetId } from "./call-budget.ts";
import { readStudioShotAcceptanceReadFence } from "./shot-acceptance.ts";
import type { StudioResumeShotAcceptance } from "./resume-hold.ts";
import { studioPackageCheckWithStanding } from "./delivery/package-standing.ts";
import {
 PLAN_ARTIFACT,
 StudioControllerRefused,
 asJson,
 assertActive,
 fenceStudioWorkDatabase,
 headPathOf,
 iso,
 loadStudioRun,
 nowOf,
 productionPathOf,
 scopeOf,
 studioProduction,
 type StudioAddress,
 type StudioClockOptions,
 type StudioLeaseOptions,
 readStudioHead as readHead,
 readStudioPlanPointer as readPlanPointer,
 outstandingStudioActions as outstandingActions,
 studioSerializingActions,
 assertStudioLease as assertLease,
} from "./controller-core.ts";

export { StudioControllerRefused, type StudioAddress, type StudioClockOptions, type StudioLeaseOptions } from "./controller-core.ts";
export type { StudioBindingState } from "./contract.ts";

/** The options of a gate action: the lease bounds, and the gate release whose slots the binding reads (L19, L20). */
export type StudioGateLeaseOptions = StudioLeaseOptions & { readonly release: StudioGateRelease; readonly releaseHoldId?: string; readonly shotAcceptance?: StudioResumeShotAcceptance };

export interface StudioPlanPointer {
 readonly revision: number;
 readonly digest: string;
}
/** A reviewed free-intent binding changed before its committing transaction. */
export class StudioIntentBindingChanged extends StateConflict {
 constructor() { super("reviewed intent binding changed"); this.name = "StudioIntentBindingChanged"; }
}

function samePlanRef(a: StudioResumePlanRef | null, b: StudioResumePlanRef | null): boolean {
 return a === null ? b === null : b !== null && a.revision === b.revision && a.digest === b.digest;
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
 readonly cost?: "free" | "judged";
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
 /** Null until intent starts. Otherwise the graph over the persisted run, every unit of it (evaluation.ts). */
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
 /** Per unit of the run: its bindings, the reasons its unavailable gates are unavailable, and its waits (evaluation.ts). */
 readonly units: readonly StudioUnitEvaluation[];
 /** The review records: every version, its state and its decisions (review.ts). */
 readonly reviews: StudioReviewState;
 /** The still and take attempts of each shot in the run, by shot id (attempts.ts). */
 readonly attempts: Readonly<Record<string, StudioShotAttempts>>;
 /** The escalation of each shot in the run, by shot id (L22). */
 readonly escalations: Readonly<Record<string, StudioShotAttempts["escalation"]>>;
 /** The resolved `@approved`, `@accepted` and `@locked` entries of every unit (L20). Empty before the run exists. */
 readonly qualified: StudioQualifiedTable;
}

/** The view of a studio production a decision reads: its state with the qualified table, its run, its reviews and its human authority. */
export interface StudioProductionView {
 readonly production: Production;
 /** The binding state, with its qualified table when the production has a run (L20). */
 readonly state: StudioBindingState;
 readonly head: StudioControllerHead | null;
 readonly run: StudioRunValue | null;
 readonly review: StudioReviewState;
 readonly human: StudioHumanAuthority;
 readonly evaluation: StudioEvaluation | null;
 readonly checkCalls: StudioConfirmedChecks;
 readonly checkCatalog: readonly StudioJudgeCatalogOffer[];
}

/** What a review opening carries beyond its binding: who may decide, what was shown, and the release the bindings read (L26). */
export interface StudioOpeningInput {
 readonly release: StudioGateRelease;
 readonly eligibleReviewersByRole: StudioReviewVersion["eligibleReviewersByRole"];
 readonly viewingDigests: readonly string[];
 readonly workingDocumentsShown: readonly ArtifactRef[];
}

/** A still round judges the current still of each shot named. */
export interface StudioStillRoundInput extends StudioOpeningInput {
 readonly shotIds: readonly string[];
}

/** A take round judges the current take of each shot named. */
export interface StudioTakeRoundInput extends StudioOpeningInput {
 readonly shotIds: readonly string[];
}

/** The intent review stages: the greenlight at board or plan, and the screening (03 section 1.1). */
export type StudioIntentReviewStage = Extract<HumanStage, "board" | "plan" | "screening">;

const INTENT_STATION: StationSlug = "intent";

type Engine = NonNullable<StudioProductionState["engine"]>;

function engineOf(production: Production): Engine | null {
 // isStudioState checked the discriminators; the engine is written only by this controller.
 const state = production.state as unknown as StudioProductionState;
 return state.engine;
}

/** Whether intent has started on a studio production (the engine is set). */
export function isStudioStarted(production: Production): boolean {
 return engineOf(production) !== null;
}

function stateWithEngine(production: Production, engine: Engine): Json {
 const state = production.state as unknown as StudioProductionState;
 return asJson({ ...state, engine });
}

function hasGraphInputs(type: string): boolean {
 const types = STUDIO_DEPENDENCY_GRAPH().artifactTypes as Readonly<Record<string, { readonly inputs: readonly unknown[] }>>;
 return Object.hasOwn(types, type) && types[type]!.inputs.length > 0;
}

/**
 * A placed production's binding reads one consistent state. Documents hydrate outside transactions, so retain the mutable
 * records observed while loading and compare them together in a read transaction before returning the binding. Until the
 * migration places it, a legacy production retains its original transaction-free read.
 */
export async function loadStudioBindingState(db: StateDatabase, address: StudioAddress, release: StudioGateRelease | null = null): Promise<StudioBindingState> {
 for (let attempt = 0; attempt < 5; attempt++) {
  const placement = studioPlacementOf(await readStudioProjects(db, address.accountId), address.productionId);
  if (placement === null) {
   const policy = await readStudioPolicy(db, address);
   const { artifacts, scratchGenerators } = await loadStudioBindingArtifacts(db, address);
   const series = await loadStudioSeriesLink(db, address.accountId, artifacts);
   const medium = await productionMedium(db, address);
   if (studioPlacementOf(await readStudioProjects(db, address.accountId), address.productionId) !== null) continue;
   return buildStudioBindingState({ productionId: address.productionId, artifacts, scratchGenerators, policy, release, series, medium });
  }
  const observed = new Map<string, string>();
  let moved = false;
  const remember = <T>(path: string, value: T | null): T | null => {
   // Content-addressed pages and revision records are immutable once published.
   if (path.includes("/stateValues/") || path.includes("/revisions/")) return value;
   const canonical = canonicalStateJson(value);
   const previous = observed.get(path);
   if (previous !== undefined && previous !== canonical) moved = true;
   else observed.set(path, canonical);
   return value;
  };
  const reader: StateDatabase = {
   get: async <T>(path: string) => remember(path, await db.get<T>(path)),
   transaction: <T>(body: Parameters<StateDatabase["transaction"]>[0]) => db.transaction((tx) => body({
    ...tx,
    get: async <V>(path: string) => remember(path, await tx.get<V>(path)),
   })) as Promise<T>,
   listActions: db.listActions.bind(db),
  };
  let result: StudioBindingState | undefined;
  let failure: unknown;
  let failed = false;
  try {
   const policy = await readStudioPolicy(reader, address);
   const medium = await productionMedium(reader, address);
   const { artifacts: own, scratchGenerators } = await loadStudioBindingArtifacts(reader, address);
   const layers = await loadStudioLayers(reader, address);
   const { artifacts, sources } = effectiveStudioArtifacts(own, layers);
   const series = layers.placement === null
    ? await loadStudioSeriesLink(reader, address.accountId, own)
    : layers.series === null ? null : { seriesId: layers.series.seriesId, artifacts: layers.seriesState };
   result = buildStudioBindingState({
    productionId: address.productionId, artifacts, scratchGenerators, policy, release, series, medium,
    ...(layers.placement === null ? {} : {
     layers: {
      placement: {
       ...layers.placement,
       chain: layers.chain.map(({ projectId, kind }) => ({ projectId, kind })),
       seriesId: layers.series?.seriesId ?? null,
      },
      sources,
      freeze: layers.freeze,
      sourceSnapshots: [
       ...layers.shared,
       ...own.map((snapshot) => ({ ...snapshot, layer: { kind: "production" as const, productionId: address.productionId } })),
      ],
     }
    }),
   });
  } catch (error) {
   failed = true;
   failure = error;
  }
  const current = !moved && await db.transaction(async (tx) => {
   const matches = await Promise.all([...observed].map(async ([path, value]) => canonicalStateJson(await tx.get(path)) === value));
   return matches.every(Boolean);
  });
  if (!current) continue;
  if (failed) throw failure;
  return result!;
 }
 throw new StateConflict("the binding inputs moved while they were read");
}

function pointerOf(state: StudioBindingState): StudioPlanPointer | null {
 const plan: StudioArtifactSnapshot | undefined = state.artifacts.get(PLAN_ARTIFACT);
 return plan === undefined ? null : { revision: plan.revision, digest: plan.digest };
}

/** The qualified table of a unit set with nothing resolved: every qualifier unavailable (C1's behaviour before a run). */
function emptyQualified(): StudioQualifiedTable {
 const empty = new Map<string, StudioQualifiedEntry>();
 return new Map<StudioQualifier, ReadonlyMap<string, StudioQualifiedEntry>>([
  ["approved", empty],
  ["accepted", empty],
  ["locked", empty],
 ]);
}

/** Only cast and canon explicitly named by an emitted shot or narration cue are proven uses. */
function consumedByCompiledPlan(state: StudioBindingState, plan: ProductionPlanV3): readonly StudioConsumedSharedAsset[] | undefined {
 const layers = state.layers;
 if (layers === undefined) return undefined;
 const castIds = new Set(plan.narration.map((cue) => cue.speakerId));
 const canonKeys = new Set<string>();
 for (const shot of plan.shots) {
  if (shot.performance.characters.kind === "present") for (const id of shot.performance.characters.ids) castIds.add(id);
  for (const ref of shot.canonRefs) canonKeys.add(ref.key);
 }
 const emittedCast = new Set(plan.cast.map((member) => member.id));
 const result: StudioConsumedSharedAsset[] = [];
 for (const source of layers.sources.get("cast") ?? []) {
  for (const ref of studioAssetVersionRefs(source, "cast")) {
   if (castIds.has(ref.key) && emittedCast.has(ref.key)) result.push({ ref, digest: source.digest });
  }
 }
 for (const source of layers.sources.get("canon") ?? []) {
  if (source.layer.kind !== "project" || source.keys === "whole") continue;
  const projectId = source.layer.projectId;
  const snapshot = layers.sourceSnapshots?.find((item) => item.layer.kind === "project" && item.layer.projectId === projectId
   && item.artifactId === source.artifactId && item.revision === source.revision && item.digest === source.digest);
  const content = snapshot?.content;
  if (content === null || content === undefined || typeof content !== "object" || Array.isArray(content) || !Array.isArray(content.entries)) continue;
  const sourceKeys = new Set(source.keys);
  const usedDomains = new Set(content.entries.flatMap((entry) => entry !== null && typeof entry === "object" && !Array.isArray(entry)
   && typeof entry.key === "string" && typeof entry.domain === "string" && sourceKeys.has(entry.key) && canonKeys.has(entry.key) ? [entry.domain] : []));
  for (const ref of studioAssetVersionRefs(source, "canon")) {
   if (usedDomains.has(ref.key)) result.push({ ref, digest: source.digest });
  }
 }
 return result.length === 0 ? undefined : result;
}

/** What a compile of the current contract documents gives: plan v3 for picture, the audio plan for a sound-only production. */
export type StudioMediumCompileResult = StudioPlanCompileResult | StudioAudioPlanCompileResult;

/** Select and compile the exact contract inputs used by the intent loop, by the production's medium. */
export function compileStudioPlanFromState(state: StudioBindingState): StudioMediumCompileResult {
 const audio = (state.medium ?? "picture") === "audio";
 const types: readonly string[] = audio ? STUDIO_AUDIO_COMPILED_CONTRACT_TYPES : STUDIO_COMPILED_CONTRACT_TYPES;
 const documents: StudioCompileDocument[] = [];
 for (const artifact of state.artifacts.values()) {
  if (!types.includes(artifact.type) || artifact.content === null) continue;
  documents.push({ artifactId: artifact.artifactId, type: artifact.type, revision: artifact.revision, digest: artifact.digest, content: artifact.content });
 }
 return audio ? compileStudioAudioPlan(documents) : compileStudioPlan(documents);
}

/**
 * Compiles the current contract documents into plan v3. When the plan compiles and its digest differs from the pointer,
 * writes a new production-plan revision (origin transform, authored by the system). Never touches the production document.
 */
export async function recompileStudioPlan(db: StateDatabase, address: StudioAddress, options: StudioClockOptions & { readonly reviewedCompile?: StudioResumeIntent["compile"] } = {}): Promise<StudioRecompile> {
 const fenced = await fenceStudioWorkDatabase(db, address, options.expectedEpoch);
 db = fenced.db;
 const fence = await studioArtifactFence(db, address);
 const state = await loadStudioBindingState(db, address);
 const pointer = pointerOf(state);
 const compiled = compileStudioPlanFromState(state);
 if (options.reviewedCompile !== undefined) {
  const stored = await readPlanPointer(db, address);
  if (!samePlanRef(pointer, stored)) throw new StudioIntentBindingChanged();
  if (!compiled.ok) throw new StudioIntentBindingChanged();
 }
 if (!compiled.ok) return { changed: false, pointer, failures: compiled.failures };
 const audioSources = "recordings" in compiled.plan ? await studioAudioPlanSources(db, address, state, compiled.inputs) : null;
 if (pointer !== null && pointer.digest === compiled.digest) {
  if (audioSources === null) return { changed: false, pointer, failures: [] };
  const plan = await db.get<StudioRevision>(studioArtifactRevisionPath(address.accountId, address.productionId, PLAN_ARTIFACT, pointer.revision));
  const previous = plan === null ? null : readStudioAudioPlanProvenance(
   await db.get(studioAudioPlanProvenancePath(address, pointer.revision, pointer.digest)),
   { artifactId: PLAN_ARTIFACT, revision: pointer.revision, digest: pointer.digest }, plan.inputs,
  );
  if (previous !== null && canonicalStateJson(previous.inputs) === canonicalStateJson(audioSources)) return { changed: false, pointer, failures: [] };
 }

 const inputs = studioArtifactInputDigest(state, PLAN_ARTIFACT);
 if (!inputs.ok) {
  if (options.reviewedCompile !== undefined) throw new StudioIntentBindingChanged();
  throw new StudioControllerRefused(`${PLAN_ARTIFACT} has no current input digest`, inputs.reasons);
 }
 if (options.reviewedCompile !== undefined) {
  const reviewed = options.reviewedCompile;
  if (reviewed === null || !samePlanRef(pointer, reviewed.base) || reviewed.inputDigest !== inputs.digest || reviewed.compiledDigest !== compiled.digest) throw new StudioIntentBindingChanged();
 }
 const planRefs = [...compiled.inputs, ...(await studioContentLineage(db, address, PLAN_ARTIFACT, compiled.plan))];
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
   summary: (state.medium ?? "picture") === "audio" ? "Compiled the contract documents into the audio plan" : "Compiled the contract documents into plan v3",
   inputs: compiled.inputs,
   lineage: planRefs.length > 0 ? { from: "sources", refs: planRefs } : { from: "no_recording_content" },
   inputDigest: inputs.digest,
  },
  {
   ...(options.clock ? { clock: options.clock } : {}),
   expectedEpoch: fenced.epoch,
   guard: async (tx) => {
    if (await studioArtifactFence(tx, address) !== fence) {
     if (options.reviewedCompile !== undefined) throw new StudioIntentBindingChanged();
     throw new StateConflict("the artifacts moved since the plan was compiled");
    }
    if (options.reviewedCompile !== undefined && (options.reviewedCompile === null || !samePlanRef(await readPlanPointer(tx, address), options.reviewedCompile.base))) throw new StudioIntentBindingChanged();
   },
  },
  undefined,
  "recordings" in compiled.plan ? undefined : consumedByCompiledPlan(state, compiled.plan),
  audioSources ?? undefined,
 ).catch((error: unknown) => {
  if (options.reviewedCompile !== undefined && (error instanceof StudioArtifactConflict || error instanceof StudioArtifactRefused)) throw new StudioIntentBindingChanged();
  throw error;
 });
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
export async function startStudioIntent(db: StateDatabase, address: StudioAddress, options: StudioClockOptions & { readonly reviewedPlan?: StudioResumePlanRef } = {}): Promise<StudioStart> {
 db = (await fenceStudioWorkDatabase(db, address, options.expectedEpoch)).db;
 const before = await studioProduction(db, address);
 if (engineOf(before) !== null) throw new StateConflict("intent is already started");
 const beforePointer = await readPlanPointer(db, address);
 if (beforePointer === null) throw new StudioControllerRefused("no production-plan to start intent on", ["production-plan has no revision"]);
 if (options.reviewedPlan !== undefined && !samePlanRef(beforePointer, options.reviewedPlan)) throw new StudioIntentBindingChanged();

 const scope = scopeOf(address);
 const at = nowOf(options);
 const published = await publishJsonValue(db, scope, "studio-run", asJson(intentRun(address.productionId, studioPipelineFor(await productionMedium(db, address)), iso(at))));
 const productionPath = productionPathOf(address);
 const headPath = headPathOf(address);

 return db.transaction(async (tx) => {
  const production = await tx.get<Production>(productionPath);
  if (!production || !isStudioState(production.state)) throw new StateConflict("studio production not found");
  assertActive(production);
  if (engineOf(production) !== null) throw new StateConflict("intent is already started");
  const pointer = await readPlanPointer(tx, address);
  if (pointer === null) throw new StudioControllerRefused("no production-plan to start intent on", ["production-plan has no revision"]);
  if (options.reviewedPlan !== undefined && !samePlanRef(pointer, options.reviewedPlan)) throw new StudioIntentBindingChanged();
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
 * while any action that serializes work is pending or running (L14: every one but a held gate that never ran, studioSerializingActions), and refuses if the production moved between the check and the transaction.
 */
export async function replanStudioProduction(db: StateDatabase, address: StudioAddress, options: StudioClockOptions & { readonly reviewedReplan?: NonNullable<StudioResumeIntent["replan"]> } = {}): Promise<StudioReplan> {
 db = (await fenceStudioWorkDatabase(db, address, options.expectedEpoch)).db;
 const production = await studioProduction(db, address);
 if (engineOf(production) === null) throw new StateConflict("intent is not started");
 assertActive(production);
 const plan = await readPlanPointer(db, address);
 if (plan === null) throw new StudioControllerRefused("no production-plan to re-plan onto", ["production-plan has no revision"]);
 const head = await readHead(db, address);
 if (head === null) throw new StateConflict("controller head is missing");
 if (head.planRevision === plan.revision && head.planDigest === plan.digest) return { replanned: false, head };
 if (options.reviewedReplan !== undefined && (!samePlanRef(plan, options.reviewedReplan.to)
  || head.planRevision !== options.reviewedReplan.from.planRevision || head.planDigest !== options.reviewedReplan.from.planDigest)) throw new StudioIntentBindingChanged();
 if ((await studioSerializingActions(db, address)).length > 0) throw new StateConflict("an action is pending or running; re-plan waits for it");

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
  if (options.reviewedReplan !== undefined && (!samePlanRef(pointer, options.reviewedReplan.to)
   || persisted.planRevision !== options.reviewedReplan.from.planRevision || persisted.planDigest !== options.reviewedReplan.from.planDigest)) throw new StudioIntentBindingChanged();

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

/** The unit view of one unit in a graph view, in whichever station holds it. */
export function unitViewOf(graph: WorkflowGraphView, unitId: string): UnitView | undefined {
 for (const station of graph.stations) {
  const unit = station.units.find((item) => item.id === unitId);
  if (unit !== undefined) return unit;
 }
 return undefined;
}

/** The status one gate of one unit has in a graph view, or undefined when the view holds no such gate. */
export function gateStatusOf(graph: WorkflowGraphView, unitId: string, gate: string): WorkflowStatus | undefined {
 return unitViewOf(graph, unitId)?.gates.find((item) => item.id === gate)?.status;
}

/**
 * The studio view a decision or a transition reads: the state with its qualified table, the run the head names, the review
 * records and the human authority they give, and the evaluation (evaluation.ts). Reads only.
 */
let checkCatalog: readonly StudioJudgeCatalogOffer[] | undefined;


async function viewOf(db: StateDatabase, address: StudioAddress, initialState: StudioBindingState, initialProduction: Production): Promise<StudioProductionView> {
 const catalog = checkCatalog ??= loadProviderCatalog().entries;
 let state = initialState;
 let production = initialProduction;
 for (let attempt = 0; attempt < 3; attempt++) {
  const confirmed = state.release === null ? new Map() : await loadStudioCheckCalls(db, state.release, catalog);
  const head = await readHead(db, address);
  const run = head === null ? null : await loadStudioRun(db, address, head);
  const review = await loadStudioReviewState(db, address);
  let human = studioHumanAuthority(review, state.policy, production, address.accountId);
  const project = (authority: StudioHumanAuthority) => run === null ? null : evaluateStudio({
   state, run, human: authority, policy: state.policy, pipeline: studioPipelineFor(state.medium ?? "picture"),
   productionId: address.productionId, confirmed, catalog, mediaOf: (current, unit, node) => {
    const entry = STUDIO_INSTRUMENTS()[node.instrument];
    if (entry !== undefined && entry.kind === "media") {
     try { return studioSubjectMedia({ state: current, unit, node, subjects: entry.subject(current, unit) }); }
     catch { return null; }
    }
    return studioSubjectMedia({ state: current, unit, node });
   }
  });
  let evaluation = project(human);
  if (evaluation !== null) {
   const preliminary: StudioProductionView = { production, state: { ...state, qualified: evaluation.qualified }, head, run, review, human, evaluation, checkCalls: confirmed, checkCatalog: catalog };
   const joined = await readStudioJoinHumanAuthority(db, address, preliminary);
   if (joined.evidence.length !== human.evidence.length) { human = joined; evaluation = project(human); }
  }
  const again = state.release === null ? new Map() : await loadStudioCheckCalls(db, state.release, catalog);
  const ordered = (calls: StudioConfirmedChecks) => [...calls.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  if (studioDigest(ordered(confirmed)) === studioDigest(ordered(again))) {
   return {
    production, state: evaluation === null ? state : { ...state, qualified: evaluation.qualified }, head, run, review, human, evaluation,
    checkCalls: confirmed, checkCatalog: catalog
   };
  }
  state = await loadStudioBindingState(db, address, state.release);
  production = await studioProduction(db, address);
 }
 throw new StateConflict("check confirmations changed while the production was read");
}

/** Evaluate only a factory-minted candidate projection, never arbitrary caller-provided state. */
export async function evaluateProspectiveShotSource(db: StateDatabase, address: StudioAddress, source: StudioStageBindingSource): Promise<StudioProductionView> {
 // The source module already imports this controller; defer the capability check to avoid an initialization cycle.
 const { prospectiveShotSourceInput } = await import("./stage-calls.ts");
 const captured = prospectiveShotSourceInput(db, address, source);
 const view = await viewOf(db, address, captured.state, captured.production);
 const again = prospectiveShotSourceInput(db, address, source);
 if (studioDigest([...view.state.artifacts]) !== studioDigest([...again.state.artifacts])
  || studioDigest(view.state.policy) !== studioDigest(again.state.policy)
  || studioDigest(view.state.release) !== studioDigest(again.state.release)
  || studioDigest(view.production) !== studioDigest(again.production)) throw new StateConflict("prospective shot source moved while it was evaluated");
 return view;
}

/** The studio view of a production, read outside any transaction (see viewOf). */
export async function readStudioProductionView(db: StateDatabase, address: StudioAddress, release: StudioGateRelease | null): Promise<StudioProductionView> {
 const production = await studioProduction(db, address);
 const state = await loadStudioBindingState(db, address, release);
 return viewOf(db, address, state, production);
}

/**
 * The refusals a gate on a unit of the run meets (L17, L20, L32, L33): a waiting gate, a still with no current still, a cut
 * lock with no current edit decision, and an assembly before the cut lock has passed. Empty when the gate may be enqueued.
 */
function gateRunReasons(view: StudioProductionView, evaluation: StudioEvaluation, unit: StudioUnitRef, gate: EngineGate): string[] {
 const reasons: string[] = [];
 const judged = evaluation.units.find((item) => item.unit.id === unit.id);
 if (judged !== undefined && Object.hasOwn(judged.waiting, gate)) reasons.push(`${gate} on ${unit.id} waits: ${judged.waiting[gate]}`);
 const shotId = unit.params["shotId"];
 if (gate === "still" && unit.kind === "shot" && shotId !== undefined) {
  const candidate = studioCandidate(view.state, "shot-still", shotId);
  if (!candidate.ok) reasons.push(`no still of ${shotId} to inspect: ${candidate.reasons.join("; ")}`);
  else if (!candidate.current) reasons.push(`the still of ${shotId} is not current: ${candidate.reasons.join("; ") || "its inputs changed"}`);
 }
 if (gate === "cut_lock") {
  const decision = studioArtifactCurrency(view.state, "edit-decision");
  if (!decision.current) reasons.push(`the edit decision is not current: ${decision.reasons.join("; ") || "no current revision"}`);
  if (studioStageRequiresRenderedGateInputs("cut")) {
   const proxy = studioArtifactCurrency(view.state, "cut-proxy");
   if (!proxy.current) reasons.push(`the cut proxy is not current: ${proxy.reasons.join("; ") || "no current revision"}`);
  }
 }
 if (gate === "assembly") {
  const cutLock = gateStatusOf(evaluation.graph, CUT_UNIT.id, "cut_lock");
  if (cutLock !== "passed") reasons.push(`assembly waits for cut_lock to pass: cut_lock is ${cutLock ?? "absent"}`);
  if (studioStageRequiresRenderedGateInputs("qc")) {
   for (const artifactId of view.state.medium === "audio" ? ["program-mix"] as const : ["program-mix", "finished-cut"] as const) {
    const artifact = studioArtifactCurrency(view.state, artifactId);
    if (!artifact.current) reasons.push(`${artifactId} is not current: ${artifact.reasons.join("; ") || "no current revision"}`);
   }
  }
 }
 return reasons;
}

/**
 * Enqueues one gate action for one authority of a unit's gate. The action id binds the gate, the authority and the binding
 * digest (L16), so a gate is enqueued at most once per binding and authority. Refuses while the head is behind the plan
 * pointer, while any action is outstanding, and while the gate may not run (gateRunReasons, and the binding).
 */
export async function enqueueStudioGateAction(db: StateDatabase, address: StudioAddress, request: StudioGateRequest, options: StudioGateLeaseOptions): Promise<StudioGateEnqueued> {
 const work = await fenceStudioWorkDatabase(db, address, options.expectedEpoch);
 db = work.db;
 const fence = await studioCommitFence(db, address);
 const production = await studioProduction(db, address);
 if (engineOf(production) === null) throw new StateConflict("intent is not started");
 assertActive(production);
 const state = await loadStudioBindingState(db, address, options.release);
 const plan = pointerOf(state);
 const head = await readHead(db, address);
 if (plan === null || head === null) throw new StateConflict("re-plan required: no plan pointer or controller head");
 if (head.planRevision !== plan.revision || head.planDigest !== plan.digest) throw new StateConflict("re-plan required: the head binds an earlier plan revision");
 const outstanding = await outstandingActions(db, address);
 const canCoexist = (action: Action) => {
  if (request.authority !== "instrument" || (request.cost ?? "free") !== "free" || action.status !== "pending" || action.kind !== STUDIO_GATE_ACTION_KIND || action.paid) return false;
  const payload = action.payload as unknown as StudioGateActionPayload;
  return payload.format === STUDIO_GATE_ACTION_FORMAT && payload.authority === "agent";
 };
 if (outstanding.some((action) => !canCoexist(action))) throw new StateConflict("an action is outstanding for this production");

 const view = await viewOf(db, address, state, production);
 const { unit, gate, authority } = request;
 const reasons: string[] = [];
 const inRun = view.run !== null && view.run.run.stations.some((station) => station.units.some((item) => item.id === unit.id));
 if (!inRun) reasons.push(`unit ${unit.id} is not in the run`);
 const record = state.policy.gates.find((item) => item.station === UNIT_KIND_STATION[unit.kind] && item.unitKind === unit.kind && item.gate === gate);
 if (record === undefined) reasons.push(`no policy record for ${unit.kind} gate ${gate}`);
 else if (!record.authorities.includes(authority)) reasons.push(`${authority} is not an authority of ${gate}`);
 const hasInstrumentNodes = studioEvidenceNodes(view.state)
  .some((node) => node.unitKind === unit.kind && node.gate === gate && node.authority === "instrument");
 const cost = authority === "instrument" && (hasInstrumentNodes || request.cost !== undefined) ? request.cost ?? "free" : undefined;
 const group = cost === undefined ? undefined : {
  cost, instruments: studioEvidenceNodes(view.state)
   .filter((node) => node.unitKind === unit.kind && node.gate === gate && node.authority === "instrument"
    && studioInstrumentCost({ node, state: view.state, unit, release: options.release, registry: STUDIO_INSTRUMENTS() }) === cost).map((node) => node.instrument)
 };
 if (group !== undefined && group.instruments.length === 0) reasons.push(`${cost} instrument group is empty`);
 const bound: StudioGateBindingResult = studioGateBinding(view.state, unit, gate, authority, group);
 if (!bound.ok) reasons.push(...bound.reasons);
 if (inRun && view.evaluation !== null) reasons.push(...gateRunReasons(view, view.evaluation, unit, gate));
 if (!bound.ok || reasons.length > 0) throw new StudioControllerRefused(`gate ${gate} on ${unit.kind} ${unit.id} is not admitted`, reasons);

 const origin = authority === "instrument" && cost === "judged" ? options.shotAcceptance : undefined;
 const verifyOrigin = async (reader: Pick<StateTransaction, "get">): Promise<void> => {
  if (authority !== "instrument" || cost !== "judged") return;
  const current = await readStudioShotAcceptanceReadFence(reader, address);
  const relevant = current?.state === "pending" && current.slots?.some((slot) => slot.kind === "gate_instrument"
   && slot.unitId === unit.id && slot.unitKind === unit.kind && slot.gate === gate);
  if (origin === undefined) {
   if (relevant) throw new StateConflict("the gate has no accepted Shot list origin");
   return;
  }
  const accepted = await assertStudioShotAcceptanceOrigin(reader, address, origin, work.epoch);
  if (current?.candidateId !== accepted.candidateId) throw new StateConflict("the accepted Shot list moved");
  if (!accepted.slots?.some((slot) => slot.kind === "gate_instrument" && slot.unitId === unit.id
   && slot.unitKind === unit.kind && slot.gate === gate && slot.bindingDigest === studioDigest(bound.binding)
   && group?.instruments.includes(slot.instrument))) throw new StateConflict("the gate is not in the accepted Shot list");
 };
 await verifyOrigin(db);
 const payload: StudioGateActionPayload = {
  format: STUDIO_GATE_ACTION_FORMAT,
  unitId: unit.id,
  unitKind: unit.kind,
  gate,
  authority,
  ...(cost === undefined ? {} : { cost }),
  binding: bound.binding,
  planRevision: plan.revision,
  ...(origin === undefined ? {} : { shotAcceptance: origin }),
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
  expectedWorkEpoch: work.epoch,
  nextStatus: production.status === "awaiting_review" ? "awaiting_review" : "active",
  nextState: production.state,
  action: { id: actionId, kind: STUDIO_GATE_ACTION_KIND, paid: false, payload: asJson(payload), ...(options.releaseHoldId === undefined ? {} : { releaseHoldId: options.releaseHoldId }), ...(origin === undefined ? {} : { spendBudgetId: studioCallBudgetId("stage_call", origin.callId) }) },
  guard: async (tx) => {
   if (!sameStudioCommitFence(await studioCommitFence(tx, address), fence)) throw new StateConflict("the artifacts or the reviews moved since the gate was admitted");
   await verifyOrigin(tx);
   for (const prior of outstanding) {
    const current = await tx.get<Action>(hostedActionPath(address.accountId, prior.id));
    if (current === null || !canCoexist(current)) throw new StateConflict("an outstanding action began while the gate was admitted");
   }
  },
 });
 return { production: enqueued.production, action: enqueued.action, binding: bound.binding };
}

function gatePayloadOf(action: Action, productionId: string): StudioGateActionPayload {
 const payload = action.payload as unknown as StudioGateActionPayload;
 if (action.kind !== STUDIO_GATE_ACTION_KIND || action.productionId !== productionId || payload.format !== STUDIO_GATE_ACTION_FORMAT) {
  throw new StateConflict("action is not a studio gate action");
 }
 return payload;
}

/**
 * Finishes a claimed gate action. The evidence records the binding the action was enqueued with, on the station of the
 * unit's kind (UNIT_KIND_STATION). The run value is published outside the transaction. A stale or expired lease is refused
 * before anything is published, so it writes nothing. The transaction re-checks the production revision, the lease and the
 * head's run, and re-plans when the pointer moved.
 */
export async function finishStudioGateAction(db: StateDatabase, address: StudioAddress, finish: StudioGateFinish, options: StudioLeaseOptions & { readonly fence?: StudioCommitFence; readonly within?: (tx: StateTransaction) => Promise<void>; readonly preservePlanOnFinish?: boolean }): Promise<StudioGateFinished> {
 const { lease, expectedRevision, outcome } = finish;
 db = (await fenceStudioWorkDatabase(db, address, options.expectedEpoch)).db;
 await assertStudioWorkActive(db, address, lease.workEpoch ?? null);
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
 const station = UNIT_KIND_STATION[payload.unitKind];
 const evidence: WorkflowEvidence = {
  station,
  unitId: payload.unitId,
  gate: payload.gate,
  binding: payload.binding,
  evidenceId: outcome.evidenceId,
  instrumentAvailable: outcome.instrumentAvailable,
  result: outcome.result,
  authority: payload.authority,
  ...(payload.cost === undefined ? {} : { cost: payload.cost }),
  ...(outcome.decides === false ? { decides: false as const } : {}),
  recordedAt: iso(at),
 };
 const nextRun: StudioRunValue = {
  ...run,
  run: {
   ...run.run,
   updatedAt: iso(at),
   stations: run.run.stations.map((item) =>
    item.slug !== station
     ? item
     : { ...item, units: item.units.map((unit) => (unit.id === payload.unitId && outcome.decides !== false ? { ...unit, gates: { ...unit.gates, [payload.gate]: { status: outcome.result, detail: outcome.detail } } } : unit)) },
   ),
  },
  evidence: [...run.evidence, evidence],
 };
 const published = await publishJsonValue(db, scope, "studio-run", asJson(nextRun));

 return db.transaction(async (store) => {
  const writes: ({ readonly kind: "create" | "set"; readonly path: string; readonly value: unknown } | { readonly kind: "delete"; readonly path: string })[] = [];
  const tx: StateTransaction = {
   get: <T>(path: string): Promise<T | null> => {
    if (writes.length !== 0) throw new Error("Firestore transactions require all reads before writes");
    return store.get<T>(path);
   },
   create: (path, value) => { writes.push({ kind: "create", path, value }); },
   set: (path, value) => { writes.push({ kind: "set", path, value }); },
   delete: (path) => { writes.push({ kind: "delete", path }); },
  };
  const production = await tx.get<Production>(productionPath);
  if (!production || !isStudioState(production.state)) throw new StateConflict("studio production not found");
  if (production.revision !== expectedRevision) throw new StateConflict("production revision moved since the claim");
  assertActive(production);
  const action = await tx.get<Action>(actionPath);
  assertLease(action, lease, productionId, nowOf(options), options.maxClockSkewMs);
  if (options.fence !== undefined && !sameStudioCommitFence(await studioCommitFence(tx, address), options.fence)) throw new StateConflict("the artifacts or reviews moved during gate execution");
  const current = await readHead(tx, address);
  if (current === null) throw new StateConflict("controller head is missing");
  if (current.runRef.digest !== head.runRef.digest) throw new StateConflict("controller run changed; the action is not finished");
  const pointer = await readPlanPointer(tx, address);
  if (pointer === null) throw new StudioControllerRefused("no production-plan to finish onto", ["production-plan has no revision"]);
  const runRef = await verifyPublishedJsonValueByDigest(tx, scope, "studio-run", published.digest);

  // A Resume wake may finish its reviewed binding, but must not replan as a side effect.
  const activePlan = options.preservePlanOnFinish ? { revision: current.planRevision, digest: current.planDigest } : pointer;
  const replanned = activePlan.revision !== current.planRevision || activePlan.digest !== current.planDigest;
  const engine: Engine = { planRevision: activePlan.revision, planDigest: activePlan.digest };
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
  const nextHead: StudioControllerHead = { ...current, productionRevision: revision, planRevision: activePlan.revision, planDigest: activePlan.digest, runRef };
  if (options.within !== undefined) await options.within(tx);
  tx.set(productionPath, nextProduction);
  tx.set(actionPath, doneAction);
  prepared.commit({ productionRevision: revision, planRevision: activePlan.revision, planDigest: activePlan.digest, runRef: asJson(runRef) });
  assertStateMutationBudget(writes.map((write) => write.kind === "delete" ? null : write.value));
  for (const write of writes) {
   if (write.kind === "create") store.create(write.path, write.value);
   else if (write.kind === "set") store.set(write.path, write.value);
   else store.delete(write.path);
  }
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
 * The workflow view of a studio production: the graph over the persisted run with every unit's bindings, unavailable
 * reasons and waits (evaluation.ts), the persisted evidence, the gate policies, the currency of artifacts with graph
 * inputs, the plan resolution and the head binding, the review records, each shot's attempts and escalation, and the
 * qualified table.
 */
export async function readStudioWorkflow(db: StateDatabase, address: StudioAddress, options: { readonly release: StudioGateRelease }): Promise<StudioWorkflowView> {
 const production = await studioProduction(db, address);
 const state = await loadStudioBindingState(db, address, options.release);
 const pipeline = studioPipelineFor(state.medium ?? "picture");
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

 const pointer = pointerOf(state);
 const view = await viewOf(db, address, state, production);
 const currency = [...view.state.artifacts.values()]
  .filter((artifact) => hasGraphInputs(artifact.type))
  .sort((a, b) => (a.artifactId < b.artifactId ? -1 : a.artifactId > b.artifactId ? 1 : 0))
  .map((artifact) => studioArtifactCurrency(view.state, artifact.artifactId));
 const attempts: Record<string, StudioShotAttempts> = {};
 const escalations: Record<string, StudioShotAttempts["escalation"]> = {};
 if (view.run !== null && view.evaluation !== null) {
  for (const unit of view.evaluation.units) {
   const shotId = unit.unit.params["shotId"];
   if (unit.unit.kind !== "shot" || shotId === undefined) continue;
   const found = studioShotAttempts({ state: view.state, run: view.run, review: view.review, policy: state.policy, shotId });
   attempts[shotId] = found;
   escalations[shotId] = found.escalation;
  }
 }

 const plan = (state.medium ?? "picture") === "audio" && state.audioPlan !== undefined && state.audioPlan !== null ? state.audioPlan : state.plan;
 const head = view.head;
 return {
  productionId: address.productionId,
  started: engineOf(production) !== null,
  graph: view.evaluation?.graph ?? null,
  bindings,
  unavailableBindings,
  policies,
  currency,
  plan: plan.ok ? { ok: true, digest: plan.digest, failures: [] } : { ok: false, digest: null, failures: plan.failures },
  head:
   head === null
    ? null
    : { planRevision: head.planRevision, planDigest: head.planDigest, current: pointer !== null && head.planRevision === pointer.revision && head.planDigest === pointer.digest },
  units: view.evaluation?.units ?? [],
  reviews: view.review,
  attempts,
  escalations,
  qualified: view.state.qualified ?? emptyQualified(),
 };
}

/** The still a round judges for one shot: its gate's binding and the digests the round records (L25, 03 section 4.2). */
function stillRoundItem(state: StudioBindingState, shotId: string): StudioRoundItem {
 const candidate = studioCandidate(state, "shot-still", shotId);
 if (!candidate.ok || !candidate.current) throw new StudioControllerRefused(`shot ${shotId} has no current still to review`, candidate.reasons);
 const gate = studioGateBinding(state, shotUnit(shotId), "still");
 if (!gate.ok) throw new StudioControllerRefused(`the still gate of ${shotId} is unbound`, gate.reasons);
 const contract = state.shotContracts.get(shotId);
 if (contract === undefined || !("digest" in contract)) throw new StudioControllerRefused(`shot ${shotId} has no compiled contract`, [shotId]);
 const canon = resolveStudioSelector(state, "canon#refs(shot-contract/{shotId})", { shotId });
 if ("unavailable" in canon) throw new StudioControllerRefused(`the canon references of ${shotId} do not resolve`, [canon.unavailable]);
 return { shotId, stillDigest: candidate.digest, contractDigest: contract.digest, canonRefsDigest: studioDigest(canon.entries), binding: gate.binding };
}

/** The binding of a round (L25, 03 section 4.2): the sorted tuples, the sorted item bindings, and the gate's digests. */
function roundBinding(items: readonly StudioRoundItem[]): StudioReviewBinding {
 const sorted = [...items].sort((a, b) => (a.shotId < b.shotId ? -1 : a.shotId > b.shotId ? 1 : 0));
 const first = sorted[0]!.binding;
 return {
  artifactDigest: studioRoundArtifactDigest(items),
  inputDigest: studioDigest(sorted.map((item) => item.binding)),
  rubricDigest: first.rubricDigest,
  configDigest: first.configDigest,
  controlDigest: first.controlDigest,
  implementationDigest: first.implementationDigest,
 };
}

/** The opening fields every review version carries: who may decide, what was shown, and the production revision it opened at. */
function openingOf(input: StudioOpeningInput, production: Production) {
 return {
  eligibleReviewersByRole: input.eligibleReviewersByRole,
  viewingDigests: [...input.viewingDigests],
  workingDocumentsShown: [...input.workingDocumentsShown],
  openedAtProductionRevision: production.revision,
 };
}

/** The artifact id of a shot's current still: the candidate a round judges, which a reject is recorded against (S8 decision 3). */
function currentStillArtifactId(state: StudioBindingState, shotId: string): string {
 const candidate = studioCandidate(state, "shot-still", shotId);
 if (!candidate.ok || !candidate.current) throw new StudioControllerRefused(`shot ${shotId} has no current still to review`, candidate.reasons);
 return candidate.artifactId;
}

/**
 * Opens a round of stills (L24, L25): one version over the current still of each shot named, current for each of them.
 * Review writes never move the production revision, the head or an action (L18).
 */
export async function openStudioStillRound(db: StateDatabase, address: StudioAddress, input: StudioStillRoundInput, options: StudioClockOptions = {}): Promise<StudioReviewVersion> {
 const fenced = await fenceStudioWorkDatabase(db, address, options.expectedEpoch);
 db = fenced.db;
 const artifactFence = await studioArtifactFence(db, address);
 const reviewSequence = await studioReviewSequence(db, address);
 const production = await studioProduction(db, address);
 // A stitched segment's still is made from the previous segment's accepted take, which only the production view's qualified table carries.
 const state = (await readStudioProductionView(db, address, input.release)).state;
 const shotIds = [...new Set(input.shotIds)].sort();
 if (shotIds.length === 0) throw new StudioControllerRefused("a still round names at least one shot", ["no shot is named"]);
 const items = shotIds.map((shotId) => stillRoundItem(state, shotId));
 const candidates = Object.fromEntries(shotIds.map((shotId) => [shotId, currentStillArtifactId(state, shotId)]));
 return openStudioReviewVersion(db, address, { stage: "still", round: items, binding: roundBinding(items), ...openingOf(input, production), artifactFence, reviewSequence, candidates }, { ...options, expectedEpoch: fenced.epoch });
}

/** The take a round judges for one shot, beside the approved still it was made from: its review gate's binding and the digests the round records. */
function takeRoundItem(state: StudioBindingState, shotId: string): StudioRoundItem {
 const candidate = studioCandidate(state, "take", shotId);
 if (!candidate.ok || !candidate.current) throw new StudioControllerRefused(`shot ${shotId} has no current take to review`, candidate.reasons);
 const approved = state.qualified?.get("approved")?.get(shotUnit(shotId).id);
 if (approved === undefined || !("artifactId" in approved)) throw new StudioControllerRefused(`shot ${shotId} has no approved still behind its take`, [shotId]);
 const gate = studioGateBinding(state, shotUnit(shotId), "review");
 if (!gate.ok) throw new StudioControllerRefused(`the review gate of ${shotId} is unbound`, gate.reasons);
 const contract = state.shotContracts.get(shotId);
 if (contract === undefined || !("digest" in contract)) throw new StudioControllerRefused(`shot ${shotId} has no compiled contract`, [shotId]);
 return { shotId, takeDigest: candidate.digest, contractDigest: contract.digest, stillDigest: approved.digest, binding: gate.binding };
}

/**
 * Opens a round of takes: one version over the current take of each shot named, current for each of them. It mirrors the
 * round of stills, and judges the review gate, so the person is the check while no confirmed judge decides it.
 */
export async function openStudioTakeRound(db: StateDatabase, address: StudioAddress, input: StudioTakeRoundInput, options: StudioClockOptions = {}): Promise<StudioReviewVersion> {
 const fenced = await fenceStudioWorkDatabase(db, address, options.expectedEpoch);
 db = fenced.db;
 const artifactFence = await studioArtifactFence(db, address);
 const reviewSequence = await studioReviewSequence(db, address);
 // The approved still behind each take is read from the qualified table, which only the production view computes.
 const view = await readStudioProductionView(db, address, input.release);
 if (view.run === null) throw new StudioControllerRefused("the production has no run to review takes of", ["intent is not started"]);
 const production = view.production;
 const state = view.state;
 const shotIds = [...new Set(input.shotIds)].sort();
 if (shotIds.length === 0) throw new StudioControllerRefused("a take round names at least one shot", ["no shot is named"]);
 const items = shotIds.map((shotId) => takeRoundItem(state, shotId));
 const candidates = Object.fromEntries(shotIds.map((shotId) => {
  const candidate = studioCandidate(state, "take", shotId);
  if (!candidate.ok || !candidate.current) throw new StudioControllerRefused(`shot ${shotId} has no current take to review`, candidate.reasons);
  return [shotId, candidate.artifactId];
 }));
 return openStudioReviewVersion(db, address, { stage: "take", round: items, binding: roundBinding(items), ...openingOf(input, production), artifactFence, reviewSequence, candidates }, { ...options, expectedEpoch: fenced.epoch });
}

/** Opens the cut review: one version over the production, bound to the cut lock gate (L20, L33). */
export async function openStudioCutReview(db: StateDatabase, address: StudioAddress, input: StudioOpeningInput, options: StudioClockOptions = {}): Promise<StudioReviewVersion> {
 const fenced = await fenceStudioWorkDatabase(db, address, options.expectedEpoch);
 db = fenced.db;
 const artifactFence = await studioArtifactFence(db, address);
 const reviewSequence = await studioReviewSequence(db, address);
 const production = await studioProduction(db, address);
 const state = await loadStudioBindingState(db, address, input.release);
 const view = await readStudioProductionView(db, address, input.release);
 const cutWaiting = view.evaluation?.units.find((unit) => unit.unit.id === CUT_UNIT.id)?.waiting.cut_lock;
 if (cutWaiting !== undefined) throw new StudioControllerRefused("the cut review waits for the cut's prerequisites", [`cut_lock ${cutWaiting}`]);
 const gate = studioGateBinding(state, CUT_UNIT, "cut_lock");
 if (!gate.ok) throw new StudioControllerRefused("the cut review is not bound", gate.reasons);
 const decision = studioDecisionBinding(state, "cut", { kind: "production" });
 if (!decision.ok) throw new StudioControllerRefused("the cut decision is not bound", decision.reasons);
 return openStudioReviewVersion(db, address, { stage: "cut", subject: { kind: "production" }, binding: decision.binding, ...openingOf(input, production), artifactFence, reviewSequence }, { ...options, expectedEpoch: fenced.epoch });
}

/**
 * Opens the release review: one version over the production, bound to the deliver unit's package gate. It waits for the
 * package check, so a release is never opened over a handoff nobody has checked.
 */
export async function openStudioPackageReview(db: StateDatabase, address: StudioAddress, input: StudioOpeningInput, options: StudioClockOptions = {}): Promise<StudioReviewVersion> {
 const fenced = await fenceStudioWorkDatabase(db, address, options.expectedEpoch);
 db = fenced.db;
 const artifactFence = await studioArtifactFence(db, address);
 const reviewSequence = await studioReviewSequence(db, address);
 const production = await studioProduction(db, address);
 const state = await loadStudioBindingState(db, address, input.release);
 const view = await readStudioProductionView(db, address, input.release);
 const unit = view.evaluation?.units.find((candidate) => candidate.unit.id === DELIVER_UNIT.id);
 if (unit === undefined) throw new StudioControllerRefused("the release waits for the package check", ["the deliver unit does not exist"]);
 const packageWaiting = unit.waiting["package"];
 if (packageWaiting !== undefined) throw new StudioControllerRefused("the release waits for the package check", [`package ${packageWaiting}`]);
 if (!studioPackageCheckWithStanding(view)) throw new StudioControllerRefused("the release waits for the package check", ["the current package check has not passed"]);
 const checkedDecision = studioDecisionBinding(view.state, "package", { kind: "production" });
 const decision = studioDecisionBinding(state, "package", { kind: "production" });
 if (!decision.ok) throw new StudioControllerRefused("the release is not bound", decision.reasons);
 if (!checkedDecision.ok || studioDigest(checkedDecision.binding) !== studioDigest(decision.binding)) {
  throw new StudioControllerRefused("the release waits for the package check", ["the package changed while opening the review"]);
 }
 const checkedOpening: StateDatabase = {
  get: db.get.bind(db), listActions: db.listActions.bind(db),
  transaction: (body) => db.transaction(async (tx) => {
   const checkCalls = await loadStudioCheckCalls(tx, input.release, view.checkCatalog);
   if (!studioPackageCheckWithStanding({ ...view, checkCalls })) throw new StudioControllerRefused("the release waits for the package check", ["the current package check has not passed"]);
   return body(tx);
  }),
 };
 return openStudioReviewVersion(checkedOpening, address, { stage: "package", subject: { kind: "production" }, binding: decision.binding, ...openingOf(input, production), artifactFence, reviewSequence }, { ...options, expectedEpoch: fenced.epoch });
}

/** Opens an intent review: the greenlight for board or plan, or the screening (L22). */
export async function openStudioIntentReview(db: StateDatabase, address: StudioAddress, stage: StudioIntentReviewStage, input: StudioOpeningInput, options: StudioClockOptions = {}): Promise<StudioReviewVersion> {
 const fenced = await fenceStudioWorkDatabase(db, address, options.expectedEpoch);
 db = fenced.db;
 const artifactFence = await studioArtifactFence(db, address);
 const reviewSequence = await studioReviewSequence(db, address);
 const production = await studioProduction(db, address);
 const state = await loadStudioBindingState(db, address, input.release);
 const gate: EngineGate = stage === "screening" ? "screening" : "greenlight";
 const bound = studioGateBinding(state, INTENT_UNIT, gate);
 if (!bound.ok) throw new StudioControllerRefused(`the ${stage} review is not bound`, bound.reasons);
 return openStudioReviewVersion(db, address, { stage, subject: { kind: "production" }, binding: bound.binding, ...openingOf(input, production), artifactFence, reviewSequence }, { ...options, expectedEpoch: fenced.epoch });
}

/**
 * Opens the escalation of one shot (L22): raised when the shot's budget is used and its gate has not passed. Refused when
 * the shot needs none. The binding is the escalation decision's over the shot's contract, stills and takes.
 */
export async function openStudioEscalation(db: StateDatabase, address: StudioAddress, shotId: string, input: StudioOpeningInput, options: StudioClockOptions = {}): Promise<StudioReviewVersion> {
 const fenced = await fenceStudioWorkDatabase(db, address, options.expectedEpoch);
 db = fenced.db;
 const artifactFence = await studioArtifactFence(db, address);
 const reviewSequence = await studioReviewSequence(db, address);
 const view = await readStudioProductionView(db, address, input.release);
 if (view.run === null) throw new StudioControllerRefused("the production has no run to escalate", ["intent is not started"]);
 const applied = await loadStudioAppliedEscalations(db, address, view.review);
 const attempts = studioShotAttempts({ state: view.state, run: view.run, review: view.review, policy: view.state.policy, shotId, applied });
 if (!attempts.escalation.required) throw new StudioControllerRefused(`shot ${shotId} needs no escalation`, [`its still and take budgets are not used up for ${shotId}`]);
 const bound = studioDecisionBinding(view.state, "escalation", { kind: "shot", shotId });
 if (!bound.ok) throw new StudioControllerRefused(`the escalation of ${shotId} is not bound`, bound.reasons);
 return openStudioReviewVersion(db, address, { stage: "escalation", subject: { kind: "shot", shotId }, binding: bound.binding, ...openingOf(input, view.production), artifactFence, reviewSequence }, { ...options, expectedEpoch: fenced.epoch });
}

/**
 * The input digest of an artifact, for an admission. Every future render action calls this (L32): a master's digest is
 * unavailable until the cut lock has passed, and a stale input refuses the render with its reasons.
 */
export function assertStudioArtifactDerivable(state: StudioBindingState, artifactId: string): string {
 const inputs = studioArtifactInputDigest(graphStateOf(state), artifactId);
 if (!inputs.ok) throw new StudioControllerRefused(`${artifactId} is not derivable`, inputs.reasons);
 return inputs.digest;
}

/** How many times the live reader repeats when the artifact fence moves while it reads the state. */
const LIVE_READ_ATTEMPTS = 5;

/**
 * The live bindings of a challenge's subjects, read beside the artifact fence and the policy version (decision 8). Pass the
 * result to recordStudioDecision as `live`: a moved artifact, policy or binding refuses the decision, and a subject whose
 * gate is unbound has no binding and so refuses it. The fence is read before and after the state: any write that lands
 * while the state is read moves the fence, so the read repeats until the fence holds still.
 */
export async function readStudioLiveReviewBindings(db: StateDatabase, address: StudioAddress, release: StudioGateRelease, challengeId: string): Promise<StudioLiveReview> {
 const challenge = await readStudioReviewChallenge(db, address, challengeId);
 if (challenge === null) throw new StudioControllerRefused("no challenge has that id", [challengeId]);
 const record = await readStudioReviewVersion(db, address, challenge.challenge.version);
 if (record === null) throw new StudioControllerRefused("the challenge's review version does not exist", [challengeId]);
 for (let attempt = 0; attempt < LIVE_READ_ATTEMPTS; attempt++) {
  const before = await studioArtifactFence(db, address);
  const view = await viewOf(db, address, await loadStudioBindingState(db, address, release), await studioProduction(db, address));
  if ((await studioArtifactFence(db, address)) !== before) continue;
  const bindings: Record<string, WorkflowBinding> = {};
  for (const target of reviewTargetsOf(record.version)) {
   const unit = studioUnitOf(target.unitId);
   if (unit === null || !challenge.subjectKeys.includes(target.subjectKey)) continue;
   const gate = record.version.stage === "cut" || record.version.stage === "package"
    ? studioDecisionBinding(view.state, record.version.stage, record.version.subject)
    : studioGateBinding(view.state, unit, target.gate as EngineGate);
   if (gate.ok) bindings[target.subjectKey] = gate.binding;
  }
  if (record.version.stage === "escalation") {
   const escalation = studioDecisionBinding(view.state, "escalation", record.version.subject);
   if (escalation.ok) bindings[studioSubjectKey("escalation", record.version.subject)] = escalation.binding;
  }
  return { bindings, artifactFence: studioLiveFenceOf(before, view.state.policy.version) };
 }
 throw new StateConflict("the artifacts moved while the live review was read");
}
