import type { CreativeStation } from "../../../../core/src/studio/common.ts";

export type StudioAct =
  | { readonly kind: "commission" }
  | { readonly kind: "stage_call"; readonly stageId: CreativeStation; readonly callId: string }
  | { readonly kind: "decision"; readonly stageId: CreativeStation; readonly decisionIds: readonly string[] }
  /** A person's Try again on a shot whose still or take was held: it covers that one shot's one step (production-authority.ts). */
  | { readonly kind: "retry"; readonly stageId: CreativeStation; readonly retryId: string }
  | { readonly kind: "version"; readonly stageId: CreativeStation; readonly artifactId: string; readonly revision: number }
  | { readonly kind: "proposal_accepted"; readonly proposalId: string }
  | { readonly kind: "plan_assessed"; readonly actionId: string }
  | { readonly kind: "make_again"; readonly stageId: CreativeStation; readonly workId: string }
  | { readonly kind: "work_finished"; readonly workId: string }
  | { readonly kind: "action_finished"; readonly actionId: string }
  | { readonly kind: "media_ready"; readonly stageId: CreativeStation; readonly version: number }
  /** A previously held stage may make once its measured media or chosen policy is ready. */
  | { readonly kind: "make_ready"; readonly stageId: CreativeStation; readonly cause: "media_facts" | "policy" };
