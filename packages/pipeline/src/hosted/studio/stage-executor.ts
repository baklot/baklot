import type { OperationClass } from "../../../../core/src/operation-classes.ts";
import type { StudioAssetRef } from "../../../../core/src/studio/asset-ref.ts";
import type { StudioAgentRoleId } from "../../../../core/src/studio/agent-roles.ts";
import type { StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";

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

/**
 * Work for one shared asset above the production (L-ASSETS 3.10, L-AGENTS E5), kept at `<layer root>/agentWork/<b64(workId)>`.
 * Only the connected assistant claims it: the library admits no paid work without the owner's fee approval (decision 0019 item 10).
 * The asset is the project's (`projectId`, `type`, `key`), not the earlier client and place pair.
 */
export interface StudioSharedAgentWork {
  readonly workId: string;
  readonly accountId: string;
  readonly asset: StudioAssetRef;
  readonly role: StudioAgentRoleId;
  readonly kind: "make" | "revise" | "read";
  readonly startedBy: { readonly kind: "shared_request" | "asset_note" | "send_back" | "version"; readonly id: string };
  readonly base: { readonly artifactId: string; readonly revision: number; readonly digest: string } | null;
  readonly noteIds: readonly string[];
  readonly contextDigest: string;
}
