import { hostedProductionPath } from "../production-state.ts";
import { productionBudgetPath } from "../budget-state.ts";
import { operationClassSettingsPath } from "../operation-class-settings.ts";
import { agentExecutorPath } from "./agent-records.ts";
import { studioDigest } from "./contract.ts";
import type { StudioAddress, StudioReader } from "./controller-core.ts";
import { StudioStageCallRefused } from "./stage-calls.ts";

/**
 * The stored settings a stage call's price stands on: the account's per-operation caps, the production's spending limit and
 * who runs the agent work. Spending itself is not in it (the printed price already moves with the room that is left). A call
 * reads it with the view it was shown and again where it commits, so a cap raised in another tab between the two refuses the
 * call: admission would charge the higher cap with no confirmation.
 */
export async function studioPriceFence(reader: StudioReader, address: StudioAddress): Promise<string> {
  const [caps, budget, executor] = await Promise.all([
    reader.get<unknown>(operationClassSettingsPath(address.accountId)),
    reader.get<{ readonly limitMicros?: unknown } | null>(productionBudgetPath(address.accountId, address.productionId)),
    reader.get<unknown>(agentExecutorPath(address.accountId)),
  ]);
  return studioDigest({ caps, limit: budget?.limitMicros ?? null, executor });
}

/** Where a prepared decision keeps the price fence it was prepared under, until its passkey step records it. */
export function studioPriceFencePath(address: StudioAddress, challengeId: string): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/priceFences/${challengeId}`;
}

/** Refuses with `price_changed` when the settings the price stands on moved since the fence was taken. */
export async function assertStudioPriceFence(reader: StudioReader, address: StudioAddress, fence: string): Promise<void> {
  if (await studioPriceFence(reader, address) !== fence) throw new StudioStageCallRefused("price_changed", "the price this call showed has changed");
}

/** The fence a decision was prepared under, to be checked where its passkey step records it. Null when none was kept. */
export async function readStudioPriceFence(reader: StudioReader, address: StudioAddress, challengeId: string): Promise<string | null> {
  const stored = await reader.get<{ readonly format: string; readonly fence: string } | null>(studioPriceFencePath(address, challengeId));
  return stored?.format === "studio-price-fence-v1" && typeof stored.fence === "string" ? stored.fence : null;
}
