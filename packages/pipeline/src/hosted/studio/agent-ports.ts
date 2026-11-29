import type { StudioAgentWorkIndex, StudioAgentWorkRecord } from "../../../../core/src/studio/agent-work.ts";
import type { OperationClass } from "../../../../core/src/operation-classes.ts";
import type { CreativeStation, StatusReasonCode } from "../../../../core/src/studio/common.ts";
export type { StudioAgentWorkRecord } from "../../../../core/src/studio/agent-work.ts";
import type { ChangeOperation } from "../../../../core/src/studio/change-proposal.ts";
import type { StudioReviewPermanentCode } from "../../../../core/src/studio/review-media.ts";
import type { Json, StateTransaction } from "../production-state.ts";
import type { StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
export interface StudioAgentReviewSourceInput {
  readonly stageId: StudioAgentWorkRecord["stageId"];
  readonly subject: Extract<NonNullable<StudioAgentWorkRecord["subject"]>, { readonly kind: "candidate" | "revision" }>;
  readonly version: number | null;
}
export type StudioAgentReviewSourceResult =
  | { readonly kind: "no_source" }
  | { readonly kind: "waiting" }
  | { readonly kind: "failed"; readonly version: number; readonly reviewMediaId: string; readonly code: StudioReviewPermanentCode }
  | { readonly kind: "ready"; readonly version: number; readonly reviewMediaId: string; readonly sourceDigest: string };
/** Reads the stored review copy for this exact subject and, when given, version. */
export type StudioAgentReviewSourcePort = (rt: StudioRuntime, address: StudioAddress, input: StudioAgentReviewSourceInput) => Promise<StudioAgentReviewSourceResult>;

/** The read-only readiness of one agent step: ready, or held with the reason and cause the providers lane reports. */
export type StudioAgentReadiness = { readonly state: "ready" } | {
  readonly state: "held";
  readonly reason: StatusReasonCode;
  readonly cause?: "cap_unset" | "key_missing" | "model_unavailable";
};
/** The providers lane supplies this read-only assessment, without selecting or sending a model request here. */
export type StudioAgentReadinessPort = (rt: StudioRuntime, address: StudioAddress, input: {
  readonly stageId: CreativeStation;
  readonly operationClass: OperationClass;
  readonly medium: "text" | "image" | "video" | "audio";
  readonly maxOutputTokens: number;
}) => Promise<StudioAgentReadiness>;


export interface StudioAgentOutput {
  readonly workId: string;
  /** Canonical digest of the received answer payload, before validation normalization. */
  readonly answerDigest: string;
  readonly kind: "made" | "generation_request" | "read";
  readonly made?: { readonly documents: readonly { readonly artifactId: string; readonly operations: readonly ChangeOperation[] }[]; readonly expectedEffects: readonly string[] };
  readonly generation?: { readonly unit: string; readonly steeringNote: string; readonly requirements: readonly { readonly guarantee: string; readonly reason: string }[] };
  readonly read?: { readonly outcome: "no_concerns" | "concern" | "inconclusive"; readonly text: string; readonly evidence: readonly { readonly id: string; readonly digest: string }[] };
  readonly answers: readonly { readonly noteId: string; readonly body: string }[];
  readonly executor: { readonly kind: "hosted" | "connected"; readonly provider: string | null; readonly model: string | null; readonly clientId: string | null; readonly promptDigest: string };
}

export type StudioAgentRunnerLease = NonNullable<StudioAgentWorkIndex["runner"]>;
export type StudioAgentWorkLease = NonNullable<StudioAgentWorkRecord["lease"]>;

/** Admission, dispatch and completion fence their writes with both current leases. */
export interface StudioAgentRunContext {
  readonly runner: StudioAgentRunnerLease;
  currentWorkLease(): StudioAgentWorkLease;
  withWorkLease<T>(operation: (lease: StudioAgentWorkLease) => Promise<T>): Promise<T>;
  complete(output: StudioAgentOutput): Promise<void>;
}

export interface StudioHostedExecutor {
  run(rt: StudioRuntime, address: StudioAddress, work: StudioAgentWorkRecord, context: StudioAgentRunContext): Promise<void>;
}


/** A launch permit is checked at the network send edge, after credentials are obtained. */
export interface StudioAgentLaunchPermit {
  readonly attemptId: string;
  readonly epoch: string | null;
  readonly deadlineMs: number;
  readonly authorize: () => Promise<void>;
  readonly now: () => number;
}

export interface StudioWorkDispatcher {
  dispatch(address: StudioAddress, permit: StudioAgentLaunchPermit): Promise<void>;
}

export interface StudioRenderJob {
  readonly schemaVersion: 1;
  readonly jobId: string;
  readonly command: string;
  readonly params: Readonly<Record<string, Json>>;
  readonly inputs: readonly { readonly name: string; readonly digest: string; readonly bytes: number; readonly mediaType: "model/gltf-binary" | "image/png" | "image/jpeg" | "image/webp" | "image/svg+xml" | "video/mp4" | "audio/mp4" | "audio/wav" | "audio/x-wav" | "audio/mpeg" | "audio/flac" | "audio/x-flac" }[];
  readonly deadlineMs: number;
}

export interface StudioRenderOutcome {
  readonly schemaVersion: 1;
  readonly jobId: string;
  readonly status: "ok" | "refused" | "failed";
  readonly reason: string | null;
  readonly outputs: readonly { readonly name: string; readonly digest: string; readonly bytes: number; readonly mediaType: string }[];
  readonly values: Readonly<Record<string, Json>>;
  readonly tool: { readonly id: string; readonly version: string };
  readonly argv: readonly string[];
  readonly wallMs: number;
}

export interface StudioToolOutputOwner {
  readonly unitId: string;
  readonly operation: string;
}
/** A check the port runs in the transaction that records each output grant, in addition to the epoch fence; a refusal writes no grant. */
export type StudioToolGrantGuard = (tx: StateTransaction) => Promise<void>;
export interface StudioToolPort {
  /**
   * Output grants are written only while the production stays active under expectedEpoch, the epoch the caller fenced with, and, when
   * the caller names one, only while its `guard` passes in the grant's own transaction.
   */
  run(address: StudioAddress, job: StudioRenderJob, owner: StudioToolOutputOwner, expectedEpoch: string | null, guard?: StudioToolGrantGuard): Promise<StudioRenderOutcome>;
}
