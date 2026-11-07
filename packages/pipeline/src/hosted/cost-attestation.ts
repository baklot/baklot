import { createHash, verify, type KeyLike } from "node:crypto";
import { hostedAccountKey, StateConflict } from "./production-state.ts";
import type { StateDatabase, StateTransaction } from "./production-state.ts";
import type { ProviderOperation } from "./operation-state.ts";

/** Signed statement representing verified invoice or operator billing attestation
 * for a specific, already-authorized provider operation. */
export interface VerifiedCostAttestationStatement {
 schema: 1;
 accountId: string;
 operationId: string;
 dispatchNonce: string;
 providerJobId: string | null;
 provider: string;
 model: string;
 credentialRevision: number;
 actualMicros: number;
 invoiceReference: string;
 invoiceDate: string;
 rawProviderReceiptDigest?: string;
 signerId: string;
}

export interface SignedCostAttestation {
 statement: VerifiedCostAttestationStatement;
 signature: string;
}

function payload(s: VerifiedCostAttestationStatement): string {
 return JSON.stringify([
  "backlot-verified-cost-v1",
  s.schema,
  s.accountId,
  s.operationId,
  s.dispatchNonce,
  s.providerJobId,
  s.provider,
  s.model,
  s.credentialRevision,
  s.actualMicros,
  s.invoiceReference,
  s.invoiceDate,
  s.rawProviderReceiptDigest ?? null,
  s.signerId,
 ]);
}

export function costAttestationSigningBytes(statement: VerifiedCostAttestationStatement): Buffer {
 return Buffer.from(payload(statement), "utf8");
}

export function costAttestationDigest(attestation: SignedCostAttestation): string {
 return `sha256:${createHash("sha256")
  .update(costAttestationSigningBytes(attestation.statement))
  .update(attestation.signature)
  .digest("hex")}`;
}

function attestationPath(accountId: string, digest: string): string {
 if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new StateConflict("invalid cost attestation digest");
 return `hostedAccounts/${hostedAccountKey(accountId)}/costAttestations/${digest.slice(7)}`;
}

function validate(attestation: SignedCostAttestation, keys: Readonly<Record<string, KeyLike>>): void {
 const s = attestation?.statement;
 if (
  !s ||
  s.schema !== 1 ||
  !s.accountId ||
  !s.operationId ||
  !s.dispatchNonce ||
  !s.provider ||
  !s.model ||
  !Number.isSafeInteger(s.credentialRevision) ||
  s.credentialRevision < 1 ||
  !Number.isSafeInteger(s.actualMicros) ||
  s.actualMicros < 0 ||
  !s.invoiceReference ||
  !s.invoiceDate ||
  !s.signerId
 ) {
  throw new StateConflict("invalid cost attestation statement");
 }
 if (s.rawProviderReceiptDigest !== undefined && !/^sha256:[a-f0-9]{64}$/.test(s.rawProviderReceiptDigest)) {
  throw new StateConflict("invalid raw provider receipt digest in cost attestation");
 }
 const key = keys[s.signerId];
 if (!key || typeof attestation.signature !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(attestation.signature)) {
  throw new StateConflict("untrusted cost attestation signer");
 }
 const signature = Buffer.from(attestation.signature, "base64");
 if (signature.length !== 64 || signature.toString("base64") !== attestation.signature) {
  throw new StateConflict("invalid cost attestation signature");
 }
 let accepted = false;
 try {
  accepted = verify(null, costAttestationSigningBytes(s), key, signature);
 } catch {
  accepted = false;
 }
 if (!accepted) throw new StateConflict("invalid cost attestation signature");
}

export class CostAttestationRepository {
 constructor(
  private readonly db: StateDatabase,
  private readonly accountId: string,
  private readonly trustedKeys: Readonly<Record<string, KeyLike>>,
 ) {
  hostedAccountKey(accountId);
 }

 /** Persist verified signed cost attestation immutably. */
 async install(attestation: SignedCostAttestation): Promise<string> {
  validate(attestation, this.trustedKeys);
  const s = attestation.statement;
  if (s.accountId !== this.accountId) throw new StateConflict("cost attestation account conflict");
  const digest = costAttestationDigest(attestation);
  const path = attestationPath(this.accountId, digest);
  await this.db.transaction(async (tx) => {
   const existing = await tx.get<SignedCostAttestation>(path);
   if (existing && JSON.stringify(existing) !== JSON.stringify(attestation)) {
    throw new StateConflict("cost attestation collision");
   }
   if (!existing) tx.create(path, attestation);
  });
  return digest;
 }

 /** Verify that the cost attestation matches the exact operation and return actualMicros.
  * Call inside ledger settle transaction. */
 async verifyCostInTransaction(
  tx: StateTransaction,
  operation: ProviderOperation,
  evidenceDigest: string,
  kind: "result" | "not_submitted",
 ): Promise<number> {
  const path = attestationPath(this.accountId, evidenceDigest);
  const attestation = await tx.get<SignedCostAttestation>(path);
  if (!attestation) throw new StateConflict("cost attestation evidence unavailable");
  validate(attestation, this.trustedKeys);
  const s = attestation.statement;
  if (
   s.accountId !== this.accountId ||
   s.operationId !== operation.id ||
   s.dispatchNonce !== operation.dispatchNonce ||
   s.provider !== operation.provider ||
   s.model !== operation.model ||
   s.credentialRevision !== operation.credentialRevision ||
   s.providerJobId !== operation.providerJobId ||
   costAttestationDigest(attestation) !== evidenceDigest
  ) {
   throw new StateConflict("cost attestation operation binding conflict");
  }
  if (kind === "not_submitted") {
   throw new StateConflict("cost attestation does not prove non-submission");
  }
  return s.actualMicros;
 }
}
