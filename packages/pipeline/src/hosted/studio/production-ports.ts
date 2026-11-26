import type { CreativeStation, StatusReasonCode } from "../../../../core/src/studio/common.ts";
import type { StudioGenerationAuthority, StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";

type StageId = CreativeStation;
export type StudioProductionAct =
  | { readonly kind: "stage_call"; readonly stageId: StageId; readonly callId: string }
  | { readonly kind: "decision"; readonly stageId: StageId; readonly decisionIds: readonly string[] }
  | { readonly kind: "retry"; readonly stageId: StageId; readonly retryId: string }
  | { readonly kind: "agent_request"; readonly stageId: StageId; readonly candidateId: string }
  /**
   * Work finished. A generation that ran under a person's act carries that act as `covering`: its completion goes on under the same
   * act, so one call that covers several held shots retries each in turn and the first retry does not end the others' cover.
   */
  | { readonly kind: "work_finished"; readonly covering?: StudioGenerationAuthority };

export interface StudioProductionStepResult {
  readonly enqueued: readonly string[];
  readonly opened: readonly string[];
  readonly held: readonly { readonly unit: string; readonly reason: StatusReasonCode; readonly detail: string }[];
  /**
   * The call could not look at the production under its act because an action it could not clear is outstanding: a free check another
   * invocation holds, or work in flight under a person's act. Nothing was decided, so the caller keeps the act and delivers it again.
   */
  readonly waiting?: true;
}

/**
 * Why a person's act cannot be heard now: work an earlier Resume left held is still outstanding, and nothing will run it before a later
 * Resume. Such an act is refused with this reason before anything is recorded, because a continuation kept for the Resume is retained
 * work, which the driver never starts, so keeping it would only drop it later without a word.
 */
export interface StudioProductionBlocker {
  readonly code: "held_for_resume";
  /** What the studio logs and the refusal carries. */
  readonly message: string;
  /** What the person reads: why nothing can start, and what to do. */
  readonly line: string;
}

export interface StudioProductionPort {
  afterAct(rt: StudioRuntime, address: StudioAddress, act: StudioProductionAct): Promise<StudioProductionStepResult>;
  /** What keeps a person's act from being heard right now, or null. A runtime whose port cannot say reads as not blocked. */
  blocker?(rt: StudioRuntime, address: StudioAddress): Promise<StudioProductionBlocker | null>;
}
