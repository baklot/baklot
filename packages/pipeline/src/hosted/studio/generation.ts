/**
 * Generation and transform actions (Phase C3 and C4 slice S7; DISPATCH.md L29, L30, L36, L37).
 *
 * A still or a take is a `studio.generate` action. Enqueue decides everything from the evaluated state (the intent has
 * passed, the shot's still gate has not, a take has an approved still, the attempt budget and any escalation allow it, and a
 * new attempt is due) and then writes the action and its payload. Nothing else moves. Execution holds the action's lease and
 * admits a generation through `OperationRepository.beginOperation` under the studio authority, dispatches it through the
 * injected transport, stores the bytes as an owned artifact, writes the revision and finishes the action with one fenced
 * commit that appends the attempt to the run.
 *
 * A transform (a composite, excerpt or capture still or take) has no selection, no operation and no reservation: an injected
 * renderer makes its bytes and the finish is the same commit. Artifact revisions and operations never touch the production
 * revision or the controller head (L18); the finish moves both once, through `commitStudioTransition`.
 */
import type { ArtifactRef, ChangeOrigin, Principal } from "../../../../core/src/studio/common.ts";
import type { ProductionPlanShotV3 } from "../../../../core/src/production-plan-v3.ts";
import type { ArtifactStore } from "../../../../core/src/ports.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import type { StudioEscalationApplied } from "../../../../core/src/studio/escalation-applied.ts";
import { withHostedExecution, withHostedSpendAuthority } from "../../../../core/src/spend-authority.ts";
import { captureProviderPollEvidence } from "../provider-poll-evidence.ts";
import { createOwnedArtifactStore } from "../artifact-registry-v2.ts";
import { hostedAccountKey, hostedActionPath, ProductionRepository, StateConflict, type Action, type Json, type Lease, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { loadStudioBindingState, readStudioProductionView } from "./controller.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../provider-catalog.ts";
import { hostedActionId } from "../controller.ts";
import { prepareOperationIndexTransition } from "../operation-index.ts";
import { currentHostedOperationId, emptyActionOperationIndex, hostedActionOperationIndexPath, hostedOperationPath, nextStudioAdmissionOrdinal, operationInputDigest, operationTransportDigest, OperationRepository, type DispatchPermit, type OperationAuthority, type OperationTransport, type ProviderOperation } from "../operation-state.ts";
import { readStudioArtifact, writeStudioArtifact, type StudioGenerator } from "./artifact-store.ts";
import { studioRecordingsThrough } from "./audio/recording-gate.ts";
import type { StudioGenerationClaim } from "./generation-claim.ts";
import { approvedStartFrame, createStudioOperationAuthority, StudioAdmissionHeld, StudioCatalogChanged, studioBoundStillStudy, studioGenerationRequest, studioStepInputs, type PreparedStudioAdmission, type StudioAdmissionContext } from "./admission.ts";
import { StudioRightsHeld } from "./rights-ledger.ts";
import { loadStudioAppliedEscalations } from "./applied-escalations.ts";
import { studioShotAttempts } from "./attempts.ts";
import { captureStudioOperationResult, readStudioOperationResult, type StudioOperationResultReceipt } from "./operation-result.ts";
import { coverageKey, STUDIO_ACT_USE_FORMAT, studioActCoverage, studioActPaths, studioAttemptHeld, studioPersonsAct, studioRetryNamesHold, type StudioActUseRecord } from "./production-authority.ts";
import { studioRetryBlock } from "./retry-prerequisites.ts";
import { STUDIO_ROUTE_HOLD_SENTENCES, type StudioVisibleRouteHold } from "./production-words.ts";
import { STUDIO_POLL_UNUSABLE_LIMIT_MS } from "./poll-limits.ts";
import { readSavedSandPoll, savedSandPollStillBound, UNSAVED_RESULT_DETAIL, type UnverifiedHoldRoute } from "./settlement.ts";
import { isSynchronousStudioOperation } from "./unverified-write-off.ts";
import { studioShotWork } from "./production-starts.ts";
import { StudioCallBudgetExceeded, StudioConfirmedPriceRequired } from "./call-budget.ts";
import {
 assertActive,
 asJson,
 assertStudioLease,
 commitStudioTransition,
 iso,
 studioSerializingActions,
 PLAN_ARTIFACT,
 productionPathOf,
 readStudioHead,
 readStudioPlanPointer,
 sameStudioCommitFence,
 studioCommitFence,
 studioCommitFenceReviewLast,
 studioProduction,
 StudioControllerRefused,
 type StudioAddress,
 type StudioCommitFence,
} from "./controller-core.ts";
import {
 INTENT_UNIT,
 shotUnit,
 studioArtifactPointerPath,
 studioDigest,
 studioGenerationInputDigest,
 type StudioAdmissionHoldReason,
 type StudioAttempt,
 type StudioBindingState,
 type StudioControllerHead,
 type StudioGenerateActionPayload,
 type StudioGenerationAuthority,
 type StudioGenerationRequest,
 type StudioMediaTransport,
 type StudioQuoteSource,
 type StudioRunValue,
 type StudioSendResult,
 type StudioStillRenderer,
 type StudioCredentials, type StudioPollResult, type StudioPricing, type StudioProviderResponse, type StudioSendContext,
} from "./contract.ts";
import { graphStateOf, studioCandidate, type StudioEvaluation } from "./evaluation.ts";
import { studioApprovedShotStudy, studioArtifactInputDigest } from "./graph.ts";
import { STUDIO_GENERATE_ACTION_FORMAT, STUDIO_GENERATE_ACTION_KIND } from "./kind.ts";
import { loadStudioReviewState, studioHumanAuthority, type StudioReviewState } from "./review.ts";
import { bindStudioMediaFetch, checkedStudioSpooledFile, type StudioMediaFetchBinding, type StudioMediaFetchState } from "./media-fetch.ts";
import { readStudioRendererWaitDocument, sameStudioRendererWaitEntry, StudioRendererWaiting, withStudioRendererWait, withoutStudioRendererWait, writeStudioRendererWait, type StudioRendererResume, type StudioRendererWaitEntry } from "./renderer-wait.ts";
import { markStudioOpenWork } from "./open-work-index.ts";
import { assertStudioWorkActive, readStudioReviewedRelease, readStudioWorkFence, studioReleaseScope, StudioWorkStopped } from "./resume-hold.ts";

export interface StudioGenerationTarget {
 readonly shotId: string;
 readonly artifact: "shot-still" | "take";
 /** The measured words of what failed, for a repair take. */
 readonly steering?: readonly string[];
 readonly technique?: string;
 /** The act that covers this spend. The action keeps it. */
 readonly authority?: StudioGenerationAuthority;
 /** The budget of the newest act that covers this step (`production-price.ts`). It is the action's, outside the payload digest; with none, admission holds the step. */
 readonly spendBudgetId?: string;
 /** Bridge requests stay refused until the transitions lane installs its continuity gate and transport. */
 readonly endFrame?: ArtifactRef;
}

export interface StudioGenerationEnqueueOptions {
 /** The gate release the process runs (L20). Gate bindings and the approved qualifier read it. */
 readonly release: StudioGateRelease;
 readonly clock?: () => number;
}

export interface StudioGenerationEnqueued {
 readonly actionId: string;
 readonly payload: StudioGenerateActionPayload;
 readonly production: Production;
}

/** What execution needs from the process. The release is the one enqueue read. */
export interface StudioGenerationRuntime {
 readonly release: StudioGateRelease;
 readonly transport: StudioMediaTransport;
 readonly quotes: StudioQuoteSource;
 readonly renderer?: StudioStillRenderer | undefined;
 readonly artifacts: ArtifactStore;
 /** Read a stored provider poll response by digest for restart recovery. */
 readonly readPollEvidence?: ((digest: string) => Promise<Uint8Array>) | undefined;
 /** Reads the credential a submit or a poll uses, at the operation's revision (L48, L50). */
 readonly credentials: StudioCredentials;
 /** Downloads finished media through the broker, never through paidFetch (L48). */
 downloadMedia(endpointId: string, url: string, binding: StudioMediaFetchBinding): Promise<{ readonly bytes: Uint8Array; readonly mediaType: string }>;
 readonly resultStore?: (owner: { readonly accountId: string; readonly productionId: string; readonly unitId: string; readonly operation: string }, guard: (tx: StateTransaction) => Promise<void>) => ArtifactStore;
 /** Verifies tariffs and quote evidence at admission and dispatch (L43, L44). */
 readonly pricing: StudioPricing;
 /** Trusted process catalog source; absent uses the generated catalog. */
 readonly catalog?: (() => ProviderCatalog) | undefined;
 readonly maxClockSkewMs: number;
 readonly clock?: () => number;
}

export type { StudioGenerationClaim } from "./generation-claim.ts";

export type StudioGenerationOutcome =
 | { readonly outcome: "result"; readonly artifactId: string; readonly revision: number; readonly digest: string; readonly operationId: string | null }
 | { readonly outcome: "failed"; readonly reason: string; readonly operationId: string | null }
 | { readonly outcome: "not_submitted"; readonly operationId: string | null; readonly reason?: StudioAdmissionHoldReason | "catalog_changed" | "request_changed" | "dispatch_refused" | "admission_refused"; readonly detail?: string; readonly notSubmittedReason?: "catalog_changed" }
 | { readonly outcome: "held"; readonly reason: string; readonly detail: string; readonly route?: UnverifiedHoldRoute }
 | { readonly outcome: "waiting_provider"; readonly operationId: string };

export interface StudioGenerationFinished {
 readonly production: Production;
 readonly outcome: StudioGenerationOutcome;
}

/** The evaluated state of a studio production, read outside any transaction. */
export interface StudioGenerationContext {
 readonly production: Production;
 readonly head: StudioControllerHead;
 /** The binding state with its qualified table from the evaluation. */
 readonly state: StudioBindingState;
 readonly run: StudioRunValue;
 readonly review: StudioReviewState;
 readonly applied: readonly StudioEscalationApplied[];
 readonly evaluation: StudioEvaluation;
}

/** A begun generation: its reserved operation and the admission the transport prepared. */
export interface StudioBegun {
 readonly operation: ProviderOperation;
 readonly prepared: PreparedStudioAdmission;
}


const SYSTEM = { kind: "system", component: "studio.generate" } satisfies Principal;

function refuse(message: string, reasons: readonly string[] = []): never {
 throw new StudioControllerRefused(message, reasons);
}

/**
 * The evaluated state of a studio production: the binding state with the qualified table the evaluation resolves, the run,
 * the review records and the evaluation itself. Pure over the reads it makes.
 */
export async function loadStudioGenerationContext(db: StateDatabase, address: StudioAddress, release: StudioGateRelease): Promise<StudioGenerationContext> {
 const view = await readStudioProductionView(db, address, release);
 if (view.head === null || view.run === null || view.evaluation === null) refuse("the production has no controller head");
 const applied = await loadStudioAppliedEscalations(db, address, view.review);
 return { production: view.production, head: view.head, state: view.state, run: view.run, review: view.review, applied, evaluation: view.evaluation };
}

function planShotOf(state: StudioBindingState, shotId: string): ProductionPlanShotV3 {
 if (!state.plan.ok) refuse("the production plan does not compile", state.plan.failures.map((failure) => `${failure.field}: ${failure.reason}`));
 const shot = state.plan.plan.shots.find((item) => item.id === shotId);
 if (shot === undefined) refuse(`the plan has no shot ${shotId}`, [shotId]);
 return shot;
}

/**
 * Intent has passed: the intent station and its one unit pass on the evaluated graph. The graph reads a unit as passed only
 * when its pass loop and outputs hold (evaluation.ts), and a station only once it is locked (L34).
 */
function intentPassed(evaluation: StudioEvaluation): boolean {
 const station = evaluation.graph.stations.find((item) => item.id === "intent");
 const unit = station?.units.find((item) => item.id === INTENT_UNIT.id);
 return station?.status === "passed" && unit?.status === "passed";
}

function gatePassed(evaluation: StudioEvaluation, unitId: string, gate: string): boolean {
 for (const station of evaluation.graph.stations) {
  const unit = station.units.find((item) => item.id === unitId);
  if (unit !== undefined) return unit.gates.find((item) => item.id === gate)?.status === "passed";
 }
 return false;
}

function gateFailed(evaluation: StudioEvaluation, unitId: string, gate: string): boolean {
 for (const station of evaluation.graph.stations) {
  const unit = station.units.find((item) => item.id === unitId);
  if (unit !== undefined) return unit.gates.find((item) => item.id === gate)?.status === "failed";
 }
 return false;
}

function runHasUnit(run: StudioRunValue, unitId: string): boolean {
 return run.run.stations.some((station) => station.units.some((unit) => unit.id === unitId));
}

/** The attempt number of a new attempt: one past every counted attempt and every stored revision of the kind (L19). */
export function nextAttemptNumber(state: StudioBindingState, run: Pick<StudioRunValue, "attempts"> | null, kind: "still" | "take", shotId: string): number {
 const unitId = shotUnit(shotId).id;
 const prefix = kind === "still" ? `shot-still/${shotId}/` : `take/${shotId}/`;
 let highest = 0;
 for (const artifact of state.artifacts.values()) {
  if (!artifact.artifactId.startsWith(prefix)) continue;
  const n = artifact.artifactId.slice(prefix.length);
  if (/^[1-9][0-9]*$/.test(n)) highest = Math.max(highest, Number(n));
 }
 // A known-unsent hold reuses its number. A held operation already sent must not reuse its step.
 for (const attempt of run?.attempts ?? []) {
  if (attempt.unitId === unitId && attempt.kind === kind && attempt.outcome !== "not_submitted" && (attempt.outcome !== "held" || attempt.operationId !== null)) highest = Math.max(highest, attempt.n);
 }
 return highest + 1;
}

/**
 * A still is rejected when a round judged its current still and holds a reject on the shot. A round item's `stillDigest` is
 * the media digest of the still the reviewer saw (the review mirror enforces it), so a new still makes a new attempt due.
 */
function stillRejected(review: StudioReviewState, shotId: string, judgedDigest: string | null): boolean {
 if (judgedDigest === null) return false;
 return review.versions.some((record) => {
  if (record.version.stage !== "still") return false;
  const judged = record.version.round?.items.some((item) => item.shotId === shotId && "stillDigest" in item && item.stillDigest === judgedDigest) ?? false;
  return judged && record.decisions.some((decision) => decision.decision === "reject" && decision.subject.kind === "shot" && decision.subject.shotId === shotId);
 });
}

/** The media digest of the shot's current still (the still candidate), or null while the shot has none. */
function stillJudgedDigest(state: StudioBindingState, shotId: string): string | null {
 const still = studioCandidate(state, "shot-still", shotId);
 return still.ok ? still.digest : null;
}

/** A take is rejected when a take round judged its current take and holds a reject on the shot: only a person's reject buys the next take. */
function takeRejected(review: StudioReviewState, shotId: string, judgedDigest: string | null): boolean {
 if (judgedDigest === null) return false;
 return review.versions.some((record) => {
  if (record.version.stage !== "take") return false;
  const judged = record.version.round?.items.some((item) => item.shotId === shotId && "takeDigest" in item && item.takeDigest === judgedDigest) ?? false;
  return judged && record.decisions.some((decision) => decision.decision === "reject" && decision.subject.kind === "shot" && decision.subject.shotId === shotId);
 });
}

/** The media digest of the shot's current take, or null while the shot has none. */
function takeJudgedDigest(state: StudioBindingState, shotId: string): string | null {
 const take = studioCandidate(state, "take", shotId);
 return take.ok ? take.digest : null;
}

/** The payload of a studio generation action this production owns. */
function payloadOf(action: Action | null, productionId: string): StudioGenerateActionPayload {
 if (action === null || action.kind !== STUDIO_GENERATE_ACTION_KIND || action.productionId !== productionId) refuse("the action is not a studio generation of this production", []);
 const payload = action.payload as unknown as StudioGenerateActionPayload;
 if (payload === null || typeof payload !== "object" || payload.format !== STUDIO_GENERATE_ACTION_FORMAT) refuse("the action payload is not a studio generation", []);
 return payload;
}

/** Bridge work is owned by the transitions lane and cannot be rendered or admitted here. */
function assertExecutablePayload(payload: StudioGenerateActionPayload): void {
 if (payload.endFrame != null) refuse("a bridge take is unavailable until its continuity check is armed", ["unarmed"]);
}

function sameFrame(a: ArtifactRef, b: ArtifactRef): boolean {
 return a.artifactId === b.artifactId && a.revision === b.revision && a.digest === b.digest;
}

function matchesBoundStudy(payload: StudioGenerateActionPayload, study: ArtifactRef): boolean {
 return payload.study != null && payload.study.artifactId === `board-study/${payload.shotId}` && sameFrame(payload.study, study);
}

interface StillStudyGuard {
 readonly study: ArtifactRef;
 readonly guard: (reader: Pick<StateTransaction, "get">) => Promise<void>;
}

/** Capture the current approved study and fence it through the next irreversible step. */
async function prepareStillStudyGuard(db: StateDatabase, address: StudioAddress, release: StudioGateRelease, payload: StudioGenerateActionPayload): Promise<StillStudyGuard | null> {
 if (payload.artifact !== "shot-still") return null;
 const fence = await studioCommitFence(db, address);
 const view = await readStudioProductionView(db, address, release);
 const study = studioBoundStillStudy(view, payload);
 if (study === null || !sameStudioCommitFence(await studioCommitFence(db, address), fence)) throw new StateConflict("the approved board study moved while it was read");
 if (!matchesBoundStudy(payload, study)) refuse("the bound board study moved after this still was queued", [payload.shotId]);
 return {
  study,
  async guard(reader) {
   if (!sameStudioCommitFence(await studioCommitFence(reader, address), fence)) throw new StateConflict("the approved board study or review moved");
   const pointer = await reader.get<{ artifactId: string; type: string; revision: number; digest: string }>(studioArtifactPointerPath(address.accountId, address.productionId, study.artifactId));
   if (pointer === null || pointer.artifactId !== study.artifactId || pointer.type !== "board-study" || pointer.revision !== study.revision || pointer.digest !== study.digest) {
    throw new StateConflict("the approved board study moved");
   }
  },
 };
}

interface PictureGuard {
 readonly study: ArtifactRef | null;
 readonly startFrame: ArtifactRef | null;
 readonly context: StudioGenerationContext;
 readonly guard: (reader: Pick<StateTransaction, "get">) => Promise<void>;
}

/** Re-evaluate the exact queued input and same-shot approval, then fence that observation through publication. */
async function preparePictureGuard(db: StateDatabase, address: StudioAddress, release: StudioGateRelease, payload: StudioGenerateActionPayload): Promise<PictureGuard> {
 const fence = await studioCommitFence(db, address);
 const context = await loadStudioGenerationContext(db, address, release);
 const inputs = studioStepInputs(context, payload);
 const study = studioBoundStillStudy(context, payload);
 const start = inputs.startFrame;
 const snapshot = start === null ? undefined : context.state.artifacts.get(start.artifactId);
 const startFrame = start === null ? null : snapshot === undefined ? null : { artifactId: snapshot.artifactId, revision: snapshot.revision, digest: snapshot.digest };
 if (start !== null && (startFrame === null || startFrame.digest !== start.digest)) throw new StudioControllerRefused("the approved start frame moved", [payload.shotId]);
 if (!sameStudioCommitFence(fence, await studioCommitFenceReviewLast(db, address))) throw new StateConflict("picture inputs moved while they were read");
 if (payload.artifact === "shot-still" && (study === null || !matchesBoundStudy(payload, study))) {
  refuse("the bound board study moved after this still was queued", [payload.shotId]);
 }
 return {
  study, startFrame, context,
  async guard(reader) {
   if (!sameStudioCommitFence(fence, await studioCommitFenceReviewLast(reader, address))) throw new StateConflict("picture inputs or approvals moved");
   for (const ref of [study, startFrame]) {
    if (ref === null) continue;
    const pointer = await reader.get<{ artifactId: string; revision: number; digest: string }>(studioArtifactPointerPath(address.accountId, address.productionId, ref.artifactId));
    if (pointer === null || !sameFrame(pointer, ref)) throw new StateConflict("picture approval input moved");
   }
  },
 };
}

/** A generic conflict is stale only when a fresh stable read proves this exact request is no longer authorized. */
async function confirmedPictureStaleFence(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, runtime: StudioGenerationRuntime, payload: StudioGenerateActionPayload, operation: ProviderOperation): Promise<StudioCommitFence | null> {
 await assertClaimHeld(db, address, claim, runtime);
 const fence = await studioCommitFence(db, address);
 let stale = false;
 try {
  const picture = await preparePictureGuard(db, address, runtime.release, payload);
  stale = boundGenerationRequest(picture.context, payload, operation) === null;
 } catch (error) {
  if (!(error instanceof StudioControllerRefused)) throw error;
  stale = true;
 }
 if (!sameStudioCommitFence(fence, await studioCommitFenceReviewLast(db, address))) throw new StateConflict("picture inputs moved while staleness was checked");
 return stale ? fence : null;
}

/** A reserved quote is unusable when its persisted admission fence actually moved. */
async function confirmedAdmissionMovedFence(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, runtime: StudioGenerationRuntime, operation: ProviderOperation): Promise<StudioCommitFence | null> {
 await assertClaimHeld(db, address, claim, runtime);
 const quoted: ProviderOperation & { readonly studioFence?: StudioCommitFence } = operation;
 if (quoted.studioFence === undefined) return null;
 const fence = await studioCommitFence(db, address);
 if (!sameStudioCommitFence(fence, await studioCommitFenceReviewLast(db, address))) throw new StateConflict("admission inputs moved while they were checked");
 return sameStudioCommitFence(fence, quoted.studioFence) ? null : fence;
}

/**
 * Enqueues one still or take of a shot. Refuses, writing nothing, when the controller head is behind the plan pointer, an
 * action is outstanding, intent has not passed, the unit is not in the run, the shot's still gate has passed (a still), a
 * take has no approved still (its input digest is unavailable), an escalation is required, the attempt budget is used, or no
 * new attempt is due. A generated shot gets a generation action; a composite, excerpt or capture shot gets a transform.
 */
export async function enqueueStudioGeneration(db: StateDatabase, address: StudioAddress, target: StudioGenerationTarget, options: StudioGenerationEnqueueOptions): Promise<StudioGenerationEnqueued> {
 const workFence = await assertStudioWorkActive(db, address);
 if (target.authority?.kind === "retry") {
  const waits = await readStudioRendererWaitDocument(db, address);
  const entry = Object.values(waits?.steps ?? {}).find((item) => item.shotId === target.shotId && item.artifact === target.artifact);
  if (entry !== undefined && await inspectStudioRendererWait(db, address, entry, options.release) === "ready") {
   const original = await db.get<Action>(hostedActionPath(address.accountId, entry.actionId));
   if (original === null) throw new StateConflict("renderer origin moved");
   const retained = studioReleaseScope(original, workFence.epoch) !== null;
   const release = retained ? await readStudioReviewedRelease(db, address, workFence.epoch) : null;
   if (retained && !release?.rendererWaits.some((item) => item.logicalStepId === entry.logicalStepId && item.actionId === entry.actionId && item.inputDigest === entry.inputDigest)) {
    throw new StudioRendererWaiting(entry.logicalStepId);
   }
   return enqueueStudioGenerationWithWait(db, address, target, options, entry, workFence.epoch,
    retained && workFence.epoch !== null ? { holdId: workFence.epoch, original } : undefined);
  }
 }
 return enqueueStudioGenerationWithWait(db, address, target, options, null, workFence.epoch);
}

async function enqueueStudioGenerationWithWait(db: StateDatabase, address: StudioAddress, target: StudioGenerationTarget, options: StudioGenerationEnqueueOptions, resume: StudioRendererWaitEntry | null, workEpoch: string | null, reviewedRenderer?: { readonly holdId: string; readonly original: Action }): Promise<StudioGenerationEnqueued> {
 const clock = options.clock ?? Date.now;
 const { accountId, productionId } = address;
 const fence = await studioCommitFence(db, address);
 const context = await loadStudioGenerationContext(db, address, options.release);
 const { production, head, state, run, review, applied, evaluation } = context;
 assertActive(production);
 if (production.status !== "active") refuse("the production is not active", [production.status]);
 const pointer = await readStudioPlanPointer(db, address);
 if (pointer === null || pointer.revision !== head.planRevision || pointer.digest !== head.planDigest) refuse("the controller head is behind the plan pointer", []);
 const outstanding = await studioSerializingActions(db, address);
 if (outstanding.length > 0) refuse("an action is outstanding", outstanding.map((action) => action.id));
 if (!intentPassed(evaluation)) refuse("intent has not passed", ["intent"]);

 const unit = shotUnit(target.shotId);
 if (!runHasUnit(run, unit.id)) refuse(`${unit.id} is not a unit of the run`, [unit.id]);
 const unknown = await unknownOperationOf(db, accountId, run, unit.id);
 if (unknown !== null) refuse(`submission_unknown: ${unit.id} holds operation ${unknown}, whose submission is unknown`, ["submission_unknown", unknown]);
 const shot = planShotOf(state, target.shotId);
 const kind: "still" | "take" = target.artifact === "take" ? "take" : "still";
 let study: ArtifactRef | null = null;
 if (kind === "still") {
  const approved = studioApprovedShotStudy(context, target.shotId);
  if (!approved.ok) refuse(`a still of ${target.shotId} needs its approved board study`, [approved.reason]);
  study = approved.study;
 }
 // A person's act that reaches a held step retries the hold the run is in now. This is the run the commit below is fenced on (the production
 // revision was read before it), so what the driver read earlier, however stale, cannot spend the act on a hold that has moved, or twice.
 const act = target.authority !== undefined && studioPersonsAct(target.authority) ? target.authority : null;
 const lastTry = (run.attempts ?? []).filter((item) => item.unitId === unit.id && item.kind === kind).at(-1);
 const heldNow = lastTry !== undefined && studioAttemptHeld(lastTry);
 // A Try again is the owner's call on one step. Its record names the shot and the kind of step, and it is no authority for any other, held or
 // not: another shot's first try, or the step that follows the one it covered, is the production's own work and is queued as finished work.
 if (act !== null && act.kind === "retry" && !(await studioActCoverage(db, address, review, act)).has(coverageKey(target.shotId, kind))) refuse(`this Try again names another step than the ${target.artifact} of ${target.shotId}`, [unit.id]);
 if (kind === "take" && target.authority?.kind === "retry") {
  const blocked = studioRetryBlock(context, target.shotId, kind);
  if (blocked !== null) refuse(`a take retry of ${target.shotId} needs its current approvals`, [blocked]);
 }
 if (target.endFrame !== undefined) refuse("a bridge take is unavailable until its continuity check is armed", ["unarmed"]);
 const steering = target.steering ?? [];
 if (!Array.isArray(steering) || steering.some((line) => typeof line !== "string" || line.trim().length === 0)) refuse("invalid generation steering", []);
 if (target.technique !== undefined && (typeof target.technique !== "string" || target.technique.trim().length === 0)) refuse("invalid generation technique", []);
 const technique = target.technique ?? null;
 const work = studioShotWork(shot, kind);
 const generated = work.mode === "generation";
 if (!generated && (steering.length > 0 || technique !== null)) refuse("a transform takes no steering or technique", [target.shotId]);
 if (kind === "still" && gatePassed(evaluation, unit.id, "still")) refuse(`the still gate of ${unit.id} has passed`, [unit.id]);

 const attempts = studioShotAttempts({ state, run, review, policy: state.policy, shotId: target.shotId, applied });
 const counted = kind === "still" ? attempts.still : attempts.take;
 if (counted.inputDigest === null) refuse(`the ${target.artifact} input digest is unavailable`, counted.reasons);
 const contextDigest = counted.inputDigest;
 // The Try again names this hold under these inputs: a replan that moved the shot's inputs after the press makes the press one for a step the person did not see.
 if (act !== null && heldNow && !studioRetryNamesHold(act, run, target.shotId, kind, contextDigest)) refuse(`the hold or the inputs this Try again named have moved: ${unit.id}`, [unit.id]);
 const inputDigest = studioGenerationInputDigest(contextDigest, steering, technique);
 let startFrame: ArtifactRef | null = null;
 if (kind === "take") {
  const approved = approvedStartFrame(state, target.shotId);
  if ("unavailable" in approved) refuse(`a take of ${target.shotId} needs its approved still`, [approved.unavailable]);
  const still = state.artifacts.get(approved.artifactId);
  if (still === undefined || still.type !== "shot-still" || still.digest !== approved.digest) refuse(`a take of ${target.shotId} needs its approved still`, ["the approved still is not current"]);
  startFrame = { artifactId: still.artifactId, revision: still.revision, digest: still.digest };
 }
 if (generated) {
  if (attempts.escalation.required && attempts.escalation.stage === kind) refuse(`an escalation is required before the ${target.artifact} of ${target.shotId}`, []);
  if (counted.exhausted) refuse(`the ${target.artifact} attempt budget is used`, [`${counted.used} of ${counted.budget} used`]);
  const candidate = studioCandidate(state, kind === "still" ? "shot-still" : "take", target.shotId);
  const due = !candidate.ok || !candidate.current
   || (kind === "still" && (stillRejected(review, target.shotId, stillJudgedDigest(state, target.shotId)) || gateFailed(evaluation, unit.id, "still")))
   || (kind === "take" && (gateFailed(evaluation, unit.id, "technical") || takeRejected(review, target.shotId, takeJudgedDigest(state, target.shotId))));
  if (!due) refuse(`no new ${target.artifact} attempt is due for ${target.shotId}`, [unit.id]);
 }

 const attempt = nextAttemptNumber(state, run, kind, target.shotId);
 const logicalStepId = `shot/${target.shotId}/${kind}/${attempt}`;
 const expectedOrdinal = generated ? await nextStudioAdmissionOrdinal(db, accountId, { productionId, logicalStepId, inputBindingDigest: inputDigest }) : 0;
 const payload: StudioGenerateActionPayload = {
  format: STUDIO_GENERATE_ACTION_FORMAT,
  unitId: unit.id,
  shotId: target.shotId,
  artifact: target.artifact,
  mode: work.mode,
  operationClass: work.operationClass,
  attempt,
  logicalStepId,
  expectedOrdinal,
  inputDigest,
  planRevision: head.planRevision,
  planDigest: head.planDigest,
  ...(inputDigest === contextDigest ? {} : { contextDigest }),
  ...(kind === "still" ? { study } : {}),
  startFrame,
  steering: [...steering],
  technique,
  ...(target.authority === undefined ? {} : { authority: target.authority }),
 };
 // A hold or a cancel before admission admits no operation, so the step keeps its ordinal: its retry is a new action by suffix.
 const lapsed = (run.attempts ?? []).filter((item) => item.unitId === unit.id && item.kind === kind && item.n === attempt && item.operationId === null && (item.outcome === "held" || item.outcome === "not_submitted")).length;
 const actionKey = lapsed === 0 ? `generate/${logicalStepId}/${expectedOrdinal}` : `generate/${logicalStepId}/${expectedOrdinal}/${lapsed}`;
 const actionId = hostedActionId(productionId, actionKey, inputDigest);
 const usePath = act === null ? null : studioActPaths.use(address, act, target.shotId, kind);
 const enqueued = await new ProductionRepository(db, accountId, { maxClockSkewMs: 0, clock }).enqueue({
  productionId,
  expectedRevision: production.revision,
  expectedWorkEpoch: workEpoch,
  nextStatus: "active",
  nextState: production.state,
  action: {
   id: actionId, kind: STUDIO_GENERATE_ACTION_KIND, paid: false, payload: asJson(payload),
   ...(target.spendBudgetId === undefined ? {} : { spendBudgetId: target.spendBudgetId }),
   ...(reviewedRenderer === undefined || resume === null ? {} : { releaseHoldId: reviewedRenderer.holdId, studioRendererSource: { logicalStepId: resume.logicalStepId, actionId: resume.actionId, inputDigest: resume.inputDigest } })
  },
  guard: async (tx) => {
   await assertStudioWorkActive(tx, address, workEpoch);
   const before = payload.mode === "transform" ? await readStudioRendererWaitDocument(tx, address) : null;
   const waiting = before?.steps[logicalStepId];
   if (!sameStudioCommitFence(await studioCommitFence(tx, address), fence)) throw new StateConflict(payload.mode === "transform" ? "renderer input moved" : "generation input moved");
   // The act's use of this step is read with the other fences, before any write, and spent after them: this transaction decides both.
   const used = usePath === null ? null : await tx.get<unknown>(usePath);
   if (used !== null && heldNow) refuse(`this call, decision or Try again already tried ${unit.id}`, [unit.id]);
   if (resume !== null) {
    if (payload.mode !== "transform" || payload.inputDigest !== resume.inputDigest || payload.attempt !== resume.attempt || payload.logicalStepId !== resume.logicalStepId || !sameStudioRendererWaitEntry(waiting, resume)) throw new StateConflict("renderer wait moved");
    if (reviewedRenderer !== undefined) {
     const release = await readStudioReviewedRelease(tx, address, workEpoch);
     const original = await tx.get<Action>(hostedActionPath(address.accountId, resume.actionId));
     if (release?.holdId !== reviewedRenderer.holdId || !release.rendererWaits.some((item) => item.logicalStepId === resume.logicalStepId && item.actionId === resume.actionId && item.inputDigest === resume.inputDigest)
      || original === null || studioDigest(original) !== studioDigest(reviewedRenderer.original)) throw new StateConflict("reviewed renderer origin moved");
    }
   } else if (waiting !== undefined && waiting.inputDigest === inputDigest) {
    throw new StudioRendererWaiting(logicalStepId);
   }
   await markStudioOpenWork(tx, address, clock());
   if (before !== null && waiting !== undefined) writeStudioRendererWait(tx, address, before, withoutStudioRendererWait(before, logicalStepId));
   if (usePath !== null && act !== null && used === null) {
    tx.create(usePath, { format: STUDIO_ACT_USE_FORMAT, productionId, shotId: target.shotId, kind, act: studioDigest(act), actionId, at: iso(clock()) } satisfies StudioActUseRecord);
   }
  },
 });
 return { actionId, payload, production: enqueued.production };
}

type RendererWaitDisposition = "ready" | "busy" | "deferred" | "stale" | "unresolved";

/** The same pre-enqueue selection serves the owner preview and the actual consumer. */
async function inspectStudioRendererWait(db: StateDatabase, address: StudioAddress, entry: StudioRendererWaitEntry, release: StudioGateRelease): Promise<RendererWaitDisposition> {
 const waits = await readStudioRendererWaitDocument(db, address);
 if (!sameStudioRendererWaitEntry(waits?.steps[entry.logicalStepId], entry)) return "busy";
 const production = await db.get<Production>(productionPathOf(address));
 if (production === null || production.id !== address.productionId || !Number.isSafeInteger(production.revision) || production.revision < 0
  || !["active", "awaiting_review", "completed", "cancelled"].includes(production.status)) return "unresolved";
 if (production.status === "completed" || production.status === "cancelled") return "stale";
 if (production.status !== "active") return "deferred";
 const action = await db.get<Action>(hostedActionPath(address.accountId, entry.actionId));
 if (action === null || action.id !== entry.actionId || action.productionId !== address.productionId || action.kind !== STUDIO_GENERATE_ACTION_KIND) return "unresolved";
 if (action.status === "pending" || action.status === "running") return "busy";
 if (action.status !== "succeeded") return "unresolved";
 const result = action.result as unknown as StudioGenerationOutcome | null;
 const raw = action.payload as unknown as StudioGenerateActionPayload | null;
 if (raw === null || typeof raw !== "object" || raw.format !== STUDIO_GENERATE_ACTION_FORMAT || result === null || typeof result !== "object"
  || result.outcome !== "held" || result.reason !== "renderer_unavailable"
  || raw.mode !== "transform" || raw.logicalStepId !== entry.logicalStepId || raw.unitId !== entry.unitId
  || raw.shotId !== entry.shotId || raw.artifact !== entry.artifact || raw.attempt !== entry.attempt || raw.inputDigest !== entry.inputDigest) return "unresolved";
 if (await readStudioHead(db, address) === null) return "deferred";
 const context = await loadStudioGenerationContext(db, address, release);
 const { state, run, review, applied, evaluation, head } = context;
 const pointer = await readStudioPlanPointer(db, address);
 if (pointer === null || pointer.revision !== head.planRevision || pointer.digest !== head.planDigest) return "busy";
 if ((await studioSerializingActions(db, address)).length > 0) return "busy";
 if (!runHasUnit(run, entry.unitId) || entry.unitId !== shotUnit(entry.shotId).id) return "stale";
 if (!state.plan.ok) return "deferred";
 const shot = state.plan.plan.shots.find((item) => item.id === entry.shotId);
 if (shot === undefined || shot.stillSource === "generated") return "stale";
 if (entry.artifact === "shot-still" && gatePassed(evaluation, entry.unitId, "still")) return "stale";
 if (entry.artifact === "shot-still" && !studioApprovedShotStudy(context, entry.shotId).ok) return "deferred";
 const kind = entry.artifact === "shot-still" ? "still" : "take";
 if (entry.logicalStepId !== `shot/${entry.shotId}/${kind}/${entry.attempt}` || nextAttemptNumber(state, run, kind, entry.shotId) !== entry.attempt) return "stale";
 const attempts = studioShotAttempts({ state, run, review, policy: state.policy, shotId: entry.shotId, applied });
 const input = kind === "still" ? attempts.still.inputDigest : attempts.take.inputDigest;
 if (input === null) return "deferred";
 if (input !== entry.inputDigest) return "stale";
 if (!intentPassed(evaluation)) return "deferred";
 // A missing operation referenced by this shot is contradictory, not evidence
 // that the operation was safely absent.
 for (const attempt of run.attempts ?? []) {
  if (attempt.unitId !== entry.unitId || attempt.operationId === null) continue;
  const operation = await db.get<ProviderOperation>(hostedOperationPath(address.accountId, attempt.operationId));
  if (operation === null || operation.id !== attempt.operationId || operation.productionId !== address.productionId) return "unresolved";
  if (operation.state === "unknown") return "deferred";
 }
 return "ready";
}

export interface StudioRendererWaitProjection {
 readonly availability: "ready" | "waiting" | "blocked" | "unresolved";
 readonly evidence: readonly { readonly path: string; readonly digest: string }[];
 revalidate(reader: Pick<StateTransaction, "get">): Promise<boolean>;
}

/** Hydrate the consumer's selector without writing, running a renderer, or reading media bytes. */
export async function prepareStudioRendererWait(
 source: StateDatabase, address: StudioAddress, entry: StudioRendererWaitEntry,
 options: { readonly release: StudioGateRelease; readonly clock?: () => number },
): Promise<StudioRendererWaitProjection> {
 const observed = new Map<string, string>();
 const remember = <T>(path: string, value: T | null): T | null => {
  const digest = studioDigest(value);
  const previous = observed.get(path);
  if (previous !== undefined && previous !== digest) throw new StateConflict("renderer preview moved");
  observed.set(path, digest);
  return value;
 };
 const db: StateDatabase = {
  async get<T>(path: string) { return remember(path, await source.get<T>(path)); },
  async listActions(accountKey, productionId) {
   if (accountKey !== hostedAccountKey(address.accountId) || productionId !== address.productionId) throw new StateConflict("renderer preview scope changed");
   await db.get<Production>(productionPathOf(address));
   const actions = await source.listActions(accountKey, productionId);
   for (const action of actions) {
    if (action.productionId !== address.productionId || studioDigest(await db.get<Action>(hostedActionPath(address.accountId, action.id))) !== studioDigest(action)) throw new StateConflict("renderer preview moved");
   }
   await db.get<Production>(productionPathOf(address));
   return actions;
  },
  transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => source.transaction((tx) => body({
   get: async <V>(path: string) => remember(path, await tx.get<V>(path)),
   create() { throw new StateConflict("renderer preview cannot write"); },
   set() { throw new StateConflict("renderer preview cannot write"); },
   delete() { throw new StateConflict("renderer preview cannot write"); },
  })),
 };
 studioRecordingsThrough(db, source);
 const now = (options.clock ?? Date.now)();
 if (!Number.isSafeInteger(now) || now < 0) throw new StateConflict("invalid renderer preview clock");
 let disposition: RendererWaitDisposition;
 try { disposition = await inspectStudioRendererWait(db, address, entry, options.release); }
 catch (error) {
  if (error instanceof StateConflict && error.message === "renderer preview moved") throw error;
  disposition = "unresolved";
 }
 const due = now >= entry.nextAtMs;
 const availability = disposition === "ready" ? due ? "ready" : "waiting"
  : disposition === "busy" || disposition === "deferred" ? "waiting"
   : disposition === "stale" ? "blocked" : "unresolved";
 const evidence = [...observed].map(([path, digest]) => ({ path, digest })).sort((a, b) => a.path.localeCompare(b.path));
 return {
  availability, evidence,
  async revalidate(reader) {
   const current = (options.clock ?? Date.now)();
   if (!Number.isSafeInteger(current) || current < 0 || (current >= entry.nextAtMs) !== due) return false;
   for (const item of evidence) if (studioDigest(await reader.get(item.path)) !== item.digest) return false;
   return true;
  },
 };
}

/** Resume only the exact held transform after rechecking its live production and input. */
export async function resumeStudioRendererWait(db: StateDatabase, address: StudioAddress, entry: StudioRendererWaitEntry, options: { readonly release: StudioGateRelease; readonly clock?: () => number; readonly expectedEpoch?: string | null }): Promise<StudioRendererResume> {
 const workFence = await readStudioWorkFence(db, address);
 if (workFence.state !== "active" || (options.expectedEpoch !== undefined && options.expectedEpoch !== workFence.epoch)) return "stopped";
 const release = await readStudioReviewedRelease(db, address, workFence.epoch);
 const original = await db.get<Action>(hostedActionPath(address.accountId, entry.actionId));
 if (original === null || original.id !== entry.actionId || original.productionId !== address.productionId) return "busy";
 const retained = studioReleaseScope(original, workFence.epoch) !== null;
 if (retained && !release?.rendererWaits.some((item) => item.logicalStepId === entry.logicalStepId && item.actionId === entry.actionId && item.inputDigest === entry.inputDigest)) return "busy";
 const resumeResult = await (async (): Promise<StudioRendererResume> => {
  const disposition = await inspectStudioRendererWait(db, address, entry, options.release);
  if (disposition !== "ready") return disposition === "unresolved" ? "busy" : disposition;
  try {
   await enqueueStudioGenerationWithWait(db, address, { shotId: entry.shotId, artifact: entry.artifact }, options, entry, workFence.epoch,
    retained && workFence.epoch !== null ? { holdId: workFence.epoch, original } : undefined);
   return "resumed";
  } catch (error) {
   if (error instanceof StudioWorkStopped) return "stopped";
   if (error instanceof StateConflict || error instanceof StudioControllerRefused) return "busy";
   throw error;
  }
 })();
 if (resumeResult === "stopped") return "stopped";
 const current = await readStudioWorkFence(db, address);
 return current.state === "active" && current.epoch === workFence.epoch ? resumeResult : "stopped";
}

function studioAuthority(db: StateDatabase, accountId: string, runtime: StudioGenerationRuntime): OperationAuthority {
 const base = createStudioOperationAuthority({
  db,
  accountId,
  transport: runtime.transport,
  quotes: runtime.quotes,
  context: async (productionId: string): Promise<StudioAdmissionContext> => {
   const loaded = await loadStudioGenerationContext(db, { accountId, productionId }, runtime.release);
   return { state: loaded.state, run: loaded.run, review: loaded.review, evaluation: loaded.evaluation, applied: loaded.applied };
  },
  pricing: runtime.pricing,
  catalog: runtime.catalog,
  clock: runtime.clock ?? Date.now,
 });
 return {
  ...base,
  dispatch: async (tx, input) => {
   await base.dispatch(tx, input);
   // A consumption names the claim that made it, so a later call under that claim refuses instead of finishing the dispatch (S7 decision 1).
   if (input.phase === "dispatch" && input.operation.state === "dispatching" && input.operation.dispatchConsumed === false) {
    tx.set(dispatchClaimPath(accountId, input.operation.id), { actionId: input.lease.actionId, claimId: input.lease.claimId, epoch: input.lease.epoch } satisfies StudioDispatchClaim);
   }
  },
 };
}

function repositoryOf(db: StateDatabase, address: StudioAddress, runtime: StudioGenerationRuntime): OperationRepository {
 return new OperationRepository(db, address.accountId, { maxClockSkewMs: runtime.maxClockSkewMs, clock: runtime.clock ?? Date.now, authority: studioAuthority(db, address.accountId, runtime) });
}

/**
 * Prepares one generation and admits it under the claim's lease. `prepare` runs once: the preparation returned here is the one
 * the reservation binds and the dispatch sends, so the request, transport and handle never differ between them (L29). A held
 * selection throws StudioAdmissionHeld. Returns the reserved operation and the preparation the dispatch needs.
 */
export async function beginStudioGeneration(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, runtime: StudioGenerationRuntime): Promise<StudioBegun> {
 const { accountId, productionId } = address;
 const payload = payloadOf(await db.get<Action>(hostedActionPath(accountId, claim.lease.actionId)), productionId);
 assertExecutablePayload(payload);
 if (payload.mode !== "generation" || payload.operationClass === null) refuse("a transform makes no operation", [payload.logicalStepId]);
 const study = await prepareStillStudyGuard(db, address, runtime.release, payload);
 await db.transaction(async (tx) => {
  await assertStudioWorkActive(tx, address, claim.lease.workEpoch ?? null);
  if (study !== null) await study.guard(tx);
  const index = hostedActionOperationIndexPath(accountId, claim.lease.actionId);
  if ((await tx.get(index)) === null) tx.create(index, emptyActionOperationIndex(productionId, claim.lease.actionId));
 });
 const base = studioAuthority(db, accountId, runtime);
 const prepared = (await base.prepare?.({ productionId, operationId: payload.logicalStepId, expectedRevision: claim.expectedRevision, lease: claim.lease, phase: "begin" })) as PreparedStudioAdmission | undefined | null;
 if (prepared === undefined || prepared === null) refuse("studio admission was not prepared", []);
 const once: OperationAuthority = { ...base, prepare: async (input) => (input.phase === "begin" ? prepared : ((await base.prepare?.(input)) ?? null)) };
 const begun = await new OperationRepository(db, accountId, { maxClockSkewMs: runtime.maxClockSkewMs, clock: runtime.clock ?? Date.now, authority: once }).beginOperation({ productionId, expectedRevision: claim.expectedRevision, lease: claim.lease, logicalStepId: payload.logicalStepId, inputBindingDigest: prepared.requestDigest }).catch((error: unknown) => {
  // A grant withdrawn between the preparation and the reservation stops the spend inside the transaction: nothing was reserved, so the work is held with the sentence.
  if (error instanceof StudioRightsHeld) throw new StudioAdmissionHeld(error.reason, error.detail);
  if (error instanceof StudioCallBudgetExceeded || error instanceof StudioConfirmedPriceRequired) throw new StudioAdmissionHeld("spend_refused", error.message);
  throw error;
 });
 if (begun.disposition !== "send") refuse("the operation is already in flight", [begun.operation.state]);
 return { operation: begun.operation, prepared };
}

function generationPublicationGuard(address: StudioAddress, claim: StudioGenerationClaim, runtime: StudioGenerationRuntime, operationId: string | null) {
 return async (tx: Pick<StateTransaction, "get">): Promise<void> => {
  await assertStudioWorkActive(tx, address, claim.lease.workEpoch ?? null);
  const production = await tx.get<Production>(productionPathOf(address));
  const action = await tx.get<Action>(hostedActionPath(address.accountId, claim.lease.actionId));
  const operation = operationId === null ? null : await tx.get<ProviderOperation>(hostedOperationPath(address.accountId, operationId));
  if (production === null || production.revision !== claim.expectedRevision || (operationId !== null && (operation === null || operation.id !== operationId || operation.productionId !== address.productionId || operation.parentActionId !== claim.lease.actionId))) throw new StateConflict("generation claim moved");
  assertStudioLease(action, claim.lease, address.productionId, (runtime.clock ?? Date.now)(), runtime.maxClockSkewMs);
 };
}

function ownedStoreOf(db: StateDatabase, address: StudioAddress, runtime: StudioGenerationRuntime, claim: StudioGenerationClaim, unitId: string, operation: string, operationId: string | null, inputGuard?: (reader: Pick<StateTransaction, "get">) => Promise<void>): ArtifactStore {
 const owner = { accountId: address.accountId, productionId: address.productionId, unitId, operation };
 const guard = async (reader: Pick<StateTransaction, "get">) => {
  await generationPublicationGuard(address, claim, runtime, operationId)(reader);
  if (inputGuard !== undefined) await inputGuard(reader);
 };
 return runtime.resultStore?.(owner, guard) ?? createOwnedArtifactStore({ accountId: owner.accountId, source: { productionId: owner.productionId, unitId, operation }, state: db, store: runtime.artifacts, guard });
}

/**
 * Publishes a revision once (L18, L36). An attempt's revision is created here and never overwritten: the same input and the
 * same operation reuse it, and any other revision of the artifact is refused. Artifact writes never move the fence.
 */
async function writeRevision(
 db: StateDatabase,
 address: StudioAddress,
 runtime: StudioGenerationRuntime,
 claim: StudioGenerationClaim,
 input: { readonly artifactId: string; readonly type: "shot-still" | "take"; readonly origin: ChangeOrigin; readonly digest: string; readonly summary: string; readonly inputDigest: string; readonly operationId?: string; readonly generator?: StudioGenerator; readonly inputs?: readonly ArtifactRef[]; readonly guard?: (tx: Pick<StateTransaction, "get">) => Promise<void> },
) {
 const clock = runtime.clock ?? Date.now;
 const existing = await readStudioArtifact(db, { accountId: address.accountId, productionId: address.productionId, artifactId: input.artifactId });
 if (existing !== null) {
  const sameOperation = input.operationId === undefined || existing.revision.operationId === input.operationId;
  if (existing.pointer.digest === input.digest && existing.revision.inputDigest === input.inputDigest && sameOperation) {
   if (input.inputs?.some((expected) => !existing.revision.inputs?.some((actual) => sameFrame(actual, expected)))) {
    refuse(`${input.artifactId} is missing its bound inputs`, [input.artifactId]);
   }
   await db.transaction(async (tx) => {
    await generationPublicationGuard(address, claim, runtime, input.operationId ?? null)(tx);
    if (input.guard !== undefined) await input.guard(tx);
   });
   return existing.revision;
  }
  refuse(`${input.artifactId} is already published under another input or operation`, [input.artifactId]);
 }
 return writeStudioArtifact(
  db,
  {
   accountId: address.accountId,
   productionId: address.productionId,
   artifactId: input.artifactId,
   type: input.type,
   baseRevision: null,
   content: null,
   digest: input.digest,
   author: SYSTEM,
   origin: input.origin,
   summary: input.summary,
   inputDigest: input.inputDigest,
   ...(input.operationId === undefined ? {} : { operationId: input.operationId }),
   ...(input.generator === undefined ? {} : { generator: input.generator }),
   ...(input.inputs === undefined ? {} : { inputs: input.inputs }),
  lineage: input.inputs !== undefined && input.inputs.length > 0 ? { from: "sources", refs: input.inputs } : { from: "no_recording_content" },},
  { clock, expectedEpoch: claim.lease.workEpoch ?? null },
  async (tx) => { await generationPublicationGuard(address, claim, runtime, input.operationId ?? null)(tx); if (input.guard !== undefined) await input.guard(tx); return null; },
 );
}

/** One fenced finish: the attempt (when there is one), the action finished with its result, and one history entry. */
async function finish(
 db: StateDatabase,
 address: StudioAddress,
 claim: StudioGenerationClaim,
 runtime: StudioGenerationRuntime,
 context: StudioGenerationContext,
 payload: StudioGenerateActionPayload,
 attempt: StudioAttempt | null,
 outcome: StudioGenerationOutcome,
 actionStatus: "succeeded" | "failed" = "succeeded",
 guard?: (tx: StateTransaction) => Promise<void>,
): Promise<StudioGenerationFinished> {
 const clock = runtime.clock ?? Date.now;
 const run: StudioRunValue | undefined = attempt === null ? undefined : { ...context.run, attempts: [...(context.run.attempts ?? []), attempt] };
 const committed = await commitStudioTransition(
  db,
  address,
  {
   expectedRevision: claim.expectedRevision,
   expectedHead: { sequence: context.head.sequence, tailDigest: context.head.tailDigest },
   eventId: `studio.generate.finish:${claim.lease.actionId}`,
   kind: "studio.generate.finish",
   payload: asJson({ actionId: claim.lease.actionId, unitId: payload.unitId, outcome }),
   ...(run === undefined ? {} : { run }),
   action: { result: asJson(outcome), status: actionStatus },
   lease: claim.lease,
   ...(guard === undefined ? {} : { guard }),
  },
  { maxClockSkewMs: runtime.maxClockSkewMs, clock },
 );
 return { production: committed.production, outcome };
}

function attemptOf(payload: StudioGenerateActionPayload, fields: Pick<StudioAttempt, "mode" | "operationId" | "artifactId" | "outcome">, at: number): StudioAttempt {
 return {
  unitId: payload.unitId, kind: payload.artifact === "take" ? "take" : "still", n: payload.attempt, inputDigest: payload.contextDigest ?? payload.inputDigest, at: iso(at), ...fields,
  ...(payload.authority === undefined ? {} : { by: studioDigest(payload.authority) }),
 };
}

function messageOf(error: unknown): string {
 return error instanceof Error ? error.message : String(error);
}

/** A claim still holds its action at the production revision it read. A stale claim publishes and releases nothing (L29). */
async function assertClaimHeld(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, runtime: StudioGenerationRuntime): Promise<void> {
 await assertStudioWorkActive(db, address, claim.lease.workEpoch ?? null);
 const production = await studioProduction(db, address);
 if (production.revision !== claim.expectedRevision) throw new StateConflict("production revision moved since the claim");
 assertStudioLease(await db.get<Action>(hostedActionPath(address.accountId, claim.lease.actionId)), claim.lease, address.productionId, (runtime.clock ?? Date.now)(), runtime.maxClockSkewMs);
}

/** The guard of a cancellation: inside the cancelling transaction, the claim holds the operation's action at its revision. */
function leaseGuard(address: StudioAddress, claim: StudioGenerationClaim, runtime: StudioGenerationRuntime) {
 return async (tx: StateTransaction, operation: ProviderOperation): Promise<void> => {
  await assertStudioWorkActive(tx, address, claim.lease.workEpoch ?? null);
  if (operation.parentActionId !== claim.lease.actionId) throw new StateConflict("operation belongs to another action");
  const production = await tx.get<Production>(productionPathOf(address));
  if (production === null || production.revision !== claim.expectedRevision) throw new StateConflict("production revision moved since the claim");
  assertStudioLease(await tx.get<Action>(hostedActionPath(address.accountId, claim.lease.actionId)), claim.lease, address.productionId, (runtime.clock ?? Date.now)(), runtime.maxClockSkewMs);
 };
}

/** The operation this action admitted for its step, or null. The step's current admission names it (R3). */
async function ownOperationOf(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, payload: StudioGenerateActionPayload): Promise<ProviderOperation | null> {
 const id = await currentHostedOperationId(db, address.accountId, address.productionId, payload.logicalStepId);
 const operation = await db.get<ProviderOperation>(hostedOperationPath(address.accountId, id));
 return operation !== null && operation.parentActionId === claim.lease.actionId ? operation : null;
}

/** The claim that consumed an operation's dispatch permit, kept beside the operation as a studio-only record (S7 decision 1). */
interface StudioDispatchClaim {
 readonly actionId: string;
 readonly claimId: string;
 readonly epoch: number;
}

function dispatchClaimPath(accountId: string, operationId: string): string {
 return `hostedAccounts/${hostedAccountKey(accountId)}/studioDispatchClaims/${Buffer.from(operationId).toString("base64url")}`;
}

/** Whether this claim consumed the operation's permit. Its dispatch is in flight under this claim, so a call under it refuses. */
async function dispatchedUnderClaim(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, operation: ProviderOperation): Promise<boolean> {
 const record = await db.get<StudioDispatchClaim>(dispatchClaimPath(address.accountId, operation.id));
 return record !== null && record.actionId === claim.lease.actionId && record.claimId === claim.lease.claimId && record.epoch === claim.lease.epoch;
}

/** The guard of a hold's finish: this action admitted no operation for its step, read inside the commit (S7 decision 2). */
function unadmittedGuard(address: StudioAddress, claim: StudioGenerationClaim, payload: StudioGenerateActionPayload): (tx: StateTransaction) => Promise<void> {
 return async (tx) => {
  const id = await currentHostedOperationId(tx, address.accountId, address.productionId, payload.logicalStepId);
  const operation = await tx.get<ProviderOperation>(hostedOperationPath(address.accountId, id));
  if (operation !== null && operation.parentActionId === claim.lease.actionId) throw new StateConflict("this action admitted an operation for its step while the hold was decided");
 };
}

/** Finish obsolete unsent work so it cannot occupy the production's render slot indefinitely. */
async function finishUnadmittedStale(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, runtime: StudioGenerationRuntime, context: StudioGenerationContext, payload: StudioGenerateActionPayload, original: unknown): Promise<StudioGenerationFinished> {
 await assertClaimHeld(db, address, claim, runtime);
 const fence = await studioCommitFence(db, address);
 let refused: StudioControllerRefused | null = null;
 try {
  if (payload.mode === "transform") await prepareStillStudyGuard(db, address, runtime.release, payload);
  else await preparePictureGuard(db, address, runtime.release, payload);
 }
 catch (error) { if (!(error instanceof StudioControllerRefused)) throw error; refused = error; }
 if (refused === null || !sameStudioCommitFence(fence, await studioCommitFenceReviewLast(db, address))) throw original;
 const artifactId = `${payload.artifact}/${payload.shotId}/${payload.attempt}`;
 const pointerPath = studioArtifactPointerPath(address.accountId, address.productionId, artifactId);
 // Preserve the raw pointer too: an absent or removed artifact must remain absent until the finish commits.
 const pointer = payload.mode === "transform" ? await db.get<ArtifactRef & { readonly type: string }>(pointerPath) : null;
 const stored = payload.mode === "transform" && pointer !== null ? await readStudioArtifact(db, { ...address, artifactId }) : null;
 if (stored !== null && (pointer === null || stored.pointer.artifactId !== pointer.artifactId || stored.pointer.type !== pointer.type
  || stored.pointer.revision !== pointer.revision || stored.pointer.digest !== pointer.digest)) {
  throw new StateConflict("picture result moved while it was read");
 }
 const revision = stored?.revision;
 // Older revisions have no explicit action id: serialized enqueues and the attempt-number scan bind the
 // first publication of this artifact to the sole outstanding action. Honor old unmarked lineage as the provider path does.
 const published = revision !== undefined && revision.revision === 1 && revision.type === payload.artifact && revision.origin === "transform"
  && revision.author.kind === "system" && revision.author.component === SYSTEM.component && revision.operationId === undefined
  && revision.inputDigest === (payload.contextDigest ?? payload.inputDigest)
  && (payload.artifact !== "shot-still" || !("study" in payload) || revision.inputs?.some((ref) => matchesBoundStudy(payload, ref)) === true)
  && (payload.artifact !== "take" || payload.startFrame == null || revision.inputs?.some((ref) => sameFrame(ref, payload.startFrame!)) === true);
 const outcome: StudioGenerationOutcome = published && stored !== null
  ? { outcome: "result", artifactId, revision: stored.pointer.revision, digest: stored.pointer.digest, operationId: null }
  : { outcome: "not_submitted", operationId: null, reason: "request_changed", detail: refused.message };
 const attempt = attemptOf(payload, { mode: payload.mode, operationId: null, artifactId: published ? artifactId : null, outcome: published ? "result" : "not_submitted" }, (runtime.clock ?? Date.now)());
 return finish(db, address, claim, runtime, context, payload, attempt, outcome, "succeeded", async (tx) => {
  await unadmittedGuard(address, claim, payload)(tx);
  if (!sameStudioCommitFence(fence, await studioCommitFence(tx, address))) throw new StateConflict("picture inputs moved before obsolete work finished");
  if (payload.mode === "transform") {
   const current = await tx.get<ArtifactRef & { readonly type: string }>(pointerPath);
   if (pointer === null ? current !== null : current === null || current.type !== pointer.type || !sameFrame(current, pointer)) {
    throw new StateConflict("picture result moved before obsolete work finished");
   }
  }
 });
}

/** What a dispatch binds: the request, its transport and handle, and the digests the operation stores. */
interface StudioDispatchable {
 readonly request: StudioGenerationRequest;
 readonly requestDigest: string;
 readonly transport: OperationTransport;
 readonly transportDigest: string;
 readonly handle: unknown;
}

/** Cancels an operation whose request was never sent, under the lease, and finishes the action not submitted (no budget). */
async function cancelUnsent(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, runtime: StudioGenerationRuntime, context: StudioGenerationContext, payload: StudioGenerateActionPayload, operation: ProviderOperation, reason: StudioAdmissionHoldReason | "catalog_changed" | "request_changed" | "dispatch_refused" | "admission_refused" = "request_changed", detail?: string, catalogRefusal = false, refusedBeforeWire?: DispatchPermit, staleFence?: StudioCommitFence): Promise<StudioGenerationFinished> {
 const clock = runtime.clock ?? Date.now;
 const operations = repositoryOf(db, address, runtime);
 await operations.cancelReservedOperation(operation.id, { guard: async (tx, current) => {
  await leaseGuard(address, claim, runtime)(tx, current);
  if (staleFence !== undefined && !sameStudioCommitFence(staleFence, await studioCommitFence(tx, address))) throw new StateConflict("picture inputs moved before cancellation");
 }, unconsumedDispatch: true, ...(refusedBeforeWire === undefined ? {} : { refusedBeforeWire }) });
 const cancelled = await operations.getOperation(operation.id);
 const outcome: StudioGenerationOutcome = { outcome: "not_submitted", operationId: operation.id, reason, ...(detail === undefined ? {} : { detail }), ...(cancelled?.notSubmittedReason === "catalog_changed" ? { notSubmittedReason: "catalog_changed" as const } : {}) };
 const guard = async (tx: StateTransaction): Promise<void> => {
  const currentId = await currentHostedOperationId(tx, address.accountId, address.productionId, payload.logicalStepId);
  if (currentId !== operation.id) throw new StateConflict("a replacement operation owns this admission");
  const current = await tx.get<ProviderOperation>(hostedOperationPath(address.accountId, operation.id));
  if (current === null || current.state !== "not_submitted" || current.parentActionId !== claim.lease.actionId) throw new StateConflict("the cancelled operation moved");
  if (current.notSubmittedReason === "catalog_changed" && !catalogRefusal) throw new StateConflict("catalog readmission is in progress");
 };
 return finish(db, address, claim, runtime, context, payload, attemptOf(payload, { mode: "generation", operationId: operation.id, artifactId: null, outcome: "not_submitted" }, clock()), outcome, "succeeded", guard);
}

/** Release only an unsent reservation, then quote the same action under the current catalog and original ceiling. */
async function readmitAfterCatalogChange(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, runtime: StudioGenerationRuntime, context: StudioGenerationContext, payload: StudioGenerateActionPayload, operation: ProviderOperation): Promise<StudioGenerationFinished> {
 await repositoryOf(db, address, runtime).cancelReservedOperation(operation.id, { guard: leaseGuard(address, claim, runtime), unconsumedDispatch: true, reason: "catalog_changed" });
 let next: StudioBegun;
 try {
  next = await beginStudioGeneration(db, address, claim, runtime);
 } catch (error) {
  if (error instanceof StudioCatalogChanged) return cancelUnsent(db, address, claim, runtime, context, payload, operation, "catalog_changed", error.message, true);
  if (error instanceof StateConflict && (error.message === "the original request ceiling is exceeded" || error.message === "resume release cap exceeded")) return cancelUnsent(db, address, claim, runtime, context, payload, operation, "spend_refused", error.message, true);
  if (error instanceof StudioAdmissionHeld) return cancelUnsent(db, address, claim, runtime, context, payload, operation, error.reason, error.detail, true);
  if (error instanceof StudioControllerRefused) return cancelUnsent(db, address, claim, runtime, context, payload, operation, "admission_refused", error.message, true);
  throw error;
 }
 return dispatchAdmitted(db, address, claim, runtime, context, payload, next.operation, next.prepared, false);
}

/**
 * Issues and consumes the dispatch permit of a reserved operation, sends it, and records what the provider answers. When the
 * permit is refused or not consumed nothing was sent, so the unsent reservation is cancelled under the lease (L29). `authorized`
 * says the permit was issued before (a resumed dispatch), so only its consumption runs. The fence was checked at issue. The key is
 * read while the operation is reserved (L48). The submit is the one paid request of its own hosted authorization, which checks the
 * request it observes against the transport the permit consumed. An asynchronous submit is polled once before the call returns (L46).
 */
async function dispatchAdmitted(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, runtime: StudioGenerationRuntime, context: StudioGenerationContext, payload: StudioGenerateActionPayload, operation: ProviderOperation, prepared: StudioDispatchable, authorized: boolean): Promise<StudioGenerationFinished> {
 const { productionId } = address;
 const clock = runtime.clock ?? Date.now;
 const operations = repositoryOf(db, address, runtime);
 const apiKey = await runtime.credentials.forOperation(operation);
 if (apiKey === null) return cancelUnsent(db, address, claim, runtime, context, payload, operation, "credential_unavailable", `no saved key for ${operation.provider}`);
 let permit: DispatchPermit;
 if (authorized) {
  permit = { operationId: operation.id, nonce: operation.dispatchNonce ?? "" };
 } else {
  try {
   permit = await operations.authorizeDispatch({ operationId: operation.id, productionId, expectedRevision: claim.expectedRevision, lease: claim.lease });
  } catch (error) {
   // Only a still-unsent operation can be released or re-admitted.
   const current = await operations.getOperation(operation.id);
   if (current === null || current.state !== "reserved") throw new StateConflict("another execution holds this operation's dispatch");
   if (error instanceof StudioCatalogChanged) return readmitAfterCatalogChange(db, address, claim, runtime, context, payload, operation);
   if (error instanceof StudioRightsHeld) return cancelUnsent(db, address, claim, runtime, context, payload, operation, error.reason, error.detail);
   if (error instanceof StudioAdmissionHeld) return cancelUnsent(db, address, claim, runtime, context, payload, operation, error.reason, error.detail);
   const stale = await confirmedPictureStaleFence(db, address, claim, runtime, payload, operation) ?? await confirmedAdmissionMovedFence(db, address, claim, runtime, operation);
   if (stale !== null) return cancelUnsent(db, address, claim, runtime, context, payload, operation, "dispatch_refused", messageOf(error), false, undefined, stale);
   throw error;
  }
 }
 try {
  await runtime.transport.assertCanDispatch?.(operation);
  await operations.consumeDispatch({ permit, productionId, expectedRevision: claim.expectedRevision, lease: claim.lease, transport: prepared.transport });
 } catch (error) {
  if (error instanceof StudioAdmissionHeld) return cancelUnsent(db, address, claim, runtime, context, payload, operation, error.reason, error.detail);
  if (error instanceof StudioCatalogChanged) return readmitAfterCatalogChange(db, address, claim, runtime, context, payload, operation);
  if (error instanceof StudioRightsHeld) return cancelUnsent(db, address, claim, runtime, context, payload, operation, error.reason, error.detail);
  const stale = await confirmedPictureStaleFence(db, address, claim, runtime, payload, operation) ?? await confirmedAdmissionMovedFence(db, address, claim, runtime, operation);
  if (stale !== null) return cancelUnsent(db, address, claim, runtime, context, payload, operation, "dispatch_refused", messageOf(error), false, undefined, stale);
  throw error;
 }

 const fetchState = { refusal: null } as StudioMediaFetchState;
 let sent: StudioSendResult;
 let refusedBeforeWire: string | null = null;
 let wireError: unknown = null;
 try {
  sent = await oneRequest(
   async (observed) => {
    try {
     if (operationTransportDigest(observed) !== prepared.transportDigest) throw new StateConflict("the submitted request differs from the transport its permit consumed");
     await assertClaimHeld(db, address, claim, runtime);
     const quoted: ProviderOperation & { readonly studioFence?: StudioCommitFence } = operation;
     if (quoted.studioFence === undefined || !sameStudioCommitFence(quoted.studioFence, await studioCommitFenceReviewLast(db, address))) {
      const picture = await preparePictureGuard(db, address, runtime.release, payload);
      if (boundGenerationRequest(picture.context, payload, operation) === null) throw new StudioControllerRefused("the admitted picture request moved", [payload.logicalStepId]);
      await picture.guard(db);
     }
    } catch (error) {
     wireError = error;
     if (error instanceof StudioControllerRefused) refusedBeforeWire = payload.artifact === "shot-still" ? "the approved board study or review moved before dispatch" : "the approved still or take inputs moved before dispatch";
     throw error;
    }
   },
   () => runtime.transport.send({ operationClass: prepared.request.operationClass, transport: prepared.transport, handle: prepared.handle }, sendContextOf(address.accountId, operation, payload, apiKey, runtime, null, claim, fetchState)),
  );
 } catch (error) {
  sent = { providerJobId: null, failed: messageOf(error) };
 }
 if (refusedBeforeWire !== null) return cancelUnsent(db, address, claim, runtime, context, payload, operation, "dispatch_refused", refusedBeforeWire, false, permit);
 if (wireError !== null) throw wireError;
 try {
  if (sent.providerJobId !== null) {
   await operations.recordAcknowledgement(permit, sent.providerJobId, operationInputDigest({ providerJobId: sent.providerJobId, transportDigest: prepared.transportDigest }), { guard: leaseGuard(address, claim, runtime) });
  }
  if (fetchState.refusal !== null) {
   if (sent.providerJobId === null) await db.transaction(async (tx) => {
    const path = hostedOperationPath(address.accountId, operation.id);
    const current = await tx.get<ProviderOperation>(path);
    if (current === null || current.id !== operation.id || current.productionId !== address.productionId || current.dispatchNonce !== permit.nonce) throw new StateConflict("generation operation moved");
    await leaseGuard(address, claim, runtime)(tx, current);
    if (current.state === "unknown") return;
    if (current.state !== "dispatching" || current.dispatchConsumed !== true) throw new StateConflict("generation dispatch moved");
    const transition = await prepareOperationIndexTransition(tx, address.accountId, current, "unknown");
    tx.set(path, { ...current, state: "unknown" } satisfies ProviderOperation);
    transition();
   });
   const outcome: StudioGenerationOutcome = { outcome: "held", reason: "route_unavailable", detail: fetchState.refusal.detail, ...(sent.providerJobId === null ? {} : { route: "D" as const }) };
   return await finish(db, address, claim, runtime, context, payload, attemptOf(payload, { mode: "generation", operationId: operation.id, artifactId: null, outcome: "held" }, clock()), outcome);
  }
  if ("failed" in sent) {
   // A failed request may have been submitted: its cost is unknown, so the reservation stays held (E11 settles it).
   if (sent.providerJobId === null) await operations.markUnknown(permit);
   else {
    const outcome: StudioGenerationOutcome = { outcome: "held", reason: "submission_unknown", detail: "The provider returned a job id, then the send reported a failure. Its outcome is unknown. The reservation remains until it is resolved.", route: "E" };
    return await finish(db, address, claim, runtime, context, payload, attemptOf(payload, { mode: "generation", operationId: operation.id, artifactId: null, outcome: "held" }, clock()), outcome);
   }
   const outcome: StudioGenerationOutcome = { outcome: "failed", reason: sent.failed, operationId: operation.id };
   return await finish(db, address, claim, runtime, context, payload, attemptOf(payload, { mode: "generation", operationId: operation.id, artifactId: null, outcome: "failed" }, clock()), outcome, "failed");
  }
  if ("pending" in sent) {
   const acknowledged = await operations.getOperation(operation.id);
   if (acknowledged === null) throw new StateConflict("the acknowledged operation is missing");
   return await pollAcknowledged(db, address, claim, runtime, context, payload, acknowledged);
  }

  const source = "file" in sent.result ? await checkedStudioSpooledFile(sent.result.file) : sent.result.bytes;
  const current = await operations.getOperation(operation.id);
  if (current === null) throw new StateConflict("generation operation is missing");
  const receipt = await captureStudioOperationResult({
   db, address, operation: current, source, mediaType: sent.result.mediaType,
   ...("file" in sent.result ? { expectedBytes: sent.result.file.bytes } : {}),
   store: ownedStoreOf(db, address, runtime, claim, payload.logicalStepId, payload.operationClass ?? "shot-still", operation.id),
   guard: leaseGuard(address, claim, runtime),
  });
  return await publishCapturedPicture(db, address, claim, runtime, context, payload, current, receipt, undefined, prepared.transportDigest);
 } finally {
  if ("result" in sent && "file" in sent.result) await sent.result.file.dispose();
 }
}

/** Reconstruct the operation's approved request without publishing another provider input. */
function boundGenerationRequest(context: StudioGenerationContext, payload: StudioGenerateActionPayload, operation: ProviderOperation): StudioGenerationRequest | null {
 if (payload.operationClass === null) return null;
 try {
  const inputs = studioStepInputs(context, payload);
  const request = studioGenerationRequest({ state: context.state, shotId: payload.shotId, operationClass: payload.operationClass, model: { provider: operation.provider, model: operation.model }, startFrame: inputs.startFrame, steering: inputs.steering });
  return operationInputDigest(request as unknown as Json) === operation.requestDigest ? request : null;
 } catch (error) {
  if (error instanceof StudioControllerRefused) return null;
  throw error;
 }
}

/** Rebuild the exact wire transport only when an unsent operation may still dispatch. */
async function rebuildRequest(runtime: StudioGenerationRuntime, context: StudioGenerationContext, payload: StudioGenerateActionPayload, operation: ProviderOperation): Promise<StudioDispatchable | null> {
 const request = boundGenerationRequest(context, payload, operation);
 if (request === null) return null;
 const requestDigest = operation.requestDigest;
 const prepared = await runtime.transport.prepare(request, {
  operationId: operation.id,
  ...(operation.transportDigest === undefined ? {} : { admittedTransportDigest: operation.transportDigest }),
  publishInput: async () => { throw new StateConflict("shot generation does not publish media job inputs"); },
 });
 if (prepared.operationClass !== payload.operationClass) return null;
 const transportDigest = operationTransportDigest(prepared.transport);
 if (transportDigest !== operation.transportDigest) return null;
 return { request, requestDigest, transport: prepared.transport, transportDigest, handle: prepared.handle };
}

/**
 * A dispatch whose permit was consumed has no recorded result. It may have reached the provider, so its operation is unknown
 * and is never sent again (L29, L47). An acknowledged operation keeps its job and its reservation.
 */
async function dispatchedUnresolved(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, runtime: StudioGenerationRuntime, context: StudioGenerationContext, payload: StudioGenerateActionPayload, operation: ProviderOperation): Promise<StudioGenerationFinished> {
 if (operation.state === "dispatching") await repositoryOf(db, address, runtime).markUnknown({ operationId: operation.id, nonce: operation.dispatchNonce ?? "" });
 const outcome: StudioGenerationOutcome = { outcome: "failed", reason: "dispatched; its result was not recorded", operationId: operation.id };
 return finish(db, address, claim, runtime, context, payload, attemptOf(payload, { mode: "generation", operationId: operation.id, artifactId: null, outcome: "failed" }, (runtime.clock ?? Date.now)()), outcome, "failed");
}

/** Finishes a generation from its published revision: one attempt with the result, and the action succeeded. */
function resultFinish(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, runtime: StudioGenerationRuntime, context: StudioGenerationContext, payload: StudioGenerateActionPayload, operation: ProviderOperation, artifactId: string, revision: number, digest: string): Promise<StudioGenerationFinished> {
 const outcome: StudioGenerationOutcome = { outcome: "result", artifactId, revision, digest, operationId: operation.id };
 return finish(db, address, claim, runtime, context, payload, attemptOf(payload, { mode: "generation", operationId: operation.id, artifactId, outcome: "result" }, (runtime.clock ?? Date.now)()), outcome);
}

interface StaleStillResult {
 readonly format: "studio-stale-still-result-v1";
 readonly productionId: string;
 readonly actionId: string;
 readonly operationId: string;
 readonly digest: string;
}

function staleStillResultPath(address: StudioAddress, operationId: string): string {
 return `${hostedOperationPath(address.accountId, operationId)}/studioStaleResult/current`;
}

async function readStaleStillResult(reader: Pick<StateTransaction, "get">, address: StudioAddress, actionId: string, operation: ProviderOperation): Promise<StaleStillResult | null> {
 const marker = await reader.get<StaleStillResult>(staleStillResultPath(address, operation.id));
 if (marker === null) return null;
 if (marker.format !== "studio-stale-still-result-v1" || marker.productionId !== address.productionId || marker.actionId !== actionId
  || marker.operationId !== operation.id || !/^sha256:[0-9a-f]{64}$/.test(marker.digest)
  || (operation.resultDigest !== null && operation.resultDigest !== marker.digest)) throw new StateConflict("invalid stale still result");
 return marker;
}

async function finishStaleStillResult(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, runtime: StudioGenerationRuntime, context: StudioGenerationContext, payload: StudioGenerateActionPayload, operation: ProviderOperation, marker: StaleStillResult): Promise<StudioGenerationFinished> {
 await repositoryOf(db, address, runtime).recordResultPendingCost({ operationId: operation.id, nonce: operation.dispatchNonce ?? "" }, marker.digest, {
  guard: async (tx, current) => {
   await leaseGuard(address, claim, runtime)(tx, current);
   const stored = await readStaleStillResult(tx, address, claim.lease.actionId, current);
   if (stored === null || stored.digest !== marker.digest) throw new StateConflict("stale still result moved");
  },
 });
 const outcome: StudioGenerationOutcome = { outcome: "failed", reason: payload.artifact === "shot-still" ? "approved_board_study_changed" : "approved_still_changed", operationId: operation.id };
 return finish(db, address, claim, runtime, context, payload, attemptOf(payload, { mode: "generation", operationId: operation.id, artifactId: null, outcome: "failed" }, (runtime.clock ?? Date.now)()), outcome, "failed");
}

/** Mark a returned picture stale only after a fresh, stable read proves its authority or request moved. */
async function preserveStaleStillResult(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, runtime: StudioGenerationRuntime, context: StudioGenerationContext, payload: StudioGenerateActionPayload, operation: ProviderOperation, receipt: StudioOperationResultReceipt, extraGuard?: (reader: Pick<StateTransaction, "get">) => Promise<void>): Promise<StudioGenerationFinished> {
 const fence = await confirmedPictureStaleFence(db, address, claim, runtime, payload, operation);
 if (fence === null) throw new StateConflict("picture staleness could not be confirmed");
 const marker: StaleStillResult = { format: "studio-stale-still-result-v1", productionId: address.productionId, actionId: claim.lease.actionId, operationId: operation.id, digest: receipt.digest };
 const current = await db.transaction(async (tx) => {
  await generationPublicationGuard(address, claim, runtime, operation.id)(tx);
  if (extraGuard !== undefined) await extraGuard(tx);
  if (!sameStudioCommitFence(fence, await studioCommitFence(tx, address))) throw new StateConflict("picture inputs moved before stale result was recorded");
  const live = await tx.get<ProviderOperation>(hostedOperationPath(address.accountId, operation.id));
  if (live === null || live.parentActionId !== claim.lease.actionId) throw new StateConflict("stale picture operation moved");
  const captured = await readStudioOperationResult(tx, address, live);
  if (captured === null || captured.digest !== receipt.digest) throw new StateConflict("provider result receipt moved");
  const previous = await readStaleStillResult(tx, address, claim.lease.actionId, live);
  if (previous !== null && previous.digest !== marker.digest) throw new StateConflict("stale picture result changed");
  if (previous === null) tx.create(staleStillResultPath(address, operation.id), marker);
  return live;
 });
 return finishStaleStillResult(db, address, claim, runtime, context, payload, current, marker);
}

/** Resume an already published result from its immutable operation and lineage, not today's approval. */
async function finishPublishedPicture(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, runtime: StudioGenerationRuntime, context: StudioGenerationContext, payload: StudioGenerateActionPayload, operation: ProviderOperation, digest: string): Promise<StudioGenerationFinished> {
 const artifactId = `${payload.artifact}/${payload.shotId}/${payload.attempt}`;
 const stored = await readStudioArtifact(db, { ...address, artifactId });
 if (stored === null || stored.revision.operationId !== operation.id || stored.pointer.digest !== digest
  || stored.revision.inputDigest !== (payload.contextDigest ?? payload.inputDigest)) throw new StateConflict("recorded picture result has no matching operation and input");
 if (payload.artifact === "shot-still" && "study" in payload && !stored.revision.inputs?.some((ref) => matchesBoundStudy(payload, ref))) {
  throw new StateConflict("recorded still has no same-shot study lineage");
 }
 if (payload.artifact === "take" && payload.startFrame != null && !stored.revision.inputs?.some((ref) => sameFrame(ref, payload.startFrame!))) {
  throw new StateConflict("recorded take has no bound start-frame lineage");
 }
 await repositoryOf(db, address, runtime).recordResultPendingCost({ operationId: operation.id, nonce: operation.dispatchNonce ?? "" }, digest, { guard: leaseGuard(address, claim, runtime) });
 return resultFinish(db, address, claim, runtime, context, payload, operation, artifactId, stored.pointer.revision, digest);
}

/** The receipt survives approval movement and is written before any creative pointer is changed. */
async function publishCapturedPicture(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, runtime: StudioGenerationRuntime, context: StudioGenerationContext, payload: StudioGenerateActionPayload, operation: ProviderOperation, receipt: StudioOperationResultReceipt, extraGuard?: (reader: Pick<StateTransaction, "get">) => Promise<void>, admittedTransportDigest?: string): Promise<StudioGenerationFinished> {
 const artifactId = `${payload.artifact}/${payload.shotId}/${payload.attempt}`;
 const existing = await readStudioArtifact(db, { ...address, artifactId });
 if (existing?.revision.operationId === operation.id) return finishPublishedPicture(db, address, claim, runtime, context, payload, operation, receipt.digest);
 let picture: PictureGuard;
 try {
  picture = await preparePictureGuard(db, address, runtime.release, payload);
 } catch (error) {
  if (!(error instanceof StudioControllerRefused) && !(error instanceof StateConflict)) throw error;
  try { return await preserveStaleStillResult(db, address, claim, runtime, context, payload, operation, receipt, extraGuard); }
  catch (again) {
   if (again instanceof StateConflict && again.message === "picture staleness could not be confirmed") throw error;
   throw again;
  }
 }
 const request = boundGenerationRequest(picture.context, payload, operation);
 if (request === null) return preserveStaleStillResult(db, address, claim, runtime, context, payload, operation, receipt, extraGuard);
 if (admittedTransportDigest !== undefined) {
  if (operation.transportDigest !== admittedTransportDigest) throw new StateConflict("the acknowledged request no longer matches its admission");
 } else if (operation.provider === "sand") {
  if (operation.endpointId !== "sand.video" || operation.model !== "magi-2" || operation.providerJobId === null || operation.dispatchConsumed !== true || !operation.transportDigest) throw new StateConflict("the acknowledged request no longer matches its admission");
 } else if (await rebuildRequest(runtime, picture.context, payload, operation) === null) {
  throw new StateConflict("the acknowledged request no longer matches its admission");
 }
 const resultGuard = async (reader: Pick<StateTransaction, "get">) => {
  if (extraGuard !== undefined) await extraGuard(reader);
  const current = await reader.get<ProviderOperation>(hostedOperationPath(address.accountId, operation.id));
  if (current === null) throw new StateConflict("picture operation disappeared");
  const saved = await readStudioOperationResult(reader, address, current);
  if (saved === null || saved.digest !== receipt.digest) throw new StateConflict("provider result receipt moved");
  await picture.guard(reader);
 };
 try {
  await writeRevision(db, address, runtime, claim, {
   artifactId, type: payload.artifact, origin: "generation", digest: receipt.digest,
   summary: `${artifactId} generated by ${operation.provider}/${operation.model}`,
   inputDigest: payload.contextDigest ?? payload.inputDigest,
   inputs: [...(picture.startFrame === null ? [] : [picture.startFrame]), ...(picture.study === null ? [] : [picture.study])],
   guard: resultGuard, operationId: operation.id,
   generator: { provider: operation.provider, model: operation.model, ...generatorDigests(request, operation) },
  });
 } catch (error) {
  if (!(error instanceof StateConflict) && !(error instanceof StudioControllerRefused)) throw error;
  await assertClaimHeld(db, address, claim, runtime);
  const published = await readStudioArtifact(db, { ...address, artifactId });
  if (published?.revision.operationId === operation.id) return finishPublishedPicture(db, address, claim, runtime, context, payload, operation, receipt.digest);
  try { return await preserveStaleStillResult(db, address, claim, runtime, context, payload, operation, receipt, extraGuard); }
  catch (again) {
   if (again instanceof StateConflict && again.message === "picture staleness could not be confirmed") throw error;
   throw again;
  }
 }
 return finishPublishedPicture(db, address, claim, runtime, context, payload, operation, receipt.digest);
}

/** A reserved operation, or a dispatch whose permit was never consumed, was not sent: dispatch it, or cancel it when its request differs. */
async function resumeUnsent(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, runtime: StudioGenerationRuntime, context: StudioGenerationContext, payload: StudioGenerateActionPayload, operation: ProviderOperation, authorized: boolean): Promise<StudioGenerationFinished> {
 let rebuilt: StudioDispatchable | null;
 try { rebuilt = await rebuildRequest(runtime, context, payload, operation); }
 catch (error) {
  if (error instanceof StudioAdmissionHeld) return cancelUnsent(db, address, claim, runtime, context, payload, operation, error.reason, error.detail);
  throw error;
 }
 if (rebuilt === null) {
  const stale = await confirmedPictureStaleFence(db, address, claim, runtime, payload, operation);
  if (stale !== null) return cancelUnsent(db, address, claim, runtime, context, payload, operation, "request_changed", undefined, false, undefined, stale);
  throw new StateConflict("the reserved request transport no longer matches its admission");
 }
 return dispatchAdmitted(db, address, claim, runtime, context, payload, operation, rebuilt, authorized);
}

/**
 * An acknowledged request was sent. A revision this operation published finishes from it, with no send and no poll. Otherwise an
 * asynchronous job is polled and never resent (L46). A synchronous one that left no result is unresolved.
 */
async function resumeAcknowledged(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, runtime: StudioGenerationRuntime, context: StudioGenerationContext, payload: StudioGenerateActionPayload, operation: ProviderOperation): Promise<StudioGenerationFinished> {
 const artifactId = `${payload.artifact}/${payload.shotId}/${payload.attempt}`;
 const stored = await readStudioArtifact(db, { accountId: address.accountId, productionId: address.productionId, artifactId });
 if (stored !== null && stored.revision.operationId === operation.id) return finishPublishedPicture(db, address, claim, runtime, context, payload, operation, stored.pointer.digest);
 if (payload.operationClass !== null && operation.operationClass === payload.operationClass && isSynchronousStudioOperation(operation)) {
  const outcome: StudioGenerationOutcome = { outcome: "held", reason: "submission_unknown", detail: UNSAVED_RESULT_DETAIL, route: "F" };
  return finish(db, address, claim, runtime, context, payload, attemptOf(payload, { mode: "generation", operationId: operation.id, artifactId: null, outcome: "held" }, (runtime.clock ?? Date.now)()), outcome);
 }
 if (runtime.transport.poll !== undefined) return pollAcknowledged(db, address, claim, runtime, context, payload, operation);
 return dispatchedUnresolved(db, address, claim, runtime, context, payload, operation);
}

/** Runs one provider request in its own hosted scope: the observed transport is authorized before the network sees it (L48). */
function oneRequest<T>(authorize: (transport: OperationTransport) => Promise<void>, request: () => Promise<T>): Promise<T> {
 return withHostedExecution(() => withHostedSpendAuthority(authorize, request));
}

/** Reads the persisted operation class, falling back to its stored action for pre-class operations. */
function operationClassOf(operation: ProviderOperation, payload: StudioGenerateActionPayload): NonNullable<StudioGenerateActionPayload["operationClass"]> {
 if (payload.operationClass === null) throw new StateConflict("studio generation operation has no class");
 if (operation.operationClass !== undefined && operation.operationClass !== payload.operationClass) throw new StateConflict("studio operation class does not match its action");
 return operation.operationClass ?? payload.operationClass;
}

/** The send context of one operation: its class, credential, broker and job, if any. */
function sendContextOf(accountId: string, operation: ProviderOperation, payload: StudioGenerateActionPayload, apiKey: string, runtime: StudioGenerationRuntime, providerJobId: string | null, claim: StudioGenerationClaim, fetchState: StudioMediaFetchState): StudioSendContext {
 const endpointId = operation.endpointId ?? operation.provider;
 const binding: StudioMediaFetchBinding = { operationId: operation.id, operationClass: operationClassOf(operation, payload), provider: operation.provider, model: operation.model, leaseExpiresAtMs: claim.lease.expiresAtMs };
 return {
  accountId,
  operation: { operationClass: binding.operationClass, id: operation.id, provider: operation.provider, model: operation.model, credentialRevision: operation.credentialRevision, endpointId, providerJobId },
  apiKey,
  downloadMedia: bindStudioMediaFetch(endpointId, binding, (endpoint, url, bound) => runtime.downloadMedia(endpoint, url, bound), fetchState),
 };
}

/**
 * One poll of an acknowledged job (L46). The read is authorized by its own `authorizePoll` before the network sees it. A refusal
 * of that authorization propagates. Any other failure of the read is null, and the job is polled again on a later claim.
 */
async function pollOnce(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, runtime: StudioGenerationRuntime, payload: StudioGenerateActionPayload, operation: ProviderOperation, apiKey: string, fetchState: StudioMediaFetchState): Promise<StudioPollResult | null> {
 const transport = runtime.transport;
 if (transport.poll === undefined) refuse("an asynchronous submit has no poll route", [operation.id]);
 if (operation.providerJobId === null) refuse("the operation has no provider job to poll", [operation.id]);
 const jobId = operation.providerJobId;
 const operations = repositoryOf(db, address, runtime);
 const refusal: { refused: boolean; error: unknown } = { refused: false, error: null };
 try {
  return await oneRequest(
   async (observed) => {
    try {
     await operations.authorizePoll({ operationId: operation.id, productionId: address.productionId, expectedRevision: claim.expectedRevision, lease: claim.lease, transport: observed });
    } catch (error) {
     refusal.refused = true;
     refusal.error = error;
     throw error;
    }
   },
   () => transport.poll!({ ...sendContextOf(address.accountId, operation, payload, apiKey, runtime, jobId, claim, fetchState), providerJobId: jobId }),
  );
 } catch (error) {
  if (refusal.refused) throw refusal.error;
  return null;
 }
}

/** Records a provider response as poll evidence: its receipt, never a cost (L51). */
async function captureEvidence(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, runtime: StudioGenerationRuntime, operation: ProviderOperation, response: StudioProviderResponse | null): Promise<void> {
 if (response === null || operation.providerJobId === null) return;
 await captureProviderPollEvidence({
  db, store: runtime.artifacts, accountId: address.accountId, operation, providerJobId: operation.providerJobId, httpStatus: response.httpStatus, responseBytes: response.responseBytes, guard: leaseGuard(address, claim, runtime), assertLeaseActive: () => {
   if (claim.lease.expiresAtMs <= (runtime.clock ?? Date.now)() + runtime.maxClockSkewMs) throw new StateConflict("stale or expired lease");
  }
 });
}

/** The claim is released and the action returns to pending. Studio actions are unpaid (L46), and the revision does not move. */
async function waitingProvider(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, runtime: StudioGenerationRuntime, context: StudioGenerationContext, operationId: string): Promise<StudioGenerationFinished> {
 await new ProductionRepository(db, address.accountId, { maxClockSkewMs: runtime.maxClockSkewMs, clock: runtime.clock ?? Date.now }).release(address.productionId, claim.expectedRevision, claim.lease);
 return { production: context.production, outcome: { outcome: "waiting_provider", operationId } };
}

/** Polls an acknowledged job once and finishes from what it answers (L46). A pending read, or a read that failed, waits. */
async function pollAcknowledged(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, runtime: StudioGenerationRuntime, context: StudioGenerationContext, payload: StudioGenerateActionPayload, operation: ProviderOperation): Promise<StudioGenerationFinished> {
 const saved = operation.provider === "sand" ? await readSavedSandPoll(db, address.accountId, operation, runtime.readPollEvidence) : { kind: "absent" as const };
 if (saved.kind === "unavailable") {
  if (operation.createdAtMs !== undefined && (runtime.clock ?? Date.now)() - operation.createdAtMs >= STUDIO_POLL_UNUSABLE_LIMIT_MS) {
   const outcome: StudioGenerationOutcome = { outcome: "held", reason: "submission_unknown", detail: "The saved provider response is unavailable. The reservation remains until the owner resolves it.", route: "C" };
   return finish(db, address, claim, runtime, context, payload, attemptOf(payload, { mode: "generation", operationId: operation.id, artifactId: null, outcome: "held" }, (runtime.clock ?? Date.now)()), outcome);
  }
  return waitingProvider(db, address, claim, runtime, context, operation.id);
 }
 if (saved.kind === "invalid") {
  const outcome: StudioGenerationOutcome = { outcome: "held", reason: "submission_unknown", detail: "The saved provider response could not be verified. The reservation remains until the owner resolves it.", route: "C" };
  return finish(db, address, claim, runtime, context, payload, attemptOf(payload, { mode: "generation", operationId: operation.id, artifactId: null, outcome: "held" }, (runtime.clock ?? Date.now)()), outcome);
 }
 if (saved.kind === "terminal" && saved.status !== "succeeded") {
  const outcome: StudioGenerationOutcome = { outcome: "held", reason: "submission_unknown", detail: "The provider reported a terminal failure. The reservation remains until the owner resolves it.", route: "A" };
  const guard = async (tx: StateTransaction) => {
   if (!await savedSandPollStillBound(tx, address.accountId, operation, saved.evidenceDigest)) throw new StateConflict("saved Sand poll evidence changed");
   await leaseGuard(address, claim, runtime)(tx, operation);
  };
  return finish(db, address, claim, runtime, context, payload, attemptOf(payload, { mode: "generation", operationId: operation.id, artifactId: null, outcome: "held" }, (runtime.clock ?? Date.now)()), outcome, "succeeded", guard);
 }
 const apiKey = await runtime.credentials.forOperation(operation);
 const fetchState = { refusal: null } as StudioMediaFetchState;
 const poll = apiKey === null ? null : await pollOnce(db, address, claim, runtime, payload, operation, apiKey, fetchState);
 if (fetchState.refusal !== null) {
  const outcome: StudioGenerationOutcome = { outcome: "held", reason: "route_unavailable", detail: fetchState.refusal.detail, ...(operation.provider === "sand" ? { route: "B" as const } : {}) };
  return finish(db, address, claim, runtime, context, payload, attemptOf(payload, { mode: "generation", operationId: operation.id, artifactId: null, outcome: "held" }, (runtime.clock ?? Date.now)()), outcome);
 }
 if (poll === null || poll.state === "pending") {
  if (operation.provider === "sand" && operation.createdAtMs !== undefined && (runtime.clock ?? Date.now)() - operation.createdAtMs >= STUDIO_POLL_UNUSABLE_LIMIT_MS) {
   const outcome: StudioGenerationOutcome = { outcome: "held", reason: "submission_unknown", detail: "The provider did not return a usable result before the poll limit. The reservation remains until the owner resolves it.", route: "C" };
   return finish(db, address, claim, runtime, context, payload, attemptOf(payload, { mode: "generation", operationId: operation.id, artifactId: null, outcome: "held" }, (runtime.clock ?? Date.now)()), outcome);
  }
  return waitingProvider(db, address, claim, runtime, context, operation.id);
 }
 if (saved.kind === "terminal" && poll.state === "failed") {
  const outcome: StudioGenerationOutcome = { outcome: "held", reason: "submission_unknown", detail: "The provider returned conflicting terminal responses. The reservation remains until the owner resolves it.", route: "C" };
  return finish(db, address, claim, runtime, context, payload, attemptOf(payload, { mode: "generation", operationId: operation.id, artifactId: null, outcome: "held" }, (runtime.clock ?? Date.now)()), outcome);
 }
 if (saved.kind === "absent") await captureEvidence(db, address, claim, runtime, operation, poll.evidence);
 if (poll.state === "failed" && operation.provider === "sand") {
  if (poll.evidence === null) {
   const outcome: StudioGenerationOutcome = { outcome: "held", reason: "submission_unknown", detail: "The provider's terminal response could not be verified. The reservation remains until the owner resolves it.", route: "C" };
   return finish(db, address, claim, runtime, context, payload, attemptOf(payload, { mode: "generation", operationId: operation.id, artifactId: null, outcome: "held" }, (runtime.clock ?? Date.now)()), outcome);
  }
  const outcome: StudioGenerationOutcome = { outcome: "held", reason: "submission_unknown", detail: "The provider reported a terminal failure. The reservation remains until the owner resolves it.", route: "A" };
  return finish(db, address, claim, runtime, context, payload, attemptOf(payload, { mode: "generation", operationId: operation.id, artifactId: null, outcome: "held" }, (runtime.clock ?? Date.now)()), outcome);
 }
 if (poll.state === "failed") {
  const outcome: StudioGenerationOutcome = { outcome: "failed", reason: poll.reason, operationId: operation.id };
  return finish(db, address, claim, runtime, context, payload, attemptOf(payload, { mode: "generation", operationId: operation.id, artifactId: null, outcome: "failed" }, (runtime.clock ?? Date.now)()), outcome, "failed");
 }
 return pollResult(db, address, claim, runtime, context, payload, operation, poll.bytes, poll.mediaType, saved.kind === "terminal" ? saved.evidenceDigest : undefined);
}

/** A completed poll: its bytes become this operation's revision. The reservation stays held for settlement (10a, L51). */
async function pollResult(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, runtime: StudioGenerationRuntime, context: StudioGenerationContext, payload: StudioGenerateActionPayload, operation: ProviderOperation, bytes: Uint8Array, mediaType: string, savedEvidenceDigest?: string): Promise<StudioGenerationFinished> {
 const evidenceGuard = async (reader: Pick<StateTransaction, "get">) => {
  if (savedEvidenceDigest !== undefined && !await savedSandPollStillBound(reader, address.accountId, operation, savedEvidenceDigest)) throw new StateConflict("saved Sand poll evidence changed");
 };
 const receipt = await captureStudioOperationResult({
  db, address, operation, source: bytes, mediaType,
  store: ownedStoreOf(db, address, runtime, claim, payload.logicalStepId, payload.operationClass ?? "shot-still", operation.id),
  guard: async (tx, current) => { await leaseGuard(address, claim, runtime)(tx, current); await evidenceGuard(tx); },
 });
 return publishCapturedPicture(db, address, claim, runtime, context, payload, operation, receipt, evidenceGuard);
}

/** The shot's operation whose submission is unknown, or null. While one is, the shot admits nothing new (L47). */
async function unknownOperationOf(db: StateDatabase, accountId: string, run: StudioRunValue, unitId: string): Promise<string | null> {
 for (const attempt of run.attempts ?? []) {
  if (attempt.unitId !== unitId || attempt.operationId === null) continue;
  if ((await db.get<ProviderOperation>(hostedOperationPath(accountId, attempt.operationId)))?.state === "unknown") return attempt.operationId;
 }
 return null;
}

/** A result the provider returned is already recorded: finish from it, with no second revision and no second provider call. */
async function resultRecorded(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, runtime: StudioGenerationRuntime, context: StudioGenerationContext, payload: StudioGenerateActionPayload, operation: ProviderOperation): Promise<StudioGenerationFinished> {
 const artifactId = `${payload.artifact}/${payload.shotId}/${payload.attempt}`;
 const stored = await readStudioArtifact(db, { ...address, artifactId });
 if (stored === null || stored.revision.operationId !== operation.id || (operation.resultDigest !== null && stored.pointer.digest !== operation.resultDigest)) {
  refuse("the recorded result of this operation has no revision", [operation.id]);
 }
 return finishPublishedPicture(db, address, claim, runtime, context, payload, operation, stored.pointer.digest);
}

/** Resumes an operation this action already admitted, from the state it persisted, with no second selection (L29). */
async function resumeOperation(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, runtime: StudioGenerationRuntime, context: StudioGenerationContext, payload: StudioGenerateActionPayload, operation: ProviderOperation): Promise<StudioGenerationFinished> {
 const stale = await readStaleStillResult(db, address, claim.lease.actionId, operation);
 if (stale !== null) return finishStaleStillResult(db, address, claim, runtime, context, payload, operation, stale);
 const receipt = await readStudioOperationResult(db, address, operation);
 if (receipt !== null) return publishCapturedPicture(db, address, claim, runtime, context, payload, operation, receipt);
 if (await dispatchedUnderClaim(db, address, claim, operation)) throw new StateConflict("this claim's dispatch of the operation is still in flight");
 switch (operation.state) {
  case "reserved":
   return resumeUnsent(db, address, claim, runtime, context, payload, operation, false);
  case "dispatching":
   return operation.dispatchConsumed === true
    ? dispatchedUnresolved(db, address, claim, runtime, context, payload, operation)
    : resumeUnsent(db, address, claim, runtime, context, payload, operation, true);
  case "acknowledged":
   return resumeAcknowledged(db, address, claim, runtime, context, payload, operation);
  case "unknown":
   return dispatchedUnresolved(db, address, claim, runtime, context, payload, operation);
  case "result_ready":
  case "settled":
   return resultRecorded(db, address, claim, runtime, context, payload, operation);
  case "not_submitted":
   if (operation.notSubmittedReason === "catalog_changed") return readmitAfterCatalogChange(db, address, claim, runtime, context, payload, operation);
   return finish(db, address, claim, runtime, context, payload, attemptOf(payload, { mode: "generation", operationId: operation.id, artifactId: null, outcome: "not_submitted" }, (runtime.clock ?? Date.now)()), { outcome: "not_submitted", operationId: operation.id });
  default:
   return refuse("the operation is in an unknown state", [operation.state]);
 }
}

/**
 * A transform: the renderer makes the bytes, the owned store keeps them, and the finish records the attempt. No operation. An
 * attempt's revision already published under the same input is reused, never rewritten; a publication is made only while the
 * claim still holds its action (L18, L36).
 */
async function executeTransform(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, runtime: StudioGenerationRuntime, context: StudioGenerationContext, payload: StudioGenerateActionPayload): Promise<StudioGenerationFinished> {
 await assertClaimHeld(db, address, claim, runtime);
 const clock = runtime.clock ?? Date.now;
 let startFrame: ArtifactRef | null = null;
 let guard: ((tx: Pick<StateTransaction, "get">) => Promise<void>) | undefined;
 let study: StillStudyGuard | null;
 try {
  study = await prepareStillStudyGuard(db, address, runtime.release, payload);
  if (study !== null) {
   const bound = study;
   guard = async (tx) => {
    await generationPublicationGuard(address, claim, runtime, null)(tx);
    await bound.guard(tx);
   };
   await db.transaction(guard);
  }
 } catch (error) {
  if (error instanceof StudioControllerRefused || error instanceof StateConflict) return finishUnadmittedStale(db, address, claim, runtime, context, payload, error);
  throw error;
 }
 if (payload.artifact === "take") {
  // A take starts from the still a person approved. Read the state and its fence together, then keep that fence until the take is published.
  const fence = await studioCommitFence(db, address);
  const latest = await loadStudioGenerationContext(db, address, runtime.release);
  if (latest.production.revision !== claim.expectedRevision || !sameStudioCommitFence(await studioCommitFence(db, address), fence)) {
   throw new StateConflict("the take's inputs moved before the transform");
  }
  if (payload.authority?.kind === "retry") {
   const blocked = studioRetryBlock(latest, payload.shotId, "take");
   if (blocked !== null) refuse(`a take retry of ${payload.shotId} needs its current approvals`, [blocked]);
  }
  const approved = approvedStartFrame(latest.state, payload.shotId);
  if ("unavailable" in approved) refuse(`a take of ${payload.shotId} needs its approved still`, [approved.unavailable]);
  const still = latest.state.artifacts.get(approved.artifactId);
  if (still === undefined || still.type !== "shot-still" || still.digest !== approved.digest || !still.artifactId.startsWith(`shot-still/${payload.shotId}/`)) {
   refuse(`a take of ${payload.shotId} needs its approved still`, ["the approved still is not current"]);
  }
  startFrame = { artifactId: still.artifactId, revision: still.revision, digest: still.digest };
  if (payload.startFrame === null || (payload.startFrame !== undefined && !sameFrame(payload.startFrame, startFrame))) {
   refuse(`a take of ${payload.shotId} needs its approved still`, ["the bound still is no longer approved and current"]);
  }
  const bound = startFrame;
  guard = async (tx) => {
   const production = await tx.get<Production>(productionPathOf(address));
   const action = await tx.get<Action>(hostedActionPath(address.accountId, claim.lease.actionId));
   const pointer = await tx.get<{ artifactId: string; type: string; revision: number; digest: string }>(studioArtifactPointerPath(address.accountId, address.productionId, bound.artifactId));
   if (production === null || production.revision !== claim.expectedRevision) throw new StateConflict("production revision moved since the claim");
   assertStudioLease(action, claim.lease, address.productionId, clock(), runtime.maxClockSkewMs);
   if (pointer === null || pointer.artifactId !== bound.artifactId || pointer.type !== "shot-still" || pointer.revision !== bound.revision || pointer.digest !== bound.digest
    || !sameStudioCommitFence(await studioCommitFence(tx, address), fence)) {
    throw new StateConflict("the approved still or take inputs moved before the transform");
   }
  };
  await db.transaction(guard);
  context = latest;
 }
 const shot = planShotOf(context.state, payload.shotId);
 if (!context.state.plan.ok) refuse("the production plan does not compile", []);
 const plan = context.state.plan.plan;
 const artifactId = `${payload.artifact}/${payload.shotId}/${payload.attempt}`;
 const current = studioArtifactInputDigest(graphStateOf(context.state), artifactId);
 if (!current.ok || current.digest !== (payload.contextDigest ?? payload.inputDigest)) refuse("the input of this transform moved after it was queued", [payload.logicalStepId]);
 const planRef = context.state.artifacts.get(PLAN_ARTIFACT);
 if (planRef === undefined) refuse("the production has no plan revision", []);
 const existing = await readStudioArtifact(db, { accountId: address.accountId, productionId: address.productionId, artifactId });
 let published: { readonly revision: number; readonly digest: string };
 if (existing !== null) {
  if (existing.revision.inputDigest !== (payload.contextDigest ?? payload.inputDigest)) refuse(`${artifactId} is published under another input`, [payload.logicalStepId]);
  if (startFrame !== null && payload.startFrame !== undefined && !existing.revision.inputs?.some((item) => sameFrame(item, startFrame))) {
   refuse(`${artifactId} is not bound to its approved still`, [payload.logicalStepId]);
  }
  if (study !== null && !existing.revision.inputs?.some((item) => sameFrame(item, study.study))) {
   refuse(`${artifactId} is not bound to its approved board study`, [payload.logicalStepId]);
  }
  if (guard !== undefined) await db.transaction(guard);
  published = { revision: existing.pointer.revision, digest: existing.pointer.digest };
 } else {
  if (runtime.renderer === undefined) {
   const at = clock();
   const entry: StudioRendererWaitEntry = { logicalStepId: payload.logicalStepId, unitId: payload.unitId, shotId: payload.shotId, artifact: payload.artifact, attempt: payload.attempt, inputDigest: payload.inputDigest, actionId: claim.lease.actionId, heldAtMs: at, nextAtMs: 0 };
   await db.transaction(async (tx) => {
    await assertStudioWorkActive(tx, address, claim.lease.workEpoch ?? null);
    const production = await tx.get<Production>(productionPathOf(address));
    const action = await tx.get<Action>(hostedActionPath(address.accountId, claim.lease.actionId));
    const before = await readStudioRendererWaitDocument(tx, address);
    if (production === null || production.revision !== claim.expectedRevision) throw new StateConflict("generation claim moved");
    assertStudioLease(action, claim.lease, address.productionId, clock(), runtime.maxClockSkewMs);
    if (guard !== undefined) await guard(tx);
    writeStudioRendererWait(tx, address, before, withStudioRendererWait(before, entry));
   });
   const outcome: StudioGenerationOutcome = { outcome: "held", reason: "renderer_unavailable", detail: "The renderer for this transform is unavailable." };
   return finish(db, address, claim, runtime, context, payload, attemptOf(payload, { mode: "transform", operationId: null, artifactId: null, outcome: "held" }, at), outcome, "succeeded", guard);
  }
  const maximum = runtime.renderer.maxOutputBytes;
  if (maximum !== undefined && (!Number.isSafeInteger(maximum) || maximum < 1)) throw new StateConflict("invalid renderer output bound");
  if (guard !== undefined) await db.transaction(guard);
  const rendered = await runtime.renderer.render({
   shotId: payload.shotId,
   artifact: payload.artifact,
   shot,
   width: plan.resolution.width,
   height: plan.resolution.height,
   frames: payload.artifact === "take" ? shot.targetFrames + 2 * shot.handleFrames : null,
   startFrame,
  });
  if (startFrame !== null && (rendered.usedStartFrame === undefined || !sameFrame(rendered.usedStartFrame, startFrame))) {
   refuse("the renderer did not attest to the take's approved still", [payload.logicalStepId]);
  }
  if (guard !== undefined) await db.transaction(guard);
  if (maximum !== undefined && rendered.bytes.byteLength > maximum) {
   const outcome: StudioGenerationOutcome = { outcome: "failed", reason: "renderer_output_exceeds_bound", operationId: null };
   return finish(db, address, claim, runtime, context, payload, attemptOf(payload, { mode: "transform", operationId: null, artifactId: null, outcome: "failed" }, clock()), outcome, "failed");
  }
  const stored = await ownedStoreOf(db, address, runtime, claim, payload.logicalStepId, "studio.transform", null, guard).put(rendered.bytes, rendered.mediaType);
  await assertClaimHeld(db, address, claim, runtime);
  const written = await writeRevision(db, address, runtime, claim, {
   artifactId,
   type: payload.artifact,
   origin: "transform",
   digest: stored.digest,
   summary: `${artifactId} composed from the plan`,
   inputDigest: payload.contextDigest ?? payload.inputDigest,
   inputs: [{ artifactId: PLAN_ARTIFACT, revision: planRef.revision, digest: planRef.digest }, ...(startFrame === null ? [] : [startFrame]), ...(study === null ? [] : [study.study])],
   ...(guard === undefined ? {} : { guard }),
  });
  published = { revision: written.revision, digest: stored.digest };
 }
 const outcome: StudioGenerationOutcome = { outcome: "result", artifactId, revision: published.revision, digest: published.digest, operationId: null };
 return finish(db, address, claim, runtime, context, payload, attemptOf(payload, { mode: "transform", operationId: null, artifactId, outcome: "result" }, clock()), outcome);
}

/**
 * Executes a claimed generation or transform. An operation this action already admitted resumes from the state it persisted:
 * an unsent one is dispatched or cancelled, a dispatched one with no result finishes failed, and a recorded result finishes from
 * its revision. Otherwise the request is prepared and admitted once. A held selection finishes the action held, with a held
 * attempt that counts against no budget. A confirmed stale request finishes as not submitted before admission.
 */
export async function executeStudioGeneration(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, runtime: StudioGenerationRuntime): Promise<StudioGenerationFinished> {
 const clock = runtime.clock ?? Date.now;
 const payload = payloadOf(await db.get<Action>(hostedActionPath(address.accountId, claim.lease.actionId)), address.productionId);
 assertExecutablePayload(payload);
 const context = await loadStudioGenerationContext(db, address, runtime.release);
 if (context.production.revision !== claim.expectedRevision) throw new StateConflict("production revision moved since the claim");
 if (payload.mode === "transform") return executeTransform(db, address, claim, runtime, context, payload);

 const admitted = await ownOperationOf(db, address, claim, payload);
 if (admitted !== null) {
  operationClassOf(admitted, payload);
  return resumeOperation(db, address, claim, runtime, context, payload, admitted);
 }

 let begun: StudioBegun;
 const routeHolds = new Set<StudioVisibleRouteHold>();
 // Admission collects individual route refusals while considering other offers. Keep only their closed codes locally.
 const transport: StudioMediaTransport = {
  prepare: async (request, context) => {
   try {
    return await runtime.transport.prepare(request, context);
   } catch (error) {
    if (error instanceof StudioAdmissionHeld && error.reason === "route_unavailable") {
     const kind = (error as StudioAdmissionHeld & { readonly routeHoldKind?: unknown }).routeHoldKind;
     if (kind === "deferred" || kind === "result_route_unverified") routeHolds.add(kind);
    }
    throw error;
   }
  },
  send: (prepared, context) => runtime.transport.send(prepared, context),
 };
 try {
  begun = await beginStudioGeneration(db, address, claim, { ...runtime, transport });
 } catch (error) {
  if (error instanceof StudioControllerRefused || (error instanceof StateConflict && error.message !== "resume release cap exceeded")) return finishUnadmittedStale(db, address, claim, runtime, context, payload, error);
  if (error instanceof StudioAdmissionHeld || (error instanceof StateConflict && error.message === "resume release cap exceeded")) {
   const reason = error instanceof StudioAdmissionHeld ? error.reason : "spend_refused";
   const detail = error instanceof StudioAdmissionHeld ? error.detail : error.message;
   const outcome: StudioGenerationOutcome = { outcome: "held", reason, detail };
   const reasons = reason === "route_unavailable" ? [...routeHolds].filter((kind) => detail.includes(STUDIO_ROUTE_HOLD_SENTENCES[kind])) : [];
   const held = {
    ...attemptOf(payload, { mode: "generation", operationId: null, artifactId: null, outcome: "held" }, clock()),
    ...(reasons.length === 1 ? { routeHoldKind: reasons[0]! } : {}),
   };
   try {
    return await finish(db, address, claim, runtime, context, payload, held, outcome, "succeeded", unadmittedGuard(address, claim, payload));
   } catch (finishError) {
    // The guard refused: this action admitted an operation while the hold was decided. That operation is resumed, never held (S7 decision 2).
    const admittedNow = await ownOperationOf(db, address, claim, payload);
    if (admittedNow === null) throw finishError;
    return resumeOperation(db, address, claim, runtime, context, payload, admittedNow);
   }
  }
  throw error;
 }
 return dispatchAdmitted(db, address, claim, runtime, context, payload, begun.operation, begun.prepared, false);
}

/** The generator's digests (L36): the parameters without the prompt and steering, the prompt with its steering, and the catalog revision. */
function generatorDigests(request: StudioGenerationRequest, operation: ProviderOperation): Omit<StudioGenerator, "provider" | "model"> {
 const { prompt, steering, ...parameters } = request;
 const revision = (operation as ProviderOperation & { catalogRevision?: string }).catalogRevision ?? loadProviderCatalog().revision;
 return { parametersDigest: studioDigest(parameters), promptDigest: studioDigest({ prompt, steering }), catalogRevision: revision };
}

/**
 * Cancels a claimed generation before dispatch. A reserved operation of this action (or a dispatch whose permit was never
 * consumed) is cancelled as not submitted in the same transaction that checks the claim, so a stale claim releases nothing. The
 * attempt is recorded not_submitted and counts against no budget. A dispatched operation cannot be cancelled here.
 */
export async function cancelStudioGeneration(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, runtime: StudioGenerationRuntime): Promise<StudioGenerationFinished> {
 const { productionId } = address;
 const clock = runtime.clock ?? Date.now;
 const payload = payloadOf(await db.get<Action>(hostedActionPath(address.accountId, claim.lease.actionId)), productionId);
 if (payload.mode !== "generation") refuse("a transform completes in one step and is not cancelled", [payload.logicalStepId]);
 const context = await loadStudioGenerationContext(db, address, runtime.release);
 const operationId = await currentHostedOperationId(db, address.accountId, productionId, payload.logicalStepId);
 const operations = repositoryOf(db, address, runtime);
 const operation = await operations.getOperation(operationId);
 let cancelled: string | null = null;
 if (operation !== null && operation.parentActionId === claim.lease.actionId) {
  const unsent = operation.state === "reserved" || (operation.state === "dispatching" && operation.dispatchConsumed === false);
  if (!unsent) refuse("the operation was dispatched and cannot be cancelled", [operation.state]);
  await operations.cancelReservedOperation(operation.id, { guard: leaseGuard(address, claim, runtime), unconsumedDispatch: true });
  cancelled = operation.id;
 }
 const outcome: StudioGenerationOutcome = { outcome: "not_submitted", operationId: cancelled };
 return finish(db, address, claim, runtime, context, payload, attemptOf(payload, { mode: "generation", operationId: cancelled, artifactId: null, outcome: "not_submitted" }, clock()), outcome);
}
