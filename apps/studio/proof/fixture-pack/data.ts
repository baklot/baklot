import { createHash } from "node:crypto";
import { MODEL_CAPABILITIES } from "../../../../packages/core/src/provider-catalog-entry.ts";
import type { DepartmentId, RubricVersion } from "../../../../packages/core/src/domain.ts";
import { PROVIDER_CATEGORIES } from "../../../../packages/core/src/provider-records.ts";
import { hostedContentDigest } from "../../../../packages/pipeline/src/hosted/intent.ts";
import type { StudioPackCode } from "../../../../packages/pipeline/src/hosted/studio/pack/api.ts";
import { z } from "zod";
import { studioDigest } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { createRequire } from "node:module";
import { studioBoardIndexSchema } from "../../../../packages/pipeline/src/hosted/studio/board-index-record.ts";
import type { studioArtifactCurrency as StudioArtifactCurrency } from "../../../../packages/pipeline/src/hosted/studio/graph.ts";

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
// t2-a1: fake Gemini documentation drives the public image-read tests.
const geminiModel = "gemini-3.5-flash-lite";
const geminiPage = `https://ai.google.dev/gemini-api/docs/models/${geminiModel}`;
const geminiGuide = "https://ai.google.dev/gemini-api/docs/thinking";
const geminiPricing = "https://ai.google.dev/gemini-api/docs/pricing";
const geminiPageText = `Model code \`${geminiModel}\`\n**Output** Text\n[**Structured outputs**](/docs/structured-output) type="supported"\n[**Thinking**](/docs/thinking) type="supported"\nInput token limit** 100,000\nOutput token limit** 20,000`;
const geminiPricingText = `## Synthetic {% id="${geminiModel}" %}\n{% tab title="Standard" %}\n* Input price\n* Free\n* $0.10 (text), $0.10 (image / video / audio)\n---\n* Output price (including thinking tokens)\n* Free\n* $0.20\n---\n{% tab title="Batch" %}`;
const geminiGuideText = "max_output_tokens applies to the combined total of thinking tokens and output tokens";
const record = (name: string) => ({ name, summary: "Synthetic wire fixture", site: unknown, signUp: unknown, keysPage: unknown, priceIndexRoutes: [] });
export const providerData: StudioPackCode["providerData"] = {
 records: { openai: record("OpenAI"), gemini: record("Gemini"), fal: record("fal"), kie: record("KIE"), oxen: record("Oxen"), atlasCloud: record("Atlas Cloud"), elevenLabs: record("ElevenLabs") },
 affiliates: {}, oxen: [{ id: "wan-v3-0-video", minSeconds: 1, maxSeconds: 30, resolutions: null, seedParameter: false, costPerSecond: 0.01, costPerSecondByResolution: null }],
 categories: PROVIDER_CATEGORIES.map(({ id, serviceCapabilities }) => ({ id, label: id, sentence: "Synthetic wire fixture.", serviceCapabilities, referenceJob: { inputTokens: 100, outputTokens: 100 }, referenceWords: "Synthetic test request", facts: ["structuredOutput"] })),
 text: { candidates: [{ provider: "openai", model, page, guide }, { provider: "gemini", model: geminiModel, page: geminiPage, guide: geminiGuide, rates: geminiPricing }], sources: { [page]: document(page, pageText), [guide]: document(guide, guideText), [geminiPage]: document(geminiPage, geminiPageText), [geminiGuide]: document(geminiGuide, geminiGuideText), [geminiPricing]: document(geminiPricing, geminiPricingText) } },
};

/** Render profiles used only with the synthetic test command registry. */
export const renderData: StudioPackCode["render"] = {
 "ffmpeg/image-to-video": { scripts: [] },
 "ffmpeg/transcribe-audio": { scripts: [] },
 "ffmpeg/version": { scripts: [] },
 // t2-r1: probe command for render-worker request validation.
 "ffprobe/streams": { scripts: [] },
 "ffprobe/shared-picture-dimensions": { scripts: [] },
 // t2-w1: synthetic passage render profiles use the test command registry.
 "ffprobe/review-count": { scripts: [] },
 "ffmpeg/passage-still": { scripts: [] },
 "ffmpeg/shared-mark-scale": { scripts: [] },
 "ffmpeg/shared-picture-frame": { scripts: [] },
 "ffprobe/shared-product-duration": { scripts: [] },
 "ffmpeg/shared-product-reference": { scripts: [] },
 "ffmpeg/shared-product-samples": { scripts: [] },
 "ffprobe/audio-duration": { scripts: [] },
 "ffmpeg/contact-sheet": { scripts: [] },
 "ffmpeg/trim": { scripts: [] },
 "ffmpeg/speed": { scripts: [] },
 "ffmpeg/crop": { scripts: [] },
 "ffmpeg/reframe": { scripts: [] },
 "ffmpeg/colour": { scripts: [] },
 "ffmpeg/reel-picture-segment": { scripts: [] },
 "ffmpeg/reel-audio-segment": { scripts: [] },
 "blender/normalize-model": { scripts: [], measuredRefusal: { report: "report", output: "output" }, validateRefusal: (report) => typeof report === "object" && report !== null && "kind" in report && report.kind === "normalize-model" },
 "imagemagick/shared-mark-raster": {
  scripts: [],
  prepare: async (job) => {
   if (job.inputs.some((input) => input.mediaType !== "image/svg+xml")) throw new Error("invalid mark");
  },
 },
};

// t2-r1: the fake audio instrument skips words only when no transcript was requested.
export const inspectionSkips: StudioPackCode["inspectionSkips"] = {
 audio_duration_transcript_continuity: {
  words: { reason: "no_expected_transcript", applies: (input: unknown) => typeof input === "object" && input !== null && "words" in input && input.words === null },
 },
};

// t2-a1: synthetic checks used by the public Checks and delivery fixtures.
export const fixtureInstruments: StudioPackCode["instruments"] = {
 "still-decode-dimensions": {
  kind: "media", name: "Fixture dimensions", labels: { size: "Size" }, judged: [],
  subject: () => ({ subjects: [] }),
  operation: (subject, run) => run.measure.measure({ operation: "fixture-dimensions", subject, checks: run.checks, judge: run.judge, scope: run.scope }),
 },
 "still-forbidden-text": {
  kind: "media", name: "Fixture text", labels: { text: "Text" }, judged: ["text"], meter: "gate-instrument",
  reads: { image: {
   instructions: "Classify visible text.", reasons: ["text_present"], maxOutputTokens: 256,
   classified: {
    answerSchema: { type: "object", properties: { classification: { type: "string" }, confidence: { type: "number" }, explanation: { type: "string" } }, required: ["classification", "confidence", "explanation"], additionalProperties: false },
    question: () => "Is text visible?",
    classify: (answer, _input, checks) => {
     if (typeof answer !== "object" || answer === null || Array.isArray(answer) || typeof answer.classification !== "string") return { unavailable: "invalid answer" };
     const present = answer.classification !== "none";
     return checks.map((check) => ({ check, result: present ? "fail" as const : "pass" as const, reasons: present ? ["text_present"] : [], values: {} }));
    },
   },
  } },
  subject: () => ({ subjects: [] }),
  expand: (subject, run) => [{ operation: "fixture-text", subject, checks: run.checks, judge: run.judge, meter: "gate-instrument" }],
  operation: (subject, run) => run.measure.measure({ operation: "fixture-text", subject, checks: run.checks, judge: run.judge, meter: "gate-instrument", scope: run.scope }),
 },
 "package-inspection": {
  kind: "media", name: "Fixture package", labels: { spec: "Specification" }, judged: [],
  subject: () => ({ subjects: [{ medium: "document", files: [], input: {}, documents: [] }] }),
  operation: (subject, run) => run.measure.measure({ operation: "fixture-package", subject, checks: run.checks, judge: run.judge, scope: run.scope }),
 },
};

// t2-w3: resolve the synthetic shot still into a measurable image subject.
import type { StudioBindingState, StudioUnitRef } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
function fixtureStillSubject(state: StudioBindingState, unit: StudioUnitRef) {
 const prefix = `shot-still/${unit.params.shotId}/`;
 const artifact = [...state.artifacts.values()].filter((item) => item.artifactId.startsWith(prefix)).sort((a, b) => b.revision - a.revision)[0];
 return { subjects: artifact ? [{ medium: "image" as const, files: [{ role: "still", digest: artifact.digest, label: artifact.artifactId, ref: { artifactId: artifact.artifactId, revision: artifact.revision } }], input: null, documents: [] }] : [] };
}

const fixtureBoardInputSchema = z.object({
 planReady: z.boolean(), board: studioBoardIndexSchema.nullable(), boardDigest: z.string().nullable(), boardCurrent: z.boolean(),
 shots: z.array(z.object({ shotId: z.string(), textOnly: z.boolean() }).strict()),
 studies: z.array(z.object({ artifactId: z.string(), revision: z.number(), digest: z.string(), current: z.boolean() }).strict()),
}).strict();

/** The actual board, plan and current study pointers the fixture instrument checks. */
export function fixtureBoardInput(state: StudioBindingState): z.infer<typeof fixtureBoardInputSchema> {
 const { studioArtifactCurrency } = createRequire(import.meta.url)("../../../../packages/pipeline/src/hosted/studio/graph.ts") as { studioArtifactCurrency: typeof StudioArtifactCurrency };
 const board = state.artifacts.get("board");
 const shots = state.plan.ok ? state.plan.plan.shots.map((shot) => ({
  shotId: shot.id,
  textOnly: state.plan.ok && state.plan.plan.prohibitions.some((item) => item.kind === "generated_imagery" && (item.scope === "production" || item.shotId === shot.id)),
 })) : [];
 const studies = shots.flatMap(({ shotId }) => {
  const artifactId = `board-study/${shotId}`, artifact = state.artifacts.get(artifactId);
  return artifact === undefined ? [] : [{ artifactId, revision: artifact.revision, digest: artifact.digest, current: studioArtifactCurrency(state, artifactId).current }];
 });
 return { planReady: state.plan.ok, board: board?.boardIndex ?? null, boardDigest: board?.digest ?? null,
  boardCurrent: board !== undefined && studioArtifactCurrency(state, "board").current, shots, studies };
}

/** Reject missing, stale, retired or wrong-shot studies rather than granting a board pass by fixture. */
export function checkFixtureBoard(input: unknown) {
 const parsed = fixtureBoardInputSchema.safeParse(input);
 const reasons: string[] = [];
 if (!parsed.success) reasons.push("invalid board-check input");
 else {
  const { planReady, board, boardDigest, boardCurrent, shots, studies } = parsed.data;
  if (!planReady || shots.length === 0) reasons.push("the current shot plan is missing");
  if (board === null || boardDigest === null) reasons.push("the board index is missing");
  else {
   if (studioDigest(board) !== boardDigest || !boardCurrent) reasons.push("the board index is stale");
   if (board.entries.length !== shots.length) reasons.push("the board does not name exactly the plan shots");
   for (const shot of shots) {
    const entry = board.entries.find((item) => item.shotId === shot.shotId);
    if (!entry || entry.textOnly !== shot.textOnly) { reasons.push(`${shot.shotId}: board entry missing or incorrect`); continue; }
    if (shot.textOnly) continue;
    const ref = entry.study;
    const study = studies.find((item) => item.artifactId === `board-study/${shot.shotId}`);
    if (ref === null || !study || ref.artifactId !== study.artifactId || ref.revision !== study.revision || ref.digest !== study.digest || !study.current
      || board.retiredStudies.some((item) => item.study.artifactId === ref.artifactId && item.study.revision === ref.revision && item.study.digest === ref.digest)) {
     reasons.push(`${shot.shotId}: the indexed study is missing, stale or retired`);
    }
   }
  }
 }
 const result = reasons.length === 0 ? "pass" as const : "fail" as const;
 return { instrument: "board-index", result, checks: [{ instrument: "board-index", check: "valid", result, reasons }] };
}

/**
 * The proof's board instrument. Only the proof's pack registers it (`createFixturePack({ proofInstruments: true })`). Unit tests share this
 * module's instrument registry, where a board gate would change their plan gates.
 */
export const proofInstruments = {
 "board-index": {
  name: "Board index", labels: { valid: "Current same-shot studies" }, controlsFile: "board-index.json", input: "state",
  run: (state: StudioBindingState) => checkFixtureBoard(fixtureBoardInput(state)), runControl: checkFixtureBoard,
 },
};
Object.assign(fixtureInstruments["still-decode-dimensions"]!, { subject: fixtureStillSubject });
Object.assign(fixtureInstruments["still-forbidden-text"]!, { subject: fixtureStillSubject });
Object.assign(fixtureInstruments["still-decode-dimensions"]!, { labels: { decodes: "Decodes" } });
Object.assign(fixtureInstruments, {
 "fixture-still": {
  name: "Fixture still", labels: { spec: "Specification" }, controlsFile: "fixture-still.json", input: "state",
  run: () => ({ instrument: "fixture-still", result: "pass", checks: [{ instrument: "fixture-still", check: "spec", result: "pass", reasons: [] }] }),
  runControl: () => ({ instrument: "fixture-still", result: "pass", checks: [{ instrument: "fixture-still", check: "spec", result: "pass", reasons: [] }] }),
 },
 "fixture-technical": {
  name: "Fixture technical", labels: { spec: "Specification" }, controlsFile: "fixture-technical.json", input: "state",
  run: () => ({ instrument: "fixture-technical", result: "pass", checks: [{ instrument: "fixture-technical", check: "spec", result: "pass", reasons: [] }] }),
  runControl: () => ({ instrument: "fixture-technical", result: "pass", checks: [{ instrument: "fixture-technical", check: "spec", result: "pass", reasons: [] }] }),
 },
});


import starterManifest from "../../../../packs/starter/pack.json";
export const fixtureManifest = {
 ...starterManifest,
 instruments: { ...starterManifest.instruments, ...Object.fromEntries(Object.keys(fixtureInstruments).map((id) => [id, { module: "index.ts" }])) },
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
 // t2-s1: let the synthetic text model serve agent review as well as authoring.
 base.operationClasses.push("model-review");
 const entry = { ...base, revision: hostedContentDigest(base) };
 const pointers = ["/quoteRate", "/capabilities/structuredOutput", "/licence/commercialUse", "/deprecation", "/listPrice", ...["protocols", "inputModalities", "outputModalities", "contextTokens", "inputTokens", "outputTokens", "rateCard"].map((key) => `/language/${key}`)];
 // t2-x4: a model with an unknown listed price exercises the unpriced provider page.
 const unpricedBase = { ...base, model: "synthetic-unpriced", name: "Synthetic unpriced model", listPrice: unknown };
 const unpriced = { ...unpricedBase, revision: hostedContentDigest(unpricedBase) };
 return { schemaVersion: 1, provider: "openai", entries: [entry, unpriced], derivations: { [model]: pointers.map((pointer) => ({ fact: pointer, from: ["synthetic"] })), [unpriced.model]: pointers.filter((pointer) => pointer !== "/listPrice").map((pointer) => ({ fact: pointer, from: ["synthetic"] })) }, findings: [] };
}

// t2-a1: a fake-priced image reader for checks against the in-process Gemini transport.
export function geminiCatalogFile() {
 const sourceEntry = textCatalogFile().entries[0]!;
 const { revision: _revision, ...base } = sourceEntry;
 const synthetic = {
  ...base, provider: "gemini", model: geminiModel,
  capabilities: { ...base.capabilities, readsImages: fact(true), readsVideo: fact(true), readsAudio: fact(true) },
  limits: { ...base.limits, inputBytes: fact(256 * 1024 * 1024) },
  language: { ...base.language, protocols: fact(["generateContent"]), inputModalities: fact(["text", "image", "video", "audio"]), outputTokens: fact(20000) },
 };
 const entry = { ...synthetic, revision: hostedContentDigest(synthetic) };
 const pointers = ["/quoteRate", "/capabilities/structuredOutput", "/capabilities/readsImages", "/capabilities/readsVideo", "/capabilities/readsAudio", "/limits/inputBytes", "/licence/commercialUse", "/deprecation", "/listPrice", ...["protocols", "inputModalities", "outputModalities", "contextTokens", "inputTokens", "outputTokens", "rateCard"].map((key) => `/language/${key}`)];
 return { schemaVersion: 1, provider: "gemini", entries: [entry], derivations: { [geminiModel]: pointers.map((pointer) => ({ fact: pointer, from: ["synthetic"] })) }, findings: [] };
}


/** Synthetic image and video models for fake-backed media tests. */
export function mediaCatalogFiles() {
 const models = [
  { provider: "fal", model: "fal-ai/flux/dev", classes: ["poc-study", "board-study", "shot-still"], unit: "per_image", capabilities: [] },
  { provider: "fal", model: "fal-ai/flux-pro/kontext", classes: ["still-edit"], unit: "per_image", capabilities: ["imageEdit"] },
  // t2-s2: competing still and unknown-capability video offers for admission tests.
  { provider: "fal", model: "fal-ai/flux/synthetic-alternate", classes: ["shot-still"], unit: "per_image", capabilities: [] },
  { provider: "fal", model: "fal-ai/synthetic-video", classes: ["shot-video"], unit: "per_second_output", capabilities: [] },
  // t2-s2: alternate still route for synthetic escalation tests.
  { provider: "atlasCloud", model: "atlas:black-forest-labs/flux-dev", classes: ["poc-study", "board-study", "shot-still"], unit: "per_image", capabilities: [] },
  { provider: "atlasCloud", model: "kwaivgi/kling-v3.0-pro/image-to-video", classes: ["shot-video"], unit: "per_second_output", capabilities: ["startFrame", "imageToVideo"] },
  { provider: "atlasCloud", model: "suno/chirp-v6", classes: ["temp-score", "score"], unit: "per_request", capabilities: [] },
  // t2-w2: a synthetic speech candidate for the unverified hosted result route.
  { provider: "atlasCloud", model: "elevenlabs/v3/text-to-speech", classes: ["final-voice"], unit: "per_1k_characters", capabilities: [] },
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
  // t2-s1: cover the synthetic production's full-HD request as well as 720p.
  base.limits.resolutions.value.push({ width: 1920, height: 1080 });
  // t2-s2: the F3 production renders small synthetic stills.
  base.limits.resolutions.value.push({ width: 320, height: 180 });
  // t2-w2: the synthetic speech route accepts this voice-model identifier.
  if (model === "elevenlabs/v3/text-to-speech") Object.assign(base, { requestShape: { voiceModel: fact(model) } });
  const entry = { ...base, revision: hostedContentDigest(base) };
  const pointers = ["/quoteRate", "/limits/durationSeconds", "/limits/aspectRatios", "/limits/resolutions", "/licence/commercialUse", "/deprecation", "/listPrice", ...capabilities.map((key) => `/capabilities/${key}`)];
  // t2-w2: retain provenance for the synthetic voice-model fact.
  if (model === "elevenlabs/v3/text-to-speech") pointers.push("/requestShape/voiceModel");
  let file = byProvider.get(provider);
  if (file === undefined) {
   file = { schemaVersion: 1, provider, entries: [], derivations: {}, findings: [] };
   byProvider.set(provider, file);
  }
  file.entries.push(entry);
  file.derivations[model] = pointers.map((pointer) => ({ fact: pointer, from: ["synthetic"] }));
 }
 // t2-s1: a synthetic conversion rate for testing credit settlement, not a vendor price.
 Object.assign(byProvider.get("kie")!, {
  units: { credit: { value: { amountMicroUsd: 1000, unit: "credit" }, source } },
 });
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
 ["animatic", "intent", "intent", "animatic", "animatic-render-otio", "animatic"],
 ["screening", "intent", "intent", "screening", "fixture-screening", "animatic"],
 ["sources", "shot", "shot/{shotId}", "still", "fixture-still", "shot-still/{shotId}/{n}"],
 ["voice", "audio", "audio", "technical", "fixture-audio-technical", "voice-take"],
 ["voice", "audio", "audio", "review", "fixture-audio-review", "voice-take"],
 ["shot-review", "shot", "shot/{shotId}", "technical", "fixture-technical", "take/{shotId}/{n}"],
 ["cut-review", "cut", "cut", "review", "fixture-cut", "cut-proxy"],
 ["cut-review", "cut", "cut", "cut_lock", "fixture-cut-lock", "cut-proxy"],
 ["qc", "cut", "cut", "assembly", "fixture-assembly", "cut-proxy"],
 ["bridges", "passage", "passage/{passageId}", "technical", "passage-join-instruments", "passage/{passageId}"],
 ["package", "deliver", "deliver", "package", "package-inspection", "production-plan"],
] as const;

export const fixtureEvidence = {
 ...starterEvidence,
 nodes: [
  ...starterEvidence.nodes,
  ...fixtureEvidenceNodes.map(([station, unitKind, unit, gate, instrument, selector]) => ({
   afterBase: 0,
   node: { station, unitKind, unit, gate, instrument, authority: "instrument" as const, decides: "required" as const, media: instrument === "passage-join-instruments" ? ["photoreal", "cel_animation"] : [unitKind === "audio" ? "audio" : "document"], inputs: [
    // t2-w1: package measurements bind the inputs whose changes invalidate delivery.
    ...(instrument === "package-inspection" ? ["master-spec/{deliverable}", "master-spec/{deliverable}#revision", "deliverables", "edit-decision@locked", "edit-decision#locked-revision", "captions"].map((selector) => ({ selector, edge: "binds" })) : []),
    { selector, edge: "binds" },
    ...(instrument === "board-index" ? [{ selector: "shot-contract", edge: "binds" }] : []),
    ...(instrument === "fixture-animatic" ? [{ selector: "production-plan", edge: "binds" }] : []),
    ...(instrument === "fixture-technical" ? [{ selector: "shot-still/{shotId}@approved", edge: "binds" }] : []),
    ...(instrument === "fixture-cut-lock" ? [{ selector: "sound-edit", edge: "binds" }] : []),
    // t2-x1: caption revisions invalidate the synthetic assembly check.
    ...(instrument === "fixture-assembly" ? [{ selector: "captions", edge: "binds" }] : []),
   ] },
  })),
  ...["still-decode-dimensions", "still-forbidden-text"].map((instrument) => ({
   afterBase: 0,
   node: { station: "sources", unitKind: "shot", unit: "shot/{shotId}", gate: "still", instrument, authority: "instrument" as const, decides: "when_armed" as const, media: ["image"], inputs: [{ selector: "shot-still/{shotId}/{n}", edge: "binds" }] },
  })),
 ],
};

import starterRelease from "../../../../packs/starter/release.json";
import { composeStudioGraph } from "../../../../packages/pipeline/src/hosted/studio/pack/graph-compose.ts";

/** A synthetic release closes over exactly the graph installed by the fixture. */
export function fixtureRelease(evidence = fixtureEvidence) {
 const { graph, sha256 } = composeStudioGraph(evidence);
 const instruments: Record<string, { implementationDigest: string | null; controls: Record<string, string> }> = { ...starterRelease.gate.instruments };
 for (const node of graph.evidence) {
  if (node.authority === "human" || instruments[node.instrument] !== undefined) continue;
  instruments[node.instrument] = {
   implementationDigest: hostedContentDigest({ fixtureInstrument: node.instrument }),
   controls: Object.fromEntries(node.media.map((medium) => [medium, hostedContentDigest({ fixtureInstrument: node.instrument, medium })])),
  };
 }
 for (const instrument of Object.keys(fixtureInstruments)) {
  instruments[instrument] ??= { implementationDigest: hostedContentDigest({ fixtureInstrument: instrument }), controls: Object.fromEntries(["document", "image"].map((medium) => [medium, hostedContentDigest({ fixtureInstrument: instrument, medium })])) };
 }
 return { ...starterRelease, gate: { ...starterRelease.gate, graphSha256: sha256, instruments } };
}

// t2-s3: fake-priced speech and effects models for audio engine tests.
export function audioCatalogFiles() {
 const specs = [
  { model: "eleven_text_to_sound_v2", classes: ["sound-effect"], unit: "per_second_output" },
  { model: "eleven_v4", classes: ["scratch-narration", "final-voice"], unit: "per_1k_characters" },
 ] as const;
 const entries = specs.map(({ model, classes, unit }) => {
  const base = {
   schemaVersion: 1, provider: "elevenLabs", model, name: "Synthetic audio model", identity: unknown,
   quoteRate: fact({ amountMicroUsd: 10000, unit, tier: "synthetic" }),
   operationClasses: classes,
   capabilities: Object.fromEntries(MODEL_CAPABILITIES.map((key) => [key, unknown])),
   limits: { durationSeconds: fact({ min: 1, max: 30 }), aspectRatios: unknown, resolutions: unknown, inputBytes: unknown, promptChars: unknown },
   outputHosts: unknown, rate: { requestsPerMinute: unknown, concurrentJobs: unknown }, region: unknown,
   licence: { commercialUse: fact("allowed") }, deprecation: fact({ status: "active" }),
   listPrice: fact({ amountMicroUsd: 10000, unit }),
  };
  return { ...base, revision: hostedContentDigest(base) };
 });
 const pointers = ["/quoteRate", "/limits/durationSeconds", "/licence/commercialUse", "/deprecation", "/listPrice"];
 return { "catalog/elevenLabs.json": { schemaVersion: 1, provider: "elevenLabs", entries, derivations: Object.fromEntries(entries.map(({ model }) => [model, pointers.map((pointer) => ({ fact: pointer, from: ["synthetic"] }))])), findings: [] } };
}

// t2-y1: the synthetic text route accepts the larger output-cap fixture.
Object.assign(providerData.text.sources, { [page]: document(page, pageText.replace("10,000 max output tokens", "20,000 max output tokens")) });
// t2-y2: both checks are exercised by independent synthetic controls.
Object.assign(fixtureInstruments["still-decode-dimensions"]!, { labels: { decodes: "Decodes", size: "Size" } });
