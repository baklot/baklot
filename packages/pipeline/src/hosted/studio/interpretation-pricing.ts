import { createHash } from "node:crypto";

/**
 * The quote and settlement of one text interpretation call (studio-application phase D, slice IN2, decisions L77 and
 * L79). Pure over its inputs: the caller supplies the facts it read, the counted input and the day. This module imports
 * nothing from providers, so its facts type is structural. The providers module reads the facts and the counts.
 */

/** The output cap every interpretation request sends (L77). The transport carries the same value; a test pins them equal. */
export const INTERPRETATION_OUTPUT_CAP = 4096;

const MILLION = 1_000_000n;

export type InterpretationMediaKind = "image" | "video" | "audio";

export interface InterpretationMediaInputRate {
 readonly inputMicros: number;
 readonly cachedInputMicros: number | null;
 readonly source: { readonly url: string; readonly sha256: string; readonly observedAt: string };
}

/** The text facts a quote or settlement reads. TextModelFacts from providers/src/text-model-facts.ts satisfies it. */
export interface InterpretationFacts {
 readonly provider: "openai" | "gemini";
 readonly model: string;
 readonly apiFamily: "responses" | "generate-content";
 readonly rates: {
  readonly currency: "USD";
  readonly per: "1M tokens";
  readonly inputMicros: number;
  readonly cachedInputMicros: number | null;
  readonly cacheWriteMicros: number | null;
  readonly outputMicros: number;
  /** The last day the stated rates apply as YYYY-MM-DD. A quote after it is refused. */
  readonly validUntil: string | null;
  readonly longContextAboveInputTokens: number | null;
 };
 readonly mediaInputRates?: Readonly<Partial<Record<InterpretationMediaKind, InterpretationMediaInputRate>>>;
 readonly limits: { readonly contextTokens: number | null; readonly maxInputTokens: number | null; readonly maxOutputTokens: number };
 readonly thinking: { readonly billedAsOutput: boolean; readonly boundedByOutputCap: boolean; readonly canDisable: boolean | null };
 readonly revision: string;
}

/** Usage evidence for one settled call. Basis metered_list_price and provisional until an operator invoice replaces it. */
export interface InterpretationUsageEvidence {
 readonly kind: "openai-responses-usage-v1" | "gemini-generate-usage-v1";
 readonly basis: "metered_list_price";
 readonly provisional: true;
 readonly model: string;
 readonly responseId: string | null;
 readonly factsRevision: string;
 readonly rawReceiptDigest: string;
 readonly inputTokens: number;
 readonly cachedInputTokens: number;
 readonly cacheWriteTokens: number;
 readonly outputTokens: number;
 readonly reasoningTokens: number;
 /** Exact value in USD millionths: numerator / 1000000. */
 readonly exactMicroUsdNumerator: string;
 readonly exactMicroUsdDenominator: "1000000";
 /** Rounded upward once for integer-micro accounting. */
 readonly ledgerMicros: number;
 readonly evidenceDigest: string;
}

export interface InterpretationCandidate {
 readonly id: string;
 readonly facts: InterpretationFacts;
}

export interface CandidateQuote {
 readonly id: string;
 readonly quote: number | null;
 /** Whether the vendor count was requested for this candidate. */
 readonly counted: boolean;
 readonly reason: string | null;
}

const isWhole = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const sha256 = (text: string): string => `sha256:${createHash("sha256").update(text).digest("hex")}`;

function sourcedMediaRate(rate: InterpretationMediaInputRate | undefined): rate is InterpretationMediaInputRate {
 return !!rate && isWhole(rate.inputMicros) && (rate.cachedInputMicros === null || isWhole(rate.cachedInputMicros)) &&
  !!rate.source && typeof rate.source.url === "string" && /^https:\/\//.test(rate.source.url) &&
  typeof rate.source.sha256 === "string" && /^[a-f0-9]{64}$/.test(rate.source.sha256) &&
  typeof rate.source.observedAt === "string" && rate.source.observedAt.length > 0;
}

function ceilMicros(numerator: bigint): number | null {
 const value = (numerator + MILLION - 1n) / MILLION;
 return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
}

/** The reason a candidate has no quote whatever its counted input is, or null when it is quotable. */
export function quoteRefusal(facts: InterpretationFacts, today: string, options: { readonly outputCap?: number; readonly modalities?: readonly InterpretationMediaKind[] } = {}): string | null {
 const { rates, limits, thinking } = facts;
 if (rates.currency !== "USD" || rates.per !== "1M tokens") return "rates are not USD per 1M tokens";
 if (!isWhole(rates.inputMicros) || !isWhole(rates.outputMicros)) return "a stated rate is not an integer micro-USD";
 if (rates.cachedInputMicros !== null && !isWhole(rates.cachedInputMicros)) return "the cached input rate is not an integer micro-USD";
 if (rates.cacheWriteMicros !== null && !isWhole(rates.cacheWriteMicros)) return "the cache-write rate is not an integer micro-USD";
 if (rates.validUntil !== null && today > rates.validUntil) return `the stated rates end ${rates.validUntil}`;
 const outputCap = options.outputCap ?? INTERPRETATION_OUTPUT_CAP;
 if (!isWhole(outputCap) || outputCap < 1 || outputCap > 16384 || !isWhole(limits.maxOutputTokens) || limits.maxOutputTokens < outputCap) return "the output cap exceeds the model's output limit";
 for (const kind of options.modalities ?? []) {
  const rate = facts.mediaInputRates?.[kind];
  if (!sourcedMediaRate(rate)) return `no sourced ${kind} input rate`;
  // Responses usage has no image-token split. It is rateable only when the source states identical rates.
  if (facts.provider === "openai" && (rate.inputMicros !== rates.inputMicros || rate.cachedInputMicros !== rates.cachedInputMicros || rates.cacheWriteMicros !== null)) return `no separable ${kind} usage rate`;
 }
 if (!thinking.billedAsOutput) return "thinking is not billed as output";
 if (!thinking.boundedByOutputCap && thinking.canDisable !== true) return "thinking is unbounded and cannot be disabled";
 return null;
}

/**
 * L77's maximum in micro-USD: ceil((countedInput * max(input, cached, cacheWrite) + outputBound * output) / 1e6), with
 * outputBound the output cap. Null above any sourced input, context or long-context band, and null when the facts
 * cannot quote (see quoteRefusal).
 */
export function interpretationQuote(facts: InterpretationFacts, input: { readonly countedInput: number; readonly today: string; readonly outputCap?: number; readonly modalities?: readonly InterpretationMediaKind[] }): number | null {
 if (quoteRefusal(facts, input.today, input) !== null) return null;
 const counted = input.countedInput;
 if (!isWhole(counted)) return null;
 const { rates, limits } = facts;
 if (limits.maxInputTokens !== null && counted > limits.maxInputTokens) return null;
 const outputCap = input.outputCap ?? INTERPRETATION_OUTPUT_CAP;
 if (limits.contextTokens !== null && counted + outputCap > limits.contextTokens) return null;
 if (rates.longContextAboveInputTokens !== null && counted > rates.longContextAboveInputTokens) return null;
 const inputRates = [rates.inputMicros, rates.cachedInputMicros, rates.cacheWriteMicros].filter((rate): rate is number => rate !== null);
 for (const kind of input.modalities ?? []) {
  const rate = facts.mediaInputRates![kind]!;
  inputRates.push(rate.inputMicros);
  if (rate.cachedInputMicros !== null) inputRates.push(rate.cachedInputMicros);
 }
 const inputRate = Math.max(...inputRates);
 return ceilMicros(BigInt(counted) * BigInt(inputRate) + BigInt(outputCap) * BigInt(rates.outputMicros));
}

/** The output-only lower bound of a candidate's quote, in micro-USD: no full quote can be below it. */
function outputLowerBound(facts: InterpretationFacts): number | null {
 return ceilMicros(BigInt(INTERPRETATION_OUTPUT_CAP) * BigInt(facts.rates.outputMicros));
}

/**
 * Quotes each candidate in order. A candidate whose facts cannot quote is excluded before any count. With `skipCounts`, a
 * candidate whose output-only lower bound is strictly above the best quote so far is not counted. Its full quote can only
 * be above that best, so the cheapest choice and any tie are the same with or without skipping.
 */
export async function quoteInterpretationCandidates(
 candidates: readonly InterpretationCandidate[],
 options: { readonly today: string; readonly skipCounts: boolean; countInput(candidate: InterpretationCandidate): Promise<number | null> },
): Promise<{ readonly quotes: readonly CandidateQuote[]; readonly counts: number }> {
 const quotes: CandidateQuote[] = [];
 let best: number | null = null;
 let counts = 0;
 for (const candidate of candidates) {
  const refusal = quoteRefusal(candidate.facts, options.today);
  if (refusal !== null) { quotes.push({ id: candidate.id, quote: null, counted: false, reason: refusal }); continue; }
  const lower = outputLowerBound(candidate.facts);
  if (options.skipCounts && best !== null && lower !== null && lower > best) {
   quotes.push({ id: candidate.id, quote: null, counted: false, reason: "skipped: the output bound already exceeds the best quote" });
   continue;
  }
  const countedInput = await options.countInput(candidate);
  counts += 1;
  if (countedInput === null) { quotes.push({ id: candidate.id, quote: null, counted: true, reason: "count unavailable" }); continue; }
  const quote = interpretationQuote(candidate.facts, { countedInput, today: options.today });
  quotes.push({ id: candidate.id, quote, counted: true, reason: quote === null ? "over a sourced limit or band" : null });
  if (quote !== null && (best === null || quote < best)) best = quote;
 }
 return { quotes, counts };
}

/** The cheapest quoted candidate. A tie goes to the earlier candidate in the given order. */
export function cheapestInterpretationQuote(quotes: readonly CandidateQuote[]): { readonly id: string; readonly quote: number } | null {
 let chosen: { id: string; quote: number } | null = null;
 for (const item of quotes) {
  if (item.quote === null) continue;
  if (chosen === null || item.quote < chosen.quote) chosen = { id: item.id, quote: item.quote };
 }
 return chosen;
}

function parseRoot(raw: Uint8Array): Record<string, unknown> | null {
 try {
  const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  return isRecord(value) ? value : null;
 } catch {
  return null;
 }
}

/** The input and context limits and the long-context band a settlement must fit. Output is not refused: an overrun is rated. */
function fitsInputLimits(facts: InterpretationFacts, input: number, total: number): boolean {
 const { limits, rates } = facts;
 if (limits.maxInputTokens !== null && input > limits.maxInputTokens) return false;
 if (limits.contextTokens !== null && total > limits.contextTokens) return false;
 return rates.longContextAboveInputTokens === null || input <= rates.longContextAboveInputTokens;
}

/**
 * OpenAI Responses usage at metered list price, rated like rateOpenAIReviewReceipt. Reasoning tokens are part of output
 * and are billed at the output rate. An unknown nonzero token category, a missing counter or an input above a sourced
 * limit writes no evidence.
 */
export function rateOpenAIInterpretationReceipt(raw: Uint8Array, facts: InterpretationFacts, expected: { readonly model: string; readonly responseId: string }): InterpretationUsageEvidence | null {
 if (facts.provider !== "openai" || facts.apiFamily !== "responses" || facts.model !== expected.model) return null;
 const root = parseRoot(raw);
 if (!root || root["id"] !== expected.responseId || root["model"] !== expected.model || root["service_tier"] !== "default" || !isRecord(root["usage"])) return null;
 const usage = root["usage"];
 const input = usage["input_tokens"], output = usage["output_tokens"], total = usage["total_tokens"];
 if (!isWhole(input) || !isWhole(output) || !isWhole(total) || total !== input + output) return null;
 const details = usage["input_tokens_details"], outputDetails = usage["output_tokens_details"];
 if (!isRecord(details) || !isRecord(outputDetails)) return null;
 const cached = details["cached_tokens"], cacheWrite = details["cache_write_tokens"], reasoning = outputDetails["reasoning_tokens"];
 if (!isWhole(cached) || !isWhole(cacheWrite) || !isWhole(reasoning)) return null;
 if (reasoning > output || cached + cacheWrite > input) return null;
 if (!onlyKnownDetails(details, ["cached_tokens", "cache_write_tokens", "cache_write_tokens_details"]) || !onlyKnownDetails(outputDetails, ["reasoning_tokens"])) return null;
 if (details["cache_write_tokens_details"] !== undefined && !writeTtlsSum(details["cache_write_tokens_details"], cacheWrite)) return null;
 if (!fitsInputLimits(facts, input, total)) return null;
 const { rates } = facts;
 if (rates.cachedInputMicros === null && cached > 0) return null;
 if (rates.cacheWriteMicros === null && cacheWrite > 0) return null;
 const numerator = BigInt(input - cached - cacheWrite) * BigInt(rates.inputMicros)
  + BigInt(cached) * BigInt(rates.cachedInputMicros ?? 0)
  + BigInt(cacheWrite) * BigInt(rates.cacheWriteMicros ?? 0)
  + BigInt(output) * BigInt(rates.outputMicros);
 return usageEvidence({
  kind: "openai-responses-usage-v1", basis: "metered_list_price", provisional: true, model: expected.model, responseId: expected.responseId,
  factsRevision: facts.revision, rawReceiptDigest: sha256Bytes(raw), inputTokens: input, cachedInputTokens: cached, cacheWriteTokens: cacheWrite,
  outputTokens: output, reasoningTokens: reasoning,
 }, numerator);
}

/**
 * Rates each Gemini input modality at its own sourced price. Media requests need a complete
 * per-modality usage breakdown; an absent or unknown price or counter leaves the cost pending.
 */
export function rateGeminiInterpretationReceipt(raw: Uint8Array, facts: InterpretationFacts, expected: { readonly model: string; readonly responseId?: string; readonly modalities?: readonly InterpretationMediaKind[] }): InterpretationUsageEvidence | null {
 if (facts.provider !== "gemini" || facts.apiFamily !== "generate-content" || facts.model !== expected.model) return null;
 const root = parseRoot(raw);
 if (!root) return null;
 if (expected.responseId !== undefined && root["responseId"] !== expected.responseId) return null;
 const usage = root["usageMetadata"];
 if (!isRecord(usage)) return null;
 const known = ["promptTokenCount", "cachedContentTokenCount", "candidatesTokenCount", "thoughtsTokenCount", "totalTokenCount", "promptTokensDetails", "cacheTokensDetails", "candidatesTokensDetails"];
 if (Object.keys(usage).some((key) => !known.includes(key))) return null;
 const prompt = usage["promptTokenCount"], cached = usage["cachedContentTokenCount"], candidates = usage["candidatesTokenCount"], thoughts = usage["thoughtsTokenCount"], total = usage["totalTokenCount"];
 if (!isWhole(prompt) || !isWhole(cached) || !isWhole(candidates) || !isWhole(thoughts) || !isWhole(total)) return null;
 if (total !== prompt + candidates + thoughts || cached > prompt) return null;
 if (!textOnlyDetails(usage["candidatesTokensDetails"], candidates) || !fitsInputLimits(facts, prompt, total)) return null;
 const requireDetail = (expected.modalities?.length ?? 0) > 0;
 const promptDetails = modalityDetails(usage["promptTokensDetails"], prompt, requireDetail);
 const cacheDetails = modalityDetails(usage["cacheTokensDetails"], cached, requireDetail && cached > 0);
 if (promptDetails === null || cacheDetails === null) return null;
 let numerator = BigInt(candidates + thoughts) * BigInt(facts.rates.outputMicros);
 for (const kind of ["text", "image", "video", "audio"] as const) {
  const count = promptDetails[kind], cachedCount = cacheDetails[kind];
  if (kind !== "text" && count > 0 && !expected.modalities?.includes(kind)) return null;
  if (cachedCount > count) return null;
  if (kind !== "text" && count > 0 && !sourcedMediaRate(facts.mediaInputRates?.[kind])) return null;
  const rate = kind === "text" ? { inputMicros: facts.rates.inputMicros, cachedInputMicros: facts.rates.cachedInputMicros } : facts.mediaInputRates?.[kind];
  if ((count > 0 || cachedCount > 0) && (!rate || !isWhole(rate.inputMicros))) return null;
  if (cachedCount > 0 && (!rate || rate.cachedInputMicros === null || !isWhole(rate.cachedInputMicros))) return null;
  numerator += BigInt(count - cachedCount) * BigInt(rate?.inputMicros ?? 0) + BigInt(cachedCount) * BigInt(rate?.cachedInputMicros ?? 0);
 }
 return usageEvidence({
  kind: "gemini-generate-usage-v1", basis: "metered_list_price", provisional: true, model: expected.model, responseId: expected.responseId ?? null,
  factsRevision: facts.revision, rawReceiptDigest: sha256Bytes(raw), inputTokens: prompt, cachedInputTokens: cached, cacheWriteTokens: 0,
  outputTokens: candidates, reasoningTokens: thoughts,
 }, numerator);
}

function sha256Bytes(raw: Uint8Array): string {
 return `sha256:${createHash("sha256").update(raw).digest("hex")}`;
}

function onlyKnownDetails(details: Record<string, unknown>, known: readonly string[]): boolean {
 return Object.entries(details).every(([key, value]) => known.includes(key) || value === null || value === 0);
}

function writeTtlsSum(value: unknown, cacheWrite: number): boolean {
 if (!isRecord(value)) return false;
 const twelve = value["ttl_12h_tokens"], thirty = value["ttl_30m_tokens"];
 return isWhole(twelve) && isWhole(thirty) && twelve + thirty === cacheWrite && Object.keys(value).every((key) => key === "ttl_12h_tokens" || key === "ttl_30m_tokens");
}


function modalityDetails(value: unknown, counter: number, required: boolean): Record<"text" | InterpretationMediaKind, number> | null {
 const totals = { text: 0, image: 0, video: 0, audio: 0 };
 if (value === undefined) {
  if (required) return null;
  totals.text = counter;
  return totals;
 }
 if (!Array.isArray(value)) return null;
 let sum = 0;
 for (const entry of value) {
  if (!isRecord(entry) || typeof entry["modality"] !== "string" || !isWhole(entry["tokenCount"])) return null;
  const kind = entry["modality"].toLowerCase();
  if (kind !== "text" && kind !== "image" && kind !== "video" && kind !== "audio") return null;
  totals[kind] += entry["tokenCount"];
  sum += entry["tokenCount"];
  if (!Number.isSafeInteger(sum) || !Number.isSafeInteger(totals[kind])) return null;
 }
 return sum === counter ? totals : null;
}
/** A Gemini detail list is optional. When present, every entry must be TEXT and the entries must sum to the counter. */
function textOnlyDetails(value: unknown, counter: number): boolean {
 if (value === undefined) return true;
 if (!Array.isArray(value)) return false;
 let sum = 0;
 for (const entry of value) {
  if (!isRecord(entry) || entry["modality"] !== "TEXT" || !isWhole(entry["tokenCount"])) return false;
  sum += entry["tokenCount"];
 }
 return sum === counter;
}

function usageEvidence(record: Omit<InterpretationUsageEvidence, "exactMicroUsdNumerator" | "exactMicroUsdDenominator" | "ledgerMicros" | "evidenceDigest">, numerator: bigint): InterpretationUsageEvidence | null {
 const ledgerMicros = ceilMicros(numerator);
 if (ledgerMicros === null) return null;
 const sealed = { ...record, exactMicroUsdNumerator: numerator.toString(), exactMicroUsdDenominator: "1000000" as const, ledgerMicros };
 return { ...sealed, evidenceDigest: sha256(JSON.stringify(sealed)) };
}
