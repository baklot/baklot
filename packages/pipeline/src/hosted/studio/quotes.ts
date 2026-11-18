/**
 * Bounded quotes of studio operations (studio-application phase E, DISPATCH-steps-6-12.md sections 4 and 5, decisions L43
 * and L44). A studio quote is bounded by one of three things: an operator-signed tariff (attested), a provider quote read
 * whose evidence record the engine can read back (provider_quote), or provider facts in the catalog (provider_facts). The
 * engine never calls a vendor. A transaction only reads what a quote's source already wrote, and checks that it binds this
 * account, production, action, provider, model, endpoint, request and transport.
 *
 * The evidence record of a provider quote is written by the process that called the quote read (cli/src/studio/quote-source.ts)
 * before that call returns. The raw response is an owned artifact, so the record names it by digest.
 */
import type { OperationClass } from "../../../../core/src/operation-classes.ts";
import { STUDIO_QUOTE_READS, studioRouteFor } from "../../../../core/src/provider-endpoints.ts";
import { operationInputDigest, type OperationTransport } from "../operation-state.ts";
import type { OperationLedgerLayer } from "../operation-ledger.ts";
import { hostedAccountKey, hostedActionPath, StateConflict, type Action, type Json, type Lease, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { TariffRepository, tariffDigest } from "../tariff-state.ts";
import { STUDIO_GENERATE_ACTION_KIND, STUDIO_MEDIA_ACTION_FORMAT, STUDIO_MEDIA_ACTION_KIND } from "./kind.ts";
import { assertStudioLease, type StudioAddress } from "./controller-core.ts";
import { studioDigest, type StudioGenerateActionPayload, type StudioMediaActionPayload, type StudioPricing } from "./contract.ts";

/** The record format of a provider quote's evidence (section 4). */
export const STUDIO_QUOTE_EVIDENCE_FORMAT = "studio-quote-evidence-v1" as const;

/** The quote sources a studio quote may carry. Estimates are read and refused by the admission, never bounded. */
export type StudioQuoteSourceKind = "attested" | "provider_quote" | "provider_facts" | "provider_estimate" | "account_estimate";

/** The sourced rate recorded at admission for later metered settlement. */
export type StudioQuotedSettlementRate =
 | { readonly kind: "kie-credit"; readonly amountMicros: number }
 | { readonly kind: "elevenlabs-characters"; readonly amountMicros: number };

/** What one quote binds, read back inside the transaction that admits or dispatches the operation (L44). */
export interface StudioQuoteBinding {
 readonly productionId: string;
 readonly actionId: string;
 readonly provider: string;
 readonly model: string;
 readonly endpointId: string;
 readonly quoteSource: StudioQuoteSourceKind;
 readonly quoteRef: string;
 readonly quoteDigest: string;
 readonly catalogRevision: string;
 readonly requestDigest: string;
 readonly transportDigest: string;
 readonly maximumMicros: number;
 readonly scope?: OperationLedgerLayer | null;
 readonly settlementRate?: StudioQuotedSettlementRate;
 /** The admission's clock reading. Measured against the maximum age of a provider quote at dispatch. */
 readonly createdAtMs?: number | undefined;
}

/** The evidence a provider quote read leaves. Its id is studioDigest of the record without `observedAtMs`. */
export interface StudioQuoteEvidence {
 readonly format: typeof STUDIO_QUOTE_EVIDENCE_FORMAT;
 readonly accountId: string;
 readonly productionId: string;
 readonly actionId: string;
 readonly provider: string;
 readonly model: string;
 readonly endpointId: string;
 readonly requestDigest: string;
 readonly transportDigest: string;
 readonly input: Json;
 /** The digest of the owned artifact that holds the raw provider response. */
 readonly responseDigest: string;
 readonly estimated: boolean;
 readonly priceMicros: number;
 readonly maximumMicros: number;
 readonly observedAtMs: number;
}

export type StudioQuoteEvidenceBody = Omit<StudioQuoteEvidence, "observedAtMs">;

/** The record's identity: the digest of everything but the observation time, so a repeated read of the same answer is one record. */
export function studioQuoteEvidenceId(record: StudioQuoteEvidenceBody): string {
 const { format, accountId, productionId, actionId, provider, model, endpointId, requestDigest, transportDigest, input, responseDigest, estimated, priceMicros, maximumMicros } = record;
 return studioDigest({ format, accountId, productionId, actionId, provider, model, endpointId, requestDigest, transportDigest, input, responseDigest, estimated, priceMicros, maximumMicros });
}

/** `<account>/studioQuoteEvidence/<base64url(id)>`. */
export function studioQuoteEvidencePath(accountId: string, id: string): string {
 return `hostedAccounts/${hostedAccountKey(accountId)}/studioQuoteEvidence/${Buffer.from(id, "utf8").toString("base64url")}`;
}

/** The digest a studio quote carries over its source, bound request and transport. Admission computes it; verification recomputes it. */
export function studioQuoteDigest(quote: Pick<StudioQuoteBinding, "provider" | "model" | "endpointId" | "quoteSource" | "quoteRef" | "maximumMicros" | "catalogRevision" | "requestDigest" | "transportDigest" | "scope" | "settlementRate">): string {
 return operationInputDigest({
  provider: quote.provider,
  model: quote.model,
  endpointId: quote.endpointId,
  quoteSource: quote.quoteSource,
  quoteRef: quote.quoteRef,
  maximumMicros: quote.maximumMicros,
  catalogRevision: quote.catalogRevision,
  requestDigest: quote.requestDigest,
  transportDigest: quote.transportDigest,
  ...(quote.scope === undefined ? {} : { scope: quote.scope === null ? null : { kind: quote.scope.kind, id: quote.scope.id } }),
  ...(quote.settlementRate === undefined ? {} : { settlementRate: { kind: quote.settlementRate.kind, amountMicros: quote.settlementRate.amountMicros } }),
 } satisfies Json);
}

/**
 * Writes a provider quote's evidence record and returns its id. Replaying the same answer keeps the first record, whose
 * observation time is then the one a later read sees. A record that exists under this id already is never overwritten.
 */
export async function recordStudioQuoteEvidence(db: StateDatabase, record: StudioQuoteEvidence): Promise<string> {
 const id = studioQuoteEvidenceId(record);
 const path = studioQuoteEvidencePath(record.accountId, id);
 await db.transaction(async (tx) => {
  if ((await tx.get<StudioQuoteEvidence>(path)) === null) tx.create(path, record);
 });
 return id;
}

/**
 * Verifies a studio quote inside the transaction that admits (phase "quote") or dispatches (phase "dispatch") its
 * operation (L44). It refuses an attested quote whose tariff is no longer current or differs in digest or maximum; a
 * provider quote whose evidence is absent or binds another account, production, action, provider, model, endpoint,
 * request or transport; an estimate; and, at dispatch only, a provider quote older than `pricing.quoteMaxAgeMs`. Without
 * a configured maximum age no provider quote is current at dispatch. Provider facts are bounded by the catalog and need no
 * read here. The catalog revision is checked by the caller, which holds the catalog.
 */
export async function verifyStudioQuoteInTransaction(
 tx: StateTransaction,
 accountId: string,
 quote: StudioQuoteBinding,
 pricing: StudioPricing,
 phase: "quote" | "dispatch",
 clock: () => number,
): Promise<void> {
 if (studioQuoteDigest(quote) !== quote.quoteDigest) throw new StateConflict("studio quote digest does not bind its source");
 switch (quote.quoteSource) {
  case "attested": {
   // currentInTransaction reads only through the transaction it is given; the repository's database is never used here.
   const tariffs = new TariffRepository(undefined as unknown as StateDatabase, accountId, pricing.trustedTariffKeys, clock);
   const signed = await tariffs.currentInTransaction(tx, quote.endpointId, quote.model);
   if (tariffDigest(signed) !== quote.quoteRef || signed.statement.maximumMicros !== quote.maximumMicros) throw new StateConflict("provider tariff changed");
   return;
  }
  case "provider_quote": {
   const record = await tx.get<StudioQuoteEvidence>(studioQuoteEvidencePath(accountId, quote.quoteRef));
   if (
    !record || record.format !== STUDIO_QUOTE_EVIDENCE_FORMAT || studioQuoteEvidenceId(record) !== quote.quoteRef ||
    record.accountId !== accountId || record.productionId !== quote.productionId || record.actionId !== quote.actionId ||
    record.provider !== quote.provider || record.model !== quote.model || record.endpointId !== quote.endpointId ||
    record.requestDigest !== quote.requestDigest || record.transportDigest !== quote.transportDigest ||
    record.estimated !== false || record.maximumMicros !== quote.maximumMicros
   ) throw new StateConflict("provider quote evidence unavailable or bound to another request");
   if (phase === "dispatch") {
    const maxAge = pricing.quoteMaxAgeMs;
    if (maxAge === null) throw new StateConflict("no provider quote is current: no maximum age is configured");
    if (quote.createdAtMs === undefined || clock() - quote.createdAtMs > maxAge) throw new StateConflict("provider quote is older than its maximum age");
   }
   return;
  }
  case "provider_facts":
   return;
  case "provider_estimate":
  case "account_estimate":
   throw new StateConflict("an estimate bounds no spend");
 }
}

/** Options of a quote read's authorization: the clock and the skew the claim was taken under. */
export interface StudioQuoteReadOptions {
 readonly clock?: () => number;
 readonly maxClockSkewMs?: number;
}

/**
 * The authorization of one quote read (L48): the claim is held (the action runs under exactly this lease and is not
 * expiring), the action is a studio generation or media job for this operation class, and the destination is exactly the one the
 * provider's quote read names. Called before the read, outside any transaction, so a refusal sends nothing.
 */
export async function authorizeStudioQuoteRead(
 db: StateDatabase,
 address: StudioAddress,
 claim: Lease,
 operationClass: OperationClass,
 provider: string,
 transport: OperationTransport,
 options: StudioQuoteReadOptions = {},
): Promise<void> {
 const clock = options.clock ?? Date.now;
 const action = await db.get<Action>(hostedActionPath(address.accountId, claim.actionId));
 assertStudioLease(action, claim, address.productionId, clock(), options.maxClockSkewMs ?? 0);
 if (action.kind !== STUDIO_GENERATE_ACTION_KIND && action.kind !== STUDIO_MEDIA_ACTION_KIND) throw new StateConflict("quote read is not for a studio generation or media job");
 // The action's class was validated on enqueue. Media jobs also carry their own format marker.
 const payload = action.payload as unknown as StudioGenerateActionPayload | StudioMediaActionPayload | null;
 if (payload === null || typeof payload !== "object" || (action.kind === STUDIO_MEDIA_ACTION_KIND && payload.format !== STUDIO_MEDIA_ACTION_FORMAT)) throw new StateConflict("quote read has an invalid action payload");
 if (payload.operationClass !== operationClass) throw new StateConflict("quote read is not for this operation class");
 const read = STUDIO_QUOTE_READS[provider];
 if (read === undefined || studioRouteFor(provider, operationClass) === null) throw new StateConflict(`${provider} has no quote read for ${operationClass}`);
 if (transport.method !== read.method || transport.url !== read.url || transport.endpointId !== read.endpointId) throw new StateConflict("quote read destination is not the one authorized");
}
