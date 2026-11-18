import type { CreativeStation, Principal, StatusReasonCode } from "../../../../core/src/studio/common.ts";
import type { ChangeOperation } from "../../../../core/src/studio/change-proposal.ts";
import type { StudioAgentRoleId } from "../../../../core/src/studio/agent-roles.ts";
import type { Json } from "../production-state.ts";
import type { StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
/** Reads the stored review copy for this exact subject and, when given, version. */
export type StudioAgentReviewSourcePort = (rt: StudioRuntime, address: StudioAddress, input: {
  readonly stageId: StudioAgentWorkRecord["stageId"];
  readonly subject: Extract<NonNullable<StudioAgentWorkRecord["subject"]>, { readonly kind: "candidate" | "revision" }>;
  readonly version: number | null;
}) => Promise<{ readonly kind: "no_source" } | { readonly kind: "waiting" } | { readonly kind: "ready"; readonly version: number; readonly reviewMediaId: string; readonly sourceDigest: string }>;


export interface StudioAgentOutput {
  readonly workId: string;
  readonly kind: "made" | "generation_request" | "read";
  readonly made?: { readonly documents: readonly { readonly artifactId: string; readonly operations: readonly ChangeOperation[] }[]; readonly expectedEffects: readonly string[] };
  readonly generation?: { readonly unit: string; readonly steeringNote: string; readonly requirements: readonly { readonly guarantee: string; readonly reason: string }[] };
  readonly read?: { readonly outcome: "no_concerns" | "concern" | "inconclusive"; readonly text: string; readonly evidence: readonly { readonly id: string; readonly digest: string }[] };
  readonly answers: readonly { readonly noteId: string; readonly body: string }[];
  readonly executor: { readonly kind: "hosted" | "connected"; readonly provider: string | null; readonly model: string | null; readonly clientId: string | null; readonly promptDigest: string };
}

export interface StudioHostedExecutor {
  run(rt: StudioRuntime, address: StudioAddress, work: StudioAgentWorkRecord): Promise<StudioAgentOutput>;
}

/** Slice C1 replaces this interface with the inferred agent-work mirror type. */
export interface StudioAgentWorkRecord {
  readonly format: "studio-agent-work-v1";
  readonly schemaVersion: 1;
  readonly workId: string;
  readonly productionId: string;
  readonly stageId: CreativeStation;
  readonly role: StudioAgentRoleId;
  readonly kind: "make" | "revise" | "read";
  readonly executor: "assistant" | "studio";
  readonly startedBy: { readonly kind: "commission" | "stage_call" | "decision" | "version" | "make_again"; readonly id: string; readonly at: string; readonly person: Principal };
  readonly attempt: number;
  readonly bases: readonly { readonly artifactId: string; readonly revision: number; readonly digest: string }[];
  readonly from: { readonly candidateId: string } | null;
  readonly subject: { readonly kind: "candidate"; readonly candidateId: string } | { readonly kind: "revision"; readonly artifactId: string; readonly revision: number; readonly digest: string } | { readonly kind: "gate"; readonly actionId: string } | null;
  readonly noteIds: readonly string[];
  readonly inputBindingDigest: string;
  readonly instructionsDigest: string | null;
  readonly contextDigest: string | null;
  readonly context: { readonly items: readonly { readonly kind: string; readonly id: string; readonly digest: string }[]; readonly digest: string } | null;
  readonly state: "queued" | "running" | "done" | "held" | "unusable" | "superseded";
  readonly hold: { readonly reason: StatusReasonCode; readonly detail: string } | null;
  readonly lease: { readonly owner: string; readonly claimId: string; readonly epoch: number; readonly expiresAtMs: number } | null;
  readonly operationIds: readonly string[];
  readonly resultId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface StudioWorkDispatcher {
  dispatch(address: StudioAddress): Promise<void>;
}

export interface StudioRenderJob {
  readonly schemaVersion: 1;
  readonly jobId: string;
  readonly command: string;
  readonly params: Readonly<Record<string, Json>>;
  readonly inputs: readonly { readonly name: string; readonly digest: string; readonly bytes: number; readonly mediaType: "model/gltf-binary" | "image/png" | "image/jpeg" | "image/webp" | "image/svg+xml" | "video/mp4" | "audio/mp4" }[];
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

export interface StudioToolPort {
  run(address: StudioAddress, job: StudioRenderJob): Promise<StudioRenderOutcome>;
}
