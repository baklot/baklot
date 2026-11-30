import { createHash, randomUUID } from "node:crypto";
import { ZodError } from "zod";
import type { OtioTimeline } from "../../../../assembly/src/otio/schema.ts";
import { serializeOtio } from "../../../../assembly/src/otio/convert.ts";
import { ReviewMediaError, type ReviewMediaOutcome } from "../../../../bridge/src/inspection/review-media.ts";
import { REVIEW_MAX_FRAMES, REVIEW_MAX_WINDOWS, REVIEW_PROFILE_ID } from "../../../../bridge/src/review-profile.ts";
import { reviewMediaOutputsSchema, reviewMediaItemsSchema, reviewMediaItemsRefSchema, reviewMediaStagedFilesSchema, reviewMediaOutputsRefSchema, reviewMediaFilesRefSchema, reviewSoundSchema, studioReviewPartsDigest, REVIEW_SOUND_MAX_BYTES, REVIEW_WHOLE_AUDIO_MAX_BYTES, REVIEW_OUTPUTS_MAX_BYTES, REVIEW_FILES_MAX_BYTES, validateReviewMediaRecord, validateReviewMediaState, validateReviewSource, type ReviewMediaFailure, type ReviewMediaOutputs, type ReviewMediaRecord, type ReviewMediaState, type StudioReviewSource, type StudioReviewItems, type StudioReviewSound, type StudioReviewSoundEntry, type StudioReviewItem } from "../../../../core/src/studio/review-media.ts";
import { TRANSCRIBE_MAX_WAV_BYTES, TranscribeError } from "../../../../bridge/src/inspection/transcribe.ts";
import { REVIEW_MEDIA_TIMEOUT_MS, TRANSCRIBE_TIMEOUT_MS } from "../../../../bridge/src/sandbox-launch.ts";
import { GcsPreconditionError, type GcsObjectMetadata } from "../../../../core/src/gcs-driver.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath, hostedArtifactSourceGrantPath } from "../artifact-grants.ts";
import { hostedProductionPath, StateConflict, type Json, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget, canonicalStateJson, publishJsonValue, STATE_MUTATION_MAX_DOCUMENTS, StateValueIntegrityError, verifyPublishedJsonValue, type JsonValueRef, type StateScope } from "../state-values.ts";
import { prepareJsonValues, verifyPreparedJsonValues, type PreparedJsonValues } from "../state-prepared-values.ts";
import { encodeFirestoreDocument } from "../firestore-codec.ts";
import type { StudioPerson, StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { prepareStudioActJournal } from "./act-journal-store.ts";
import { captureStudioAudioConsent, studioAudioReviewConsent, studioAudioReviewSourceScope, type StudioAudioConsentScope, type StudioAudioConsentSnapshot } from "./audio/consent.ts";
import { assertStudioConsentFence, prepareStudioConsentFence, StudioConsentFenceMoved, StudioConsentHeld, withStudioConsentClearance, writeStudioDecision, type StudioConsentFence } from "./audio/consent-fence.ts";
import { readStudioCommission } from "./commission-store.ts";
import { assertStudioWorkActive, readStudioWorkFence } from "./resume-hold.ts";
import { armStudioSendPermit } from "./send-permit.ts";
import { parseStudioReviewSourceStagingName, parseStudioReviewStagingName, readStudioReviewSourceRecord, StudioMediaRefused, studioGrantedMediaFrom, studioMediaRef, studioReviewSourceFencePath, studioReviewSourcePath, studioReviewSourceStagingObjectName } from "./media-store.ts";
import type { StudioReviewSourceStagingName } from "./media-store.ts";
import type { StudioMediaLaunch, StudioMediaLaunchResult, StudioMediaJobs, StudioMediaOwner, StudioMediaReconciled, StudioMediaRuntime, StudioMediaStore, StudioReviewMediaTool, StudioReviewPromotionProof, StudioReviewSend, StudioStagedReviewFile, StudioStagedReviewSource, StudioStoredMedia } from "./media-ports.ts";
import { readStudioChangeSendReadiness } from "./change-send-index.ts";
import { readStudioReviewWorkIndex, STUDIO_REVIEW_WORK_FORMAT, STUDIO_REVIEW_WORK_MAX, StudioReviewWorkFullError, syncStudioReviewWork, writeStudioReviewWorkIndex } from "./review-media-index.ts";
import { buildStudioReviewTimeline, studioReviewTargetUrl } from "./review-timeline.ts";
import type { StageId, StudioMadeBy, StudioMediaRef, StudioStageNote, StudioStageView } from "./stage-view.ts";
import { isImportedState } from "./imported-kind.ts";

export type StudioReviewMediaState = ReviewMediaState;
export type StudioDerivedReviewMedia = ReviewMediaOutcome;
/** The wiring slice adds this field to the shared runtime. */
export type StudioReviewRuntime = StudioRuntime & { readonly media: StudioMediaRuntime };
export type StudioReviewJobRuntime = Pick<StudioRuntime, "db" | "clock"> & {
  readonly maxClockSkewMs?: number;
  readonly media: Pick<StudioMediaRuntime, "store" | "tool">;
};
export type StudioReviewJobDisposition = "claimed" | "committed" | "promotion_blocked" | "settled" | "busy" | "exhausted" | "lost";
export interface StudioReviewJobOptions {
  readonly runner: string;
  /** Missing epoch is a legacy execution and can only run before the first hold. */
  readonly epoch?: string | null;
  readonly launchAttempt?: string;
  readonly onDisposition?: (status: StudioReviewJobDisposition) => void;
}
export interface StudioReviewMediaRead { readonly record: ReviewMediaRecord; readonly state: StudioReviewMediaState }
export type StudioPlayerFocus = "picture" | "sound" | "screening" | "review" | "captions" | "takes" | "handoff" | "grade";
export interface StudioPlayerTimeline {
  readonly version: number;
  readonly label: string;
  readonly otio: StudioMediaRef;
  readonly media: Readonly<Record<string, StudioMediaRef>>;
}
export interface StudioPlayerSource {
  readonly stageId: StageId;
  readonly title: string;
  readonly focus: StudioPlayerFocus;
  readonly emphasize: readonly string[];
  readonly shotDetails: boolean;
  readonly range: readonly [number, number] | null;
  readonly current: number;
  readonly timelines: readonly StudioPlayerTimeline[];
  readonly pins: readonly StudioStageNote[];
  readonly state: "ready" | "preparing" | "failed" | "missing";
  readonly line: string;
  readonly records: readonly string[];
}
export interface StudioPlayerMadeInput {
  readonly stageId: StageId;
  readonly madeBy: StudioMadeBy;
  readonly title: string;
  readonly focus: StudioPlayerFocus;
  readonly versions: readonly number[];
  readonly emphasize?: readonly string[];
  readonly shotDetails?: boolean;
  readonly range?: readonly [number, number] | null;
}

export class StudioReviewMediaRefused extends Error {
  constructor(readonly code: "invalid_source" | "not_found" | "read_only", message: string) {
    super(message);
    this.name = "StudioReviewMediaRefused";
  }
}

async function assertAudioReviewConsent(tx: Pick<StateTransaction, "get">, address: StudioAddress, at: number, snapshot: StudioAudioConsentSnapshot, scope: StudioAudioConsentScope): Promise<void> {
  const fence: StudioConsentFence = snapshot.medium === "audio" ? { medium: "audio", snapshot, lineage: scope } : { medium: "picture" };
  await assertStudioConsentFence(tx, address, new Date(at).toISOString(), fence);
}

const LEASE_MS = 10 * 60 * 1000;
const RESTART_MS = 60 * 1000;
const LAUNCH_PERMIT_MS = 30_000;
const MAX_RESTART_MS = 60 * 60 * 1000;
const REVIEW_RECOVERY_LIMIT = 16;
const REVIEW_CLEANUP_LIMIT = STATE_MUTATION_MAX_DOCUMENTS - 1;
const MAX_SOURCE_JSON_BYTES = 64 * 1024 * 1024;
const ID = /^rm_[a-f0-9]{40}$/;
const ERROR_LINES: Readonly<Record<ReviewMediaFailure["code"], string>> = {
  source_missing: "A file this needs is missing.",
  source_unreadable: "A file could not be read.",
  too_long: "It is longer than the player can show.",
  worker_unavailable: "The studio's media tool did not answer.",
  invalid_source: "What this stage gave to show is not valid.",
};

function recordPath(address: StudioAddress, id: string): string {
  if (!ID.test(id)) throw new StudioReviewMediaRefused("not_found", "Review media not found");
  return `${hostedProductionPath(address.accountId, address.productionId)}/reviewMedia/${id}`;
}
function statePath(address: StudioAddress, id: string): string {
  return `${recordPath(address, id)}/state/current`;
}
/** A record deletion must first remove its generation-fenced staging objects, or retain this claim as a tombstone. */
function claimPath(address: StudioAddress, id: string): string {
  return `${recordPath(address, id)}/claim/current`;
}
function sourceAttemptPath(address: StudioAddress, id: string): string {
  return `${recordPath(address, id)}/sourceAttempt/current`;
}
function launchPath(address: StudioAddress, id: string): string {
  return `${recordPath(address, id)}/launch/current`;
}
interface LegacyReviewLaunch { readonly format: "studio-review-launch-v1"; readonly atMs: number; readonly attempts: number }
type TerminalLaunchOutcome = "succeeded" | "failed" | "cancelled";
interface PermittedReviewLaunch {
  readonly format: "studio-review-launch-v2";
  readonly atMs: number;
  readonly attempts: number;
  readonly attemptId: string;
  readonly epoch: string | null;
  readonly deadlineMs: number;
  readonly wireNonce?: string;
  readonly consumed?: boolean;
  /**
   * True when this attempt id was minted for this launch alone, so one request at most carries it. A ticket without it was written
   * by a launcher that reused the id when it retried: several executions may carry one id, and reading one by name says nothing of its siblings.
   */
  readonly exclusive?: boolean;
  /** What the send established: refused means no request reached the execution platform, so no execution exists. */
  readonly delivery?: "unconfirmed" | "accepted" | "refused";
  readonly nextAttemptAtMs?: number;
  /** The execution the accepted launch's Operation named, or the reconciliation found. Its name keys the outcome. */
  readonly execution?: string;
  /** What the execution platform showed once that execution ended. Only a terminal outcome is ever stored. */
  readonly outcome?: TerminalLaunchOutcome;
  readonly outcomeAtMs?: number;
  /** Set only with `outcome`, when an operator recorded the end on evidence instead of the platform showing it: the operator run that wrote it. */
  readonly retiredBy?: string;
}
type ReviewLaunch = LegacyReviewLaunch | PermittedReviewLaunch;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function checkedLaunch(value: unknown): ReviewLaunch | null {
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value) ||
    !("format" in value) || (value.format !== "studio-review-launch-v1" && value.format !== "studio-review-launch-v2") ||
    !("atMs" in value) || !Number.isSafeInteger(value.atMs) || (value.atMs as number) < 0 ||
    !("attempts" in value) || !Number.isSafeInteger(value.attempts) || (value.attempts as number) < 1) {
    throw new StateConflict("invalid review launch marker");
  }
  if (value.format === "studio-review-launch-v2" &&
    (!("attemptId" in value) || typeof value.attemptId !== "string" || !UUID.test(value.attemptId) ||
      !("epoch" in value) || (value.epoch !== null && (typeof value.epoch !== "string" || !UUID.test(value.epoch))) ||
      !("deadlineMs" in value) || !Number.isSafeInteger(value.deadlineMs) ||
      (value.deadlineMs as number) <= (value.atMs as number))) throw new StateConflict("invalid review launch permit");
  if (value.format === "studio-review-launch-v2" &&
    (("wireNonce" in value && (typeof value.wireNonce !== "string" || !UUID.test(value.wireNonce))) ||
      ("consumed" in value && typeof value.consumed !== "boolean") ||
      ("exclusive" in value && typeof value.exclusive !== "boolean") ||
      ("delivery" in value && value.delivery !== "unconfirmed" && value.delivery !== "accepted" && value.delivery !== "refused") ||
      ("nextAttemptAtMs" in value && (!Number.isSafeInteger(value.nextAttemptAtMs) || (value.nextAttemptAtMs as number) < 0)))) {
    throw new StateConflict("invalid review launch retry");
  }
  if (value.format === "studio-review-launch-v2" &&
    (("execution" in value && (typeof value.execution !== "string" || value.execution.length === 0 || Buffer.byteLength(value.execution, "utf8") > 500)) ||
      ("outcome" in value && value.outcome !== "succeeded" && value.outcome !== "failed" && value.outcome !== "cancelled") ||
      ("outcomeAtMs" in value && (!Number.isSafeInteger(value.outcomeAtMs) || (value.outcomeAtMs as number) < 0)) ||
      ("outcome" in value) !== ("outcomeAtMs" in value) ||
      ("retiredBy" in value && (typeof value.retiredBy !== "string" || value.retiredBy.length === 0 || Buffer.byteLength(value.retiredBy, "utf8") > 500 || !("outcome" in value))))) {
    throw new StateConflict("invalid review launch outcome");
  }
  return value as ReviewLaunch;
}
/**
 * The platform showed that the launch never started an execution (it refused the request), its execution ended, or an operator retired it
 * on evidence. A legacy marker never shows it. A worker never claims a review through a launch that ended: the studio launches the review
 * again by its own recovery, so a request that lands after the end finds nothing to claim (runStudioReviewMedia).
 */
function launchEnded(launch: ReviewLaunch | null): boolean {
  return launch?.format === "studio-review-launch-v2" && (launch.delivery === "refused" || launch.outcome !== undefined);
}
/** The launch's execution is over, or never existed, and no worker claimed it: nothing it started can still claim the review. */
function launchResolved(launch: ReviewLaunch | null): boolean {
  return launch?.format === "studio-review-launch-v2" && launch.consumed !== true && launchEnded(launch);
}
/**
 * How long after a launch's send permit lapsed an operator may retire it. The permit bounds the sender, not the platform: a request already
 * on the wire when its sender stopped is handled by the Cloud Run API within seconds, and one handled after this margin is far outside
 * anything the platform does. The margin is an assumption about that platform, not a guarantee from it, which is why a worker also refuses a
 * launch its marker says ended: a request that lands after the retirement finds no work to claim.
 */
export const STUDIO_REVIEW_LAUNCH_RETIRE_MARGIN_MS = 60 * 60 * 1000;
/** Everything a marker says, as one digest: a marker that differs in any member is another marker. */
function launchMarkerDigest(launch: PermittedReviewLaunch): string {
  return `sha256:${createHash("sha256").update(canonicalStateJson(launch), "utf8").digest("hex")}`;
}
interface ReviewLaunchPermitIndex {
  readonly format: "studio-review-launch-permits-v1";
  readonly entries: readonly { readonly id: string; readonly attemptId: string; readonly deadlineMs: number }[];
}
function launchPermitsPath(address: StudioAddress): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/reviewMediaLaunchPermits/current`;
}
async function readLaunchPermits(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<ReviewLaunchPermitIndex> {
  const raw = await reader.get<unknown>(launchPermitsPath(address));
  if (raw === null) return { format: "studio-review-launch-permits-v1", entries: [] };
  if (typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).sort().join(",") !== "entries,format" ||
    !("format" in raw) || raw.format !== "studio-review-launch-permits-v1" || !("entries" in raw) ||
    !Array.isArray(raw.entries) || raw.entries.length > STUDIO_REVIEW_WORK_MAX) throw new StateConflict("invalid review launch permit index");
  const ids = new Set<string>();
  for (const value of raw.entries) {
    if (typeof value !== "object" || value === null || Array.isArray(value) || Object.keys(value).sort().join(",") !== "attemptId,deadlineMs,id" ||
      typeof value.id !== "string" || !ID.test(value.id) || ids.has(value.id) ||
      typeof value.attemptId !== "string" || !UUID.test(value.attemptId) ||
      !Number.isSafeInteger(value.deadlineMs) || value.deadlineMs < 0) throw new StateConflict("invalid review launch permit index");
    ids.add(value.id);
  }
  return raw as ReviewLaunchPermitIndex;
}
function explicitlyUnlaunched(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    "format" in value && value.format === "studio-review-source-attempt-v1" &&
    "phase" in value && value.phase === "uploading" &&
    "token" in value && typeof value.token === "string" && value.token.length > 0;
}
function indexPath(address: StudioAddress, stageId: StageId, version: number): string {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(stageId) || !Number.isSafeInteger(version) || version < 1) throw new StudioReviewMediaRefused("invalid_source", "Invalid review version");
  return `${hostedProductionPath(address.accountId, address.productionId)}/reviewMediaIndex/${stageId}/versions/${String(version).padStart(20, "0")}`;
}
function checkedRecord(value: unknown, address: StudioAddress, id: string): ReviewMediaRecord {
  const checked = validateReviewMediaRecord(value);
  if (!checked.valid || checked.value.id !== id || checked.value.productionId !== address.productionId) throw new StateConflict("invalid review media record");
  return checked.value;
}
function checkedState(value: unknown): StudioReviewMediaState {
  const checked = validateReviewMediaState(value);
  if (!checked.valid) throw new StateConflict("invalid review media state");
  return checked.value;
}
function claimGeneration(value: unknown): number {
  if (value === null) return 0;
  if (typeof value !== "object" || Array.isArray(value) || !("schemaVersion" in value) || value.schemaVersion !== 1 ||
    !("generation" in value) || typeof value.generation !== "number" || !Number.isSafeInteger(value.generation) || value.generation < 1) {
    throw new StateConflict("invalid review claim generation");
  }
  return value.generation;
}

interface LegacyReviewCommit {
  readonly outputs: ReviewMediaOutputs;
  readonly sources: Readonly<Record<string, StudioStagedReviewSource>>;
}
interface PagedReviewCommit {
  readonly format: "studio-review-commit-v2";
  readonly outputs: JsonValueRef;
  readonly files: JsonValueRef;
}
type ReviewCommit = LegacyReviewCommit | PagedReviewCommit;
interface ReviewClaimDocument {
  readonly schemaVersion: 1;
  readonly generation: number;
  readonly committed?: ReviewCommit;
  readonly reclaimed?: { readonly generation: number; readonly atMs: number };
}
interface ReviewPromotionDocument {
  readonly format: "studio-review-promotion-v1";
  readonly recordId: string;
  readonly generation: number;
  readonly digests: Readonly<Record<string, StudioReviewPromotionProof>>;
}

function checkedClaim(value: unknown): ReviewClaimDocument | null {
  if (value === null) return null;
  const generation = claimGeneration(value);
  const raw = value as Record<string, unknown>;
  let reclaimed: ReviewClaimDocument["reclaimed"];
  if (raw.reclaimed !== undefined) {
    if (typeof raw.reclaimed !== "object" || raw.reclaimed === null || Array.isArray(raw.reclaimed)) throw new StateConflict("invalid review reclaim fence");
    const fence = raw.reclaimed as Record<string, unknown>;
    if (!Number.isSafeInteger(fence.generation) || (fence.generation as number) < 1 ||
      !Number.isSafeInteger(fence.atMs) || (fence.atMs as number) < 0) throw new StateConflict("invalid review reclaim fence");
    reclaimed = { generation: fence.generation as number, atMs: fence.atMs as number };
  }
  let committed: ReviewCommit | undefined;
  if (raw.committed !== undefined) {
    if (typeof raw.committed !== "object" || raw.committed === null || Array.isArray(raw.committed)) throw new StateConflict("invalid review commit");
    const data = raw.committed as Record<string, unknown>;
    if (data.format === "studio-review-commit-v2") {
      const outputs = reviewMediaOutputsRefSchema.safeParse(data.outputs), files = reviewMediaFilesRefSchema.safeParse(data.files);
      if (Object.keys(data).sort().join(",") !== "files,format,outputs" || !outputs.success || !files.success) throw new StateConflict("invalid review commit");
      committed = { format: "studio-review-commit-v2", outputs: outputs.data, files: files.data };
    } else {
      const outputs = reviewMediaOutputsSchema.safeParse(data.outputs);
      if (Object.keys(data).sort().join(",") !== "outputs,sources" || !outputs.success ||
        typeof data.sources !== "object" || data.sources === null || Array.isArray(data.sources)) throw new StateConflict("invalid review commit");
      const sources: Record<string, StudioStagedReviewSource> = {};
      for (const [digest, value] of Object.entries(data.sources)) {
        if (!/^sha256:[a-f0-9]{64}$/.test(digest) || typeof value !== "object" || value === null || Array.isArray(value)) throw new StateConflict("invalid review commit source");
        const source = value as Record<string, unknown>, keys = Object.keys(source).sort().join(",");
        if ((keys !== "bytes,generation,mediaType" && keys !== "bytes,generation,mediaType,slot") ||
          (source.slot !== undefined && source.slot !== "source") || !Number.isSafeInteger(source.generation) || (source.generation as number) < 1 ||
          !Number.isSafeInteger(source.bytes) || (source.bytes as number) < 1 ||
          typeof source.mediaType !== "string" || !source.mediaType.trim()) throw new StateConflict("invalid review commit source");
        sources[digest] = { generation: source.generation as number, bytes: source.bytes as number, mediaType: source.mediaType, ...(source.slot === "source" ? { slot: "source" as const } : {}) };
      }
      committed = { outputs: outputs.data, sources };
    }
  }
  return { schemaVersion: 1, generation, ...(reclaimed === undefined ? {} : { reclaimed }), ...(committed === undefined ? {} : { committed }) };
}

function promotionPath(address: StudioAddress, id: string, generation: number): string {
  return `${recordPath(address, id)}/promotion/${String(generation).padStart(20, "0")}`;
}

function checkedPromotion(value: unknown, id: string, generation: number): ReviewPromotionDocument | null {
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw new StateConflict("invalid review promotion proof");
  const raw = value as Record<string, unknown>;
  if (Object.keys(raw).sort().join(",") !== "digests,format,generation,recordId" ||
    raw.format !== "studio-review-promotion-v1" || raw.recordId !== id || raw.generation !== generation ||
    typeof raw.digests !== "object" || raw.digests === null || Array.isArray(raw.digests)) throw new StateConflict("invalid review promotion proof");
  const digests: Record<string, StudioReviewPromotionProof> = {};
  for (const [digest, value] of Object.entries(raw.digests)) {
    if (!/^sha256:[a-f0-9]{64}$/.test(digest) || typeof value !== "object" || value === null || Array.isArray(value)) throw new StateConflict("invalid review promotion proof");
    const proof = value as Record<string, unknown>;
    if (Object.keys(proof).sort().join(",") !== "bytes,mediaType,storeGeneration,verifiedAtMs" || !Number.isSafeInteger(proof.storeGeneration) || (proof.storeGeneration as number) < 1 ||
      !Number.isSafeInteger(proof.bytes) || (proof.bytes as number) < 1 || typeof proof.mediaType !== "string" ||
      !proof.mediaType.trim() || !Number.isSafeInteger(proof.verifiedAtMs) || (proof.verifiedAtMs as number) < 0) throw new StateConflict("invalid review promotion proof");
    digests[digest] = {
      storeGeneration: proof.storeGeneration as number, bytes: proof.bytes as number,
      mediaType: proof.mediaType, verifiedAtMs: proof.verifiedAtMs as number
    };
  }
  return { format: "studio-review-promotion-v1", recordId: id, generation, digests };
}

function proofMatches(file: StudioStagedReviewFile, proof: StudioReviewPromotionProof | undefined, metadata: GcsObjectMetadata | null): boolean {
  const fields = metadata?.metadata;
  return proof !== undefined && metadata !== null && proof.storeGeneration === metadata.generation &&
    proof.bytes === file.bytes && proof.mediaType === file.mediaType && metadata.size === file.bytes &&
    metadata.contentType === file.mediaType && fields !== undefined && Object.keys(fields).length === 3 &&
    fields.digest === file.digest && fields.bytes === String(file.bytes) && fields.mediaType === file.mediaType;
}
function requireWritableProduction(production: Production | null, address: StudioAddress): void {
  if (production === null || production.id !== address.productionId) throw new StudioReviewMediaRefused("not_found", "Production not found");
  if (isImportedState(production.state)) throw new StudioReviewMediaRefused("read_only", "Imported productions are read only");
}
function clock(rt: Pick<StudioRuntime, "clock">): number {
  return (rt.clock ?? Date.now)();
}
function ownerOf(address: StudioAddress, stageId: StageId, id: string, generation?: number, epoch?: string | null): StudioMediaOwner {
  return {
    ...address, unitId: `review-media/${stageId}`, operation: id,
    ...(generation === undefined ? {} : { staging: { recordId: id, generation } }),
    ...(epoch === undefined ? {} : { workEpoch: epoch }),
  };
}

async function readSource(rt: StudioReviewJobRuntime | StudioMediaStore, address: StudioAddress, record: ReviewMediaRecord): Promise<StudioReviewSource> {
  const store = "media" in rt ? rt.media.store : rt;
  const stored = await store.stat(address, record.sourceDigest);
  if (stored === null || stored.mediaType !== "application/json" || stored.bytes < 1 || stored.bytes > MAX_SOURCE_JSON_BYTES) throw new MediaFailure("source_missing", "Review source is missing");
  let bytes = await store.readRange(address, record.sourceDigest, { start: 0, end: stored.bytes - 1 });
  if (bytes === null && "db" in rt) {
    const source = await readStudioReviewSourceRecord(rt.db, address, record.id);
    const staging = store.staging;
    if (source?.state === "staged" && source.digest === record.sourceDigest && source.bytes === stored.bytes &&
      source.mediaType === stored.mediaType && staging?.readSource) {
      bytes = await staging.readSource(ownerOf(address, record.stageId, record.id), {
        digest: source.digest, bytes: source.bytes, mediaType: source.mediaType, generation: source.staged,
      });
    }
  }
  if (bytes === null || bytes.byteLength !== stored.bytes || `sha256:${createHash("sha256").update(bytes).digest("hex")}` !== record.sourceDigest) throw new MediaFailure("source_missing", "Review source could not be read");
  let value: unknown;
  try { value = JSON.parse(Buffer.from(bytes).toString("utf8")); }
  catch { throw new MediaFailure("invalid_source", "Review source is not JSON"); }
  const checked = validateReviewSource(value);
  if (!checked.valid || checked.value.productionId !== record.productionId || checked.value.stageId !== record.stageId || checked.value.version !== record.version) {
    throw new MediaFailure("invalid_source", "Review source does not match its record");
  }
  return checked.value;
}

async function prepareReviewConsent(rt: StudioReviewJobRuntime, address: StudioAddress, record: ReviewMediaRecord, source?: StudioReviewSource): Promise<StudioConsentFence> {
  const empty = await prepareStudioConsentFence(rt, address, { refs: [], digests: [] });
  if (empty.medium === "picture") return empty;
  return prepareStudioConsentFence(rt, address, studioAudioReviewSourceScope(source ?? await readSource(rt, address, record)));
}

export { readSource as readStudioReviewSource };

class MediaFailure extends Error {
  constructor(readonly code: ReviewMediaFailure["code"], message: string) { super(message); }
}
function failureOf(error: unknown): ReviewMediaFailure {
  const code = error instanceof MediaFailure || error instanceof ReviewMediaError ? error.code : "worker_unavailable";
  const detail = error instanceof Error && error.message ? [...error.message].slice(0, 500).join("") : "The review media worker did not answer";
  return { code, detail };
}

export interface StudioReviewArchiveInspection {
  readonly state: "clear" | "busy" | "not_ready";
  readonly ids: readonly string[];
  readonly stale: readonly { readonly id: string; readonly state: StudioReviewMediaState }[];
  /** A launch whose execution may still exist: it was sent, and nothing shows it ended or that none was created. */
  readonly launchUnresolved?: boolean;
  /** The reviews behind `launchUnresolved`, the tickets an operator looks for. */
  readonly unresolvedLaunches?: readonly string[];
}

/** Inspect every indexed job and its claim in the archive transaction, before any writes. */
export async function inspectStudioReviewArchive(tx: Pick<StateTransaction, "get">, address: StudioAddress, now: number, skew: number): Promise<StudioReviewArchiveInspection> {
  const notReady = (): StudioReviewArchiveInspection => ({ state: "not_ready", ids: [], stale: [] });
  if (!Number.isSafeInteger(now) || now < 0 || !Number.isFinite(new Date(now).getTime()) || !Number.isSafeInteger(skew) || skew < 0) return notReady();
  let ids: readonly string[], permits: ReviewLaunchPermitIndex;
  try {
    [ids, permits] = await Promise.all([readStudioReviewWorkIndex(tx, address), readLaunchPermits(tx, address)]);
  } catch (error) {
    if (error instanceof StateValueIntegrityError || error instanceof StateConflict) return notReady();
    throw error;
  }
  const livePermits = permits.entries.filter((permit) => permit.deadlineMs + skew > now);
  for (const entry of livePermits) {
    let launch: ReviewLaunch | null;
    try { launch = checkedLaunch(await tx.get<unknown>(launchPath(address, entry.id))); }
    catch (error) { if (error instanceof StateConflict) return notReady(); throw error; }
    if (launch?.format !== "studio-review-launch-v2" || launch.attemptId !== entry.attemptId || launch.deadlineMs !== entry.deadlineMs) return notReady();
  }
  const documents = await Promise.all(ids.map(async (id) => ({
    id,
    record: await tx.get<unknown>(recordPath(address, id)),
    state: await tx.get<unknown>(statePath(address, id)),
    claim: await tx.get<unknown>(claimPath(address, id)),
    attempt: await tx.get<unknown>(sourceAttemptPath(address, id)),
    launch: await tx.get<unknown>(launchPath(address, id)),
  })));
  const stale: { id: string; state: StudioReviewMediaState }[] = [];
  let busy = livePermits.length > 0;
  let launchUnresolved = false;
  const unresolvedLaunches: string[] = [];
  for (const document of documents) {
    const validated = validateReviewMediaState(document.state);
    if (!validated.valid || (validated.value.state !== "queued" && validated.value.state !== "running")) return notReady();
    let claim: ReviewClaimDocument | null;
    let launch: ReviewLaunch | null;
    try {
      checkedRecord(document.record, address, document.id);
      claim = checkedClaim(document.claim);
      launch = checkedLaunch(document.launch);
    } catch (error) {
      if (error instanceof StateConflict) return notReady();
      throw error;
    }
    const state = validated.value;
    const updated = Date.parse(state.updatedAt);
    const canonical = state.updatedAt.replace(/(?:\.(\d+))?Z$/, (_, fraction: string | undefined) => `.${(fraction ?? "").slice(0, 3).padEnd(3, "0")}Z`);
    if (!Number.isFinite(updated) || updated < 0 || new Date(updated).toISOString() !== canonical) return notReady();
    if (state.state === "queued" && (state.attempt !== 0 || state.runner !== null || state.leaseUntil !== null)) return notReady();
    // A launch permit remains an in-flight external effect even before a claim.
    const permitLive = launch?.format === "studio-review-launch-v2" && launch.deadlineMs + skew > now;
    // A launch the platform refused, or whose execution ended without claiming, left nothing that can still start. Legacy
    // markers and sends with no such evidence remain busy: their execution may exist.
    const launched = launch !== null && !launchResolved(launch);
    if (launch?.format === "studio-review-launch-v2" && launched && launch.consumed !== true) { launchUnresolved = true; unresolvedLaunches.push(document.id); }
    if (permitLive || state.state === "running" || claim?.committed !== undefined || launched || !explicitlyUnlaunched(document.attempt)) {
      busy = true;
    } else if (now - updated <= RESTART_MS + 2 * skew) {
      busy = true;
    } else {
      stale.push({ id: document.id, state });
    }
  }
  return { state: busy ? "busy" : "clear", ids, stale, ...(launchUnresolved ? { launchUnresolved, unresolvedLaunches: [...unresolvedLaunches].sort() } : {}) };
}

/**
 * What a hold would not see in one production's review media. Archive and Pause read the review work index and the launch
 * permit index, never the records themselves, so a review that is queued or running, or a launch whose permit is live, that
 * the indexes do not list is work they cannot wait for, and an index entry that names no usable record refuses them. `ids` are
 * the review records that exist, found by listing the store, and may be empty. Reads only; every issue is a reason not to grant
 * coverage.
 */
export async function inventoryStudioReviewWork(reader: Pick<StateTransaction, "get">, address: StudioAddress, ids: readonly string[], now: number, skew: number): Promise<readonly string[]> {
  let indexed: readonly string[], permits: ReviewLaunchPermitIndex;
  try {
    [indexed, permits] = await Promise.all([readStudioReviewWorkIndex(reader, address), readLaunchPermits(reader, address)]);
  } catch (error) {
    if (error instanceof StateValueIntegrityError || error instanceof StateConflict) return ["review work or launch permit index is invalid"];
    throw error;
  }
  const listed = new Set(indexed);
  const issues: string[] = [];
  for (const id of ids) {
    try {
      const [rawRecord, rawState, rawLaunch] = await Promise.all([reader.get<unknown>(recordPath(address, id)), reader.get<unknown>(statePath(address, id)), reader.get<unknown>(launchPath(address, id))]);
      checkedRecord(rawRecord, address, id);
      const state = checkedState(rawState), launch = checkedLaunch(rawLaunch);
      if ((state.state === "queued" || state.state === "running") && !listed.has(id)) issues.push(`review ${id} is ${state.state} and not in the review work index`);
      if (launch?.format === "studio-review-launch-v2" && launch.deadlineMs + skew > now &&
        !permits.entries.some((entry) => entry.id === id && entry.attemptId === launch.attemptId && entry.deadlineMs === launch.deadlineMs)) {
        issues.push(`review ${id} has a live launch permit that the permit index does not list`);
      }
    } catch (error) {
      if (!(error instanceof StateConflict) && !(error instanceof StudioReviewMediaRefused)) throw error;
      issues.push(`review ${id} has an invalid record, state or launch`);
    }
  }
  if ((await inspectStudioReviewArchive(reader, address, now, skew)).state === "not_ready") {
    issues.push("review work index or launch permit index names a record or launch that is not what the index says");
  }
  return issues;
}

/**
 * A review whose latest launch may still have an execution: it was sent, no worker claimed it, and nothing recorded that the platform refused
 * it, that its execution ended, or that an operator retired it. `markerDigest` is every member of the marker, so a later read can tell that
 * it is still this marker and not one that changed since.
 */
export interface StudioUnconfirmedReviewLaunch {
  readonly id: string;
  readonly attemptId: string;
  readonly wireNonce: string | null;
  readonly epoch: string | null;
  readonly deadlineMs: number;
  /** The execution the marker names, or null when the send never established one: only that launch is lost rather than running. */
  readonly execution: string | null;
  /**
   * What the send established: accepted means the platform took the request, so an execution exists or will even when the reply named none.
   * Unconfirmed means no reply showed that it did. Null is a marker that records neither.
   */
  readonly delivery: "unconfirmed" | "accepted" | null;
  readonly markerDigest: string;
}

/**
 * The unconfirmed launches of one production's indexed reviews. Archive, Pause and Restore refuse while one exists, and the studio cannot clear
 * one whose send was recorded but never reached the platform: a listing with no match never shows that a request will not land. The operator
 * reconciliation (reconcile-launches in scripts/studio-migrations/hold-readiness.ts) reads these and retires one only on evidence. A record
 * that cannot be read as a launch throws, as the inspection refuses it. Reads only.
 */
export async function readStudioUnconfirmedReviewLaunches(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<readonly StudioUnconfirmedReviewLaunch[]> {
  const found: StudioUnconfirmedReviewLaunch[] = [];
  for (const id of await readStudioReviewWorkIndex(reader, address)) {
    const launch = checkedLaunch(await reader.get<unknown>(launchPath(address, id)));
    if (launch?.format !== "studio-review-launch-v2" || launch.consumed === true || launchEnded(launch)) continue;
    found.push({ id, attemptId: launch.attemptId, wireNonce: launch.wireNonce ?? null, epoch: launch.epoch, deadlineMs: launch.deadlineMs, execution: launch.execution ?? null, delivery: launchDelivery(launch), markerDigest: launchMarkerDigest(launch) });
  }
  return found;
}

/** The delivery a marker records, as the projection says it: a refused one has ended, so it is never in a projection. */
function launchDelivery(launch: PermittedReviewLaunch): StudioUnconfirmedReviewLaunch["delivery"] {
  return launch.delivery === "accepted" ? "accepted" : launch.delivery === "unconfirmed" ? "unconfirmed" : null;
}

export type StudioReviewLaunchBlocker = "names_execution" | "accepted_without_execution" | "permit_within_margin";

/**
 * Why a marker is not one an operator may retire, whatever the platform's executions show. The operator's listing and the committing
 * transaction both apply it, so the listing never says that a launch clears when the transaction refuses it. The marker names an execution
 * (the studio reconciles that one itself); or the platform accepted the request and the reply named none, so an execution exists or will and
 * nothing here can find it by name; or the send permit lapsed less than the retirement margin and the clock skew ago, so a request already
 * on the wire may still be processed. Empty means the marker itself allows the retirement, and only that.
 */
export function studioReviewLaunchRetirementBlockers(
  launch: Pick<StudioUnconfirmedReviewLaunch, "execution" | "delivery" | "deadlineMs">, atMs: number, skewMs: number,
): readonly StudioReviewLaunchBlocker[] {
  const blockers: StudioReviewLaunchBlocker[] = [];
  if (launch.execution !== null) blockers.push("names_execution");
  else if (launch.delivery === "accepted") blockers.push("accepted_without_execution");
  if (launch.deadlineMs + skewMs + STUDIO_REVIEW_LAUNCH_RETIRE_MARGIN_MS > atMs) blockers.push("permit_within_margin");
  return blockers;
}

export type StudioReviewLaunchRetirement = "retired" | "changed";

/**
 * Records that a review's launch ended, on an operator's evidence that no execution carries it and no request for it can still land
 * (reconcile-launches checks that evidence; this checks the marker, the clock and the work fence). It writes the one marker and nothing
 * else, in a transaction that reads the work fence, the state and the whole marker again. The marker must be exactly the one the operator
 * evaluated, with every member, so a launch that changed since (an execution named, a delivery recorded, a retry scheduled) is left alone,
 * and a launch that names an execution is never retired here: its execution is the studio's to reconcile, and neither is one the platform
 * accepted whose reply named none, because an execution exists or will. A production that is held, a marker that is another attempt's,
 * claimed, already ended, or whose send permit lapsed less than STUDIO_REVIEW_LAUNCH_RETIRE_MARGIN_MS
 * ago, and a review a worker has begun, are left as they are. It sends and starts nothing. The studio's own recovery launches the review
 * again once its marker says that launch ended, and a worker never claims a review through a launch that ended.
 */
export async function retireStudioReviewLaunch(
  db: Pick<StateDatabase, "transaction">,
  address: StudioAddress,
  expected: StudioUnconfirmedReviewLaunch,
  evidence: { readonly atMs: number; readonly skewMs: number; readonly by: string },
): Promise<StudioReviewLaunchRetirement> {
  if (!Number.isSafeInteger(evidence.atMs) || evidence.atMs < 0 || !Number.isSafeInteger(evidence.skewMs) || evidence.skewMs < 0 ||
    evidence.by.length === 0 || Buffer.byteLength(evidence.by, "utf8") > 500) throw new StateConflict("invalid review launch retirement");
  return db.transaction(async (tx) => {
    const [fence, rawLaunch, rawState] = await Promise.all([
      readStudioWorkFence(tx, address), tx.get<unknown>(launchPath(address, expected.id)), tx.get<unknown>(statePath(address, expected.id)),
    ]);
    if (fence.state !== "active" || fence.epoch !== expected.epoch || rawState === null) return "changed" as const;
    const launch = checkedLaunch(rawLaunch), state = checkedState(rawState);
    if (launch?.format !== "studio-review-launch-v2" || launch.attemptId !== expected.attemptId || (launch.wireNonce ?? null) !== expected.wireNonce ||
      launchMarkerDigest(launch) !== expected.markerDigest || launch.consumed === true || launchEnded(launch) || state.state !== "queued" ||
      studioReviewLaunchRetirementBlockers({ execution: launch.execution ?? null, delivery: launchDelivery(launch), deadlineMs: launch.deadlineMs }, evidence.atMs, evidence.skewMs).length > 0) return "changed" as const;
    const next = { ...launch, outcome: "cancelled", outcomeAtMs: evidence.atMs, retiredBy: evidence.by } satisfies PermittedReviewLaunch;
    assertStateMutationBudget([next]);
    tx.set(launchPath(address, expected.id), next);
    return "retired" as const;
  });
}

/** Called with an inspection from this transaction, after all other reads and refusals. */
export function abandonStudioStaleReviewWork(tx: StateTransaction, address: StudioAddress, check: StudioReviewArchiveInspection, now: number, limit: number): number {
  const indexed = new Set(check.ids), staleIds = new Set(check.stale.map((entry) => entry.id));
  if (check.state === "not_ready" || !Number.isSafeInteger(limit) || limit < 0 || limit > REVIEW_CLEANUP_LIMIT ||
    !Number.isSafeInteger(now) || now < 0 || !Number.isFinite(new Date(now).getTime()) ||
    indexed.size !== check.ids.length || staleIds.size !== check.stale.length ||
    (check.state === "clear" && check.ids.length !== check.stale.length) ||
    check.stale.some((entry) => !indexed.has(entry.id) || entry.state.state !== "queued")) {
    throw new StateConflict("invalid review archive cleanup");
  }
  const selected = check.stale.slice(0, limit);
  if (selected.length === 0) return 0;
  const removed = new Set(selected.map((entry) => entry.id));
  const nextIds = check.ids.filter((id) => !removed.has(id));
  const failed: StudioReviewMediaState[] = selected.map(({ state }) => ({
    ...state, state: "failed", leaseUntil: null, updatedAt: new Date(now).toISOString(), outputs: null,
    failure: { code: "worker_unavailable", detail: "Review media did not start before it was abandoned" },
  }));
  assertStateMutationBudget([...failed, { format: STUDIO_REVIEW_WORK_FORMAT, ids: nextIds }]);
  for (let i = 0; i < selected.length; i++) tx.set(statePath(address, selected[i]!.id), failed[i]!);
  writeStudioReviewWorkIndex(tx, address, nextIds);
  return selected.length;
}

/**
 * The marker and a bounded send permit commit before the launch is sent. A launch that may have started an execution is
 * never sent again until the platform has shown that execution ended, whether or not a worker claimed it: a second
 * execution would run beside the first. A legacy marker names no execution, so only a caller that has just seen the job
 * idle (`legacyDrained`) may replace it. A jobs port that cannot reconcile is the local one, which has no execution to
 * start beside, and keeps the lease and backoff rules.
 */
async function prepareReviewLaunch(
  rt: Pick<StudioReviewReclaimRuntime, "db" | "clock" | "maxClockSkewMs" | "media">,
  address: StudioAddress,
  id: string,
  options: { readonly epoch: string | null; readonly force?: boolean; readonly expectedLaunch?: ReviewLaunch | null; readonly guard?: (tx: StateTransaction) => Promise<void>; readonly waitForPending?: boolean; readonly legacyDrained?: boolean },
): Promise<StudioMediaLaunch | null> {
  const permit = await rt.db.transaction(async (tx) => {
    const [rawRecord, rawState, rawLaunch, rawClaim, fence, permits] = await Promise.all([
      tx.get<unknown>(recordPath(address, id)), tx.get<unknown>(statePath(address, id)),
      tx.get<unknown>(launchPath(address, id)), tx.get<unknown>(claimPath(address, id)), readStudioWorkFence(tx, address), readLaunchPermits(tx, address),
    ]);
    if (fence.state !== "active" || fence.epoch !== options.epoch || rawRecord === null || rawState === null) return null;
    checkedRecord(rawRecord, address, id);
    const state = checkedState(rawState), prior = checkedLaunch(rawLaunch), now = clock(rt);
    if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(now + LAUNCH_PERMIT_MS)) throw new StateConflict("invalid review launch time");
    if (state.state !== "queued" && !(state.state === "running" &&
      (state.leaseUntil === null || Date.parse(state.leaseUntil) <= now)) &&
      !(state.state === "failed" && checkedClaim(rawClaim)?.committed !== undefined)) return null;
    if (options.waitForPending && state.state === "queued" && Date.parse(state.updatedAt) + RESTART_MS >= now) return null;
    if (options.force && canonicalStateJson(prior) !== canonicalStateJson(options.expectedLaunch ?? null)) return null;
    const skew = rt.maxClockSkewMs ?? 0;
    if (!Number.isSafeInteger(skew) || skew < 0) throw new StateConflict("invalid review clock skew");
    if (prior?.format === "studio-review-launch-v2" && prior.deadlineMs + skew > now) return null;
    if (rt.media.jobs.reconcile !== undefined && prior !== null && !launchEnded(prior) &&
      !(prior.format === "studio-review-launch-v1" && options.legacyDrained === true)) return null;
    const livePermits = permits.entries.filter((entry) => entry.deadlineMs + skew > now);
    if (livePermits.some((entry) => entry.id === id)) return null;
    if (livePermits.length >= STUDIO_REVIEW_WORK_MAX) throw new StateConflict("review launch permits full");
    const delay = prior === null ? 0 : Math.min(RESTART_MS * 2 ** Math.min(prior.attempts - 1, 6), MAX_RESTART_MS);
    if (!options.force && prior !== null && (prior.format === "studio-review-launch-v2" ? prior.nextAttemptAtMs ?? prior.atMs + delay : prior.atMs + delay) >= now) return null;
    if (options.guard) await options.guard(tx);
    if (clock(rt) + skew >= now + LAUNCH_PERMIT_MS) throw new StateConflict("review launch permit expired");
    const attempts = prior === null ? 1 : Math.min(prior.attempts + 1, Number.MAX_SAFE_INTEGER);
    const stable = prior?.format === "studio-review-launch-v2" && prior.epoch === fence.epoch &&
      prior.consumed !== true && state.state === "queued" && !launchResolved(prior);
    const next: PermittedReviewLaunch = {
      format: "studio-review-launch-v2", atMs: now, attempts, attemptId: stable ? prior.attemptId : randomUUID(),
      epoch: fence.epoch, deadlineMs: now + LAUNCH_PERMIT_MS, wireNonce: randomUUID(), consumed: false, exclusive: !stable,
      delivery: "unconfirmed", nextAttemptAtMs: now + Math.min(RESTART_MS * 2 ** Math.min(attempts - 1, 6), MAX_RESTART_MS),
    };
    const nextPermits: ReviewLaunchPermitIndex = { format: "studio-review-launch-permits-v1", entries: [...livePermits, { id, attemptId: next.attemptId, deadlineMs: next.deadlineMs }] };
    assertStateMutationBudget([next, nextPermits]);
    tx.set(launchPath(address, id), next);
    tx.set(launchPermitsPath(address), nextPermits);
    return next;
  });
  if (permit === null) return null;
  return {
    ...address, id, epoch: permit.epoch, attemptId: permit.attemptId, deadlineMs: permit.deadlineMs - (rt.maxClockSkewMs ?? 0),
    now: () => clock(rt),
    async authorize() {
      await rt.db.transaction(async (tx) => {
        const [fence, current, permits] = await Promise.all([readStudioWorkFence(tx, address), tx.get<unknown>(launchPath(address, id)), readLaunchPermits(tx, address)]);
        if (fence.state !== "active" || fence.epoch !== permit.epoch ||
          canonicalStateJson(checkedLaunch(current)) !== canonicalStateJson(permit) ||
          !permits.entries.some((entry) => entry.id === id && entry.attemptId === permit.attemptId && entry.deadlineMs === permit.deadlineMs) ||
          clock(rt) + (rt.maxClockSkewMs ?? 0) >= permit.deadlineMs) throw new StateConflict("review launch permit lost");
      });
    },
    async complete(result) {
      const sent: StudioMediaLaunchResult = typeof result === "boolean" ? (result ? { delivery: "accepted", execution: null } : { delivery: "unconfirmed" }) : result;
      await rt.db.transaction(async (tx) => {
        const [raw, fence] = await Promise.all([tx.get<unknown>(launchPath(address, id)), readStudioWorkFence(tx, address)]);
        const current = checkedLaunch(raw);
        if (fence.state !== "active" || fence.epoch !== permit.epoch || current?.format !== "studio-review-launch-v2" ||
          current.wireNonce !== permit.wireNonce || current.attemptId !== permit.attemptId) return;
        const named = sent.delivery === "accepted" && sent.execution !== null ? { execution: sent.execution } : {};
        tx.set(launchPath(address, id), { ...current, delivery: sent.delivery, ...named });
      });
    },
  };
}

/** One launch through the jobs port. A port that reports what the request established says so; one that does not says accepted or not. */
async function sendReviewLaunch(jobs: StudioMediaJobs, launch: StudioMediaLaunch): Promise<boolean | StudioMediaLaunchResult> {
  return jobs.launch === undefined ? jobs.start(launch) : jobs.launch(launch);
}

function dispatchReviewRecovery(rt: StudioReviewReclaimRuntime, launch: StudioMediaLaunch): void {
  try {
    void sendReviewLaunch(rt.media.jobs, launch).then(async (result) => {
      await launch.complete?.(result);
      if (typeof result === "boolean" ? !result : result.delivery !== "accepted") rt.log?.("Review recovery launch was not confirmed.");
    }).catch(() => { rt.log?.("Review recovery launch was not confirmed."); });
  } catch {
    rt.log?.("Review recovery launch was not confirmed.");
  }
}

/**
 * Old requesters queued before upload or launch. Only the rollout's drained
 * legacy writers and the absence of every source/launch record make this safe.
 */
async function failMissingLegacyReview(rt: StudioReviewReclaimRuntime, address: StudioAddress, record: ReviewMediaRecord, observed: StudioReviewMediaState, epoch: string | null): Promise<boolean> {
  const staging = rt.media.store.staging;
  if (!staging?.sourceMetadata) return false;
  const owner = ownerOf(address, record.stageId, record.id);
  const name = studioReviewSourceStagingObjectName(owner, record.sourceDigest);
  const [stored, staged] = await Promise.all([staging.storedMetadata(record.sourceDigest), staging.sourceMetadata(name)]);
  if (stored !== null || staged !== null) return false;
  return rt.db.transaction(async (tx) => {
    const [rawRecord, rawState, rawClaim, rawAttempt, rawLaunch, source, artifact, productionGrant, sourceGrant, work, ready, fence] = await Promise.all([
      tx.get<unknown>(recordPath(address, record.id)), tx.get<unknown>(statePath(address, record.id)),
      tx.get<unknown>(claimPath(address, record.id)), tx.get<unknown>(sourceAttemptPath(address, record.id)),
      tx.get<unknown>(launchPath(address, record.id)), readStudioReviewSourceRecord(tx, address, record.id),
      tx.get<unknown>(hostedArtifactPath(address.accountId, record.sourceDigest)),
      tx.get<unknown>(hostedArtifactProductionGrantPath(address.accountId, record.sourceDigest, address.productionId)),
      tx.get<unknown>(hostedArtifactSourceGrantPath(address.accountId, record.sourceDigest, owner)),
      readStudioReviewWorkIndex(tx, address), readStudioChangeSendReadiness(tx, address), readStudioWorkFence(tx, address),
    ]);
    const now = clock(rt), skew = rt.maxClockSkewMs;
    const updated = Date.parse(observed.updatedAt);
    if (!ready || fence.state !== "active" || fence.epoch !== epoch || !work.includes(record.id) || rawRecord === null || rawState === null ||
      rawClaim !== null || rawAttempt !== null || rawLaunch !== null || source !== null ||
      artifact !== null || productionGrant !== null || sourceGrant !== null ||
      canonicalStateJson(rawRecord) !== canonicalStateJson(record) || canonicalStateJson(rawState) !== canonicalStateJson(observed) ||
      !Number.isSafeInteger(now) || now < 0 || !Number.isFinite(new Date(now).getTime()) ||
      typeof skew !== "number" || !Number.isSafeInteger(skew) || skew < 0 || !Number.isFinite(updated) ||
      observed.state !== "queued" || observed.attempt !== 0 || observed.runner !== null || observed.leaseUntil !== null ||
      now - updated <= RESTART_MS + 2 * skew) return false;
    const nextWork = syncStudioReviewWork(work, record.id, false);
    if (nextWork === null) return false;
    const failed: StudioReviewMediaState = {
      ...observed, state: "failed", leaseUntil: null, updatedAt: new Date(now).toISOString(),
      outputs: null, failure: { code: "source_missing", detail: "Review source was never uploaded" }
    };
    assertStateMutationBudget([failed, { format: STUDIO_REVIEW_WORK_FORMAT, ids: nextWork }]);
    tx.set(statePath(address, record.id), failed);
    writeStudioReviewWorkIndex(tx, address, nextWork);
    return true;
  });
}

export type StudioReviewLaunchReconciliation =
  /** There is no launch to reconcile: none was sent, or the jobs port cannot reconcile. */
  | "none"
  /** The launch already carries its evidence: the platform refused it, or its execution ended. */
  | "resolved"
  /** The execution just recorded as ended, whether or not a worker had claimed it. The review may be launched again. */
  | "terminal"
  /** A legacy launch, and the job runs nothing: nothing it started can still run. Nothing is recorded, and the review may be launched again. */
  | "drained"
  /** The execution may still run, or the platform did not answer: nothing is relaunched or released. */
  | "running"
  | "unknown";

/**
 * Asks the execution platform what became of the review's latest launch, and records the outcome only when it is terminal.
 * A launch is released only by evidence: elapsed time, a lapsed lease or a failed read never says an execution ended, and
 * neither does a worker's claim. A claimed launch is read by the execution its worker recorded as its runner. A legacy
 * launch has no execution to read, so it is released only while the job runs nothing.
 * It sends and starts nothing, and it writes only while the production is still in the epoch the caller read.
 */
export async function reconcileStudioReviewLaunch(rt: StudioReviewReclaimRuntime, address: StudioAddress, id: string, expectedEpoch: string | null): Promise<StudioReviewLaunchReconciliation> {
  const jobs = rt.media.jobs;
  if (jobs.reconcile === undefined) return "none";
  const [rawLaunch, rawState, fence] = await Promise.all([rt.db.get<unknown>(launchPath(address, id)), rt.db.get<unknown>(statePath(address, id)), readStudioWorkFence(rt.db, address)]);
  if (fence.state !== "active" || fence.epoch !== expectedEpoch) return "unknown";
  const prior = checkedLaunch(rawLaunch);
  if (prior === null) return "none";
  if (prior.format === "studio-review-launch-v1") {
    if (jobs.idle === undefined) return "unknown";
    try { return await jobs.idle() ? "drained" : "running"; } catch { return "unknown"; }
  }
  if (launchEnded(prior)) return "resolved";
  const skew = rt.maxClockSkewMs ?? 0;
  // The request may still be in flight until its permit has lapsed; nothing is asked before then.
  if (prior.deadlineMs + skew > clock(rt)) return "unknown";
  const runner = prior.consumed === true && rawState !== null ? checkedState(rawState).runner : null;
  let reconciled: StudioMediaReconciled;
  try {
    reconciled = await jobs.reconcile({ attemptId: prior.attemptId, execution: prior.execution ?? null, ...(runner === null ? {} : { runner }), launchedAtMs: prior.atMs, singleSend: prior.exclusive === true });
  } catch {
    return "unknown";
  }
  if (reconciled.outcome !== "succeeded" && reconciled.outcome !== "failed" && reconciled.outcome !== "cancelled") return reconciled.outcome === "running" ? "running" : "unknown";
  const outcome = reconciled.outcome;
  const recorded = await rt.db.transaction(async (tx) => {
    const [raw, current] = await Promise.all([tx.get<unknown>(launchPath(address, id)), readStudioWorkFence(tx, address)]);
    const latest = checkedLaunch(raw);
    if (current.state !== "active" || current.epoch !== expectedEpoch || latest?.format !== "studio-review-launch-v2" ||
      latest.attemptId !== prior.attemptId || latest.wireNonce !== prior.wireNonce || launchEnded(latest)) return false;
    // The execution is named once, and an outcome never changes: a record that names another execution is not this one's.
    if (latest.execution !== undefined && reconciled.execution !== null && latest.execution !== reconciled.execution) return false;
    const named = reconciled.execution === null || latest.execution !== undefined ? {} : { execution: reconciled.execution };
    const next = { ...latest, ...named, outcome, outcomeAtMs: clock(rt) } satisfies PermittedReviewLaunch;
    assertStateMutationBudget([next]);
    tx.set(launchPath(address, id), next);
    return true;
  });
  return recorded ? "terminal" : "unknown";
}

/**
 * The one way a review is launched again. The platform is asked what became of its latest launch first, and the review is
 * launched only once that launch ended, or, for a legacy marker, once the job runs nothing. Archive's recovery and the
 * staging sweep both come through here, so neither starts an execution beside one that may still run.
 */
async function relaunchReview(rt: StudioReviewReclaimRuntime, address: StudioAddress, id: string, epoch: string | null): Promise<StudioMediaLaunch | null> {
  const reconciled = await reconcileStudioReviewLaunch(rt, address, id, epoch);
  if (reconciled === "running" || reconciled === "unknown") return null;
  return prepareReviewLaunch(rt, address, id, { epoch, waitForPending: true, ...(reconciled === "drained" ? { legacyDrained: true } : {}) });
}

/** Recover indexed work, including legacy reviews whose sources predate staging. */
export async function recoverStudioReviewWork(rt: StudioReviewReclaimRuntime, address: StudioAddress, expectedEpoch?: string | null): Promise<number> {
  const fence = await readStudioWorkFence(rt.db, address);
  if (fence.state !== "active" || (expectedEpoch !== undefined && fence.epoch !== expectedEpoch)) return 0;
  const ids = await readStudioReviewWorkIndex(rt.db, address);
  let launched = 0;
  for (const id of ids) {
    if (launched >= REVIEW_RECOVERY_LIMIT) break;
    const [rawRecord, rawState, rawClaim] = await Promise.all([
      rt.db.get<unknown>(recordPath(address, id)), rt.db.get<unknown>(statePath(address, id)), rt.db.get<unknown>(claimPath(address, id)),
    ]);
    if (rawRecord === null || rawState === null) continue;
    const record = checkedRecord(rawRecord, address, id), state = checkedState(rawState), claim = checkedClaim(rawClaim), now = clock(rt);
    if (state.state === "queued" && Date.parse(state.updatedAt) + RESTART_MS >= now) continue;
    if (state.state !== "queued" && !(state.state === "running" && (state.leaseUntil === null || Date.parse(state.leaseUntil) <= now)) &&
      !(state.state === "failed" && claim?.committed !== undefined)) continue;
    if (claim?.committed === undefined) {
      const file = await rt.media.store.stat(address, record.sourceDigest);
      if (!file) {
        if (state.state === "queued" && claim === null && await failMissingLegacyReview(rt, address, record, state, fence.epoch)) launched++;
        continue;
      }
      if (file.mediaType !== "application/json" || file.bytes < 1 || file.bytes > MAX_SOURCE_JSON_BYTES) continue;
      const staged = await rt.media.store.staging?.sourceSlot?.(ownerOf(address, record.stageId, id), file);
      if (!staged && (await rt.media.store.readRange(address, record.sourceDigest, { start: 0, end: 0 }))?.byteLength !== 1) continue;
    }
    const launch = await relaunchReview(rt, address, id, fence.epoch);
    if (launch === null) continue;
    dispatchReviewRecovery(rt, launch);
    launched++;
  }
  return launched;
}

export type StudioReviewRequestAuthorization = (tx: StateTransaction) => Promise<void>;
export interface StudioReviewMediaRequestResult {
  readonly id: string;
  readonly state: StudioReviewMediaState;
  readonly started: boolean;
}
export function requestStudioReviewMedia(rt: StudioReviewRuntime, address: StudioAddress, source: StudioReviewSource, by: null, authorize?: StudioReviewRequestAuthorization, expectedEpoch?: string | null): Promise<StudioReviewMediaRequestResult>;
export function requestStudioReviewMedia(rt: StudioReviewRuntime, address: StudioAddress, source: StudioReviewSource, by: StudioPerson, authorize: StudioReviewRequestAuthorization, expectedEpoch?: string | null): Promise<StudioReviewMediaRequestResult>;
export async function requestStudioReviewMedia(rt: StudioReviewRuntime, address: StudioAddress, source: StudioReviewSource, by: StudioPerson | null, authorize?: StudioReviewRequestAuthorization, expectedEpoch?: string | null): Promise<StudioReviewMediaRequestResult> {
  if (by !== null && typeof authorize !== "function") throw new StudioReviewMediaRefused("not_found", "Production not found");
  const checked = validateReviewSource(source);
  if (!checked.valid || checked.value.productionId !== address.productionId) throw new StudioReviewMediaRefused("invalid_source", "Invalid review source");
  const consentScope = studioAudioReviewSourceScope(checked.value);
  const consentSnapshot = await captureStudioAudioConsent(rt.db, address);
  const epoch = await rt.db.transaction(async (tx) => {
    if (authorize !== undefined) {
      const readOnly: StateTransaction = {
        get: (path) => tx.get(path),
        create: () => { throw new StateConflict("review authorization must be read-only"); },
        set: () => { throw new StateConflict("review authorization must be read-only"); },
        delete: () => { throw new StateConflict("review authorization must be read-only"); },
      };
      await authorize(readOnly);
    }
    await assertAudioReviewConsent(tx, address, clock(rt), consentSnapshot, consentScope);
    return (await assertStudioWorkActive(tx, address, expectedEpoch)).epoch;
  });
  requireWritableProduction(await rt.db.get<Production>(hostedProductionPath(address.accountId, address.productionId)), address);
  const content = Buffer.from(canonicalStateJson(checked.value), "utf8");
  const digest = `sha256:${createHash("sha256").update(content).digest("hex")}`;
  const id = `rm_${createHash("sha256").update(`${REVIEW_PROFILE_ID}\n${digest}`).digest("hex").slice(0, 40)}`;
  const path = recordPath(address, id), stateDoc = statePath(address, id), claimDoc = claimPath(address, id), index = indexPath(address, checked.value.stageId, checked.value.version);
  const attemptDoc = sourceAttemptPath(address, id), attemptToken = randomUUID();
  const accept = (allowCleanup: boolean) => rt.db.transaction(async (tx) => {
    const at = clock(rt);
    const [production, existingRecord, existingState, existingIndex, existingClaim, existingAttempt, existingLaunch, work] = await Promise.all([
      tx.get<Production>(hostedProductionPath(address.accountId, address.productionId)), tx.get<unknown>(path), tx.get<unknown>(stateDoc), tx.get<unknown>(index), tx.get<unknown>(claimDoc),
      tx.get<unknown>(attemptDoc), tx.get<unknown>(launchPath(address, id)), readStudioReviewWorkIndex(tx, address),
    ]);
    requireWritableProduction(production, address);
    if (authorize !== undefined) await authorize(tx);
    await assertAudioReviewConsent(tx, address, clock(rt), consentSnapshot, consentScope);
    const fence = await assertStudioWorkActive(tx, address, epoch);
    let state: StudioReviewMediaState;
    let start = false;
    let recordToCreate: ReviewMediaRecord | null = null;
    let forceLaunch = false;
    let updateState = false;
    if (existingRecord === null) {
      if (existingState !== null) throw new StateConflict("orphaned review media state");
      recordToCreate = { schemaVersion: 1, id, productionId: address.productionId, stageId: checked.value.stageId, version: checked.value.version, sourceDigest: digest, profile: REVIEW_PROFILE_ID, requestedAt: new Date(at).toISOString(), requestedBy: by };
      state = { schemaVersion: 1, state: "queued", attempt: 0, runner: null, leaseUntil: null, updatedAt: new Date(at).toISOString(), outputs: null, failure: null };
      start = true;
      forceLaunch = true;
    } else {
      const record = checkedRecord(existingRecord, address, id);
      if (record.sourceDigest !== digest || record.stageId !== checked.value.stageId || record.version !== checked.value.version) throw new StateConflict("review media identity conflict");
      state = checkedState(existingState);
      if (state.state === "failed" && (state.failure?.code === "source_missing" || state.failure?.code === "worker_unavailable")) {
        state = { schemaVersion: 1, state: "queued", attempt: 0, runner: null, leaseUntil: null, updatedAt: new Date(at).toISOString(), outputs: null, failure: null };
        updateState = true;
        start = true;
        forceLaunch = true;
      } else if (state.state === "queued" && Date.parse(state.updatedAt) + RESTART_MS < at) {
        state = { ...state, updatedAt: new Date(at).toISOString() };
        updateState = true;
        start = true;
      } else if (state.state === "running" && (state.leaseUntil === null || !(Date.parse(state.leaseUntil) > at))) {
        start = true;
      }
    }
    if ((state.state === "queued" || state.state === "running") && !work.includes(id) && work.length >= STUDIO_REVIEW_WORK_MAX) {
      if (!allowCleanup) throw new StudioReviewWorkFullError();
      const inspection = await inspectStudioReviewArchive(tx, address, at, rt.maxClockSkewMs);
      if (inspection.state === "not_ready" || inspection.stale.length === 0) throw new StudioReviewWorkFullError();
      abandonStudioStaleReviewWork(tx, address, inspection, at, REVIEW_CLEANUP_LIMIT);
      return { kind: "retry" as const };
    }
    const nextWork = syncStudioReviewWork(work, id, state.state === "queued" || state.state === "running");
    let previousLaunch = checkedLaunch(existingLaunch);
    if (start && existingRecord !== null && previousLaunch === null && !explicitlyUnlaunched(existingAttempt)) {
      const updated = Date.parse(checkedState(existingState).updatedAt);
      previousLaunch = { format: "studio-review-launch-v1", atMs: Number.isSafeInteger(updated) && updated >= 0 ? updated : at, attempts: 1 };
      tx.set(launchPath(address, id), previousLaunch);
    }
    const generation = start ? claimGeneration(existingClaim) : null;
    if (recordToCreate !== null) {
      tx.create(path, recordToCreate);
      tx.create(stateDoc, state);
    } else if (updateState) tx.set(stateDoc, state);
    if (start) tx.set(attemptDoc, { format: "studio-review-source-attempt-v1", token: attemptToken, phase: "uploading" });
    if (nextWork !== null) writeStudioReviewWorkIndex(tx, address, nextWork);
    if (existingIndex === null || typeof existingIndex !== "object" || !("schemaVersion" in existingIndex) || existingIndex.schemaVersion !== 1 || !("id" in existingIndex) || existingIndex.id !== id) tx.set(index, { schemaVersion: 1, id });
    return { kind: "accepted" as const, state, start, generation, forceLaunch, previousLaunch, epoch: fence.epoch };
  });
  const first = await accept(true);
  const result = first.kind === "retry" ? await accept(false) : first;
  if (result.kind === "retry") throw new StudioReviewWorkFullError();
  if (!result.start) return { id, state: result.state, started: false };
  const unchanged = (current: StudioReviewMediaState, rawClaim: unknown, rawAttempt: unknown): boolean =>
    current.state === result.state.state && current.attempt === result.state.attempt && current.runner === result.state.runner &&
    current.leaseUntil === result.state.leaseUntil && current.updatedAt === result.state.updatedAt &&
    claimGeneration(rawClaim) === result.generation &&
    typeof rawAttempt === "object" && rawAttempt !== null && !Array.isArray(rawAttempt) &&
    "format" in rawAttempt && rawAttempt.format === "studio-review-source-attempt-v1" &&
    "token" in rawAttempt && rawAttempt.token === attemptToken;
  const sourceGuard = async (tx: StateTransaction): Promise<void> => {
    const [rawState, rawClaim, rawAttempt] = await Promise.all([
      tx.get<unknown>(stateDoc), tx.get<unknown>(claimDoc), tx.get<unknown>(attemptDoc),
      assertStudioWorkActive(tx, address, result.epoch),
    ]);
    await assertAudioReviewConsent(tx, address, clock(rt), consentSnapshot, consentScope);
    if (!unchanged(checkedState(rawState), rawClaim, rawAttempt)) throw new StateConflict("review source attempt lost");
  };
  try {
    const staging = rt.media.store.staging;
    if (!staging?.stageSource || !staging.commitSource) throw new StateConflict("review source staging unavailable");
    const owner = ownerOf(address, checked.value.stageId, id, undefined, result.epoch);
    const slot = await staging.stageSource(owner, content, "application/json", sourceGuard, attemptToken);
    if (slot.digest !== digest || slot.bytes !== content.byteLength || slot.mediaType !== "application/json") throw new StateConflict("review source storage mismatch");
    await staging.commitSource(owner, slot, sourceGuard);
  } catch (error) {
    // A consent hold or temporary transport refusal leaves the indexed attempt retryable.
    if (error instanceof StudioConsentHeld || error instanceof StudioConsentFenceMoved ||
      (error instanceof StudioMediaRefused && error.code === "storage_unavailable") ||
      (error instanceof StateConflict && error.message === "send permits full")) throw error;
    // An older upload must never fail a replacement attempt or an already claimed worker.
    await rt.db.transaction(async (tx) => {
      const [rawState, rawClaim, rawAttempt, rawLaunch, work, fence] = await Promise.all([
        tx.get<unknown>(stateDoc), tx.get<unknown>(claimDoc), tx.get<unknown>(attemptDoc), tx.get<unknown>(launchPath(address, id)),
        readStudioReviewWorkIndex(tx, address), readStudioWorkFence(tx, address),
      ]);
      const current = checkedState(rawState);
      if (fence.state !== "active" || fence.epoch !== result.epoch || current.state !== "queued" || checkedLaunch(rawLaunch) !== null ||
        !unchanged(current, rawClaim, rawAttempt) || checkedClaim(rawClaim)?.committed !== undefined) return;
      const failed: StudioReviewMediaState = { ...current, state: "failed", updatedAt: new Date(clock(rt)).toISOString(), failure: failureOf(error) };
      const nextWork = syncStudioReviewWork(work, id, false);
      tx.set(stateDoc, failed);
      if (nextWork !== null) writeStudioReviewWorkIndex(tx, address, nextWork);
    }).catch(() => { /* A later archive or retry can recover an unrecorded failure. */ });
    throw error;
  }
  const launch = await prepareReviewLaunch(rt, address, id, {
    epoch: result.epoch, force: result.forceLaunch, expectedLaunch: result.previousLaunch, guard: sourceGuard,
  });
  if (launch === null) return { id, state: checkedState(await rt.db.get<unknown>(stateDoc)), started: false };
  let sent: boolean | StudioMediaLaunchResult = false;
  try { sent = await sendReviewLaunch(rt.media.jobs, launch); }
  catch { /* The remote service may have accepted the request. Recovery uses the same record. */ }
  await launch.complete?.(sent).catch(() => { /* A later retry retains the same ticket. */ });
  const started = typeof sent === "boolean" ? sent : sent.delivery === "accepted";
  return { id, state: checkedState(await rt.db.get<unknown>(stateDoc)), started };
}

/** Reads a version's media through the caller's transaction or another consistent reader. */
export async function studioReviewMediaFrom(reader: Pick<StateTransaction, "get">, address: StudioAddress, stageId: StageId, version: number): Promise<StudioReviewMediaRead | null> {
  const index = await reader.get<{ readonly schemaVersion: number; readonly id: string }>(indexPath(address, stageId, version));
  if (index === null) return null;
  if (index.schemaVersion !== 1 || typeof index.id !== "string" || !ID.test(index.id)) throw new StateConflict("invalid review media index");
  const [rawRecord, rawState] = await Promise.all([reader.get<unknown>(recordPath(address, index.id)), reader.get<unknown>(statePath(address, index.id))]);
  const record = checkedRecord(rawRecord, address, index.id), state = checkedState(rawState);
  if (record.stageId !== stageId || record.version !== version) throw new StateConflict("review media index mismatch");
  return { record, state };
}

/** A delivery is owned only by the exact finished review or an indexed job with a committed source. */
export async function studioReviewCopyHandoff(reader: Pick<StateTransaction, "get">, address: StudioAddress, source: StudioReviewSource, id: string): Promise<boolean> {
  const checked = validateReviewSource(source);
  if (!checked.valid || checked.value.productionId !== address.productionId) return false;
  const content = Buffer.from(canonicalStateJson(checked.value), "utf8");
  const digest = `sha256:${createHash("sha256").update(content).digest("hex")}`;
  const expectedId = `rm_${createHash("sha256").update(`${REVIEW_PROFILE_ID}\n${digest}`).digest("hex").slice(0, 40)}`;
  if (id !== expectedId) return false;
  const read = await studioReviewMediaFrom(reader, address, checked.value.stageId, checked.value.version);
  if (!read || read.record.id !== id || read.record.sourceDigest !== digest) return false;
  if (read.state.state === "finished") {
    if (read.state.outputs === null) return false;
    const claim = checkedClaim(await reader.get<unknown>(claimPath(address, id)));
    if (!claim?.committed || claim.reclaimed?.generation === claim.generation) return false;
    const output = canonicalStateJson(read.state.outputs);
    return "format" in claim.committed
      ? `sha256:${createHash("sha256").update(output).digest("hex")}` === claim.committed.outputs.digest
      : canonicalStateJson(claim.committed.outputs) === output;
  }
  if (read.state.state !== "queued" && read.state.state !== "running") return false;
  const owner = ownerOf(address, checked.value.stageId, id);
  const [work, staged, artifact, sourceGrant] = await Promise.all([
    readStudioReviewWorkIndex(reader, address),
    readStudioReviewSourceRecord(reader, address, id),
    studioGrantedMediaFrom(reader, address, digest, false),
    reader.get<{ digest: string; productionId: string; unitId: string; operation: string; sourceDigest?: string }>(hostedArtifactSourceGrantPath(address.accountId, digest, owner)),
  ]);
  if (!work.includes(id) || staged?.state !== "staged" || staged.digest !== digest || staged.bytes !== content.byteLength || staged.mediaType !== "application/json") return false;
  if (await reader.get(studioReviewSourceFencePath(address, id, staged.staged)) !== null) return false;
  return artifact?.digest === digest && artifact.bytes === content.byteLength && artifact.mediaType === "application/json" && artifact.durationSeconds === null &&
    sourceGrant?.digest === digest && sourceGrant.productionId === address.productionId && sourceGrant.unitId === owner.unitId && sourceGrant.operation === id && sourceGrant.sourceDigest === undefined;
}

export async function studioReviewMediaFor(db: StateDatabase, address: StudioAddress, stageId: StageId, version: number): Promise<StudioReviewMediaRead | null> {
  return db.transaction((tx) => studioReviewMediaFrom(tx, address, stageId, version));
}

type Claim = { readonly runner: string; readonly attempt: number; readonly generation: number; readonly epoch: string | null };
async function readClaim(tx: StateTransaction, rt: StudioReviewJobRuntime, address: StudioAddress, id: string, claim: Claim): Promise<{ readonly state: StudioReviewMediaState; readonly now: number; readonly held: boolean }> {
  const [rawState, rawGeneration, fence] = await Promise.all([
    tx.get<unknown>(statePath(address, id)), tx.get<unknown>(claimPath(address, id)), readStudioWorkFence(tx, address),
  ]);
  const state = checkedState(rawState), now = clock(rt), document = checkedClaim(rawGeneration);
  const held = fence.state === "active" && fence.epoch === claim.epoch && state.state === "running" && state.runner === claim.runner && state.attempt === claim.attempt &&
    state.leaseUntil !== null && Date.parse(state.leaseUntil) > now && document?.generation === claim.generation &&
    document.committed === undefined && document.reclaimed?.generation !== claim.generation;
  return { state, now, held };
}
async function deferReviewConsent(rt: StudioReviewJobRuntime, address: StudioAddress, id: string, claim: Claim): Promise<{ readonly held: boolean; readonly state: StudioReviewMediaState }> {
  return rt.db.transaction(async (tx) => {
    const [rawState, rawClaim, fence] = await Promise.all([
      tx.get<unknown>(statePath(address, id)), tx.get<unknown>(claimPath(address, id)), readStudioWorkFence(tx, address),
    ]);
    const state = checkedState(rawState), document = checkedClaim(rawClaim), now = clock(rt);
    const held = fence.state === "active" && fence.epoch === claim.epoch && state.state === "running" &&
      state.runner === claim.runner && state.attempt === claim.attempt && state.leaseUntil !== null && Date.parse(state.leaseUntil) > now &&
      document?.generation === claim.generation && document.reclaimed?.generation !== claim.generation;
    if (!held) return { held: false, state };
    const queued: StudioReviewMediaState = { ...state, state: "queued", attempt: Math.max(0, claim.attempt - 1), runner: null, leaseUntil: null, updatedAt: new Date(now).toISOString(), outputs: null, failure: null };
    tx.set(statePath(address, id), queued);
    return { held: true, state: queued };
  });
}
async function updateClaim(rt: StudioReviewJobRuntime, address: StudioAddress, id: string, claim: Claim, change: "renew" | { readonly failure: ReviewMediaFailure; readonly consent?: StudioConsentFence }): Promise<{ readonly held: boolean; readonly state: StudioReviewMediaState }> {
  return rt.db.transaction(async (tx) => {
    const path = statePath(address, id);
    const { state, now, held } = await readClaim(tx, rt, address, id, claim);
    if (!held) return { held: false, state };
    if (change !== "renew" && change.consent) await assertStudioConsentFence(tx, address, new Date(now).toISOString(), change.consent);
    const work = change === "renew" ? null : await readStudioReviewWorkIndex(tx, address);
    const nextWork = work === null ? null : syncStudioReviewWork(work, id, false);
    const updated: StudioReviewMediaState = change === "renew"
      ? { ...state, leaseUntil: new Date(now + LEASE_MS).toISOString(), updatedAt: new Date(now).toISOString() }
      : { ...state, state: "failed", leaseUntil: null, updatedAt: new Date(now).toISOString(), outputs: null, failure: change.failure };
    tx.set(path, updated);
    if (nextWork !== null) writeStudioReviewWorkIndex(tx, address, nextWork);
    return { held: true, state: updated };
  });
}

async function reviewDecoderSend(rt: StudioReviewJobRuntime, address: StudioAddress, id: string, claim: Claim, subject: unknown, timeoutMs: number, lost: AbortSignal): Promise<StudioReviewSend> {
  const skew = rt.maxClockSkewMs ?? 1_000;
  const consentSnapshot = await captureStudioAudioConsent(rt.db, address);
  const record = checkedRecord(await rt.db.get<unknown>(recordPath(address, id)), address, id);
  const scope = consentSnapshot.medium === "audio" ? studioAudioReviewSourceScope(await readSource(rt, address, record)) : { refs: [], digests: [] };
  const permit = await armStudioSendPermit({ db: rt.db, ...(rt.clock === undefined ? {} : { clock: rt.clock }), maxClockSkewMs: skew }, address, {
    kind: "decoder", subject: { recordId: id, ...claim, subject }, expectedEpoch: claim.epoch,
    ttlMs: timeoutMs + 60_000 + 2 * skew,
    guard: async (tx) => {
      if (!(await readClaim(tx, rt, address, id, claim)).held) throw new StateConflict("review media lease lost");
      const current = checkedRecord(await tx.get<unknown>(recordPath(address, id)), address, id);
      if (canonicalStateJson(current) !== canonicalStateJson(record)) throw new StateConflict("review source changed");
      await assertAudioReviewConsent(tx, address, clock(rt), consentSnapshot, scope);
    },
  });
  return {
    recordId: id, ...claim,
    async authorize() { lost.throwIfAborted(); await permit.authorize(); lost.throwIfAborted(); },
    signal() { return AbortSignal.any([lost, permit.signal()]); },
    complete() { return permit.complete(); },
    workSignal: lost,
  };
}

interface Join { readonly at: number; readonly before: string; readonly after: string; readonly label: string }
function joinsOf(source: StudioReviewSource): Join[] {
  if (source.joins !== null) return [...source.joins].sort((a, b) => a.at - b.at);
  const joins: Join[] = [];
  for (const track of source.tracks) {
    if (track.kind !== "Video") continue;
    const items = [...track.items].sort((a, b) => a.start - b.start);
    for (let i = 1; i < items.length; i++) {
      const before = items[i - 1]!, after = items[i]!;
      if (before.start + before.duration === after.start) joins.push({ at: after.start, before: before.label, after: after.label, label: [...`${before.label} to ${after.label}`].slice(0, 500).join("") });
    }
  }
  return joins.sort((a, b) => a.at - b.at);
}

async function deriveWithHeartbeat(rt: StudioReviewJobRuntime, address: StudioAddress, id: string, claim: Claim, input: Omit<Parameters<StudioReviewMediaTool["derive"]>[0], "send">): Promise<ReviewMediaOutcome> {
  if (rt.media.tool === null) throw new MediaFailure("worker_unavailable", "Media tool unavailable");
  let held = true;
  const controller = new AbortController();
  let renewal: Promise<void> = Promise.resolve();
  const timer = setInterval(() => {
    renewal = renewal.then(async () => {
      if (held) held = (await updateClaim(rt, address, id, claim, "renew")).held;
      if (!held) controller.abort();
    }).catch(() => { held = false; controller.abort(); });
  }, LEASE_MS / 3);
  try {
    if (!(await rt.db.transaction((tx) => readClaim(tx, rt, address, id, claim))).held) throw new MediaFailure("worker_unavailable", "Review lease was lost");
    const send = await reviewDecoderSend(rt, address, id, claim, { operation: "derive", digest: input.program.digest, ...(input.parts ? { parts: input.parts.map(({ digest, mediaType }) => ({ digest, mediaType })) } : {}), rate: input.rate, windows: input.windows }, REVIEW_MEDIA_TIMEOUT_MS, controller.signal);
    const output = await rt.media.tool.derive({ ...input, send });
    await renewal;
    if (!held) throw new MediaFailure("worker_unavailable", "Review lease was lost");
    return output;
  } finally {
    controller.abort();
    clearInterval(timer);
    await renewal;
  }
}

const REVIEW_SPEECH_DEADLINE_MS = 3_600_000;

async function soundForTarget(
  rt: StudioReviewJobRuntime, address: StudioAddress, id: string, claim: Claim, started: number,
  target: StudioReviewSoundEntry["target"], source: StudioStoredMedia,
  copy: { readonly bytes: number; readonly mediaType: string },
  sound: ReviewMediaOutcome["sound"],
): Promise<StudioReviewSoundEntry> {
  const original = { digest: source.digest, mediaType: source.mediaType as "video/mp4" | "audio/mp4" | "audio/mpeg" | "audio/wav" };
  if (sound === null) return { target, source: original, audio: false };
  const base = { target, source: original, audio: true as const, durationUs: sound.durationUs, loudness: sound.loudness };
  if (copy.mediaType === "audio/mp4" && copy.bytes <= REVIEW_WHOLE_AUDIO_MAX_BYTES) return { ...base, speech: { state: "skipped" } };
  if (sound.durationUs * 32_000 / 1_000_000 + 44 >= TRANSCRIBE_MAX_WAV_BYTES) {
    return { ...base, speech: { state: "unavailable", code: "too_long", detail: "The decoded audio exceeds the transcription limit" } };
  }
  let held = true, renewal: Promise<void> = Promise.resolve();
  const controller = new AbortController();
  const timer = setInterval(() => {
    renewal = renewal.then(async () => {
      if (held) held = (await updateClaim(rt, address, id, claim, "renew")).held;
      if (!held) controller.abort();
    }).catch(() => { held = false; controller.abort(); });
  }, LEASE_MS / 3);
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (clock(rt) - started + TRANSCRIBE_TIMEOUT_MS > REVIEW_SPEECH_DEADLINE_MS || !rt.media.tool) {
        return { ...base, speech: { state: "unavailable", code: "worker_unavailable", detail: "The studio ran out of time to write down these words" } };
      }
      const began = clock(rt);
      try {
        if (!(await rt.db.transaction((tx) => readClaim(tx, rt, address, id, claim))).held) throw new MediaFailure("worker_unavailable", "Review lease was lost");
        const send = await reviewDecoderSend(rt, address, id, claim, { operation: "transcribe", digest: source.digest, measuredDurationMs: sound.durationUs / 1000 }, TRANSCRIBE_TIMEOUT_MS, controller.signal);
        const result = await rt.media.tool.transcribe({ source, measuredDurationMs: sound.durationUs / 1000, send });
        await renewal;
        if (!held) throw new MediaFailure("worker_unavailable", "Review lease was lost");
        if (result.outcome.sourceDigest !== source.digest) throw new TranscribeError("worker_unavailable", "Transcription source mismatch");
        return { ...base, speech: { state: "measured", tool: result.outcome.tool, transcript: { digest: result.outcome.transcript.digest, bytes: result.outcome.transcript.bytes }, decodedMs: result.outcome.durationMs, text: result.transcription.text, words: [...result.transcription.words] } };
      } catch (error) {
        if (error instanceof StudioConsentHeld || error instanceof StudioConsentFenceMoved) throw error;
        if (controller.signal.aborted) throw new MediaFailure("worker_unavailable", "Review lease was lost");
        if (!(await rt.db.transaction((tx) => readClaim(tx, rt, address, id, claim))).held) {
          controller.abort();
          throw new MediaFailure("worker_unavailable", "Review lease was lost");
        }
        if (error instanceof MediaFailure) throw error;
        if (error instanceof StateConflict && error.message === "send permits full") throw error;
        const code = error instanceof TranscribeError ? error.code : "worker_unavailable";
        const detail = error instanceof Error && error.message ? [...error.message].slice(0, 500).join("") : "Transcription unavailable";
        if (code !== "worker_unavailable" || attempt === 2 || clock(rt) - began >= 60_000) return { ...base, speech: { state: "unavailable", code, detail } };
        const delay = Promise.withResolvers<void>();
        setTimeout(delay.resolve, 30_000);
        await delay.promise;
        await renewal;
        if (!held) throw new MediaFailure("worker_unavailable", "Review lease was lost");
      }
    }
    throw new MediaFailure("worker_unavailable", "Transcription attempts exhausted");
  } finally {
    controller.abort();
    clearInterval(timer);
    await renewal;
  }
}

async function verifyFile(store: StudioMediaStore, address: StudioAddress, file: { readonly digest: string; readonly bytes: number }, mediaType: string): Promise<void> {
  const stored = await store.stat(address, file.digest);
  if (stored === null || stored.bytes !== file.bytes || stored.mediaType !== mediaType) throw new MediaFailure("worker_unavailable", "Review output was not stored");
}

interface PreparedReviewCommit {
  readonly outputs: ReviewMediaOutputs;
  readonly items: StudioReviewItems | null;
  readonly files: readonly (StudioStagedReviewFile & StudioStagedReviewSource)[];
  readonly prepared: PreparedJsonValues | null;
}

async function prepareReviewCommit(db: StateDatabase, address: StudioAddress, commit: ReviewCommit): Promise<PreparedReviewCommit> {
  if (!("format" in commit)) {
    return {
      outputs: commit.outputs, items: await loadStudioReviewItems(db, address, commit.outputs),
      files: Object.entries(commit.sources).map(([digest, source]) => ({ digest, ...source })).sort((a, b) => a.digest.localeCompare(b.digest)), prepared: null
    };
  }
  const scope = reviewScope(address);
  const head = await prepareJsonValues(db, scope, { outputs: commit.outputs, files: commit.files });
  const outputs = reviewMediaOutputsSchema.parse(head.values.outputs);
  const refs = { outputs: commit.outputs, files: commit.files, ...(outputs.items ? { items: outputs.items } : {}) };
  const prepared = outputs.items ? await prepareJsonValues(db, scope, refs) : head;
  const files = reviewMediaStagedFilesSchema.parse(prepared.values.files);
  const items = outputs.items ? { ref: outputs.items, entries: reviewMediaItemsSchema.parse(prepared.values.items) } : null;
  return { outputs, items, files, prepared };
}

async function reviewCommitFiles(store: StudioMediaStore, address: StudioAddress, record: ReviewMediaRecord, outputs: ReviewMediaOutputs, items: StudioReviewItems | null): Promise<readonly StudioStagedReviewFile[]> {
  const files: StudioStagedReviewFile[] = [];
  for (const digest of [...new Set(outputDigests(record, outputs, items))].sort()) {
    const stored = await store.stat(address, digest);
    if (stored === null) throw new MediaFailure("worker_unavailable", "A review output is not granted");
    files.push({ digest, bytes: stored.bytes, mediaType: stored.mediaType });
  }
  return files;
}

async function commitReviewOutputs(rt: StudioReviewJobRuntime, address: StudioAddress, record: ReviewMediaRecord, source: StudioReviewSource, state: StudioReviewMediaState, claim: Claim, outputs: ReviewMediaOutputs, entries: readonly StudioReviewItem[] | null): Promise<ReviewCommit | null> {
  const staging = rt.media.store.staging;
  if (!staging) throw new MediaFailure("worker_unavailable", "Review staging is unavailable");
  const owner = ownerOf(address, record.stageId, record.id, claim.generation, claim.epoch), scope = reviewScope(address);
  const consent = await prepareStudioConsentFence(rt, address, studioAudioReviewSourceScope(source));
  let held = true, renewal: Promise<void> = Promise.resolve();
  const timer = setInterval(() => {
    renewal = renewal.then(async () => { if (held) held = (await updateClaim(rt, address, record.id, claim, "renew")).held; }).catch(() => { held = false; });
  }, LEASE_MS / 3);
  const assertActive = () => { if (!held) throw new MediaFailure("worker_unavailable", "Review lease was lost"); };
  const fencedDb: StateDatabase = {
    get: rt.db.get.bind(rt.db), listActions: rt.db.listActions.bind(rt.db),
    transaction: (body) => rt.db.transaction(async (tx) => {
      if (!(await readClaim(tx, rt, address, record.id, claim)).held) throw new StateConflict("review media lease lost");
      return body(tx);
    }),
  };
  try {
    let items: StudioReviewItems | null = null;
    const checkedEntries = entries ? reviewMediaItemsSchema.parse(entries) : null;
    if (checkedEntries) {
      const bytes = Buffer.from(canonicalStateJson(checkedEntries), "utf8");
      const ref = { format: "json-pages-v1" as const, kind: "review-media-items" as const, digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, bytes: bytes.length, pageCount: Math.ceil(bytes.length / 65_536) };
      reviewMediaItemsRefSchema.parse(ref);
      outputs = { ...outputs, items: ref };
      items = { ref, entries: checkedEntries };
    }
    try { encodeFirestoreDocument({ ...state, state: "finished", leaseUntil: null, outputs, failure: null }); }
    catch { throw new MediaFailure("too_long", "Review outputs exceed the record limit"); }
    if (checkedEntries) {
      const ref = await publishJsonValue(fencedDb, scope, "review-media-items", checkedEntries, { assertActive });
      if (canonicalStateJson(ref) !== canonicalStateJson(outputs.items)) throw new StateConflict("review item index changed during publication");
    }
    const allFiles = await reviewCommitFiles(rt.media.store, address, record, outputs, items);
    const staged: (StudioStagedReviewFile & StudioStagedReviewSource)[] = [];
    for (const file of allFiles) {
      assertActive();
      if (await staging.stored(file)) continue;
      const source = file.digest === record.sourceDigest
        ? await staging.sourceSlot?.(owner, file) ?? null
        : await staging.source(owner, file);
      if (source === null) throw new MediaFailure(file.digest === record.sourceDigest ? "source_unreadable" : "worker_unavailable", "A review output is not stored or staged by this attempt");
      // The record's source digest identifies its special slot; v2 file pages have a strict, slot-free format.
      staged.push({ digest: file.digest, generation: source.generation, bytes: source.bytes, mediaType: source.mediaType });
    }
    const stagedFiles = reviewMediaStagedFilesSchema.parse(staged);
    if (Buffer.byteLength(canonicalStateJson(stagedFiles), "utf8") > REVIEW_FILES_MAX_BYTES ||
      Buffer.byteLength(canonicalStateJson(outputs), "utf8") > REVIEW_OUTPUTS_MAX_BYTES) throw new MediaFailure("too_long", "Review outputs exceed the record limit");
    const files = await publishJsonValue(fencedDb, scope, "review-media-files", stagedFiles, { assertActive });
    const outputRef = await publishJsonValue(fencedDb, scope, "review-media-outputs", outputs as unknown as Json, { assertActive });
    const committed: PagedReviewCommit = { format: "studio-review-commit-v2", outputs: outputRef, files };
    await renewal;
    assertActive();
    return await rt.db.transaction((tx) => withStudioConsentClearance(tx, address, new Date(clock(rt)).toISOString(), consent, async (clearance) => {
      const { held: stillHeld } = await readClaim(tx, rt, address, record.id, claim);
      const raw = await tx.get<unknown>(claimPath(address, record.id));
      const current = checkedClaim(raw);
      if (!stillHeld || !held || !current || current.generation !== claim.generation || current.committed !== undefined ||
        current.reclaimed?.generation === claim.generation) return null;
      await verifyPublishedJsonValue(tx, scope, files);
      await verifyPublishedJsonValue(tx, scope, outputRef);
      if (outputs.items) await verifyPublishedJsonValue(tx, scope, outputs.items);
      writeStudioDecision(tx, address, clearance, () => tx.set(claimPath(address, record.id), { ...(raw as Record<string, unknown>), committed }));
      return committed;
    }));
  } finally {
    clearInterval(timer);
    await renewal;
  }
}

function proofChunkPath(address: StudioAddress, id: string, generation: number, chunk: number): string {
  return `${promotionPath(address, id, generation)}/chunks/${String(chunk).padStart(6, "0")}`;
}

function checkedChunk(value: unknown, id: string, generation: number, files: string, chunk: number): ReviewPromotionDocument | null {
  if (value === null) return null;
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new StateConflict("invalid review promotion chunk");
  const raw = value as Record<string, unknown>;
  if (Object.keys(raw).sort().join(",") !== "chunk,digests,files,format,generation,recordId" || raw.format !== "studio-review-promotion-v2" ||
    raw.recordId !== id || raw.generation !== generation || raw.files !== files || raw.chunk !== chunk) throw new StateConflict("invalid review promotion chunk");
  return checkedPromotion({ format: "studio-review-promotion-v1", recordId: id, generation, digests: raw.digests }, id, generation);
}

async function finishCommittedReview(rt: StudioReviewJobRuntime, address: StudioAddress, record: ReviewMediaRecord, generation: number, committed: ReviewCommit, holder: Pick<Claim, "runner" | "attempt" | "epoch">, recovery: boolean, source?: StudioReviewSource): Promise<StudioReviewMediaState | "lost" | null> {
  const staging = rt.media.store.staging;
  if (!staging) return null;
  const fence = await readStudioWorkFence(rt.db, address);
  if (fence.state !== "active" || fence.epoch !== holder.epoch) return "lost";
  const consent = await prepareReviewConsent(rt, address, record, source);
  const consentGuard = (tx: StateTransaction) => assertStudioConsentFence(tx, address, new Date(clock(rt)).toISOString(), consent);
  if (consent.medium === "audio") await rt.db.transaction(consentGuard);
  const owner = ownerOf(address, record.stageId, record.id, generation, holder.epoch), loaded = await prepareReviewCommit(rt.db, address, committed);
  const paged = "format" in committed;
  const chunkCount = paged ? Math.ceil(loaded.files.length / 256) : 1;
  const pathFor = (index: number) => paged ? proofChunkPath(address, record.id, generation, index) : promotionPath(address, record.id, generation);
  const parseProof = (value: unknown, index: number) => paged ? checkedChunk(value, record.id, generation, committed.files.digest, index) : checkedPromotion(value, record.id, generation);
  const allFiles = await reviewCommitFiles(rt.media.store, address, record, loaded.outputs, loaded.items);
  const expected = new Map(allFiles.map((file) => [file.digest, file]));
  for (const file of loaded.files) {
    const found = expected.get(file.digest);
    if (!found || found.bytes !== file.bytes || found.mediaType !== file.mediaType) return null;
  }
  for (const [index, file] of loaded.files.entries()) {
    const chunk = paged ? Math.floor(index / 256) : 0, path = pathFor(chunk);
    let proof = parseProof(await rt.db.get<unknown>(path), chunk)?.digests[file.digest];
    if (proof !== undefined) {
      if (!proofMatches(file, proof, await staging.storedMetadata(file.digest))) return null;
      continue;
    }
    const source = paged && file.digest === record.sourceDigest ? { ...file, slot: "source" as const } : file;
    const made = await staging.promote(owner, file.digest, source, recovery, loaded.prepared, consent.medium === "audio" ? consentGuard : undefined);
    if (!made) {
      proof = parseProof(await rt.db.get<unknown>(path), chunk)?.digests[file.digest];
      if (!proofMatches(file, proof, await staging.storedMetadata(file.digest))) {
        const [currentFence, rawState] = await Promise.all([readStudioWorkFence(rt.db, address), rt.db.get<unknown>(statePath(address, record.id))]);
        const state = checkedState(rawState);
        if (currentFence.state !== "active" || currentFence.epoch !== holder.epoch ||
          state.state !== "running" || state.runner !== holder.runner || state.attempt !== holder.attempt) return "lost";
        return null;
      }
      continue;
    }
    const stillHeld = await rt.db.transaction((tx) => withStudioConsentClearance(tx, address, new Date(clock(rt)).toISOString(), consent, async (clearance) => {
      const [rawClaim, rawProof, rawState, currentFence] = await Promise.all([
        tx.get<unknown>(claimPath(address, record.id)), tx.get<unknown>(path),
        tx.get<unknown>(statePath(address, record.id)), readStudioWorkFence(tx, address),
      ]);
      const current = checkedClaim(rawClaim), existing = parseProof(rawProof, chunk), state = checkedState(rawState);
      if (currentFence.state !== "active" || currentFence.epoch !== holder.epoch ||
        state.state !== "running" || state.runner !== holder.runner || state.attempt !== holder.attempt) return false;
      if (!current || current.generation !== generation || !current.committed || canonicalStateJson(current.committed) !== canonicalStateJson(committed)) throw new StateConflict("review commit moved");
      if (loaded.prepared && paged) await verifyPreparedJsonValues(tx, reviewScope(address), loaded.prepared, { outputs: committed.outputs, files: committed.files, ...(loaded.outputs.items ? { items: loaded.outputs.items } : {}) });
      const prior = existing?.digests[file.digest];
      if (prior) {
        if (prior.storeGeneration !== made.storeGeneration || prior.bytes !== made.bytes || prior.mediaType !== made.mediaType) throw new StateConflict("review promotion proof conflict");
        return true;
      }
      const digests = { ...existing?.digests, [file.digest]: made };
      const next = paged ? { format: "studio-review-promotion-v2", recordId: record.id, generation, files: committed.files.digest, chunk, digests }
        : { format: "studio-review-promotion-v1", recordId: record.id, generation, digests };
      writeStudioDecision(tx, address, clearance, () => {
        if (existing === null) tx.create(path, next); else tx.set(path, next);
      });
      return true;
    }));
    if (!stillHeld) return "lost";
  }
  const proofSnapshots = await Promise.all(Array.from({ length: chunkCount }, (_, index) => rt.db.get<unknown>(pathFor(index))));
  for (const [index, file] of loaded.files.entries()) {
    const chunk = paged ? Math.floor(index / 256) : 0;
    const proof = parseProof(proofSnapshots[chunk], chunk)?.digests[file.digest];
    if (!proofMatches(file, proof, await staging.storedMetadata(file.digest))) return null;
  }
  const promoted = new Set(loaded.files.map((file) => file.digest));
  for (const file of allFiles) {
    // Staged files already have a generation-bound, metadata-checked promotion proof.
    if (!promoted.has(file.digest) && !(await staging.stored(file))) return null;
  }
  return rt.db.transaction<StudioReviewMediaState | "lost" | null>((tx) => withStudioConsentClearance(tx, address, new Date(clock(rt)).toISOString(), consent, async (clearance) => {
    const [rawRecord, rawClaim, rawState, work, fence, ...rawProofs] = await Promise.all([
      tx.get<unknown>(recordPath(address, record.id)), tx.get<unknown>(claimPath(address, record.id)),
      tx.get<unknown>(statePath(address, record.id)), readStudioReviewWorkIndex(tx, address), readStudioWorkFence(tx, address),
      ...Array.from({ length: chunkCount }, (_, i) => tx.get<unknown>(pathFor(i))),
    ]);
    const current = checkedClaim(rawClaim), currentState = checkedState(rawState);
    if (fence.state !== "active" || fence.epoch !== holder.epoch) return "lost";
    if (canonicalStateJson(checkedRecord(rawRecord, address, record.id)) !== canonicalStateJson(record) ||
      !current || current.generation !== generation || !current.committed || canonicalStateJson(current.committed) !== canonicalStateJson(committed)) return null;
    if (loaded.prepared && paged) await verifyPreparedJsonValues(tx, reviewScope(address), loaded.prepared, { outputs: committed.outputs, files: committed.files, ...(loaded.outputs.items ? { items: loaded.outputs.items } : {}) });
    if (rawProofs.some((proof, index) => canonicalStateJson(proof) !== canonicalStateJson(proofSnapshots[index]))) return null;
    for (const [index, file] of loaded.files.entries()) {
      const chunk = paged ? Math.floor(index / 256) : 0, proof = parseProof(rawProofs[chunk], chunk)?.digests[file.digest];
      if (!proof || proof.bytes !== file.bytes || proof.mediaType !== file.mediaType) return null;
    }
    if (currentState.state === "finished") {
      const digest = `sha256:${createHash("sha256").update(canonicalStateJson(currentState.outputs)).digest("hex")}`;
      return paged ? (digest === committed.outputs.digest ? currentState : null) : (canonicalStateJson(currentState.outputs) === canonicalStateJson(loaded.outputs) ? currentState : null);
    }
    if (currentState.state !== "running") return null;
    if (currentState.runner !== holder.runner || currentState.attempt !== holder.attempt || holder.attempt < 1 || generation < 1) return "lost";
    const now = clock(rt);
    const journal = await prepareStudioActJournal(tx, address, now, holder.epoch);
    journal.append({ kind: "media_ready", stageId: record.stageId, version: record.version });
    const nextWork = syncStudioReviewWork(work, record.id, false);
    const next: StudioReviewMediaState = { ...currentState, state: "finished", leaseUntil: null, updatedAt: new Date(now).toISOString(), outputs: loaded.outputs, failure: null };
    assertStateMutationBudget([next, ...(nextWork === null ? [] : [{ format: STUDIO_REVIEW_WORK_FORMAT, ids: nextWork }]), ...journal.mutationDocuments()]);
    writeStudioDecision(tx, address, clearance, () => {
      tx.set(statePath(address, record.id), next);
      if (nextWork !== null) writeStudioReviewWorkIndex(tx, address, nextWork);
      journal.write();
    });
    return next;
  }));
}

export async function runStudioReviewMedia(rt: StudioReviewJobRuntime, address: StudioAddress, id: string, options: StudioReviewJobOptions): Promise<StudioReviewMediaState> {
  if (!options.runner || [...options.runner].length > 500) throw new StudioReviewMediaRefused("invalid_source", "Invalid review runner");
  if ((options.launchAttempt === undefined) !== (options.epoch === undefined) ||
    (options.launchAttempt !== undefined && !UUID.test(options.launchAttempt))) throw new StudioReviewMediaRefused("invalid_source", "Invalid review launch");
  const claimed = await rt.db.transaction(async (tx) => {
    const [rawRecord, rawState, rawClaim, rawLaunch, work, fence] = await Promise.all([
      tx.get<unknown>(recordPath(address, id)), tx.get<unknown>(statePath(address, id)), tx.get<unknown>(claimPath(address, id)),
      tx.get<unknown>(launchPath(address, id)), readStudioReviewWorkIndex(tx, address), readStudioWorkFence(tx, address),
    ]);
    const record = checkedRecord(rawRecord, address, id), state = checkedState(rawState), now = clock(rt), document = checkedClaim(rawClaim);
    const launch = options.launchAttempt === undefined ? null : checkedLaunch(rawLaunch);
    if (fence.state !== "active" || fence.epoch !== (options.epoch ?? null) ||
      (options.launchAttempt !== undefined && (launch?.format !== "studio-review-launch-v2" || launch.attemptId !== options.launchAttempt || launch.epoch !== fence.epoch || launch.consumed === true || launchEnded(launch)))) {
      return { record, state, claim: null, disposition: "busy" as const };
    }
    if (state.state === "finished") return { record, state, claim: null, disposition: "settled" as const };
    if (document?.committed !== undefined) {
      if (state.state === "running" && state.leaseUntil !== null && Date.parse(state.leaseUntil) > now) {
        if (state.runner === null || state.attempt < 1) throw new StateConflict("invalid live review recovery identity");
        const nextWork = syncStudioReviewWork(work, id, true);
        if (nextWork !== null) writeStudioReviewWorkIndex(tx, address, nextWork);
        return { record, state, claim: null, disposition: "busy" as const };
      }
      const attempt = state.attempt + 1;
      if (!Number.isSafeInteger(attempt)) throw new StateConflict("review recovery attempt exhausted");
      const claim = { runner: options.runner, attempt, generation: document.generation, epoch: fence.epoch };
      const running: StudioReviewMediaState = {
        ...state, state: "running", runner: claim.runner, attempt: claim.attempt,
        leaseUntil: new Date(now + LEASE_MS).toISOString(), updatedAt: new Date(now).toISOString(), outputs: null, failure: null
      };
      const nextWork = syncStudioReviewWork(work, id, true);
      if (launch?.format === "studio-review-launch-v2") tx.set(launchPath(address, id), { ...launch, consumed: true });
      tx.set(statePath(address, id), running);
      if (nextWork !== null) writeStudioReviewWorkIndex(tx, address, nextWork);
      return { record, state: running, claim, disposition: "committed" as const, committed: document.committed, generation: document.generation };
    }
    if (state.state === "failed") return { record, state, claim: null, disposition: "settled" as const };
    if (state.state === "running" && state.leaseUntil !== null && Date.parse(state.leaseUntil) > now) {
      const nextWork = syncStudioReviewWork(work, id, true);
      if (nextWork !== null) writeStudioReviewWorkIndex(tx, address, nextWork);
      return { record, state, claim: null, disposition: "busy" as const };
    }
    if (state.attempt >= 3) {
      const failed: StudioReviewMediaState = { ...state, state: "failed", leaseUntil: null, updatedAt: new Date(now).toISOString(), outputs: null, failure: { code: "worker_unavailable", detail: "Review media attempts were exhausted" } };
      const nextWork = syncStudioReviewWork(work, id, false);
      tx.set(statePath(address, id), failed);
      if (nextWork !== null) writeStudioReviewWorkIndex(tx, address, nextWork);
      return { record, state: failed, claim: null, disposition: "exhausted" as const };
    }
    const generation = document?.generation ?? 0;
    if (generation === Number.MAX_SAFE_INTEGER) throw new StateConflict("review claim generation exhausted");
    const claim = { runner: options.runner, attempt: state.attempt + 1, generation: generation + 1, epoch: fence.epoch };
    const running: StudioReviewMediaState = { ...state, state: "running", attempt: claim.attempt, runner: claim.runner, leaseUntil: new Date(now + LEASE_MS).toISOString(), updatedAt: new Date(now).toISOString(), outputs: null, failure: null };
    const nextWork = syncStudioReviewWork(work, id, true);
    if (launch?.format === "studio-review-launch-v2") tx.set(launchPath(address, id), { ...launch, consumed: true });
    tx.set(claimPath(address, id), { schemaVersion: 1, generation: claim.generation });
    tx.set(statePath(address, id), running);
    if (nextWork !== null) writeStudioReviewWorkIndex(tx, address, nextWork);
    return { record, state: running, claim, disposition: "claimed" as const };
  });
  options.onDisposition?.(claimed.disposition);
  const trace = (phase: string) => { if (claimed.record.stageId === "cut" && claimed.record.version >= 2) console.log(`AUDIO_REVIEW ${Date.now()} ${id} v${claimed.record.version} ${phase}`); };
  trace(`claim ${claimed.disposition}`);
  if (claimed.disposition === "committed") {
    try {
      const finished = await finishCommittedReview(rt, address, claimed.record, claimed.generation, claimed.committed, claimed.claim, true);
      if (finished === "lost") {
        options.onDisposition?.("lost");
        return checkedState(await rt.db.get<unknown>(statePath(address, id)));
      }
      if (finished !== null) return finished;
    } catch (error) {
      if (error instanceof StudioConsentHeld || error instanceof StudioConsentFenceMoved) {
        const deferred = await deferReviewConsent(rt, address, id, claimed.claim);
        options.onDisposition?.(deferred.held ? "busy" : "lost");
        return deferred.state;
      }
      /* The durable commit remains available for another recovery. */
    }
    options.onDisposition?.("promotion_blocked");
    return checkedState(await rt.db.get<unknown>(statePath(address, id)));
  }
  if (claimed.claim === null) return claimed.state;
  const claim = claimed.claim, owner = ownerOf(address, claimed.record.stageId, id, claimed.claim.generation, claimed.claim.epoch);
  const attemptStarted = clock(rt);
  const guard = async (tx: StateTransaction): Promise<void> => {
    if (!(await readClaim(tx, rt, address, id, claim)).held) throw new StateConflict("review media lease lost");
  };
  const lost = (state: StudioReviewMediaState): StudioReviewMediaState => {
    options.onDisposition?.("lost");
    return state;
  };
  let durable: ReviewCommit | null = null, reviewSource: StudioReviewSource | null = null;
  try {
    const source = await readSource(rt, address, claimed.record);
    trace("source loaded");
    reviewSource = source;
    const joins = joinsOf(source);
    if (joins.length > REVIEW_MAX_WINDOWS) throw new MediaFailure("too_long", "Too many review windows");
    const declaredFrames = source.frames;
    if (declaredFrames !== null && (declaredFrames > REVIEW_MAX_FRAMES || joins.some((join) => join.at >= declaredFrames))) throw new MediaFailure(declaredFrames > REVIEW_MAX_FRAMES ? "too_long" : "invalid_source", "Review joins exceed the program");
    const active = source.programs.find((program) => program.key === "GRADED") ?? source.programs[0]!;
    const programs = [active, ...source.programs.filter((program) => program !== active)];
    const requestedWindows = joins.map((join) => {
      const start = Math.max(0, join.at - 60);
      const end = source.frames === null ? join.at + 60 : Math.min(source.frames, join.at + 60);
      return { start, duration: end - start };
    });
    const proxies: ReviewMediaOutputs["proxies"][number][] = [];
    let first: ReviewMediaOutcome | null = null;
    let windows: (ReviewMediaOutputs["windows"][number] & Join)[] = [];
    for (const program of programs) {
      const parts: StudioStoredMedia[] | undefined = "parts" in program ? [] : undefined;
      if ("parts" in program && parts) for (const part of program.parts) {
        const stored = await rt.media.store.stat(address, part.digest);
        if (!stored) throw new MediaFailure("source_missing", "A program part is missing");
        if (stored.mediaType !== part.mediaType) throw new MediaFailure("invalid_source", "Program part media type does not match its source");
        parts.push(stored);
      }
      const digest = "parts" in program ? studioReviewPartsDigest(program.parts) : program.digest;
      const media = parts ? { digest, mediaType: "audio/mp4", bytes: parts.reduce((sum, part) => sum + part.bytes, 0), durationSeconds: null } : await rt.media.store.stat(address, digest);
      if (media === null) throw new MediaFailure("source_missing", "Program media is missing");
      if (media.mediaType !== program.mediaType) throw new MediaFailure("invalid_source", "Program media type does not match its source");
      trace("derive begin");
      const outcome = await deriveWithHeartbeat(rt, address, id, claim, { owner, program: media, ...(parts ? { parts } : {}), rate: source.rate, windows: program === active ? requestedWindows : [], guard });
      trace("derive done");
      if (outcome.sourceDigest !== digest || outcome.copy.frames !== outcome.probe.frames || !Number.isFinite(outcome.probe.durationSeconds) || outcome.probe.durationSeconds <= 0 ||
        (source.rate !== null && source.rate !== outcome.probe.rate) || (source.frames !== null && source.frames !== outcome.probe.frames) ||
        (first !== null && (outcome.probe.rate !== first.probe.rate || outcome.probe.frames !== first.probe.frames || outcome.tool.version !== first.tool.version))) {
        throw new MediaFailure("invalid_source", "Program media does not match the review timeline");
      }
      if (outcome.probe.audio !== (outcome.sound !== null)) throw new MediaFailure("worker_unavailable", "Review audio measurement is unavailable");
      if (!Number.isSafeInteger(outcome.probe.frames) || outcome.probe.frames < 1 || outcome.probe.frames > REVIEW_MAX_FRAMES ||
        !Number.isSafeInteger(outcome.probe.rate) || outcome.probe.rate < 1 || outcome.probe.rate > 120) throw new MediaFailure("invalid_source", "Invalid measured program length or rate");
      if (source.markers.some((marker) => marker.start >= outcome.probe.frames || marker.duration > outcome.probe.frames - marker.start)) throw new MediaFailure("invalid_source", "Review marker is outside the program");
      if (joins.some((join) => join.at >= outcome.probe.frames)) throw new MediaFailure("invalid_source", "Review join is outside the program");
      if (program === active) {
        if (outcome.windows.length !== requestedWindows.length) throw new MediaFailure("source_unreadable", "Review windows are incomplete");
        windows = outcome.windows.map((window, index) => {
          const expected = requestedWindows[index]!, join = joins[index]!;
          if (window.start !== expected.start || window.duration !== Math.min(expected.duration, outcome.probe.frames - expected.start) || join.at < window.start || join.at >= window.start + window.duration) throw new MediaFailure("source_unreadable", "Review window does not cover its join");
          return { ...join, ...window };
        });
        first = outcome;
      }
      proxies.push({ key: program.key, ...outcome.copy, width: outcome.probe.width, height: outcome.probe.height, audio: outcome.probe.audio });
      const renewed = await updateClaim(rt, address, id, claim, "renew");
      if (!renewed.held) return lost(renewed.state);
    }
    if (first === null) throw new MediaFailure("invalid_source", "Review source has no program");
    for (const proxy of proxies) await verifyFile(rt.media.store, address, proxy, proxy.mediaType);
    for (const window of windows) await verifyFile(rt.media.store, address, window, first.copy.mediaType);
    if (first.preview !== null) await verifyFile(rt.media.store, address, first.preview, "image/jpeg");
    if (first.strip !== null) await verifyFile(rt.media.store, address, first.strip, "image/jpeg");
    const activeMedia = await rt.media.store.stat(address, "parts" in active ? first.copy.digest : active.digest);
    if (!activeMedia) throw new MediaFailure("source_missing", "Program media is missing");
    trace("sound begin");
    const soundEntries: StudioReviewSoundEntry[] = [
      await soundForTarget(rt, address, id, claim, attemptStarted, { kind: "program", key: active.key }, activeMedia, first.copy, first.sound),
    ];
    trace("sound done");
    const entries: StudioReviewItem[] = [];
    let previousItems: StudioReviewItems | null = null, previousSound: StudioReviewSound | null = null;
    if (source.itemClips && claimed.record.version > 1) {
      const previous = await studioReviewMediaFor(rt.db, address, claimed.record.stageId, claimed.record.version - 1);
      if (previous?.state.state === "finished" && previous.state.outputs?.items) {
        try {
          previousItems = await loadStudioReviewItems(rt.db, address, previous.state.outputs);
          previousSound = await readStudioReviewSound(rt.media.store, address, previous, previousItems);
          if (!previousSound) previousItems = null;
        } catch { previousItems = null; previousSound = null; }
      }
    }
    const speechCache = new Map<string, StudioReviewSoundEntry>([[JSON.stringify([activeMedia.digest, first.copy.mediaType === "audio/mp4" && first.copy.bytes <= REVIEW_WHOLE_AUDIO_MAX_BYTES]), soundEntries[0]!]]);
    for (const track of source.itemClips ? source.tracks : []) for (const item of track.items) {
      if (!item.source) continue;
      const ref = { artifactId: item.source.artifactId, revision: item.source.revision, digest: item.source.digest };
      const original = await rt.media.store.stat(address, ref.digest);
      if (!original) throw new MediaFailure("source_missing", "Item media is missing");
      const old = previousItems?.entries.find((entry) => entry.track === track.id && entry.id === item.id && canonicalStateJson(entry.source) === canonicalStateJson(ref));
      let entry: StudioReviewItem | null = old ?? null;
      let itemSound = previousSound?.entries.find((candidate) => candidate.target.kind === "item" && candidate.target.track === track.id && candidate.target.id === item.id && candidate.source.digest === ref.digest) ?? null;
      if (entry) {
        try {
          await verifyFile(rt.media.store, address, entry, entry.mediaType);
          if (entry.preview) await verifyFile(rt.media.store, address, entry.preview, entry.preview.mediaType);
          if (entry.strip) await verifyFile(rt.media.store, address, entry.strip, entry.strip.mediaType);
        } catch { entry = null; itemSound = null; }
      }
      let measured: ReviewMediaOutcome["sound"] = itemSound?.audio ? { durationUs: itemSound.durationUs, loudness: itemSound.loudness } : null;
      if (!entry) {
        const outcome = await deriveWithHeartbeat(rt, address, id, claim, { owner, program: original, rate: null, windows: [], guard });
        if (outcome.sourceDigest !== ref.digest || outcome.copy.frames !== outcome.probe.frames || !Number.isSafeInteger(outcome.probe.frames) || outcome.probe.frames < 1 || outcome.probe.frames > REVIEW_MAX_FRAMES ||
          !Number.isSafeInteger(outcome.probe.rate) || outcome.probe.rate < 1 || outcome.probe.rate > 120 || outcome.windows.length !== 0 ||
          (original.mediaType === "video/mp4" ? outcome.copy.mediaType !== "video/mp4" : outcome.copy.mediaType !== "audio/mp4")) {
          throw new MediaFailure("source_unreadable", "Item copy does not match its original");
        }
        if (outcome.probe.audio !== (outcome.sound !== null)) throw new MediaFailure("worker_unavailable", "Item audio measurement is unavailable");
        entry = { track: track.id, id: item.id, source: ref, digest: outcome.copy.digest, bytes: outcome.copy.bytes, mediaType: outcome.copy.mediaType, frames: outcome.copy.frames, rate: outcome.probe.rate, preview: outcome.preview, strip: outcome.strip ? { ...outcome.strip, frames: [...outcome.strip.frames] } : null };
        await verifyFile(rt.media.store, address, entry, entry.mediaType);
        if (entry.preview) await verifyFile(rt.media.store, address, entry.preview, entry.preview.mediaType);
        if (entry.strip) await verifyFile(rt.media.store, address, entry.strip, entry.strip.mediaType);
        measured = outcome.sound;
        itemSound = null;
      }
      const target = { kind: "item" as const, track: track.id, id: item.id };
      if (!itemSound || (itemSound.audio && itemSound.speech.state === "unavailable" && (itemSound.speech.code === "worker_unavailable" || itemSound.speech.code === "source_missing" || itemSound.speech.code === "duration_unavailable"))) {
        const cacheKey = JSON.stringify([original.digest, entry.mediaType === "audio/mp4" && entry.bytes <= REVIEW_WHOLE_AUDIO_MAX_BYTES]);
        const cached = speechCache.get(cacheKey);
        itemSound = cached ? { ...cached, target } : await soundForTarget(rt, address, id, claim, attemptStarted, target, original, entry, measured);
        speechCache.set(cacheKey, itemSound);
      } else itemSound = { ...itemSound, target };
      entries.push(entry);
      soundEntries.push(itemSound);
      const renewed = await updateClaim(rt, address, id, claim, "renew");
      if (!renewed.held) return lost(renewed.state);
    }
    for (const [index, entry] of soundEntries.entries()) {
      const probe = { format: "studio-review-sound-v1", recordId: id, entries: [{ ...entry, target: { kind: "program", key: active.key } }] };
      if (!reviewSoundSchema.safeParse(probe).success && entry.audio && entry.speech.state === "measured") {
        soundEntries[index] = { ...entry, speech: { state: "unavailable", code: "worker_unavailable", detail: "The transcription result was invalid" } };
      }
    }
    let soundDoc: StudioReviewSound = { format: "studio-review-sound-v1", recordId: id, entries: soundEntries };
    for (let i = soundEntries.length - 1; Buffer.byteLength(canonicalStateJson(soundDoc), "utf8") > REVIEW_SOUND_MAX_BYTES && i >= 0; i--) {
      const entry = soundEntries[i]!;
      if (entry.audio && entry.speech.state === "measured") soundEntries[i] = { ...entry, speech: { state: "unavailable", code: "too_long", detail: "The sound document exceeds its limit" } };
      soundDoc = { ...soundDoc, entries: soundEntries };
    }
    const soundBytes = Buffer.from(canonicalStateJson(reviewSoundSchema.parse(soundDoc)), "utf8");
    if (soundBytes.length > REVIEW_SOUND_MAX_BYTES) throw new MediaFailure("too_long", "The sound document exceeds its limit");
    const soundFile = await rt.media.store.put(owner, soundBytes, "application/json", guard);
    await verifyFile(rt.media.store, address, soundFile, "application/json");
    const originalMediaTypes: Record<string, string> = {};
    const originals = new Set(source.tracks.flatMap((track) => track.items.flatMap((item) => item.source === null ? [] : [item.source.digest])));
    await Promise.all([...originals].map(async (digest) => {
      const original = await rt.media.store.stat(address, digest);
      if (original !== null) originalMediaTypes[digest] = original.mediaType;
    }));
    const timeline = buildStudioReviewTimeline({ source, sourceDigest: claimed.record.sourceDigest, frames: first.probe.frames, rate: first.probe.rate, proxies, windows, originalMediaTypes });
    // The serializer only inspects the OTIO discriminator; review metadata differs from assembly metadata.
    const encoded = Buffer.from(serializeOtio(timeline as unknown as OtioTimeline), "utf8");
    const beforeTimeline = await updateClaim(rt, address, id, claim, "renew");
    if (!beforeTimeline.held) return lost(beforeTimeline.state);
    const timelineFile = await rt.media.store.put(owner, encoded, "application/json", guard);
    const compactWindows = windows.map(({ at, start, duration, digest, bytes }) => ({ at, start, duration, digest, bytes }));
    const outputs = { rate: first.probe.rate, frames: first.probe.frames, timeline: { digest: timelineFile.digest, bytes: timelineFile.bytes }, proxies, windows: compactWindows, tool: first.tool, preview: first.preview, strip: first.strip, sound: { digest: soundFile.digest, bytes: soundFile.bytes } };
    const checked = reviewMediaOutputsSchema.safeParse(outputs);
    if (!checked.success) throw new MediaFailure("source_unreadable", "Review output facts are invalid");
    trace("commit begin");
    durable = await commitReviewOutputs(rt, address, claimed.record, source, beforeTimeline.state, claim, checked.data, source.itemClips ? entries : null);
    trace("commit done");
    if (durable === null) return lost(checkedState(await rt.db.get<unknown>(statePath(address, id))));
    const finished = await finishCommittedReview(rt, address, claimed.record, claim.generation, durable, claim, false, source);
    trace(`promotion done ${typeof finished === "object" && finished !== null ? finished.state : finished}`);
    if (finished === "lost") return lost(checkedState(await rt.db.get<unknown>(statePath(address, id))));
    if (finished !== null) return finished;
    options.onDisposition?.("promotion_blocked");
    return checkedState(await rt.db.get<unknown>(statePath(address, id)));
  } catch (error) {
    trace(`exception ${error instanceof Error ? error.stack : String(error)}`);
    if (error instanceof StudioConsentHeld || error instanceof StudioConsentFenceMoved) {
      const deferred = await deferReviewConsent(rt, address, id, claim);
      if (!deferred.held) return lost(deferred.state);
      options.onDisposition?.("busy");
      return deferred.state;
    }
    if (durable !== null) {
      options.onDisposition?.("promotion_blocked");
      return checkedState(await rt.db.get<unknown>(statePath(address, id)));
    }
    if ((error instanceof StateConflict && error.message === "send permits full") ||
      (error instanceof StudioMediaRefused && error.code === "storage_unavailable")) {
      const deferred = await rt.db.transaction(async (tx) => {
        const current = await readClaim(tx, rt, address, id, claim);
        if (!current.held) return current;
        const previousAttempt = Math.max(0, claim.attempt - 1);
        const state: StudioReviewMediaState = previousAttempt === 0
          ? { ...current.state, state: "queued", attempt: 0, runner: null, leaseUntil: null, updatedAt: new Date(current.now).toISOString() }
          : { ...current.state, attempt: previousAttempt, leaseUntil: new Date(Math.max(0, current.now - 1)).toISOString(), updatedAt: new Date(current.now).toISOString() };
        tx.set(statePath(address, id), state);
        return { ...current, state };
      });
      if (!deferred.held) return lost(deferred.state);
      options.onDisposition?.("busy");
      return deferred.state;
    }
    try {
      const consent = reviewSource === null ? undefined : await prepareReviewConsent(rt, address, claimed.record, reviewSource);
      const failed = await updateClaim(rt, address, id, claim, { failure: failureOf(error), ...(consent ? { consent } : {}) });
      return failed.held ? failed.state : lost(failed.state);
    } catch (refusal) {
      if (!(refusal instanceof StudioConsentHeld) && !(refusal instanceof StudioConsentFenceMoved)) throw refusal;
      const deferred = await deferReviewConsent(rt, address, id, claim);
      if (!deferred.held) return lost(deferred.state);
      options.onDisposition?.("busy");
      return deferred.state;
    }
  }
}

export function studioViewingDigests(read: StudioReviewMediaRead): readonly string[] {
  const outputs = read.state.outputs;
  if (read.state.state !== "finished" || outputs === null) return [];
  return [...new Set([outputs.timeline.digest, ...outputs.proxies.map((proxy) => proxy.digest), ...outputs.windows.map((window) => window.digest)])].sort();
}

function reviewScope(address: StudioAddress): StateScope {
  return { kind: "production", accountId: address.accountId, productionId: address.productionId };
}

export type PreparedStudioReviewItems = StudioReviewItems & { readonly prepared: PreparedJsonValues };

export async function loadStudioReviewItems(db: StateDatabase, address: StudioAddress, outputs: ReviewMediaOutputs): Promise<PreparedStudioReviewItems | null> {
  if (!outputs.items) return null;
  reviewMediaItemsRefSchema.parse(outputs.items);
  const prepared = await prepareJsonValues(db, reviewScope(address), { items: outputs.items });
  const entries = reviewMediaItemsSchema.parse(prepared.values.items);
  return { ref: outputs.items, prepared, entries };
}

/** Sound is private and must match both its immutable reference and the item index. */
export async function readStudioReviewSound(store: StudioMediaStore, address: StudioAddress, read: StudioReviewMediaRead, items: StudioReviewItems | null): Promise<StudioReviewSound | null> {
  const outputs = read.state.state === "finished" ? read.state.outputs : null;
  if (!outputs?.sound || outputs.sound.bytes > REVIEW_SOUND_MAX_BYTES) return null;
  const stored = await store.stat(address, outputs.sound.digest);
  if (!stored || stored.bytes !== outputs.sound.bytes || stored.mediaType !== "application/json") return null;
  const bytes = await store.readRange(address, stored.digest, { start: 0, end: stored.bytes - 1 });
  if (!bytes || bytes.byteLength !== stored.bytes || `sha256:${createHash("sha256").update(bytes).digest("hex")}` !== stored.digest) return null;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const value: unknown = JSON.parse(text);
    if (canonicalStateJson(value) !== text) return null;
    const parsed = reviewSoundSchema.safeParse(value);
    if (!parsed.success || parsed.data.recordId !== read.record.id) return null;
    const entries = parsed.data.entries;
    const active = outputs.proxies.find((proxy) => proxy.key === "GRADED") ?? outputs.proxies.find((proxy) => proxy.key === "DEFAULT_MEDIA");
    const source = await readSource(store, address, read.record);
    const program = source.programs.find((entry) => entry.key === "GRADED") ?? source.programs[0];
    if (!active || !program || entries[0]?.target.kind !== "program" || entries[0].target.key !== active.key ||
      entries[0].source.digest !== ("parts" in program ? active.digest : program.digest) || entries[0].source.mediaType !== program.mediaType) return null;
    if (!!outputs.items !== !!items || (outputs.items && canonicalStateJson(items?.ref) !== canonicalStateJson(outputs.items))) return null;
    if (entries.length !== 1 + (items?.entries.length ?? 0)) return null;
    const expectedItems = source.itemClips ? source.tracks.flatMap((track) => track.items.filter((item) => item.source).map((item) => ({ track: track.id, id: item.id, source: item.source! }))) : [];
    if (expectedItems.length !== (items?.entries.length ?? 0)) return null;
    for (const [index, item] of (items?.entries ?? []).entries()) {
      const entry = entries[index + 1], expected = expectedItems[index];
      if (!entry || !expected || entry.target.kind !== "item" || entry.target.track !== item.track || entry.target.id !== item.id || entry.source.digest !== item.source.digest ||
        expected.track !== item.track || expected.id !== item.id || expected.source.artifactId !== item.source.artifactId || expected.source.revision !== item.source.revision || expected.source.digest !== item.source.digest) return null;
      const original = await store.stat(address, item.source.digest);
      if (!original || original.mediaType !== entry.source.mediaType) return null;
    }
    return parsed.data;
  } catch {
    return null;
  }
}

function outputDigests(record: ReviewMediaRecord, outputs: ReviewMediaOutputs | null, items: StudioReviewItems | null): string[] {
  const digests = [record.sourceDigest];
  if (outputs) {
    digests.push(outputs.timeline.digest, ...outputs.proxies.map((proxy) => proxy.digest), ...outputs.windows.map((window) => window.digest));
    if (outputs.preview) digests.push(outputs.preview.digest);
    if (outputs.strip) digests.push(outputs.strip.digest);
    if (outputs.sound) digests.push(outputs.sound.digest);
    for (const item of items?.entries ?? []) {
      digests.push(item.digest, item.source.digest);
      if (item.preview) digests.push(item.preview.digest);
      if (item.strip) digests.push(item.strip.digest);
    }
  }
  return digests;
}

/** Includes committed outputs even while promotion is recovering. */
export async function studioReviewRecordFiles(db: StateDatabase, address: StudioAddress, read: StudioReviewMediaRead): Promise<readonly string[]> {
  const claim = checkedClaim(await db.get<unknown>(claimPath(address, read.record.id)));
  const all = [read.record.sourceDigest];
  if (read.state.outputs) {
    const items = await loadStudioReviewItems(db, address, read.state.outputs);
    all.push(...outputDigests(read.record, read.state.outputs, items));
  }
  if (claim?.committed) {
    const committed = await prepareReviewCommit(db, address, claim.committed);
    all.push(...outputDigests(read.record, committed.outputs, committed.items));
  }
  return [...new Set(all)].sort();
}

export interface StudioStagingReclaim {
  readonly state: "available" | "unavailable";
  readonly deleted: number;
  readonly promoted: number;
  readonly finished: number;
  readonly kept: number;
  readonly skipped: number;
  readonly complete: boolean;
}
export type StudioReviewReclaimRuntime = Pick<StudioRuntime, "db" | "clock"> & {
  readonly media: Pick<StudioMediaRuntime, "store" | "jobs">;
  readonly maxClockSkewMs?: number;
  readonly log?: (line: string) => void;
};

const REVIEW_STAGING_CURSOR = "studioReviewStaging/cursor";
interface ReviewStagingCursor { readonly format: "studio-review-staging-cursor-v1"; readonly after: string | null }

function checkedStagingCursor(value: ReviewStagingCursor | null): ReviewStagingCursor {
  if (value === null) return { format: "studio-review-staging-cursor-v1", after: null };
  if (value.format !== "studio-review-staging-cursor-v1" || (value.after !== null && typeof value.after !== "string")) throw new StateConflict("invalid review staging cursor");
  return value;
}

async function inspectSourceSlot(
  rt: StudioReviewReclaimRuntime,
  object: { readonly name: string; readonly generation: number },
  parsed: StudioReviewSourceStagingName,
  skew: number,
  epoch: string | null,
): Promise<{ readonly kind: "keep" | "delete"; readonly restart?: boolean; readonly alarm?: string }> {
  const staging = rt.media.store.staging;
  if (!staging?.sourceMetadata) return { kind: "keep", alarm: "Review source metadata is unavailable." };
  const metadata = await staging.sourceMetadata(object.name);
  const address = { accountId: parsed.accountId, productionId: parsed.productionId };
  const now = clock(rt);
  const observedClaim = checkedClaim(await rt.db.get<unknown>(claimPath(address, parsed.recordId)));
  const observedCommit = observedClaim?.committed;
  const prepared = observedCommit && "format" in observedCommit ? await prepareReviewCommit(rt.db, address, observedCommit) : null;
  return rt.db.transaction(async (tx) => {
    const fencePath = studioReviewSourceFencePath(address, parsed.recordId, object.generation);
    const [rawRecord, rawState, rawClaim, rawAttempt, rawLaunch, source, fence, work] = await Promise.all([
      tx.get<unknown>(recordPath(address, parsed.recordId)), tx.get<unknown>(statePath(address, parsed.recordId)),
      tx.get<unknown>(claimPath(address, parsed.recordId)), tx.get<unknown>(sourceAttemptPath(address, parsed.recordId)),
      tx.get<unknown>(launchPath(address, parsed.recordId)), readStudioReviewSourceRecord(tx, address, parsed.recordId),
      tx.get<unknown>(fencePath), readStudioWorkFence(tx, address),
    ]);
    if (work.state !== "active" || work.epoch !== epoch) return { kind: "keep" as const };
    if (rawRecord === null || rawState === null) return { kind: "keep" as const, alarm: "Review source record is missing." };
    const record = checkedRecord(rawRecord, address, parsed.recordId), state = checkedState(rawState);
    const claim = checkedClaim(rawClaim), launch = checkedLaunch(rawLaunch);
    if (record.sourceDigest !== parsed.digest) return { kind: "keep" as const, alarm: "Review source identity changed." };
    if (source !== null && (source.digest !== parsed.digest || (source.state === "staged" && source.staged !== object.generation))) {
      return { kind: "keep" as const, alarm: "Review source generation changed." };
    }
    let committedSource = false;
    if (claim?.committed) {
      if ("format" in claim.committed) {
        if (!prepared?.prepared || !observedCommit || canonicalStateJson(claim.committed) !== canonicalStateJson(observedCommit)) return { kind: "keep" as const };
        await verifyPreparedJsonValues(tx, reviewScope(address), prepared.prepared, {
          outputs: claim.committed.outputs, files: claim.committed.files, ...(prepared.outputs.items ? { items: prepared.outputs.items } : {}),
        });
        committedSource = prepared.files.some((file) => file.digest === parsed.digest);
      } else committedSource = claim.committed.sources[parsed.digest]?.slot === "source";
    }
    const uncommittedOrphan = (source === null || source.state === "reclaimed") && !committedSource &&
      (claim?.committed !== undefined || state.state === "finished");
    if (!uncommittedOrphan && (claim?.committed !== undefined || state.state === "finished")) {
      const restart = state.state === "running" && (state.leaseUntil === null || Date.parse(state.leaseUntil) + skew <= now);
      return { kind: "keep" as const, restart };
    }
    if (fence !== null && (typeof fence !== "object" || Array.isArray(fence) || !("generation" in fence) ||
      fence.generation !== object.generation || !("atMs" in fence) ||
      !Number.isSafeInteger(fence.atMs) || (fence.atMs as number) < 0)) {
      return { kind: "keep" as const, alarm: "Review source reclaim fence is invalid." };
    }
    if (source?.state === "reclaimed" && source.staged === object.generation && fence !== null) return { kind: "delete" as const };
    if (!uncommittedOrphan && (state.state === "queued" || state.state === "running")) {
      if (source?.state === "staged") {
        const restart = state.state === "queued"
          ? Date.parse(state.updatedAt) + RESTART_MS + 2 * skew < now
          : state.leaseUntil === null || Date.parse(state.leaseUntil) + skew <= now;
        return { kind: "keep" as const, restart };
      }
      if (state.state === "running" || launch !== null || !explicitlyUnlaunched(rawAttempt) ||
        Date.parse(state.updatedAt) + RESTART_MS + 2 * skew >= now) {
        return { kind: "keep" as const };
      }
    }
    const fields = metadata?.metadata;
    if (metadata === null || metadata.generation !== object.generation || !Number.isSafeInteger(metadata.size) ||
      metadata.size < 1 || metadata.size > MAX_SOURCE_JSON_BYTES || metadata.contentType !== "application/json" ||
      fields === undefined || Object.keys(fields).length !== 3 || fields.digest !== parsed.digest ||
      fields.bytes !== String(metadata.size) || fields.mediaType !== metadata.contentType) {
      return { kind: "keep" as const, alarm: "Review source metadata or generation changed." };
    }
    if (source !== null && (source.bytes !== metadata.size || source.mediaType !== metadata.contentType)) {
      return { kind: "keep" as const, alarm: "Review source metadata conflicts with its record." };
    }
    const reclaimed = {
      format: "studio-review-source-v1" as const, digest: parsed.digest, bytes: metadata.size,
      mediaType: metadata.contentType, state: "reclaimed" as const, staged: object.generation,
      reclaimed: { generation: object.generation, atMs: now },
    };
    if (fence === null) tx.create(fencePath, { generation: object.generation, atMs: now });
    if (source === null) tx.create(studioReviewSourcePath(address, parsed.recordId), reclaimed);
    else if (source.state !== "reclaimed" || source.staged !== object.generation) tx.set(studioReviewSourcePath(address, parsed.recordId), reclaimed);
    return { kind: "delete" as const };
  });
}

export async function reclaimStudioReviewStaging(rt: StudioReviewReclaimRuntime, options: {
  readonly untilMs: number;
  readonly pageSize?: number;
}): Promise<StudioStagingReclaim> {
  const limit = options.pageSize ?? 100, skew = rt.maxClockSkewMs ?? 1000;
  if (!Number.isSafeInteger(options.untilMs) || options.untilMs < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000 ||
    !Number.isSafeInteger(skew) || skew < 0) throw new StateConflict("invalid review staging sweep");
  const staging = rt.media.store.staging;
  if (!staging?.list) return { state: "unavailable", deleted: 0, promoted: 0, finished: 0, kept: 0, skipped: 0, complete: false };
  const initial = checkedStagingCursor(await rt.db.get<ReviewStagingCursor>(REVIEW_STAGING_CURSOR));
  const result = { state: "available" as const, deleted: 0, promoted: 0, finished: 0, kept: 0, skipped: 0, complete: false };
  if (clock(rt) >= options.untilMs) return result;
  const objects = await staging.list(initial.after, limit);
  let last = initial.after;
  const started = new Set<string>();
  const advance = async (after: string | null, expected?: string | null): Promise<void> => {
    await rt.db.transaction(async (tx) => {
      const raw = await tx.get<ReviewStagingCursor>(REVIEW_STAGING_CURSOR);
      const current = checkedStagingCursor(raw);
      if (after === null) {
        if (current.after !== expected) return;
      } else if (current.after !== null && Buffer.compare(Buffer.from(current.after), Buffer.from(after)) >= 0) return;
      const next: ReviewStagingCursor = { format: "studio-review-staging-cursor-v1", after };
      if (raw === null) tx.create(REVIEW_STAGING_CURSOR, next); else tx.set(REVIEW_STAGING_CURSOR, next);
    });
  };
  const restart = async (address: StudioAddress, id: string, epoch: string | null): Promise<void> => {
    const key = `${address.accountId}:${address.productionId}:${id}`;
    if (started.has(key) || started.size >= REVIEW_RECOVERY_LIMIT) return;
    const launch = await relaunchReview(rt, address, id, epoch);
    if (launch === null) return;
    started.add(key);
    dispatchReviewRecovery(rt, launch);
  };
  for (const object of objects) {
    if (clock(rt) >= options.untilMs) return result;
    const sourceSlot = parseStudioReviewSourceStagingName(object.name);
    if (sourceSlot !== null && Number.isSafeInteger(object.generation) && object.generation > 0) {
      const address = { accountId: sourceSlot.accountId, productionId: sourceSlot.productionId };
      try {
        const work = await readStudioWorkFence(rt.db, address);
        const decision: { readonly kind: "keep" | "delete"; readonly restart?: boolean; readonly alarm?: string } =
          work.state === "active" ? await inspectSourceSlot(rt, object, sourceSlot, skew, work.epoch) : { kind: "keep" };
        if (decision.alarm) rt.log?.(decision.alarm);
        if (decision.kind === "delete") {
          try {
            const removed = await staging.remove(object.name, object.generation, work.epoch);
            if (removed === "deleted") result.deleted++; else result.skipped++;
          } catch (error) {
            if (!(error instanceof GcsPreconditionError) && !(error instanceof StateConflict)) throw error;
            result.skipped++;
          }
        } else {
          result.kept++;
          if (decision.restart) await restart(address, sourceSlot.recordId, work.epoch);
        }
      } catch (error) {
        if (!(error instanceof StateConflict) && !(error instanceof StateValueIntegrityError) && !(error instanceof ZodError)) throw error;
        result.kept++;
        rt.log?.("Review source staging record is invalid.");
      }
      await advance(object.name);
      last = object.name;
      continue;
    }
    const parsed = parseStudioReviewStagingName(object.name);
    if (!parsed || !Number.isSafeInteger(object.generation) || object.generation < 1) {
      result.skipped++;
      rt.log?.("Review staging object has an invalid name or generation.");
      await advance(object.name);
      last = object.name;
      continue;
    }
    const address = { accountId: parsed.accountId, productionId: parsed.productionId };
    const work = await readStudioWorkFence(rt.db, address);
    if (work.state !== "active") {
      result.kept++;
      await advance(object.name);
      last = object.name;
      continue;
    }
    const now = clock(rt);
    let snapshot: ReviewClaimDocument | null = null, prepared: PreparedReviewCommit | null = null;
    try {
      snapshot = checkedClaim(await rt.db.get<unknown>(claimPath(address, parsed.recordId)));
      if (snapshot?.committed) prepared = await prepareReviewCommit(rt.db, address, snapshot.committed);
    } catch (error) {
      if (!(error instanceof StateConflict) && !(error instanceof StateValueIntegrityError) && !(error instanceof ZodError)) throw error;
      rt.log?.(error instanceof StateValueIntegrityError ? "Review staging claim moved during the sweep" : "Review staging record or promotion proof is invalid.");
      result.kept++;
      await advance(object.name);
      last = object.name;
      continue;
    }
    let decision: { readonly kind: "delete" | "keep" | "check"; readonly restart?: boolean; readonly alarm?: string; readonly file?: StudioStagedReviewFile; readonly proof?: StudioReviewPromotionProof };
    try {
      decision = await rt.db.transaction(async (tx) => {
        const [rawRecord, rawState, rawClaim, currentFence] = await Promise.all([
          tx.get<unknown>(recordPath(address, parsed.recordId)), tx.get<unknown>(statePath(address, parsed.recordId)),
          tx.get<unknown>(claimPath(address, parsed.recordId)), readStudioWorkFence(tx, address),
        ]);
        if (currentFence.state !== "active" || currentFence.epoch !== work.epoch) return { kind: "keep" as const };
        if (rawRecord === null || rawState === null || rawClaim === null) return { kind: "keep" as const, alarm: "Review staging claim is missing or older than its object." };
        const record = checkedRecord(rawRecord, address, parsed.recordId), state = checkedState(rawState), claim = checkedClaim(rawClaim);
        if (!claim || claim.generation < parsed.generation) return { kind: "keep" as const, alarm: "Review staging claim is missing or older than its object." };
        if (claim.generation > parsed.generation) return { kind: "delete" as const };
        const live = state.state === "running" && state.leaseUntil !== null && Date.parse(state.leaseUntil) + skew > now;
        if (claim.committed !== undefined) {
          const recoveryLive = state.state === "running" && state.leaseUntil !== null && Date.parse(state.leaseUntil) + skew > now;
          const restart = !recoveryLive && state.state !== "finished";
          if (!snapshot?.committed || !prepared || canonicalStateJson(snapshot.committed) !== canonicalStateJson(claim.committed)) {
            return { kind: "keep" as const, alarm: "Review staging claim moved during the sweep", restart };
          }
          if ("format" in claim.committed && prepared.prepared) {
            await verifyPreparedJsonValues(tx, reviewScope(address), prepared.prepared, { outputs: claim.committed.outputs, files: claim.committed.files, ...(prepared.outputs.items ? { items: prepared.outputs.items } : {}) });
          }
          const keep = outputDigests(record, prepared.outputs, prepared.items);
          const index = prepared.files.findIndex((file) => file.digest === parsed.digest);
          const source = prepared.files[index];
          if (!source) return { kind: "keep" as const, restart };
          if (source.generation !== object.generation) return { kind: "keep" as const, alarm: "Review staging generation changed after commit.", restart };
          if (!keep.includes(parsed.digest)) return { kind: "keep" as const, restart };
          const chunk = Math.floor(index / 256);
          const rawProof = await tx.get<unknown>("format" in claim.committed ? proofChunkPath(address, parsed.recordId, parsed.generation, chunk) : promotionPath(address, parsed.recordId, parsed.generation));
          const proof = ("format" in claim.committed ? checkedChunk(rawProof, parsed.recordId, parsed.generation, claim.committed.files.digest, chunk) : checkedPromotion(rawProof, parsed.recordId, parsed.generation))?.digests[parsed.digest];
          if (!proof) return { kind: "keep" as const, restart };
          if (proof.bytes !== source.bytes || proof.mediaType !== source.mediaType) {
            return { kind: "keep" as const, alarm: "Review promotion proof conflicts with its commit.", restart };
          }
          return { kind: "check" as const, file: { digest: parsed.digest, bytes: source.bytes, mediaType: source.mediaType }, proof, restart };
        }
        if (live || state.state === "finished") return { kind: "keep" as const };
        if (claim.reclaimed?.generation !== parsed.generation) {
          tx.set(claimPath(address, parsed.recordId), { ...(rawClaim as Record<string, unknown>), reclaimed: { generation: parsed.generation, atMs: now } });
        }
        return { kind: "delete" as const, restart: state.state === "running" };
      });
    } catch (error) {
      if (!(error instanceof StateConflict) && !(error instanceof StateValueIntegrityError) && !(error instanceof ZodError)) throw error;
      rt.log?.(error instanceof StateValueIntegrityError ? "Review staging claim moved during the sweep" : "Review staging record or promotion proof is invalid.");
      decision = { kind: "keep" };
    }
    if (decision.alarm) rt.log?.(decision.alarm);
    if (decision.kind === "check") {
      if (!proofMatches(decision.file!, decision.proof, await staging.storedMetadata(parsed.digest))) {
        rt.log?.("Review promotion generation or metadata changed.");
      }
      decision = { kind: "keep", ...(decision.restart === undefined ? {} : { restart: decision.restart }) };
    }
    if (decision.kind === "delete") {
      try {
        const removed = await staging.remove(object.name, object.generation, work.epoch);
        if (removed === "deleted") result.deleted++; else result.skipped++;
      } catch (error) {
        if (!(error instanceof GcsPreconditionError) && !(error instanceof StateConflict)) throw error;
        result.skipped++;
      }
    } else {
      result.kept++;
    }
    if (decision.restart) await restart(address, parsed.recordId, work.epoch);
    await advance(object.name);
    last = object.name;
  }
  if (objects.length < limit) {
    await advance(null, last);
    result.complete = true;
  }
  return result;
}

export async function studioPlayerMade(rt: StudioReviewRuntime, address: StudioAddress, input: StudioPlayerMadeInput): Promise<{ readonly kind: "player"; readonly madeBy: StudioMadeBy; readonly player: StudioPlayerSource; readonly blocks: readonly [] }> {
  if (input.versions.length < 1 || input.versions.length > 5 || new Set(input.versions).size !== input.versions.length) throw new StudioReviewMediaRefused("invalid_source", "A player needs one to five distinct versions");
  const consentSnapshot = await captureStudioAudioConsent(rt.db, address);
  const held = () => ({
    kind: "player" as const, madeBy: input.madeBy, player: {
      stageId: input.stageId, title: input.title, focus: input.focus, emphasize: input.emphasize ?? [], shotDetails: input.shotDetails ?? false,
      range: input.range ?? null, current: input.versions[input.versions.length - 1]!, timelines: [], pins: [], state: "failed" as const,
      line: "The recording cannot be played because consent is unavailable.", records: [],
    }, blocks: [] as []
  });
  const reads = await Promise.all(input.versions.map((version) => studioReviewMediaFor(rt.db, address, input.stageId, version)));
  const scopes = await Promise.all(reads.map(async (read) => {
    if (read === null || consentSnapshot.medium !== "audio") return null;
    try { return studioAudioReviewSourceScope(await readSource(rt, address, read.record)); }
    catch { return false as const; }
  }));
  const coverage = () => rt.db.transaction(async (tx) => Promise.all(scopes.map(async (scope) =>
    scope === false ? false : scope === null ? true : (await studioAudioReviewConsent(tx, address, new Date(clock(rt)).toISOString(), consentSnapshot, scope)).covered)));
  const allowed = await coverage();
  if (!allowed[allowed.length - 1]) return held();
  const timelines: StudioPlayerTimeline[] = [];
  const records: string[] = [];
  for (const [index, read] of reads.entries()) {
    if (!allowed[index]) continue;
    if (read === null) continue;
    if (read.state.state === "queued" || read.state.state === "running") records.push(read.record.id);
    if (read.state.state !== "finished" || read.state.outputs === null) continue;
    const source = await readSource(rt, address, read.record);
    const ref = (digest: string, kind: StudioMediaRef["kind"]) => studioMediaRef({ productionId: address.productionId, stageId: input.stageId, artifactId: read.record.id, revision: read.record.version, digest, kind });
    const media: Record<string, StudioMediaRef> = {};
    for (const proxy of read.state.outputs.proxies) media[studioReviewTargetUrl(proxy.digest, proxy.mediaType)] = ref(proxy.digest, proxy.mediaType.startsWith("audio/") ? "audio" : "video");
    const windowMedia = read.state.outputs.proxies.find((proxy) => proxy.key === "GRADED")?.mediaType ?? read.state.outputs.proxies[0]?.mediaType;
    if (windowMedia) for (const window of read.state.outputs.windows) media[studioReviewTargetUrl(window.digest, windowMedia)] = ref(window.digest, windowMedia === "audio/mp4" ? "audio" : "video");
    timelines.push({ version: read.record.version, label: source.label, otio: ref(read.state.outputs.timeline.digest, "timeline"), media });
  }
  const currentCoverage = await coverage();
  if (allowed.some((wasAllowed, index) => wasAllowed && !currentCoverage[index])) return held();
  const current = input.versions[input.versions.length - 1]!;
  const currentRead = reads[reads.length - 1];
  const state: StudioPlayerSource["state"] = currentRead === null || currentRead === undefined ? "missing" : currentRead.state.state === "finished" ? "ready" : currentRead.state.state === "failed" ? "failed" : "preparing";
  const line = state === "ready" ? "" : state === "failed" && currentRead?.state.failure ? `The review copy could not be made. ${ERROR_LINES[currentRead.state.failure.code]}` : "Preparing this for review.";
  return { kind: "player", madeBy: input.madeBy, player: { stageId: input.stageId, title: input.title, focus: input.focus, emphasize: input.emphasize ?? [], shotDetails: input.shotDetails ?? false, range: input.range ?? null, current, timelines, pins: [], state, line, records }, blocks: [] };
}

/** Only media actually present in this viewer's stage projection may be served. */
export function studioViewMediaDigests(view: Pick<StudioStageView, "made">): ReadonlySet<string> {
  return new Set(studioViewMediaRefs(view).map((ref) => ref.digest));
}

/** Every exact media ref in this viewer's stage projection: artifact, revision, digest and its authorized stage URL. */
export function studioViewMediaRefs(view: Pick<StudioStageView, "made">): readonly StudioMediaRef[] {
  const refs: StudioMediaRef[] = [];
  const add = (ref: StudioMediaRef | null) => { if (ref !== null) refs.push(ref); };
  const board = (cards: readonly { readonly sketch: StudioMediaRef | null }[]) => { for (const card of cards) add(card.sketch); };
  const made = view.made;
  if (made.kind === "player") {
    for (const timeline of made.player.timelines) { add(timeline.otio); for (const ref of Object.values(timeline.media)) add(ref); }
  } else if (made.kind === "board") board(made.board.cards);
  if (made.kind === "player" || made.kind === "document" || made.kind === "table" || made.kind === "checks") {
    for (const block of made.blocks) {
      switch (block.type) {
        case "sketch":
        case "mark":
          add(block.media);
          break;
        case "board":
          board(block.board.cards);
          break;
        case "stills":
          for (const card of block.cards) {
            add(card.still);
            add(card.sketch);
            for (const earlier of card.earlier) add(earlier.still);
          }
          break;
        case "records":
          for (const record of block.records) add(record.media);
          break;
        case "shot-details":
          for (const shot of block.shots) add(shot.still);
          break;
        case "uploads":
        case "rows":
        case "read":
        case "heading":
        case "list":
        case "quote":
        case "points":
        case "table":
        case "page":
        case "shots":
        case "beats":
        case "swatches":
        case "source":
        case "archive":
        case "release":
          break;
        default: {
          const unhandled: never = block;
          throw new Error(`Unhandled stage block: ${JSON.stringify(unhandled)}`);
        }
      }
    }
  }
  return refs;
}
