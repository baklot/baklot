/**
 * Provider selection (studio-application phase E, DISPATCH.md section 4.3, contract C; 09 sections 5 to 7).
 *
 * Pure: no I/O and no clock. Every ordering in this module is total, so a result never depends on the order
 * of candidates, quotes or credentials. Money is integer micro-USD.
 */
import { BOUNDED_QUOTE_SOURCES, type ModelRef, type QuoteSource, type SelectionMode, type SpendHoldReason } from "./provider-vocabulary.ts";
import type { CatalogEntry, Fact, ModelCapability, Resolution } from "./provider-catalog-entry.ts";

export interface SelectionRule {
  readonly mode: SelectionMode;
  readonly permitted: readonly ModelRef[];
  /** An identity pin selects among its providers; a model reference pins one specific provider. */
  readonly pin?: ModelRef | { readonly identity: string };
  readonly fallback: boolean;
  readonly estimates: boolean;
}

export interface UnitRequirements {
  readonly generatorProhibited: boolean;
  /** Includes "startFrame" when the shot requires it. */
  readonly capabilities: readonly ModelCapability[];
  readonly limits: {
    readonly durationSeconds?: number;
    readonly aspectRatio?: string;
    readonly resolution?: Resolution;
    readonly promptChars?: number;
    readonly inputBytes?: number;
  };
  readonly commercialUse: boolean;
}

export interface SelectionQuote extends ModelRef {
  readonly ref: string;
  readonly accountId: string;
  readonly maximumMicroUsd: number;
  readonly source: QuoteSource;
  readonly current: boolean;
}

export interface CredentialState {
  readonly provider: string;
  readonly state: "active" | "missing" | "revoked" | "failing";
}

export interface BudgetView {
  readonly availableMicroUsd: number;
  readonly breached: boolean;
}

export interface SelectionEvidence {
  readonly minimumOutcomes: number;
  readonly models: readonly (ModelRef & { readonly attempted: number; readonly accepted: number })[];
}

export interface SelectionInput {
  readonly accountId: string;
  readonly candidates: readonly ModelRef[];
  readonly rule: SelectionRule;
  readonly requirements: UnitRequirements;
  readonly catalog:
  | { readonly kind: "consulted"; readonly revision: string; readonly entries: readonly CatalogEntry[]; readonly nowDate: string }
  | { readonly kind: "not_consulted" };
  readonly credentials: readonly CredentialState[];
  readonly quotes: readonly SelectionQuote[];
  readonly maxOperationMicroUsd: number;
  readonly budgets:
  | { readonly kind: "consulted"; readonly account: BudgetView; readonly production: BudgetView; readonly station?: BudgetView }
  | { readonly kind: "not_consulted" };
  readonly runCapMicroUsd?: number;
  readonly evidence?: SelectionEvidence;
}

export type ExclusionCode =
  | "prohibited_by_contract"
  | "not_in_catalog"
  | "capability_missing"
  | "capability_unknown"
  | "limit_exceeded"
  | "licence_unknown"
  | "licence_prohibited"
  | "removal_date_passed"
  | "not_permitted"
  | "credential_missing"
  | "credential_revoked"
  | "credential_failing"
  | "invalid_quote"
  | "quote_not_current"
  | "estimate_not_allowed"
  | "no_quote"
  | "over_operation_cap"
  | "budget_breached"
  | "budget_exceeded";

export type SelectionStep = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

export interface Exclusion {
  readonly step: SelectionStep;
  readonly code: ExclusionCode;
  readonly detail: string;
}

export interface CandidateResult extends ModelRef {
  readonly excluded?: Exclusion;
  readonly quote?: SelectionQuote;
  /** Limits the request depends on that the catalog leaves unknown. The model stays eligible. */
  readonly limitsUnknown: readonly string[];
  /** The capability that orders this offer against an adjacent equal-priced offer, if any. */
  readonly tieBrokenBy: ModelCapability | null;
}

export interface Choice extends ModelRef {
  readonly quote: SelectionQuote;
}

export type SelectionNote = "thin_sample" | "evidence_does_not_separate" | "evidence_favours_dearer_model" | "weights_undefined";

export type ProviderSelection =
  | {
    readonly status: "selected";
    readonly mode: SelectionMode;
    readonly effectiveMode: SelectionMode;
    readonly note?: SelectionNote;
    readonly chosen: Choice;
    readonly fallbacks: readonly Choice[];
    /** False for pinned mode and for a rule without fallback, so nextFallback can tell "disabled" from "exhausted". */
    readonly fallbackEnabled: boolean;
    readonly considered: readonly CandidateResult[];
  }
  | { readonly status: "comparison"; readonly chosen: readonly Choice[]; readonly runMaximumMicroUsd: number; readonly considered: readonly CandidateResult[] }
  | { readonly status: "held"; readonly reason: SpendHoldReason; readonly considered: readonly CandidateResult[] }
  | { readonly status: "refused"; readonly reason: "invalid_input"; readonly detail: string };

export interface FallbackAttempt extends ModelRef {
  readonly outcome: "reserved" | "dispatching" | "acknowledged" | "result_ready" | "settled" | "unknown" | "not_submitted";
}

export type FallbackDecision =
  | { readonly status: "use"; readonly choice: Choice }
  | { readonly status: "refused"; readonly reason: "submission_unknown" | "not_proven_not_submitted" | "fallback_disabled" | "no_fallback" };

export const CAPABILITY_TIE_ORDER: readonly ModelCapability[] = [
  "startFrame",
  "endFrame",
  "imageToVideo",
  "videoEdit",
  "imageEdit",
  "imageTo3d",
  "structuredOutput",
  "readsVideo",
  "readsAudio",
  "readsImages",
  "referenceImage",
  "referenceVideo",
  "nativeAudio",
  "lipSync",
  "seedControl",
  "deterministic",
];

const WILSON_Z = 1.959964;
const OUTCOME_FLOOR = 10;
/** Quote problems in order of specificity: the most specific code seen names the exclusion. */
const QUOTE_CODE_PRECEDENCE: readonly ExclusionCode[] = ["quote_not_current", "estimate_not_allowed", "invalid_quote"];
const encoder = new TextEncoder();

/** Bytewise (UTF-8) order. Over the registry model ids it agrees with localeCompare; the parity tests pin that. */
export function compareBytes(a: string, b: string): number {
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  const length = Math.min(x.length, y.length);
  for (let i = 0; i < length; i += 1) {
    const difference = (x[i] ?? 0) - (y[i] ?? 0);
    if (difference !== 0) return difference;
  }
  return x.length - y.length;
}

const isAmount = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;
const sameModel = (a: ModelRef, b: ModelRef): boolean => a.provider === b.provider && a.model === b.model;
const modelKey = (model: ModelRef): string => JSON.stringify([model.provider, model.model]);
/** A capability counts only when the catalog explicitly sources it as true. */
function supports(entry: CatalogEntry | undefined, capability: ModelCapability): boolean {
  const fact = sourcedValue(entry?.capabilities[capability]);
  return fact.known && fact.value === true;
}

function differingCapability(a: CatalogEntry | undefined, b: CatalogEntry | undefined): ModelCapability | null {
  for (const capability of CAPABILITY_TIE_ORDER) {
    if (supports(a, capability) !== supports(b, capability)) return capability;
  }
  return null;
}

/** Price first, sourced capability facts only on a tie, then model, provider and quote ref. */
function compareOffer(a: Choice, b: Choice, entries: ReadonlyMap<string, CatalogEntry>): number {
  const price = a.quote.maximumMicroUsd - b.quote.maximumMicroUsd;
  if (price !== 0) return price;
  const left = entries.get(modelKey(a));
  const right = entries.get(modelKey(b));
  const capability = differingCapability(left, right);
  if (capability !== null) return supports(left, capability) ? -1 : 1;
  return compareBytes(a.model, b.model) || compareBytes(a.provider, b.provider) || compareBytes(a.quote.ref, b.quote.ref);
}

type Sourced<T> = { readonly known: true; readonly value: T } | { readonly known: false };

/** A fact is known only when it carries a value and its source. An unsourced value is unknown, never true. */
function sourcedValue<T>(fact: Fact<T> | undefined): Sourced<T> {
  if (fact !== undefined && "value" in fact && "source" in fact && fact.source !== undefined) return { known: true, value: fact.value };
  return { known: false };
}

function isCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function uniqueModels(refs: readonly ModelRef[]): ModelRef[] {
  const seen = new Map<string, ModelRef>();
  for (const ref of refs) {
    const key = modelKey(ref);
    if (!seen.has(key)) seen.set(key, { provider: ref.provider, model: ref.model });
  }
  return [...seen.values()].sort((a, b) => compareBytes(a.provider, b.provider) || compareBytes(a.model, b.model));
}

function namedBudgets(budgets: { readonly account: BudgetView; readonly production: BudgetView; readonly station?: BudgetView }): [string, BudgetView][] {
  const named: [string, BudgetView][] = [["account", budgets.account], ["production", budgets.production]];
  if (budgets.station !== undefined) named.push(["station", budgets.station]);
  return named;
}

function validate(input: SelectionInput): string | undefined {
  if (!isAmount(input.maxOperationMicroUsd)) return "maxOperationMicroUsd is not a non-negative safe integer";
  if (input.runCapMicroUsd !== undefined && !isAmount(input.runCapMicroUsd)) return "runCapMicroUsd is not a non-negative safe integer";
  const { rule } = input;
  if (rule.mode === "pinned") {
    const pin = rule.pin;
    if (pin === undefined) return "pinned mode has no pin";
    if ("identity" in pin) {
      if (typeof pin.identity !== "string" || pin.identity.trim().length === 0) return "the identity pin is empty";
    } else if (!rule.permitted.some((item) => sameModel(item, pin))) {
      return `the pin ${pin.provider}/${pin.model} is outside permitted`;
    }
  }
  if (rule.mode === "comparison_run" && input.runCapMicroUsd === undefined) return "comparison_run needs runCapMicroUsd";
  if (input.budgets.kind === "consulted") {
    for (const [name, view] of namedBudgets(input.budgets)) {
      if (!isAmount(view.availableMicroUsd)) return `the ${name} budget availableMicroUsd is not a non-negative safe integer`;
    }
  }
  if (input.catalog.kind === "consulted") {
    if (!isCalendarDate(input.catalog.nowDate)) return "catalog nowDate is not a calendar date (YYYY-MM-DD)";
    const keys = new Set<string>();
    for (const entry of input.catalog.entries) {
      const key = modelKey(entry);
      if (keys.has(key)) return `duplicate catalog entry for ${entry.provider}/${entry.model}`;
      keys.add(key);
    }
  }
  if (input.evidence !== undefined) {
    const minimum = input.evidence.minimumOutcomes;
    if (!Number.isSafeInteger(minimum) || minimum < OUTCOME_FLOOR) return "evidence.minimumOutcomes must be an integer of at least 10";
    const keys = new Set<string>();
    for (const row of input.evidence.models) {
      const malformed = !isAmount(row.attempted) || !isAmount(row.accepted) || row.accepted > row.attempted;
      if (malformed) return `evidence row for ${row.provider}/${row.model} is malformed`;
      const key = modelKey(row);
      if (keys.has(key)) return `duplicate evidence row for ${row.provider}/${row.model}`;
      keys.add(key);
    }
  }
  const refs = new Set<string>();
  for (const quote of input.quotes) {
    if (refs.has(quote.ref)) return `duplicate quote ref ${quote.ref}`;
    refs.add(quote.ref);
  }
  return undefined;
}

function credentialExclusion(credentials: readonly CredentialState[], provider: string): { readonly code: ExclusionCode; readonly detail: string } | undefined {
  const states = credentials.filter((item) => item.provider === provider).map((item) => item.state);
  if (states.length === 0 || states.includes("missing")) return { code: "credential_missing", detail: `no active credential for ${provider}` };
  if (states.includes("revoked")) return { code: "credential_revoked", detail: `the credential for ${provider} is revoked` };
  if (states.includes("failing")) return { code: "credential_failing", detail: `the credential for ${provider} is failing` };
  return undefined;
}

function capabilityExclusion(entry: CatalogEntry, required: readonly ModelCapability[]): { readonly code: ExclusionCode; readonly detail: string } | undefined {
  const names = [...new Set(required)].sort(compareBytes);
  const missing: string[] = [];
  const unknown: string[] = [];
  for (const name of names) {
    const fact = sourcedValue(entry.capabilities[name]);
    if (!fact.known) unknown.push(name);
    else if (!fact.value) missing.push(name);
  }
  if (missing.length > 0) return { code: "capability_missing", detail: `required capability ${missing.join(", ")} is not supported` };
  if (unknown.length > 0) return { code: "capability_unknown", detail: `required capability ${unknown.join(", ")} is not sourced in the catalog` };
  return undefined;
}

/** Limits the request exceeds, reported in a fixed order, and limits the catalog leaves unknown. */
function checkLimits(entry: CatalogEntry, requested: UnitRequirements["limits"]): { readonly exceeded: string | undefined; readonly unknown: readonly string[] } {
  const unknown: string[] = [];
  const exceeded: string[] = [];
  const duration = requested.durationSeconds;
  const durationFact = sourcedValue(entry.limits.durationSeconds);
  if (duration !== undefined) {
    if (!durationFact.known) unknown.push("durationSeconds");
    else if (duration > durationFact.value.max) exceeded.push(`duration ${duration}s is above the model maximum of ${durationFact.value.max}s`);
    else if (duration < durationFact.value.min) exceeded.push(`duration ${duration}s is below the model minimum of ${durationFact.value.min}s`);
  }
  const aspect = requested.aspectRatio;
  const aspectFact = sourcedValue(entry.limits.aspectRatios);
  if (aspect !== undefined) {
    if (!aspectFact.known) unknown.push("aspectRatio");
    else if (!aspectFact.value.some((item) => item === aspect)) exceeded.push(`aspect ratio ${aspect} is not among the model's supported ratios`);
  }
  const resolution = requested.resolution;
  const resolutionFact = sourcedValue(entry.limits.resolutions);
  if (resolution !== undefined) {
    if (!resolutionFact.known) unknown.push("resolution");
    else if (!resolutionFact.value.some((item) => item.width === resolution.width && item.height === resolution.height)) {
      exceeded.push(`resolution ${resolution.width}x${resolution.height} is not among the model's supported resolutions`);
    }
  }
  const prompt = requested.promptChars;
  const promptFact = sourcedValue(entry.limits.promptChars);
  if (prompt !== undefined) {
    if (!promptFact.known) unknown.push("promptChars");
    else if (prompt > promptFact.value) exceeded.push(`prompt of ${prompt} characters is above the model limit of ${promptFact.value}`);
  }
  const inputBytes = requested.inputBytes;
  const inputFact = sourcedValue(entry.limits.inputBytes);
  if (inputBytes !== undefined) {
    if (!inputFact.known) unknown.push("inputBytes");
    else if (inputBytes > inputFact.value) exceeded.push(`input of ${inputBytes} bytes is above the model limit of ${inputFact.value}`);
  }
  return { exceeded: exceeded[0], unknown };
}

interface Evaluation {
  readonly model: ModelRef;
  readonly exclusion?: Exclusion;
  readonly quote?: SelectionQuote;
  readonly limitsUnknown: readonly string[];
}

/** Runs the eligibility steps in order; a candidate stops at its first failing step (09 section 5, 0017 D5). */
function evaluate(model: ModelRef, input: SelectionInput): Evaluation {
  const { requirements, rule } = input;
  const reject = (step: SelectionStep, code: ExclusionCode, detail: string, limitsUnknown: readonly string[] = []): Evaluation => ({
    model,
    exclusion: { step, code, detail },
    limitsUnknown,
  });
  if (requirements.generatorProhibited) return reject(1, "prohibited_by_contract", "a typed generated_imagery prohibition covers this unit");

  let limitsUnknown: readonly string[] = [];
  if (input.catalog.kind === "consulted") {
    const entry = input.catalog.entries.find((item) => sameModel(item, model));
    if (entry === undefined) return reject(2, "not_in_catalog", `${model.provider}/${model.model} has no catalog entry`);
    const capability = capabilityExclusion(entry, requirements.capabilities);
    if (capability !== undefined) return reject(2, capability.code, capability.detail);
    const limits = checkLimits(entry, requirements.limits);
    limitsUnknown = limits.unknown;
    if (limits.exceeded !== undefined) return reject(2, "limit_exceeded", limits.exceeded, limitsUnknown);

    if (requirements.commercialUse) {
      const licence = sourcedValue(entry.licence.commercialUse);
      if (!licence.known) return reject(3, "licence_unknown", "the commercial-use terms are unknown", limitsUnknown);
      if (licence.value === "prohibited") return reject(3, "licence_prohibited", "the model prohibits commercial use", limitsUnknown);
    }

    const deprecation = sourcedValue(entry.deprecation);
    if (deprecation.known && deprecation.value.status === "removed") return reject(4, "removal_date_passed", "the model is removed", limitsUnknown);
    if (deprecation.known && deprecation.value.status === "deprecated" && deprecation.value.date !== undefined && deprecation.value.date <= input.catalog.nowDate) {
      return reject(4, "removal_date_passed", `removal date ${deprecation.value.date} is on or before ${input.catalog.nowDate}`, limitsUnknown);
    }
  }

  if (!rule.permitted.some((item) => sameModel(item, model))) return reject(5, "not_permitted", "the rule does not permit this model", limitsUnknown);
  const credential = credentialExclusion(input.credentials, model.provider);
  if (credential !== undefined) return reject(6, credential.code, credential.detail, limitsUnknown);

  const seen = new Set<ExclusionCode>();
  const offers: SelectionQuote[] = [];
  for (const quote of input.quotes) {
    if (!sameModel(quote, model) || quote.accountId !== input.accountId) continue;
    if (!Number.isSafeInteger(quote.maximumMicroUsd) || quote.maximumMicroUsd < 1) seen.add("invalid_quote");
    else if (quote.current !== true) seen.add("quote_not_current");
    else if (!BOUNDED_QUOTE_SOURCES.includes(quote.source) && !rule.estimates) seen.add("estimate_not_allowed");
    else offers.push(quote);
  }
  const offer = [...offers].sort((a, b) => a.maximumMicroUsd - b.maximumMicroUsd || compareBytes(a.ref, b.ref))[0];
  if (offer === undefined) {
    const code = QUOTE_CODE_PRECEDENCE.find((item) => seen.has(item)) ?? "no_quote";
    return reject(7, code, `no usable quote for ${model.provider}/${model.model} (${code})`, limitsUnknown);
  }

  if (offer.maximumMicroUsd > input.maxOperationMicroUsd) {
    return reject(8, "over_operation_cap", `quote ${offer.maximumMicroUsd} exceeds the operation cap ${input.maxOperationMicroUsd}`, limitsUnknown);
  }

  if (input.budgets.kind === "consulted") {
    const budgets = namedBudgets(input.budgets);
    const breached = budgets.find(([, view]) => view.breached);
    if (breached !== undefined) return reject(9, "budget_breached", `the ${breached[0]} budget is breached`, limitsUnknown);
    const exceeded = budgets.find(([, view]) => offer.maximumMicroUsd > view.availableMicroUsd);
    if (exceeded !== undefined) {
      const [name, view] = exceeded;
      return reject(9, "budget_exceeded", `the ${name} budget has ${view.availableMicroUsd} available, below the maximum ${offer.maximumMicroUsd}`, limitsUnknown);
    }
  }

  return { model, quote: offer, limitsUnknown };
}

function holdReason(exclusion: Exclusion): SpendHoldReason {
  if (exclusion.step === 1) return "prohibition";
  if (exclusion.step <= 5) return "route_unavailable";
  if (exclusion.step === 6) return "credential_unavailable";
  if (exclusion.step === 7) return "quote_unavailable";
  if (exclusion.step === 8) return "spend_refused";
  return exclusion.code === "budget_breached" ? "budget_breached" : "spend_refused";
}

/** The step that removed the last candidate. No candidates at all is a missing route. */
function worstReason(evaluations: readonly Evaluation[]): SpendHoldReason {
  let worst: Exclusion | undefined;
  for (const evaluation of evaluations) {
    const exclusion = evaluation.exclusion;
    if (exclusion !== undefined && (worst === undefined || exclusion.step > worst.step)) worst = exclusion;
  }
  return worst === undefined ? "route_unavailable" : holdReason(worst);
}

function wilsonInterval(attempted: number, accepted: number): { readonly lower: number; readonly upper: number } {
  const n = attempted;
  const p = accepted / attempted;
  const z2 = WILSON_Z * WILSON_Z;
  const denominator = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denominator;
  const half = (WILSON_Z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denominator;
  return { lower: centre - half, upper: centre + half };
}

function selected(
  rule: SelectionRule,
  mode: SelectionMode,
  effectiveMode: SelectionMode,
  chosen: Choice,
  offers: readonly Choice[],
  considered: readonly CandidateResult[],
  note?: SelectionNote,
): ProviderSelection {
  return {
    status: "selected",
    mode,
    effectiveMode,
    ...(note === undefined ? {} : { note }),
    chosen,
    fallbacks: rule.fallback ? offers.filter((item) => !sameModel(item, chosen)) : [],
    fallbackEnabled: rule.fallback,
    considered,
  };
}

/** Chooses one provider under the rule. Pure; the result is the same for any order of the inputs. */
export function selectProvider(input: SelectionInput): ProviderSelection {
  const problem = validate(input);
  if (problem !== undefined) return { status: "refused", reason: "invalid_input", detail: problem };

  const { rule } = input;
  const identityPin = rule.mode === "pinned" && rule.pin !== undefined && "identity" in rule.pin ? rule.pin.identity : null;
  const entries = new Map<string, CatalogEntry>();
  if (input.catalog.kind === "consulted") {
    for (const entry of input.catalog.entries) entries.set(modelKey(entry), entry);
  }
  const candidates = uniqueModels(input.candidates).filter((candidate) => {
    if (identityPin === null) return true;
    const identity = entries.get(modelKey(candidate))?.identity;
    return identity !== undefined && "value" in identity && (identity.source?.kind === "price_index" || identity.source?.kind === "provider_api") && identity.value.id === identityPin;
  });
  const evaluations = candidates.map((model) => evaluate(model, input));
  const offers: Choice[] = evaluations
    .flatMap((item) => (item.quote === undefined ? [] : [{ provider: item.model.provider, model: item.model.model, quote: item.quote }]))
    .sort((a, b) => compareOffer(a, b, entries));
  const tieBreaks = new Map<string, ModelCapability>();
  if (rule.mode !== "pinned" || identityPin !== null) {
    for (let i = 1; i < offers.length; i += 1) {
      const previous = offers[i - 1]!;
      const current = offers[i]!;
      if (previous.quote.maximumMicroUsd !== current.quote.maximumMicroUsd) continue;
      const capability = differingCapability(entries.get(modelKey(previous)), entries.get(modelKey(current)));
      if (capability === null) continue;
      if (!tieBreaks.has(modelKey(previous))) tieBreaks.set(modelKey(previous), capability);
      if (!tieBreaks.has(modelKey(current))) tieBreaks.set(modelKey(current), capability);
    }
  }
  const considered: CandidateResult[] = evaluations.map((evaluation) => ({
    provider: evaluation.model.provider,
    model: evaluation.model.model,
    ...(evaluation.exclusion === undefined ? {} : { excluded: evaluation.exclusion }),
    ...(evaluation.quote === undefined ? {} : { quote: evaluation.quote }),
    limitsUnknown: evaluation.limitsUnknown,
    tieBrokenBy: tieBreaks.get(modelKey(evaluation.model)) ?? null,
  }));
  const held = (reason: SpendHoldReason): ProviderSelection => ({ status: "held", reason, considered });

  if (rule.mode === "pinned") {
    const pin = rule.pin;
    if (pin === undefined) return { status: "refused", reason: "invalid_input", detail: "pinned mode has no pin" };
    if ("identity" in pin) {
      const chosen = offers[0];
      return chosen === undefined
        ? held(worstReason(evaluations))
        : { status: "selected", mode: "pinned", effectiveMode: "pinned", chosen, fallbacks: [], fallbackEnabled: false, considered };
    }
    const pinned = evaluations.find((item) => sameModel(item.model, pin));
    if (pinned === undefined) return held("route_unavailable");
    if (pinned.quote !== undefined) {
      const chosen: Choice = { provider: pin.provider, model: pin.model, quote: pinned.quote };
      return { status: "selected", mode: "pinned", effectiveMode: "pinned", chosen, fallbacks: [], fallbackEnabled: false, considered };
    }
    return held(pinned.exclusion === undefined ? "route_unavailable" : holdReason(pinned.exclusion));
  }

  if (rule.mode === "comparison_run") {
    if (offers.length === 0) return held(worstReason(evaluations));
    const sum = offers.reduce((total, item) => total + BigInt(item.quote.maximumMicroUsd), BigInt(0));
    if (sum > BigInt(input.runCapMicroUsd ?? 0)) return held("spend_refused");
    return { status: "comparison", chosen: offers, runMaximumMicroUsd: Number(sum), considered };
  }

  const cheapest = offers[0];
  if (cheapest === undefined) return held(worstReason(evaluations));
  if (rule.mode === "cheapest_eligible") return selected(rule, rule.mode, "cheapest_eligible", cheapest, offers, considered);

  const evidence = input.evidence;
  const attemptedOf = (model: ModelRef) => evidence?.models.find((row) => sameModel(row, model));
  const floor = evidence?.minimumOutcomes;
  const sufficient = floor === undefined ? [] : offers.filter((item) => (attemptedOf(item)?.attempted ?? 0) >= floor);
  const thin = floor === undefined || sufficient.length < 2 || (attemptedOf(cheapest)?.attempted ?? 0) < floor;

  if (thin) return selected(rule, rule.mode, "cheapest_eligible", cheapest, offers, considered, "thin_sample");
  if (rule.mode === "balanced") return selected(rule, rule.mode, "cheapest_eligible", cheapest, offers, considered, "weights_undefined");

  // best_quality_eligible: B is the sufficient model with the highest acceptance. The system never chooses a dearer
  // model on its own (decision 0017 D4): when B's Wilson interval lies wholly above the cheapest eligible model's, the
  // cheapest is still chosen and the note says the evidence favours a dearer one, so a person can pin it.
  const ranked = sufficient.flatMap((choice) => {
    const row = attemptedOf(choice);
    return row === undefined ? [] : [{ choice, attempted: row.attempted, accepted: row.accepted }];
  });
  ranked.sort((a, b) => {
    const left = BigInt(a.accepted) * BigInt(b.attempted);
    const right = BigInt(b.accepted) * BigInt(a.attempted);
    if (left !== right) return left > right ? -1 : 1;
    return compareOffer(a.choice, b.choice, entries);
  });
  const best = ranked[0];
  const cheapestCounts = attemptedOf(cheapest);
  if (best !== undefined && cheapestCounts !== undefined && !sameModel(best.choice, cheapest)) {
    const bestInterval = wilsonInterval(best.attempted, best.accepted);
    const cheapestInterval = wilsonInterval(cheapestCounts.attempted, cheapestCounts.accepted);
    if (bestInterval.lower > cheapestInterval.upper) return selected(rule, rule.mode, "cheapest_eligible", cheapest, offers, considered, "evidence_favours_dearer_model");
  }
  return selected(rule, rule.mode, "cheapest_eligible", cheapest, offers, considered, "evidence_does_not_separate");
}

/**
 * The next provider after a failed attempt. Only an attempt the provider never received (not_submitted) may
 * fall through; an uncertain submission must never be repeated elsewhere.
 */
export function nextFallback(selection: Extract<ProviderSelection, { status: "selected" }>, attempt: FallbackAttempt): FallbackDecision {
  if (attempt.outcome === "unknown" || attempt.outcome === "dispatching") return { status: "refused", reason: "submission_unknown" };
  if (attempt.outcome !== "not_submitted") return { status: "refused", reason: "not_proven_not_submitted" };
  if (!selection.fallbackEnabled) return { status: "refused", reason: "fallback_disabled" };
  const sequence: Choice[] = [selection.chosen, ...selection.fallbacks];
  const position = sequence.findIndex((item) => sameModel(item, attempt));
  if (position < 0) throw new Error(`nextFallback: ${attempt.provider}/${attempt.model} is not part of this selection`);
  const next = sequence[position + 1];
  return next === undefined ? { status: "refused", reason: "no_fallback" } : { status: "use", choice: next };
}
