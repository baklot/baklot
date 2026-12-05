import type { StudioLaunchOutcome } from "../../../../bridge/src/cloud-run-job.ts";
import type { GcsObjectMetadata, GcsSendBoundary } from "../../../../core/src/gcs-driver.ts";
import type { ArtifactCapacity } from "../../../../core/src/gcs-store.ts";
import type { ArtifactStore } from "../../../../core/src/ports.ts";
import type { CreativeStation } from "../../../../core/src/studio/common.ts";
import type { StudioLayer } from "../../../../core/src/studio/shared-freeze.ts";
import type { StudioReviewVersion } from "../../../../core/src/studio/review.ts";
import type { ReviewMediaOutcome } from "../../../../bridge/src/inspection/review-media.ts";
import type { ListeningRoughOutcome, ListeningRoughRequest } from "../../../../bridge/src/inspection/listening-rough-types.ts";
import type { TranscribeOutcome, Transcription } from "../../../../bridge/src/inspection/transcribe.ts";
import type { MasterOutcome, MasterRequest } from "../../../../bridge/src/inspection/master-contract.ts";
import type { ArtifactWriteGuard } from "../artifact-registry-v2.ts";
import type { StateTransaction } from "../production-state.ts";
import type { PreparedJsonValues } from "../state-prepared-values.ts";
import type { StudioAddress } from "./controller-core.ts";
import type { StudioMeasurePort } from "./instruments/media/port.ts";
export type { StudioLaunchOutcome };

export interface StudioMediaOwner {
  readonly accountId: string;
  readonly productionId: string;
  readonly unitId: string;
  readonly operation: string;
  readonly staging?: { readonly recordId: string; readonly generation: number };
  /** Review staging carries the epoch of the worker or source request. */
  readonly workEpoch?: string | null;
}

export interface StudioLayerMediaOwner {
  readonly accountId: string;
  readonly layer: StudioLayer;
  readonly requestId: string;
}

export interface StudioStoredMedia {
  readonly digest: string;
  readonly bytes: number;
  readonly mediaType: string;
  /** Null for untimed media or a timed record made before duration measurement. */
  readonly durationSeconds: number | null;
}

export type StudioMediaWriteGuard = ArtifactWriteGuard;
export interface StudioStagedReviewFile { readonly digest: string; readonly bytes: number; readonly mediaType: string }
export type StudioReviewSourceSlot = StudioStagedReviewFile & { readonly generation: number };
export interface StudioStagedReviewSource { readonly generation: number; readonly bytes: number; readonly mediaType: string; readonly slot?: "source" }
export interface StudioReviewPromotionProof { readonly storeGeneration: number; readonly bytes: number; readonly mediaType: string; readonly verifiedAtMs: number }
export interface StudioReviewStagingStore {
  list?(after: string | null, limit: number): Promise<readonly { readonly name: string; readonly generation: number }[]>;
  remove(name: string, generation: number, expectedEpoch?: string | null): Promise<"deleted" | "gone">;
  stored(file: StudioStagedReviewFile): Promise<boolean>;
  storedMetadata(digest: string): Promise<GcsObjectMetadata | null>;
  source(owner: StudioMediaOwner, file: StudioStagedReviewFile): Promise<StudioStagedReviewSource | null>;
  stageSource?(owner: StudioMediaOwner, bytes: Uint8Array, mediaType: string, guard: StudioMediaWriteGuard, attemptToken: string): Promise<StudioReviewSourceSlot>;
  commitSource?(owner: StudioMediaOwner, slot: StudioReviewSourceSlot, guard: StudioMediaWriteGuard): Promise<void>;
  readSource?(owner: StudioMediaOwner, slot: StudioReviewSourceSlot): Promise<Uint8Array | null>;
  sourceSlot?(owner: StudioMediaOwner, file: StudioStagedReviewFile): Promise<StudioStagedReviewSource | null>;
  sourceMetadata?(name: string): Promise<GcsObjectMetadata | null>;
  promote(owner: StudioMediaOwner, digest: string, source: StudioStagedReviewSource, recovery: boolean, prepared?: PreparedJsonValues | null, guard?: (tx: StateTransaction) => Promise<void>): Promise<StudioReviewPromotionProof | null>;
}
export type StudioMediaIntegrity =
  | { readonly kind: "matched" | "mismatch"; readonly bytes: number; readonly mediaType: string }
  | { readonly kind: "unavailable"; readonly reason: "not_granted" | "object_missing" | "unreadable" };

export interface StudioMediaStore {
  put(owner: StudioMediaOwner, bytes: Uint8Array, mediaType: string, guard?: StudioMediaWriteGuard, reviewSend?: StudioReviewSend, fenceEpoch?: string | null): Promise<StudioStoredMedia>;
  putLayer(owner: StudioLayerMediaOwner, bytes: Uint8Array, mediaType: string): Promise<StudioStoredMedia>;
  statLayer(accountId: string, layer: StudioLayer, digest: string): Promise<StudioStoredMedia | null>;
  readRangeLayer(accountId: string, layer: StudioLayer, digest: string, range: { readonly start: number; readonly end: number }, signal?: AbortSignal): Promise<Uint8Array | null>;
  stat(address: StudioAddress, digest: string): Promise<StudioStoredMedia | null>;
  checkIntegrity?(address: StudioAddress, digest: string, signal?: AbortSignal): Promise<StudioMediaIntegrity>;
  readRange(address: StudioAddress, digest: string, range: { readonly start: number; readonly end: number }, signal?: AbortSignal): Promise<Uint8Array | null>;
  artifactStore(owner: StudioMediaOwner, guard?: StudioMediaWriteGuard, options?: { readonly files?: "cache" | "publish"; readonly reviewSend?: StudioReviewSend }): ArtifactStore;
  readonly staging?: StudioReviewStagingStore;
  reserveCapacity?(bytes: number, untilMs: number): Promise<ArtifactCapacity>;
  dispose?(): Promise<void>;
}

export interface StudioReviewSend extends GcsSendBoundary {
  readonly recordId: string;
  readonly runner: string;
  readonly attempt: number;
  readonly generation: number;
  readonly epoch: string | null;
  readonly workSignal: AbortSignal;
}
export interface StudioReviewMediaTool {
  derive(input: { readonly owner: StudioMediaOwner; readonly program: StudioStoredMedia; readonly parts?: readonly StudioStoredMedia[]; readonly rate: number | null; readonly windows: readonly { readonly start: number; readonly duration: number }[]; readonly guard: (tx: StateTransaction) => Promise<void>; readonly send: StudioReviewSend }): Promise<ReviewMediaOutcome>;
  listeningRough?(input: { readonly owner: StudioMediaOwner; readonly request: ListeningRoughRequest; readonly guard: (tx: StateTransaction) => Promise<void>; readonly send: GcsSendBoundary }): Promise<ListeningRoughOutcome>;
  transcribe(input: { readonly source: StudioStoredMedia; readonly measuredDurationMs: number; readonly send: StudioReviewSend }): Promise<{ readonly outcome: TranscribeOutcome; readonly transcription: Transcription }>;
  /** Makes one master from a finished program in the inspection worker and writes it through `out`. Present where the process can reach the worker. */
  master?(input: { readonly owner: StudioMediaOwner; readonly program: StudioStoredMedia; readonly master: MasterRequest }, out: ArtifactStore): Promise<MasterOutcome>;
}
/**
 * What one launch request established. A refused launch never reached an execution, so no execution exists; an
 * unconfirmed one may have started one; an accepted one names its execution when the API's reply could be read.
 */
export type StudioMediaLaunchResult =
  | { readonly delivery: "accepted"; readonly execution: string | null }
  | { readonly delivery: "refused" }
  | { readonly delivery: "unconfirmed" };
export interface StudioMediaLaunch {
  readonly accountId: string;
  readonly productionId: string;
  readonly id: string;
  readonly epoch: string | null;
  readonly attemptId: string;
  readonly deadlineMs: number;
  /** Rechecked after credentials are fetched, immediately before the launch request. */
  readonly authorize: () => Promise<void>;
  readonly now: () => number;
  /** Only the matching wire attempt may record the response; an unconfirmed send stays retryable. A boolean is accepted or unconfirmed. */
  readonly complete?: (result: boolean | StudioMediaLaunchResult) => Promise<void>;
}
export interface StudioMediaReconcileInput {
  readonly attemptId: string;
  /** The execution the launch's Operation named, or null when the reply was lost. */
  readonly execution: string | null;
  /** The execution a worker that claimed the launch ran in, as it recorded it. Absent until a worker claims the launch. */
  readonly runner?: string;
  readonly launchedAtMs: number;
  /**
   * True only when the launch is known to have been sent once under this attempt id. A ticket an earlier launcher wrote may have been
   * sent more than once under one id, and then every execution that carries the id has to be accounted for.
   */
  readonly singleSend: boolean;
}
export interface StudioMediaReconciled {
  readonly outcome: StudioLaunchOutcome;
  readonly execution: string | null;
}
export interface StudioMediaJobs {
  start(target: StudioMediaLaunch): Promise<boolean>;
  /** Like start, and says what the request established. A jobs port without it reports only accepted or unconfirmed. */
  launch?(target: StudioMediaLaunch): Promise<StudioMediaLaunchResult>;
  /** What the execution platform shows for one earlier launch. A jobs port without it cannot prove a launch ended. */
  reconcile?(input: StudioMediaReconcileInput): Promise<StudioMediaReconciled>;
  /**
   * Whether no execution of the job is running, shown by a complete listing. It is the one evidence a legacy launch can
   * have: its marker names no attempt and no execution, so only an idle job shows that nothing it started still runs.
   */
  idle?(): Promise<boolean>;
}
export interface StudioReviewOpened {
  readonly address: StudioAddress;
  readonly stageId: CreativeStation;
  readonly version: StudioReviewVersion;
}
export interface StudioMediaRuntime {
  readonly store: StudioMediaStore;
  readonly tool: StudioReviewMediaTool | null;
  /** The measurement port a gate's media instruments run through, built over this runtime's store and inspection worker. */
  readonly measure?: StudioMeasurePort;
  readonly jobs: StudioMediaJobs;
  readonly notify: (event: StudioReviewOpened) => Promise<void>;
}
