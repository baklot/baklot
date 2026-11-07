import { createHash } from "node:crypto";
import { hostedAccountKey, StateConflict } from "./production-state.ts";
import type { StateDatabase, StateTransaction } from "./production-state.ts";
import { hostedCredentialDocumentId } from "./credential-identity.ts";

/** fal's Platform Pricing API reports prices per model and billing unit, not a
 * guaranteed total for a future request. These records are estimates only.
 * https://fal.ai/docs/documentation/model-apis/pricing */
export interface FalPriceEvidence {
 schema: 1; accountId: string; endpointId: string; credentialRevision: number;
 observedAtMs: number; raw: string; digest: string;
}
interface CurrentPrice { digest: string }
function routeKey(endpointId: string): string { return createHash("sha256").update(endpointId).digest("hex"); }
function evidenceDigest(accountId: string, endpointId: string, credentialRevision: number, observedAtMs: number, raw: string): string {
 return createHash("sha256").update(JSON.stringify(["fal-pricing-v1", accountId, endpointId, credentialRevision, observedAtMs, raw])).digest("hex");
}
function pricePaths(accountId: string, endpointId: string, digest: string) {
 const root = `hostedAccounts/${hostedAccountKey(accountId)}/falPrices/${routeKey(endpointId)}`;
 return { current: root, evidence: `${root}/evidence/${digest}` };
}
/** Convert provider USD decimal to micro-USD, rounding upward, without floating
 * point multiplication. Unsupported units and ambiguous endpoint rows fail. */
function usdToMicros(value: unknown): number {
 if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw new StateConflict("invalid fal price");
 const match = value.toString().match(/^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i);
 if (!match) throw new StateConflict("invalid fal price");
 const fraction = match[2] ?? "", exponent = Number(match[3] ?? 0) + 6 - fraction.length;
 if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 100) throw new StateConflict("invalid fal price");
 const integer = BigInt(match[1]! + fraction);
 const micros = exponent >= 0 ? integer * 10n ** BigInt(exponent) : (integer + 10n ** BigInt(-exponent) - 1n) / 10n ** BigInt(-exponent);
 if (micros < 1n || micros > BigInt(Number.MAX_SAFE_INTEGER)) throw new StateConflict("fal price overflow");
 return Number(micros);
}
function parsePrice(raw: string, endpointId: string): number {
 let parsed: unknown;
 try { parsed = JSON.parse(raw); } catch { throw new StateConflict("invalid fal pricing response"); }
 if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new StateConflict("invalid fal pricing response");
 const response = parsed as { prices?: unknown; has_more?: unknown; next_cursor?: unknown };
 if (!Array.isArray(response.prices) || response.prices.length !== 1 || response.has_more !== false || (response.next_cursor !== null && response.next_cursor !== undefined)) throw new StateConflict("ambiguous fal pricing response");
 const row = response.prices[0] as Record<string, unknown>;
 if (!row || row.endpoint_id !== endpointId || row.currency !== "USD" || row.unit !== "image") throw new StateConflict("unsupported fal pricing unit");
 return usdToMicros(row.unit_price);
}
export type FalPricingFetch = (input: URL, init?: RequestInit) => Promise<Response>;

/** Only authenticated server callers may supply their own account credential.
 * Fetching this read-only pricing endpoint does not submit a generation. */
export class FalPricingRepository {
 constructor(private readonly db: StateDatabase, private readonly accountId: string, private readonly maxAgeMs: number, private readonly clock: () => number = Date.now, private readonly fetcher: FalPricingFetch = fetch) {
  hostedAccountKey(accountId);
  if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs < 1) throw new Error("invalid fal pricing freshness");
 }
 /** The server-owned fence is transaction-read-only and validates the current
  * account, controller action, lease, model policy and credential revision.
  * Recheck immediately before publishing evidence after the external read. */
 async refresh(endpointId: string, credentialRevision: number, credential: string, authorize: (tx: StateTransaction) => Promise<void>): Promise<FalPriceEvidence> {
  if (!/^fal-ai\/[a-zA-Z0-9_./-]+$/.test(endpointId) || !Number.isSafeInteger(credentialRevision) || credentialRevision < 1 || !credential || /[\r\n]/.test(credential) || typeof authorize !== "function") throw new StateConflict("invalid fal pricing request");
  await this.db.transaction((tx) => authorize(tx));
  const url = new URL("https://api.fal.ai/v1/models/pricing"); url.searchParams.set("endpoint_id", endpointId);
  const response = await this.fetcher(url, { headers: { Authorization: `Key ${credential}` }, redirect: "error", signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new StateConflict("fal pricing request failed");
  const declaredLength = response.headers.get("content-length");
  if (declaredLength && /^\d+$/.test(declaredLength) && Number(declaredLength) > 65_536) {
   await response.body?.cancel();
   throw new StateConflict("fal pricing response too large");
  }
  if (!response.body) throw new StateConflict("fal pricing response missing");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = []; let total = 0;
  try {
   for (; ;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    total += chunk.value.byteLength;
    if (total > 65_536) {
     await reader.cancel();
     throw new StateConflict("fal pricing response too large");
    }
    chunks.push(chunk.value);
   }
  } finally { reader.releaseLock(); }
  let raw: string;
  try { raw = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, total)); }
  catch { throw new StateConflict("invalid fal pricing response encoding"); }
  parsePrice(raw, endpointId);
  const observedAtMs = this.clock();
  if (!Number.isSafeInteger(observedAtMs) || observedAtMs < 0) throw new StateConflict("invalid pricing clock");
  const digest = evidenceDigest(this.accountId, endpointId, credentialRevision, observedAtMs, raw);
  const evidence: FalPriceEvidence = { schema: 1, accountId: this.accountId, endpointId, credentialRevision, observedAtMs, raw, digest };
  const path = pricePaths(this.accountId, endpointId, digest);
  await this.db.transaction(async (tx) => {
   const existing = await tx.get<FalPriceEvidence>(path.evidence);
   const credentialRecord = await tx.get<{ schema: number; revision: number; state: string }>(`providerCredentials/${hostedCredentialDocumentId(this.accountId, "fal")}`);
   const current = await tx.get<CurrentPrice>(path.current);
   const previous = current ? await tx.get<FalPriceEvidence>(pricePaths(this.accountId, endpointId, current.digest).evidence) : null;
   await authorize(tx);
   if (!credentialRecord || credentialRecord.schema !== 1 || credentialRecord.state !== "active" || credentialRecord.revision !== credentialRevision) throw new StateConflict("fal credential changed before price publication");
   if (current && !previous) throw new StateConflict("fal current price evidence missing");
   if (existing && JSON.stringify(existing) !== JSON.stringify(evidence)) throw new StateConflict("fal pricing evidence collision");
   if (!existing) tx.create(path.evidence, evidence);
   if (!previous || previous.observedAtMs <= observedAtMs) tx.set(path.current, { digest } satisfies CurrentPrice);
  });
  return evidence;
 }
 async currentInTransaction(tx: StateTransaction, endpointId: string, credentialRevision: number): Promise<{ evidence: FalPriceEvidence; estimatedMicros: number }> {
  const current = await tx.get<CurrentPrice>(pricePaths(this.accountId, endpointId, "placeholder").current);
  if (!current || !/^[0-9a-f]{64}$/.test(current.digest)) throw new StateConflict("fal pricing unavailable");
  const evidence = await tx.get<FalPriceEvidence>(pricePaths(this.accountId, endpointId, current.digest).evidence);
  const now = this.clock();
  if (!evidence || evidence.schema !== 1 || evidence.accountId !== this.accountId || evidence.endpointId !== endpointId || evidence.credentialRevision !== credentialRevision || typeof evidence.raw !== "string" || Buffer.byteLength(evidence.raw) > 65536 || !Number.isSafeInteger(evidence.observedAtMs) || !Number.isSafeInteger(now) || evidence.observedAtMs > now || now - evidence.observedAtMs >= this.maxAgeMs || evidence.digest !== current.digest || evidence.digest !== evidenceDigest(this.accountId, endpointId, credentialRevision, evidence.observedAtMs, evidence.raw)) throw new StateConflict("fal pricing evidence stale or invalid");
  return { evidence, estimatedMicros: parsePrice(evidence.raw, endpointId) };
 }
}
