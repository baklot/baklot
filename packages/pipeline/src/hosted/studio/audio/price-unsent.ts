import { currentHostedOperationId, expectedHostedOperationId, hostedActionOperationIndexPath, hostedOperationPath, prepareActionOperationMembership, type ActionOperationIndex, type ProviderOperation } from "../../operation-state.ts";
import { StateConflict, type Action, type StateDatabase } from "../../production-state.ts";
import type { StudioAddress, StudioReader } from "../controller-core.ts";

/** Match the media re-arm's proof: every indexed operation is known not submitted, including legacy empty indexes. */
export async function studioPriceHoldIsUnsent(reader: StudioReader, address: StudioAddress, action: Action, logicalStepId: string): Promise<boolean> {
  const index = await reader.get<ActionOperationIndex>(hostedActionOperationIndexPath(address.accountId, action.id));
  const currentId = await currentHostedOperationId(reader, address.accountId, address.productionId, logicalStepId);
  const current = await reader.get<ProviderOperation>(hostedOperationPath(address.accountId, currentId));
  if (index === null) return current === null;
  // Membership preparation reads only get(); this adapter also works inside the confirmation transaction.
  const db: StateDatabase = { get: reader.get.bind(reader), async listActions() { throw new StateConflict("action listing is unavailable"); }, async transaction() { throw new StateConflict("nested transaction is unavailable"); } };
  const membership = await prepareActionOperationMembership(db, address.accountId, address.productionId, action.id);
  if (membership.head.stateCounts.not_submitted !== membership.head.count) return false;
  if ((current === null) !== (membership.operationIds.length === 0) || (current !== null && !membership.operationIds.includes(currentId))) return false;
  for (const [ordinal, id] of membership.operationIds.entries()) {
    const operation = id === currentId ? current : await reader.get<ProviderOperation>(hostedOperationPath(address.accountId, id));
    if (!operation || operation.id !== id || operation.productionId !== address.productionId || operation.parentActionId !== action.id
      || operation.logicalStepId !== logicalStepId || operation.indexOrdinal !== ordinal || expectedHostedOperationId(operation) !== id
      || operation.inputBindingDigest !== operation.requestDigest || operation.providerJobId !== null || operation.acknowledgementDigest !== null
      || operation.resultDigest !== null || operation.state !== "not_submitted"
      || !(operation.dispatchConsumed === false || (operation.dispatchConsumed === undefined && operation.dispatchNonce === null))) return false;
  }
  return true;
}
