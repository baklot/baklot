import type { OperationClass } from "../../../../core/src/operation-classes.ts";
import type { ChangeProposal } from "../../../../core/src/studio/change-proposal.ts";
import type { StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import type { StageId } from "./stage-view.ts";

export type StudioExecutorKind = "hosted" | "connected";

/** One piece of agent work: make a stage's version, revise it for notes, or read it. */
export interface StudioAgentWork {
  readonly workId: string;
  readonly productionId: string;
  readonly stageId: StageId;
  readonly role: string;
  readonly kind: "make" | "revise" | "read";
  /** The person's act that started it: an acceptance, a send back, or a new version. */
  readonly startedBy: { readonly kind: "stage_call" | "decision" | "version"; readonly id: string };
  readonly base: { readonly artifactId: string; readonly revision: number; readonly digest: string } | null;
  readonly noteIds: readonly string[];
  readonly contextDigest: string;
}

export interface StudioAgentOutput {
  readonly workId: string;
  readonly kind: "proposal" | "generation_request" | "read";
  readonly proposal?: ChangeProposal;
  readonly generation?: { readonly operationClass: OperationClass; readonly steeringNote: string };
  readonly read?: { readonly outcome: "no_concerns" | "concern" | "inconclusive"; readonly text: string; readonly evidence: readonly { readonly id: string; readonly digest: string }[] };
  readonly answers: readonly { readonly noteId: string; readonly body: string }[];
  readonly executor: { readonly kind: StudioExecutorKind; readonly provider: string | null; readonly model: string | null; readonly clientId: string | null; readonly promptDigest: string };
}

export interface StudioHostedExecutor {
  /** One bounded call on the account's own key; quoted, admitted and reserved before it is sent. */
  run(rt: StudioRuntime, address: StudioAddress, work: StudioAgentWork): Promise<StudioAgentOutput>;
}

/** The registered executors per maker kind and role. Empty in W1. */
export const STUDIO_STAGE_EXECUTORS: { readonly hosted: Readonly<Record<string, StudioHostedExecutor>>; readonly connected: boolean } = {
  hosted: {},
  connected: false,
};

/** The registry's maker of a stage. */
export type StudioStageMaker =
  | { readonly kind: "agent"; readonly role: string }
  | { readonly kind: "generation"; readonly operationClass: OperationClass }
  | { readonly kind: "tool"; readonly tool: string }
  | { readonly kind: "none" };

export type StudioMakerAvailability = "ready" | "needs_executor" | "not_built";

/**
 * Whether the studio can make a stage's work for this account today. Tool and none makers use ordinary waiting lines.
 * L-AGENTS extends this when it registers the first executor, reading the account's keys and grants.
 */
export async function makerAvailability(
  rt: StudioRuntime,
  address: StudioAddress,
  stage: { readonly maker: StudioStageMaker },
): Promise<StudioMakerAvailability | null> {
  switch (stage.maker.kind) {
    case "agent":
    case "generation":
      return "not_built";
    case "tool":
    case "none":
      return null;
  }
}
