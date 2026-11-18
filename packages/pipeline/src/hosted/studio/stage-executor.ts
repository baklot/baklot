import type { OperationClass } from "../../../../core/src/operation-classes.ts";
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
