import { loadStudioPack } from "./pack/load.ts";
import type { CatalogEntry, Fact, ModelCapability } from "../../../../core/src/provider-catalog-entry.ts";
import { OPERATION_CLASSES, type OperationClass } from "../../../../core/src/operation-classes.ts";
import { categoryOfClass, type StudioCategoryId } from "../../../../core/src/provider-records.ts";
import { studioRouteFor } from "../../../../core/src/provider-endpoints.ts";
import { selectProvider, type CredentialState, type ProviderSelection, type SelectionInput } from "../../../../core/src/provider-selection.ts";
import { hostedCredentialDocumentId } from "../credential-identity.ts";
import type { StateDatabase } from "../production-state.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../provider-catalog.ts";
import { readProviderProbe, probeCredentialState } from "./probe-record.ts";
import { studioClassHold } from "./class-holds.ts";
import { studioDayMonth, studioMoney } from "./stage-view.ts";
import { studioAccountSpend, type StudioAccountSpend } from "./spend.ts";
import { type AffiliateLink } from "../../../../core/src/affiliate-links.ts";
import { probeDestinationOf } from "../../../../core/src/provider-probes.ts";
import { STUDIO_KEY_PROVIDERS } from "../../../../core/src/provider-endpoints.ts";
import { KIE_SHOT_VIDEO_MODEL } from "../../../../core/src/kie-request-shape.ts";

export type { StudioClassReadiness } from "./class-readiness.ts";
export { studioClassReadiness } from "./class-readiness.ts";
import { studioRequestShape } from "./request-shape.ts";
import type { StudioGenerationRequest, StudioMediaRequestDraft } from "./contract.ts";
import { studioListedJobPrice } from "./listed-price.ts";
import { selectionCredentials, studioCredentialStandings } from "./credential-standing.ts";
import type { StudioReferenceQuote, StudioReferenceQuotePort } from "./reference-quote.ts";
import type { StudioRouteHold } from "./route-hold.ts";
import type { StudioUse } from "./provider-use.ts";

export type StudioHoldLookup = (provider: string, operationClass: OperationClass) => StudioRouteHold | null;

/** Read each relevant reference once per view. */
export async function studioReferenceQuotesFor(catalog: ProviderCatalog, classes: readonly OperationClass[], port: StudioReferenceQuotePort): Promise<readonly StudioReferenceQuote[]> {
 return Promise.all(classes.flatMap((cls) => catalog.forClass(cls).map(async (entry) => {
  const quote = await port.quote(entry, cls);
  if (quote.provider !== entry.provider || quote.model !== entry.model || quote.operationClass !== cls) throw new Error("reference quote does not match its offer");
  if (entry.provider === "atlasCloud" && (quote.basis !== "vendor_prices_each_request" || quote.maximumMicroUsd !== null)) throw new Error("Atlas Cloud reference quote cannot be bound");
  if ((quote.basis === "none" || quote.basis === "vendor_prices_each_request") && quote.maximumMicroUsd !== null) throw new Error("unbound reference quote carries a maximum");
  if (quote.basis !== "none" && quote.basis !== "vendor_prices_each_request" && (quote.source === null || !Number.isSafeInteger(quote.maximumMicroUsd) || quote.maximumMicroUsd === null || quote.maximumMicroUsd < 1)) throw new Error("bound reference quote lacks a source or a positive maximum");
  return quote;
 })));
}

export function studioEstimateAmount(entry: CatalogEntry, cls: OperationClass, quote: StudioReferenceQuote): number | null {
 if (quote.basis === "vendor_prices_each_request") return studioListedJobPrice(entry, cls).micros;
 if (quote.basis === "none") return null;
 return quote.maximumMicroUsd;
}

export function studioQuoteBasis(quote: StudioReferenceQuote | undefined): string {
 switch (quote?.basis) {
  case "catalog_rate": return "the provider's sourced rate";
  case "token_rate": return "the provider's sourced token rates";
  case "tariff": return "the installed tariff";
  case "vendor_prices_each_request": return "the listed price";
  default: return "listed prices";
 }
}

/** The catalog tier of a sourced rate the studio does not send. Only KIE's one shot model is proven to send another: its transport sends std or pro, never its 4K tier. */
export function studioUnsentTier(entry: CatalogEntry, cls: OperationClass): string | null {
 const tier = "value" in entry.quoteRate ? entry.quoteRate.value.tier : null;
 return tier !== null && entry.provider === "kie" && entry.model === KIE_SHOT_VIDEO_MODEL && cls === "shot-video" && /^4k(?:-|$)/i.test(tier) ? tier : null;
}
/** The words that make a bound amount an admission ceiling. Empty when the amount is unbound or the offer's rate is sent as priced. Every view that shows a bound amount uses it. */
export function studioCeilingCaveat(entry: CatalogEntry, cls: OperationClass, quote: StudioReferenceQuote | undefined): string {
 const tier = studioUnsentTier(entry, cls);
 if (tier === null || quote === undefined || quote.maximumMicroUsd === null) return "";
 return ` The sourced rate is for the ${tier} tier. The studio sends a different tier, so this amount is an admission ceiling.`;
}

function selectionQuoteFor(quotes: readonly StudioReferenceQuote[] | undefined, provider: string, model: string, cls: OperationClass): StudioReferenceQuote | undefined {
 return quotes?.find((quote) => quote.provider === provider && quote.model === model && quote.operationClass === cls);
}


export interface StudioClassStanding {
 readonly operationClass: OperationClass;
 readonly eligibility: ProviderSelection;
 readonly selection: ProviderSelection | null;
}

/** Use the admission selector for eligibility and reference-price ordering. */
export function studioEstimateSelection(
 catalog: ProviderCatalog,
 credentials: readonly CredentialState[],
 classes: readonly OperationClass[],
 commercial: boolean,
 nowDate: string,
 options: { readonly pin?: { readonly identity: string } | { readonly provider: string; readonly model: string }; readonly draft?: StudioMediaRequestDraft | StudioGenerationRequest | "any" | null; readonly referenceQuotes?: readonly StudioReferenceQuote[]; readonly holdOf?: StudioHoldLookup } = {},
): readonly StudioClassStanding[] {
 return classes.map((operationClass) => {
  const entries = catalog.forClass(operationClass);
  const candidates = entries.map(({ provider, model }) => ({ provider, model }));
  const permitted = entries.filter((entry) => {
   const hold = options.holdOf?.(entry.provider, operationClass);
   if (studioRouteFor(entry.provider, operationClass) === null || studioClassHold(operationClass) !== null || hold?.kind === "mesh_delivery" || hold?.kind === "deferred") return false;
   const shape = studioRequestShape(entry, options.draft === "any" ? undefined : options.draft);
   return shape.usable || (options.draft === "any" && shape.reason === "depends_on_request");
  }).map(({ provider, model }) => ({ provider, model }));
  const base: SelectionInput = {
   accountId: "listed-prices", candidates,
   rule: { mode: options.pin === undefined ? "cheapest_eligible" : "pinned", permitted, fallback: options.referenceQuotes !== undefined, estimates: false, ...(options.pin === undefined ? {} : { pin: options.pin }) },
   requirements: { generatorProhibited: false, capabilities: OPERATION_CLASSES[operationClass].requiredCapabilities, limits: {}, commercialUse: commercial },
   catalog: { kind: "consulted", revision: catalog.revision, entries, nowDate }, credentials,
   quotes: candidates.map((candidate, index) => ({ ...candidate, ref: `eligibility-${index}`, accountId: "listed-prices", maximumMicroUsd: 1, source: "provider_facts", current: true })),
   maxOperationMicroUsd: Number.MAX_SAFE_INTEGER, budgets: { kind: "not_consulted" },
  };
  const eligibility = selectProvider(base);
  if (eligibility.status === "refused") return { operationClass, eligibility, selection: null };
  const eligible = eligibility.considered.filter((item) => item.excluded === undefined);
  if (!OPERATION_CLASSES[operationClass].routedByPrice && options.pin === undefined) return { operationClass, eligibility, selection: null };
  if (options.referenceQuotes === undefined) {
   const offers = eligible.map((item) => ({ item, price: studioListedJobPrice(entries.find((entry) => entry.provider === item.provider && entry.model === item.model)!, operationClass) }));
   if (offers.length === 0 || offers.some(({ price }) => !price.comparable || price.micros === null || price.micros >= Number.MAX_SAFE_INTEGER)) return { operationClass, eligibility, selection: null };
   const quotes: SelectionInput["quotes"] = offers.map(({ item, price }, index) => ({ provider: item.provider, model: item.model, ref: `listed-${index}`, accountId: "listed-prices", maximumMicroUsd: price.micros! + 1, source: "provider_facts", current: true }));
   return { operationClass, eligibility, selection: selectProvider({ ...base, quotes }) };
  }
  const quotes: SelectionInput["quotes"] = entries.flatMap((entry, index) => {
   const quote = selectionQuoteFor(options.referenceQuotes, entry.provider, entry.model, operationClass);
   const amount = quote === undefined ? null : studioEstimateAmount(entry, operationClass, quote);
   return amount === null || !Number.isSafeInteger(amount) || amount < 0 ? [] : [{ provider: entry.provider, model: entry.model, ref: `reference-${index}`, accountId: "listed-prices", maximumMicroUsd: Math.max(1, amount), source: "provider_facts" as const, current: true }];
  });
  return { operationClass, eligibility, selection: selectProvider({ ...base, quotes }) };
 });
}

export interface StudioModelOffer {
 readonly provider: string;
 readonly providerName: string;
 readonly model: string;
 readonly path: string;
 readonly listed: string;
 readonly referenceMicros: number | null;
 readonly reference: string;
 readonly commercial: string;
 readonly key: string;
 readonly studio: string;
 readonly current: boolean;
}

export interface StudioJobStanding { readonly operationClass: OperationClass; readonly job: string; readonly stamp: "passed" | "pending" | "held"; readonly line: string }
export interface StudioModelRow {
 readonly provider: string; readonly providerName: string; readonly model: string; readonly name: string;
 readonly path: string;
 readonly category: StudioCategoryId; readonly status: string; readonly statusStamp: "passed" | "held" | "pending" | "stale";
 readonly facts: readonly { readonly phrase: string; readonly value: "Yes" | "No" | "Not confirmed" }[];
 readonly listed: string; readonly referenceMicros: number | null;
 readonly commercial: "Allowed" | "Not cleared" | "Not allowed";
 readonly standing: readonly StudioJobStanding[];
 readonly language: null | { readonly formats: string; readonly context: string; readonly longestAnswer: string };
 readonly alsoOfferedBy: readonly { readonly provider: string; readonly providerName: string }[];
 readonly alsoOfferedByLine: string | null;
}

export interface StudioKeyState {
 readonly routed: boolean; readonly stamp: "Working" | "Not working" | "Not checked" | "Saved" | "Not saved" | null;
 readonly label: string; readonly savedNotice: string | null; readonly removedNotice: string | null; readonly stampStatus: "passed" | "failed" | "held" | "pending" | null;
 readonly line: string; readonly testable: boolean; readonly testNotice: string | null; readonly revision: number | null; readonly savedAt: string | null; readonly checkedAt: string | null;
}
export interface StudioProvidersView {
 readonly spend: StudioAccountSpend;
 readonly categories: readonly { readonly id: StudioCategoryId; readonly label: string }[];
 readonly category: { readonly id: StudioCategoryId; readonly label: string; readonly sentence: string; readonly referenceJob: string };
 readonly picks: readonly string[]; readonly comparison: string;
 readonly pickLines: readonly { readonly line: string; readonly links: readonly { readonly text: string; readonly path: string }[] }[];
 readonly providers: readonly { readonly id: string; readonly name: string; readonly path: string; readonly summary: string; readonly key: StudioKeyState; readonly use: string; readonly sources: readonly string[]; readonly sourceLinks: readonly { readonly line: string; readonly href: string }[] }[];
}
export interface StudioProviderPageView {
 readonly id: string; readonly name: string; readonly summary: string; readonly key: StudioKeyState;
 readonly signUp: null | { readonly href: string; readonly referral: boolean; readonly disclosure: string | null; readonly attribution: string | null; readonly question: string; readonly text: string };
 readonly training: null | { readonly line: string; readonly source: string; readonly sourceHref: string | null };
 readonly spend: { readonly monthMicros: number; readonly reservedMicros: number; readonly month: string; readonly reserved: string; readonly monthLabel: string };
 readonly categories: readonly { readonly id: StudioCategoryId; readonly label: string; readonly models: readonly StudioModelRow[] }[];
 readonly sources: readonly string[];
 readonly sourceLinks: readonly { readonly line: string; readonly href: string }[];
}
export interface StudioProviderPageOptions {
 readonly catalog?: ProviderCatalog; readonly now?: number; readonly commercial?: boolean; readonly timeZone?: string;
 readonly operationClass?: OperationClass; readonly draft?: StudioMediaRequestDraft | StudioGenerationRequest | "any" | null;
 readonly pin?: { readonly identity: string } | { readonly provider: string; readonly model: string };
 readonly affiliates?: Readonly<Record<string, AffiliateLink | null>>;
 readonly use?: StudioUse; readonly quotes?: StudioReferenceQuotePort; readonly holdOf?: StudioHoldLookup;
 /** Reference facts shared across the rows of one view. */
 readonly referenceQuotes?: readonly StudioReferenceQuote[];
}

export interface StudioModelPageView {
 readonly provider: string;
 readonly model: string;
 readonly name: string;
 readonly category: StudioCategoryId;
 readonly lead: string;
 readonly leadLinks: readonly { readonly text: string; readonly path: string }[];
 readonly row: StudioModelRow; readonly neverLine: string | null;
 readonly limits: readonly (readonly [string, string])[]; readonly price: string; readonly commercialLine: string;
 readonly jobs: readonly StudioJobStanding[]; readonly comparison: string; readonly sources: readonly string[];
 readonly sourceLinks: readonly { readonly line: string; readonly href: string }[];
 readonly offeredBy: null | { readonly lead: string; readonly rows: readonly StudioModelOffer[] };
}

function listedRate(entry: CatalogEntry): string {
 if (!("value" in entry.listPrice)) return "Not listed";
 const { amountMicroUsd, outputAmountMicroUsd, unit } = entry.listPrice.value;
 const print = (amount: number) => {
  const dollars = Math.floor(amount / 1_000_000);
  const fraction = String(amount % 1_000_000).padStart(6, "0").replace(/0+$/, "").padEnd(2, "0");
  return `$${dollars}.${fraction}`;
 };
 const unitWords: Record<typeof unit, string> = {
  per_second_output: "a second", per_minute_output: "a minute", per_image: "an image",
  per_megapixel: "a megapixel", per_request: "a request", per_output: "an output", per_model: "a model",
  per_1k_characters: "for 1,000 characters", per_million_input_tokens: "per million tokens in",
  per_million_output_tokens: "per million tokens out", unstated: "",
 };
 if (unit === "unstated") return "Its listed price cannot be compared: the record does not say what the price is for.";
 return `${print(amountMicroUsd)} ${unitWords[unit]}${unit === "per_million_input_tokens" && outputAmountMicroUsd !== undefined ? `, ${print(outputAmountMicroUsd)} out` : ""}`;
}

const PROTOCOL_WORDS = new Map<string, string>([
 ["openai.chat.completions", "OpenAI Chat Completions"],
 ["/chat/completions", "OpenAI Chat Completions"],
 ["v1/chat/completions", "OpenAI Chat Completions"],
 ["gemini.generate", "Google Gemini"],
 ["v1/responses", "OpenAI Responses"],
 ["v1/batch", "OpenAI Batch"],
]);

function tokenLimit(fact: Fact<number> | undefined): string {
 return fact !== undefined && "value" in fact ? `${fact.value.toLocaleString("en-US")} tokens` : "Not confirmed";
}

function languageSummary(entry: CatalogEntry): NonNullable<StudioModelRow["language"]> {
 const language = entry.language;
 const protocols = language?.protocols;
 return {
  formats: protocols !== undefined && "value" in protocols
   ? [...new Set(protocols.value.map((protocol) => PROTOCOL_WORDS.get(protocol) ?? protocol))].join(", ")
   : "Not confirmed",
  context: tokenLimit(language?.contextTokens),
  longestAnswer: tokenLimit(language?.outputTokens),
 };
}

/** Project sourced limits for the category without inferring missing facts. */
export function studioModelLimits(entry: CatalogEntry, category: StudioCategoryId): readonly (readonly [string, string])[] {
 const limits = entry.limits;
 if (category === "language") {
  const summary = languageSummary(entry);
  return [
   ["Request formats", summary.formats],
   ["Context", summary.context],
   ["Longest input", tokenLimit(entry.language?.inputTokens)],
   ["Longest answer", summary.longestAnswer],
   ["Largest file", entry.language !== undefined && "value" in limits.inputBytes ? `${limits.inputBytes.value} bytes` : "Not confirmed"],
  ];
 }
 const duration = "value" in limits.durationSeconds ? `${limits.durationSeconds.value.min} to ${limits.durationSeconds.value.max} seconds` : "Not confirmed";
 return [[category === "video" ? "Shot length" : "Length", duration],
 ["Shapes", "value" in limits.aspectRatios ? limits.aspectRatios.value.join(", ") : "Not confirmed"],
 ["Sizes", "value" in limits.resolutions ? limits.resolutions.value.map((size) => `${size.width} by ${size.height}`).join(", ") : "Not confirmed"],
 ["Largest input", "value" in limits.inputBytes ? `${limits.inputBytes.value} bytes` : "Not confirmed"],
 ["Longest prompt", "value" in limits.promptChars ? `${limits.promptChars.value} characters` : "Not confirmed"]];
}

async function credentialsFor(db: StateDatabase, accountId: string, providers: readonly string[]): Promise<CredentialState[]> {
 return selectionCredentials(await studioCredentialStandings(db, accountId, providers));
}

const CAPABILITY_WORDS: Readonly<Record<ModelCapability, string>> = {
 startFrame: "start from an approved still", endFrame: "end on a chosen still", imageToVideo: "turn a still into a shot",
 textToVideo: "make video from words alone", videoEdit: "change a shot by a short note", imageEdit: "change a still by a short note",
 imageTo3d: "build a 3D model from pictures", textTo3d: "build a 3D model from words alone", referenceImage: "follow reference pictures",
 referenceVideo: "follow a reference video", nativeAudio: "make sound with the picture", lipSync: "move lips to a voice",
 seedControl: "take a seed", deterministic: "give the same result every time", readsImages: "look at pictures",
 readsVideo: "watch video", readsAudio: "listen to sound", structuredOutput: "answer in a form the studio can check",
};
const CAPABILITY_LABELS: Readonly<Record<ModelCapability, string>> = {
 startFrame: "Starts from an approved still", endFrame: "Ends on a chosen still", imageToVideo: "Turns a still into a shot",
 textToVideo: "Makes video from words alone. The studio never uses this.", videoEdit: "Changes a shot by a short note",
 imageEdit: "Changes a still by a short note", imageTo3d: "Builds a 3D model from pictures",
 textTo3d: "Builds a 3D model from words alone. The studio never uses this.", referenceImage: "Follows reference pictures",
 referenceVideo: "Follows a reference video", nativeAudio: "Makes sound with the picture", lipSync: "Moves lips to a voice",
 seedControl: "Takes a seed, so a result can be made again", deterministic: "Gives the same result every time",
 readsImages: "Looks at pictures", readsVideo: "Watches video", readsAudio: "Listens to sound", structuredOutput: "Answers in a form the studio can check",
};

const providerName = (id: string): string => loadStudioPack().code.providerData.records[id]?.name ?? id;
const identityOf = (entry: CatalogEntry): string | null => "value" in entry.identity ? entry.identity.value.id : null;
const commercialOf = (entry: CatalogEntry): StudioModelRow["commercial"] =>
 "value" in entry.licence.commercialUse ? entry.licence.commercialUse.value === "allowed" ? "Allowed" : "Not allowed" : "Not cleared";
function comparisonLine(category: StudioCategoryId): string {
 const reference = loadStudioPack().code.providerData.categories.find((item) => item.id === category)?.referenceWords;
 return reference === undefined ? "No reference job is configured." : `The studio picks from the prices quoted when the work runs. Listed prices are compared on ${reference}.`;
}
function commercialLine(entry: CatalogEntry): string {
 const fact = entry.licence.commercialUse;
 if (!("value" in fact)) return "Not cleared. Its terms do not say.";
 if (fact.value === "prohibited") return "Not allowed. Its terms forbid it.";
 if (fact.source.basis === "owner_accepted_terms_silent") return `Allowed. You accepted ${providerName(entry.provider)}'s terms for commercial work on ${studioDayMonth(fact.source.observedAt, "UTC")}; the terms themselves do not say.`;
 return `Allowed. ${providerName(entry.provider)}'s terms allow it.`;
}
function sourceDetails(entries: readonly CatalogEntry[], timeZone: string): { sources: string[]; sourceLinks: { line: string; href: string }[] } {
 const lines = new Set<string>();
 const links = new Map<string, { line: string; href: string }>();
 for (const entry of entries) {
  const facts = [
   { what: "Identity", fact: entry.identity }, { what: "Listed price", fact: entry.listPrice },
   { what: "Commercial work", fact: entry.licence.commercialUse }, { what: "What it does with your work", fact: entry.licence.inputTraining },
   { what: "Retirement", fact: entry.deprecation },
   ...Object.values(entry.capabilities).map((fact) => ({ what: "Capabilities", fact })),
   ...Object.values(entry.limits).map((fact) => ({ what: "Limits", fact })),
   ...(entry.language === undefined ? [] : [
    { what: "Request formats", fact: entry.language.protocols },
    { what: "Capabilities", fact: entry.language.inputModalities },
    { what: "Capabilities", fact: entry.language.outputModalities },
    { what: "Limits", fact: entry.language.contextTokens },
    { what: "Limits", fact: entry.language.inputTokens },
    { what: "Limits", fact: entry.language.outputTokens },
    { what: "Listed price", fact: entry.language.rateCard },
    { what: "Listed price", fact: entry.language.actualRateCard },
   ]),
  ];
  for (const { what, fact } of facts) if (fact !== undefined && "source" in fact) {
   const source = fact.source;
   const listing = source.kind === "provider_api" && source.url !== undefined && /\/api\/(?:v1\/|ai\/)?models(?:\?|$)/.test(source.url);
   const name = source.title ?? (listing ? "provider listing" : source.url ?? source.decision ?? (source.kind === "price_index" ? "price index" : providerName(entry.provider)));
   const line = `${what}: ${name}, read ${studioDayMonth(source.observedAt, timeZone)}.`;
   lines.add(line);
   if (source.url !== undefined) links.set(`${line}\0${source.url}`, { line, href: source.url });
  }
 }
 return { sources: [...lines], sourceLinks: [...links.values()] };
}
function jobStanding(entry: CatalogEntry, standing: StudioClassStanding, catalog: ProviderCatalog, options: StudioProviderPageOptions = {}): StudioJobStanding {
 const cls = standing.operationClass;
 const job = OPERATION_CLASSES[cls].job;
 const considered = standing.eligibility.status === "refused" ? undefined : standing.eligibility.considered.find((item) => item.provider === entry.provider && item.model === entry.model);
 const exclusion = considered?.excluded;
 let line: string;
 let stamp: StudioJobStanding["stamp"] = "pending";
 if (studioClassHold(cls) !== null || studioRouteFor(entry.provider, cls) === null) line = "Not picked: the studio cannot use it yet.";
 else if (exclusion?.code === "credential_missing" || exclusion?.code === "credential_revoked") line = `Not picked: your ${providerName(entry.provider)} key is not saved.`;
 else if (exclusion?.code === "credential_failing") { stamp = "held"; line = `Not picked: your ${providerName(entry.provider)} key is not working.`; }
 else if (exclusion?.code === "removal_date_passed") line = "Not picked: retired.";
 else if (exclusion?.code === "licence_unknown" || exclusion?.code === "licence_prohibited") line = "Not picked for commercial work: its terms do not say it may be used.";
 else if (exclusion?.code === "capability_missing" || exclusion?.code === "capability_unknown") {
  const missing = OPERATION_CLASSES[cls].requiredCapabilities.find((cap) => !("value" in entry.capabilities[cap]) || entry.capabilities[cap].value === false);
  const phrase = missing === undefined ? "do this work" : CAPABILITY_WORDS[missing];
  line = exclusion.code === "capability_missing" ? `Not picked: it cannot ${phrase}.` : `Not picked: it is not confirmed that it can ${phrase}.`;
 } else if (exclusion !== undefined) line = "Not picked: the studio cannot use it yet.";
 else if (options.referenceQuotes !== undefined && standing.selection?.status !== "refused" && standing.selection?.considered.find((candidate) => candidate.provider === entry.provider && candidate.model === entry.model)?.excluded?.code === "no_quote") line = "Not picked: no comparable reference price is known.";
 else if (cls === "gate-instrument" && standing.selection === null) line = "Checks that hold a decision keep the model their controls were confirmed on. The studio does not swap it for a cheaper one.";
 else if (standing.selection?.status !== "selected") line = studioListedJobPrice(entry, cls).comparable
  ? "The studio picks from the prices quoted when the work runs." : "Its listed price cannot be compared.";
 else {
  const chosen = standing.selection.chosen;
  const chosenName = catalog.entry(chosen.provider, chosen.model)?.name ?? chosen.model;
  const chosenRow = standing.selection.considered.find((item) => item.provider === chosen.provider && item.model === chosen.model);
  if (chosen.provider === entry.provider && chosen.model === entry.model) {
   const quote = selectionQuoteFor(options.referenceQuotes, entry.provider, entry.model, cls);
   const hold = options.holdOf?.(entry.provider, cls);
   stamp = hold?.kind === "result_route_unverified" ? "held" : "passed";
   line = options.referenceQuotes === undefined ? `Picked first for ${job}: the lowest listed price among the models that can do it.` : `Picked first for ${job} using ${studioQuoteBasis(quote)}.${hold?.kind === "result_route_unverified" ? ` The studio holds this route: ${hold.reason}.` : ""}`;
  }
  else {
   const other = standing.selection.considered.find((item) => item.provider === entry.provider && item.model === entry.model);
   const tied = other?.quote?.maximumMicroUsd === chosen.quote.maximumMicroUsd;
   const quote = selectionQuoteFor(options.referenceQuotes, chosen.provider, chosen.model, cls);
   line = options.referenceQuotes !== undefined ? `Not picked: ${chosenName} on ${providerName(chosen.provider)} comes first using ${studioQuoteBasis(quote)}.`
    : tied && chosenRow?.tieBrokenBy ? `Not picked: ${chosenName} on ${providerName(chosen.provider)} lists the same and can also ${CAPABILITY_WORDS[chosenRow.tieBrokenBy]}.`
     : tied ? `Not picked: ${chosenName} on ${providerName(chosen.provider)} lists the same and comes first.`
      : `Not picked: ${chosenName} on ${providerName(chosen.provider)} lists less.`;
  }
 }
 return { operationClass: cls, job, stamp, line };
}
function alsoOfferedByLineOf(names: readonly string[]): string | null {
 if (names.length === 0) return null;
 if (names.length === 1) return `Also offered by ${names[0]}`;
 return `Also offered by ${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function modelRow(entry: CatalogEntry, catalog: ProviderCatalog, credentials: readonly CredentialState[], options: StudioProviderPageOptions): StudioModelRow {
 const cls = options.operationClass && entry.operationClasses.includes(options.operationClass) ? options.operationClass : entry.operationClasses[0]!;
 const category = categoryOfClass(cls);
 const categoryRecord = loadStudioPack().code.providerData.categories.find((item) => item.id === category);
 const stands = studioEstimateSelection(catalog, credentials, entry.operationClasses, options.use === undefined ? options.commercial ?? true : options.use === "commercial", new Date(options.now ?? Date.now()).toISOString().slice(0, 10), options);
 const routed = entry.operationClasses.some((item) => {
  const hold = options.holdOf?.(entry.provider, item);
  return studioRouteFor(entry.provider, item) !== null && studioClassHold(item) === null && hold?.kind !== "deferred" && hold?.kind !== "mesh_delivery";
 });
 const capable = entry.operationClasses.some((item) => OPERATION_CLASSES[item].requiredCapabilities.every((cap) => "value" in entry.capabilities[cap] && entry.capabilities[cap].value));
 const retired = "value" in entry.deprecation && entry.deprecation.value.status === "removed";
 const hold = options.holdOf?.(entry.provider, cls);
 let status = retired ? "Retired." : !routed ? "Listed. The studio cannot use it yet." : !capable ? "Listed. What it can do is not confirmed." : hold?.kind === "result_route_unverified" ? `The studio holds this route: ${hold.reason}.` : commercialOf(entry) !== "Allowed" ? "The studio uses this for work marked non-commercial only." : "The studio uses this.";
 const statusStamp = retired ? "stale" : !routed || !capable ? "pending" : hold?.kind === "result_route_unverified" || commercialOf(entry) !== "Allowed" ? "held" : "passed";
 if ("value" in entry.deprecation && entry.deprecation.value.status === "deprecated" && entry.deprecation.value.date !== undefined) status += ` Retiring on ${studioDayMonth(entry.deprecation.value.date, options.timeZone ?? "UTC")}.`;
 const identity = identityOf(entry);
 const alsoOfferedBy = identity === null ? [] : catalog.entries.filter((other) => identityOf(other) === identity && other.provider !== entry.provider).map((other) => ({ provider: other.provider, providerName: providerName(other.provider) }));
 return {
  provider: entry.provider, providerName: providerName(entry.provider), model: entry.model, name: entry.name, path: `/account/providers/${encodeURIComponent(entry.provider)}/models/${encodeURIComponent(entry.model)}`, category, status, statusStamp,
  facts: (categoryRecord?.facts ?? []).map((cap) => ({ phrase: CAPABILITY_LABELS[cap], value: !("value" in entry.capabilities[cap]) ? "Not confirmed" : entry.capabilities[cap].value ? "Yes" : "No" })),
  listed: listedRate(entry), referenceMicros: studioListedJobPrice(entry, cls).micros, commercial: commercialOf(entry),
  standing: stands.map((stand) => jobStanding(entry, stand, catalog, options)),
  language: category === "language" ? languageSummary(entry) : null,
  alsoOfferedBy, alsoOfferedByLine: alsoOfferedByLineOf(alsoOfferedBy.map((item) => item.providerName))
 };
}

/** One model identity, with each offering compared on the same class and reference job. */
export async function studioModelPageView(
 db: StateDatabase, accountId: string, provider: string, model: string,
 options: StudioProviderPageOptions = {},
): Promise<StudioModelPageView | null> {
 options = { ...options, draft: options.draft ?? "any" };
 const catalog = options.catalog ?? loadProviderCatalog();
 const entry = catalog.entry(provider, model);
 if (entry === undefined) return null;
 const operationClass = options.operationClass ?? entry.operationClasses[0];
 if (operationClass === undefined || !entry.operationClasses.includes(operationClass)) return null;
 const categoryId = categoryOfClass(operationClass);
 const category = loadStudioPack().code.providerData.categories.find((item) => item.id === categoryId);
 if (category === undefined) return null;
 const identity = identityOf(entry);
 const offers = identity === null ? [entry] : catalog.entries.filter((item) => identityOf(item) === identity);
 const credentials = await credentialsFor(db, accountId, offers.map((item) => item.provider));
 const subset: ProviderCatalog = {
  revision: catalog.revision, entries: offers,
  entry: (p, m) => offers.find((item) => item.provider === p && item.model === m),
  forClass: (c) => offers.filter((item) => item.operationClasses.includes(c)),
 };
 if (options.quotes !== undefined) options = { ...options, referenceQuotes: await studioReferenceQuotesFor(catalog, [...new Set(catalog.entries.flatMap((item) => item.operationClasses))], options.quotes) };
 const standing = studioEstimateSelection(subset, credentials, [operationClass], options.use === undefined ? options.commercial ?? true : options.use === "commercial",
  new Date(options.now ?? Date.now()).toISOString().slice(0, 10), options)[0]!;
 const selection = standing.selection;
 const chosen = selection?.status === "selected" ? selection.chosen : null;
 const selectedResult = selection?.status === "selected" ? selection.considered.find((item) =>
  item.provider === selection.chosen.provider && item.model === selection.chosen.model) : undefined;
 const providerName = (id: string) => loadStudioPack().code.providerData.records[id]?.name ?? id;
 const rows = offers.map((item): StudioModelOffer => {
  const key = credentials.find((state) => state.provider === item.provider)?.state ?? "missing";
  const eligible = standing.eligibility.status === "refused" ? undefined : standing.eligibility.considered.find((candidate) => candidate.provider === item.provider && candidate.model === item.model);
  let studio: string;
  if (!item.operationClasses.includes(operationClass) || studioClassHold(operationClass) !== null || studioRouteFor(item.provider, operationClass) === null) studio = "Not picked: the studio cannot use it yet.";
  else if (eligible?.excluded?.code === "credential_missing" || eligible?.excluded?.code === "credential_revoked") studio = `Not picked: your ${providerName(item.provider)} key is not saved.`;
  else if (eligible?.excluded?.code === "credential_failing") studio = `Not picked: your ${providerName(item.provider)} key is not working.`;
  else if (eligible?.excluded?.code === "removal_date_passed") studio = "Not picked: retired.";
  else if (eligible?.excluded?.code === "licence_unknown" || eligible?.excluded?.code === "licence_prohibited") studio = "Not picked for commercial work: its terms do not say it may be used.";
  else if (eligible?.excluded !== undefined) studio = jobStanding(item, standing, subset, options).line;
  else if (options.referenceQuotes !== undefined && selection?.status !== "refused" && selection?.considered.find((candidate) => candidate.provider === item.provider && candidate.model === item.model)?.excluded?.code === "no_quote") studio = "Not picked: no comparable reference price is known.";
  else if (chosen === null && !OPERATION_CLASSES[operationClass].routedByPrice) studio = "Checks that hold a decision keep the model their controls were confirmed on. The studio does not swap it for a cheaper one.";
  else if (chosen === null) studio = studioListedJobPrice(item, operationClass).comparable
   ? "The studio picks from the prices quoted when the work runs." : "Its listed price cannot be compared.";
  else if (chosen.provider === item.provider && chosen.model === item.model) {
   const tied = selection?.status === "selected" && selection.considered.some((candidate) => candidate.excluded === undefined &&
    (candidate.provider !== item.provider || candidate.model !== item.model) && candidate.quote?.maximumMicroUsd === chosen.quote.maximumMicroUsd);
   const pickedQuote = selectionQuoteFor(options.referenceQuotes, item.provider, item.model, operationClass);
   const hold = options.holdOf?.(item.provider, operationClass);
   studio = options.referenceQuotes !== undefined ? `Uses this one based on ${studioQuoteBasis(pickedQuote)}.${hold?.kind === "result_route_unverified" ? ` The studio holds this route: ${hold.reason}.` : ""}`
    : selectedResult?.tieBrokenBy ? `Uses this one: it lists the same and can also ${CAPABILITY_WORDS[selectedResult.tieBrokenBy]}.`
     : tied ? "Uses this one: it lists the same and comes first." : "Uses this one: it lists least for this model.";
  } else {
   const chosenEntry = offers.find((candidate) => candidate.provider === chosen.provider && candidate.model === chosen.model)!;
   const samePrice = studioListedJobPrice(item, operationClass).micros === studioListedJobPrice(chosenEntry, operationClass).micros;
   const pickedQuote = selectionQuoteFor(options.referenceQuotes, chosen.provider, chosen.model, operationClass);
   studio = options.referenceQuotes !== undefined ? `Not used: ${providerName(chosen.provider)} comes first based on ${studioQuoteBasis(pickedQuote)}.`
    : samePrice ? selectedResult?.tieBrokenBy ? `Not used: ${providerName(chosen.provider)} lists the same and can also ${CAPABILITY_WORDS[selectedResult.tieBrokenBy]}.` : `Not used: ${providerName(chosen.provider)} lists the same and comes first.` : `Not used: ${providerName(chosen.provider)} lists less for the same model.`;
  }
  const commercial = "value" in item.licence.commercialUse ? item.licence.commercialUse.value === "allowed" ? "Allowed" : "Not allowed" : "Not cleared";
  const referenceMicros = studioListedJobPrice(item, operationClass).micros;
  return {
   provider: item.provider, providerName: providerName(item.provider), model: item.model, path: `/account/providers/${encodeURIComponent(item.provider)}/models/${encodeURIComponent(item.model)}`, listed: listedRate(item),
   referenceMicros, reference: referenceMicros === null ? "Not comparable" : studioMoney(referenceMicros),
   commercial, key: key === "active" ? "Saved" : key === "failing" ? "Not working" : "Not saved", studio,
   current: item.provider === provider && item.model === model
  };
 });
 const categoryWord = categoryId === "3d" ? "3D" : category.label.toLowerCase();
 const allCredentials = await credentialsFor(db, accountId, catalog.entries.map((item) => item.provider));
 const row = modelRow(entry, catalog, allCredentials, options);
 const source = entry.listPrice;
 const amount = studioListedJobPrice(entry, operationClass).micros;
 const price = !("value" in source) ? "No listed price. The studio compares it on the price quoted when the work runs."
  : source.value.unit === "unstated" ? "Its listed price cannot be compared: the record does not say what the price is for."
   : `${listedRate(entry)}, listed ${studioDayMonth(source.source.observedAt, options.timeZone ?? "UTC")}. ${category.referenceWords[0]?.toUpperCase()}${category.referenceWords.slice(1)}: ${amount === null ? "Not comparable" : studioMoney(amount)}.`;
 return {
  provider, model, name: entry.name, category: categoryId, lead: `A ${categoryWord} model on ${providerName(provider)}.`,
  leadLinks: [{ text: providerName(provider), path: `/account/providers/${encodeURIComponent(provider)}` }], row,
  neverLine: "value" in entry.capabilities.textToVideo && entry.capabilities.textToVideo.value ? "The studio never makes video from words alone. Every shot starts from a still you approve."
   : "value" in entry.capabilities.textTo3d && entry.capabilities.textTo3d.value ? "The studio never makes a 3D model from words alone. Every 3D model starts from pictures." : null,
  limits: studioModelLimits(entry, categoryId),
  price, commercialLine: commercialLine(entry), jobs: row.standing, comparison: comparisonLine(categoryId), ...sourceDetails([entry], options.timeZone ?? "UTC"),
  offeredBy: offers.length < 2 ? null : { lead: `The same model from every provider that offers it. Listed prices are compared on ${category.referenceWords}.`, rows }
 };
}

async function keyState(db: StateDatabase, accountId: string, provider: string, timeZone: string): Promise<StudioKeyState> {
 const routed = STUDIO_KEY_PROVIDERS.includes(provider);
 if (!routed) return { routed, label: `${providerName(provider)} key`, savedNotice: null, removedNotice: null, stampStatus: null, stamp: null, line: `The studio cannot use ${providerName(provider)}'s models yet, so it does not take a key for it.`, testable: false, testNotice: null, revision: null, savedAt: null, checkedAt: null };
 const testable = probeDestinationOf(provider) !== null;
 const testNotice = testable ? null : `No documented free key test is available for ${providerName(provider)}. The studio checks it the first time it uses it.`;
 const notices = { label: `${providerName(provider)} key`, savedNotice: `${providerName(provider)} key saved.`, removedNotice: `${providerName(provider)} key removed.` };
 const stored = await db.get<{ schema: number; revision: number; state: string; savedAt?: string }>(`providerCredentials/${hostedCredentialDocumentId(accountId, provider)}`);
 if (stored === null || stored.schema !== 1 || stored.state !== "active" || !Number.isSafeInteger(stored.revision) || stored.revision < 1) return { routed, ...notices, stampStatus: "pending", stamp: "Not saved", line: "No key is saved for this provider.", testable, testNotice, revision: null, savedAt: null, checkedAt: null };
 const probe = await readProviderProbe(db, accountId, provider);
 const state = probeCredentialState(probe, stored.revision);
 const savedAt = typeof stored.savedAt === "string" ? studioDayMonth(stored.savedAt, timeZone) : null;
 const checkedAt = state === "unprobed" || probe === null ? null : studioDayMonth(new Date(probe.checkedAt).toISOString(), timeZone);
 const stamp = state === "ok" ? "Working" : state === "failing" ? "Not working" : state === "unreachable" ? "Not checked" : "Saved";
 const stampStatus = state === "ok" ? "passed" : state === "failing" ? "failed" : state === "unreachable" ? "held" : "pending";
 const saved = `Saved at revision ${stored.revision}${savedAt === null ? "" : `, ${savedAt}`}.`;
 const line = state === "ok" ? `${saved} Checked ${checkedAt}: it works.`
  : state === "failing" ? `Checked ${checkedAt}: ${providerName(provider)} refused this key. Save a new one.`
   : state === "unreachable" ? `Checked ${checkedAt}: ${providerName(provider)} did not answer. The key may still work.`
    : `${saved} The studio checks it the first time it uses it.`;
 return { routed, ...notices, stampStatus, stamp, line, testable, testNotice, revision: stored.revision, savedAt, checkedAt };
}

export async function studioProvidersView(db: StateDatabase, accountId: string, category: StudioCategoryId, options: StudioProviderPageOptions = {}): Promise<StudioProvidersView> {
 options = { ...options, draft: options.draft ?? "any" };
 const catalog = options.catalog ?? loadProviderCatalog();
 const selected = loadStudioPack().code.providerData.categories.find((item) => item.id === category);
 if (selected === undefined) return {
  spend: await studioAccountSpend(db, accountId, options.now ?? Date.now(), options.timeZone),
  categories: [],
  category: { id: category, label: category, sentence: "No provider catalog is configured.", referenceJob: "No reference job configured." },
  picks: [], pickLines: [], comparison: "No reference job is configured.", providers: [],
 };
 const entries = catalog.entries.filter((entry) => entry.operationClasses.some((cls) => categoryOfClass(cls) === category));
 const credentials = await credentialsFor(db, accountId, catalog.entries.map((entry) => entry.provider));
 const classes = [...new Set(entries.flatMap((entry) => entry.operationClasses).filter((cls) => categoryOfClass(cls) === category))];
 if (options.quotes !== undefined) options = { ...options, referenceQuotes: await studioReferenceQuotesFor(catalog, classes, options.quotes) };
 const standing = studioEstimateSelection(catalog, credentials, classes, options.use === undefined ? options.commercial ?? true : options.use === "commercial", new Date(options.now ?? Date.now()).toISOString().slice(0, 10), options);
 const picks = standing.map((item) => {
  if (item.operationClass === "gate-instrument" && options.pin === undefined) return "Checks that hold a decision keep the model their controls were confirmed on. The studio does not swap it for a cheaper one.";
  const job = OPERATION_CLASSES[item.operationClass].job;
  const lower = job[0]!.toLowerCase() + job.slice(1);
  if (item.selection?.status === "selected") {
   const chosen = item.selection.chosen;
   const entry = catalog.entry(chosen.provider, chosen.model)!;
   const quote = selectionQuoteFor(options.referenceQuotes, entry.provider, entry.model, item.operationClass);
   const amount = options.referenceQuotes === undefined ? studioListedJobPrice(entry, item.operationClass).micros : quote === undefined ? null : studioEstimateAmount(entry, item.operationClass, quote);
   const hold = options.holdOf?.(entry.provider, item.operationClass);
   return `For ${lower}, the studio picks ${entry.name} on ${providerName(entry.provider)}: ${amount === null ? "price unknown" : studioMoney(amount)} for ${selected.referenceWords}, based on ${studioQuoteBasis(quote)}.${studioCeilingCaveat(entry, item.operationClass, quote)}${hold?.kind === "result_route_unverified" ? ` The studio holds this route: ${hold.reason}.` : ""}`;
  }
  const eligible = item.eligibility.status === "refused" ? [] : item.eligibility.considered.filter((candidate) => candidate.excluded === undefined);
  return eligible.length === 0 ? `For ${lower}, nothing the studio can use is set up yet.` : `For ${lower}, the studio asks for a quote when the work runs: its listed prices cannot be compared.`;
 });
 const providers = await Promise.all([...new Set(entries.map((entry) => entry.provider))].map(async (id) => {
  const record = loadStudioPack().code.providerData.records[id]!;
  const models = entries.filter((entry) => entry.provider === id).map((entry) => modelRow(entry, catalog, credentials, { ...options, operationClass: entry.operationClasses.find((cls) => categoryOfClass(cls) === category)! }));
  const retired = models.filter((row) => row.status.startsWith("Retired.")).length;
  const used = models.filter((row) => row.status.startsWith("The studio uses this")).length;
  const noun = ({ video: "video", images: "image", "3d": "3D", audio: "audio", music: "music", language: "language" } as const)[category];
  const count = `${models.length} ${noun} model${models.length === 1 ? "" : "s"}`;
  let use = retired === models.length ? `Lists ${count}. ${retired === 1 ? "It is retired." : `All ${retired} are retired.`}` : used === 0 ? `Lists ${count}. The studio cannot use ${models.length === 1 ? "it" : "them"} yet.` : `Uses ${used} of ${count}.`;
  if (retired > 0 && retired !== models.length) use += ` ${retired} ${retired === 1 ? "is" : "are"} retired.`;
  if (used > 0 && models.filter((row) => row.status.startsWith("The studio uses this")).every((row) => row.referenceMicros === null)) use += used === 1 ? " Its listed price cannot be compared." : " Their listed prices cannot be compared.";
  if (category === "language" && (id === "openai" || id === "gemini")) use = "Used for reading change requests, and model review.";
  return { id, name: record?.name ?? id, path: `/account/providers/${encodeURIComponent(id)}`, summary: record?.summary ?? "", key: await keyState(db, accountId, id, options.timeZone ?? "UTC"), use, ...sourceDetails(entries.filter((entry) => entry.provider === id), options.timeZone ?? "UTC") };
 }));
 const pickLines = picks.map((line, index) => {
  const result = standing[index]!.selection;
  if (result?.status !== "selected") return { line, links: [] };
  const entry = catalog.entry(result.chosen.provider, result.chosen.model)!;
  return { line, links: [{ text: entry.name, path: `/account/providers/${encodeURIComponent(entry.provider)}/models/${encodeURIComponent(entry.model)}` }, { text: providerName(entry.provider), path: `/account/providers/${encodeURIComponent(entry.provider)}` }] };
 });
 return {
  spend: await studioAccountSpend(db, accountId, options.now ?? Date.now(), options.timeZone), categories: loadStudioPack().code.providerData.categories.map(({ id, label }) => ({ id, label })),
  category: { id: selected.id, label: selected.label, sentence: selected.sentence, referenceJob: selected.referenceWords }, picks, pickLines, comparison: comparisonLine(category), providers
 };
}

export async function studioProviderPageView(db: StateDatabase, accountId: string, provider: string, options: StudioProviderPageOptions = {}): Promise<StudioProviderPageView | null> {
 options = { ...options, draft: options.draft ?? "any" };
 const record = loadStudioPack().code.providerData.records[provider];
 if (record === undefined) return null;
 const catalog = options.catalog ?? loadProviderCatalog();
 const entries = catalog.entries.filter((entry) => entry.provider === provider);
 if (options.quotes !== undefined) options = { ...options, referenceQuotes: await studioReferenceQuotesFor(catalog, [...new Set(entries.flatMap((item) => item.operationClasses))], options.quotes) };
 const credentials = await credentialsFor(db, accountId, catalog.entries.map((entry) => entry.provider));
 const key = await keyState(db, accountId, provider, options.timeZone ?? "UTC");
 const affiliate = (options.affiliates ?? loadStudioPack().code.providerData.affiliates)[provider];
 const href = affiliate?.link ?? ("value" in record.signUp ? record.signUp.value : null);
 const signUp = key.routed && key.stamp === "Not saved" && href !== null ? { href, referral: affiliate != null, disclosure: affiliate == null ? null : "Baklot may earn a referral fee if you sign up through this link. It never changes which model the studio picks.", attribution: affiliate?.attribution ?? null, question: `No ${record.name} account yet?`, text: `Get a key from ${record.name}` } : null;
 const trainingFact = entries.map((entry) => entry.licence.inputTraining).find((fact) => fact !== undefined && "value" in fact);
 const training = trainingFact !== undefined && "value" in trainingFact ? {
  line: trainingFact.value === "not_used" ? `${record.name}'s terms say it does not train on what you send.` : trainingFact.value === "used" ? `${record.name} may use what you send to train its models.` : `${record.name} may use what you send to train its models unless you opt out in your ${record.name} account settings.`,
  source: `From ${trainingFact.source.title ?? trainingFact.source.url ?? record.name}, read ${studioDayMonth(trainingFact.source.observedAt, options.timeZone ?? "UTC")}.`,
  sourceHref: trainingFact.source.url ?? null,
 } : null;
 const spend = await studioAccountSpend(db, accountId, options.now ?? Date.now(), options.timeZone);
 const providerSpend = spend.byProvider.find((row) => row.provider === provider);
 const monthSpend = providerSpend ?? { monthMicros: 0, reservedMicros: 0, month: studioMoney(0), reserved: studioMoney(0) };
 return {
  id: provider, name: record.name, summary: record.summary, key, signUp, training,
  spend: { ...monthSpend, monthLabel: `Spent with ${record.name} this month` },
  categories: loadStudioPack().code.providerData.categories.flatMap(({ id, label }) => {
   const models = entries.filter((entry) => entry.operationClasses.some((cls) => categoryOfClass(cls) === id)).map((entry) => modelRow(entry, catalog, credentials, { ...options, operationClass: entry.operationClasses.find((cls) => categoryOfClass(cls) === id)! }));
   return models.length === 0 ? [] : [{ id, label, models }];
  }), ...sourceDetails(entries, options.timeZone ?? "UTC")
 };
}

