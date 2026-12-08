import { loadStudioPack } from "./pack/load.ts";
import { studioKind, STUDIO_KINDS, type StudioKindId } from "../../../../core/src/kinds-of-work.ts";
import type { CatalogEntry, FactSource } from "../../../../core/src/provider-catalog-entry.ts";
import { studioRouteFor } from "../../../../core/src/provider-endpoints.ts";
import { OPERATION_CLASSES, type OperationClass } from "../../../../core/src/operation-classes.ts";

import { loadProviderCatalog, type ProviderCatalog } from "../provider-catalog.ts";
import type { StateDatabase } from "../production-state.ts";
import { selectionCredentials, studioCredentialStandings } from "./credential-standing.ts";
import { studioListedJobPrice } from "./listed-price.ts";
import { studioCeilingCaveat, studioEstimateAmount, studioEstimateSelection, studioQuoteBasis, studioReferenceQuotesFor, type StudioHoldLookup } from "./provider-pages.ts";
import type { StudioReferenceQuote, StudioReferenceQuotePort, StudioReferenceSource } from "./reference-quote.ts";
import { studioMoney } from "./stage-view.ts";
import type { StudioUse } from "./provider-use.ts";

export interface StudioPriceIndexOffer {
 readonly provider: string; readonly providerName: string; readonly model: string; readonly name: string; readonly operationClass: OperationClass;
 /** `amount` is the reference job's listed price, or null when it cannot be compared; `note` is the rest of `line` without it or its source, and `cite` is that source. */
 readonly listed: { readonly micros: number | null; readonly rateMicros: number | null; readonly unit: string | null; readonly outputRateMicros: number | null; readonly line: string; readonly amount: string | null; readonly note: string; readonly cite: StudioPriceCite | null; readonly source: StudioReferenceSource | null };
 /** `amount` is the price a run can be bound to, or null when there is none; `note` is its basis, and `cite` its source and date. */
 readonly reference: StudioReferenceQuote & { readonly line: string; readonly amount: string | null; readonly note: string; readonly cite: StudioPriceCite | null };
 readonly standing: "picked" | "fallback" | "eligible" | "excluded";
 readonly standingLine: string;
 /**
  * The hold on a route the studio would still use for the estimate (the cell's held sentence), or null. An excluded offer
  * carries none: its exclusion is why the studio passes it over, and its run is not attempted, so nothing is sent to hold.
  */
 readonly hold: string | null;
}
/** A source as a price cell cites it: the words to link (a web page's host, or the source's title), its address, and the day it was read. */
export interface StudioPriceCite { readonly text: string; readonly href: string | null; readonly date: string }
export interface StudioPriceIndexView {
 readonly kind: StudioKindId; readonly kindLabel: string; readonly use: StudioUse;
 readonly title: string; readonly referenceJob: string; readonly pick: string; readonly runDifference: string;
 readonly referenceClass: OperationClass; readonly referenceClassLine: string;
 readonly labels: { readonly work: string; readonly use: string; readonly listed: string; readonly reference: string; readonly standing: string; readonly fallbacks: string; readonly noFallbacks: string; readonly revision: string };
 /** Each kind with the category it is grouped under in a chooser. */
 readonly kinds: readonly { readonly id: StudioKindId; readonly label: string; readonly group: string }[];
 readonly uses: readonly { readonly id: StudioUse; readonly label: string }[];
 readonly fallbackOrder: readonly string[]; readonly catalogRevision: string;
 /** The catalog this index reads, the days its listed prices were read, and what a listed price is. */
 readonly catalogLine: string;
 readonly unmatchedCount: number; readonly unmatchedLine: string;
 readonly groups: readonly { readonly identity: string | null; readonly label: string; readonly offers: readonly StudioPriceIndexOffer[] }[];
}
export interface StudioPriceIndexOptions {
 readonly quotes: StudioReferenceQuotePort; readonly holdOf?: StudioHoldLookup; readonly catalog?: ProviderCatalog; readonly now?: number;
}

function sourceOf(source: FactSource): StudioReferenceSource {
 return { label: source.title ?? source.url ?? source.kind, url: source.url ?? null, observedAt: source.observedAt };
}
function sourceLine(source: StudioReferenceSource | null): string {
 return source === null ? "Source and date not known." : `Source: ${source.label}. ${source.dateKind === "valid_from" ? "Valid from" : "Date"}: ${source.observedAt}.`;
}
const CITE_DATE = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
function citeDate(value: string): string {
 const day = new Date(value);
 return Number.isNaN(day.getTime()) ? value : CITE_DATE.format(day);
}
function citeOf(source: StudioReferenceSource | null): StudioPriceCite | null {
 if (source === null) return null;
 const url = source.url === null ? null : URL.parse(source.url);
 const text = url !== null && source.label === source.url ? url.hostname : source.label;
 return { text, href: url?.href ?? null, date: `${source.dateKind === "valid_from" ? "valid from " : ""}${citeDate(source.observedAt)}` };
}
/** The days a set of listed prices were read: one day, or the first to the last, the month and year said once where they repeat. */
export function studioReadRange(values: readonly string[]): string | null {
 const days = values.map((value) => new Date(value)).filter((day) => !Number.isNaN(day.getTime())).sort((a, b) => a.getTime() - b.getTime());
 const first = days[0];
 const last = days[days.length - 1];
 if (first === undefined || last === undefined) return null;
 const end = CITE_DATE.format(last);
 if (CITE_DATE.format(first) === end) return end;
 const sameYear = first.getUTCFullYear() === last.getUTCFullYear();
 const start = sameYear && first.getUTCMonth() === last.getUTCMonth()
  ? String(first.getUTCDate())
  : new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", ...(sameYear ? {} : { year: "numeric" }), timeZone: "UTC" }).format(first);
 return `${start} to ${end}`;
}
function exclusionLine(code: string | undefined): string {
 switch (code) {
  case "licence_unknown": return "Excluded: commercial terms are not confirmed.";
  case "licence_prohibited": return "Excluded: commercial use is prohibited.";
  case "credential_missing": case "credential_revoked": return "Excluded: the provider key is not saved.";
  case "credential_failing": return "Excluded: the provider refused the key.";
  case "capability_missing": return "Excluded: the model cannot do this work.";
  case "capability_unknown": return "Excluded: the model's ability to do this work is not confirmed.";
  case "removal_date_passed": return "Excluded: the model is retired.";
  case "no_quote": case "invalid_quote": return "Excluded: no comparable reference price is known.";
  case "not_permitted": return "Excluded: the studio cannot use this route.";
  default: return "Excluded: the studio cannot use this offer.";
 }
}

export async function studioPriceIndexView(db: StateDatabase, accountId: string, kindId: StudioKindId, use: StudioUse, options: StudioPriceIndexOptions): Promise<StudioPriceIndexView> {
 const kind = studioKind(kindId);
 if (kind === null) throw new Error("unknown studio kind");
 const catalog = options.catalog ?? loadProviderCatalog();
 const cls = kind.classes[0]!;
 const entries = catalog.forClass(cls);
 const quotes = await studioReferenceQuotesFor(catalog, [cls], options.quotes);
 const credentials = selectionCredentials(await studioCredentialStandings(db, accountId, entries.map((entry) => entry.provider)));
 const standing = studioEstimateSelection(catalog, credentials, [cls], use === "commercial", new Date(options.now ?? Date.now()).toISOString().slice(0, 10), { draft: "any", referenceQuotes: quotes, ...(options.holdOf === undefined ? {} : { holdOf: options.holdOf }) })[0]!;
 const result = standing.selection;
 const selected = result?.status === "selected" ? result : null;
 const chosen = selected?.chosen;
 const groups = new Map<string, { identity: string | null; label: string; offers: StudioPriceIndexOffer[] }>();
 let unmatchedCount = 0;
 const readDays: string[] = [];
 for (const entry of entries) {
  const quote = quotes.find((item) => item.provider === entry.provider && item.model === entry.model && item.operationClass === cls)!;
  const listed = studioListedJobPrice(entry, cls).micros;
  const listedSource = "value" in entry.listPrice ? sourceOf(entry.listPrice.source) : null;
  if (listedSource !== null) readDays.push(listedSource.observedAt);
  const units: Record<string, string> = { per_second_output: "per second", per_minute_output: "per minute", per_image: "per image", per_megapixel: "per megapixel", per_request: "per request", per_output: "per output", per_model: "per model", per_1k_characters: "per 1,000 characters", per_million_input_tokens: "per million input tokens", per_million_output_tokens: "per million output tokens", unstated: "with unit not stated" };
  const rate = "value" in entry.listPrice ? entry.listPrice.value : null;
  const unstated = rate?.unit === "unstated";
  const rateWords = rate === null || unstated ? null : `${studioMoney(rate.amountMicroUsd)} ${units[rate.unit]}${rate.outputAmountMicroUsd === undefined ? "" : ` and ${studioMoney(rate.outputAmountMicroUsd)} per million output tokens`}`;
  const listedNote = unstated ? "The listed unit is not stated, so the price cannot be compared." : rateWords === null ? "Listed price unknown." : `${rateWords}.${listed === null ? " Reference price cannot be compared." : ""}`;
  const listedLine = `${rateWords === null ? listedNote : `Listed price: ${rateWords}.${listed === null ? " Reference price cannot be compared." : ` Reference price: ${studioMoney(listed)}.`}`} ${sourceLine(listedSource)}`;
  const tier = "value" in entry.quoteRate ? entry.quoteRate.value.tier : null;
  const tierLine = tier === null ? "" : ` The sourced rate is for the ${tier} tier.`;
  const referenceNote = `${quote.basis === "vendor_prices_each_request" ? "The vendor prices each request." : quote.maximumMicroUsd === null ? "None." : `Based on ${studioQuoteBasis(quote)}.`}${studioCeilingCaveat(entry, cls, quote) || tierLine}`;
  const referenceHead = quote.basis === "vendor_prices_each_request" ? "" : quote.maximumMicroUsd === null ? "Reference price unknown." : unstated ? "A bound reference price is available." : `Bound reference price: ${studioMoney(quote.maximumMicroUsd)}.`;
  const referenceLine = [referenceHead, referenceNote, sourceLine(quote.source)].filter(Boolean).join(" ");
  const evaluation = result?.status === "refused" ? undefined : result?.considered.find((item) => item.provider === entry.provider && item.model === entry.model);
  const eligibility = standing.eligibility.status === "refused" ? undefined : standing.eligibility.considered.find((item) => item.provider === entry.provider && item.model === entry.model);
  const isPick = chosen?.provider === entry.provider && chosen.model === entry.model;
  const isFallback = selected?.fallbacks.some((item) => item.provider === entry.provider && item.model === entry.model) ?? false;
  const hold = options.holdOf?.(entry.provider, cls) ?? null;
  const excluded = evaluation?.excluded ?? eligibility?.excluded;
  // A reference with no bound price cannot be compared, so the offer is excluded even where its class is not ranked (Checks).
  const unbound = quote.basis === "none";
  const status: StudioPriceIndexOffer["standing"] = isPick ? "picked" : isFallback ? "fallback" : excluded || unbound ? "excluded" : "eligible";
  const standingLine = status === "picked" ? "Picked for the reference job." : status === "fallback" ? "Fallback for the reference job." : status === "eligible" ? "Eligible for the reference job." : hold?.kind === "deferred" || hold?.kind === "mesh_delivery" ? `Excluded: the studio holds this route: ${hold.reason}.` : excluded ? exclusionLine(excluded.code) : "Excluded: no bound price is confirmed.";
  const identity = "value" in entry.identity ? entry.identity.value : null;
  if (identity === null) unmatchedCount++;
  const key = identity === null ? "unmatched" : `identity:${identity.id}`;
  let group = groups.get(key);
  if (group === undefined) { group = { identity: identity?.id ?? null, label: identity?.name ?? "Not matched across providers", offers: [] }; groups.set(key, group); }
  group.offers.push({
   provider: entry.provider, providerName: loadStudioPack().code.providerData.records[entry.provider]?.name ?? entry.provider, model: entry.model, name: entry.name, operationClass: cls,
   listed: { micros: listed, rateMicros: rate?.amountMicroUsd ?? null, unit: rate?.unit ?? null, outputRateMicros: rate?.outputAmountMicroUsd ?? null, line: listedLine, amount: listed === null ? null : studioMoney(listed), note: listedNote, cite: citeOf(listedSource), source: listedSource },
   reference: { ...quote, line: referenceLine, amount: unstated || quote.basis === "vendor_prices_each_request" || quote.maximumMicroUsd === null ? null : studioMoney(quote.maximumMicroUsd), note: referenceNote, cite: citeOf(quote.source) }, standing: status, standingLine,
   hold: status !== "excluded" && hold?.kind === "result_route_unverified" ? `The studio holds this route: ${hold.reason}.` : null
  });
 }
 const pickedEntry = chosen === undefined ? undefined : catalog.entry(chosen.provider, chosen.model);
 const pickedQuote = chosen === undefined ? undefined : quotes.find((quote) => quote.provider === chosen.provider && quote.model === chosen.model && quote.operationClass === cls);
 const amount = pickedEntry === undefined || pickedQuote === undefined ? null : studioEstimateAmount(pickedEntry, cls, pickedQuote);
 const pickedHold = chosen === undefined ? null : options.holdOf?.(chosen.provider, cls) ?? null;
 // A run can pick Atlas Cloud only through a route the studio does not hold.
 const atlasPicks = kind.classes.some((item) => studioRouteFor("atlasCloud", item) !== null && (options.holdOf?.("atlasCloud", item) ?? null) === null);
 const pick = pickedEntry === undefined ? (OPERATION_CLASSES[cls].routedByPrice ? "No estimate pick is available for this work." : "Checks keep the model their controls were confirmed on.") : `The estimate picks ${pickedEntry.name} on ${loadStudioPack().code.providerData.records[pickedEntry.provider]?.name ?? pickedEntry.provider} at ${amount === null ? "an unknown price" : studioMoney(amount)}, based on ${studioQuoteBasis(pickedQuote)}.${studioCeilingCaveat(pickedEntry, cls, pickedQuote)}${pickedHold?.kind === "result_route_unverified" ? ` The studio holds this route: ${pickedHold.reason}.` : ""}`;
 return {
  kind: kind.id, kindLabel: kind.label, use, title: "Prices", referenceJob: loadStudioPack().code.providerData.categories.find((category) => category.id === kind.category)?.referenceWords ?? "No reference job configured.",
  referenceClass: cls, referenceClassLine: `This estimate uses ${OPERATION_CLASSES[cls].job.toLowerCase()} as its reference for this kind of work.`,
  labels: { work: "Kind of work", use: "Use", listed: "Listed price", reference: "A run is bound to", standing: "The studio", fallbacks: "Fallback order", noFallbacks: "No fallback is available for this estimate.", revision: "Catalog revision" },
  kinds: STUDIO_KINDS.map(({ id, label, category }) => ({ id, label, group: loadStudioPack().code.providerData.categories.find((item) => item.id === category)?.label ?? category })), uses: [{ id: "commercial", label: "Commercial" }, { id: "non_commercial", label: "Noncommercial" }],
  pick, runDifference: atlasPicks ? "Atlas Cloud prices the exact request when it runs, so a run may pick it." : "This estimate is for the reference job. A run is priced for its own request.", fallbackOrder: selected?.fallbacks.map((item) => `${catalog.entry(item.provider, item.model)?.name ?? item.model} on ${loadStudioPack().code.providerData.records[item.provider]?.name ?? item.provider}`) ?? [],
  catalogRevision: catalog.revision, catalogLine: catalogLine(catalog.revision, studioReadRange(readDays)),
  unmatchedCount, unmatchedLine: `${unmatchedCount} ${unmatchedCount === 1 ? "offer is" : "offers are"} not matched across providers.`, groups: [...groups.values()]
 };
}

function catalogLine(revision: string, read: string | null): string {
 return `Catalog ${revision.replace(/^sha256:/, "").slice(0, 12)}${read === null ? "" : `, prices read ${read}`}. A listed price is a reference; a run is bound to its own price for the exact request.`;
}

/** The cheapest known reference per provider and kind for setup's tie-break. */
export async function studioKindReferencePrices(catalog: ProviderCatalog, port: StudioReferenceQuotePort): Promise<(provider: string, kind: StudioKindId) => number | null> {
 const values = new Map<string, number>();
 for (const kind of STUDIO_KINDS) {
  const available = new Map<string, Set<OperationClass>>();
  const firstClassPrices = new Map<string, number>();
  for (const cls of kind.classes) {
   const quotes = await studioReferenceQuotesFor(catalog, [cls], port);
   for (const quote of quotes) {
    const entry = catalog.entry(quote.provider, quote.model);
    if (entry === undefined || quote.basis === "none" || studioRouteFor(quote.provider, cls) === null) continue;
    const classes = available.get(quote.provider) ?? new Set<OperationClass>();
    classes.add(cls);
    available.set(quote.provider, classes);
    if (cls !== kind.classes[0]) continue;
    const amount = studioEstimateAmount(entry, cls, quote);
    if (amount !== null && Number.isSafeInteger(amount) && amount >= 0) firstClassPrices.set(quote.provider, Math.min(firstClassPrices.get(quote.provider) ?? amount, amount));
   }
  }
  for (const [provider, classes] of available) {
   const amount = firstClassPrices.get(provider);
   if (amount !== undefined && kind.classes.every((cls) => classes.has(cls))) values.set(JSON.stringify([provider, kind.id]), amount);
  }
 }
 return (provider, kind) => values.get(JSON.stringify([provider, kind])) ?? null;
}
