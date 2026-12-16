import { randomUUID } from "node:crypto";
import { readStudioCallBudget, readStudioFiniteCallBudgetId, STUDIO_CONFIRMED_PRICE_REQUIRED, StudioCallBudgetExceeded, StudioConfirmedPriceRequired, studioBudgetAllows, studioCallBudgetId, studioDecisionBudgetId, studioSpendNeedsConfirmedPrice } from "./call-budget.ts";
import { z } from "zod";
import type { ArtifactDigest } from "../../../../core/src/domain.ts";
import type { ArtifactStore } from "../../../../core/src/ports.ts";
import { defaultClassRoutingRecords } from "../../../../core/src/default-class-routing.ts";
import { OPERATION_CLASSES, owningStation, type OperationClass, type ServiceCapability } from "../../../../core/src/operation-classes.ts";
import { studioRouteFor } from "../../../../core/src/provider-endpoints.ts";
import { studioRequestShape } from "./request-shape.ts";
import type { ModelRef } from "../../../../core/src/provider-vocabulary.ts";
import type { ClassRoutingRecord, RoutingRecordRevision } from "../../../../core/src/routing-record.ts";
import { studioProjectIdSchema } from "../../../../core/src/studio/asset-ref.ts";
import type { ArtifactRef } from "../../../../core/src/studio/common.ts";
import { validateReviewDecision } from "../../../../core/src/studio/review.ts";
import { artifactIdSchema, artifactRefSchema, artifactTypeSchema, aspectRatioSchema, creativeStationSchema, digestSchema, modelCapabilitySchema, operationClassSchema, type CreativeStation, type ModelCapability } from "../../../../core/src/studio/common.ts";
import { studioDocumentValidator } from "../../../../core/src/studio/documents/index.ts";
import { validateConstraints } from "../../../../core/src/studio/documents/constraints.ts";
import { validateStudioPointer, type StudioPointer } from "../../../../core/src/studio/revision.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import { withHostedExecution, withHostedSpendAuthority } from "../../../../core/src/spend-authority.ts";
import { hasArtifactProductionGrant, hostedArtifactPath } from "../artifact-grants.ts";
import { createOwnedArtifactStore, type OwnedArtifact } from "../artifact-registry-v2.ts";
import { captureProviderPollEvidence } from "../provider-poll-evidence.ts";
import { prepareOperationIndexTransition, type ActionOperationIndex, type PreparedActionOperationMembership } from "../operation-index.ts";
import { currentHostedOperationId, emptyActionOperationIndex, expectedHostedOperationId, hostedActionOperationIndexPath, hostedOperationPath, nextStudioAdmissionOrdinal, operationInputDigest, operationTransportDigest, OperationRepository, prepareActionOperationMembership, verifyPreparedActionOperationMembershipInTransaction, type DispatchPermit, type OperationAuthority, type ProviderOperation } from "../operation-state.ts";
import { hostedActionPath, hostedProductionPath, ProductionRepository, StateConflict, type Action, type Json, type Lease, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../provider-catalog.ts";
import { assertStateMutationBudget } from "../state-values.ts";
import { admitStudioRequest, approvedStartFrame, capIn, createStudioOperationAuthority, loadStudioAdmissionFacts, selectionDraftOver, storedRoutingOf, StudioAdmissionHeld, StudioCatalogChanged, type PreparedStudioAdmission, type StudioAdmissionContext, type StudioReadmissionBound } from "./admission.ts";
import { animaticGreenlightBudgetId, assertAnimaticSpendStillAuthorized, STUDIO_GREENLIGHT_HELD_DETAIL, StudioGreenlightGone } from "./animatic-greenlight.ts";
import { assertStudioListeningAuthorization, assertStudioListeningCallsCurrent, STUDIO_LISTENING_ACCEPTANCE_HELD_DETAIL, StudioListeningAcceptanceGone } from "./audio/authorization.ts";
import { studioPriceHoldIsUnsent } from "./audio/price-unsent.ts";
import { captureStudioAudioConsent, studioAudioReviewConsent, studioProviderInputHasRecording, type StudioAudioConsentSnapshot } from "./audio/consent.ts";
import { productionMedium } from "./commission-store.ts";
import { assertStudioAssetGenerationRequestCurrent, prepareStudioAssetGenerationRequestInTransaction, readStudioAssetGenerationRequest, recoverDeclinedStudioAssetGeneration, type StudioAssetGenerationOwnerFence, type StudioAssetGenerationRequest, type StudioAssetGenerationRequestInput } from "./asset-generation-request.ts";
import { isRecordedMadeAssetRefusal, proposeStudioMadeAsset } from "./asset-result.ts";
import { readStudioAssetFee, verifyStudioAssetFeeDeclineInTransaction, type StudioAssetFeeQuote } from "./asset-fee-record.ts";
import { prepareStudioAssetFeeQuoteInTransaction, verifyStudioAssetFeeHistoryInTransaction } from "./asset-fees.ts";
import { studioArtifactPointerPath, studioDigest, studioReviewDecisionPath, studioReviewHeadPath, studioSubjectKey, type StudioCredentials, type StudioInputRef, type StudioListeningRoughAuthorization, type StudioMediaActionPayload, type StudioMediaJobView, type StudioMediaOutcome, type StudioMediaRequest, type StudioMediaRequestDraft, type StudioMediaResultTarget, type StudioMediaTransport, type StudioPrepareContext, type StudioPricing, type StudioQuoteSource, type StudioRuntime, type StudioSendContext, type StudioSendResult, type StudioStudyAuthorization } from "./contract.ts";
import { readStudioArtifact, writeStudioArtifact } from "./artifact-store.ts";
import type { StudioStudySource } from "./contract.ts";
import { assertStudioLease, asJson, outstandingStudioActions, sameStudioCommitFence, studioCommitFence, studioCommitFenceReviewLast, StudioControllerRefused, type StudioAddress, type StudioCommitFence } from "./controller-core.ts";
import { loadStudioGenerationContext } from "./generation.ts";
import { loadStudioBindingState, readStudioProductionView } from "./controller.ts";
import { graphStateOf } from "./evaluation.ts";
import { studioMediaStep as mediaStep } from "./media-step.ts";
import { studioApprovedShotStudy, studioArtifactCurrency, studioArtifactInputDigest } from "./graph.ts";
import { studioLipSyncBinding } from "./production-lipsync-binding.ts";
import { isStudioState, STUDIO_MEDIA_ACTION_FORMAT, STUDIO_MEDIA_ACTION_KIND } from "./kind.ts";
import { isStudioLibrary, STUDIO_LIBRARY_PRODUCTION_ID } from "./library.ts";
import { StudioRightsHeld } from "./rights-ledger.ts";
import { assertStudioAssetRights } from "./production-rights.ts";
import { bindStudioMediaFetch, checkedStudioSpooledFile, type StudioMediaFetchBinding, type StudioMediaFetchState } from "./media-fetch.ts";
import { captureStudioOperationResult, readStudioOperationResult, type StudioOperationResultReceipt } from "./operation-result.ts";
import { readStudioPolicy } from "./production.ts";
import { publishStudioProviderInput, type StudioArtifactSigner } from "./provider-asset.ts";
import { captureStudioSynchronousReceipt, recordStudioCapturedProviderFailure, UNSAVED_RESULT_DETAIL, type UnverifiedHoldRoute } from "./settlement.ts";
import { isSynchronousStudioOperation } from "./unverified-write-off.ts";
import { STUDIO_POLL_UNUSABLE_LIMIT_MS } from "./poll-limits.ts";
import { readStageCalls, readStageCallsHead, readStageSourceFence, readStudioShotAcceptanceForCall, stageCallState, studioShotCallExecutorMatches } from "./stage-calls.ts";
import { markStudioOpenWork, prepareStudioOpenWork } from "./open-work-index.ts";
import { armStudioActionAfterWork, studioActionAdmitted } from "./work-index.ts";
import { sentFeedback } from "./study-feedback.ts";
import { readStudioReviewVersion, type StudioReviewHead } from "./review-records.ts";
import { validStudioPricedBoardStudies } from "./price-fence.ts";
import { readStudioStudyRequest } from "./study-request.ts";
import { assertStudioWorkActive, readStudioReviewedRelease, readStudioWorkFence, type StudioReviewedResumeAct } from "./resume-hold.ts";

export interface StudioMediaJobInput {
 readonly operationClass: OperationClass;
 readonly unit: { readonly kind: string; readonly id: string };
 readonly stationId: CreativeStation | null;
 readonly scope: null | { readonly kind: "client" | "series"; readonly id: string };
 readonly draft: StudioMediaRequestDraft;
 readonly technique: string | null;
 readonly pin: null | { readonly provider: string; readonly model: string };
 readonly requiredCapabilities?: readonly ModelCapability[];
 readonly attempt: number;
 readonly result: StudioMediaResultTarget;
 readonly priorOutcome?: StudioMediaOutcome;
 readonly studyAuthorization?: StudioStudyAuthorization;
 /** The animatic source's artifact input digest when it was planned: an enqueue over another graph digest is refused before anything is reserved. */
 readonly plannedInputDigest?: string | undefined;
 /** A paid animatic source: queued, and admitted, only while the board's greenlight stands. Not part of the job's identity. */
 readonly requiresGreenlight?: true;
 readonly listeningAuthorization?: StudioListeningRoughAuthorization;
 /** A spoken line's speaker, the line (and shot), and the terms it is made under: asked of the rights ledger at admission as well as before it is queued. */
 readonly voiceRights?: { readonly speakerId: string; readonly commercial: boolean; readonly lineId: string; readonly shotId?: string };
}

export interface StudioMediaEnqueueOptions {
 readonly clock?: () => number;
 readonly release?: StudioGateRelease | null;
 /** The epoch the caller began in; the enqueue writes nothing if the production has moved to another epoch. */
 readonly expectedWorkEpoch?: string | null;
 /** A study released by a Resume carries its release identity and its named source, and neither appears otherwise. */
 readonly releaseHoldId?: string;
 readonly studioStudySource?: StudioStudySource;
 /** The confirmed price the job's operations count against. Absent, a study takes its call's, and a paid animatic source the standing greenlight's. */
 readonly spendBudgetId?: string;
 /** Replan only a proven-unsent audio price hold under a new, transactionally checked request. */
 readonly replanAudioPriceHold?: boolean;
 /** Runs inside the enqueue transaction after the media fence and before the action is written; a throw writes nothing. */
 readonly guard?: (tx: StateTransaction, actionId: string) => Promise<(() => void) | void>;
}
export interface StudioMediaRoute {
 readonly endpointId: string;
 readonly operationClass: OperationClass;
 readonly provider: string;
 readonly model: string;
}
export interface StudioProviderInputPolicy {
 readonly sign: StudioArtifactSigner;
 readonly minValidityMs: number;
 readonly maxValidityMs: number;
 readonly allowedHosts: readonly string[];
}
export interface StudioMediaRuntime {
 readonly release: StudioGateRelease;
 readonly transport: StudioMediaTransport;
 readonly quotes: StudioQuoteSource;
 readonly artifacts: ArtifactStore;
 /** A route with input media must have a signing policy before its preparation can publish. */
 readonly providerInput?: (route: StudioMediaRoute) => StudioProviderInputPolicy | null;
 readonly credentials: StudioCredentials;
 readonly pricing: StudioPricing;
 readonly catalog?: (() => ProviderCatalog) | undefined;
 readonly maxClockSkewMs: number;
 readonly workerId: string;
 readonly leaseMs: number;
 /** Latest time at which this worker may acquire a new claim. */
 readonly claimDeadlineMs?: number;
 /** Epoch captured by the sweep; null identifies work started before any hold. */
 readonly expectedWorkEpoch?: string | null;
 readonly withClaimScope?: <T>(lease: Lease, fn: () => Promise<T>) => Promise<T>;
 readonly clock?: (() => number) | undefined;
 /** Returns the stored media record's measured duration, never the caller's value. */
 measuredDuration(address: StudioAddress, input: StudioInputRef): Promise<number | null>;
 downloadMedia(endpointId: string, url: string, binding: StudioMediaFetchBinding): Promise<{ readonly bytes: Uint8Array; readonly mediaType: string }>;
 readonly resultStore?: (owner: { readonly accountId: string; readonly productionId: string; readonly unitId: string; readonly operation: string }, guard: (tx: StateTransaction) => Promise<void>) => ArtifactStore;
}
export interface StudioMediaStep { readonly kind: "sent" | "polled" | "finished" | "held" | "nothing"; readonly nextAtMs: number | null }
export class StudioMediaSlotBusy extends StateConflict {
 constructor() { super("an action is outstanding for this production"); this.name = "StudioMediaSlotBusy"; }
}
export class StudioListeningAttemptsExhausted extends StateConflict {
 constructor() { super("The listening source reached its retry limit. Nothing was sent, and nothing stays reserved."); this.name = "StudioListeningAttemptsExhausted"; }
}
export const STUDIO_LISTENING_MAX_ATTEMPTS = 32;

const SYSTEM = { kind: "system", component: "studio.media" } as const;
const EDIT_DETAIL = "an edit runs only as a step of changing a still or a shot by a note, or of staging a real product";
const DURATION_DETAIL = "The input's measured duration is unavailable. Nothing was sent or reserved.";
export const STUDIO_MUSIC_MIN_SECONDS = 5;
export const STUDIO_MUSIC_MAX_SECONDS = 240;
const nonempty = (max: number) => z.string().min(1).max(max).refine((value) => /\S/.test(value));
const inputRef = z.object({ artifactId: artifactIdSchema, revision: z.number().int().positive().safe(), digest: digestSchema, mediaType: nonempty(200), durationSeconds: z.number().finite().positive().nullable() }).strict();
const area = z.object({ x: z.number().finite().min(0).max(1), y: z.number().finite().min(0).max(1), width: z.number().finite().positive().max(1), height: z.number().finite().positive().max(1) }).strict().refine((value) => value.x + value.width <= 1 && value.y + value.height <= 1).nullable();
const draftSchema = z.discriminatedUnion("kind", [
 z.object({ kind: z.literal("image"), prompt: nonempty(2500), steering: z.array(nonempty(200)).max(8), width: z.number().int().min(64).max(4096), height: z.number().int().min(64).max(4096), aspect: aspectRatioSchema }).strict(),
 z.object({ kind: z.literal("image_edit"), base: inputRef, instruction: nonempty(1000), area }).strict(),
 z.object({ kind: z.literal("video_edit"), base: inputRef, instruction: nonempty(1000), area }).strict(),
 z.object({ kind: z.literal("mesh"), images: z.array(inputRef).min(1).max(4), textured: z.boolean() }).strict(),
 z.object({ kind: z.literal("speech"), text: nonempty(5000), voice: z.object({ provider: z.enum(["elevenLabs", "atlasCloud"]), id: nonempty(200) }).strict(), languageCode: nonempty(50).nullable(), settings: z.unknown().nullable() }).strict(),
 z.object({ kind: z.literal("sound_effect"), description: nonempty(450), durationSeconds: z.number().finite().min(1).max(22) }).strict(),
 z.object({ kind: z.literal("lip_sync"), video: inputRef, audio: inputRef }).strict(),
 z.object({ kind: z.literal("music"), brief: nonempty(1000), title: nonempty(80), durationSeconds: z.number().finite().min(STUDIO_MUSIC_MIN_SECONDS).max(STUDIO_MUSIC_MAX_SECONDS), instrumental: z.boolean() }).strict(),
]);
const priorOutcomeSchema = z.discriminatedUnion("outcome", [
 z.object({ outcome: z.literal("result"), artifactId: artifactIdSchema, revision: z.number().int().positive().safe(), digest: digestSchema, mediaType: nonempty(200), operationId: nonempty(500), provider: nonempty(200), model: nonempty(500) }).strict(),
 z.object({ outcome: z.literal("failed"), reason: nonempty(2000), operationId: nonempty(500).nullable() }).strict(),
 z.object({ outcome: z.literal("not_submitted"), operationId: nonempty(500).nullable() }).strict(),
 z.object({ outcome: z.literal("held"), reason: z.enum(["prohibition", "route_unavailable", "credential_unavailable", "quote_unavailable", "spend_refused", "budget_breached", "rights_missing", "rights_withdrawn", "submission_unknown"]), detail: nonempty(2000) }).strict(),
]);
const stepComponent = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._~-]{0,199}$/);
const studyAuthorizationSchema = z.object({
 stageId: z.enum(["shot-plan", "directions"]),
 callId: z.string().regex(/^call_[A-Za-z0-9_-]{1,123}$/),
 bindingDigest: digestSchema,
 callsHeadDigest: digestSchema,
 shotStudy: z.object({ candidateId: z.string().regex(/^cand_[a-f0-9]{32}$/), workDigest: digestSchema }).strict().optional(),
 request: z.object({
  stageId: z.enum(["storyboard", "proof-of-concept"]), trigger: nonempty(500),
  epoch: z.string().uuid().nullable(), releaseHoldId: z.string().uuid().optional(),
  budgetId: nonempty(500), workDigest: digestSchema.optional(),
 }).strict().optional(),
 source: z.object({
  artifacts: digestSchema, production: digestSchema, controller: digestSchema,
  reviewSequence: z.number().int().nonnegative().safe().nullable(),
  series: z.object({ id: nonempty(200), index: digestSchema }).strict().nullable(),
 }).strict(),
}).strict();
const listeningAuthorizationSchema = z.object({
 greenlightDecisionId: nonempty(200),
 stages: z.array(z.object({ id: z.enum(["pages", "bridges"]), callId: z.string().regex(/^call_[A-Za-z0-9_-]{1,123}$/), bindingDigest: digestSchema, headDigest: digestSchema, artifacts: z.array(artifactRefSchema) }).strict()).length(2),
}).strict();
const jobSchema = z.object({
 operationClass: operationClassSchema,
 unit: z.object({ kind: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/), id: stepComponent }).strict(),
 stationId: creativeStationSchema.nullable(),
 scope: z.object({ kind: z.enum(["client", "series"]), id: stepComponent }).strict().nullable(),
 draft: draftSchema,
 technique: nonempty(200).nullable(),
 pin: z.object({ provider: nonempty(200), model: nonempty(500) }).strict().nullable(),
 requiredCapabilities: z.array(modelCapabilitySchema).optional(),
 attempt: z.number().int().positive().safe(),
 result: z.object({ artifactId: artifactIdSchema, type: artifactTypeSchema, summary: nonempty(2000), inputs: z.array(artifactRefSchema) }).strict(),
 priorOutcome: priorOutcomeSchema.optional(),
 studyAuthorization: studyAuthorizationSchema.optional(),
 plannedInputDigest: digestSchema.optional(),
 requiresGreenlight: z.literal(true).optional(),
 listeningAuthorization: listeningAuthorizationSchema.optional(),
 voiceRights: z.object({ speakerId: nonempty(200), commercial: z.boolean(), lineId: nonempty(200), shotId: nonempty(200).optional() }).strict().optional(),
}).strict();

/** Library results live under their layer; production results keep their requested artifact id. */
export function studioMediaResultArtifactId(scope: StudioMediaActionPayload["scope"], artifactId: string): string {
 if (!artifactIdSchema.safeParse(artifactId).success) throw new StateConflict("invalid media result artifact id");
 if (scope === null) return artifactId;
 if (scope.kind === "project" ? !studioProjectIdSchema.safeParse(scope.id).success : (scope.kind !== "client" && scope.kind !== "series") || !stepComponent.safeParse(scope.id).success) throw new StateConflict("invalid media result scope");
 return `${scope.kind}/${scope.id}/${artifactId}`;
}

function assertTechniqueImage(job: Pick<StudioMediaActionPayload, "operationClass" | "draft" | "technique" | "unit" | "attempt" | "result" | "scope">, scoped: boolean): void {
 const allowed = job.technique === "composite-real-product" || job.technique === "place-the-mark";
 if (job.operationClass !== "shot-still") {
  if (job.draft.kind === "image" && allowed) throw new StateConflict("a technique image requires the shot-still class");
  return;
 }
 const artifactId = `technique-image/${job.unit.id}/${job.attempt}`;
 const expected = scoped ? studioMediaResultArtifactId(job.scope, artifactId) : artifactId;
 if (job.draft.kind !== "image" || !allowed || job.unit.kind !== "technique" || job.result.type !== "source" || job.result.artifactId !== expected) {
  throw new StateConflict("invalid technique image job");
 }
}

function mediaRefs(draft: StudioMediaRequestDraft): readonly { readonly ref: StudioInputRef; readonly prefix: "image/" | "video/" | "audio/" }[] {
 switch (draft.kind) {
  case "image_edit": return [{ ref: draft.base, prefix: "image/" }];
  case "video_edit": return [{ ref: draft.base, prefix: "video/" }];
  case "mesh": return draft.images.map((ref) => ({ ref, prefix: "image/" as const }));
  case "lip_sync": return [{ ref: draft.video, prefix: "video/" }, { ref: draft.audio, prefix: "audio/" }];
  default: return [];
 }
}

function mediaConsentScope(payload: StudioMediaActionPayload) {
 const inputs = mediaRefs(payload.draft).map(({ ref }) => ({ artifactId: ref.artifactId, revision: ref.revision, digest: ref.digest }));
 return { refs: [...payload.result.inputs, ...inputs], digests: inputs.map((ref) => ref.digest) };
}

async function assertInputs(db: StateDatabase, address: StudioAddress, draft: StudioMediaRequestDraft): Promise<void> {
 for (const { ref, prefix } of mediaRefs(draft)) {
  if (!ref.mediaType.startsWith(prefix)) throw new StateConflict("provider input media type does not match the job");
  const artifact = await readStudioArtifact(db, { ...address, artifactId: ref.artifactId });
  if (artifact === null || artifact.pointer.revision !== ref.revision || artifact.pointer.digest !== ref.digest || artifact.content !== null) throw new StateConflict("provider input is not a current media artifact of this address");
  if (draft.kind === "image_edit" && artifact.pointer.type !== "shot-still" && !(address.productionId === STUDIO_LIBRARY_PRODUCTION_ID && artifact.pointer.type === "source")) throw new StateConflict("an image edit requires a shot or library still");
  if (draft.kind === "video_edit" && artifact.pointer.type !== "take" && artifact.pointer.type !== "bridge-take") throw new StateConflict("a video edit requires a take");
  const allowed = await db.transaction(async (tx) => {
   const owned = await tx.get<OwnedArtifact>(hostedArtifactPath(address.accountId, ref.digest));
   return owned !== null && owned.digest === ref.digest && owned.mediaType === ref.mediaType && owned.bytes > 0 && await hasArtifactProductionGrant(tx, address.accountId, ref.digest, address.productionId);
  });
  if (!allowed) throw new StateConflict("provider input is not granted to this address");
 }
}

/** Bind each storyboard image to its own shot and picture constraints before any provider call. */
async function boardStudyBinding(db: StateDatabase, address: StudioAddress, result: StudioMediaResultTarget): Promise<{ readonly digest: string; readonly inputs: readonly ArtifactRef[] }> {
 const match = /^board-study\/([A-Za-z0-9][A-Za-z0-9._-]*)$/.exec(result.artifactId);
 if (result.type !== "board-study" || match === null) throw new StudioAdmissionHeld("prohibition", "A storyboard study must name a shot.");
 const shotId = match[1]!;
 const state = await loadStudioBindingState(db, address);
 if (!state.plan.ok || !state.plan.plan.shots.some((shot) => shot.id === shotId)) throw new StudioAdmissionHeld("prohibition", "The storyboard shot is unavailable. Nothing was sent or reserved.");
 if (state.plan.plan.prohibitions.some((item) => item.kind === "generated_imagery" && (item.scope === "production" || item.shotId === shotId))) throw new StudioAdmissionHeld("prohibition", "This shot prohibits generated imagery. Nothing was sent or reserved.");
 const binding = studioArtifactInputDigest(state, result.artifactId);
 const shot = state.artifacts.get(`shot-contract/${shotId}`);
 const constraints = state.artifacts.get("constraints");
 if (!binding.ok || shot === undefined || constraints === undefined) throw new StudioAdmissionHeld("prohibition", "The storyboard inputs are unavailable. Nothing was sent or reserved.");
 return { digest: binding.digest, inputs: [shot, constraints].map(({ artifactId, revision, digest }) => ({ artifactId, revision, digest })) };
}

/** The animatic's scratch narration and temporary score: the paid sources its render is made from. */
function isAnimaticSource(operationClass: string, result: StudioMediaResultTarget): boolean {
 return (operationClass === "temp-score" && result.type === "temp-score" && result.artifactId === "temp-score")
  || (operationClass === "scratch-narration" && result.type === "scratch-narration" && /^scratch-narration\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(result.artifactId));
}

/**
 * The production's own audio and lip sync results: the narration lines, music cues and sound beds the voice, score and sound stages make, and the take a lip
 * sync makes. Each is bound to the digest the graph computes for its artifact id, so the result stands as current and the next advance does not queue it again.
 * The unit names the maker: a job whose unit is not the stage's own (a test job, a library job) is recorded under its request's digest as before.
 */
function isProductionAudioResult(operationClass: string, result: StudioMediaResultTarget, unitKind: string): boolean {
 return (operationClass === "final-voice" && unitKind === "narration" && result.type === "voice-take" && /^voice-take\/[A-Za-z0-9][A-Za-z0-9._-]*\/[1-9][0-9]*$/.test(result.artifactId))
  || (operationClass === "score" && unitKind === "score" && result.type === "score-take" && /^score-take\/[1-9][0-9]*$/.test(result.artifactId))
  || (operationClass === "sound-effect" && unitKind === "sound" && result.type === "sound" && /^sound\/[A-Za-z0-9][A-Za-z0-9._-]*\/[1-9][0-9]*$/.test(result.artifactId))
  || (operationClass === "lip-sync" && unitKind === "lip-sync" && result.type === "take" && /^take\/[A-Za-z0-9][A-Za-z0-9._~-]*\/[1-9][0-9]*$/.test(result.artifactId));
}

class StudioPictureApprovalMoved extends StateConflict {
 constructor() { super("picture approval moved before publication"); this.name = "StudioPictureApprovalMoved"; }
}

/** Bind production picture outputs to the same shot's current approval and edit base. */
async function pictureResultBinding(db: StateDatabase, address: StudioAddress, result: StudioMediaResultTarget, draft: StudioMediaRequestDraft, release: StudioGateRelease | null): Promise<{ readonly digest: string; readonly inputs: readonly ArtifactRef[] } | null> {
 if (address.productionId === STUDIO_LIBRARY_PRODUCTION_ID || (result.type !== "shot-still" && result.type !== "take")) return null;
 const match = /^(shot-still|take)\/([A-Za-z0-9][A-Za-z0-9._~-]*)\/[1-9][0-9]*$/.exec(result.artifactId);
 if (match === null || match[1] !== result.type) throw new StudioAdmissionHeld("prohibition", "The picture result must name its shot. Nothing was sent or reserved.");
 const shotId = match[2]!;
 const fence = await studioCommitFence(db, address);
 const view = await readStudioProductionView(db, address, release);
 if (!sameStudioCommitFence(fence, await studioCommitFence(db, address))) throw new StateConflict("the picture approval moved");
 const state = graphStateOf(view.state);
 let approval: ArtifactRef;
 if (result.type === "shot-still") {
  const study = studioApprovedShotStudy(view, shotId);
  if (!study.ok) throw new StudioAdmissionHeld("prohibition", `The still needs this shot's approved board study (${study.reason}). Nothing was sent or reserved.`);
  approval = study.study;
 } else {
  const still = approvedStartFrame(state, shotId);
  if ("unavailable" in still || !still.artifactId.startsWith(`shot-still/${shotId}/`)) throw new StudioAdmissionHeld("prohibition", "The take needs this shot's approved still. Nothing was sent or reserved.");
  const snapshot = state.artifacts.get(still.artifactId);
  if (snapshot === undefined || snapshot.type !== "shot-still" || snapshot.digest !== still.digest) throw new StudioAdmissionHeld("prohibition", "The approved still is no longer current. Nothing was sent or reserved.");
  approval = { artifactId: snapshot.artifactId, revision: snapshot.revision, digest: snapshot.digest };
 }
 const base = draft.kind === "image_edit" || draft.kind === "video_edit" ? draft.base : draft.kind === "lip_sync" ? draft.video : null;
 if (base !== null) {
  const expected = result.type === "shot-still" ? `shot-still/${shotId}/` : `take/${shotId}/`;
  const snapshot = state.artifacts.get(base.artifactId);
  if (!base.artifactId.startsWith(expected) || snapshot === undefined || snapshot.revision !== base.revision || snapshot.digest !== base.digest
   || !studioArtifactCurrency(state, base.artifactId).current) throw new StudioAdmissionHeld("prohibition", "The edit base is not a current result of this shot. Nothing was sent or reserved.");
  if (result.type === "shot-still") {
   const source = await readStudioArtifact(db, { ...address, artifactId: base.artifactId, revision: base.revision });
   if (!source?.revision.inputs?.some((ref) => ref.artifactId === approval.artifactId && ref.revision === approval.revision && ref.digest === approval.digest)) {
    throw new StudioAdmissionHeld("prohibition", "The still edit base was not made from this shot's approved board study. Nothing was sent or reserved.");
   }
  }
 }
 const binding = studioArtifactInputDigest(state, result.artifactId);
 if (!binding.ok) throw new StudioAdmissionHeld("prohibition", "The picture inputs are unavailable. Nothing was sent or reserved.");
 const inputs = [...result.inputs];
 // Lip sync has its own two-input binding; its source take already carries the approved still.
 const refs = draft.kind === "lip_sync" ? [] : [...(base === null ? [] : [{ artifactId: base.artifactId, revision: base.revision, digest: base.digest }]), approval];
 for (const ref of refs) {
  const existing = inputs.find((item) => item.artifactId === ref.artifactId);
  if (existing !== undefined && (existing.revision !== ref.revision || existing.digest !== ref.digest)) throw new StudioAdmissionHeld("prohibition", "The picture inputs changed. Nothing was sent or reserved.");
  if (existing === undefined) inputs.push(ref);
 }
 return { digest: binding.digest, inputs };
}

/**
 * The artifact input digest a job's result is recorded under, from the dependency graph, with the inputs the result names.
 * A storyboard study binds to its shot and picture constraints. The animatic's scratch narration and temporary score (the
 * artifacts `scratch-narration/<line>` and `temp-score`) bind to what the graph says they were made from, so the result
 * stands as current and the next advance does not queue the same source again. The production's voice, score, sound and lip
 * sync results bind the same way. Null for any other result, which is recorded under the request's own digest.
 */
async function graphBinding(db: StateDatabase, address: StudioAddress, operationClass: string, result: StudioMediaResultTarget, unitKind: string, release: StudioGateRelease | null = null, draft?: StudioMediaRequestDraft): Promise<{ readonly digest: string; readonly inputs: readonly ArtifactRef[] } | null> {
 if (operationClass === "board-study") return boardStudyBinding(db, address, result);
 const audio = isProductionAudioResult(operationClass, result, unitKind);
 const lipSync = audio && result.type === "take";
 if (address.productionId !== STUDIO_LIBRARY_PRODUCTION_ID && (result.type === "shot-still" || result.type === "take")) {
  if (draft === undefined) throw new StateConflict("picture job draft is unavailable");
  const picture = await pictureResultBinding(db, address, result, draft, release);
  if (!lipSync) return picture;
 }
 if (!audio && !isAnimaticSource(operationClass, result)) return null;
 const state = lipSync
  ? graphStateOf((await readStudioProductionView(db, address, release)).state)
  : await loadStudioBindingState(db, address);
 const binding = studioArtifactInputDigest(state, result.artifactId);
 if (!binding.ok) throw new StudioAdmissionHeld("prohibition", audio ? "The inputs of this result are unavailable. Nothing was sent or reserved." : "The animatic inputs are unavailable. Nothing was sent or reserved.");
 if (lipSync) {
  const joined = await studioLipSyncBinding(db, address, binding.digest, result);
  if ("refusal" in joined) throw new StudioAdmissionHeld("prohibition", joined.refusal);
  return { digest: joined.digest, inputs: result.inputs };
 }
 if (audio) return { digest: binding.digest, inputs: result.inputs };
 const ids = result.type === "scratch-narration"
  ? ["script", "voice-direction", "cast", ...(state.medium === "audio" ? ["recording-plan"] : [])]
  : ["brief", "constraints", "deliverables", "recording-plan", "directions"];
 const inputs: ArtifactRef[] = [];
 for (const artifactId of ids) {
  const bound = state.artifacts.get(artifactId);
  if (bound === undefined) continue;
  const own = await readStudioArtifact(db, { ...address, artifactId, revision: bound.revision });
  if (own !== null && (own.revision.digest === bound.digest || (state.medium === "audio" && artifactId === "cast"))) {
   inputs.push({ artifactId, revision: own.revision.revision, digest: own.revision.digest });
  }
 }
 return { digest: binding.digest, inputs };
}

/** Every generated sound-only artifact binds the exact plan whose text informed it. */
async function audioMediaPlanInput(db: StateDatabase, address: StudioAddress): Promise<ArtifactRef | null> {
 if (await productionMedium(db, address) !== "audio") return null;
 const plan = await readStudioArtifact(db, { ...address, artifactId: "production-plan" });
 if (plan === null) throw new StudioAdmissionHeld("prohibition", "The sound production plan is unavailable. Nothing was sent or reserved.");
 return { artifactId: "production-plan", revision: plan.revision.revision, digest: plan.revision.digest };
}

function withAudioPlan(inputs: readonly ArtifactRef[], plan: ArtifactRef | null): readonly ArtifactRef[] {
 if (plan === null) return inputs;
 let found = false;
 for (const input of inputs) {
  if (input.artifactId !== "production-plan") continue;
  if (found || input.revision !== plan.revision || input.digest !== plan.digest) {
   throw new StudioAdmissionHeld("prohibition", "The sound production plan changed. Nothing was sent or reserved.");
  }
  found = true;
 }
 return found ? inputs : [...inputs, plan];
}

class StudioStudyAuthorizationMoved extends StateConflict {
 constructor(message: string) { super(message); this.name = "StudioStudyAuthorizationMoved"; }
}

/** The accepted call cannot move between scheduling, admission, and dispatch. */
async function assertStudyAuthorization(reader: Pick<StateTransaction, "get">, address: StudioAddress, auth: StudioStudyAuthorization, includeProduction: boolean): Promise<void> {
 const head = await readStageCallsHead(reader, address, auth.stageId);
 const source = await readStageSourceFence(reader, address, auth.source.series?.id ?? null);
 const { production: actualProduction, ...actual } = source;
 const { production: expectedProduction, ...expected } = auth.source;
 if (studioDigest(head) !== auth.callsHeadDigest || studioDigest(actual) !== studioDigest(expected) || (includeProduction && actualProduction !== expectedProduction)) throw new StudioStudyAuthorizationMoved("study authorization moved");
 const call = stageCallState(await readStageCalls(reader, address, auth.stageId, head), auth.bindingDigest);
 if (call?.call !== "accept" || call.id !== auth.callId) throw new StudioStudyAuthorizationMoved("study acceptance is no longer current");
}

/** A stable quote identity, shared by the prospective planner and the dispatch fence. */
export function studioShotStudyWorkDigest(input: {
 readonly artifactId: string; readonly graphInputDigest: string; readonly draft: StudioMediaRequestDraft;
 readonly technique: string | null; readonly pin: { readonly provider: string; readonly model: string } | null;
 readonly requiredCapabilities: readonly ModelCapability[];
 readonly feedbackId: string | null; readonly replaces: { readonly revision: number; readonly digest: string } | null;
}): string {
 return studioDigest({ format: "shot-list-board-study-v1", ...input });
}

/** A candidate-funded storyboard cannot evade its authorization by omitting the study binding. */
async function assertShotStudyBudgetOrigin(reader: Pick<StateTransaction, "get">, address: StudioAddress, operationClass: OperationClass, budgetId: string | undefined, auth: StudioStudyAuthorization | undefined, phase: "enqueue" | "existing" = "existing"): Promise<void> {
 if (operationClass !== "board-study") return;
 const request = await readStudioStudyRequest(reader, address, "storyboard");
 const requestCallId = request?.trigger.startsWith("call:") ? request.trigger.slice("call:".length) : null;
 const decisionBudget = auth === undefined && budgetId?.startsWith("decision:") ? await readStudioCallBudget(reader, address, budgetId) : null;
 if (auth === undefined && (request?.trigger.startsWith("decision:") || (decisionBudget?.stageId === "storyboard" && decisionBudget.decisionKind === "send_back"))) {
  throw new StudioStudyAuthorizationMoved("the storyboard rejection requires its recorded shot-plan acceptance");
 }
 const budgetCallId = budgetId?.startsWith("stage_call:") ? budgetId.slice("stage_call:".length) : null;
 // A new job must honor its originating call even if its caller omitted the optional binding.
 // A review decision has its own authority, and an existing job can finish at its confirmed price.
 if (phase === "enqueue" && !request?.trigger.startsWith("decision:")) {
  const callId = requestCallId ?? budgetCallId ?? (auth?.stageId === "shot-plan" ? auth.callId : null);
  if (callId !== null && !await studioShotCallExecutorMatches(reader, address, callId, "study")) {
   throw new StudioStudyAuthorizationMoved("the executor changed after this Shot list was accepted");
  }
 }
 for (const callId of new Set([requestCallId, budgetCallId])) {
  if (callId === null) continue;
  if (await readStudioShotAcceptanceForCall(reader, address, callId) !== null && (auth === undefined || auth.stageId !== "shot-plan" || auth.callId !== callId)) {
   throw new StudioStudyAuthorizationMoved("the shot study budget requires its recorded acceptance");
  }
 }
}

async function currentShotStudyWorkDigest(reader: Pick<StateTransaction, "get">, address: StudioAddress, input: {
 readonly artifactId: string; readonly graphInputDigest: string; readonly draft: StudioMediaRequestDraft;
 readonly technique: string | null; readonly pin: { readonly provider: string; readonly model: string } | null;
 readonly requiredCapabilities: readonly ModelCapability[];
}): Promise<string> {
 const shotId = /^board-study\/([A-Za-z0-9][A-Za-z0-9._~-]*)$/.exec(input.artifactId)?.[1];
 if (shotId === undefined) throw new StudioStudyAuthorizationMoved("invalid shot study");
 const pointer = await reader.get<StudioPointer>(studioArtifactPointerPath(address.accountId, address.productionId, input.artifactId));
 if (pointer !== null && (!validateStudioPointer(pointer).valid || pointer.type !== "board-study")) throw new StateConflict("invalid shot study pointer");
 const feedback = await sentFeedback({ db: reader } as unknown as StudioRuntime, address, "storyboard", shotId);
 return studioShotStudyWorkDigest({
  artifactId: input.artifactId, graphInputDigest: input.graphInputDigest, draft: input.draft, feedbackId: feedback?.contentDigest ?? null,
  technique: input.technique, pin: input.pin, requiredCapabilities: input.requiredCapabilities,
  replaces: pointer === null ? null : { revision: pointer.revision, digest: pointer.digest },
 });
}

/** Check the request, the recorded quote and the actual provider input in the same transaction. */
async function assertConfirmedShotStudy(reader: Pick<StateTransaction, "get">, address: StudioAddress, input: {
 readonly auth: StudioStudyAuthorization; readonly artifactId: string; readonly draft: StudioMediaRequestDraft;
 readonly technique: string | null; readonly pin: { readonly provider: string; readonly model: string } | null;
 readonly requiredCapabilities: readonly ModelCapability[];
 readonly graphInputDigest: string | undefined; readonly budgetId: string | undefined;
 readonly logicalStepId: string; readonly inputDigest: string; readonly actionId?: string;
}): Promise<number | null> {
 const stamp = input.auth.request;
 if (stamp !== undefined) {
  const request = await readStudioStudyRequest(reader, address, stamp.stageId);
  const workFence = await readStudioWorkFence(reader, address);
  if ((input.auth.stageId === "shot-plan") !== (stamp.stageId === "storyboard") || request === null || request.state !== "active"
   || request.trigger !== stamp.trigger || request.authorizedEpoch !== stamp.epoch || request.releaseHoldId !== stamp.releaseHoldId
   || request.priceNeeded === true || workFence.state !== "active" || workFence.epoch !== stamp.epoch
   || input.budgetId !== stamp.budgetId || (input.actionId !== undefined && request.lastActionId !== input.actionId)) {
   throw new StudioStudyAuthorizationMoved("study request or its price changed");
  }
 }
 if (input.auth.stageId !== "shot-plan") return null;
 const accepted = await readStudioShotAcceptanceForCall(reader, address, input.auth.callId);
 if (accepted === null) {
  if (input.auth.shotStudy !== undefined) throw new StudioStudyAuthorizationMoved("shot study acceptance is unavailable");
  if (stamp !== undefined) {
   if (input.graphInputDigest === undefined || stamp.workDigest !== await currentShotStudyWorkDigest(reader, address, { ...input, graphInputDigest: input.graphInputDigest })) {
    throw new StudioStudyAuthorizationMoved("study work changed since it was scheduled");
   }
  }
  return null;
 }
 const request = await readStudioStudyRequest(reader, address, "storyboard");
 if (request === null || request.state !== "active" || request.callStageId !== "shot-plan" || request.priceNeeded === true
  || (input.actionId !== undefined && request.lastActionId !== input.actionId)) throw new StudioStudyAuthorizationMoved("shot study request changed");
 const workFence = await readStudioWorkFence(reader, address);
 if (workFence.state !== "active" || workFence.epoch !== request.authorizedEpoch) throw new StudioStudyAuthorizationMoved("shot study work epoch changed");
 const decisionId = request.trigger.startsWith("decision:") ? request.trigger.slice("decision:".length) : null;
 if (decisionId === null) {
  if (request.trigger !== `call:${input.auth.callId}`) throw new StudioStudyAuthorizationMoved("shot study request changed");
 } else {
  const decision = validateReviewDecision(await reader.get<unknown>(studioReviewDecisionPath(address.accountId, address.productionId, decisionId)));
  if (!decision.valid || decision.value.id !== decisionId || decision.value.stage !== "board" || decision.value.decision !== "reject"
   || decision.value.subject.kind !== "production") throw new StudioStudyAuthorizationMoved("storyboard rejection is unavailable");
  const head = await reader.get<StudioReviewHead>(studioReviewHeadPath(address.accountId, address.productionId));
  const version = await readStudioReviewVersion(reader, address, decision.value.version);
  if (head?.current[studioSubjectKey("board", { kind: "production" })] !== decision.value.version
   || version === null || version.state.decisionIds.at(-1) !== decisionId) throw new StudioStudyAuthorizationMoved("storyboard rejection is no longer current");
 }
 if (input.budgetId === undefined || input.graphInputDigest === undefined) throw new StudioStudyAuthorizationMoved("shot study has no confirmed price for this work");
 const budget = await readStudioCallBudget(reader, address, input.budgetId);
 const priced = budget?.items?.find((entry) => entry.stageId === "storyboard" && entry.operationClass === "board-study"
  && entry.subject === input.artifactId && entry.state === "priced");
 if (budget?.ceilingMicros == null || priced === undefined) throw new StudioStudyAuthorizationMoved("shot study was not in the confirmed price");
 const digest = await currentShotStudyWorkDigest(reader, address, { ...input, graphInputDigest: input.graphInputDigest });
 if (stamp !== undefined && stamp.workDigest !== digest) throw new StudioStudyAuthorizationMoved("study work changed since it was scheduled");
 if (request.priceWake !== undefined) {
  const wake = request.priceWake;
  const job = wake.jobs.find((item) => item.logicalStepId === input.logicalStepId && item.inputDigest === input.inputDigest);
  if (wake.epoch !== request.authorizedEpoch || wake.budgetId !== input.budgetId || budget.stageId !== "storyboard"
   || budget.decisionKind !== "make_again" || budget.round !== request.trigger || budget.authorizedEpoch !== wake.epoch
   || job?.workDigest !== digest) throw new StudioStudyAuthorizationMoved("shot study has no confirmed price for this work");
 } else if (decisionId !== null) {
  const decisionBudget = await studioDecisionBudgetId(reader, address, decisionId);
  if (decisionBudget !== input.budgetId || budget.stageId !== "storyboard" || budget.decisionKind !== "send_back"
   || !validStudioPricedBoardStudies(budget.boardStudies)
   || !budget.boardStudies.some((item) => item.artifactId === input.artifactId && item.workDigest === digest)) {
   throw new StudioStudyAuthorizationMoved("storyboard replacement was not in the confirmed rejection price");
  }
 } else {
  const quote = accepted.studies.find((item) => item.artifactId === input.artifactId);
  if (input.budgetId !== studioCallBudgetId("stage_call", input.auth.callId) || !accepted.studiesReady || accepted.ceilingMicros === null
   || quote === undefined || input.auth.shotStudy?.candidateId !== accepted.candidateId || input.auth.shotStudy.workDigest !== quote.workDigest
   || digest !== quote.workDigest) throw new StudioStudyAuthorizationMoved("shot study changed since its price was confirmed");
  if (accepted.slots === undefined) return null;
  const slot = accepted.slots.find((item) => item.kind === "study" && item.stageId === "storyboard"
   && item.artifactId === input.artifactId && item.workDigest === quote.workDigest);
  if (slot === undefined) throw new StudioStudyAuthorizationMoved("shot study has no confirmed slot");
  return slot.maximumMicros;
 }
 if (typeof priced.maximumMicros !== "number" || !Number.isSafeInteger(priced.maximumMicros) || priced.maximumMicros < 0
  || priced.quantity !== 1 || priced.attempts !== 1) throw new StudioStudyAuthorizationMoved("shot study has no confirmed price for this work");
 return priced.maximumMicros;
}

function payloadOf(action: Action | null, address: StudioAddress): StudioMediaActionPayload {
 if (action === null || action.productionId !== address.productionId || action.kind !== STUDIO_MEDIA_ACTION_KIND) throw new StateConflict("action is not a media job at this address");
 const payload = action.payload as unknown as StudioMediaActionPayload;
 if (!payload || payload.format !== STUDIO_MEDIA_ACTION_FORMAT) throw new StateConflict("invalid media action payload");
 return payload;
}

async function assertPriorResult(db: StateDatabase, address: StudioAddress, logicalStepId: string, inputDigest: string, result: StudioMediaResultTarget, outcome: StudioMediaOutcome): Promise<void> {
 if (outcome.outcome !== "result" || outcome.artifactId !== result.artifactId) throw new StateConflict("a resumed media result must name a recorded result");
 const operation = await db.get<ProviderOperation>(hostedOperationPath(address.accountId, outcome.operationId));
 if (operation === null || operation.productionId !== address.productionId || operation.logicalStepId !== logicalStepId || !["result_ready", "settled"].includes(operation.state) || operation.resultDigest !== outcome.digest || operation.provider !== outcome.provider || operation.model !== outcome.model) throw new StateConflict("prior media operation does not match this job");
 const sourceAction = await db.get<Action>(hostedActionPath(address.accountId, operation.parentActionId));
 const source = payloadOf(sourceAction, address);
 if (source.inputDigest !== inputDigest || sourceAction?.status !== "succeeded" || studioDigest(sourceAction.result) !== studioDigest(outcome)) throw new StateConflict("prior media action does not match this job");
 const artifact = await readStudioArtifact(db, { ...address, artifactId: outcome.artifactId });
 if (artifact === null || artifact.pointer.revision !== outcome.revision || artifact.pointer.digest !== outcome.digest || artifact.revision.operationId !== outcome.operationId) throw new StateConflict("prior media artifact is not current");
 const allowed = await db.transaction(async (tx) => {
  const owned = await tx.get<OwnedArtifact>(hostedArtifactPath(address.accountId, outcome.digest));
  return owned !== null && owned.mediaType === outcome.mediaType && await hasArtifactProductionGrant(tx, address.accountId, outcome.digest, address.productionId);
 });
 if (!allowed) throw new StateConflict("prior media artifact is not granted to this address");
}


/** A held listening source is retried only when every recorded operation is known not to have been sent. */
async function isUnsentListeningHold(db: StateDatabase, address: StudioAddress, action: Action): Promise<boolean> {
 const outcome = action.status === "succeeded" ? action.result as unknown as StudioMediaOutcome | null : null;
 const payload = action.payload as unknown as StudioMediaActionPayload;
 if (payload.listeningAuthorization === undefined || outcome?.outcome !== "held" || outcome.reason !== "route_unavailable") return false;
 const index = await db.get<ActionOperationIndex>(hostedActionOperationIndexPath(address.accountId, action.id));
 if (index === null) {
  const operation = await db.get<ProviderOperation>(hostedOperationPath(address.accountId, await currentHostedOperationId(db, address.accountId, address.productionId, payload.logicalStepId)));
  return operation === null;
 }
 const membership = await prepareActionOperationMembership(db, address.accountId, address.productionId, action.id);
 if (membership.operationIds.length === 0) {
  const operation = await db.get<ProviderOperation>(hostedOperationPath(address.accountId, await currentHostedOperationId(db, address.accountId, address.productionId, payload.logicalStepId)));
  if (operation !== null) return false;
 }
 for (const id of membership.operationIds) {
  const operation = await db.get<ProviderOperation>(hostedOperationPath(address.accountId, id));
  if (!operation || operation.parentActionId !== action.id || operation.state !== "not_submitted" || operation.dispatchConsumed === true) return false;
 }
 return true;
}

/** Keep old attempts immutable, advancing only past holds proven unsent. */
async function afterUnsentHolds(db: StateDatabase, address: StudioAddress, value: StudioMediaJobInput): Promise<{ readonly value: StudioMediaJobInput; readonly priceHolds: readonly { readonly action: Action; readonly logicalStepId: string }[] }> {
 const priceHolds: { action: Action; logicalStepId: string }[] = [];
 const maxScannedAttempts = value.listeningAuthorization === undefined ? Number.MAX_SAFE_INTEGER : STUDIO_LISTENING_MAX_ATTEMPTS;
 for (let offset = 0; offset < maxScannedAttempts && Number.isSafeInteger(value.attempt + offset); offset++) {
  const attempt = value.attempt + offset;
  const held = await db.get<Action>(hostedActionPath(address.accountId, mediaStep(address, { ...value, attempt }).actionId));
  const outcome = held?.status === "succeeded" ? held.result as unknown as StudioMediaOutcome | null : null;
  const approvalHold = isAnimaticSource(value.operationClass, value.result) && outcome?.outcome === "held" && outcome.reason === "prohibition" && (outcome.detail === STUDIO_GREENLIGHT_HELD_DETAIL || (value.listeningAuthorization !== undefined && outcome.detail === STUDIO_LISTENING_ACCEPTANCE_HELD_DETAIL));
  const step = mediaStep(address, { ...value, attempt });
  const heldPayload = held?.payload;
  const fence = outcome?.outcome === "held" && outcome.reason === "spend_refused" ? await readStudioWorkFence(db, address) : null;
  const oldPriceHold = held !== null && fence?.state === "active" && outcome?.outcome === "held" && outcome.reason === "spend_refused"
   && held.id === step.actionId && held.productionId === address.productionId && held.kind === STUDIO_MEDIA_ACTION_KIND
   && heldPayload !== null && typeof heldPayload === "object" && !Array.isArray(heldPayload) && heldPayload.logicalStepId === step.logicalStepId
   && (held.authorizedEpoch ?? null) !== fence.epoch && await studioPriceHoldIsUnsent(db, address, held, step.logicalStepId);
  if (oldPriceHold) priceHolds.push({ action: held!, logicalStepId: step.logicalStepId });
  if (held === null || (!approvalHold && !oldPriceHold && !await isUnsentListeningHold(db, address, held))) return { value: attempt === value.attempt ? value : { ...value, attempt }, priceHolds };
 }
 if (value.listeningAuthorization !== undefined) throw new StudioListeningAttemptsExhausted();
 throw new StateConflict("media step attempts are exhausted");
}

/** Everything an enqueue of this job binds. Reads only, so a Resume preview can name jobs before anything is written. */
async function planStudioMediaJob(db: StateDatabase, address: StudioAddress, value: StudioMediaJobInput, release: StudioGateRelease | null = null): Promise<{
 readonly logicalStepId: string;
 readonly boardBinding: { readonly digest: string; readonly inputs: readonly ArtifactRef[] } | null;
 readonly normalized: StudioMediaJobInput & { readonly requiredCapabilities: readonly ModelCapability[] };
 readonly result: StudioMediaResultTarget;
 readonly inputDigest: string;
 readonly actionId: string;
 readonly priceHolds: readonly { readonly action: Action; readonly logicalStepId: string }[];
}> {
 const advanced = isAnimaticSource(value.operationClass, value.result) || value.studyAuthorization !== undefined ? await afterUnsentHolds(db, address, value) : { value, priceHolds: [] };
 value = advanced.value;
 const { logicalStepId, actionId } = mediaStep(address, value);
 if (Buffer.byteLength(logicalStepId, "utf8") > 500) throw new StateConflict("media logical step id exceeds the operation store limit");
 const audioPlan = await audioMediaPlanInput(db, address);
 if (audioPlan !== null && !value.result.inputs.some((input) => input.artifactId === "production-plan")) {
  throw new StudioAdmissionHeld("prohibition", "The sound production plan is not bound to this job. Nothing was sent or reserved.");
 }
 withAudioPlan(value.result.inputs, audioPlan);
 const graph = await graphBinding(db, address, value.operationClass, value.result, value.unit.kind, release, value.draft);
 const boardBinding = graph === null ? null : { ...graph, inputs: withAudioPlan(graph.inputs, audioPlan) };
 if (value.plannedInputDigest !== undefined && boardBinding !== null && boardBinding.digest !== value.plannedInputDigest) throw new StudioAdmissionHeld("prohibition", "The animatic's inputs changed since this source was planned. Nothing was sent or reserved.");
 const { plannedInputDigest: _planned, ...unplanned } = value;
 const normalized = { ...unplanned, requiredCapabilities: value.requiredCapabilities ?? [] };
 const { priorOutcome: _priorOutcome, studyAuthorization, requiresGreenlight: _requiresGreenlight, listeningAuthorization: _listeningAuthorization, ...bindingInput } = normalized;
 const stableAuthorization = studyAuthorization === undefined ? {} : { studyAuthorization: { stageId: studyAuthorization.stageId, callId: studyAuthorization.callId, bindingDigest: studyAuthorization.bindingDigest, callsHeadDigest: studyAuthorization.callsHeadDigest } };
 const inputDigest = studioDigest({ ...bindingInput, ...stableAuthorization, ...(boardBinding === null ? {} : { artifactInputDigest: boardBinding.digest }), ...(audioPlan === null ? {} : { audioPlan }) });
 const result = { ...value.result, artifactId: studioMediaResultArtifactId(value.scope, value.result.artifactId), inputs: withAudioPlan(boardBinding?.inputs ?? value.result.inputs, audioPlan) };
 return { logicalStepId, boardBinding, normalized, result, inputDigest, actionId, priceHolds: advanced.priceHolds };
}

/**
 * The outstanding actions that block an enqueue or a plan. A held follow-on is exempt: a pending action stamped with a hold id
 * as both its authorization and its release, from any hold, with no lease, no payment, no study or renderer source and no agent
 * binding. It carries no authority until a Resume names it. An action the applied release names will run, so it is not held and
 * keeps blocking until it has run. A stale caller (expectedWorkEpoch names another epoch) and an inactive fence exempt nothing.
 * A preview (paused fence) applies the same stored shape, and treats a free instrument gate as named, because the Resume it
 * previews names every such gate. Ordinary pending actions always block.
 */
export async function blockingStudioActions(db: StateDatabase, address: StudioAddress, outstanding: readonly Action[], expectedWorkEpoch: string | null | undefined, preview = false): Promise<readonly Action[]> {
 if (!outstanding.some((action) => action.releaseHoldId !== undefined)) return outstanding;
 const fence = await readStudioWorkFence(db, address);
 if (preview && fence.state !== "active") return outstanding.filter((action) => !isHeldFollowOn(action) || namedByPreview(action));
 if (fence.state !== "active" || fence.epoch === null || (expectedWorkEpoch !== undefined && expectedWorkEpoch !== fence.epoch)) return outstanding;
 const release = await readStudioReviewedRelease(db, address, fence.epoch);
 return outstanding.filter((action) => !isHeldFollowOn(action) || (release?.instrumentGates.some((gate) => gate.actionId === action.id) ?? false));
}

function isHeldFollowOn(action: Action): boolean {
 if (typeof action.authorizedEpoch !== "string" || action.releaseHoldId !== action.authorizedEpoch) return false;
 if (action.status !== "pending" || action.owner !== null || action.claimId !== null || action.paid !== false) return false;
 if (action.studioStudySource !== undefined || action.studioRendererSource !== undefined) return false;
 return action.studioWorkId === undefined && action.studioWorkHandoff === undefined;
}

/** A free instrument gate is named by every Resume that lists it, so a preview treats it as the release it previews would name it. */
function namedByPreview(action: Action): boolean {
 const payload = action.payload as { readonly authority?: unknown; readonly cost?: unknown } | null;
 return payload !== null && typeof payload === "object" && payload.authority === "instrument" && payload.cost === "free";
}

/** The action identity an enqueue of this job would carry. Reads only. */
export async function studioMediaJobIdentity(db: StateDatabase, address: StudioAddress, input: StudioMediaJobInput): Promise<{ readonly actionId: string; readonly logicalStepId: string; readonly inputDigest: string }> {
 const checked = jobSchema.safeParse(input);
 if (!checked.success) throw new StateConflict("invalid media job request");
 const planned = await planStudioMediaJob(db, address, checked.data as StudioMediaJobInput);
 return { actionId: planned.actionId, logicalStepId: planned.logicalStepId, inputDigest: planned.inputDigest };
}
/** Enqueue one idempotent logical step, with its discovery entry in the same transaction. */
export async function enqueueStudioMediaJob(db: StateDatabase, address: StudioAddress, input: StudioMediaJobInput, options: StudioMediaEnqueueOptions = {}): Promise<{ readonly actionId: string; readonly payload: StudioMediaActionPayload }> {
 const checked = jobSchema.safeParse(input);
 if (!checked.success) throw new StateConflict("invalid media job request");
 const value = checked.data as StudioMediaJobInput;
 const definition = OPERATION_CLASSES[value.operationClass];
 if (value.operationClass === "shot-video" || !definition.serviceCapabilities.includes(value.draft.kind as ServiceCapability)) throw new StateConflict("operation class does not match a media job");
 assertTechniqueImage(value, false);
 if (value.requiredCapabilities?.some((capability) => capability === "textToVideo" || capability === "textTo3d")) throw new StateConflict("a media job cannot require generation from words alone");
 if (studioDocumentValidator(value.result.type) !== undefined) throw new StateConflict("a media job cannot write a document");
 if ((value.operationClass === "board-study") !== (value.result.type === "board-study")) throw new StateConflict("a storyboard study requires its own operation class");
 if (value.studyAuthorization !== undefined && !((value.operationClass === "board-study" && value.studyAuthorization.stageId === "shot-plan") || (value.operationClass === "poc-study" && value.studyAuthorization.stageId === "directions"))) throw new StateConflict("study authorization does not match this job");
 if (value.requiresGreenlight === true && !isAnimaticSource(value.operationClass, value.result)) throw new StateConflict("a greenlight requirement does not match this job");
 const production = await db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
 const library = isStudioLibrary(production);
 if (production === null || (!library && !isStudioState(production.state)) || production.status !== "active") throw new StateConflict("media job address is not an active studio production or library");
 if (library) throw new StateConflict("library media job is not permitted without a verified asset generation request");
 if (value.stationId === null || value.scope !== null) throw new StateConflict("media job is not permitted at this address");
 const medium = await productionMedium(db, address);
 const listeningSource = medium === "audio" && isAnimaticSource(value.operationClass, value.result);
 if (value.stationId !== owningStation(value.operationClass, value.stationId, medium)) throw new StateConflict("media job station does not own its class");
 if (listeningSource && (value.requiresGreenlight !== true || value.listeningAuthorization === undefined)) throw new StateConflict("a listening source requires its recorded approvals");
 if (!listeningSource && value.listeningAuthorization !== undefined) throw new StateConflict("listening authorization does not match this job");
 // The fence is read before anything it fences: the greenlight and the plan are read after it, so a decision or an artifact committed after this read moves the fence the transaction compares, and one committed before it is seen by them.
 const fence = await studioCommitFence(db, address);
 if (value.requiresGreenlight === true) await assertAnimaticSpendStillAuthorized(db, address, options.release ?? null);
 if (value.listeningAuthorization !== undefined) await assertStudioListeningAuthorization(db, address, options.release, value.listeningAuthorization);
 // The shared planner advances past proven-unsent greenlight holds for both pricing and enqueue.
 const planned = await planStudioMediaJob(db, address, value, options.release ?? null);
 const { logicalStepId, boardBinding, normalized, result, inputDigest, actionId } = planned;
 if ((options.releaseHoldId === undefined) !== (options.studioStudySource === undefined)) throw new StateConflict("media release provenance is incomplete");
 if (options.studioStudySource !== undefined && (options.studioStudySource.logicalStepId !== logicalStepId || options.studioStudySource.inputDigest !== inputDigest
  || (options.studioStudySource.stageId === "storyboard") !== (value.operationClass === "board-study"))) throw new StateConflict("study source does not name this job");
 const clock = options.clock ?? Date.now;
 // The confirmed price may be explicit, inherited from the study's call, or the standing greenlight's re-price.
 const spendBudgetId = options.spendBudgetId ?? (value.studyAuthorization !== undefined ? studioCallBudgetId("stage_call", value.studyAuthorization.callId)
  : value.requiresGreenlight === true ? await animaticGreenlightBudgetId(db, address, options.release ?? null) : undefined);
 const existingJob = async (observed: Action): Promise<{ readonly actionId: string; readonly payload: StudioMediaActionPayload }> => {
  const original = payloadOf(observed, address);
  const replan = options.replanAudioPriceHold === true && options.guard !== undefined && ["final-voice", "score", "sound-effect"].includes(value.operationClass);
  if (options.replanAudioPriceHold === true && !replan) throw new StateConflict("audio replan requires its request guard");
  const changed = original.inputDigest !== inputDigest;
  if (original.logicalStepId !== logicalStepId || (changed && !replan)) throw new StateConflict("media logical step was already queued with different input");
  if (options.studioStudySource !== undefined && JSON.stringify(observed.studioStudySource) !== JSON.stringify(options.studioStudySource)) throw new StateConflict("media study source changed");
  const outcome = observed.result;
  if (observed.status !== "succeeded" || outcome === null || typeof outcome !== "object" || Array.isArray(outcome)
   || outcome.outcome !== "held" || (outcome.reason !== "spend_refused" && outcome.reason !== "credential_unavailable") || spendBudgetId === undefined
   || spendBudgetId === observed.spendBudgetId || !studioSpendNeedsConfirmedPrice(address, value.operationClass)) {
   if (changed) throw new StateConflict("media logical step was already queued with different input");
   return { actionId, payload: original };
  }

  // A study's source snapshot includes the production revision, which enqueue and finish themselves move. Everything else,
  // including the original source and the greenlight/listening requirements, remains part of the action being re-armed.
  const comparable = (payload: StudioMediaActionPayload): unknown => {
   if (replan) {
    const { draft: _draft, inputDigest: _inputDigest, ...unchanged } = payload;
    return unchanged;
   }
   if (payload.studyAuthorization === undefined) return payload;
   const { production: _production, ...source } = payload.studyAuthorization.source;
   const { request: _request, ...authorization } = payload.studyAuthorization;
   return { ...payload, studyAuthorization: { ...authorization, source } };
  };
  const requested: StudioMediaActionPayload = { format: STUDIO_MEDIA_ACTION_FORMAT, ...normalized, result, logicalStepId, expectedOrdinal: original.expectedOrdinal, inputDigest, ...(boardBinding === null ? {} : { artifactInputDigest: boardBinding.digest }) };
  if (studioDigest(comparable(original)) !== studioDigest(comparable(requested))) throw new StateConflict("media logical step was already queued with different input");
  if (original.studyAuthorization !== undefined && options.guard === undefined) throw new StateConflict("study request guard is required to re-arm a price hold");
  if (observed.releaseHoldId !== options.releaseHoldId || studioDigest(observed.studioStudySource ?? null) !== studioDigest(options.studioStudySource ?? null)) throw new StateConflict("media release source changed");

  const indexPath = hostedActionOperationIndexPath(address.accountId, actionId);
  const index = await db.get<ActionOperationIndex>(indexPath);
  const membership = index === null ? null : await prepareActionOperationMembership(db, address.accountId, address.productionId, actionId);
  const outstanding = await outstandingStudioActions(db, address);
  const blocking = await blockingStudioActions(db, address, outstanding.filter((action) => action.id !== actionId), options.expectedWorkEpoch);
  if (blocking.length > 0) throw listeningSource ? new StudioMediaSlotBusy() : new StateConflict("an action is outstanding for this production");

  return db.transaction(async (tx) => {
   const currentProduction = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
   const action = await tx.get<Action>(hostedActionPath(address.accountId, actionId));
   if (currentProduction === null || currentProduction.revision !== production.revision || currentProduction.status !== "active" || !isStudioState(currentProduction.state)) throw new StateConflict("media production moved before re-arm");
   const payload = payloadOf(action, address);
   if (action === null || action.id !== actionId || studioDigest(action) !== studioDigest(observed)) throw new StateConflict("media price hold moved before re-arm");
   if (action.paid !== false || action.studioWorkId !== undefined || action.studioWorkHandoff !== undefined || action.studioRendererSource !== undefined
    || action.releaseHoldId !== options.releaseHoldId || studioDigest(action.studioStudySource ?? null) !== studioDigest(options.studioStudySource ?? null)) throw new StateConflict("media release source changed");
   const workFence = await assertStudioWorkActive(tx, address, options.expectedWorkEpoch);
   if (!await studioActionAdmitted(tx, address, action!, workFence.epoch)) throw new StateConflict("media action is not authorized in this epoch");
   const currentFence = await studioCommitFence(tx, address);
   if (currentFence.artifacts !== fence.artifacts || currentFence.reviewSequence !== fence.reviewSequence) throw new StateConflict("media inputs moved before re-arm");
   await assertShotStudyBudgetOrigin(tx, address, value.operationClass, spendBudgetId, value.studyAuthorization, "enqueue");
   if (payload.studyAuthorization !== undefined) await assertStudyAuthorization(tx, address, payload.studyAuthorization, false);
   if (value.studyAuthorization !== undefined) await assertStudyAuthorization(tx, address, value.studyAuthorization, true);
   if (value.studyAuthorization !== undefined) await assertConfirmedShotStudy(tx, address, {
    auth: value.studyAuthorization, artifactId: result.artifactId, draft: value.draft, graphInputDigest: boardBinding?.digest,
    technique: value.technique, pin: value.pin, requiredCapabilities: value.requiredCapabilities ?? [],
    budgetId: spendBudgetId, logicalStepId, inputDigest,
   });
   if (payload.listeningAuthorization !== undefined) await assertStudioListeningCallsCurrent(tx, address, payload.listeningAuthorization);
   const budget = await readStudioCallBudget(tx, address, spendBudgetId);
   if (budget === null || budget.ceilingMicros === null || budget.ceilingMicros <= budget.committedMicros || !studioBudgetAllows(budget, address, payload.operationClass)) {
    throw new StudioAdmissionHeld("spend_refused", STUDIO_CONFIRMED_PRICE_REQUIRED);
   }

   // Membership pages are prepared outside the transaction and their head is checked here. Also read the step's current
   // operation even when the index is absent or empty, so an unindexed or another action's operation cannot be overlooked.
   if (membership === null) {
    if (await tx.get(indexPath) !== null) throw new StateConflict("media operation membership moved before re-arm");
   } else {
    const head = await verifyPreparedActionOperationMembershipInTransaction(tx, address.accountId, membership);
    if (head.stateCounts.not_submitted !== head.count) throw new StateConflict("media operation may have been submitted");
   }
   const operationId = await currentHostedOperationId(tx, address.accountId, address.productionId, logicalStepId);
   const currentOperation = await tx.get<ProviderOperation>(hostedOperationPath(address.accountId, operationId));
   const ids = membership?.operationIds ?? [];
   if ((currentOperation === null) !== (ids.length === 0) || (currentOperation !== null && !ids.includes(operationId))) throw new StateConflict("media operation membership is incomplete");
   for (let ordinal = 0; ordinal < ids.length; ordinal++) {
    const id = ids[ordinal]!;
    const operation = id === operationId ? currentOperation : await tx.get<ProviderOperation>(hostedOperationPath(address.accountId, id));
    if (operation === null || operation.id !== id || operation.productionId !== address.productionId || operation.parentActionId !== actionId
     || operation.logicalStepId !== logicalStepId || (operation.operationClass !== undefined && operation.operationClass !== payload.operationClass)
     || operation.indexOrdinal !== ordinal || expectedHostedOperationId(operation) !== id
     || operation.inputBindingDigest !== operation.requestDigest || operation.providerJobId !== null || operation.acknowledgementDigest !== null || operation.resultDigest !== null
     || operation.state !== "not_submitted" || !(operation.dispatchConsumed === false || (operation.dispatchConsumed === undefined && operation.dispatchNonce === null))) {
     throw new StateConflict("media operation may have been submitted");
    }
   }
   const expectedOrdinal = await nextStudioAdmissionOrdinal(tx, address.accountId, { productionId: address.productionId, logicalStepId, inputBindingDigest: inputDigest });
   if (!Number.isSafeInteger(payload.expectedOrdinal) || payload.expectedOrdinal < 0 || (currentOperation === null
    ? payload.expectedOrdinal !== expectedOrdinal
    : payload.expectedOrdinal !== (currentOperation.admissionOrdinal ?? 0) && payload.expectedOrdinal !== expectedOrdinal)) throw new StateConflict("media admission ordinal moved before re-arm");
   const writeRequest = options.guard === undefined ? undefined : await options.guard(tx, actionId);
   const now = clock();
   const markOpen = await prepareStudioOpenWork(tx, address, now);
   const nextPayload = replan || requested.studyAuthorization?.request !== undefined ? { ...requested, expectedOrdinal } : expectedOrdinal === payload.expectedOrdinal ? payload : { ...payload, expectedOrdinal };
   const { workEpoch: _workEpoch, ...withoutLease } = action!;
   const nextAction: Action = { ...withoutLease, status: "pending", owner: null, claimId: null, expiresAtMs: null, result: null, spendBudgetId, payload: asJson(nextPayload), updatedAtMs: now };
   const nextProduction: Production = { ...currentProduction, revision: currentProduction.revision + 1, updatedAtMs: now };
   if (!Number.isSafeInteger(nextProduction.revision)) throw new StateConflict("production revision overflow");
   assertStateMutationBudget([nextProduction, nextAction, ...markOpen.documents]);
   tx.set(hostedProductionPath(address.accountId, address.productionId), nextProduction);
   tx.set(hostedActionPath(address.accountId, actionId), nextAction);
   markOpen();
   if (typeof writeRequest === "function") writeRequest();
   return { actionId, payload: nextPayload };
  });
 };
 const existing = await db.get<Action>(hostedActionPath(address.accountId, actionId));
 if (existing !== null) return existingJob(existing);
 const existingResult = await readStudioArtifact(db, { ...address, artifactId: result.artifactId });
 if (existingResult !== null && existingResult.pointer.type !== result.type) throw new StateConflict("media result artifact is already a different type");
 try { await assertInputs(db, address, value.draft); }
 catch (error) {
  if (error instanceof StateConflict && (value.draft.kind === "image_edit" || value.draft.kind === "video_edit")) throw new StudioAdmissionHeld("prohibition", EDIT_DETAIL);
  throw error;
 }
 if (value.priorOutcome !== undefined) await assertPriorResult(db, address, logicalStepId, inputDigest, result, value.priorOutcome);
 const outstanding = await outstandingStudioActions(db, address);
 const sameAction = outstanding.find((action) => action.id === actionId);
 if (sameAction !== undefined) {
  const stored = payloadOf(sameAction, address);
  if (stored.inputDigest !== inputDigest || stored.logicalStepId !== logicalStepId) throw new StateConflict("media logical step was already queued with different input");
  return { actionId, payload: stored };
 }
 const blocking = await blockingStudioActions(db, address, outstanding, options.expectedWorkEpoch);
 if (blocking.length > 0) throw listeningSource ? new StudioMediaSlotBusy() : new StateConflict("an action is outstanding for this production");
 const expectedOrdinal = await nextStudioAdmissionOrdinal(db, address.accountId, { productionId: address.productionId, logicalStepId, inputBindingDigest: inputDigest });
 const payload: StudioMediaActionPayload = { format: STUDIO_MEDIA_ACTION_FORMAT, ...normalized, result, logicalStepId, expectedOrdinal, inputDigest, ...(boardBinding === null ? {} : { artifactInputDigest: boardBinding.digest }) };
 // New work is queued only under a finite price.
 if (studioSpendNeedsConfirmedPrice(address, value.operationClass)) {
  // Held here as well as at admission: nothing is queued on a budget that limits nothing.
  const finite = spendBudgetId === undefined ? null : await readStudioFiniteCallBudgetId(db, address, spendBudgetId);
  if (finite === null) throw new StudioAdmissionHeld("spend_refused", STUDIO_CONFIRMED_PRICE_REQUIRED);
 }
 const repository = new ProductionRepository(db, address.accountId, { clock, maxClockSkewMs: 0 });
 try {
  await repository.enqueue({
   productionId: address.productionId, expectedRevision: production.revision, nextStatus: "active", nextState: production.state,
   ...(options.expectedWorkEpoch === undefined ? {} : { expectedWorkEpoch: options.expectedWorkEpoch }),
   action: {
    id: actionId, kind: STUDIO_MEDIA_ACTION_KIND, paid: false, payload: asJson(payload),
    ...(options.releaseHoldId === undefined ? {} : { releaseHoldId: options.releaseHoldId }),
    ...(options.studioStudySource === undefined ? {} : { studioStudySource: options.studioStudySource }),
    ...(spendBudgetId === undefined ? {} : { spendBudgetId }),
   },
   guard: async (tx) => {
    const current = await studioCommitFence(tx, address);
    if (current.artifacts !== fence.artifacts || current.reviewSequence !== fence.reviewSequence) throw new StateConflict("media inputs moved before enqueue");
    for (const prior of planned.priceHolds) {
     const action = await tx.get<Action>(hostedActionPath(address.accountId, prior.action.id));
     if (action === null || studioDigest(action) !== studioDigest(prior.action) || !await studioPriceHoldIsUnsent(tx, address, action, prior.logicalStepId)) {
      throw new StateConflict("previous media price hold may have been submitted");
     }
    }
    if (value.studyAuthorization !== undefined) await assertStudyAuthorization(tx, address, value.studyAuthorization, true);
    await assertShotStudyBudgetOrigin(tx, address, value.operationClass, spendBudgetId, value.studyAuthorization, "enqueue");
    if (value.studyAuthorization !== undefined) await assertConfirmedShotStudy(tx, address, {
     auth: value.studyAuthorization, artifactId: result.artifactId, draft: value.draft, graphInputDigest: boardBinding?.digest,
     technique: value.technique, pin: value.pin, requiredCapabilities: value.requiredCapabilities ?? [],
     budgetId: spendBudgetId, logicalStepId, inputDigest,
    });
    if (value.listeningAuthorization !== undefined) await assertStudioListeningCallsCurrent(tx, address, value.listeningAuthorization);
    const writeRequest = options.guard === undefined ? undefined : await options.guard(tx, actionId);
    const markOpen = await prepareStudioOpenWork(tx, address, clock());
    markOpen();
    if (typeof writeRequest === "function") writeRequest();
   }
  });
 } catch (error) {
  const concurrent = await db.get<Action>(hostedActionPath(address.accountId, actionId));
  if (concurrent === null) {
   if (listeningSource && error instanceof StateConflict && (await blockingStudioActions(db, address, await outstandingStudioActions(db, address), options.expectedWorkEpoch)).length > 0) throw new StudioMediaSlotBusy();
   throw error;
  }
  const stored = payloadOf(concurrent, address);
  if (stored.logicalStepId !== logicalStepId || stored.inputDigest !== inputDigest) throw error;
  return existingJob(concurrent);
 }
 return { actionId, payload };
}

export interface StudioAssetMediaEnqueueOptions extends StudioMediaEnqueueOptions {
 /** The authenticated server's owner and standing check, re-run inside the enqueue transaction. */
 readonly ownerFence: StudioAssetGenerationOwnerFence;
 /**
  * Records that commit with the request. Its reads run in the enqueue transaction once the request is prepared, before the
  * transaction's first write, and it returns the writes, which run after the request, its slot and its action are created.
  */
 readonly alongside?: (tx: StateTransaction, created: { readonly requestId: string; readonly actionId: string }) => Promise<() => void>;
}

function assetMediaPayload(request: StudioAssetGenerationRequest): StudioMediaActionPayload {
 return {
  format: STUDIO_MEDIA_ACTION_FORMAT, assetGenerationRequestId: request.requestId, assetRef: request.assetRef,
  operationClass: "still-edit", unit: { kind: "asset", id: request.requestId }, stationId: null,
  scope: { kind: "project", id: request.assetRef.projectId }, draft: request.content.draft, technique: "edit-by-note",
  pin: request.content.pin, requiredCapabilities: request.content.requiredCapabilities, attempt: request.attempt,
  result: { artifactId: request.resultArtifactId, type: "shot-still", ...request.content.result },
  logicalStepId: request.logicalStepId, expectedOrdinal: 0, inputDigest: request.inputDigest,
 };
}

/** Issue the real project/version request and enqueue its bound library action in the same transaction. */
export async function enqueueStudioAssetGeneration(db: StateDatabase, accountId: string, input: Omit<StudioAssetGenerationRequestInput, "nowMs">, options: StudioAssetMediaEnqueueOptions): Promise<{ readonly actionId: string; readonly requestId: string; readonly payload: StudioMediaActionPayload }> {
 const clock = options.clock ?? Date.now;
 const requestInput: StudioAssetGenerationRequestInput = { ...input, nowMs: clock() };
 const prepare = () => db.transaction(async (tx) => {
  const prepared = await prepareStudioAssetGenerationRequestInTransaction(tx, accountId, requestInput, options.ownerFence);
  return { request: prepared.request, created: prepared.created };
 });
 const replay = async (request: StudioAssetGenerationRequest, expected: StudioMediaActionPayload) => {
  const action = await db.get<Action>(hostedActionPath(accountId, request.actionId));
  const stored = payloadOf(action, { accountId, productionId: STUDIO_LIBRARY_PRODUCTION_ID });
  if (!Number.isSafeInteger(stored.expectedOrdinal) || stored.expectedOrdinal < 0 || studioDigest(asJson({ ...stored, expectedOrdinal: 0 })) !== studioDigest(asJson(expected))) throw new StateConflict("asset request action is unavailable or changed");
  if (request.status === "active" && (action!.status === "pending" || action!.status === "running")) await db.transaction((tx) => assertStudioAssetGenerationRequestCurrent(tx, accountId, request.requestId));
  return { actionId: request.actionId, requestId: request.requestId, payload: stored };
 };
 const prepared = await prepare();
 const request = prepared.request;
 const payload = assetMediaPayload(request);
 if (!prepared.created) return replay(request, payload);
 const address = { accountId, productionId: STUDIO_LIBRARY_PRODUCTION_ID };
 const production = await db.get<Production>(hostedProductionPath(accountId, address.productionId));
 if (!isStudioLibrary(production) || production?.status !== "active") throw new StateConflict("asset generation library is unavailable");
 await assertInputs(db, address, payload.draft);
 if (await readStudioArtifact(db, { ...address, artifactId: payload.result.artifactId }) !== null) throw new StateConflict("asset generation result already exists");
 const fence = await studioCommitFence(db, address);
 if ((await outstandingStudioActions(db, address)).length > 0) throw new StateConflict("an action is outstanding for this production");
 if (await nextStudioAdmissionOrdinal(db, accountId, { productionId: address.productionId, logicalStepId: request.logicalStepId, inputBindingDigest: request.inputDigest }) !== 0) throw new StateConflict("asset generation operation already exists");
 try {
  await new ProductionRepository(db, accountId, { clock, maxClockSkewMs: 0 }).enqueue({
   productionId: address.productionId, expectedRevision: production.revision, nextStatus: "active", nextState: production.state,
   action: { id: request.actionId, kind: STUDIO_MEDIA_ACTION_KIND, paid: false, payload: asJson(payload) },
   guard: async (tx) => {
    const current = await studioCommitFence(tx, address);
    if (current.artifacts !== fence.artifacts || current.reviewSequence !== fence.reviewSequence) throw new StateConflict("media inputs moved before enqueue");
    const actual = await prepareStudioAssetGenerationRequestInTransaction(tx, accountId, requestInput, options.ownerFence);
    if (!actual.created || studioDigest(actual.request) !== studioDigest(request)) throw new StateConflict("asset request moved before enqueue");
    const writeAlongside = await options.alongside?.(tx, { requestId: actual.request.requestId, actionId: actual.request.actionId });
    await markStudioOpenWork(tx, address, clock());
    actual.commit();
    writeAlongside?.();
   },
  });
 } catch (error) {
  const current = await prepare();
  if (current.created) throw error;
  return replay(current.request, payload);
 }
 return { actionId: request.actionId, requestId: request.requestId, payload };
}

function requestRefsWithDuration(draft: StudioMediaRequestDraft, durations: ReadonlyMap<string, number>): StudioMediaRequestDraft {
 if (draft.kind === "video_edit") return { ...draft, base: { ...draft.base, durationSeconds: durations.get(draft.base.digest)! } };
 if (draft.kind === "lip_sync") return { ...draft, video: { ...draft.video, durationSeconds: durations.get(draft.video.digest)! }, audio: { ...draft.audio, durationSeconds: durations.get(draft.audio.digest)! } };
 return draft;
}

async function trustedDraft(db: StateDatabase, address: StudioAddress, payload: StudioMediaActionPayload, runtime: StudioMediaRuntime): Promise<StudioMediaRequestDraft> {
 try { await assertInputs(db, address, payload.draft); }
 catch (error) {
  if (error instanceof StateConflict) throw new StudioAdmissionHeld("prohibition", payload.draft.kind === "image_edit" || payload.draft.kind === "video_edit" ? EDIT_DETAIL : "The input media is no longer available. Nothing was sent or reserved.");
  throw error;
 }
 const durations = new Map<string, number>();
 for (const { ref, prefix } of mediaRefs(payload.draft)) {
  if (!(await runtime.artifacts.verify(ref.digest as ArtifactDigest))) throw new StudioAdmissionHeld("prohibition", "The input media cannot be read. Nothing was sent or reserved.");
  if (prefix !== "video/" && prefix !== "audio/") continue;
  const duration = await runtime.measuredDuration(address, ref);
  if (duration === null || !Number.isFinite(duration) || duration <= 0) throw new StudioAdmissionHeld("prohibition", DURATION_DETAIL);
  durations.set(ref.digest, duration);
 }
 return requestRefsWithDuration(payload.draft, durations);
}

function pinnedRoute(record: RoutingRecordRevision | null, pin: StudioMediaActionPayload["pin"]): RoutingRecordRevision | null {
 if (record === null || record.record.scope.kind !== "class" || pin === null) return record;
 const classRecord = record.record as ClassRoutingRecord;
 if (!classRecord.rules.permitted.some((model) => model.provider === pin.provider && model.model === pin.model)) throw new StudioAdmissionHeld("route_unavailable", "the pinned model is not permitted for this job");
 return { ...record, record: { ...classRecord, rules: { ...classRecord.rules, mode: "pinned", pin } } };
}

function prepareContext(db: StateDatabase, address: StudioAddress, lease: Lease, expectedRevision: number, runtime: StudioMediaRuntime, operationId: string, route: StudioMediaRoute, admittedTransportDigest?: string): StudioPrepareContext {
 return {
  operationId, ...(admittedTransportDigest === undefined ? {} : { admittedTransportDigest }), async publishInput(input) {
   const publisher = runtime.providerInput?.(route);
   if (publisher == null) throw new StudioAdmissionHeld("route_unavailable", "Input signing is unavailable for this provider route. Nothing was sent or reserved.");
   const binding = await publishStudioProviderInput(db, address, { lease, expectedRevision }, input, publisher.sign, {
    maxClockSkewMs: runtime.maxClockSkewMs,
    minValidityMs: publisher.minValidityMs,
    maxValidityMs: publisher.maxValidityMs,
    allowedHosts: publisher.allowedHosts,
    routeDigest: studioDigest(route),
    ...(admittedTransportDigest === undefined ? {} : { reuseLegacyBinding: true }),
    ...(runtime.clock === undefined ? {} : { clock: runtime.clock }),
   });
   return { url: binding.url };
  }
 };
}

async function prepareMedia(db: StateDatabase, address: StudioAddress, payload: StudioMediaActionPayload, actionId: string, lease: Lease, expectedRevision: number, runtime: StudioMediaRuntime, approvedPin?: ModelRef): Promise<PreparedStudioAdmission<StudioMediaRequest, StudioMediaActionPayload>> {
 const library = address.productionId === STUDIO_LIBRARY_PRODUCTION_ID;
 if (library) {
  if (payload.assetGenerationRequestId === undefined || payload.operationClass !== "still-edit") throw new StateConflict("library media job requires a verified asset request");
  const request = await db.transaction((tx) => assertStudioAssetGenerationRequestCurrent(tx, address.accountId, payload.assetGenerationRequestId!));
  if (request.actionId !== actionId) throw new StateConflict("asset generation action changed");
 }
 assertTechniqueImage(payload, true);
 const audioPlan = await audioMediaPlanInput(db, address);
 if (audioPlan !== null && !payload.result.inputs.some((input) => input.artifactId === audioPlan.artifactId && input.revision === audioPlan.revision && input.digest === audioPlan.digest)) {
  throw new StudioAdmissionHeld("prohibition", "The sound production plan changed. Nothing was sent or reserved.");
 }
 if (await db.transaction((tx) => studioProviderInputHasRecording(tx, address, mediaConsentScope(payload)))) throw new StudioAdmissionHeld("prohibition", "Recording-derived provider inputs are unavailable. Nothing was sent or reserved.");
 const consent = await captureStudioAudioConsent(db, address);
 if (!(await db.transaction((tx) => studioAudioReviewConsent(tx, address, new Date((runtime.clock ?? Date.now)()).toISOString(), consent, mediaConsentScope(payload)))).covered) {
  throw new StudioAdmissionHeld("prohibition", "Recording consent is unavailable. Nothing was sent or reserved.");
 }
 if ((payload.operationClass === "still-edit" && payload.technique !== "edit-by-note" && payload.technique !== "stage-real-product") ||
  (payload.operationClass === "shot-edit" && payload.technique !== "edit-by-note")) throw new StudioAdmissionHeld("prohibition", EDIT_DETAIL);
 if (payload.studyAuthorization !== undefined) {
  try { studyAuthorizationSchema.parse(payload.studyAuthorization); await assertStudyAuthorization(db, address, payload.studyAuthorization, false); }
  catch (error) {
   if (error instanceof StateConflict) throw new StudioAdmissionHeld("prohibition", "The accepted input changed. Nothing was sent or reserved.");
   throw error;
  }
 }
 const fence = await studioCommitFence(db, address);
 if (isAnimaticSource(payload.operationClass, payload.result) && await productionMedium(db, address) === "audio"
  && (payload.requiresGreenlight !== true || payload.stationId !== "screening" || !listeningAuthorizationSchema.safeParse(payload.listeningAuthorization).success)) {
  throw new StudioAdmissionHeld("prohibition", STUDIO_LISTENING_ACCEPTANCE_HELD_DETAIL);
 }
 // A paid animatic source is bought only while the board's greenlight stands. Decided after the fence above is read: a decision committed after that read moves the fence the reservation compares, and one committed before it is seen here.
 if (payload.requiresGreenlight === true) {
  if (payload.listeningAuthorization !== undefined) {
   try { await assertStudioListeningAuthorization(db, address, runtime.release, payload.listeningAuthorization); }
   catch (error) {
    if (error instanceof StudioListeningAcceptanceGone) throw new StudioAdmissionHeld("prohibition", STUDIO_LISTENING_ACCEPTANCE_HELD_DETAIL);
    if (error instanceof StudioGreenlightGone) throw new StudioAdmissionHeld("prohibition", STUDIO_GREENLIGHT_HELD_DETAIL);
    throw error;
   }
  }
  try { await assertAnimaticSpendStillAuthorized(db, address, runtime.release); }
  catch (error) {
   if (error instanceof StudioGreenlightGone) throw new StudioAdmissionHeld("prohibition", STUDIO_GREENLIGHT_HELD_DETAIL);
   throw error;
  }
 }
 const bound = await graphBinding(db, address, payload.operationClass, payload.result, payload.unit.kind, runtime.release, payload.draft);
 if (bound !== null && (payload.artifactInputDigest !== bound.digest || studioDigest(payload.result.inputs) !== studioDigest(withAudioPlan(bound.inputs, audioPlan)))) {
  throw new StudioAdmissionHeld("prohibition", payload.operationClass === "board-study" ? "The storyboard inputs changed. Nothing was sent or reserved." : "The animatic inputs changed. Nothing was sent or reserved.");
 }
 const result = await readStudioArtifact(db, { ...address, artifactId: payload.result.artifactId });
 if (result !== null && result.pointer.type !== payload.result.type) throw new StudioAdmissionHeld("prohibition", "The requested output already belongs to a different kind of artifact. Nothing was sent or reserved.");
 const draft = await trustedDraft(db, address, payload, runtime);
 const catalog = runtime.catalog?.() ?? loadProviderCatalog();
 const facts = await loadStudioAdmissionFacts(db, address, payload.operationClass, runtime.clock ?? Date.now, catalog, payload.stationId);
 if (!library && payload.stationId === null) throw new StateConflict("production media job requires a station");
 let record: RoutingRecordRevision | null;
 if (library) {
  const route = defaultClassRoutingRecords({ productionId: address.productionId, catalog: catalog.entries, operationClasses: [payload.operationClass] }).records[0];
  record = route === undefined ? null : { record: route, revision: 1, digest: studioDigest(route) };
 } else record = await storedRoutingOf(db, address, `routing/class/${payload.operationClass}`);
 record = pinnedRoute(record, approvedPin ?? payload.pin);
 const policy = library ? null : await readStudioPolicy(db, address);
 const constraints = library ? null : await readStudioArtifact(db, { ...address, artifactId: "constraints" });
 const checkedConstraints = constraints?.content == null ? null : validateConstraints(constraints.content);
 if (checkedConstraints !== null && !checkedConstraints.valid) throw new StateConflict("stored production constraints are invalid");
 const visual = draft.kind === "image" || draft.kind === "image_edit" || draft.kind === "video_edit" || draft.kind === "mesh" || draft.kind === "lip_sync";
 const requirements = {
  generatorProhibited: visual && checkedConstraints?.valid === true && checkedConstraints.value.prohibitions.some((item) => item.kind === "generated_imagery"),
  capabilities: payload.requiredCapabilities,
  limits: draft.kind === "image" ? { aspectRatio: draft.aspect, resolution: { width: draft.width, height: draft.height } } : draft.kind === "video_edit" ? { durationSeconds: draft.base.durationSeconds! } : draft.kind === "lip_sync" ? { durationSeconds: draft.video.durationSeconds! } : draft.kind === "sound_effect" || draft.kind === "music" ? { durationSeconds: draft.durationSeconds } : {},
  commercialUse: policy?.nonCommercial !== true,
 };
 const selected = selectionDraftOver({ accountId: address.accountId, operationClass: payload.operationClass, facts, requirements, routing: () => ({ classRecord: record, shotRecord: null }) });
 const plan = library && selected.status === "ready"
  ? { ...selected, draft: { ...selected.draft, input: { ...selected.draft.input, budgets: { kind: "not_consulted" as const } } } }
  : selected;
 const previousId = await currentHostedOperationId(db, address.accountId, address.productionId, payload.logicalStepId);
 const previous = await db.get<ProviderOperation>(hostedOperationPath(address.accountId, previousId));
 let expectedOrdinal = payload.expectedOrdinal;
 let readmissionBound: StudioReadmissionBound | undefined;
 if (previous?.parentActionId === actionId && previous.state === "not_submitted" && previous.notSubmittedReason === "catalog_changed") {
  if (!library) {
   const membership = await prepareActionOperationMembership(db, address.accountId, address.productionId, actionId);
   const first = membership.operationIds[0] === undefined ? null : await db.get<ProviderOperation>(hostedOperationPath(address.accountId, membership.operationIds[0]));
   if (first === null || !membership.operationIds.includes(previous.id)) throw new StateConflict("original request ceiling unavailable");
   readmissionBound = { ceilingMicros: first.maximumMicros, operationIds: membership.operationIds };
  }
  expectedOrdinal = (previous.admissionOrdinal ?? 0) + 1;
 }
 return admitStudioRequest({
  db, address, actionId, operationClass: payload.operationClass, scope: payload.scope, payload, facts, plan, fence, logicalStepId: payload.logicalStepId, expectedOrdinal, readmissionBound, clock: runtime.clock ?? Date.now, lease, maxClockSkewMs: runtime.maxClockSkewMs,
  requestShape: studioRequestShape,
  requestFor: (candidate: ModelRef): StudioMediaRequest => ({ ...draft, schemaVersion: 1, operationClass: payload.operationClass, provider: candidate.provider, model: candidate.model }),
  prepare: async (request, operationId) => {
   const route = studioRouteFor(request.provider, request.operationClass);
   if (route === null) throw new StudioAdmissionHeld("route_unavailable", "This provider route is unavailable. Nothing was sent or reserved.");
   const prepared = await runtime.transport.prepare(request, prepareContext(db, address, lease, expectedRevision, runtime, operationId, { endpointId: route.endpointId, operationClass: request.operationClass, provider: request.provider, model: request.model }));
   if (prepared.transport.endpointId !== route.endpointId) throw new StudioAdmissionHeld("route_unavailable", "The prepared request does not match its provider route. Nothing was sent or reserved.");
   return prepared;
  },
  quote: ({ candidate, request, prepared, authorize }) => runtime.quotes.quote({ accountId: address.accountId, productionId: address.productionId, actionId, candidate, operationClass: payload.operationClass, request, prepared, authorize }),
 });
}

/** Re-read the approval and the exact bound lineage before a permit or wire send. */
async function pictureDispatchFence(db: StateDatabase, address: StudioAddress, payload: StudioMediaActionPayload, release: StudioGateRelease): Promise<StudioCommitFence | null> {
 if (address.productionId === STUDIO_LIBRARY_PRODUCTION_ID || (payload.result.type !== "shot-still" && payload.result.type !== "take")) return null;
 const fence = await studioCommitFence(db, address);
 const bound = await graphBinding(db, address, payload.operationClass, payload.result, payload.unit.kind, release, payload.draft);
 if (bound === null || payload.artifactInputDigest !== bound.digest || studioDigest(payload.result.inputs) !== studioDigest(bound.inputs)
  || !sameStudioCommitFence(fence, await studioCommitFenceReviewLast(db, address))) throw new StateConflict("the picture approval or its inputs moved");
 return fence;
}

/** Bind a board study's wire and publication to its current request, price, feedback and graph. */
async function studyDispatchFence(db: StateDatabase, address: StudioAddress, actionId: string, payload: StudioMediaActionPayload, release: StudioGateRelease): Promise<StudioCommitFence | null> {
 if (payload.operationClass !== "board-study") return null;
 const before = await studioCommitFence(db, address);
 const action = await db.get<Action>(hostedActionPath(address.accountId, actionId));
 if (action === null || action.productionId !== address.productionId || studioDigest(action.payload) !== studioDigest(payload)) throw new StateConflict("study action moved");
 await assertShotStudyBudgetOrigin(db, address, payload.operationClass, action.spendBudgetId, payload.studyAuthorization);
 if (payload.studyAuthorization !== undefined) {
  await assertStudyAuthorization(db, address, payload.studyAuthorization, false);
  await assertConfirmedShotStudy(db, address, {
   auth: payload.studyAuthorization, artifactId: payload.result.artifactId, draft: payload.draft, graphInputDigest: payload.artifactInputDigest,
   technique: payload.technique, pin: payload.pin, requiredCapabilities: payload.requiredCapabilities,
   budgetId: action.spendBudgetId, logicalStepId: payload.logicalStepId, inputDigest: payload.inputDigest, actionId,
  });
 }
 const bound = await graphBinding(db, address, payload.operationClass, payload.result, payload.unit.kind, release, payload.draft);
 if (bound === null || bound.digest !== payload.artifactInputDigest || studioDigest(bound.inputs) !== studioDigest(payload.result.inputs)
  || !sameStudioCommitFence(before, await studioCommitFenceReviewLast(db, address))) {
  throw new StudioStudyAuthorizationMoved("storyboard study inputs moved");
 }
 return before;
}

function authorityOf(db: StateDatabase, address: StudioAddress, runtime: StudioMediaRuntime, prepared?: PreparedStudioAdmission<StudioMediaRequest, StudioMediaActionPayload>): OperationAuthority {
 const base = createStudioOperationAuthority({
  db, accountId: address.accountId, transport: runtime.transport, quotes: runtime.quotes, pricing: runtime.pricing, catalog: runtime.catalog, clock: runtime.clock ?? Date.now, maxClockSkewMs: runtime.maxClockSkewMs, context: async (productionId): Promise<StudioAdmissionContext> => {
   const context = await loadStudioGenerationContext(db, { accountId: address.accountId, productionId }, runtime.release);
   return { state: context.state, run: context.run, review: context.review };
  }
 });
 return {
  ...base,
  prepare: async ({ phase, lease }) => {
   if (phase === "begin") return prepared ?? null;
   if (phase !== "dispatch") return null;
   // A paid animatic source is sent only while the board's greenlight stands. Asked before a permit is issued and again before it is
   // consumed: a permit issued before a crash is consumed by the recovery, long after the reservation, and the reservation's fence
   // is not compared then. The fence is read first, so the transaction that issues or consumes the permit refuses a later decision.
   const action = await db.get<Action>(hostedActionPath(address.accountId, lease.actionId));
   const consent = await captureStudioAudioConsent(db, address);
   const payload = action?.payload as unknown as StudioMediaActionPayload | undefined;
   const pictureFence = payload === undefined ? null : await pictureDispatchFence(db, address, payload, runtime.release);
   if (payload?.requiresGreenlight !== true) return { consent, pictureFence };
   const greenlightFence = await studioCommitFence(db, address);
   if (payload.listeningAuthorization !== undefined) await assertStudioListeningAuthorization(db, address, runtime.release, payload.listeningAuthorization);
   else await assertAnimaticSpendStillAuthorized(db, address, runtime.release);
   return { greenlightFence, consent, pictureFence };
  },
  quote: async (tx, context) => {
   const payload = context.action.payload as unknown as StudioMediaActionPayload;
   await assertShotStudyBudgetOrigin(tx, address, payload.operationClass, context.action.spendBudgetId, payload.studyAuthorization);
   let slotMaximum: number | null = null;
   if (payload.studyAuthorization !== undefined) {
    await assertStudyAuthorization(tx, address, payload.studyAuthorization, false);
    slotMaximum = await assertConfirmedShotStudy(tx, address, {
     auth: payload.studyAuthorization, artifactId: payload.result.artifactId, draft: payload.draft, graphInputDigest: payload.artifactInputDigest,
     technique: payload.technique, pin: payload.pin, requiredCapabilities: payload.requiredCapabilities,
     budgetId: context.action.spendBudgetId, logicalStepId: payload.logicalStepId, inputDigest: payload.inputDigest, actionId: context.action.id,
    });
   }
   if (payload.listeningAuthorization !== undefined) await assertStudioListeningCallsCurrent(tx, address, payload.listeningAuthorization);
   const quote = await base.quote!(tx, context);
   if (slotMaximum !== null && quote.maximumMicros > slotMaximum) throw new StudioCallBudgetExceeded(slotMaximum, slotMaximum, quote.maximumMicros);
   return quote;
  },
  dispatch: async (tx, context) => {
   await base.dispatch(tx, context);
   const payload = context.action.payload as unknown as StudioMediaActionPayload;
   if (context.phase !== "dispatch") return;
   if (address.productionId !== STUDIO_LIBRARY_PRODUCTION_ID && (payload.result.type === "shot-still" || payload.result.type === "take")) {
    const asked = (context.preparedAuthority as { readonly pictureFence?: StudioCommitFence | null } | null | undefined)?.pictureFence;
    if (asked == null || !sameStudioCommitFence(asked, await studioCommitFence(tx, address))) throw new StateConflict("the picture approval moved before dispatch");
   }
   await assertShotStudyBudgetOrigin(tx, address, payload.operationClass, context.action.spendBudgetId, payload.studyAuthorization);
   if (await studioProviderInputHasRecording(tx, address, mediaConsentScope(payload))) throw new StateConflict("recording-derived provider input is prohibited");
   const consent = (context.preparedAuthority as { readonly consent?: StudioAudioConsentSnapshot } | null | undefined)?.consent;
   if (consent === undefined) throw new StateConflict("recording consent snapshot unavailable");
   const coverage = await studioAudioReviewConsent(tx, address, new Date((runtime.clock ?? Date.now)()).toISOString(), consent, mediaConsentScope(payload));
   if (!coverage.covered) {
    // A take that is held only because recording is closed has no rights hold to report; it is refused like recording-derived provider input.
    if (coverage.reason === "recordings_closed") throw new StateConflict("a recording is held until recording opens on the studio");
    throw new StudioRightsHeld(coverage.reason, "Recording consent is unavailable.");
   }
   if (payload.studyAuthorization !== undefined) {
    studyAuthorizationSchema.parse(payload.studyAuthorization);
    await assertStudyAuthorization(tx, address, payload.studyAuthorization, false);
   }
   if (payload.studyAuthorization !== undefined) await assertConfirmedShotStudy(tx, address, {
    auth: payload.studyAuthorization, artifactId: payload.result.artifactId, draft: payload.draft, graphInputDigest: payload.artifactInputDigest,
    technique: payload.technique, pin: payload.pin, requiredCapabilities: payload.requiredCapabilities,
    budgetId: context.action.spendBudgetId, logicalStepId: payload.logicalStepId, inputDigest: payload.inputDigest, actionId: context.action.id,
   });
   if (payload.listeningAuthorization !== undefined) await assertStudioListeningCallsCurrent(tx, address, payload.listeningAuthorization);
   if (payload.requiresGreenlight === true) {
    const asked = (context.preparedAuthority as { readonly greenlightFence?: StudioCommitFence } | null | undefined)?.greenlightFence;
    const now = await studioCommitFence(tx, address);
    if (asked === undefined || now.artifacts !== asked.artifacts || now.reviewSequence !== asked.reviewSequence) throw new StudioGreenlightGone();
   }
   if (payload.operationClass !== "board-study") return;
   const saved = context.operation as ProviderOperation & { readonly studioFence?: { readonly artifacts: string; readonly reviewSequence: number | null } };
   const current = await studioCommitFence(tx, address);
   if (saved.studioFence === undefined || current.artifacts !== saved.studioFence.artifacts || current.reviewSequence !== saved.studioFence.reviewSequence) throw new StateConflict("storyboard inputs moved before dispatch");
  },
 };
}
function operationsOf(db: StateDatabase, address: StudioAddress, runtime: StudioMediaRuntime, prepared?: PreparedStudioAdmission<StudioMediaRequest, StudioMediaActionPayload>): OperationRepository {
 return new OperationRepository(db, address.accountId, { clock: runtime.clock ?? Date.now, maxClockSkewMs: runtime.maxClockSkewMs, authority: authorityOf(db, address, runtime, prepared) });
}
async function ownOperation(db: StateDatabase, address: StudioAddress, actionId: string, payload: StudioMediaActionPayload): Promise<ProviderOperation | null> {
 const id = await currentHostedOperationId(db, address.accountId, address.productionId, payload.logicalStepId);
 const operation = await db.get<ProviderOperation>(hostedOperationPath(address.accountId, id));
 return operation?.parentActionId === actionId ? operation : null;
}
async function assertClaim(db: StateDatabase, address: StudioAddress, lease: Lease, revision: number, runtime: StudioMediaRuntime): Promise<void> {
 const production = await db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
 if (production === null || production.revision !== revision) throw new StateConflict("production revision moved since the claim");
 assertStudioLease(await db.get<Action>(hostedActionPath(address.accountId, lease.actionId)), lease, address.productionId, (runtime.clock ?? Date.now)(), runtime.maxClockSkewMs);
}
function guardClaim(address: StudioAddress, lease: Lease, revision: number, runtime: StudioMediaRuntime) {
 return async (tx: StateTransaction, operation: ProviderOperation): Promise<void> => {
  const production = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  const action = await tx.get<Action>(hostedActionPath(address.accountId, lease.actionId));
  if (production === null || production.revision !== revision || operation.parentActionId !== lease.actionId) throw new StateConflict("media claim moved");
  assertStudioLease(action, lease, address.productionId, (runtime.clock ?? Date.now)(), runtime.maxClockSkewMs);
 };
}
async function assertAssetFeeDisposition(tx: StateTransaction, address: StudioAddress, action: Action, declined: boolean): Promise<void> {
 const payload = payloadOf(action, address);
 if (payload.assetGenerationRequestId === undefined) {
  if (declined) throw new StateConflict("asset request unavailable");
  return;
 }
 const request = await assertStudioAssetGenerationRequestCurrent(tx, address.accountId, payload.assetGenerationRequestId);
 const fee = declined
  ? await verifyStudioAssetFeeDeclineInTransaction(tx, address.accountId, { actionId: action.id, requestId: request.requestId })
  : await readStudioAssetFee(tx, address.accountId, action.id);
 const identity = { requestId: request.requestId, actionId: request.actionId, logicalStepId: request.logicalStepId, inputDigest: request.inputDigest, scope: { kind: "project", id: request.assetRef.projectId }, resultArtifactId: request.resultArtifactId, attempt: request.attempt, assetRef: request.assetRef };
 if (fee === null || request.actionId !== action.id || studioDigest(fee.identity) !== studioDigest(identity) || (!declined && fee.declined !== null)) throw new StateConflict("asset fee decision moved");
}
async function armDeclinedAssetCompletion(db: StateDatabase, address: StudioAddress, lease: Lease, revision: number, runtime: StudioMediaRuntime): Promise<void> {
 const clock = runtime.clock ?? Date.now;
 await armStudioActionAfterWork({ db, clock, leaseMs: runtime.leaseMs, maxClockSkewMs: runtime.maxClockSkewMs }, address, lease.actionId, lease.expiresAtMs, async (tx) => {
  const production = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  const action = await tx.get<Action>(hostedActionPath(address.accountId, lease.actionId));
  if (production === null || !isStudioLibrary(production) || production.revision !== revision || production.status !== "active") throw new StateConflict("media claim moved");
  assertStudioLease(action, lease, address.productionId, clock(), runtime.maxClockSkewMs);
  await assertAssetFeeDisposition(tx, address, action, true);
 }, lease.workEpoch ?? null);
}
/** A held outcome names the route that produced it. Only that route's owner write-off may settle the operation. */
type RoutedHeld = Extract<StudioMediaOutcome, { outcome: "held" }> & { readonly route: UnverifiedHoldRoute };
async function finish(db: StateDatabase, address: StudioAddress, lease: Lease, revision: number, runtime: StudioMediaRuntime, outcome: StudioMediaOutcome | RoutedHeld, declined = false): Promise<StudioMediaStep> {
 const production = await db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
 if (production === null || production.revision !== revision) throw new StateConflict("media claim moved");
 await new ProductionRepository(db, address.accountId, { clock: runtime.clock ?? Date.now, maxClockSkewMs: runtime.maxClockSkewMs }).finish({
  productionId: address.productionId, expectedRevision: revision, lease, outcome: outcome.outcome === "failed" ? "failed" : "succeeded",
  result: asJson(outcome), nextStatus: "active", nextState: production.state,
  ...(address.productionId === STUDIO_LIBRARY_PRODUCTION_ID ? { guard: (tx: StateTransaction, action: Action) => assertAssetFeeDisposition(tx, address, action, declined) } : {}),
 });
 return { kind: outcome.outcome === "held" ? "held" : "finished", nextAtMs: null };
}
async function release(db: StateDatabase, address: StudioAddress, lease: Lease, revision: number, runtime: StudioMediaRuntime, kind: "sent" | "polled" | "nothing"): Promise<StudioMediaStep> {
 await new ProductionRepository(db, address.accountId, { clock: runtime.clock ?? Date.now, maxClockSkewMs: runtime.maxClockSkewMs }).release(address.productionId, revision, lease);
 return { kind, nextAtMs: null };
}

/** Keep a pre-submission asset hold visible and claimable after its configuration changes. */
async function holdAsset(db: StateDatabase, address: StudioAddress, lease: Lease, revision: number, runtime: StudioMediaRuntime, outcome: Extract<StudioMediaOutcome, { outcome: "held" }>): Promise<StudioMediaStep> {
 await db.transaction(async (tx) => {
  const now = (runtime.clock ?? Date.now)();
  const production = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  const path = hostedActionPath(address.accountId, lease.actionId);
  const action = await tx.get<Action>(path);
  if (production === null || !isStudioLibrary(production) || production.status !== "active" || production.revision !== revision) throw new StateConflict("media claim moved");
  assertStudioLease(action, lease, address.productionId, now, runtime.maxClockSkewMs);
  if (action.paid) throw new StateConflict("paid action cannot return to pending");
  const payload = payloadOf(action, address);
  if (payload.assetGenerationRequestId === undefined) throw new StateConflict("asset request unavailable");
  await assertStudioAssetGenerationRequestCurrent(tx, address.accountId, payload.assetGenerationRequestId);
  tx.set(path, { ...action, status: "pending", owner: null, claimId: null, expiresAtMs: null, updatedAtMs: now, result: asJson(outcome) });
 });
 return { kind: "nothing", nextAtMs: null };
}
function sendContext(address: StudioAddress, operation: ProviderOperation, payload: StudioMediaActionPayload, apiKey: string, runtime: StudioMediaRuntime, lease: Lease, fetchState: StudioMediaFetchState): StudioSendContext {
 if (operation.operationClass !== undefined && operation.operationClass !== payload.operationClass) throw new StateConflict("media operation class does not match its action");
 const endpointId = operation.endpointId ?? operation.provider;
 const binding: StudioMediaFetchBinding = { operationId: operation.id, operationClass: operation.operationClass ?? payload.operationClass, provider: operation.provider, model: operation.model, leaseExpiresAtMs: lease.expiresAtMs };
 const download = bindStudioMediaFetch(endpointId, binding, (endpoint, url, bound) => runtime.downloadMedia(endpoint, url, bound), fetchState);
 return { accountId: address.accountId, operation: { operationClass: binding.operationClass, id: operation.id, provider: operation.provider, model: operation.model, credentialRevision: operation.credentialRevision, endpointId, providerJobId: operation.providerJobId }, apiKey, downloadMedia: download };
}

const stalePictureResultSchema = z.object({
 format: z.literal("studio-stale-picture-result-v1"), productionId: z.string().min(1), actionId: z.string().min(1),
 operationId: z.string().min(1), digest: digestSchema,
}).strict();
type StalePictureResult = z.infer<typeof stalePictureResultSchema>;
function stalePictureResultPath(address: StudioAddress, operationId: string): string {
 return `${hostedProductionPath(address.accountId, address.productionId)}/stalePictureResults/${operationId}`;
}
async function readStalePictureResult(reader: Pick<StateTransaction, "get">, address: StudioAddress, actionId: string, operation: ProviderOperation): Promise<StalePictureResult | null> {
 const raw = await reader.get<unknown>(stalePictureResultPath(address, operation.id));
 if (raw === null) return null;
 const parsed = stalePictureResultSchema.safeParse(raw);
 if (!parsed.success || parsed.data.productionId !== address.productionId || parsed.data.actionId !== actionId || parsed.data.operationId !== operation.id
  || operation.parentActionId !== actionId || (operation.resultDigest !== null && operation.resultDigest !== parsed.data.digest)) throw new StateConflict("invalid stale picture result");
 return parsed.data;
}
async function finishStalePictureResult(db: StateDatabase, address: StudioAddress, lease: Lease, revision: number, runtime: StudioMediaRuntime, operation: ProviderOperation, marker: StalePictureResult): Promise<StudioMediaStep> {
 await operationsOf(db, address, runtime).recordResultPendingCost({ operationId: operation.id, nonce: operation.dispatchNonce ?? "" }, marker.digest, {
  guard: async (tx, current) => {
   await guardClaim(address, lease, revision, runtime)(tx, current);
   const saved = await readStalePictureResult(tx, address, lease.actionId, current);
   if (saved === null || saved.digest !== marker.digest) throw new StateConflict("stale picture result moved");
  },
 });
 return finish(db, address, lease, revision, runtime, { outcome: "held", reason: "prohibition", detail: "The picture approval or edit base changed after submission. The result was retained for accounting and was not published. Approve the current Board and still as needed, then make it again." });
}
const studyPublicationSchema = z.object({
 format: z.literal("studio-study-publication-v1"), actionId: z.string().min(1), operationId: z.string().min(1),
 artifactId: artifactIdSchema, revision: z.number().int().positive().safe(), digest: digestSchema,
}).strict();
type StudyPublication = z.infer<typeof studyPublicationSchema>;
function studyPublicationPath(address: StudioAddress, operationId: string): string {
 return `${hostedOperationPath(address.accountId, operationId)}/studioStudyPublication/current`;
}
async function readStudyPublication(reader: Pick<StateTransaction, "get">, address: StudioAddress, operation: ProviderOperation, payload: StudioMediaActionPayload): Promise<StudyPublication | null> {
 const raw = await reader.get<unknown>(studyPublicationPath(address, operation.id));
 if (raw === null) return null;
 const parsed = studyPublicationSchema.safeParse(raw);
 if (!parsed.success || parsed.data.actionId !== operation.parentActionId || parsed.data.operationId !== operation.id
  || parsed.data.artifactId !== payload.result.artifactId || (operation.resultDigest !== null && parsed.data.digest !== operation.resultDigest)) {
  throw new StateConflict("invalid study publication");
 }
 return parsed.data;
}
async function finishPublishedStudy(db: StateDatabase, address: StudioAddress, lease: Lease, revision: number, runtime: StudioMediaRuntime, payload: StudioMediaActionPayload, operation: ProviderOperation, publication: StudyPublication): Promise<StudioMediaStep> {
 const receipt = await readStudioOperationResult(db, address, operation);
 const artifact = await readStudioArtifact(db, { ...address, artifactId: publication.artifactId, revision: publication.revision });
 if (receipt === null || receipt.digest !== publication.digest || artifact === null || artifact.revision.operationId !== operation.id
  || artifact.revision.digest !== receipt.digest || artifact.revision.inputDigest !== (payload.artifactInputDigest ?? payload.inputDigest)) {
  throw new StateConflict("published study has no matching receipt and lineage");
 }
 await operationsOf(db, address, runtime).recordResultPendingCost({ operationId: operation.id, nonce: operation.dispatchNonce ?? "" }, receipt.digest, {
  guard: async (tx, current) => {
   await guardClaim(address, lease, revision, runtime)(tx, current);
   if (studioDigest(await readStudyPublication(tx, address, current, payload)) !== studioDigest(publication)
    || studioDigest(await readStudioOperationResult(tx, address, current)) !== studioDigest(receipt)) throw new StateConflict("published study moved");
  },
 });
 return finish(db, address, lease, revision, runtime, { outcome: "result", artifactId: publication.artifactId, revision: publication.revision, digest: receipt.digest, mediaType: receipt.mediaType, operationId: operation.id, provider: operation.provider, model: operation.model });
}

async function finishResult(db: StateDatabase, address: StudioAddress, lease: Lease, revision: number, runtime: StudioMediaRuntime, payload: StudioMediaActionPayload, operation: ProviderOperation, source: Uint8Array | string | null, mediaType: string, expectedBytes?: number, savedReceipt?: StudioOperationResultReceipt): Promise<StudioMediaStep> {
 await assertClaim(db, address, lease, revision, runtime);
 const owner = { accountId: address.accountId, productionId: address.productionId, unitId: payload.logicalStepId, operation: payload.operationClass };
 const claimGuard = async (tx: StateTransaction): Promise<void> => {
  const current = await tx.get<ProviderOperation>(hostedOperationPath(address.accountId, operation.id));
  if (current === null || current.id !== operation.id || current.productionId !== address.productionId) throw new StateConflict("media operation moved");
  await guardClaim(address, lease, revision, runtime)(tx, current);
 };
 const owned = runtime.resultStore?.(owner, claimGuard) ?? createOwnedArtifactStore({ accountId: owner.accountId, source: { productionId: owner.productionId, unitId: owner.unitId, operation: owner.operation }, state: db, store: runtime.artifacts, guard: claimGuard });
 if (source === null && savedReceipt === undefined) throw new StateConflict("media result bytes are unavailable");
 const stored = savedReceipt ?? (payload.operationClass === "board-study"
  ? await captureStudioOperationResult({ db, address, operation, store: owned, source: source!, mediaType, ...(expectedBytes === undefined ? {} : { expectedBytes }), guard: guardClaim(address, lease, revision, runtime) })
  : await owned.put(source!, mediaType));
 const retainStale = async (): Promise<StudioMediaStep> => {
  const marker: StalePictureResult = { format: "studio-stale-picture-result-v1", productionId: address.productionId, actionId: lease.actionId, operationId: operation.id, digest: stored.digest };
  const live = await db.transaction(async (tx) => {
   const value = await tx.get<ProviderOperation>(hostedOperationPath(address.accountId, operation.id));
   if (value === null || value.id !== operation.id || value.productionId !== address.productionId || value.dispatchNonce === null
    || (operation.dispatchNonce !== null && value.dispatchNonce !== operation.dispatchNonce)
    || !["dispatching", "acknowledged", "unknown", "result_ready", "settled"].includes(value.state)
    || (value.state === "dispatching" && value.dispatchConsumed !== true)) throw new StateConflict("stale picture operation moved");
   await guardClaim(address, lease, revision, runtime)(tx, value);
   const previous = await readStalePictureResult(tx, address, lease.actionId, value);
   if (previous !== null && previous.digest !== marker.digest) throw new StateConflict("stale picture result changed");
   if (previous === null) tx.create(stalePictureResultPath(address, operation.id), marker);
   return value;
  });
  return finishStalePictureResult(db, address, lease, revision, runtime, live, marker);
 };
 if (expectedBytes !== undefined && stored.bytes !== expectedBytes) throw new StateConflict("provider result file size changed");
 await assertClaim(db, address, lease, revision, runtime);
 const current = await readStudioArtifact(db, { ...address, artifactId: payload.result.artifactId });
 let resultRevision = current?.revision;
 if (resultRevision?.operationId !== operation.id) {
  let pictureFence: StudioCommitFence | null;
  try { pictureFence = await pictureDispatchFence(db, address, payload, runtime.release); }
  catch (error) {
   if (error instanceof StudioAdmissionHeld || error instanceof StateConflict) return retainStale();
   throw error;
  }
  let studyFence: StudioCommitFence | null;
  try { studyFence = await studyDispatchFence(db, address, lease.actionId, payload, runtime.release); }
  catch (error) {
   if (error instanceof StudioStudyAuthorizationMoved) return retainStale();
   throw error;
  }
  const catalogRevision = (operation as ProviderOperation & { catalogRevision?: string }).catalogRevision;
  if (!catalogRevision) throw new StateConflict("media operation has no catalog revision");
  try {
  resultRevision = await writeStudioArtifact(db, { ...address, artifactId: payload.result.artifactId, type: payload.result.type, baseRevision: current?.pointer.revision ?? null, content: null, digest: stored.digest, author: SYSTEM, origin: "generation", summary: payload.result.summary, operationId: operation.id, inputDigest: payload.artifactInputDigest ?? payload.inputDigest, inputs: payload.result.inputs, lineage: payload.result.inputs.length > 0 ? { from: "sources", refs: payload.result.inputs } : { from: "no_recording_content" }, generator: { provider: operation.provider, model: operation.model, parametersDigest: studioDigest({ draft: payload.draft, operationClass: payload.operationClass }), promptDigest: studioDigest(payload.draft), catalogRevision } }, {
   clock: runtime.clock ?? Date.now, expectedEpoch: lease.workEpoch ?? null,
   ...(studyFence === null ? {} : { guard: async (tx: StateTransaction) => {
    const live = await tx.get<ProviderOperation>(hostedOperationPath(address.accountId, operation.id));
    if (live === null) throw new StateConflict("study operation moved");
    await guardClaim(address, lease, revision, runtime)(tx, live);
    const receipt = await readStudioOperationResult(tx, address, live);
    if (receipt === null || receipt.digest !== stored.digest) throw new StateConflict("study result receipt moved");
    const publication: StudyPublication = { format: "studio-study-publication-v1", actionId: lease.actionId, operationId: operation.id, artifactId: payload.result.artifactId, revision: (current?.pointer.revision ?? 0) + 1, digest: receipt.digest };
    const previous = await readStudyPublication(tx, address, live, payload);
    if (previous !== null && studioDigest(previous) !== studioDigest(publication)) throw new StateConflict("study publication changed");
    if (previous === null) tx.create(studyPublicationPath(address, operation.id), publication);
   } }),
  }, async (tx) => {
   const production = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
   const action = await tx.get<Action>(hostedActionPath(address.accountId, lease.actionId));
   const currentOperation = await tx.get<ProviderOperation>(hostedOperationPath(address.accountId, operation.id));
   if (production === null || production.revision !== revision || currentOperation === null || currentOperation.id !== operation.id || currentOperation.productionId !== address.productionId || currentOperation.parentActionId !== lease.actionId) throw new StateConflict("media claim moved");
   assertStudioLease(action, lease, address.productionId, (runtime.clock ?? Date.now)(), runtime.maxClockSkewMs);
   if (studyFence !== null) {
    if (!sameStudioCommitFence(studyFence, await studioCommitFence(tx, address))) throw new StudioStudyAuthorizationMoved("storyboard study inputs moved before publication");
    await assertShotStudyBudgetOrigin(tx, address, payload.operationClass, action!.spendBudgetId, payload.studyAuthorization);
    if (payload.studyAuthorization !== undefined) {
     await assertStudyAuthorization(tx, address, payload.studyAuthorization, false);
     await assertConfirmedShotStudy(tx, address, {
      auth: payload.studyAuthorization, artifactId: payload.result.artifactId, draft: payload.draft, graphInputDigest: payload.artifactInputDigest,
      technique: payload.technique, pin: payload.pin, requiredCapabilities: payload.requiredCapabilities,
      budgetId: action!.spendBudgetId, logicalStepId: payload.logicalStepId, inputDigest: payload.inputDigest, actionId: lease.actionId,
     });
    }
    const receipt = await readStudioOperationResult(tx, address, currentOperation);
    if (receipt === null || receipt.digest !== stored.digest) throw new StateConflict("study result receipt moved");
   }
   if (pictureFence !== null && !sameStudioCommitFence(pictureFence, await studioCommitFence(tx, address))) throw new StudioPictureApprovalMoved();
   return null;
  });
  } catch (error) {
   if (error instanceof StudioStudyAuthorizationMoved) return retainStale();
   if (studyFence !== null && error instanceof StateConflict) {
    await assertClaim(db, address, lease, revision, runtime);
    const live = await db.get<ProviderOperation>(hostedOperationPath(address.accountId, operation.id));
    if (live === null) throw error;
    const published = await readStudyPublication(db, address, live, payload);
    if (published !== null) return finishPublishedStudy(db, address, lease, revision, runtime, payload, live, published);
    try { await studyDispatchFence(db, address, lease.actionId, payload, runtime.release); }
    catch (again) { if (again instanceof StudioStudyAuthorizationMoved) return retainStale(); throw again; }
    throw error;
   }
   if (error instanceof StudioPictureApprovalMoved) return retainStale();
   if (pictureFence !== null && error instanceof StateConflict) {
    const published = await readStudioArtifact(db, { ...address, artifactId: payload.result.artifactId });
    if (published?.revision.operationId === operation.id) resultRevision = published.revision;
    else {
     try { await pictureDispatchFence(db, address, payload, runtime.release); }
     catch (again) { if (again instanceof StateConflict || again instanceof StudioAdmissionHeld) return retainStale(); throw again; }
     throw error;
    }
   } else throw error;
  }
 } else if (resultRevision.digest !== stored.digest || resultRevision.inputDigest !== (payload.artifactInputDigest ?? payload.inputDigest)) throw new StateConflict("media result conflicts with its recorded operation");
 await operationsOf(db, address, runtime).recordResultPendingCost({ operationId: operation.id, nonce: operation.dispatchNonce ?? "" }, stored.digest, { guard: guardClaim(address, lease, revision, runtime) });
 return finish(db, address, lease, revision, runtime, { outcome: "result", artifactId: payload.result.artifactId, revision: resultRevision.revision, digest: stored.digest, mediaType, operationId: operation.id, provider: operation.provider, model: operation.model });
}

async function resumeResult(db: StateDatabase, address: StudioAddress, lease: Lease, revision: number, runtime: StudioMediaRuntime, payload: StudioMediaActionPayload, operation: ProviderOperation): Promise<StudioMediaStep> {
 const artifact = await readStudioArtifact(db, { ...address, artifactId: payload.result.artifactId });
 if (artifact === null || artifact.revision.operationId !== operation.id || artifact.revision.inputDigest !== (payload.artifactInputDigest ?? payload.inputDigest) || (operation.resultDigest !== null && artifact.pointer.digest !== operation.resultDigest)) throw new StateConflict("recorded media result has no matching artifact revision");
 const owned = await db.get<OwnedArtifact>(hostedArtifactPath(address.accountId, artifact.pointer.digest));
 if (owned === null) throw new StateConflict("recorded media result is not owned");
 if (operation.state === "acknowledged" || operation.state === "dispatching" || operation.state === "unknown") await operationsOf(db, address, runtime).recordResultPendingCost({ operationId: operation.id, nonce: operation.dispatchNonce ?? "" }, artifact.pointer.digest, { guard: guardClaim(address, lease, revision, runtime) });
 return finish(db, address, lease, revision, runtime, { outcome: "result", artifactId: payload.result.artifactId, revision: artifact.pointer.revision, digest: artifact.pointer.digest, mediaType: owned.mediaType, operationId: operation.id, provider: operation.provider, model: operation.model });
}

/**
 * PROVISIONAL and tunable: six hours is a placeholder, not a measured bound.
 * Consecutive provider answers the transport cannot use (non-JSON or refused bodies, non-2xx responses, unknown statuses including a raw FAILED, mismatched request ids) hold the job once they span this long.
 * A network, DNS or timeout failure is not an answer. Neither is a body that cannot be read, or a redirect that fetch refuses: the transport cannot tell those from a network failure.
 * Such a failure retries as before and clears the run, so the window restarts after it. Nothing is resent; the reservation stays.
 * Atlas answers are not marked yet, so Atlas unusable answers retry without a hold.
 * An answer that parses but has no usable output (no media URL, an unapproved host, a failed download) is not marked either, so it retries without a hold.
 */

interface StudioMediaPollState {
 readonly format: "studio-media-poll-v1";
 readonly operationId: string;
 readonly actionId: string;
 readonly providerJobId: string;
 readonly phase: Json;
 /** When the current run of unusable poll answers began. Absent once a usable answer arrives. */
 readonly unusableSinceMs?: number;
}

function pollStatePath(address: StudioAddress, operation: ProviderOperation): string {
 return `${hostedOperationPath(address.accountId, operation.id)}/studioMediaPoll/current`;
}

function pollPhase(state: StudioMediaPollState | null, operation: ProviderOperation): Json | null {
 if (state === null) return null;
 if (state.format !== "studio-media-poll-v1" || state.operationId !== operation.id || state.actionId !== operation.parentActionId || state.providerJobId !== operation.providerJobId || state.phase === undefined) throw new StateConflict("media poll phase is not bound to this operation");
 return asJson(state.phase);
}

async function persistPollPhase(db: StateDatabase, address: StudioAddress, lease: Lease, revision: number, runtime: StudioMediaRuntime, operation: ProviderOperation, before: Json | null, next: Json): Promise<void> {
 const phase = asJson(next);
 const path = pollStatePath(address, operation);
 await db.transaction(async (tx) => {
  const current = await tx.get<ProviderOperation>(hostedOperationPath(address.accountId, operation.id));
  const state = await tx.get<StudioMediaPollState>(path);
  if (current === null || current.state !== "acknowledged" || current.providerJobId === null || current.providerJobId !== operation.providerJobId) throw new StateConflict("media poll operation moved");
  await guardClaim(address, lease, revision, runtime)(tx, current);
  if (studioDigest(pollPhase(state, current)) !== studioDigest(before)) throw new StateConflict("media poll phase moved");
  const updated: StudioMediaPollState = { format: "studio-media-poll-v1", operationId: current.id, actionId: current.parentActionId, providerJobId: current.providerJobId, phase };
  assertStateMutationBudget([updated]);
  if (state === null) tx.create(path, updated); else tx.set(path, updated);
 });
}

/** Records one unusable poll answer and returns when the current run of them began. The write is fenced by the claim. */
async function recordUnusablePoll(db: StateDatabase, address: StudioAddress, lease: Lease, revision: number, runtime: StudioMediaRuntime, operation: ProviderOperation): Promise<number> {
 const now = (runtime.clock ?? Date.now)();
 const path = pollStatePath(address, operation);
 return db.transaction(async (tx) => {
  const current = await tx.get<ProviderOperation>(hostedOperationPath(address.accountId, operation.id));
  const state = await tx.get<StudioMediaPollState>(path);
  if (current === null || current.state !== "acknowledged" || current.providerJobId === null || current.providerJobId !== operation.providerJobId) throw new StateConflict("media poll operation moved");
  await guardClaim(address, lease, revision, runtime)(tx, current);
  const since = state?.unusableSinceMs ?? now;
  const updated: StudioMediaPollState = { format: "studio-media-poll-v1", operationId: current.id, actionId: current.parentActionId, providerJobId: current.providerJobId, phase: pollPhase(state, current), unusableSinceMs: since };
  assertStateMutationBudget([updated]);
  if (state === null) tx.create(path, updated); else tx.set(path, updated);
  return since;
 });
}

/** A usable poll answer ends the current run of unusable ones. */
async function clearUnusablePoll(db: StateDatabase, address: StudioAddress, lease: Lease, revision: number, runtime: StudioMediaRuntime, operation: ProviderOperation): Promise<void> {
 const path = pollStatePath(address, operation);
 await db.transaction(async (tx) => {
  const current = await tx.get<ProviderOperation>(hostedOperationPath(address.accountId, operation.id));
  const state = await tx.get<StudioMediaPollState>(path);
  if (current === null || current.state !== "acknowledged" || current.providerJobId === null || current.providerJobId !== operation.providerJobId) throw new StateConflict("media poll operation moved");
  await guardClaim(address, lease, revision, runtime)(tx, current);
  if (state === null || state.unusableSinceMs === undefined) return;
  tx.set(path, { format: "studio-media-poll-v1", operationId: current.id, actionId: current.parentActionId, providerJobId: current.providerJobId, phase: pollPhase(state, current) } satisfies StudioMediaPollState);
 });
}

/** True for a provider answer the transport could not use, as marked by fal-queue-transport.ts. Network, DNS and timeout failures are never marked. */
function isUnusableAnswer(error: unknown): boolean {
 return typeof error === "object" && error !== null && (error as Record<symbol, unknown>)[Symbol.for("backlot.studio.unusable-answer")] === true;
}

async function poll(db: StateDatabase, address: StudioAddress, lease: Lease, revision: number, runtime: StudioMediaRuntime, payload: StudioMediaActionPayload, operation: ProviderOperation): Promise<StudioMediaStep> {
 const existing = await readStudioArtifact(db, { ...address, artifactId: payload.result.artifactId });
 if (existing?.revision.operationId === operation.id) return resumeResult(db, address, lease, revision, runtime, payload, operation);
 if (operation.operationClass === payload.operationClass && isSynchronousStudioOperation(operation)) {
  const receipt = await readStudioOperationResult(db, address, operation);
  if (receipt !== null) return finishResult(db, address, lease, revision, runtime, payload, operation, null, receipt.mediaType, undefined, receipt);
  return finish(db, address, lease, revision, runtime, { outcome: "held", reason: "submission_unknown", detail: UNSAVED_RESULT_DETAIL, route: "F" });
 }
 const key = await runtime.credentials.forOperation(operation);
 if (key === null || runtime.transport.poll === undefined || operation.providerJobId === null) return release(db, address, lease, revision, runtime, "nothing");
 const pollState = await db.get<StudioMediaPollState>(pollStatePath(address, operation));
 const phase = pollPhase(pollState, operation);
 const operations = operationsOf(db, address, runtime);
 const fetchState = { refusal: null } as StudioMediaFetchState;
 let refused: unknown = null;
 let response;
 try {
  response = await withHostedExecution(() => withHostedSpendAuthority(async (transport) => {
   try { await operations.authorizePoll({ operationId: operation.id, productionId: address.productionId, expectedRevision: revision, lease, transport }); }
   catch (error) { refused = error; throw error; }
  }, () => runtime.transport.poll!({ ...sendContext(address, operation, payload, key, runtime, lease, fetchState), providerJobId: operation.providerJobId!, phase })));
 } catch (error) {
  if (refused !== null) throw refused;
  if (fetchState.refusal !== null) return finish(db, address, lease, revision, runtime, { outcome: "held", reason: "route_unavailable", detail: fetchState.refusal.detail, route: "B" });
  if (!isUnusableAnswer(error)) {
   if (pollState?.unusableSinceMs !== undefined) await clearUnusablePoll(db, address, lease, revision, runtime, operation);
   return release(db, address, lease, revision, runtime, "polled");
  }
  const since = await recordUnusablePoll(db, address, lease, revision, runtime, operation);
  if ((runtime.clock ?? Date.now)() - since >= STUDIO_POLL_UNUSABLE_LIMIT_MS) return finish(db, address, lease, revision, runtime, { outcome: "held", reason: "submission_unknown", detail: "The provider's poll answer stayed unusable past the limit. The reservation remains until it is resolved.", route: "C" });
  return release(db, address, lease, revision, runtime, "polled");
 }
 if (fetchState.refusal !== null) return finish(db, address, lease, revision, runtime, { outcome: "held", reason: "route_unavailable", detail: fetchState.refusal.detail, route: "B" });
 if (response.state === "pending") {
  if (pollState?.unusableSinceMs !== undefined) await clearUnusablePoll(db, address, lease, revision, runtime, operation);
  if (response.nextPhase !== undefined) await persistPollPhase(db, address, lease, revision, runtime, operation, phase, response.nextPhase);
  return release(db, address, lease, revision, runtime, "polled");
 }
 const evidenceDigest = response.evidence === null ? null : await captureProviderPollEvidence({
  db, store: runtime.artifacts, accountId: address.accountId, operation, providerJobId: operation.providerJobId, httpStatus: response.evidence.httpStatus, responseBytes: response.evidence.responseBytes, guard: guardClaim(address, lease, revision, runtime), assertLeaseActive: () => {
   if (lease.expiresAtMs <= (runtime.clock ?? Date.now)() + runtime.maxClockSkewMs) throw new StateConflict("stale or expired lease");
  }
 });
 if (response.state === "failed") {
  if (address.productionId === STUDIO_LIBRARY_PRODUCTION_ID) {
   // A terminal failure settles nothing until its captured response is attested; an untrusted or ambiguous response stays held.
   const attested = response.evidence !== null && evidenceDigest !== null &&
    await recordStudioCapturedProviderFailure(db, address, operation, evidenceDigest, response.evidence.responseBytes, async (tx) => guardClaim(address, lease, revision, runtime)(tx, operation));
   if (!attested) return finish(db, address, lease, revision, runtime, { outcome: "held", reason: "submission_unknown", detail: "The provider's failure response could not be attested. The reservation remains until it is resolved.", route: "A" });
  }
  if (address.productionId !== STUDIO_LIBRARY_PRODUCTION_ID) return finish(db, address, lease, revision, runtime, { outcome: "held", reason: "submission_unknown", detail: "The provider reported a terminal failure that this production cannot attest. The reservation remains until the owner resolves it.", route: "A" });
  return finish(db, address, lease, revision, runtime, { outcome: "failed", reason: response.reason, operationId: operation.id });
 }
 return finishResult(db, address, lease, revision, runtime, payload, operation, response.bytes, response.mediaType);
}

type MediaDispatchable = Pick<PreparedStudioAdmission<StudioMediaRequest, StudioMediaActionPayload>, "requestDigest" | "transport" | "transportDigest" | "handle">;

/**
 * The last reads before a paid animatic source's request is made. The commit fence is read first and the greenlight asked; the fence
 * is then read again with every artifact read first and the review head's sequence LAST, and the request follows with nothing awaited
 * between that read and the call but promise continuations. A decision or an artifact committed while the greenlight was read, or while
 * the second fence read the artifacts, moves the head or the digest and refuses the request. Only a commit after the head's read, or
 * an artifact committed after its own index was read in the second fence, lands in the window: a request already in flight.
 */
async function assertGreenlightAtWire(db: StateDatabase, address: StudioAddress, release: StudioGateRelease, payload: StudioMediaActionPayload): Promise<void> {
 const before = await studioCommitFence(db, address);
 if (payload.listeningAuthorization !== undefined) await assertStudioListeningAuthorization(db, address, release, payload.listeningAuthorization);
 else await assertAnimaticSpendStillAuthorized(db, address, release);
 if (!sameStudioCommitFence(before, await studioCommitFenceReviewLast(db, address))) throw new StudioGreenlightGone();
 if (payload.listeningAuthorization !== undefined) await assertStudioListeningCallsCurrent(db, address, payload.listeningAuthorization);
}

/**
 * Whether a failure to issue or consume a paid animatic source's permit is the greenlight's: the typed refusal, or the reservation's
 * generic fence conflict (a rejection landing between the check that precedes the permit and the transaction that issues it) while
 * the greenlight does not stand now. Anything else, including a conflict with the greenlight standing, keeps its own ending.
 */
async function approvalGone(db: StateDatabase, address: StudioAddress, payload: StudioMediaActionPayload, runtime: StudioMediaRuntime, error: unknown): Promise<"greenlight_gone" | "listening_acceptance_gone" | null> {
 if (error instanceof StudioListeningAcceptanceGone) return "listening_acceptance_gone";
 if (error instanceof StudioGreenlightGone) return "greenlight_gone";
 if (payload.requiresGreenlight !== true || !(error instanceof StateConflict) || error instanceof StudioCatalogChanged) return null;
 try {
  if (payload.listeningAuthorization !== undefined) await assertStudioListeningAuthorization(db, address, runtime.release, payload.listeningAuthorization);
  else await assertAnimaticSpendStillAuthorized(db, address, runtime.release);
  return null;
 } catch (again) {
  if (again instanceof StudioListeningAcceptanceGone) return "listening_acceptance_gone";
  if (again instanceof StudioGreenlightGone) return "greenlight_gone";
  throw again;
 }
}

async function dispatch(db: StateDatabase, address: StudioAddress, lease: Lease, revision: number, runtime: StudioMediaRuntime, payload: StudioMediaActionPayload, operation: ProviderOperation, prepared: MediaDispatchable, permit?: DispatchPermit): Promise<StudioMediaStep> {
 const operations = operationsOf(db, address, runtime);
 const key = await runtime.credentials.forOperation(operation);
 if (key === null) {
  await operations.cancelReservedOperation(operation.id, { guard: guardClaim(address, lease, revision, runtime), unconsumedDispatch: true });
  const declined = payload.assetGenerationRequestId !== undefined && (await readStudioAssetFee(db, address.accountId, lease.actionId))?.declined != null;
  if (declined) await armDeclinedAssetCompletion(db, address, lease, revision, runtime);
  const finished = await finish(db, address, lease, revision, runtime, declined ? { outcome: "not_submitted", operationId: operation.id } : { outcome: "held", reason: "credential_unavailable", detail: `no saved key for ${operation.provider}` }, declined);
  if (declined) await closeDeclinedAsset(db, address, payload, lease.actionId, runtime);
  return finished;
 }
 let sendPermit = permit;
 try {
  sendPermit ??= await operations.authorizeDispatch({ operationId: operation.id, productionId: address.productionId, expectedRevision: revision, lease });
  await operations.consumeDispatch({ permit: sendPermit, productionId: address.productionId, expectedRevision: revision, lease, transport: prepared.transport });
 } catch (error) {
  const current = await operations.getOperation(operation.id);
  if (current === null || !(current.state === "reserved" || (current.state === "dispatching" && current.dispatchConsumed === false))) throw error;
  await assertClaim(db, address, lease, revision, runtime);
  // Generic conflicts are not evidence that authority moved. Recheck only the specific authority whose refusal can end this action.
  const gone = await approvalGone(db, address, payload, runtime, error);
  let studyGone = error instanceof StudioStudyAuthorizationMoved;
  if (!studyGone && payload.operationClass === "board-study" && error instanceof StateConflict) {
   try { await studyDispatchFence(db, address, lease.actionId, payload, runtime.release); }
   catch (again) {
    if (again instanceof StudioStudyAuthorizationMoved || again instanceof StudioAdmissionHeld) studyGone = true;
    else throw again;
   }
  }
  const declined = payload.assetGenerationRequestId !== undefined && (await readStudioAssetFee(db, address.accountId, lease.actionId))?.declined != null;
  // A freeform asset's unconsumed permit proves it did not start; closing it lets the owner make it again.
  const assetPermitRefused = payload.assetGenerationRequestId !== undefined && payload.operationClass !== "board-study" && error instanceof StateConflict;
  if (!(error instanceof StudioCatalogChanged || error instanceof StudioRightsHeld || gone || studyGone || declined || assetPermitRefused)) throw error;
  await operations.cancelReservedOperation(operation.id, { guard: guardClaim(address, lease, revision, runtime), unconsumedDispatch: true, ...(error instanceof StudioCatalogChanged ? { reason: "catalog_changed" as const } : gone ? { reason: gone } : {}) });
  if (error instanceof StudioCatalogChanged) return release(db, address, lease, revision, runtime, "nothing");
  if (gone) return finish(db, address, lease, revision, runtime, { outcome: "held", reason: "prohibition", detail: gone === "listening_acceptance_gone" ? STUDIO_LISTENING_ACCEPTANCE_HELD_DETAIL : STUDIO_GREENLIGHT_HELD_DETAIL });
  if (studyGone) return finish(db, address, lease, revision, runtime, { outcome: "held", reason: "prohibition", detail: "The storyboard study or its authorization changed. Nothing was sent." });
  if (declined) await armDeclinedAssetCompletion(db, address, lease, revision, runtime);
  const finished = await finish(db, address, lease, revision, runtime, error instanceof StudioRightsHeld && !declined ? { outcome: "held", reason: error.reason, detail: error.detail } : { outcome: "not_submitted", operationId: operation.id }, declined);
  if (declined) await closeDeclinedAsset(db, address, payload, lease.actionId, runtime);
  return finished;
 }
 const fetchState = { refusal: null } as StudioMediaFetchState;
 let sent: StudioSendResult;
 let refusedAtWire: "greenlight_gone" | "listening_acceptance_gone" | null = null;
 let recordingInputRefused = false;
 let pictureInputRefused = false;
 let studyWireError: unknown = null;
 try {
  sent = await withHostedExecution(() => withHostedSpendAuthority(async (transport) => {
   if (operationTransportDigest(transport) !== prepared.transportDigest) throw new StateConflict("media submit differs from its authorized transport");
   await assertClaim(db, address, lease, revision, runtime);
   if (await db.transaction((tx) => studioProviderInputHasRecording(tx, address, mediaConsentScope(payload)))) {
    recordingInputRefused = true;
    throw new StateConflict("recording-derived provider input is prohibited");
   }
   try { await studyDispatchFence(db, address, lease.actionId, payload, runtime.release); }
   catch (error) { studyWireError = error; throw error; }
   try { await pictureDispatchFence(db, address, payload, runtime.release); }
   catch (error) {
    if (error instanceof StateConflict || error instanceof StudioAdmissionHeld) pictureInputRefused = true;
    throw error;
   }
   // A paid animatic source is sent only while the board's greenlight stands, asked last: in the continuation that makes the request.
   if (payload.requiresGreenlight === true) {
    try { await assertGreenlightAtWire(db, address, runtime.release, payload); }
    catch (error) {
     if (error instanceof StudioGreenlightGone) refusedAtWire = "greenlight_gone";
     if (error instanceof StudioListeningAcceptanceGone) refusedAtWire = "listening_acceptance_gone";
     throw error;
    }
   }
  }, () => runtime.transport.send({ operationClass: payload.operationClass, transport: prepared.transport, handle: prepared.handle }, sendContext(address, operation, payload, key, runtime, lease, fetchState))));
 } catch (error) {
  if (studyWireError !== null && !(studyWireError instanceof StudioStudyAuthorizationMoved)) throw studyWireError;
  sent = { providerJobId: null, failed: error instanceof Error ? error.message : String(error) };
 }
 if (studyWireError instanceof StudioStudyAuthorizationMoved) {
  await operations.cancelReservedOperation(operation.id, { guard: guardClaim(address, lease, revision, runtime), refusedBeforeWire: sendPermit });
  return finish(db, address, lease, revision, runtime, { outcome: "held", reason: "prohibition", detail: "The storyboard study or its authorization changed. Nothing was sent." });
 }
 if (pictureInputRefused) {
  await operations.cancelReservedOperation(operation.id, { guard: guardClaim(address, lease, revision, runtime), refusedBeforeWire: sendPermit });
  return finish(db, address, lease, revision, runtime, { outcome: "held", reason: "prohibition", detail: "The picture approval or edit base changed. Nothing was sent." });
 }
 if (recordingInputRefused) {
  await operations.cancelReservedOperation(operation.id, { guard: guardClaim(address, lease, revision, runtime), refusedBeforeWire: sendPermit });
  return finish(db, address, lease, revision, runtime, { outcome: "held", reason: "prohibition", detail: "Recording-derived provider inputs are unavailable. Nothing was sent." });
 }
 // The authority threw ahead of the scope's one request, so none was made: the consumed permit is released, and the source is held as it is at admission.
 if (refusedAtWire) {
  await operations.cancelReservedOperation(operation.id, { guard: guardClaim(address, lease, revision, runtime), refusedBeforeWire: sendPermit, reason: refusedAtWire });
  return finish(db, address, lease, revision, runtime, { outcome: "held", reason: "prohibition", detail: refusedAtWire === "listening_acceptance_gone" ? STUDIO_LISTENING_ACCEPTANCE_HELD_DETAIL : STUDIO_GREENLIGHT_HELD_DETAIL });
 }
 try {
  if (sent.providerJobId !== null) await operations.recordAcknowledgement(sendPermit, sent.providerJobId, operationInputDigest({ providerJobId: sent.providerJobId, transportDigest: prepared.transportDigest }), { guard: guardClaim(address, lease, revision, runtime) });
  if ("receipt" in sent && sent.receipt !== undefined) await captureStudioSynchronousReceipt(db, address.accountId, operation, sendPermit.nonce, sent.receipt, guardClaim(address, lease, revision, runtime));
  if (fetchState.refusal !== null) {
   const nonce = sendPermit.nonce;
   if (sent.providerJobId === null) await db.transaction(async (tx) => {
    const path = hostedOperationPath(address.accountId, operation.id);
    const current = await tx.get<ProviderOperation>(path);
    if (current === null || current.id !== operation.id || current.productionId !== address.productionId || current.dispatchNonce !== nonce) throw new StateConflict("media operation moved");
    await guardClaim(address, lease, revision, runtime)(tx, current);
    if (current.state === "unknown") return;
    if (current.state !== "dispatching" || current.dispatchConsumed !== true) throw new StateConflict("media dispatch moved");
    const transition = await prepareOperationIndexTransition(tx, address.accountId, current, "unknown");
    tx.set(path, { ...current, state: "unknown" } satisfies ProviderOperation);
    transition();
   });
   return await finish(db, address, lease, revision, runtime, { outcome: "held", reason: "route_unavailable", detail: fetchState.refusal.detail, ...(sent.providerJobId === null ? {} : { route: "D" as const }) });
  }
  if ("failed" in sent) {
   if (sent.providerJobId === null) {
    await operations.markUnknown(sendPermit);
    return await finish(db, address, lease, revision, runtime, { outcome: "held", reason: "submission_unknown", detail: "The provider may have received this request. Its reservation remains until it is resolved." });
   }
   return await finish(db, address, lease, revision, runtime, { outcome: "held", reason: "submission_unknown", detail: "The provider returned a job id, then the send reported a failure. Its outcome is unknown. The reservation remains until it is resolved.", route: "E" });
  }
  if ("pending" in sent) return await release(db, address, lease, revision, runtime, "sent");
  const source = "file" in sent.result ? await checkedStudioSpooledFile(sent.result.file) : sent.result.bytes;
  return await finishResult(db, address, lease, revision, runtime, payload, { ...operation, dispatchNonce: sendPermit.nonce, providerJobId: sent.providerJobId }, source, sent.result.mediaType, "file" in sent.result ? sent.result.file.bytes : undefined);
 } finally {
  if ("result" in sent && "file" in sent.result) await sent.result.file.dispose();
 }
}

async function assetFeeMembership(db: StateDatabase, address: StudioAddress, actionId: string): Promise<PreparedActionOperationMembership | undefined> {
 const head = await db.get<ActionOperationIndex>(hostedActionOperationIndexPath(address.accountId, actionId));
 return head !== null ? prepareActionOperationMembership(db, address.accountId, address.productionId, actionId) : undefined;
}

async function closeDeclinedAsset(db: StateDatabase, address: StudioAddress, payload: StudioMediaActionPayload, actionId: string, runtime: Pick<StudioMediaRuntime, "clock">): Promise<void> {
 if (payload.assetGenerationRequestId === undefined || address.productionId !== STUDIO_LIBRARY_PRODUCTION_ID) throw new StateConflict("asset request unavailable");
 await recoverDeclinedStudioAssetGeneration(db, address.accountId, actionId, (runtime.clock ?? Date.now)());
}

/**
 * A finished freeform make becomes its pending proposal in the advance that finishes it. The result is recorded first, so
 * a crash between the two leaves the action finished with its request active, and the next advance comes back here. A made
 * request answers with the proposal it made. A refused result or cast ends the make as abandoned, and the advance settles.
 * A proposal the writer refuses throws; the third refusal in a row ends the make the same way. Any other failure throws and
 * leaves the make active: the next advance or asset read proposes it.
 */
async function proposeFinishedMake(db: StateDatabase, address: StudioAddress, actionId: string, payload: StudioMediaActionPayload, runtime: StudioMediaRuntime): Promise<void> {
 const requestId = payload.assetGenerationRequestId;
 if (address.productionId !== STUDIO_LIBRARY_PRODUCTION_ID || requestId === undefined) return;
 const action = await db.get<Action>(hostedActionPath(address.accountId, actionId));
 const outcome = action?.result as unknown as StudioMediaOutcome | null | undefined;
 if (action?.status !== "succeeded" || outcome?.outcome !== "result") return;
 const request = await readStudioAssetGenerationRequest(db, address.accountId, requestId);
 if (request === null || (request.status !== "active" && request.status !== "made")) return;
 const owner = { accountId: address.accountId, productionId: address.productionId, unitId: payload.logicalStepId, operation: payload.operationClass };
 const artifacts = runtime.resultStore?.(owner, async () => undefined) ?? runtime.artifacts;
 try {
  await proposeStudioMadeAsset({ db, ...(runtime.clock === undefined ? {} : { clock: runtime.clock }) }, address.accountId, { requestId, actionId, artifacts });
 } catch (error) {
  if (!isRecordedMadeAssetRefusal(error)) throw error; // the refusal is recorded: the make is abandoned and its action failed
 }
}

/** A safe re-admission updates the action's ordinal before another operation can reserve. */
async function advanceAssetOrdinal(db: StateDatabase, address: StudioAddress, lease: Lease, revision: number, runtime: StudioMediaRuntime, payload: StudioMediaActionPayload): Promise<StudioMediaActionPayload> {
 const id = await currentHostedOperationId(db, address.accountId, address.productionId, payload.logicalStepId);
 const previous = await db.get<ProviderOperation>(hostedOperationPath(address.accountId, id));
 if (previous?.parentActionId !== lease.actionId || previous.state !== "not_submitted" || previous.notSubmittedReason !== "catalog_changed") return payload;
 const next = (previous.admissionOrdinal ?? 0) + 1;
 if (!Number.isSafeInteger(next)) throw new StateConflict("asset admission ordinal overflow");
 if (payload.expectedOrdinal === next) return payload;
 if (payload.expectedOrdinal !== (previous.admissionOrdinal ?? 0)) throw new StateConflict("asset admission ordinal moved");
 const updated = { ...payload, expectedOrdinal: next };
 await db.transaction(async (tx) => {
  const production = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  const action = await tx.get<Action>(hostedActionPath(address.accountId, lease.actionId));
  const current = await tx.get<ProviderOperation>(hostedOperationPath(address.accountId, id));
  if (production === null || production.revision !== revision || current === null || current.parentActionId !== lease.actionId ||
   current.state !== "not_submitted" || current.notSubmittedReason !== "catalog_changed" || (current.admissionOrdinal ?? 0) + 1 !== next ||
   action === null || studioDigest(action.payload) !== studioDigest(asJson(payload))) throw new StateConflict("asset admission moved");
  assertStudioLease(action, lease, address.productionId, (runtime.clock ?? Date.now)(), runtime.maxClockSkewMs);
  if (payload.assetGenerationRequestId === undefined) throw new StateConflict("asset request unavailable");
  await assertStudioAssetGenerationRequestCurrent(tx, address.accountId, payload.assetGenerationRequestId);
  tx.set(hostedActionPath(address.accountId, lease.actionId), { ...action, payload: asJson(updated) });
 });
 return updated;
}

function sameAssetQuoteBinding(previous: StudioAssetFeeQuote, next: StudioAssetFeeQuote): boolean {
 return previous.operationClass === next.operationClass && previous.provider === next.provider && previous.model === next.model &&
  previous.endpointId === next.endpointId && previous.requestDigest === next.requestDigest && previous.transportDigest === next.transportDigest &&
  previous.capMicros === next.capMicros && previous.quoteSource === next.quoteSource && previous.catalogRevision === next.catalogRevision;
}

/** Quote an issued asset once, wait for approval, then freshly price only that approved model. */
async function admitAssetAndDispatch(db: StateDatabase, address: StudioAddress, lease: Lease, revision: number, runtime: StudioMediaRuntime, originalPayload: StudioMediaActionPayload): Promise<StudioMediaStep> {
 const requestId = originalPayload.assetGenerationRequestId;
 if (requestId === undefined) throw new StateConflict("asset request unavailable");
 const fee = await readStudioAssetFee(db, address.accountId, lease.actionId);
 if (fee?.declined != null) throw new StateConflict("asset fee was declined");
 if (fee !== null && fee.approval === null) {
  // A grant withdrawn since the quote was made shows as a hold on that quote, not as a quote that waits for a signature it cannot get.
  try {
   await db.transaction(async (tx) => {
    await assertStudioAssetRights(tx, address.accountId, await assertStudioAssetGenerationRequestCurrent(tx, address.accountId, requestId), (runtime.clock ?? Date.now)());
    // The licence covers the make: a hold an earlier look recorded is over, and the quote waits for its signature again.
    const production = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
    const path = hostedActionPath(address.accountId, lease.actionId);
    const action = await tx.get<Action>(path);
    if (production === null || production.revision !== revision) throw new StateConflict("media claim moved");
    assertStudioLease(action, lease, address.productionId, (runtime.clock ?? Date.now)(), runtime.maxClockSkewMs);
    if (action.result !== null) tx.set(path, { ...action, result: null });
   });
  }
  catch (error) {
   if (error instanceof StudioRightsHeld) return holdAsset(db, address, lease, revision, runtime, { outcome: "held", reason: error.reason, detail: error.detail });
   throw error;
  }
  return release(db, address, lease, revision, runtime, "nothing");
 }
 const membership = await assetFeeMembership(db, address, lease.actionId);
 const history = await db.transaction((tx) => verifyStudioAssetFeeHistoryInTransaction(tx, address.accountId, { actionId: lease.actionId, ...(membership === undefined ? {} : { membership }) }));
 if (studioDigest(history.fee) !== studioDigest(fee)) throw new StateConflict("asset fee moved before pricing");
 const payload = await advanceAssetOrdinal(db, address, lease, revision, runtime, originalPayload);
 const pin = fee?.approval ? { provider: fee.quote.provider, model: fee.quote.model } : undefined;
 let prepared: PreparedStudioAdmission<StudioMediaRequest, StudioMediaActionPayload>;
 try { prepared = await prepareMedia(db, address, payload, lease.actionId, lease, revision, runtime, pin); }
 catch (error) {
  if (error instanceof StudioAdmissionHeld) return holdAsset(db, address, lease, revision, runtime, { outcome: "held", reason: error.reason, detail: error.detail });
  if (error instanceof StudioControllerRefused) return holdAsset(db, address, lease, revision, runtime, { outcome: "held", reason: "route_unavailable", detail: error.message });
  throw error;
 }
 const cap = await capIn(db, address.accountId, payload.operationClass);
 if (cap.kind !== "set") throw new StateConflict("operation cap unavailable or changed");
 const quote: StudioAssetFeeQuote = {
  operationClass: prepared.operationClass, provider: prepared.quote.provider, model: prepared.quote.model, endpointId: prepared.quote.endpointId,
  requestDigest: prepared.requestDigest, transportDigest: prepared.transportDigest, maximumMicros: prepared.quote.maximumMicros,
  capMicros: cap.maxOperationMicroUsd, quoteSource: prepared.quote.quoteSource, catalogRevision: prepared.quote.catalogRevision,
  quotedAtMs: (runtime.clock ?? Date.now)(),
 };
 const remaining = fee?.approval ? Math.max(0, fee.approval.maximumMicros - history.usedMicros) : 0;
 if (fee === null || fee.approval === null || !sameAssetQuoteBinding(fee.quote, quote) || quote.maximumMicros > remaining) {
  try {
   await db.transaction(async (tx) => {
    const production = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
    const action = await tx.get<Action>(hostedActionPath(address.accountId, lease.actionId));
    if (production === null || production.revision !== revision) throw new StateConflict("media claim moved");
    assertStudioLease(action, lease, address.productionId, (runtime.clock ?? Date.now)(), runtime.maxClockSkewMs);
    const trusted = await authorityOf(db, address, runtime, prepared).quote(tx, { production, action, lease, preparedAuthority: prepared, logicalStepId: payload.logicalStepId, inputBindingDigest: prepared.requestDigest });
    if (studioDigest(trusted) !== studioDigest(prepared.quote)) throw new StateConflict("asset quote changed");
    const currentCap = await capIn(tx, address.accountId, payload.operationClass);
    if (currentCap.kind !== "set" || currentCap.maxOperationMicroUsd !== quote.capMicros) throw new StateConflict("operation cap changed during quote");
    const next = await prepareStudioAssetFeeQuoteInTransaction(tx, address.accountId, { requestId, quote, expectedRevision: fee?.revision ?? null, ...(membership === undefined ? {} : { membership }) });
    next.commit();
    if (action.result !== null) tx.set(hostedActionPath(address.accountId, lease.actionId), { ...action, result: null });
   });
  } catch (error) {
   // The make's source licence was withdrawn while it was quoted: nothing was quoted for the owner to sign, so the make is held with the sentence.
   if (error instanceof StudioRightsHeld) return holdAsset(db, address, lease, revision, runtime, { outcome: "held", reason: error.reason, detail: error.detail });
   throw error;
  }
  return release(db, address, lease, revision, runtime, "nothing");
 }
 if (fee.approval.operationIds.length > 0) {
  prepared = { ...prepared, quote: { ...prepared.quote, readmissionBound: { ceilingMicros: fee.approval.maximumMicros, operationIds: fee.approval.operationIds } } };
 }
 await db.transaction(async (tx) => {
  const path = hostedActionOperationIndexPath(address.accountId, lease.actionId);
  const index = await tx.get(path);
  const production = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  const action = await tx.get<Action>(hostedActionPath(address.accountId, lease.actionId));
  if (production === null || production.revision !== revision) throw new StateConflict("media claim moved");
  assertStudioLease(action, lease, address.productionId, (runtime.clock ?? Date.now)(), runtime.maxClockSkewMs);
  if (index === null) tx.create(path, emptyActionOperationIndex(address.productionId, lease.actionId));
  if (action.result !== null) tx.set(hostedActionPath(address.accountId, lease.actionId), { ...action, result: null });
 });
 let result;
 try { result = await operationsOf(db, address, runtime, prepared).beginOperation({ productionId: address.productionId, expectedRevision: revision, lease, logicalStepId: payload.logicalStepId, inputBindingDigest: prepared.requestDigest }); }
 catch (error) {
  // A withdrawal that lands before the reservation stops it inside the transaction: nothing was reserved, so the make is held with the sentence.
  if (error instanceof StudioRightsHeld) return holdAsset(db, address, lease, revision, runtime, { outcome: "held", reason: error.reason, detail: error.detail });
  throw error;
 }
 if (result.disposition !== "send") throw new StateConflict("media operation is already in flight");
 return dispatch(db, address, lease, revision, runtime, payload, result.operation, prepared);
}

async function admitAndDispatch(db: StateDatabase, address: StudioAddress, lease: Lease, revision: number, runtime: StudioMediaRuntime, payload: StudioMediaActionPayload): Promise<StudioMediaStep> {
 if (address.productionId === STUDIO_LIBRARY_PRODUCTION_ID) return admitAssetAndDispatch(db, address, lease, revision, runtime, payload);
 let prepared: PreparedStudioAdmission<StudioMediaRequest, StudioMediaActionPayload>;
 try { prepared = await prepareMedia(db, address, payload, lease.actionId, lease, revision, runtime); }
 catch (error) {
  if (error instanceof StudioAdmissionHeld) return finish(db, address, lease, revision, runtime, { outcome: "held", reason: error.reason, detail: error.detail });
  if (error instanceof StudioControllerRefused) return finish(db, address, lease, revision, runtime, { outcome: "held", reason: "route_unavailable", detail: error.message });
  throw error;
 }
 await db.transaction(async (tx) => {
  const path = hostedActionOperationIndexPath(address.accountId, lease.actionId);
  if ((await tx.get(path)) === null) tx.create(path, emptyActionOperationIndex(address.productionId, lease.actionId));
 });
 let result: Awaited<ReturnType<OperationRepository["beginOperation"]>>;
 try { result = await operationsOf(db, address, runtime, prepared).beginOperation({ productionId: address.productionId, expectedRevision: revision, lease, logicalStepId: payload.logicalStepId, inputBindingDigest: prepared.requestDigest }); }
 catch (error) {
  // The price confirmed for the call that started this job has no room left for it: nothing was reserved or sent.
  if (error instanceof StudioCallBudgetExceeded || error instanceof StudioConfirmedPriceRequired) return finish(db, address, lease, revision, runtime, { outcome: "held", reason: "spend_refused", detail: error.message });
  if (error instanceof StudioStudyAuthorizationMoved) return finish(db, address, lease, revision, runtime, { outcome: "held", reason: "prohibition", detail: "The storyboard study or its authorization changed. Nothing was sent or reserved." });
  // A withdrawal that lands before the reservation stops it inside the transaction: nothing was reserved, so the work is held with the sentence.
  if (error instanceof StudioRightsHeld) return finish(db, address, lease, revision, runtime, { outcome: "held", reason: error.reason, detail: error.detail });
  if (error instanceof StudioListeningAcceptanceGone) return finish(db, address, lease, revision, runtime, { outcome: "held", reason: "prohibition", detail: STUDIO_LISTENING_ACCEPTANCE_HELD_DETAIL });
  throw error;
 }
 if (result.disposition !== "send") throw new StateConflict("media operation is already in flight");
 return dispatch(db, address, lease, revision, runtime, payload, result.operation, prepared);
}

/** Claim and advance exactly one media action. A consumed dispatch is never submitted a second time. */
export async function advanceStudioMediaJob(db: StateDatabase, address: StudioAddress, actionId: string, runtime: StudioMediaRuntime): Promise<StudioMediaStep> {
 const action = await db.get<Action>(hostedActionPath(address.accountId, actionId));
 const payload = payloadOf(action, address);
 if (action!.status === "succeeded" || action!.status === "failed") {
  if (address.productionId === STUDIO_LIBRARY_PRODUCTION_ID && payload.assetGenerationRequestId !== undefined && (await readStudioAssetFee(db, address.accountId, actionId))?.declined != null) await closeDeclinedAsset(db, address, payload, actionId, runtime);
  await proposeFinishedMake(db, address, actionId, payload, runtime);
  return { kind: "nothing", nextAtMs: null };
 }
 if (address.productionId === STUDIO_LIBRARY_PRODUCTION_ID && payload.assetGenerationRequestId !== undefined && (await readStudioAssetFee(db, address.accountId, actionId))?.declined != null) {
  await cancelStudioMediaJob(db, address, actionId, runtime);
  return { kind: "finished", nextAtMs: null };
 }
 if ((action!.releaseHoldId !== undefined || action!.studioStudySource !== undefined) && !await studioActionAdmitted(db, address, action!, runtime.expectedWorkEpoch ?? null)) {
  throw new StateConflict("released study is not admitted");
 }
 const production = await db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
 if (production === null) throw new StateConflict("media production not found");
 const repository = new ProductionRepository(db, address.accountId, { clock: runtime.clock ?? Date.now, maxClockSkewMs: runtime.maxClockSkewMs });
 let lease: Lease | null;
 if (runtime.claimDeadlineMs === undefined) {
  lease = await repository.claim(address.productionId, actionId, production.revision, runtime.workerId, randomUUID(), runtime.leaseMs, runtime.expectedWorkEpoch);
 } else {
  const deadline = runtime.claimDeadlineMs;
  if (!Number.isSafeInteger(deadline) || deadline < 0) throw new StateConflict("invalid media claim deadline");
  const expired = Symbol("media claim deadline");
  const clock = runtime.clock ?? Date.now;
  const claimRepository = new ProductionRepository(db, address.accountId, {
   maxClockSkewMs: runtime.maxClockSkewMs, clock: () => {
    const now = clock();
    if (now >= deadline) throw expired;
    return now;
   }
  });
  try { lease = await claimRepository.claim(address.productionId, actionId, production.revision, runtime.workerId, randomUUID(), runtime.leaseMs, runtime.expectedWorkEpoch); }
  catch (error) { if (error === expired) return { kind: "nothing", nextAtMs: null }; throw error; }
 }
 if (lease === null) return { kind: "nothing", nextAtMs: null };
 const work = async (lease: Lease): Promise<StudioMediaStep> => {
  try {
   const operation = await ownOperation(db, address, actionId, payload);
   if (operation === null) {
    if (payload.priorOutcome !== undefined) {
     await assertPriorResult(db, address, payload.logicalStepId, payload.inputDigest, payload.result, payload.priorOutcome);
     return await finish(db, address, lease, production.revision, runtime, payload.priorOutcome);
    }
    return await admitAndDispatch(db, address, lease, production.revision, runtime, payload);
   }
   const stale = address.productionId !== STUDIO_LIBRARY_PRODUCTION_ID && (payload.result.type === "shot-still" || payload.result.type === "take" || payload.operationClass === "board-study")
    ? await readStalePictureResult(db, address, actionId, operation) : null;
   if (stale !== null) return await finishStalePictureResult(db, address, lease, production.revision, runtime, operation, stale);
   if (payload.operationClass === "board-study" && operation.dispatchConsumed === true) {
    const publication = await readStudyPublication(db, address, operation, payload);
    if (publication !== null) return await finishPublishedStudy(db, address, lease, production.revision, runtime, payload, operation, publication);
    const receipt = await readStudioOperationResult(db, address, operation);
    if (receipt !== null) return await finishResult(db, address, lease, production.revision, runtime, payload, operation, null, receipt.mediaType, undefined, receipt);
   }
   if (operation.state === "result_ready" || operation.state === "settled") return await resumeResult(db, address, lease, production.revision, runtime, payload, operation);
   if (operation.state === "acknowledged") return await poll(db, address, lease, production.revision, runtime, payload, operation);
   if (operation.state === "not_submitted") {
    if (operation.notSubmittedReason === "catalog_changed" || payload.expectedOrdinal === (operation.admissionOrdinal ?? 0) + 1) return await admitAndDispatch(db, address, lease, production.revision, runtime, payload);
    // A permit released because the greenlight was gone, by a worker that died before it ended the action, ends as the same hold.
    if (operation.notSubmittedReason === "greenlight_gone") return await finish(db, address, lease, production.revision, runtime, { outcome: "held", reason: "prohibition", detail: STUDIO_GREENLIGHT_HELD_DETAIL });
    if (operation.notSubmittedReason === "listening_acceptance_gone") return await finish(db, address, lease, production.revision, runtime, { outcome: "held", reason: "prohibition", detail: STUDIO_LISTENING_ACCEPTANCE_HELD_DETAIL });
    return await finish(db, address, lease, production.revision, runtime, { outcome: "not_submitted", operationId: operation.id });
   }
   if (operation.state === "unknown" || (operation.state === "dispatching" && operation.dispatchConsumed === true)) {
    const recorded = await readStudioArtifact(db, { ...address, artifactId: payload.result.artifactId });
    if (recorded?.revision.operationId === operation.id) return await resumeResult(db, address, lease, production.revision, runtime, payload, operation);
    if (operation.state === "dispatching") await operationsOf(db, address, runtime).markUnknown({ operationId: operation.id, nonce: operation.dispatchNonce ?? "" });
    return await finish(db, address, lease, production.revision, runtime, { outcome: "held", reason: "submission_unknown", detail: "The provider may have received this request. Its reservation remains until it is resolved." });
   }
   let rebuilt: MediaDispatchable | null = null;
   try {
    const audioPlan = await audioMediaPlanInput(db, address);
    const bound = await graphBinding(db, address, payload.operationClass, payload.result, payload.unit.kind, runtime.release, payload.draft);
    if (bound !== null && (payload.artifactInputDigest !== bound.digest || studioDigest(payload.result.inputs) !== studioDigest(withAudioPlan(bound.inputs, audioPlan)))) throw new StateConflict("graph-bound inputs moved");
    const draft = await trustedDraft(db, address, payload, runtime);
    const request: StudioMediaRequest = { ...draft, schemaVersion: 1, operationClass: payload.operationClass, provider: operation.provider, model: operation.model };
    const requestDigest = operationInputDigest(request as unknown as Json);
    const ready = await runtime.transport.prepare(request, prepareContext(db, address, lease, production.revision, runtime, operation.id, { endpointId: operation.endpointId ?? operation.provider, operationClass: operation.operationClass ?? payload.operationClass, provider: operation.provider, model: operation.model }, operation.transportDigest));
    const transportDigest = operationTransportDigest(ready.transport);
    if (ready.operationClass === payload.operationClass && (operation.endpointId === undefined || ready.transport.endpointId === operation.endpointId) && requestDigest === operation.requestDigest && transportDigest === operation.transportDigest) rebuilt = { requestDigest, transport: ready.transport, transportDigest, handle: ready.handle };
   } catch (error) {
    if (!(error instanceof StudioAdmissionHeld || error instanceof StateConflict)) throw error;
   }
   if (rebuilt === null) {
    await operationsOf(db, address, runtime).cancelReservedOperation(operation.id, { guard: guardClaim(address, lease, production.revision, runtime), unconsumedDispatch: true });
    return await finish(db, address, lease, production.revision, runtime, { outcome: "not_submitted", operationId: operation.id });
   }
   const permit = operation.state === "dispatching" ? { operationId: operation.id, nonce: operation.dispatchNonce ?? "" } : undefined;
   return await dispatch(db, address, lease, production.revision, runtime, payload, operation, rebuilt, permit);
  } catch (error) {
   try { await repository.release(address.productionId, production.revision, lease); } catch { /* A completed or superseded claim cannot be released. */ }
   throw error;
  }
 };
 const heldLease = lease;
 const step = runtime.withClaimScope === undefined ? await work(heldLease) : await runtime.withClaimScope(heldLease, () => work(heldLease));
 if (step.kind === "finished") await proposeFinishedMake(db, address, actionId, payload, runtime);
 return step;
}

/** Cancel only when the request is known not to have been sent. */
export async function cancelStudioMediaJob(db: StateDatabase, address: StudioAddress, actionId: string, runtime: StudioMediaRuntime): Promise<StudioMediaJobView> {
 const action = await db.get<Action>(hostedActionPath(address.accountId, actionId));
 const payload = payloadOf(action, address);
 if (action!.status === "succeeded" || action!.status === "failed") throw new StateConflict("a completed media job cannot be cancelled");
 if (address.productionId === STUDIO_LIBRARY_PRODUCTION_ID) {
  if (payload.assetGenerationRequestId === undefined) throw new StateConflict("asset request unavailable");
  await db.transaction((tx) => verifyStudioAssetFeeDeclineInTransaction(tx, address.accountId, { actionId, requestId: payload.assetGenerationRequestId! }));
 }
 const production = await db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
 if (production === null) throw new StateConflict("media production not found");
 const repository = new ProductionRepository(db, address.accountId, { clock: runtime.clock ?? Date.now, maxClockSkewMs: runtime.maxClockSkewMs });
 const lease = await repository.claim(address.productionId, actionId, production.revision, runtime.workerId, randomUUID(), runtime.leaseMs);
 if (lease === null) throw new StateConflict("media job is currently claimed");
 try {
  const operation = await ownOperation(db, address, actionId, payload);
  if (operation !== null) {
   if (!(operation.state === "not_submitted" || operation.state === "reserved" || (operation.state === "dispatching" && operation.dispatchConsumed === false))) throw new StateConflict("the operation was dispatched and cannot be cancelled");
   if (operation.state !== "not_submitted") await operationsOf(db, address, runtime).cancelReservedOperation(operation.id, {
    guard: async (tx, current) => {
     await guardClaim(address, lease, production.revision, runtime)(tx, current);
     if (address.productionId === STUDIO_LIBRARY_PRODUCTION_ID) await verifyStudioAssetFeeDeclineInTransaction(tx, address.accountId, { actionId, requestId: payload.assetGenerationRequestId! });
    },
    unconsumedDispatch: true,
   });
  }
  const declined = address.productionId === STUDIO_LIBRARY_PRODUCTION_ID;
  if (declined) await armDeclinedAssetCompletion(db, address, lease, production.revision, runtime);
  await finish(db, address, lease, production.revision, runtime, { outcome: "not_submitted", operationId: operation?.id ?? null }, declined);
  if (declined) await closeDeclinedAsset(db, address, payload, actionId, runtime);
  return await readStudioMediaJob(db, address, actionId);
 } catch (error) {
  try { await repository.release(address.productionId, production.revision, lease); } catch { /* A completed or superseded claim cannot be released. */ }
  throw error;
 }
}

/** Read the stored action and its own operation, never an unrelated step's operation. */
export async function readStudioMediaJob(db: StateDatabase, address: StudioAddress, actionId: string): Promise<StudioMediaJobView> {
 const action = await db.get<Action>(hostedActionPath(address.accountId, actionId));
 const payload = payloadOf(action, address);
 const operation = await ownOperation(db, address, actionId, payload);
 const outcome = action!.result as unknown as StudioMediaOutcome | null;
 const fee = payload.assetGenerationRequestId === undefined ? null : await readStudioAssetFee(db, address.accountId, actionId);
 if (fee !== null && fee.identity.requestId !== payload.assetGenerationRequestId) throw new StateConflict("asset fee request changed");
 const feeStatus = fee === null ? null : fee.declined !== null ? "declined" : fee.approval === null ? "waiting_approval" : "approved";
 const state = outcome?.outcome === "held" ? "held"
  : (action!.status === "pending" || action!.status === "running") && feeStatus === "waiting_approval" ? "waiting_approval"
   : action!.status === "pending" ? "queued" : action!.status === "running" ? "running" : action!.status === "failed" ? "failed" : "done";
 return {
  actionId, state, outcome, operationId: operation?.id ?? null, quotedMicros: fee?.quote.maximumMicros ?? operation?.maximumMicros ?? null,
  ...(payload.assetGenerationRequestId === undefined ? {} : { fee: fee === null || feeStatus === null ? null : { revision: fee.revision, maximumMicros: fee.quote.maximumMicros, provider: fee.quote.provider, model: fee.quote.model, status: feeStatus } }),
 };
}
