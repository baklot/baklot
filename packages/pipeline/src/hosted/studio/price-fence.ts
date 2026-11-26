import { productionBudgetPath } from "../budget-state.ts";
import { operationClassSettingsPath } from "../operation-class-settings.ts";
import { agentExecutorPath } from "./agent-records.ts";
import { studioDigest } from "./contract.ts";
import type { StudioAddress, StudioReader } from "./controller-core.ts";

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
