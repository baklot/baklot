import { createHash } from "node:crypto";
import { MODEL_CAPABILITIES } from "../../../../packages/core/src/provider-catalog-entry.ts";
import type { DepartmentId, RubricVersion } from "../../../../packages/core/src/domain.ts";
import { PROVIDER_CATEGORIES } from "../../../../packages/core/src/provider-records.ts";
import { hostedContentDigest } from "../../../../packages/pipeline/src/hosted/intent.ts";
import type { StudioPackCode } from "../../../../packages/pipeline/src/hosted/studio/pack/api.ts";

// Invented prices and limits used only by the wire fakes. These are not vendor prices.
const observedAt = "2026-12-01T00:00:00Z";
const source = { kind: "measurement" as const, observedAt, title: "Synthetic wire fixture" };
const fact = <T>(value: T) => ({ value, source });
const unknown = { unknown: true } as const;
const model = "gpt-5.4-mini-2026-03-17";
const page = "https://developers.openai.com/api/docs/models/gpt-5.4-mini-2026-03-17.md";
const guide = "https://developers.openai.com/api/docs/guides/reasoning.md";
const pageText = `- Output modalities: text\n| Responses | \`v1/responses\` | Supported |\n- structured_outputs\n- Default snapshot: \`${model}\`\n- 100,000 context window\n- Maximum input tokens: 90,000\n- 10,000 max output tokens\n- Reasoning token support\nReasoning.effort supports none.\n### Text tokens\n| Metric | Price | Unit |\n| --- | ---: | --- |\n| Input | $0.10 | 1M tokens |\n| Cached input | $0.01 | 1M tokens |\n| Output | $0.20 | 1M tokens |\n## End\n`;
const guideText = "Reasoning tokens are billed as [output tokens](https://openai.com/api/pricing). Set max_output_tokens to limit the total number of tokens the model generates, including reasoning tokens.";
const document = (url: string, text: string) => ({ url, text, observedAt, sha256: createHash("sha256").update(text).digest("hex") });
const record = (name: string) => ({ name, summary: "Synthetic wire fixture", site: unknown, signUp: unknown, keysPage: unknown, priceIndexRoutes: [] });
export const providerData: StudioPackCode["providerData"] = {
 records: { openai: record("OpenAI"), gemini: record("Gemini"), fal: record("fal"), kie: record("KIE"), oxen: record("Oxen"), atlasCloud: record("Atlas Cloud") },
 affiliates: {}, oxen: [{ id: "wan-v3-0-video", minSeconds: 1, maxSeconds: 30, resolutions: null, seedParameter: false, costPerSecond: 0.01, costPerSecondByResolution: null }],
 categories: PROVIDER_CATEGORIES.map(({ id, serviceCapabilities }) => ({ id, label: id, sentence: "Synthetic wire fixture.", serviceCapabilities, referenceJob: { inputTokens: 100, outputTokens: 100 }, referenceWords: "Synthetic test request", facts: ["structuredOutput"] })),
 text: { candidates: [{ provider: "openai", model, page, guide }], sources: { [page]: document(page, pageText), [guide]: document(guide, guideText) } },
};

/** Render profiles used only with the synthetic test command registry. */
export const renderData: StudioPackCode["render"] = {
 "ffmpeg/image-to-video": { scripts: [] },
 "ffmpeg/transcribe-audio": { scripts: [] },
 "ffmpeg/version": { scripts: [] },
};

/** A deliberately synthetic, fake-only model and its complete fact derivations. */
export function textCatalogFile() {
 const base = {
  schemaVersion: 1, provider: "openai", model, name: "Synthetic text model", identity: unknown,
  quoteRate: fact({ amountMicroUsd: 100000, outputAmountMicroUsd: 200000, unit: "per_million_input_tokens", tier: "synthetic" }),
  operationClasses: ["change-interpretation", "agent-authoring", "gate-instrument"],
  capabilities: Object.fromEntries(MODEL_CAPABILITIES.map((key) => [key, key === "structuredOutput" ? fact(true) : unknown])),
  limits: { durationSeconds: unknown, aspectRatios: unknown, resolutions: unknown, inputBytes: unknown, promptChars: unknown },
  language: { protocols: fact(["responses"]), inputModalities: fact(["text"]), outputModalities: fact(["text"]), contextTokens: fact(100000), inputTokens: fact(90000), outputTokens: fact(10000), rateCard: fact({ inputMicros: 100000, outputMicros: 200000 }), actualRateCard: unknown },
  outputHosts: unknown, rate: { requestsPerMinute: unknown, concurrentJobs: unknown }, region: unknown,
  licence: { commercialUse: fact("allowed") }, deprecation: fact({ status: "active" }),
  listPrice: fact({ amountMicroUsd: 100000, outputAmountMicroUsd: 200000, unit: "per_million_input_tokens" }),
 };
 const entry = { ...base, revision: hostedContentDigest(base) };
 const pointers = ["/quoteRate", "/capabilities/structuredOutput", "/licence/commercialUse", "/deprecation", "/listPrice", ...["protocols", "inputModalities", "outputModalities", "contextTokens", "inputTokens", "outputTokens", "rateCard"].map((key) => `/language/${key}`)];
 return { schemaVersion: 1, provider: "openai", entries: [entry], derivations: { [model]: pointers.map((pointer) => ({ fact: pointer, from: ["synthetic"] })) }, findings: [] };
}


/** Synthetic image and video models for fake-backed media tests. */
export function mediaCatalogFiles() {
 const models = [
  { provider: "fal", model: "fal-ai/flux/dev", classes: ["poc-study", "board-study", "shot-still"], unit: "per_image", capabilities: [] },
  { provider: "fal", model: "fal-ai/flux-pro/kontext", classes: ["still-edit"], unit: "per_image", capabilities: ["imageEdit"] },
  { provider: "atlasCloud", model: "kwaivgi/kling-v3.0-pro/image-to-video", classes: ["shot-video"], unit: "per_second_output", capabilities: ["startFrame", "imageToVideo"] },
  { provider: "atlasCloud", model: "suno/chirp-v6", classes: ["temp-score", "score"], unit: "per_request", capabilities: [] },
  { provider: "kie", model: "kling-3.0/video", classes: ["shot-video"], unit: "per_second_output", capabilities: ["startFrame", "imageToVideo"] },
  { provider: "kie", model: "suno/v6", classes: ["temp-score", "score"], unit: "per_request", capabilities: [] },
  { provider: "kie", model: "suno/v6_mini", classes: ["temp-score", "score"], unit: "per_request", capabilities: [] },
  { provider: "oxen", model: "wan-v3-0-video", classes: ["shot-video"], unit: "per_second_output", capabilities: ["startFrame", "imageToVideo"] },
 ] as const;
 const byProvider = new Map<string, { schemaVersion: 1; provider: string; entries: { model: string; provider: string; revision: string }[]; derivations: Record<string, unknown>; findings: never[] }>();
 for (const { provider, model, classes, unit, capabilities } of models) {
  const base = {
   schemaVersion: 1, provider, model, name: "Synthetic media model", identity: unknown,
   quoteRate: fact({ amountMicroUsd: 10000, unit, tier: "synthetic" }),
   operationClasses: classes,
   capabilities: Object.fromEntries(MODEL_CAPABILITIES.map((key) => [key, (capabilities as readonly string[]).includes(key) ? fact(true) : unknown])),
   limits: { durationSeconds: fact({ min: 1, max: 30 }), aspectRatios: fact(["16:9"]), resolutions: fact([{ width: 1280, height: 720 }]), inputBytes: unknown, promptChars: unknown },
   outputHosts: unknown, rate: { requestsPerMinute: unknown, concurrentJobs: unknown }, region: unknown,
   licence: { commercialUse: fact("allowed") }, deprecation: fact({ status: "active" }),
   listPrice: fact({ amountMicroUsd: 10000, unit }),
  };
  const entry = { ...base, revision: hostedContentDigest(base) };
  const pointers = ["/quoteRate", "/limits/durationSeconds", "/limits/aspectRatios", "/limits/resolutions", "/licence/commercialUse", "/deprecation", "/listPrice", ...capabilities.map((key) => `/capabilities/${key}`)];
  let file = byProvider.get(provider);
  if (file === undefined) {
   file = { schemaVersion: 1, provider, entries: [], derivations: {}, findings: [] };
   byProvider.set(provider, file);
  }
  file.entries.push(entry);
  file.derivations[model] = pointers.map((pointer) => ({ fact: pointer, from: ["synthetic"] }));
 }
 return Object.fromEntries([...byProvider].map(([provider, file]) => {
  file.entries.sort((a, b) => a.model < b.model ? -1 : a.model > b.model ? 1 : 0);
  return [`catalog/${provider}.json`, file];
 }));
}

// t2-r2: synthetic review rubric for fake-backed tests.
export const reviewData: StudioPackCode["review"] = {
 semanticGate: null,
 rubric: {
  id: "synthetic",
  version: "1.0.0" as RubricVersion,
  description: "Synthetic review fixture",
  departments: ["character_consistency", "text_integrity"].map((id) => ({
   id: id as DepartmentId,
   title: id, question: "Does the image satisfy the request?", passCriteria: "The request is satisfied.", failIndicators: ["The request is not satisfied."],
  })),
 },
};

// t2-s3: synthetic graph evidence for engine gate and binding tests.
import starterEvidence from "../../../../packs/starter/content/evidence.json";

const fixtureEvidenceNodes = [
 ["shot-plan", "intent", "intent", "plan", "plan-preflight", "production-plan"],
 ["shot-plan", "intent", "intent", "plan", "plan-preflight-new-checks", "production-plan"],
 ["shot-plan", "intent", "intent", "plan", "canon-guard", "production-plan"],
 ["shot-plan", "intent", "intent", "plan", "series-inheritance-digest", "production-plan"],
 ["shot-plan", "intent", "intent", "plan", "shared-inheritance-digest", "production-plan"],
 ["shot-plan", "intent", "intent", "plan", "authoring-checks", "production-plan"],
 ["shot-plan", "intent", "intent", "plan", "intro-conformance", "production-plan"],
 ["storyboard", "intent", "intent", "board", "board-index", "board"],
 ["storyboard", "intent", "intent", "greenlight", "fixture-greenlight", "production-plan"],
 ["animatic", "intent", "intent", "animatic", "fixture-animatic", "animatic"],
 ["screening", "intent", "intent", "screening", "fixture-screening", "animatic"],
 ["sources", "shot", "shot/{shotId}", "still", "fixture-still", "shot-still/{shotId}/{n}"],
 ["shot-review", "shot", "shot/{shotId}", "technical", "fixture-technical", "take/{shotId}/{n}"],
 ["cut-review", "cut", "cut", "review", "fixture-cut", "cut-proxy"],
 ["bridges", "passage", "passage/{passageId}", "bridge_continuity", "passage-join-instruments", "passage/{passageId}"],
 ["package", "deliver", "deliver", "package", "fixture-package", "production-plan"],
] as const;

export const fixtureEvidence = {
 ...starterEvidence,
 nodes: [
  ...starterEvidence.nodes,
  ...fixtureEvidenceNodes.map(([station, unitKind, unit, gate, instrument, selector]) => ({
   afterBase: 0,
   node: { station, unitKind, unit, gate, instrument, authority: "instrument" as const, decides: "required" as const, media: ["document"], inputs: [{ selector, edge: "binds" }] },
  })),
 ],

};