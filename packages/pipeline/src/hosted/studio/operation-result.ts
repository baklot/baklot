import type { ArtifactStore, StoredArtifact } from "../../../../core/src/ports.ts";
import { hostedOperationPath, type ProviderOperation } from "../operation-state.ts";
import { StateConflict, type StateDatabase, type StateTransaction } from "../production-state.ts";
import type { StudioAddress } from "./controller-core.ts";

/** Immutable result bytes bound to the one consumed provider request that returned them. */
export interface StudioOperationResultReceipt {
 readonly format: "studio-operation-result-v1";
 readonly accountId: string;
 readonly productionId: string;
 readonly actionId: string;
 readonly operationId: string;
 readonly requestDigest: string;
 readonly dispatchNonce: string;
 readonly providerJobId: string | null;
 readonly digest: string;
 readonly mediaType: string;
 readonly bytes: number;
}

function resultPath(address: StudioAddress, operationId: string): string {
 return `${hostedOperationPath(address.accountId, operationId)}/studioResultReceipt/current`;
}

/** Reject a receipt from another request, nonce, action, job, or operation. */
export async function readStudioOperationResult(reader: Pick<StateTransaction, "get">, address: StudioAddress, operation: ProviderOperation): Promise<StudioOperationResultReceipt | null> {
 const saved = await reader.get<StudioOperationResultReceipt>(resultPath(address, operation.id));
 if (saved === null) return null;
 if (saved.format !== "studio-operation-result-v1" || saved.accountId !== address.accountId || saved.productionId !== address.productionId
  || saved.operationId !== operation.id || saved.actionId !== operation.parentActionId || operation.productionId !== address.productionId
  || saved.requestDigest !== operation.requestDigest || saved.dispatchNonce !== operation.dispatchNonce || saved.providerJobId !== operation.providerJobId
  || operation.dispatchConsumed !== true || !/^sha256:[0-9a-f]{64}$/.test(saved.digest) || typeof saved.mediaType !== "string" || !saved.mediaType
  || !Number.isSafeInteger(saved.bytes) || saved.bytes < 1 || (operation.resultDigest !== null && operation.resultDigest !== saved.digest)) {
  throw new StateConflict("invalid provider result receipt");
 }
 return saved;
}

/**
 * Retain returned bytes independently of creative approval. The provided store and guard fence the current worker's claim;
 * neither an expired lease nor a generic conflict is evidence that a result became stale.
 */
export async function captureStudioOperationResult(input: {
 readonly db: StateDatabase;
 readonly address: StudioAddress;
 readonly operation: ProviderOperation;
 readonly store: ArtifactStore;
 readonly source: Uint8Array | string;
 readonly mediaType: string;
 readonly expectedBytes?: number;
 readonly guard: (tx: StateTransaction, operation: ProviderOperation) => Promise<void>;
}): Promise<StudioOperationResultReceipt> {
 const { db, address, operation } = input;
 const stored: StoredArtifact = await input.store.put(input.source, input.mediaType);
 if ((input.expectedBytes !== undefined && stored.bytes !== input.expectedBytes) || stored.mediaType !== input.mediaType
  || !/^sha256:[0-9a-f]{64}$/.test(stored.digest) || !Number.isSafeInteger(stored.bytes) || stored.bytes < 1) {
  throw new StateConflict("provider result bytes changed");
 }
 return db.transaction(async (tx) => {
  const current = await tx.get<ProviderOperation>(hostedOperationPath(address.accountId, operation.id));
  if (current === null || current.id !== operation.id || current.productionId !== address.productionId
   || current.parentActionId !== operation.parentActionId || current.requestDigest !== operation.requestDigest
   || current.dispatchNonce === null || operation.dispatchNonce === null || current.dispatchNonce !== operation.dispatchNonce
   || current.providerJobId !== operation.providerJobId || current.dispatchConsumed !== true
   || !["dispatching", "acknowledged", "unknown", "result_ready", "settled"].includes(current.state)) {
   throw new StateConflict("provider result operation moved");
  }
  await input.guard(tx, current);
  const prior = await readStudioOperationResult(tx, address, current);
  const receipt: StudioOperationResultReceipt = {
   format: "studio-operation-result-v1", accountId: address.accountId, productionId: address.productionId,
   actionId: current.parentActionId, operationId: current.id, requestDigest: current.requestDigest,
   dispatchNonce: current.dispatchNonce, providerJobId: current.providerJobId,
   digest: stored.digest, mediaType: stored.mediaType, bytes: stored.bytes,
  };
  if (prior !== null && (prior.digest !== receipt.digest || prior.mediaType !== receipt.mediaType || prior.bytes !== receipt.bytes)) throw new StateConflict("provider result receipt changed");
  if (prior === null) tx.create(resultPath(address, operation.id), receipt);
  return prior ?? receipt;
 });
}
