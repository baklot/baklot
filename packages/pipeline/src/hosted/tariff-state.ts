import { createHash, verify, type KeyLike } from "node:crypto";
import { hostedAccountKey, StateConflict } from "./production-state.ts";
import type { StateDatabase, StateTransaction } from "./production-state.ts";

/** A signed statement is an attestation by an operator-configured verifier, not
 * an adapter estimate. The signer must establish the provider's absolute maximum
 * charge for every accepted request in this exact route/model scope. */
interface TariffStatementBase {
 accountId: string; provider: string; model: string; revision: number;
 capability: string; maximumMicros: number; coverage: "all-provider-accepted-requests";
 validFromMs: number; validUntilMs: number; evidenceUrl: string; evidenceDigest: string;
 signerId: string;
}
export type VerifiedTariffStatement = TariffStatementBase & (
 | { schema: 1 }
 | { schema: 2; reviewRates: { serviceTier: string; inputMicrosPerMillion: number; outputMicrosPerMillion: number } }
 | { schema: 3; reviewRates: { serviceTier: string; inputMicrosPerMillion: number; outputMicrosPerMillion: number }; reviewCapacity: { contextTokens: number; maxOutputTokens: number; maxImageTokens: number; requestOverheadTokens: number; evidenceUrl: string; evidenceDigest: string } }
);
export interface SignedTariff { statement: VerifiedTariffStatement; signature: string }
interface CurrentTariff { revision: number; digest: string }

function tariffKey(provider: string, model: string): string {
 if (!provider || !model || Buffer.byteLength(provider) > 500 || Buffer.byteLength(model) > 500) throw new StateConflict("invalid tariff route");
 return createHash("sha256").update(JSON.stringify([provider, model])).digest("hex");
}
function payload(statement: VerifiedTariffStatement): string {
 const common = [statement.schema, statement.accountId, statement.provider, statement.model, statement.revision, statement.capability, statement.maximumMicros, statement.coverage, statement.validFromMs, statement.validUntilMs, statement.evidenceUrl, statement.evidenceDigest, statement.signerId];
 if (statement.schema === 1) return JSON.stringify(["backlot-verified-tariff-v1", ...common]);
 if (statement.schema === 2) return JSON.stringify(["backlot-verified-tariff-v2", ...common, statement.reviewRates.serviceTier, statement.reviewRates.inputMicrosPerMillion, statement.reviewRates.outputMicrosPerMillion]);
 return JSON.stringify(["backlot-verified-tariff-v3", ...common, statement.reviewRates.serviceTier, statement.reviewRates.inputMicrosPerMillion, statement.reviewRates.outputMicrosPerMillion, statement.reviewCapacity.contextTokens, statement.reviewCapacity.maxOutputTokens, statement.reviewCapacity.maxImageTokens, statement.reviewCapacity.requestOverheadTokens, statement.reviewCapacity.evidenceUrl, statement.reviewCapacity.evidenceDigest]);
}
export function tariffSigningBytes(statement: VerifiedTariffStatement): Buffer { return Buffer.from(payload(statement)); }
export function tariffDigest(tariff: SignedTariff): string { return createHash("sha256").update(tariffSigningBytes(tariff.statement)).update(tariff.signature).digest("hex"); }
function paths(accountId: string, provider: string, model: string, revision: number): { current: string; version: string } {
 const root = `hostedAccounts/${hostedAccountKey(accountId)}/providerTariffs/${tariffKey(provider, model)}`;
 return { current: root, version: `${root}/versions/${revision}` };
}
export function validateSignedTariff(tariff: SignedTariff, keys: Readonly<Record<string, KeyLike>>, now: number): void {
 const s = tariff?.statement;
 if (!s || (s.schema !== 1 && s.schema !== 2 && s.schema !== 3) || !s.accountId || !s.provider || !s.model || !s.capability || !s.signerId || !Number.isSafeInteger(s.revision) || s.revision < 1 || !Number.isSafeInteger(s.maximumMicros) || s.maximumMicros < 1 || s.coverage !== "all-provider-accepted-requests" || !Number.isSafeInteger(s.validFromMs) || !Number.isSafeInteger(s.validUntilMs) || s.validFromMs < 0 || s.validUntilMs <= s.validFromMs || !Number.isSafeInteger(now) || now < s.validFromMs || now >= s.validUntilMs || !/^sha256:[0-9a-f]{64}$/.test(s.evidenceDigest)) throw new StateConflict("invalid or expired tariff evidence");
 if ((s.schema === 2 || s.schema === 3) && (s.capability !== "review" || !s.reviewRates || typeof s.reviewRates.serviceTier !== "string" || !s.reviewRates.serviceTier.trim() || !Number.isSafeInteger(s.reviewRates.inputMicrosPerMillion) || s.reviewRates.inputMicrosPerMillion < 0 || !Number.isSafeInteger(s.reviewRates.outputMicrosPerMillion) || s.reviewRates.outputMicrosPerMillion < 0)) throw new StateConflict("invalid review tariff rates");
 if (s.schema === 3 && (!s.reviewCapacity || !Number.isSafeInteger(s.reviewCapacity.contextTokens) || s.reviewCapacity.contextTokens < 1 || !Number.isSafeInteger(s.reviewCapacity.maxOutputTokens) || s.reviewCapacity.maxOutputTokens < 1 || !Number.isSafeInteger(s.reviewCapacity.maxImageTokens) || s.reviewCapacity.maxImageTokens < 0 || !Number.isSafeInteger(s.reviewCapacity.requestOverheadTokens) || s.reviewCapacity.requestOverheadTokens < 0)) throw new StateConflict("invalid review model capacity");
 if (s.schema === 3) {
  let capacityEvidence: URL;
  try { capacityEvidence = new URL(s.reviewCapacity.evidenceUrl); } catch { throw new StateConflict("invalid model capacity evidence URL"); }
  if (capacityEvidence.protocol !== "https:" || capacityEvidence.username || capacityEvidence.password || capacityEvidence.hash || !/^sha256:[0-9a-f]{64}$/.test(s.reviewCapacity.evidenceDigest)) throw new StateConflict("invalid model capacity evidence");
 }
 let evidence: URL;
 try { evidence = new URL(s.evidenceUrl); } catch { throw new StateConflict("invalid tariff evidence URL"); }
 if (evidence.protocol !== "https:" || evidence.username || evidence.password || evidence.hash) throw new StateConflict("invalid tariff evidence URL");
 const key = keys[s.signerId];
 if (!key || typeof tariff.signature !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(tariff.signature)) throw new StateConflict("untrusted tariff signer");
 const signature = Buffer.from(tariff.signature, "base64");
 if (signature.length !== 64 || signature.toString("base64") !== tariff.signature) throw new StateConflict("invalid tariff signature");
 let accepted = false;
 try { accepted = verify(null, tariffSigningBytes(s), key, signature); } catch { accepted = false; }
 if (!accepted) throw new StateConflict("invalid tariff signature");
}

/** Account identity comes from the authenticated management principal. Trusted
 * verifier keys are deployment configuration, never supplied in a request. */
export class TariffRepository {
 constructor(private readonly db: StateDatabase, private readonly accountId: string, private readonly trustedKeys: Readonly<Record<string, KeyLike>>, private readonly clock: () => number = Date.now) { hostedAccountKey(accountId); }
 async install(tariff: SignedTariff, expectedRevision: number): Promise<void> {
  await this.db.transaction(tx => this.installBatchInTransaction(tx, [{ tariff, expectedRevision }]));
 }
 /** Validate the whole batch and read every version before writing any. The caller owns the transaction. */
 async installBatchInTransaction(tx: StateTransaction, entries: readonly { tariff: SignedTariff; expectedRevision: number }[]): Promise<void> {
  const targets = new Set<string>();
  const prepared = entries.map(({ tariff, expectedRevision }) => {
   validateSignedTariff(tariff, this.trustedKeys, this.clock());
   const s = tariff.statement;
   if (s.accountId !== this.accountId || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || s.revision !== expectedRevision + 1 || !Number.isSafeInteger(s.revision)) throw new StateConflict("tariff revision or account conflict");
   const path = paths(this.accountId, s.provider, s.model, s.revision);
   if (targets.has(path.current)) throw new StateConflict("duplicate tariff target");
   targets.add(path.current);
   return { tariff, expectedRevision, path };
  });
  let conflict = false;
  for (const item of prepared) {
   const current = await tx.get<CurrentTariff>(item.path.current);
   const existing = await tx.get<SignedTariff>(item.path.version);
   if ((current?.revision ?? 0) !== item.expectedRevision || existing !== null) conflict = true;
  }
  if (conflict) throw new StateConflict("tariff revision conflict");
  for (const { tariff, path } of prepared) {
   tx.create(path.version, tariff);
   tx.set(path.current, { revision: tariff.statement.revision, digest: tariffDigest(tariff) } satisfies CurrentTariff);
  }
 }
 /** The revision of the current verified tariff for one route and model: 0 when none is installed. Reads only. */
 async currentRevision(provider: string, model: string): Promise<number> {
  const current = await this.db.get<CurrentTariff>(paths(this.accountId, provider, model, 1).current);
  if (current === null) return 0;
  if (!Number.isSafeInteger(current.revision) || current.revision < 1 || !/^[0-9a-f]{64}$/.test(current.digest)) throw new StateConflict("tariff record is malformed");
  return current.revision;
 }
 async currentInTransaction(tx: StateTransaction, provider: string, model: string): Promise<SignedTariff> {
  const root = paths(this.accountId, provider, model, 1);
  const current = await tx.get<CurrentTariff>(root.current);
  if (!current || !Number.isSafeInteger(current.revision) || current.revision < 1) throw new StateConflict("verified tariff unavailable");
  const tariff = await tx.get<SignedTariff>(paths(this.accountId, provider, model, current.revision).version);
  if (!tariff) throw new StateConflict("verified tariff unavailable");
  validateSignedTariff(tariff, this.trustedKeys, this.clock());
  const s = tariff.statement;
  if (s.accountId !== this.accountId || s.provider !== provider || s.model !== model || s.revision !== current.revision || tariffDigest(tariff) !== current.digest) throw new StateConflict("tariff binding conflict");
  return tariff;
 }
}
