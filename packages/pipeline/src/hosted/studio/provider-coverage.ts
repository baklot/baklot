import { STUDIO_KINDS, type StudioKindId } from "../../../../core/src/kinds-of-work.ts";
import { OPERATION_CLASSES, type OperationClass } from "../../../../core/src/operation-classes.ts";
import type { CatalogEntry } from "../../../../core/src/provider-catalog-entry.ts";
import { STUDIO_KEY_PROVIDERS, studioRouteFor } from "../../../../core/src/provider-endpoints.ts";
import { PROVIDER_RECORDS, type StudioCategoryId } from "../../../../core/src/provider-records.ts";
import { selectProvider, type CandidateResult, type CredentialState } from "../../../../core/src/provider-selection.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../provider-catalog.ts";
import type { StateDatabase } from "../production-state.ts";
import { capIn } from "./admission.ts";
import { selectionCredentials, studioCredentialStandings, type StudioCredentialStanding } from "./credential-standing.ts";
import { studioReferenceQuotesFor } from "./provider-pages.ts";
import type { StudioReferenceQuote, StudioReferenceQuotePort } from "./reference-quote.ts";
import type { StudioProviderStandingNote, StudioRouteHold } from "./route-hold.ts";
import { studioRequestShape } from "./request-shape.ts";
import { studioExactMoney } from "./stage-view.ts";
import type { StudioUse } from "./provider-use.ts";

/** Ordered from the least to the most usable. Credit is reserved for PR-2 and is unreachable in this view. */
export const STUDIO_CELL_STATES = ["not_offered", "listed", "not_capable", "held", "non_commercial_only", "needs_key", "key_failing", "out_of_credit", "ready"] as const;
export type StudioCapabilityState = typeof STUDIO_CELL_STATES[number];

const CELL_TEXT: Readonly<Record<StudioCapabilityState, string>> = {
 not_offered: "Does not offer this",
 listed: "Listed. The studio cannot use it yet.",
 not_capable: "Its models are not confirmed to do this the way the studio asks",
 held: "The studio holds this route",
 non_commercial_only: "Non-commercial work only: its terms are not confirmed for commercial use",
 needs_key: "Needs your key",
 key_failing: "Your key was refused",
 out_of_credit: "Out of credit",
 ready: "Ready",
};

/** The state in the fewest words, for a row with no room for the sentence (a provider's card at narrow widths). */
const CELL_SHORT: Readonly<Record<StudioCapabilityState, string>> = {
 not_offered: "Does not offer this",
 listed: "Listed, the studio cannot use it yet",
 not_capable: "Not confirmed",
 held: "Held",
 non_commercial_only: "Non-commercial work only",
 needs_key: "Needs your key",
 key_failing: "Your key was refused",
 out_of_credit: "Out of credit",
 ready: "Ready",
};
const HOLD_SHORT: Readonly<Record<StudioRouteHold["kind"], string>> = {
 mesh_delivery: "Held: 3D delivery",
 deferred: "Held: deferred by the owner",
 result_route_unverified: "Held: result route not verified yet",
};

/** What each mark means, from ready to the furthest from it. Out of credit stays out until the studio reads credit (PR-2). */
const LEGEND: readonly StudioCapabilityLegendItem[] = [
 { state: "ready", label: "Ready", line: "Ready. A dot beside the tick: the key is not checked yet, or its test did not get an answer." },
 { state: "key_failing", label: "Your key was refused", line: "The provider refused the key you saved." },
 { state: "needs_key", label: "Needs your key", line: "No key is saved for this provider." },
 { state: "non_commercial_only", label: "Non-commercial work only", line: "Non-commercial work only: its terms are not confirmed for commercial use, or they prohibit it." },
 { state: "held", label: "Held", line: "The studio holds this work when its route is held or a bound price is unavailable." },
 { state: "not_capable", label: "Not confirmed", line: "Its models are not confirmed to do this the way the studio asks." },
 { state: "listed", label: "Listed", line: "Listed. The studio cannot use it yet, for the reason the provider's row gives." },
 { state: "not_offered", label: "Does not offer this", line: "The provider offers no model for this kind of work." },
];

export interface StudioClassCapability {
 readonly operationClass: OperationClass;
 readonly label: string;
 readonly state: StudioCapabilityState;
 readonly text: string;
 /** The state in the fewest words, for a provider's card. */
 readonly short: string;
 readonly requestDependent: boolean;
 /** A lower bound valid for every supported request, or null when that is not known. */
 readonly minimumMicroUsd: number | null;
 /** At least one otherwise eligible offer has no known request-independent lower bound. */
 readonly quoteAtRun: boolean;
}
export interface StudioCapabilityCell {
 readonly kind: StudioKindId;
 readonly state: StudioCapabilityState;
 readonly text: string;
 readonly short: string;
 /** A ready cell whose key is not checked yet, or whose key test did not answer: the matrix marks it with a dot. */
 readonly noted: boolean;
 readonly detail: string | null;
 readonly requestDependent: boolean;
 readonly requestNote: string | null;
 readonly classes: readonly StudioClassCapability[];
}
export type StudioKeyStampStatus = "passed" | "failed" | "held" | "pending";
export interface StudioCapabilityRow {
 readonly provider: string;
 readonly name: string;
 readonly path: string;
 /** Whether the studio takes a key for this provider. */
 readonly routed: boolean;
 /** The saved key in the provider page's words; a provider the studio takes no key for has no status. */
 readonly key: { readonly stamp: string; readonly status: StudioKeyStampStatus | null };
 /** The kinds of work this provider offers none of, for a row drawn without them; null when it offers every kind. */
 readonly notOfferedLine: string | null;
 readonly cells: readonly StudioCapabilityCell[];
}
export interface StudioCapabilityLegendItem {
 readonly state: StudioCapabilityState;
 readonly label: string;
 readonly line: string;
}
export interface StudioCapabilityMatrix {
 readonly use: StudioUse;
 readonly useLabel: string;
 readonly requestNote: string;
 readonly columns: readonly { readonly id: StudioKindId; readonly label: string; readonly category: StudioCategoryId }[];
 readonly rows: readonly StudioCapabilityRow[];
 /** The marks this view can show, each with its meaning. */
 readonly legend: readonly StudioCapabilityLegendItem[];
 readonly legendNote: string;
 /** How many providers are listed without a key, for the fold that holds them at narrow widths. */
 readonly listedLine: string;
}
export interface StudioCoverageKind {
 readonly id: StudioKindId;
 readonly label: string;
 readonly state: StudioCapabilityState;
 readonly ready: boolean;
 readonly fixable: boolean;
 readonly reason: string;
 readonly path: string | null;
 readonly linkText: string | null;
 readonly missingCaps: readonly { readonly operationClass: OperationClass; readonly label: string }[];
 readonly insufficientCaps: readonly { readonly operationClass: OperationClass; readonly label: string; readonly minimumMicroUsd: number }[];
}
export interface StudioCoverage {
 readonly headline: string;
 readonly ready: number;
 readonly total: number;
 readonly kinds: readonly StudioCoverageKind[];
 /** What setup can add, for the owner's notice on the studio home; null when nothing can be added there. */
 readonly setupLine: string | null;
}
export interface StudioCoverageOptions {
 readonly use: StudioUse;
 readonly now: number;
 readonly quotes: StudioReferenceQuotePort;
 readonly catalog?: ProviderCatalog;
 readonly holdOf: (provider: string, operationClass: OperationClass) => StudioRouteHold | null;
 readonly standingOf: Readonly<Record<string, StudioProviderStandingNote>>;
}

const rank = (state: StudioCapabilityState): number => STUDIO_CELL_STATES.indexOf(state);
const credentialBlocked = (item: CandidateResult): boolean => item.excluded === undefined || item.excluded.step === 6 || item.excluded.step === 7;

/** "a", "a and b", "a, b and c". */
export function studioWordList(items: readonly string[]): string {
 return items.length <= 1 ? items[0] ?? "" : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}
/** A kind's label inside a sentence: "Shots from a still" reads "shots from a still"; "3D models" stays as it is. */
export function studioKindWords(label: string): string {
 return label.charAt(0).toLowerCase() + label.slice(1);
}

/** Run eligibility with actual reference bounds. Runtime-priced offers have no artificial quote. */
function classSelection(accountId: string, operationClass: OperationClass, catalog: ProviderCatalog, entries: readonly CatalogEntry[], credentials: readonly CredentialState[], commercial: boolean, now: number, references: readonly StudioReferenceQuote[]): readonly CandidateResult[] {
 if (entries.length === 0) return [];
 const candidates = entries.map(({ provider, model }) => ({ provider, model }));
 const selected = selectProvider({
  accountId, candidates,
  rule: { mode: "cheapest_eligible", permitted: candidates, fallback: false, estimates: false },
  requirements: { generatorProhibited: false, capabilities: OPERATION_CLASSES[operationClass].requiredCapabilities, limits: {}, commercialUse: commercial },
  catalog: { kind: "consulted", revision: catalog.revision, entries, nowDate: new Date(now).toISOString().slice(0, 10) }, credentials,
  quotes: references.flatMap((quote, index) => quote.maximumMicroUsd === null ? [] : [{ provider: quote.provider, model: quote.model, ref: `coverage-${index}`, accountId, maximumMicroUsd: quote.maximumMicroUsd, source: "provider_facts" as const, current: true }]),
  maxOperationMicroUsd: Number.MAX_SAFE_INTEGER, budgets: { kind: "not_consulted" },
 });
 if (selected.status === "refused") throw new Error(`provider coverage selection refused: ${selected.detail}`);
 return selected.considered;
}

function classCell(operationClass: OperationClass, state: StudioCapabilityState, text = CELL_TEXT[state], requestDependent = false, short = CELL_SHORT[state], minimumMicroUsd: number | null = null, quoteAtRun = false): StudioClassCapability {
 return { operationClass, label: OPERATION_CLASSES[operationClass].job, state, text, short, requestDependent, minimumMicroUsd, quoteAtRun };
}

/** Units times the rate, divided by the divisor and rounded up as quoteFromRate rounds it. Null when the rate is not a safe positive integer. */
function billedMicros(amountMicroUsd: number, units: number, divisor: number): number | null {
 if (!Number.isSafeInteger(amountMicroUsd) || amountMicroUsd <= 0) return null;
 const rounded = (BigInt(amountMicroUsd) * BigInt(units) + BigInt(divisor) - 1n) / BigInt(divisor);
 return rounded > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(rounded);
}

/** A reference job is a universal minimum only for fixed-price requests, a fixed tariff, or a per-character rate. Speech bills at least one character, since media-jobs requires nonempty text. */
function minimumBound(entry: CatalogEntry, quote: StudioReferenceQuote): number | null {
 if (quote.basis === "tariff") return quote.maximumMicroUsd;
 if (quote.basis !== "catalog_rate" || !("value" in entry.quoteRate)) return null;
 if (entry.meshWhiteRate !== undefined || entry.meshTexturedMultiplier !== undefined) return null;
 const rate = entry.quoteRate.value;
 switch (rate.unit) {
  case "per_request": case "per_output": case "per_image": case "per_model": return quote.maximumMicroUsd;
  case "per_1k_characters": return billedMicros(rate.amountMicroUsd, 1, 1_000);
  default: return null;
 }
}

/** The key's stamp in the words the provider's own page uses for it. */
function keyStamp(standing: StudioCredentialStanding, routed: boolean): StudioCapabilityRow["key"] {
 if (!routed) return { stamp: "Takes no key", status: null };
 if (standing.state === "failing") return { stamp: "Not working", status: "failed" };
 if (standing.state !== "active") return { stamp: "Not saved", status: "pending" };
 if (standing.probe === "ok") return { stamp: "Working", status: "passed" };
 if (standing.probe === "unreachable") return { stamp: "Not checked", status: "held" };
 return { stamp: "Saved", status: "pending" };
}

/** The matrix uses the same catalog, request-shape and selector eligibility as readiness, before price and caps. */
export async function studioCapabilityMatrix(db: StateDatabase, accountId: string, options: StudioCoverageOptions): Promise<StudioCapabilityMatrix> {
 const catalog = options.catalog ?? loadProviderCatalog();
 const providers = Object.keys(PROVIDER_RECORDS);
 const standings = await studioCredentialStandings(db, accountId, providers);
 const credentials = selectionCredentials(standings);
 const standingByProvider = new Map(standings.map((standing) => [standing.provider, standing]));
 const byClass = new Map<OperationClass, { readonly all: readonly CatalogEntry[]; readonly allowed: readonly CatalogEntry[]; readonly quotes: readonly StudioReferenceQuote[]; readonly requested: readonly CandidateResult[]; readonly nonCommercial: readonly CandidateResult[] }>();
 for (const kind of STUDIO_KINDS) for (const operationClass of kind.classes) {
  const all = catalog.forClass(operationClass);
  const allowed = all.filter((entry) => {
   if (studioRouteFor(entry.provider, operationClass) === null) return false;
   const shape = studioRequestShape(entry);
   return shape.usable || shape.reason === "depends_on_request";
  });
  const quotes = await studioReferenceQuotesFor({ ...catalog, forClass: () => allowed }, [operationClass], options.quotes);
  const requested = classSelection(accountId, operationClass, catalog, allowed, credentials, options.use === "commercial", options.now, quotes);
  const nonCommercial = options.use === "non_commercial" ? requested : classSelection(accountId, operationClass, catalog, allowed, credentials, false, options.now, quotes);
  byClass.set(operationClass, { all, allowed, quotes, requested, nonCommercial });
 }
 const rows = providers.map((provider): StudioCapabilityRow => {
  const standing: StudioCredentialStanding = standingByProvider.get(provider)!;
  const cells = STUDIO_KINDS.map((kind): StudioCapabilityCell => {
   const offered = kind.classes.some((cls) => byClass.get(cls)!.all.some((entry) => entry.provider === provider));
   const classes = kind.classes.map((cls): StudioClassCapability => {
    if (!offered) return classCell(cls, "not_offered");
    const data = byClass.get(cls)!;
    if (!data.all.some((entry) => entry.provider === provider)) return classCell(cls, "not_capable");
    const note = options.standingOf[provider];
    if (note !== undefined) return classCell(cls, "listed", `${CELL_TEXT.listed} ${note.reason}`);
    const capable = data.nonCommercial.filter((candidate) => candidate.provider === provider && credentialBlocked(candidate));
    if (capable.length === 0) return classCell(cls, "not_capable");
    const dependent = data.allowed.some((entry) => entry.provider === provider && capable.some((candidate) => candidate.model === entry.model) && !studioRequestShape(entry).usable);
    const hold = options.holdOf(provider, cls);
    if (hold !== null) return classCell(cls, "held", `${CELL_TEXT.held}: ${hold.reason}.`, dependent, HOLD_SHORT[hold.kind]);
    const quoteOf = (candidate: CandidateResult) => data.quotes.find((quote) => quote.provider === candidate.provider && quote.model === candidate.model)!;
    const quotable = capable.filter((candidate) => quoteOf(candidate).basis !== "none");
    if (quotable.length === 0) return classCell(cls, "held", "No bound price is confirmed for this work.", dependent, "Held: price unconfirmed");
    const relevant = data.requested.filter((candidate) => candidate.provider === provider && quotable.some((item) => item.model === candidate.model));
    const available = relevant.filter((candidate) => candidate.excluded === undefined || (candidate.excluded.code === "no_quote" && quoteOf(candidate).basis === "vendor_prices_each_request"));
    if (available.length > 0) {
     const minimums = available.map((candidate) => minimumBound(data.allowed.find((entry) => entry.provider === provider && entry.model === candidate.model)!, quoteOf(candidate)));
     const quoteAtRun = minimums.some((minimum) => minimum === null);
     const minimum = quoteAtRun ? null : Math.min(...minimums as number[]);
     if (standing.probe === "unprobed") return classCell(cls, "ready", "Ready. Key not checked.", dependent, "Ready, key not checked", minimum, quoteAtRun);
     if (standing.probe === "unreachable") return classCell(cls, "ready", "Ready. The key test did not get an answer.", dependent, "Ready, its key test did not answer", minimum, quoteAtRun);
     return classCell(cls, "ready", CELL_TEXT.ready, dependent, CELL_SHORT.ready, minimum, quoteAtRun);
    }
    if (relevant.some((candidate) => candidate.excluded?.code === "credential_failing")) return classCell(cls, "key_failing", CELL_TEXT.key_failing, dependent);
    if (relevant.some((candidate) => candidate.excluded?.code === "credential_missing" || candidate.excluded?.code === "credential_revoked")) return classCell(cls, "needs_key", CELL_TEXT.needs_key, dependent);
    const licenceBlocks = relevant.filter((candidate) => (candidate.excluded?.code === "licence_unknown" || candidate.excluded?.code === "licence_prohibited") && quotable.some((item) => item.model === candidate.model));
    if (licenceBlocks.length > 0) return classCell(cls, "non_commercial_only", licenceBlocks.some((candidate) => candidate.excluded?.code === "licence_unknown") ? CELL_TEXT.non_commercial_only : "Non-commercial work only: its terms prohibit commercial use", dependent);
    return classCell(cls, "not_capable");
   });
   const worst = classes.reduce((a, b) => rank(a.state) <= rank(b.state) ? a : b);
   const different = classes.filter((item) => item.state !== worst.state || item.text !== worst.text);
   const requestDependent = classes.some((item) => item.requestDependent);
   return {
    kind: kind.id, state: worst.state, text: worst.text, short: worst.short, noted: worst.state === "ready" && worst.text !== CELL_TEXT.ready,
    detail: different.length === 0 ? null : classes.map((item) => `${item.label}: ${item.text}${item.text.endsWith(".") ? "" : "."}`).join(" "), requestDependent, requestNote: requestDependent ? "The model must be able to represent the request." : null, classes,
   };
  });
  const missing = STUDIO_KINDS.filter((kind) => cells.find((cell) => cell.kind === kind.id)!.state === "not_offered").map((kind) => studioKindWords(kind.label));
  const routed = STUDIO_KEY_PROVIDERS.includes(provider);
  return {
   provider, name: PROVIDER_RECORDS[provider]!.name, path: `/account/providers/${encodeURIComponent(provider)}`, routed, key: keyStamp(standing, routed),
   notOfferedLine: missing.length === 0 ? null : `Does not offer ${studioWordList(missing)}.`, cells,
  };
 });
 const listed = rows.filter((row) => !row.routed).length;
 return {
  use: options.use, useLabel: options.use === "commercial" ? "Commercial work" : "Non-commercial work", requestNote: "Some models depend on the request. The studio checks the request when the work runs.",
  columns: STUDIO_KINDS.map(({ id, label, category }) => ({ id, label, category })), rows,
  // Under the non-commercial view no cell can be held back by commercial terms, so that mark is not explained there.
  legend: LEGEND.filter((item) => options.use === "commercial" || item.state !== "non_commercial_only"),
  legendNote: "A cell is worked out for each kind of job in its column, and the one furthest from ready decides it.",
  listedLine: `${listed} ${listed === 1 ? "provider the studio lists but cannot use yet" : "providers the studio lists but cannot use yet"}`,
 };
}

/** Why the studio cannot make a kind, when no key, credit or cap would change that. */
function cannotReason(best: StudioCapabilityCell): string {
 switch (best.state) {
  case "held": return `The studio cannot make this yet. ${best.text}`;
  case "non_commercial_only": return best.text.endsWith("prohibit commercial use")
   ? "The studio cannot make this yet: its terms prohibit commercial use, so it is for non-commercial work only."
   : "The studio cannot make this yet: its terms are not confirmed for commercial use, so it is for non-commercial work only.";
  case "listed": return "The studio cannot make this yet: only providers it cannot use yet offer it.";
  case "not_offered": return "The studio cannot make this yet: no provider offers it.";
  default: return "The studio cannot make this yet: no model it can use is confirmed to do this the way the studio asks.";
 }
}

/** The best complete provider cell wins for each kind; every class also needs its own making cap. */
export async function studioCoverage(db: StateDatabase, accountId: string, options: StudioCoverageOptions & { readonly matrix?: StudioCapabilityMatrix }): Promise<StudioCoverage> {
 const matrix = options.matrix ?? await studioCapabilityMatrix(db, accountId, options);
 const caps = new Map(await Promise.all(STUDIO_KINDS.flatMap((kind) => kind.classes).map(async (cls) => [cls, await capIn(db, accountId, cls)] as const)));
 const kinds = STUDIO_KINDS.map((kind): StudioCoverageKind => {
  const cells = matrix.rows.map((row) => row.cells.find((cell) => cell.kind === kind.id)!);
  const best = cells.reduce((a, b) => rank(a.state) >= rank(b.state) ? a : b);
  const missingCaps = kind.classes.filter((cls) => caps.get(cls)!.kind === "unset").map((operationClass) => ({ operationClass, label: OPERATION_CLASSES[operationClass].job }));
  const insufficientCaps: { operationClass: OperationClass; label: string; minimumMicroUsd: number }[] = [];
  if (best.state === "ready") {
   const readyCells = cells.filter((cell) => cell.state === "ready");
   let quoteAtRun = false;
   for (const cls of kind.classes) {
    const offers = readyCells.map((cell) => cell.classes.find((item) => item.operationClass === cls)!);
    const cap = caps.get(cls)!;
    if (offers.some((offer) => offer.quoteAtRun)) { quoteAtRun = true; continue; }
    const minimum = Math.min(...offers.map((offer) => offer.minimumMicroUsd!));
    if (cap.kind === "set" && cap.maxOperationMicroUsd < minimum) insufficientCaps.push({ operationClass: cls, label: OPERATION_CLASSES[cls].job, minimumMicroUsd: minimum });
   }
   const first = insufficientCaps[0];
   if (first !== undefined) return { id: kind.id, label: kind.label, state: best.state, ready: false, fixable: true, reason: `The making cap for ${first.label} must be at least ${studioExactMoney(first.minimumMicroUsd)}.`, path: "/account/limits", linkText: "Set the making cap", missingCaps, insufficientCaps };
   if (missingCaps.length > 0) return { id: kind.id, label: kind.label, state: best.state, ready: false, fixable: true, reason: "Set the making cap", path: "/account/limits", linkText: "Set the making cap", missingCaps, insufficientCaps };
   return { id: kind.id, label: kind.label, state: best.state, ready: true, fixable: false, reason: quoteAtRun ? "Ready. The making cap is checked when the run is quoted." : "Ready", path: null, linkText: null, missingCaps, insufficientCaps };
  }
  if (best.state === "needs_key" || best.state === "key_failing" || best.state === "out_of_credit") {
   // Name the providers whose key or credit would fix it, as setup lists them.
   const names = matrix.rows.filter((_row, index) => cells[index]!.state === best.state).map((row) => row.name);
   const reason = best.state === "needs_key" ? `Needs your key for ${studioWordList(names)}`
    : best.state === "key_failing" ? `Your ${studioWordList(names)} ${names.length === 1 ? "key was" : "keys were"} refused`
     : best.text;
   return { id: kind.id, label: kind.label, state: best.state, ready: false, fixable: true, reason, path: "/account/setup", linkText: "Set up providers", missingCaps, insufficientCaps };
  }
  return { id: kind.id, label: kind.label, state: best.state, ready: false, fixable: false, reason: cannotReason(best), path: null, linkText: null, missingCaps, insufficientCaps };
 });
 const ready = kinds.filter((kind) => kind.ready).length;
 const addable = kinds.filter((kind) => kind.fixable).map((kind) => studioKindWords(kind.label));
 return {
  headline: `This studio can make ${ready} of ${kinds.length} kinds of work.`, ready, total: kinds.length, kinds,
  setupLine: addable.length === 0 ? null : `You can add ${studioWordList(addable)} in setup.`,
 };
}
