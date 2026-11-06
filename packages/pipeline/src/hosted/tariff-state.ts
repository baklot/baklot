import { createHash, verify, type KeyLike } from "node:crypto";
import { hostedAccountKey, StateConflict } from "./production-state.ts";
import type { StateDatabase, StateTransaction } from "./production-state.ts";

/** A signed statement is an attestation by an operator-configured verifier, not
 * an adapter estimate. The signer must establish the provider's absolute maximum
 * charge for every accepted request in this exact route/model scope. */
export interface VerifiedTariffStatement {
 schema: 1; accountId: string; provider: string; model: string; revision: number;
 capability: string; maximumMicros: number; coverage: "all-provider-accepted-requests";
 validFromMs: number; validUntilMs: number; evidenceUrl: string; evidenceDigest: string;
 signerId: string;
}
export interface SignedTariff { statement: VerifiedTariffStatement; signature: string }
interface CurrentTariff { revision: number; digest: string }

function tariffKey(provider: string, model: string): string {
 if (!provider || !model || Buffer.byteLength(provider) > 500 || Buffer.byteLength(model) > 500) throw new StateConflict("invalid tariff route");
 return createHash("sha256").update(JSON.stringify([provider, model])).digest("hex");
}
function payload(statement: VerifiedTariffStatement): string {
 return JSON.stringify(["backlot-verified-tariff-v1", statement.schema, statement.accountId, statement.provider, statement.model, statement.revision, statement.capability, statement.maximumMicros, statement.coverage, statement.validFromMs, statement.validUntilMs, statement.evidenceUrl, statement.evidenceDigest, statement.signerId]);
}
export function tariffSigningBytes(statement: VerifiedTariffStatement): Buffer { return Buffer.from(payload(statement)); }
export function tariffDigest(tariff: SignedTariff): string { return createHash("sha256").update(tariffSigningBytes(tariff.statement)).update(tariff.signature).digest("hex"); }
function paths(accountId: string, provider: string, model: string, revision: number): { current: string; version: string } {
 const root = `hostedAccounts/${hostedAccountKey(accountId)}/providerTariffs/${tariffKey(provider, model)}`;
 return { current: root, version: `${root}/versions/${revision}` };
}
function validate(tariff: SignedTariff, keys: Readonly<Record<string, KeyLike>>, now: number): void {
 const s = tariff?.statement;
 if (!s || s.schema !== 1 || !s.accountId || !s.provider || !s.model || !s.capability || !s.signerId || !Number.isSafeInteger(s.revision) || s.revision < 1 || !Number.isSafeInteger(s.maximumMicros) || s.maximumMicros < 1 || s.coverage !== "all-provider-accepted-requests" || !Number.isSafeInteger(s.validFromMs) || !Number.isSafeInteger(s.validUntilMs) || s.validFromMs < 0 || s.validUntilMs <= s.validFromMs || !Number.isSafeInteger(now) || now < s.validFromMs || now >= s.validUntilMs || !/^sha256:[0-9a-f]{64}$/.test(s.evidenceDigest)) throw new StateConflict("invalid or expired tariff evidence");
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
  validate(tariff, this.trustedKeys, this.clock());
  const s = tariff.statement;
  if (s.accountId !== this.accountId || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || s.revision !== expectedRevision + 1 || !Number.isSafeInteger(s.revision)) throw new StateConflict("tariff revision or account conflict");
  const path = paths(this.accountId, s.provider, s.model, s.revision);
  await this.db.transaction(async (tx) => {
   const current = await tx.get<CurrentTariff>(path.current);
   const existing = await tx.get<SignedTariff>(path.version);
   if ((current?.revision ?? 0) !== expectedRevision || existing) throw new StateConflict("tariff revision conflict");
   tx.create(path.version, tariff); tx.set(path.current, { revision: s.revision, digest: tariffDigest(tariff) } satisfies CurrentTariff);
  });
 }
 async currentInTransaction(tx: StateTransaction, provider: string, model: string): Promise<SignedTariff> {
  const root = paths(this.accountId, provider, model, 1);
  const current = await tx.get<CurrentTariff>(root.current);
  if (!current || !Number.isSafeInteger(current.revision) || current.revision < 1) throw new StateConflict("verified tariff unavailable");
  const tariff = await tx.get<SignedTariff>(paths(this.accountId, provider, model, current.revision).version);
  if (!tariff) throw new StateConflict("verified tariff unavailable");
  validate(tariff, this.trustedKeys, this.clock());
  const s = tariff.statement;
  if (s.accountId !== this.accountId || s.provider !== provider || s.model !== model || s.revision !== current.revision || tariffDigest(tariff) !== current.digest) throw new StateConflict("tariff binding conflict");
  return tariff;
 }
}
