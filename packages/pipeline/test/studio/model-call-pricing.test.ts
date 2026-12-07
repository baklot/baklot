import { describe, expect, test } from "bun:test";
import { lookupTextModelFacts } from "../../../providers/src/text-model-facts.ts";
import { loadStudioPack } from "../../src/hosted/studio/pack/load.ts";
import { interpretationQuote, quoteRefusal, rateGeminiInterpretationReceipt } from "../../src/hosted/studio/interpretation-pricing.ts";

const result = lookupTextModelFacts("gemini", "gemini-3.1-flash-lite", loadStudioPack().code.providerData.text);
if (!result.ok) throw new Error(result.reason);
const facts = result.facts;
const today = "2026-11-12";

function receipt(usageMetadata: unknown): Uint8Array {
 return new TextEncoder().encode(JSON.stringify({ modelVersion: facts.model, responseId: "response", usageMetadata }));
}

const usage = {
 promptTokenCount: 1000, cachedContentTokenCount: 60, candidatesTokenCount: 50, thoughtsTokenCount: 20, totalTokenCount: 1070,
 promptTokensDetails: [{ modality: "TEXT", tokenCount: 400 }, { modality: "IMAGE", tokenCount: 200 }, { modality: "VIDEO", tokenCount: 100 }, { modality: "AUDIO", tokenCount: 300 }],
 cacheTokensDetails: [{ modality: "TEXT", tokenCount: 20 }, { modality: "IMAGE", tokenCount: 10 }, { modality: "AUDIO", tokenCount: 30 }],
 candidatesTokensDetails: [{ modality: "TEXT", tokenCount: 50 }],
};

describe("model-call priced input and output", () => {
 test("the captured source keeps separate rates for pictures, video and sound", () => {
  expect(facts.mediaInputRates?.image).toMatchObject({ inputMicros: 250_000, cachedInputMicros: 25_000, source: { url: "https://ai.google.dev/gemini-api/docs/pricing" } });
  expect(facts.mediaInputRates?.video).toMatchObject({ inputMicros: 250_000, cachedInputMicros: 25_000 });
  expect(facts.mediaInputRates?.audio).toMatchObject({ inputMicros: 500_000, cachedInputMicros: 50_000 });
  const generic = lookupTextModelFacts("gemini", "gemini-3.8-flash", loadStudioPack().code.providerData.text);
  if (!generic.ok) throw new Error(generic.reason);
  expect(generic.facts.mediaInputRates?.audio).toBeUndefined();
  expect(quoteRefusal(generic.facts, today, { modalities: ["audio"] })).toBe("no sourced audio input rate");
 });

 test("the bound uses the largest eligible input price and the requested output cap", () => {
  const input = { countedInput: 1000, today, modalities: ["audio"] as const };
  const low = interpretationQuote(facts, { ...input, outputCap: 4096 });
  const high = interpretationQuote(facts, { ...input, outputCap: 8192 });
  expect(high).toBe(Math.ceil((1000 * 500_000 + 8192 * 1_500_000) / 1_000_000));
  expect(high).toBeGreaterThan(low!);
  expect(interpretationQuote({ ...facts, mediaInputRates: {} }, { ...input, outputCap: 8192 })).toBeNull();
 });

 test("mixed usage is rated by each sourced rate, including its cached tokens", () => {
  const rated = rateGeminiInterpretationReceipt(receipt(usage), facts, { model: facts.model, responseId: "response", modalities: ["image", "video", "audio"] });
  const numerator = 380n * 250_000n + 190n * 250_000n + 100n * 250_000n + 270n * 500_000n + 20n * 25_000n + 10n * 25_000n + 30n * 50_000n + 70n * 1_500_000n;
  expect(rated?.exactMicroUsdNumerator).toBe(numerator.toString());
  expect(rated?.ledgerMicros).toBe(Number((numerator + 999_999n) / 1_000_000n));
  expect(rated?.provisional).toBe(true);
 });

 test("missing breakdowns, an unsourced rate, and unexpected media leave the cost pending", () => {
  const media = { model: facts.model, responseId: "response", modalities: ["image", "video", "audio"] as const };
  const { promptTokensDetails: _missing, ...withoutDetails } = usage;
  expect(rateGeminiInterpretationReceipt(receipt(withoutDetails), facts, media)).toBeNull();
  expect(rateGeminiInterpretationReceipt(receipt(usage), { ...facts, mediaInputRates: { image: facts.mediaInputRates!.image!, video: facts.mediaInputRates!.video! } }, media)).toBeNull();
  const unsourced = { ...facts.mediaInputRates!.audio!, source: { ...facts.mediaInputRates!.audio!.source, sha256: "" } };
  const changed = { ...facts, mediaInputRates: { ...facts.mediaInputRates, audio: unsourced } };
  expect(quoteRefusal(changed, today, { modalities: ["audio"] })).toBe("no sourced audio input rate");
  expect(rateGeminiInterpretationReceipt(receipt(usage), changed, media)).toBeNull();
  expect(rateGeminiInterpretationReceipt(receipt(usage), facts, { model: facts.model, responseId: "response" })).toBeNull();
 });

 test("OpenAI image input cannot be settled at an unrelated text price", () => {
  const openai = lookupTextModelFacts("openai", "gpt-5.4-mini-2026-03-17", loadStudioPack().code.providerData.text);
  if (!openai.ok) throw new Error(openai.reason);
  const priced = { ...openai.facts, mediaInputRates: { image: { ...facts.mediaInputRates!.image!, inputMicros: openai.facts.rates.inputMicros + 1 } } };
  expect(quoteRefusal(priced, today, { modalities: ["image"] })).toBe("no separable image usage rate");
  expect(interpretationQuote(priced, { countedInput: 1000, today, modalities: ["image"] })).toBeNull();
 });
});
