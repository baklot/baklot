import { describe, expect, test } from "bun:test";
import { OPERATION_CLASSES, type OperationClass } from "../../core/src/operation-classes.ts";
import { MODEL_CAPABILITIES, type CatalogEntry, type Fact, type QuoteRate } from "../../core/src/provider-catalog-entry.ts";
import { selectProvider, type ProviderSelection, type SelectionInput, type SelectionQuote } from "../../core/src/provider-selection.ts";
import type { StudioMediaRequest } from "../../pipeline/src/hosted/studio/contract.ts";
import { loadProviderCatalog } from "../../pipeline/src/hosted/provider-catalog.ts";
import { quoteFromRate, SERVICE_CAPABILITY } from "../src/studio/quote-source.ts";

const unknown = { unknown: true } as const;
const source = { kind: "provider_document", observedAt: "2026-11-16" } as const;
const yes: Fact<boolean> = { value: true, source };
const input = { artifactId: "take", revision: 1, digest: `sha256:${"a".repeat(64)}`, mediaType: "video/mp4", durationSeconds: 1.001 };
const base = { schemaVersion: 1 as const, provider: "kie", model: "model" };
const image: StudioMediaRequest = { ...base, operationClass: "poc-study", kind: "image", prompt: "Scene", steering: [], width: 1000, height: 1001, aspect: "1:1" };
const edit: StudioMediaRequest = { ...base, operationClass: "shot-edit", kind: "video_edit", base: input, instruction: "Move", area: null };
const lip: StudioMediaRequest = { ...base, operationClass: "lip-sync", kind: "lip_sync", video: input, audio: { ...input, artifactId: "voice", mediaType: "audio/wav", durationSeconds: 2.5 } };
const speech: StudioMediaRequest = { ...base, operationClass: "final-voice", kind: "speech", text: "A😀", voice: { provider: "elevenLabs", id: "voice" }, languageCode: null, settings: null };
const sound: StudioMediaRequest = { ...base, operationClass: "sound-effect", kind: "sound_effect", description: "Wind", durationSeconds: 1 };
const mesh: StudioMediaRequest = { ...base, operationClass: "model-3d", kind: "mesh", images: [{ ...input, mediaType: "image/png", durationSeconds: null }], textured: false };

function entry(rate: QuoteRate, model = "model", provider = "kie"): CatalogEntry {
 return {
  schemaVersion: 1, provider, model, name: model, identity: unknown, quoteRate: { value: rate, source }, operationClasses: ["shot-edit"],
  capabilities: Object.fromEntries(MODEL_CAPABILITIES.map((key) => [key, yes])) as CatalogEntry["capabilities"],
  limits: { durationSeconds: unknown, aspectRatios: unknown, resolutions: unknown, inputBytes: unknown, promptChars: unknown },
  outputHosts: unknown, rate: { requestsPerMinute: unknown, concurrentJobs: unknown }, region: unknown,
  licence: { commercialUse: { value: "allowed", source } }, deprecation: unknown, listPrice: unknown, revision: `sha256:${"b".repeat(64)}`,
 };
}
const rate = (unit: QuoteRate["unit"], amountMicroUsd: number): QuoteRate => ({ unit, amountMicroUsd, tier: "default" });

describe("provider-facts upper bounds", () => {
 test("matches each signed tariff capability to the operation class", () => {
  const mismatches = Object.entries(SERVICE_CAPABILITY).flatMap(([operationClass, capability]) =>
   OPERATION_CLASSES[operationClass as OperationClass].serviceCapabilities.some((declared) => declared === capability)
    ? [] : [`${operationClass}: ${capability}`]);
  expect(mismatches).toEqual([]);
 });
 test("rounds every supported unit up at its boundary and counts Unicode code points", () => {
  expect(quoteFromRate(entry(rate("per_image", 17)), image)).toBe(17);
  expect(quoteFromRate(entry(rate("per_megapixel", 1)), image)).toBe(2);
  expect(quoteFromRate(entry(rate("per_second_output", 1)), edit)).toBe(2);
  expect(quoteFromRate(entry(rate("per_minute_output", 61)), sound)).toBe(2);
  expect(quoteFromRate(entry(rate("per_request", 13)), sound)).toBe(13);
  expect(quoteFromRate(entry(rate("per_output", 19)), mesh)).toBe(19);
  expect(quoteFromRate(entry(rate("per_model", 23)), mesh)).toBe(23);
  expect(quoteFromRate(entry(rate("per_1k_characters", 501)), speech)).toBe(2);
  expect(quoteFromRate(entry(rate("per_1k_characters", 1000)), speech)).toBe(2);
 });
 test("token rates are not guessed for a media request", () => {
  expect(quoteFromRate(entry(rate("per_million_input_tokens", 1000)), speech)).toBeNull();
  expect(quoteFromRate(entry(rate("per_million_output_tokens", 1000)), speech)).toBeNull();
 });
 test("lip sync bounds both measured inputs and never guesses a missing duration", () => {
  // KIE says output follows the audio, looping or trimming the video: https://docs.kie.ai/market/volcengine/video-to-video-lip-sync.md
  expect(quoteFromRate(entry(rate("per_second_output", 100)), lip)).toBe(250);
  expect(quoteFromRate(entry(rate("per_second_output", 100)), { ...lip, audio: { ...lip.audio, durationSeconds: null } })).toBeNull();
  expect(quoteFromRate(entry(rate("per_second_output", 100)), { ...edit, base: { ...edit.base, durationSeconds: null } })).toBeNull();
  expect(quoteFromRate(entry(rate("per_request", 100)), { ...edit, base: { ...edit.base, durationSeconds: null } })).toBeNull();
  expect(quoteFromRate(entry(rate("per_second_output", 100)), { ...lip, video: { ...lip.video, durationSeconds: -1 } })).toBeNull();
 });
 test("unknown rates and unsourced KIE edit models are excluded, and textured Hunyuan never uses a white-mesh rate", () => {
  expect(quoteFromRate({ ...entry(rate("per_image", 10)), quoteRate: unknown }, image)).toBeNull();
  for (const model of ["happyhorse/video-edit", "wan/2-7-videoedit", "google/gemini-omni-flash-1-2"]) {
   const actual = loadProviderCatalog().entry("kie", model);
   expect(actual).toBeDefined();
   expect(quoteFromRate(actual!, edit)).toBeNull();
   const candidate = { provider: "kie", model };
   const selection = selectProvider({ accountId: "account", candidates: [candidate], rule: { mode: "cheapest_eligible", permitted: [candidate], fallback: false, estimates: false }, requirements: { generatorProhibited: false, capabilities: [], limits: {}, commercialUse: false }, catalog: { kind: "consulted", revision: "catalog", entries: [actual!], nowDate: "2026-11-16" }, credentials: [{ provider: "kie", state: "active" }], quotes: [], maxOperationMicroUsd: 1000, budgets: { kind: "not_consulted" } });
   expect(selection.status === "refused" ? null : selection.considered[0]?.excluded?.code).toBe("no_quote");
  }
  expect(quoteFromRate(entry(rate("per_model", 10), "fal-ai/hunyuan3d/v2", "fal"), { ...mesh, textured: true })).toBeNull();
 });
 test("textured Hunyuan uses both sourced white rate and multiplier", () => {
  const hunyuan = entry(rate("per_model", 999), "fal-ai/hunyuan3d/v2", "fal");
  const textured = { ...mesh, textured: true };
  const white = { value: 100, source };
  const multiplier = { value: 3, source };
  expect(quoteFromRate({ ...hunyuan, meshWhiteRate: white, meshTexturedMultiplier: multiplier }, textured)).toBe(300);
  expect(quoteFromRate({ ...hunyuan, meshWhiteRate: white, meshTexturedMultiplier: { ...multiplier, value: 4 } }, textured)).toBe(400);
  expect(quoteFromRate({ ...hunyuan, meshWhiteRate: white }, textured)).toBeNull();
  expect(quoteFromRate({ ...hunyuan, meshTexturedMultiplier: multiplier }, textured)).toBeNull();
 });
 test("selection compares task totals across different units rather than listed rates", () => {
  const bySecond = entry(rate("per_second_output", 100), "seconds", "kie");
  const byRequest = entry(rate("per_request", 150), "request", "fal");
  const candidates = [{ provider: "kie", model: "seconds" }, { provider: "fal", model: "request" }];
  const quotes: SelectionQuote[] = [bySecond, byRequest].map((item) => ({ provider: item.provider, model: item.model, ref: item.model, accountId: "account", maximumMicroUsd: quoteFromRate(item, { ...edit, base: { ...input, durationSeconds: 2 } })!, source: "provider_facts", current: true }));
  const selection: SelectionInput = { accountId: "account", candidates, rule: { mode: "cheapest_eligible", permitted: candidates, fallback: false, estimates: false }, requirements: { generatorProhibited: false, capabilities: [], limits: {}, commercialUse: true }, catalog: { kind: "consulted", revision: "catalog", entries: [bySecond, byRequest], nowDate: "2026-11-16" }, credentials: candidates.map((item) => ({ provider: item.provider, state: "active" })), quotes, maxOperationMicroUsd: 1000, budgets: { kind: "not_consulted" } };
  const result = selectProvider(selection);
  expect(quotes.map((quote) => quote.maximumMicroUsd)).toEqual([200, 150]);
  expect(result.status).toBe("selected");
  if (result.status === "selected") expect(result.chosen.model).toBe("request");
  const byMegapixel = entry(rate("per_megapixel", 100), "megapixel", "kie");
  const byImage = entry(rate("per_image", 150), "image", "fal");
  const imageRequest: StudioMediaRequest = { ...image, width: 2000, height: 1000 };
  const imageEntries = [byMegapixel, byImage];
  const imageCandidates = imageEntries.map(({ provider, model }) => ({ provider, model }));
  const imageQuotes: SelectionQuote[] = imageEntries.map((item) => ({ provider: item.provider, model: item.model, ref: item.model, accountId: "account", maximumMicroUsd: quoteFromRate(item, imageRequest)!, source: "provider_facts", current: true }));
  const imageResult = selectProvider({ ...selection, candidates: imageCandidates, rule: { ...selection.rule, permitted: imageCandidates }, catalog: { kind: "consulted", revision: "catalog", entries: imageEntries, nowDate: "2026-11-16" }, quotes: imageQuotes });
  expect(imageQuotes.map((quote) => quote.maximumMicroUsd)).toEqual([200, 150]);
  expect(imageResult.status === "selected" ? imageResult.chosen.model : null).toBe("image");
 });
});

describe("sound effects on a commercial production, on the real catalog", () => {
 const catalog = loadProviderCatalog();
 const effects = (): CatalogEntry[] => catalog.forClass("sound-effect").filter((item) => item.provider === "elevenLabs");
 const effectRequest = (model: string, durationSeconds: number): StudioMediaRequest => ({ ...base, provider: "elevenLabs", model, operationClass: "sound-effect", kind: "sound_effect", description: "Wind", durationSeconds });
 function pick(entries: readonly CatalogEntry[], commercialUse: boolean, seconds: number): ProviderSelection {
  const candidates = entries.map(({ provider, model }) => ({ provider, model }));
  const quotes: SelectionQuote[] = entries.flatMap((item) => {
   const maximumMicroUsd = quoteFromRate(item, effectRequest(item.model, seconds));
   return maximumMicroUsd === null ? [] : [{ provider: item.provider, model: item.model, ref: item.model, accountId: "account", maximumMicroUsd, source: "provider_facts" as const, current: true }];
  });
  return selectProvider({
   accountId: "account", candidates, rule: { mode: "cheapest_eligible", permitted: candidates, fallback: false, estimates: false },
   requirements: { generatorProhibited: false, capabilities: OPERATION_CLASSES["sound-effect"].requiredCapabilities, limits: {}, commercialUse },
   catalog: { kind: "consulted", revision: catalog.revision, entries, nowDate: "2026-12-01" },
   credentials: [{ provider: "elevenLabs", state: "active" }], quotes, maxOperationMicroUsd: 1_000_000, budgets: { kind: "not_consulted" },
  });
 }
 const codes = (selection: ProviderSelection): (string | undefined)[] => selection.status === "refused" ? [] : selection.considered.map((item) => item.excluded?.code);

 test("a commercial production selects an ElevenLabs effects model and quotes the rate times the seconds, rounded up", () => {
  expect(effects().map((item) => item.model)).toEqual(["eleven_text_to_sound_v2", "eleven_text_to_sound_v3"]);
  const v3 = effects().find((item) => item.model === "eleven_text_to_sound_v3")!;
  expect(v3.quoteRate).toMatchObject({ value: { amountMicroUsd: 120_000, unit: "per_minute_output" } });
  expect(quoteFromRate(v3, effectRequest(v3.model, 7))).toBe(14_000);
  // 120000 micro-USD per minute for 3.00001 seconds is 6000.02, which rounds up.
  expect(quoteFromRate(v3, effectRequest(v3.model, 3.00001))).toBe(6_001);
  const selection = pick(effects(), true, 3.00001);
  expect(selection.status).toBe("selected");
  if (selection.status !== "selected") throw new Error("expected a selected offer");
  expect({ provider: selection.chosen.provider, model: selection.chosen.model, maximumMicroUsd: selection.chosen.quote.maximumMicroUsd }).toEqual({ provider: "elevenLabs", model: "eleven_text_to_sound_v3", maximumMicroUsd: 6_001 });
 });
 test("the other effects model is allowed for commercial work but has no quote rate, so it is not picked", () => {
  const v2 = effects().find((item) => item.model === "eleven_text_to_sound_v2")!;
  expect(v2.licence.commercialUse).toMatchObject({ value: "allowed", source: { kind: "owner_decision", basis: "published_terms", decision: "docs/decisions/0019-provider-categories-and-launch-routes.md#D14" } });
  expect(v2.quoteRate).toEqual({ unknown: true });
  expect(codes(pick(effects(), true, 3))).toEqual(["no_quote", undefined]);
 });
 test("with the commercial-use fact unknown, a commercial production is refused every effects model and a non-commercial one is not", () => {
  const unknownLicence = effects().map((item): CatalogEntry => ({ ...item, licence: { ...item.licence, commercialUse: unknown } }));
  const commercial = pick(unknownLicence, true, 3);
  expect(commercial.status).not.toBe("selected");
  expect(codes(commercial)).toEqual(["licence_unknown", "licence_unknown"]);
  expect(pick(unknownLicence, false, 3).status).toBe("selected");
 });
});
