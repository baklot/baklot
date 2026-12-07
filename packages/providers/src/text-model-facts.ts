/** Model documentation is validated against the vendor URL allowlists. */
import { createHash } from "node:crypto";
import { type TextModelSource } from "./text-model-source.ts";
export const TEXT_FACTS_PARSER_VERSION = "text-model-markdown-v1";
export type TextProvider = "openai" | "gemini";
export type TextApiFamily = "responses" | "generate-content";
export interface TextFactSource {
    readonly url: string;
    readonly sha256: string;
    readonly observedAt: string;
}
export interface TextMediaInputRate {
    readonly inputMicros: number;
    readonly cachedInputMicros: number | null;
    readonly source: TextFactSource;
}
export type TextMediaInputKind = "image" | "video" | "audio";
export interface TextModelFacts {
    readonly provider: TextProvider;
    readonly model: string;
    readonly apiFamily: TextApiFamily;
    readonly rates: {
        readonly currency: "USD";
        readonly per: "1M tokens";
        readonly inputMicros: number;
        readonly cachedInputMicros: number | null;
        readonly cacheWriteMicros: number | null;
        readonly outputMicros: number;
        readonly validUntil: string | null;
        readonly longContextAboveInputTokens: number | null;
        readonly longContextInputMultiplier: number | null;
        readonly longContextCachedInputMultiplier: number | null;
        readonly longContextOutputMultiplier: number | null;
    };
    readonly mediaInputRates?: Readonly<Partial<Record<TextMediaInputKind, TextMediaInputRate>>>;
    readonly limits: {
        readonly contextTokens: number | null;
        readonly maxInputTokens: number | null;
        readonly maxOutputTokens: number;
    };
    readonly structuredOutput: true;
    readonly thinking: {
        readonly billedAsOutput: boolean;
        readonly boundedByOutputCap: boolean;
        readonly canDisable: boolean | null;
    };
    readonly source: TextFactSource & {
        readonly parserVersion: string;
    };
    readonly rateSource: TextFactSource;
    readonly thinkingSource: TextFactSource;
    readonly revision: string;
}
export type TextFactsResult = {
    readonly ok: true;
    readonly facts: TextModelFacts;
} | {
    readonly ok: false;
    readonly reason: string;
};
export interface TextModelDocument {
    readonly provider: TextProvider;
    readonly model: string;
    readonly page: string;
    readonly rates?: string;
    readonly guide: string;
}
const OPENAI_GUIDE = "https://developers.openai.com/api/docs/guides/reasoning.md";
const GEMINI_GUIDE = "https://ai.google.dev/gemini-api/docs/thinking";
const GEMINI_PRICING = "https://ai.google.dev/gemini-api/docs/pricing";
const OPENAI_PAGE = /^https:\/\/developers\.openai\.com\/api\/docs\/models\/[a-z0-9.-]+\.md$/;
const GEMINI_PAGE = /^https:\/\/ai\.google\.dev\/gemini-api\/docs\/models\/[a-z0-9.-]+$/;
export const sha256Text = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
class Refusal extends Error {
}
function refuse(reason: string): never {
    throw new Refusal(reason);
}
function verified(source: TextModelSource, allowed: RegExp | string, label: string): void {
    const inAllowlist = typeof allowed === "string" ? source.url === allowed : allowed.test(source.url);
    if (!inAllowlist)
        refuse(`${label} ${source.url} is outside the allowlist`);
    if (sha256Text(source.text) !== source.sha256)
        refuse(`${label} ${source.url} changed: its text no longer matches its sha256`);
    if (!Number.isFinite(Date.parse(source.observedAt)))
        refuse(`${label} ${source.url} has no observation time`);
}
function sourceRef(source: TextModelSource): TextFactSource {
    return { url: source.url, sha256: source.sha256, observedAt: source.observedAt };
}
export function parseTextModelCapabilities(provider: TextProvider, model: string, page: TextModelSource): Partial<Record<"readsImages" | "readsVideo" | "readsAudio" | "structuredOutput", true>> {
    try {
        verified(page, provider === "openai" ? OPENAI_PAGE : GEMINI_PAGE, "the model page");
        const text = page.text;
        if (provider === "openai") {
            const id = /^Model ID: `([^`]+)`$/m.exec(text)?.[1];
            const snapshot = /^- Default snapshot: `([^`]+)`$/m.exec(text)?.[1];
            if (id !== model && snapshot !== model)
                return {};
            const input = /^- Input modalities: ([^\n]+)$/m.exec(text)?.[1] ?? "";
            return {
                ...(/\bimage\b/i.test(input) ? { readsImages: true as const } : {}),
                ...(/\bvideo\b/i.test(input) ? { readsVideo: true as const } : {}),
                ...(/\baudio\b/i.test(input) ? { readsAudio: true as const } : {}),
                ...(/^- structured_outputs$/m.test(text) ? { structuredOutput: true as const } : {}),
            };
        }
        const code = /Model code[\s\S]{0,400}?`([a-z0-9][a-z0-9.-]*)`/.exec(text)?.[1];
        if (code !== model)
            return {};
        const input = /\*\*Inputs\*\*\s*([^\n]+)/.exec(text)?.[1] ?? "";
        return {
            ...(/\bimages?\b/i.test(input) ? { readsImages: true as const } : {}),
            ...(/\bvideo\b/i.test(input) ? { readsVideo: true as const } : {}),
            ...(/\baudio\b/i.test(input) ? { readsAudio: true as const } : {}),
            ...(/\*\*Structured outputs\*\*\]\(\/docs\/structured-output\)[\s\S]{0,80}?type="supported"/.test(text)
                ? { structuredOutput: true as const } : {}),
        };
    }
    catch (error) {
        if (error instanceof Refusal)
            return {};
        throw error;
    }
}
function microsOf(decimal: string): number {
    const [whole = "", fraction = ""] = decimal.split(".");
    if (!/^\d+$/.test(whole) || (fraction !== "" && !/^\d+$/.test(fraction)) || fraction.length > 6)
        refuse(`rate ${decimal} is not a dollar amount this parser reads`);
    const value = Number(whole) * 1000000 + Number(fraction.padEnd(6, "0"));
    if (!Number.isSafeInteger(value) || value <= 0)
        refuse(`rate ${decimal} is not a positive amount`);
    return value;
}
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
function isoDate(text: string): string {
    const match = /^([A-Za-z]+) (\d{1,2}), (\d{4})$/.exec(text.trim());
    const month = match ? MONTHS.indexOf(match[1] ?? "") + 1 : 0;
    if (match === null || month < 1)
        refuse(`date "${text}" is not one this parser reads`);
    return `${match[3]}-${String(month).padStart(2, "0")}-${String(Number(match[2])).padStart(2, "0")}`;
}
function dayAfter(iso: string): string {
    const [year = 0, month = 0, day = 0] = iso.split("-").map(Number);
    return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
}
function single(text: string, pattern: RegExp, what: string): string | undefined {
    const matches = [...text.matchAll(pattern)];
    if (matches.length > 1)
        refuse(`${what} is stated ${matches.length} times`);
    return matches[0]?.[1];
}
function intOf(value: string | undefined): number | undefined {
    if (value === undefined)
        return undefined;
    const number = Number(value.replaceAll(",", ""));
    return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}
const plain = (text: string): string => text.replaceAll("`", "").replace(/\s+/g, " ");
interface OpenAIRates {
    readonly inputMicros: number;
    readonly cachedInputMicros: number;
    readonly cacheWriteMicros: number | null;
    readonly outputMicros: number;
    readonly longContextAboveInputTokens: number | null;
    readonly longContextInputMultiplier: number | null;
    readonly longContextCachedInputMultiplier: number | null;
    readonly longContextOutputMultiplier: number | null;
}
const OPENAI_TIER_FOOTNOTE = /^- (?:Batch|Flex|Fast mode|Ultrafast mode|Regional processing|GPT-6\.1 Sol uses|The table shows Standard prices)\b/;
interface OpenAIFootnotes {
    cacheFactor: boolean;
    cacheShares: number[];
    cacheWriteStated: number[];
    longRelative: {
        cached: boolean;
    } | undefined;
    longAbsolute: {
        input: number;
        cached: number;
        output: number;
    } | undefined;
}
function openAIFootnotes(section: string): OpenAIFootnotes {
    const state: OpenAIFootnotes = { cacheFactor: false, cacheShares: [], cacheWriteStated: [], longRelative: undefined, longAbsolute: undefined };
    for (const line of section.split("\n").filter((item) => item.startsWith("- "))) {
        if (OPENAI_TIER_FOOTNOTE.test(line))
            continue;
        let match: RegExpExecArray | null;
        if ((match = /^- (?:API prompts|Prompts) with (?:more than |>)272K input tokens are priced at 2x input( and cache rates)? and 1\.5x output for the full request\.$/.exec(line))) {
            if (state.longRelative !== undefined)
                refuse("the long-context footnote is stated twice");
            state.longRelative = { cached: match[1] !== undefined };
        }
        else if ((match = /^- For requests with more than 272K input tokens, Standard prices per 1M tokens are \$([\d.]+) for input, \$([\d.]+) for cached input, and \$([\d.]+) for output\.$/.exec(line))) {
            if (state.longAbsolute !== undefined)
                refuse("the long-context price footnote is stated twice");
            state.longAbsolute = { input: microsOf(match[1]!), cached: microsOf(match[2]!), output: microsOf(match[3]!) };
        }
        else if (/^- Cache writes are billed at 1\.25x the uncached input token rate\.$/.test(line)) {
            state.cacheFactor = true;
        }
        else if ((match = /^- Cache-write prices shown use 30-minute retention\. Standard cache writes cost \$([\d.]+) per million tokens for 30-minute retention and \$([\d.]+) for 12-hour retention, before long-context adjustments\.$/.exec(line))) {
            state.cacheWriteStated.push(microsOf(match[1]!), microsOf(match[2]!));
        }
        else if ((match = /^- Short-context cache writes cost \$([\d.]+) per 1M tokens for 30 minutes or \$([\d.]+) per 1M tokens for 12 hours\.$/.exec(line))) {
            state.cacheWriteStated.push(microsOf(match[1]!), microsOf(match[2]!));
        }
        else if ((match = /^- Cached input tokens are priced at (\d+)% of the uncached input token rate\.$/.exec(line))) {
            state.cacheShares.push(Number(match[1]));
        }
        else {
            refuse(`an OpenAI pricing footnote this parser does not read: ${line.slice(0, 120)}`);
        }
    }
    return state;
}
function openAIRates(text: string): OpenAIRates {
    const section = /^### Text tokens\n([\s\S]*?)(?=\n## )/m.exec(text)?.[1];
    if (section === undefined)
        refuse("no Text tokens pricing section");
    const rows = new Map<string, number>();
    for (const line of section.split("\n")) {
        if (line === "" || line.startsWith("- ") || /^\| (?:Metric \| Price \| Unit|--- \| ---: \| ---) \|$/.test(line))
            continue;
        const match = /^\| (Input|Cached input|Cache writes|Output) \| \$(\d+(?:\.\d+)?) \| 1M tokens \|$/.exec(line);
        if (match === null)
            refuse(`an OpenAI pricing row this parser does not read: ${line.slice(0, 120)}`);
        if (rows.has(match[1]!))
            refuse(`${match[1]} is priced twice`);
        rows.set(match[1]!, microsOf(match[2]!));
    }
    const inputMicros = rows.get("Input");
    const cachedInputMicros = rows.get("Cached input");
    const outputMicros = rows.get("Output");
    if (inputMicros === undefined || cachedInputMicros === undefined || outputMicros === undefined)
        refuse("the Input, Cached input and Output rates must all be stated");
    const footnotes = openAIFootnotes(section);
    for (const share of footnotes.cacheShares) {
        if (cachedInputMicros * 100 !== inputMicros * share)
            refuse(`cached input ${cachedInputMicros} is not ${share}% of input ${inputMicros}`);
    }
    const tableCacheWrite = rows.get("Cache writes");
    const factorCacheWrite = footnotes.cacheFactor ? (inputMicros * 5) / 4 : undefined;
    if (factorCacheWrite !== undefined && !Number.isSafeInteger(factorCacheWrite))
        refuse("the 1.25x cache-write rate is not a whole micro-USD");
    if (footnotes.cacheWriteStated.length > 0 && tableCacheWrite !== undefined && !footnotes.cacheWriteStated.includes(tableCacheWrite)) {
        refuse("the cache-write row is not one of its retention prices");
    }
    if (factorCacheWrite !== undefined && tableCacheWrite !== undefined && tableCacheWrite !== factorCacheWrite)
        refuse("the cache-write row disagrees with its 1.25x footnote");
    const cacheWrites = [tableCacheWrite, factorCacheWrite, ...footnotes.cacheWriteStated].filter((value): value is number => value !== undefined);
    const cacheWriteMicros = cacheWrites.length === 0 ? null : Math.max(...cacheWrites);
    let longContextAboveInputTokens: number | null = null;
    let longContextInputMultiplier: number | null = null;
    let longContextCachedInputMultiplier: number | null = null;
    let longContextOutputMultiplier: number | null = null;
    if (footnotes.longRelative !== undefined) {
        longContextAboveInputTokens = 272000;
        longContextInputMultiplier = 2;
        longContextCachedInputMultiplier = footnotes.longRelative.cached ? 2 : null;
        longContextOutputMultiplier = 1.5;
    }
    if (footnotes.longAbsolute !== undefined) {
        if (footnotes.longRelative !== undefined)
            refuse("the long-context statement appears in two forms");
        longContextAboveInputTokens = 272000;
        longContextInputMultiplier = footnotes.longAbsolute.input / inputMicros;
        longContextCachedInputMultiplier = footnotes.longAbsolute.cached / cachedInputMicros;
        longContextOutputMultiplier = footnotes.longAbsolute.output / outputMicros;
    }
    return { inputMicros, cachedInputMicros, cacheWriteMicros, outputMicros, longContextAboveInputTokens, longContextInputMultiplier, longContextCachedInputMultiplier, longContextOutputMultiplier };
}
function openAICanDisable(text: string): boolean | null {
    const list = /[Rr]easoning\.effort supports:? ([^.]+)\./.exec(plain(text))?.[1];
    if (list === undefined)
        return null;
    return list.split(/,| and /).map((item) => item.replace(/\(default\)/, "").trim()).includes("none");
}
function parseOpenAI(model: string, page: TextModelSource, guide: TextModelSource): TextFactsResult {
    const text = page.text;
    if (/^Status: (?:Deprecated|Shut down)$/m.test(text))
        refuse("the OpenAI page states the model is deprecated or shut down");
    if (!/^- Output modalities: text$/m.test(text))
        refuse("the OpenAI page does not state text as the only output");
    if (!/^\| Responses \| `v1\/responses` \| Supported \|$/m.test(text))
        refuse("the OpenAI page does not state Responses support");
    if (!/^- structured_outputs$/m.test(text))
        refuse("the OpenAI page does not state structured output");
    const snapshot = single(text, /^- Default snapshot: `([^`]+)`$/gm, "the default snapshot");
    if (snapshot !== model)
        refuse(`the OpenAI page states snapshot ${String(snapshot)}, not ${model}`);
    const contextTokens = intOf(single(text, /^- ([\d,]+) context window$/gm, "the context window"));
    const maxInputTokens = intOf(single(text, /^- Maximum input tokens: ([\d,]+)$/gm, "the maximum input tokens"));
    const maxOutputTokens = intOf(single(text, /^- ([\d,]+) max output tokens$/gm, "the maximum output tokens"));
    if (contextTokens === undefined || maxInputTokens === undefined || maxOutputTokens === undefined)
        refuse("a context, input or output token limit is missing");
    if (!/^- Reasoning token support$/m.test(text))
        refuse("the OpenAI page does not state reasoning support");
    const rates = openAIRates(text);
    const guideText = plain(guide.text);
    if (!/billed as \[output tokens\]\(https:\/\/openai\.com\/api\/pricing\)/.test(guideText))
        refuse("the OpenAI reasoning guide does not state reasoning tokens are billed as output");
    if (!/limit the total number of tokens the model generates, including reasoning tokens/.test(guideText))
        refuse("the OpenAI reasoning guide does not state max_output_tokens bounds reasoning");
    const base = {
        provider: "openai" as const,
        model,
        apiFamily: "responses" as const,
        rates: { currency: "USD" as const, per: "1M tokens" as const, ...rates, validUntil: null },
        limits: { contextTokens, maxInputTokens, maxOutputTokens },
        structuredOutput: true as const,
        thinking: { billedAsOutput: true, boundedByOutputCap: true, canDisable: openAICanDisable(text) },
        source: { ...sourceRef(page), parserVersion: TEXT_FACTS_PARSER_VERSION },
        rateSource: sourceRef(page),
        thinkingSource: sourceRef(guide),
    };
    return { ok: true, facts: { ...base, revision: sha256Text(JSON.stringify(base)) } };
}
interface PriceAmount {
    readonly micros: number;
    readonly modalities: string | null;
    readonly band: "<=200k" | ">200k" | null;
    readonly until: string | null;
    readonly starting: string | null;
}
const STORAGE = /\$[\d.]+ \/ 1,000,000 tokens per hour \(storage price\)(?: (?:through|starting) [A-Za-z]+ \d{1,2}, \d{4}\.?)?/g;
const AMOUNT = /\$([\d.]+)(, prompts (<=|>) 200k(?: tokens)?)?(?: \(([a-z /,]+)\))?/g;
const DATE_CLAUSE = /(through|starting) ([A-Za-z]+ \d{1,2}, \d{4})\.?/g;
function priceCell(cell: string): PriceAmount[] {
    const text = cell.replace(STORAGE, " ").replace("Implicit caching only (explicit caching is not supported).", " ").replace(/\s+/g, " ").trim();
    if (text === "" || text === "Not available")
        return [];
    const amounts = [...text.matchAll(AMOUNT)];
    const dates = [...text.matchAll(DATE_CLAUSE)];
    const leftover = text.replace(AMOUNT, " ").replace(DATE_CLAUSE, " ").replace(/[.,\s]/g, "");
    if (leftover !== "")
        refuse(`a Gemini price this parser does not read: ${text.slice(0, 140)}`);
    const priced: PriceAmount[] = amounts.map((match) => ({
        micros: microsOf(match[1]!),
        modalities: match[4] ?? null,
        band: match[3] === undefined ? null : match[3] === "<=" ? "<=200k" : ">200k",
        until: null,
        starting: null,
    }));
    for (const date of dates) {
        const index = amounts.map((match) => match.index ?? 0).filter((at) => at < (date.index ?? 0)).length - 1;
        if (index < 0)
            refuse(`a date in a Gemini price has no amount before it: ${text.slice(0, 140)}`);
        const iso = isoDate(date[2]!);
        priced[index] = date[1] === "through" ? { ...priced[index]!, until: iso } : { ...priced[index]!, starting: iso };
    }
    return priced;
}
interface GeminiPrice {
    readonly micros: number;
    readonly highMicros: number | null;
    readonly until: string | null;
}
function geminiPrice(amounts: PriceAmount[], row: string): GeminiPrice {
    if (amounts.length === 0)
        refuse(`${row} is not available`);
    if (amounts.some((amount) => amount.band !== null)) {
        const low = amounts.find((amount) => amount.band === "<=200k");
        const high = amounts.find((amount) => amount.band === ">200k");
        if (amounts.length !== 2 || low === undefined || high === undefined)
            refuse(`${row} has a prompt band this parser does not read`);
        if (amounts.some((amount) => amount.until !== null || amount.starting !== null))
            refuse(`${row} combines a prompt band with a dated change`);
        return { micros: low.micros, highMicros: high.micros, until: null };
    }
    const dated = amounts.find((amount) => amount.until !== null);
    if (dated !== undefined) {
        const next = amounts[amounts.indexOf(dated) + 1];
        if (next === undefined || next.starting !== dayAfter(dated.until!))
            refuse(`${row} has a scheduled change that does not begin the day after its current price ends`);
        return { micros: dated.micros, highMicros: null, until: dated.until };
    }
    if (amounts.length === 1) {
        const only = amounts[0]!;
        if (only.modalities !== null && !/\btext\b/.test(only.modalities))
            refuse(`${row} is priced for audio input only`);
        return { micros: only.micros, highMicros: null, until: null };
    }
    const textPrices = amounts.filter((amount) => amount.modalities !== null && /\btext\b/.test(amount.modalities));
    if (amounts.length !== 2 || textPrices.length !== 1)
        refuse(`${row} has more than one price this parser cannot choose between`);
    return { micros: textPrices[0]!.micros, highMicros: null, until: null };
}
function geminiStandardRows(section: string, model: string): Map<string, string[]> {
    const start = section.indexOf('{% tab title="Standard" %}');
    const end = section.indexOf('{% tab title="Batch" %}', start);
    if (start < 0 || end < 0)
        refuse(`the pricing section for ${model} has no Standard tab`);
    const rows: string[][] = [];
    let current: string[] = [];
    for (const raw of section.slice(start, end).split("\n")) {
        const line = raw.trim();
        if (line === "---") {
            rows.push(current);
            current = [];
        }
        else if (line.startsWith("* ")) {
            current.push(line.slice(2));
        }
        else if (line !== "" && !line.startsWith("{%") && current.length > 0) {
            current[current.length - 1] = `${current[current.length - 1]} ${line}`;
        }
    }
    rows.push(current);
    const labelled = new Map<string, string[]>();
    for (const row of rows) {
        const label = row[0];
        if (label === undefined || label === "Feature")
            continue;
        if (/^(?:Input price|Output price \(including thinking tokens\)|Context caching price)/.test(label)) {
            if (labelled.has(label))
                refuse(`${model} states the ${label} row twice`);
            labelled.set(label, row);
        }
    }
    return labelled;
}
interface GeminiPricing {
    readonly input: GeminiPrice;
    readonly cached: GeminiPrice | null;
    readonly output: GeminiPrice;
    readonly outputIncludesThinking: boolean;
    readonly mediaInput: Readonly<Partial<Record<TextMediaInputKind, GeminiPrice>>>;
    readonly mediaCached: Readonly<Partial<Record<TextMediaInputKind, GeminiPrice>>>;
}
function parseGeminiPricing(pricing: TextModelSource, model: string): GeminiPricing {
    const heading = new RegExp(`^## [^\\n]*\\{% id="${model.replaceAll(".", "\\.")}" %\\}$`, "m").exec(pricing.text);
    if (heading === null)
        refuse(`the pricing page has no section for ${model}`);
    const bodyStart = heading.index + heading[0].length;
    const next = pricing.text.indexOf("\n## ", bodyStart);
    const rows = geminiStandardRows(pricing.text.slice(bodyStart, next < 0 ? undefined : next), model);
    const rowNamed = (prefix: string): [
        string,
        string[]
    ] | undefined => [...rows.entries()].find(([label]) => label.startsWith(prefix));
    const input = rowNamed("Input price");
    const output = rowNamed("Output price");
    const cached = rowNamed("Context caching price");
    if (input === undefined || output === undefined)
        refuse(`${model} states no standard input or output price`);
    const priceOf = (row: string[], label: string): GeminiPrice => geminiPrice(priceCell(row.slice(2).join(" ")), `${model} ${label}`);
    const cachedAmounts = cached === undefined ? [] : priceCell(cached[1].slice(2).join(" "));
    const mediaPrices = (amounts: PriceAmount[]): Partial<Record<TextMediaInputKind, GeminiPrice>> => {
        const prices: Partial<Record<TextMediaInputKind, GeminiPrice>> = {};
        for (const kind of ["image", "video", "audio"] as const) {
            const matching = amounts.filter((amount) => amount.modalities?.split(/[ /,]+/).includes(kind));
            if (matching.length === 0)
                continue;
            try {
                prices[kind] = geminiPrice(matching.map((amount) => ({ ...amount, modalities: "text" })), `${model} ${kind}`);
            }
            catch (error) {
                if (!(error instanceof Refusal))
                    throw error;
            }
        }
        return prices;
    };
    return {
        input: priceOf(input[1], "input"),
        cached: cachedAmounts.length === 0 ? null : priceOf(cached![1], "cached input"),
        output: priceOf(output[1], "output"),
        mediaInput: mediaPrices(priceCell(input[1].slice(2).join(" "))),
        mediaCached: mediaPrices(cachedAmounts),
        outputIncludesThinking: output[0].includes("(including thinking tokens)"),
    };
}
function parseGemini(model: string, page: TextModelSource, pricing: TextModelSource, guide: TextModelSource): TextFactsResult {
    const text = page.text;
    const code = /Model code[\s\S]{0,400}?`([a-z0-9][a-z0-9.-]*)`/.exec(text)?.[1];
    if (code !== model)
        refuse(`the Gemini page states model code ${String(code)}, not ${model}`);
    if (/\[deprecated\]\(|has been shut down|was shut down/.test(text))
        refuse(`the Gemini page states ${model} is deprecated or shut down`);
    if (!/\*\*Output\*\* Text/.test(text))
        refuse("the Gemini page does not state text as the output");
    if (!/\*\*Structured outputs\*\*\]\(\/docs\/structured-output\)[\s\S]{0,80}?type="supported"/.test(text))
        refuse("the Gemini page does not state structured output");
    if (!/\*\*Thinking\*\*\]\(\/docs\/thinking\)[\s\S]{0,160}?type="supported"/.test(text))
        refuse("the Gemini page does not state thinking support");
    const inputLimit = intOf(/Input token limit\*\* ([\d,]+)/.exec(text)?.[1]);
    const unified = intOf(/Context window \(unified input and output token limit\)\*\* ([\d,]+)/.exec(text)?.[1]);
    const maxOutputTokens = intOf(/(?:Output token limit|Max output)\*\* ([\d,]+)/.exec(text)?.[1]);
    if (maxOutputTokens === undefined)
        refuse("the Gemini page states no output token limit");
    if (inputLimit === undefined && unified === undefined)
        refuse("the Gemini page states no input or context limit");
    const priced = parseGeminiPricing(pricing, model);
    if (!priced.outputIncludesThinking)
        refuse(`the output price of ${model} does not include thinking tokens`);
    if (!/max_output_tokens applies to the combined total of thinking tokens and output tokens/.test(plain(guide.text))) {
        refuse("the Gemini thinking guide does not state max_output_tokens bounds thinking");
    }
    const priced3 = [priced.input, priced.output, priced.cached].filter((price): price is GeminiPrice => price !== null);
    const validUntils = new Set(priced3.map((price) => price.until));
    if (validUntils.size !== 1)
        refuse(`the input, output and cache prices of ${model} change on different dates`);
    const banded = priced3.filter((price) => price.highMicros !== null).length;
    if (banded !== 0 && banded !== priced3.length)
        refuse(`${model} has a prompt-length band on some prices only`);
    const multiplier = (price: GeminiPrice | null): number | null => (price === null || price.highMicros === null ? null : price.highMicros / price.micros);
    const mediaInputRates: Partial<Record<TextMediaInputKind, TextMediaInputRate>> = {};
    for (const kind of ["image", "video", "audio"] as const) {
        const input = priced.mediaInput[kind];
        if (input === undefined || input.until !== priced.input.until || (input.highMicros !== null) !== (priced.input.highMicros !== null))
            continue;
        const cached = priced.mediaCached[kind];
        mediaInputRates[kind] = {
            inputMicros: input.micros,
            cachedInputMicros: cached !== undefined && cached.until === input.until && (cached.highMicros !== null) === (input.highMicros !== null) ? cached.micros : null,
            source: sourceRef(pricing),
        };
    }
    const base = {
        provider: "gemini" as const,
        model,
        apiFamily: "generate-content" as const,
        rates: {
            currency: "USD" as const,
            per: "1M tokens" as const,
            inputMicros: priced.input.micros,
            cachedInputMicros: priced.cached?.micros ?? null,
            cacheWriteMicros: null,
            outputMicros: priced.output.micros,
            validUntil: [...validUntils][0] ?? null,
            longContextAboveInputTokens: banded > 0 ? 200000 : null,
            longContextInputMultiplier: multiplier(priced.input),
            longContextCachedInputMultiplier: multiplier(priced.cached),
            longContextOutputMultiplier: multiplier(priced.output),
        },
        mediaInputRates,
        limits: { contextTokens: unified ?? null, maxInputTokens: inputLimit ?? null, maxOutputTokens },
        structuredOutput: true as const,
        thinking: { billedAsOutput: true, boundedByOutputCap: true, canDisable: null },
        source: { ...sourceRef(page), parserVersion: TEXT_FACTS_PARSER_VERSION },
        rateSource: sourceRef(pricing),
        thinkingSource: sourceRef(guide),
    };
    return { ok: true, facts: { ...base, revision: sha256Text(JSON.stringify(base)) } };
}
export function parseTextModelFacts(candidate: TextModelDocument, documents: {
    readonly page: TextModelSource;
    readonly rates?: TextModelSource;
    readonly guide: TextModelSource;
}): TextFactsResult {
    try {
        const pageAllowlist = candidate.provider === "openai" ? OPENAI_PAGE : GEMINI_PAGE;
        verified(documents.page, pageAllowlist, "the model page");
        verified(documents.guide, candidate.provider === "openai" ? OPENAI_GUIDE : GEMINI_GUIDE, "the thinking guide");
        if (candidate.provider === "openai") {
            if (documents.rates !== undefined)
                refuse("OpenAI rates come from the model page, so no pricing document belongs to it");
            return parseOpenAI(candidate.model, documents.page, documents.guide);
        }
        if (documents.rates === undefined)
            refuse("the Gemini pricing page is missing");
        verified(documents.rates, GEMINI_PRICING, "the pricing page");
        return parseGemini(candidate.model, documents.page, documents.rates, documents.guide);
    }
    catch (error) {
        if (error instanceof Refusal)
            return { ok: false, reason: error.message };
        throw error;
    }
}
export interface TextModelFactData {
    readonly candidates: readonly TextModelDocument[];
    readonly sources: Readonly<Record<string, TextModelSource>>;
}
export function lookupTextModelFacts(provider: TextProvider, model: string, data: TextModelFactData): TextFactsResult {
    const candidate = data.candidates.find((item) => item.provider === provider && item.model === model);
    if (candidate === undefined)
        return { ok: false, reason: `${provider} ${model} is not a text-model candidate` };
    try {
        const sourceOf = (url: string): TextModelSource => data.sources[url] ?? refuse(`no captured document for ${url}`);
        return parseTextModelFacts(candidate, {
            page: sourceOf(candidate.page),
            ...(candidate.rates === undefined ? {} : { rates: sourceOf(candidate.rates) }),
            guide: sourceOf(candidate.guide),
        });
    }
    catch (error) {
        if (error instanceof Refusal)
            return { ok: false, reason: error.message };
        throw error;
    }
}
