import type { CreativeStation, StatusReasonCode } from "../../../../core/src/studio/common.ts";
import type { StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";

type StageId = CreativeStation;
export type StudioProductionAct =
  | { readonly kind: "stage_call"; readonly stageId: StageId; readonly callId: string }
  | { readonly kind: "decision"; readonly stageId: StageId; readonly decisionIds: readonly string[] }
  | { readonly kind: "agent_request"; readonly stageId: StageId; readonly candidateId: string }
  | { readonly kind: "work_finished" };

export interface StudioProductionStepResult {
  readonly enqueued: readonly string[];
  readonly opened: readonly string[];
  readonly held: readonly { readonly unit: string; readonly reason: StatusReasonCode; readonly detail: string }[];
}

export interface StudioProductionPort {
  afterAct(rt: StudioRuntime, address: StudioAddress, act: StudioProductionAct): Promise<StudioProductionStepResult>;
}
