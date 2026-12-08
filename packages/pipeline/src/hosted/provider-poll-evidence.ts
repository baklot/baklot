import { createHash } from "node:crypto";
import type { ArtifactStore } from "../../../core/src/ports.ts";
import { createOwnedArtifactStore } from "./artifact-registry-v2.ts";
import { hostedAccountKey, StateConflict, type StateDatabase, type StateTransaction } from "./production-state.ts";
import { hostedOperationPath, type ProviderOperation } from "./operation-state.ts";
import { recordStudioPollEvidence } from "./studio/settlement.ts";

import { PROVIDER_POLL_EVIDENCE_MAX_BYTES } from "./studio/poll-limits.ts";

export interface ProviderPollEvidence {
 accountId: string; operationId: string; productionId: string; logicalStepId: string;
 provider: string; providerJobId: string; dispatchNonce: string; credentialRevision: number;
 httpStatus: number; responseDigest: string; endpointId?: string;
}

/** Outbox operations (no endpointId) keep the KIE pair they always had. A studio operation names its endpoint (L42, L46). */
const STUDIO_POLL_EVIDENCE_ENDPOINTS: readonly string[] = ["kie.video", "kie.music", "atlas.image", "atlas.video", "atlas.audio", "atlas.3d", "oxen.video", "sand.video", "fal.queue"];
function pollEvidenceEndpoint(operation: ProviderOperation): boolean {
 if (operation.endpointId === "sand.video") return operation.provider === "sand" && operation.operationClass === "shot-video" && operation.model === "magi-2";
 if (operation.endpointId === "fal.queue") return operation.provider === "fal" && (operation.operationClass === "still-edit" || operation.operationClass === "model-3d");
 return operation.endpointId === undefined ? ["kie.video", "kie.music"].includes(operation.provider) : STUDIO_POLL_EVIDENCE_ENDPOINTS.includes(operation.endpointId);
}
function assertPollOperation(current: ProviderOperation | null, operation: ProviderOperation): asserts current is ProviderOperation {
 if (!current || current.id !== operation.id || current.productionId !== operation.productionId || current.parentActionId !== operation.parentActionId || current.logicalStepId !== operation.logicalStepId || current.provider !== operation.provider || current.model !== operation.model || current.operationClass !== operation.operationClass || current.endpointId !== operation.endpointId || current.providerJobId !== operation.providerJobId || current.dispatchNonce !== operation.dispatchNonce || current.credentialRevision !== operation.credentialRevision || current.state !== "acknowledged") throw new StateConflict("provider poll evidence operation changed");
}
/** Captures the exact authenticated provider response privately. The digest is
 * evidence of receipt, not a USD cost or authorization to settle a reservation. */
export async function captureProviderPollEvidence(input: { db: StateDatabase; store: ArtifactStore; accountId: string; operation: ProviderOperation; providerJobId: string; httpStatus: number; responseBytes: Uint8Array; assertLeaseActive?: () => void; guard?: (tx: StateTransaction, operation: ProviderOperation) => Promise<void> }): Promise<string> {
 const { operation, accountId } = input;
 if (!operation.dispatchNonce || !operation.providerJobId || operation.providerJobId !== input.providerJobId || !pollEvidenceEndpoint(operation) || !Number.isSafeInteger(input.httpStatus) || input.httpStatus < 100 || input.httpStatus > 599 || !(input.responseBytes instanceof Uint8Array) || input.responseBytes.byteLength < 1 || input.responseBytes.byteLength > PROVIDER_POLL_EVIDENCE_MAX_BYTES) throw new StateConflict("invalid provider poll evidence");
 const guard = input.guard === undefined ? undefined : async (tx: StateTransaction) => {
  const current = await tx.get<ProviderOperation>(hostedOperationPath(accountId, operation.id));
  assertPollOperation(current, operation);
  await input.guard!(tx, current);
 };
 const artifacts = createOwnedArtifactStore({ accountId, state: input.db, store: input.store, source: { productionId: operation.productionId, unitId: operation.logicalStepId, operation: "provider-poll" }, ...(guard === undefined ? {} : { guard }) });
 input.assertLeaseActive?.();
 const artifact = await artifacts.put(input.responseBytes, "application/octet-stream");
 input.assertLeaseActive?.();
 const evidence: ProviderPollEvidence = { accountId, operationId: operation.id, productionId: operation.productionId, logicalStepId: operation.logicalStepId, provider: operation.provider, providerJobId: operation.providerJobId, dispatchNonce: operation.dispatchNonce, credentialRevision: operation.credentialRevision, httpStatus: input.httpStatus, responseDigest: artifact.digest, ...(operation.endpointId === undefined ? {} : { endpointId: operation.endpointId }) };
 const id = createHash("sha256").update(JSON.stringify(evidence)).digest("hex");
 const path = `hostedAccounts/${hostedAccountKey(accountId)}/providerPollEvidence/${id}`;
 await input.db.transaction(async tx => {
  const current = await tx.get<ProviderOperation>(hostedOperationPath(accountId, operation.id));
  const existing = await tx.get<ProviderPollEvidence>(path);
  assertPollOperation(current, operation);
  if (input.guard !== undefined) await input.guard(tx, current);
  if (existing && JSON.stringify(existing) !== JSON.stringify(evidence)) throw new StateConflict("provider poll evidence conflict");
  input.assertLeaseActive?.();
  // A studio operation's settlement finds its poll evidence through this pointer (E11b); an outbox operation has no endpointId and writes none.
  if (operation.endpointId !== undefined) await recordStudioPollEvidence(tx, accountId, operation.id, `sha256:${id}`);
  if (!existing) tx.create(path, evidence);
 });
 return `sha256:${id}`;
}
