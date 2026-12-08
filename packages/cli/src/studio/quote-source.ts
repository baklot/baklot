/**
 * The studio quote source (studio-application phase E, DISPATCH-steps-6-12.md section 5, decisions L43 and L51). It prices
 * one candidate for one prepared request. The engine verifies what it returns in its own transactions (quotes.ts).
 *
 * Provider-facts routes use the sourced catalog rate and the request's billable units. Oxen alone uses an operator-signed
 * tariff for the route's endpoint and model. A missing, expired or untrusted tariff yields no quote.
 *
 * Atlas prices by `calculate`. The read goes to exactly the destination the quote read names, under the authorization the
 * admission passes in (L48), with the key the process reads for the credential's revision. Its raw response is stored as an
 * owned artifact and its evidence record is written before the quote returns. An estimated answer is returned as a
 * `provider_estimate`, which the admission refuses (L43). A failed read yields no quote.
 */
import { createHash } from "node:crypto";
import type { OperationClass, ServiceCapability } from "../../../core/src/operation-classes.ts";
import { knownValue, type CatalogEntry } from "../../../core/src/provider-catalog-entry.ts";
import { sandRequestShape } from "../../../core/src/sand-request-shape.ts";
import type { ArtifactStore } from "../../../core/src/ports.ts";
import { STUDIO_QUOTE_READS, studioRouteFor, type StudioRoute } from "../../../core/src/provider-endpoints.ts";
import type { SelectionQuote } from "../../../core/src/provider-selection.ts";
import { createOwnedArtifactStore } from "../../../pipeline/src/hosted/artifact-registry-v2.ts";
import { hostedCredentialDocumentId } from "../../../pipeline/src/hosted/credential-identity.ts";
import { operationInputDigest, operationTransportDigest, type OperationTransport } from "../../../pipeline/src/hosted/operation-state.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../../../pipeline/src/hosted/provider-catalog.ts";
import { StateConflict, type Json, type StateDatabase } from "../../../pipeline/src/hosted/production-state.ts";
import { TariffRepository, tariffDigest } from "../../../pipeline/src/hosted/tariff-state.ts";
import { studioDigest, type StudioCredentials, type StudioGenerationRequest, type StudioMediaRequest, type StudioPreparedTransport, type StudioQuoteSource } from "../../../pipeline/src/hosted/studio/contract.ts";
import { recordStudioQuoteEvidence, STUDIO_QUOTE_EVIDENCE_FORMAT, type StudioQuoteEvidence } from "../../../pipeline/src/hosted/studio/quotes.ts";

/** The quote input the studio admission passes; contract.ts declares it on StudioQuoteSource. */
type StudioQuoteInput = Parameters<StudioQuoteSource["quote"]>[0];

/** The provider's service capability for each class: a tariff whose capability differs does not price the class. */
export const SERVICE_CAPABILITY: Partial<Record<OperationClass, ServiceCapability>> = {
  "shot-still": "image",
  "poc-study": "image",
  "board-study": "image",
  "still-edit": "image_edit",
  "shot-edit": "video_edit",
  "model-3d": "mesh",
  "scratch-narration": "speech",
  "temp-score": "music",
  "shot-video": "video",
  "lip-sync": "lip_sync",
  "final-voice": "speech",
  score: "music",
  "sound-effect": "sound_effect",
};

/** Micro-USD in one cent of Atlas's upper bound: 1 cent is 10 000 micro-USD. */
const MICROS_PER_CENT = 10_000;

export type StudioFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface StudioQuoteSourceOptions {
  readonly db: StateDatabase;
  readonly accountId: string;
  /** Holds each raw provider response as an owned artifact of the production that asked. */
  readonly store: ArtifactStore;
  readonly tariffs: TariffRepository;
  readonly credentials: StudioCredentials;
  readonly atlas?: { readonly fetch?: StudioFetch | undefined } | undefined;
  readonly clock?: (() => number) | undefined;
  readonly catalog?: (() => ProviderCatalog) | undefined;
}

/** Convert a finite decimal to an exact rational before rounding a price up to whole micro-USD. */
function decimalFraction(value: number): { numerator: bigint; denominator: bigint } | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/.exec(value.toString());
  if (match === null) return null;
  const fraction = match[2] ?? "";
  const exponent = Number(match[3] ?? 0) - fraction.length;
  const digits = BigInt(`${match[1]}${fraction}`);
  return exponent >= 0
    ? { numerator: digits * 10n ** BigInt(exponent), denominator: 1n }
    : { numerator: digits, denominator: 10n ** BigInt(-exponent) };
}

/** Prices one request at its sourced unit rate, never rounding a bounded quote down. */
export function quoteFromRate(entry: CatalogEntry, request: StudioGenerationRequest | StudioMediaRequest): number | null {
  const media = "kind" in request ? request : null;
  if (entry.provider === "fal" && entry.model === "fal-ai/hunyuan3d/v2" && media?.kind === "mesh" && media.textured) {
    const white = entry.meshWhiteRate;
    const multiplier = entry.meshTexturedMultiplier;
    if (white === undefined || multiplier === undefined || !Number.isSafeInteger(white.value) || white.value <= 0 ||
        !["provider_document", "provider_api", "measurement"].includes(white.source.kind) ||
        !["provider_document", "provider_api", "measurement"].includes(multiplier.source.kind)) return null;
    const fraction = decimalFraction(multiplier.value);
    if (fraction === null) return null;
    const numerator = BigInt(white.value) * fraction.numerator;
    const micros = (numerator + fraction.denominator - 1n) / fraction.denominator;
    return micros > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(micros);
  }
  const rate = knownValue(entry.quoteRate);
  if (rate === undefined || !Number.isSafeInteger(rate.amountMicroUsd) || rate.amountMicroUsd <= 0) return null;
  if (!("source" in entry.quoteRate) || !["provider_document", "provider_api", "measurement"].includes(entry.quoteRate.source.kind)) return null;
  if (entry.provider === "sand" && (rate.unit !== "per_second_output" || !sandRequestShape(entry, request).usable)) return null;
  // Other request shapes use the ordinary sourced rate.
  if (media?.kind === "video_edit" && (media.base.durationSeconds === null || !Number.isFinite(media.base.durationSeconds) || media.base.durationSeconds <= 0)) return null;
  if (media?.kind === "lip_sync" && (media.video.durationSeconds === null || media.audio.durationSeconds === null || !Number.isFinite(media.video.durationSeconds) || !Number.isFinite(media.audio.durationSeconds) || media.video.durationSeconds <= 0 || media.audio.durationSeconds <= 0)) return null;
  let units: number | null = null;
  let divisor = 1;
  switch (rate.unit) {
    case "per_image":
      if (media?.kind === "image" || media?.kind === "image_edit" || (media === null && request.operationClass === "shot-still")) units = 1;
      break;
    case "per_megapixel":
      if (media?.kind === "image") units = media.width * media.height;
      else if (media === null && "width" in request && request.operationClass === "shot-still") units = request.width * request.height;
      divisor = 1_000_000;
      break;
    case "per_model":
      if (media?.kind === "mesh") units = 1;
      break;
    case "per_output":
    case "per_request":
      units = 1;
      break;
    case "per_second_output":
    case "per_minute_output":
      if (media?.kind === "video_edit") units = media.base.durationSeconds;
      else if (media?.kind === "lip_sync" && media.video.durationSeconds !== null && media.audio.durationSeconds !== null) units = Math.max(media.video.durationSeconds, media.audio.durationSeconds);
      else if (media?.kind === "sound_effect" || media?.kind === "music") units = media.durationSeconds;
      else if (media === null && "durationSeconds" in request && request.operationClass === "shot-video") units = request.durationSeconds;
      divisor = rate.unit === "per_minute_output" ? 60 : 1;
      break;
    case "per_1k_characters":
      if (media?.kind === "speech") units = Array.from(media.text).length;
      divisor = 1000;
      break;
    default:
      return null;
  }
  if (units === null) return null;
  const fraction = decimalFraction(units);
  if (fraction === null) return null;
  const numerator = BigInt(rate.amountMicroUsd) * fraction.numerator;
  const denominator = fraction.denominator * BigInt(divisor);
  const rounded = (numerator + denominator - 1n) / denominator;
  return rounded > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(rounded);
}

/** The fields of a prepared Atlas video body that price it, read from the adapter's own JSON. */
interface AtlasVideoBody {
  readonly model: string;
  readonly duration: number;
  readonly sound?: boolean | undefined;
  readonly resolution?: string | undefined;
}

/** An Atlas calculate answer's price, estimate flag and billing basis. */
interface CalculateAnswer {
  readonly priceDollars: number;
  readonly estimated: boolean;
  readonly tokenBilled: boolean;
}

/** The body of a prepared Atlas video request, or null when it names no model or duration. */
function videoBodyOf(text: string): AtlasVideoBody | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof json !== "object" || json === null || !("model" in json) || !("duration" in json)) return null;
  const { model, duration } = json;
  if (typeof model !== "string" || typeof duration !== "number") return null;
  const sound = "sound" in json && typeof json.sound === "boolean" ? json.sound : undefined;
  const resolution = "resolution" in json && typeof json.resolution === "string" ? json.resolution : undefined;
  return { model, duration, sound, resolution };
}

/**
 * The calculate input of one prepared request, built field by field from it (L43). A video prices its body's model,
 * duration, sound and resolution. An image prices its model and the adapter's shape. A class with no quote read has none.
 */
function calculateInputOf(operationClass: OperationClass, handle: unknown): Record<string, unknown> | null {
  if (operationClass === "shot-still" || operationClass === "poc-study" || operationClass === "board-study") {
    if (typeof handle !== "object" || handle === null || !("prepared" in handle)) return null;
    const prepared = handle.prepared;
    if (typeof prepared !== "object" || prepared === null || !("atlasModel" in prepared) || !("shape" in prepared)) return null;
    const { atlasModel, shape } = prepared;
    if (typeof atlasModel !== "string" || typeof shape !== "object" || shape === null) return null;
    return { model: atlasModel, ...shape };
  }
  if (operationClass === "shot-video") {
    if (typeof handle !== "object" || handle === null || !("body" in handle) || typeof handle.body !== "string") return null;
    const body = videoBodyOf(handle.body);
    if (body === null) return null;
    return {
      model: body.model,
      duration: body.duration,
      ...(body.sound === undefined ? {} : { sound: body.sound }),
      ...(body.resolution === undefined ? {} : { resolution: body.resolution }),
    };
  }
  const allowed: Partial<Record<OperationClass, readonly string[]>> = {
    "still-edit": ["model", "prompt", "images", "image", "image_urls", "reference_images"],
    "shot-edit": ["model", "prompt", "video", "video_clips"],
    "scratch-narration": ["model", "text", "voice", "stability", "apply_text_normalization", "language_code"],
    "final-voice": ["model", "text", "voice", "stability", "apply_text_normalization", "language_code"],
    "temp-score": ["model", "custom", "instrumental", "style", "negative_tags", "title", "duration", "variety"],
    score: ["model", "custom", "instrumental", "style", "negative_tags", "title", "duration", "variety"],
    "model-3d": ["model", "image", "image_url", "reference_images", "should_texture", "enable_pbr", "rmbg", "output_format", "multi_images_bit", "generate_type", "face_count", "texture", "pbr", "target_formats", "file_format", "format"],
  };
  const fields = allowed[operationClass];
  if (fields === undefined || typeof handle !== "object" || handle === null || !("body" in handle) || typeof handle.body !== "string") return null;
  let value: unknown;
  try { value = JSON.parse(handle.body); } catch { return null; }
  if (typeof value !== "object" || value === null || Array.isArray(value) || !("model" in value) || typeof value.model !== "string") return null;
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some((key) => !fields.includes(key))) return null;
  const result: Record<string, unknown> = {};
  for (const field of fields) if (Object.hasOwn(input, field)) result[field] = input[field];
  return result;
}

/** The price, estimate flag and billing basis of an Atlas calculate answer, or null when the answer does not state a price. */
function answerOf(text: string): CalculateAnswer | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof json !== "object" || json === null || !("data" in json)) return null;
  const data = json.data;
  if (typeof data !== "object" || data === null || !("price" in data)) return null;
  const raw = data.price;
  const priceDollars = typeof raw === "string" && /^(?:\d+\.?\d*|\.\d+)$/.test(raw) ? Number(raw) : raw;
  if (typeof priceDollars !== "number" || !Number.isFinite(priceDollars) || priceDollars < 0) return null;
  const estimated = "estimated" in data && data.estimated === true;
  const tokenBilled = !("token_billed" in data) || data.token_billed !== false;
  return { priceDollars, estimated, tokenBilled };
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function createStudioQuoteSource(options: StudioQuoteSourceOptions): { quote(input: StudioQuoteInput): Promise<SelectionQuote | null> } {
  const clock = options.clock ?? Date.now;
  const fetchFn: StudioFetch = options.atlas?.fetch ?? globalThis.fetch;

  async function attested(input: StudioQuoteInput, route: StudioRoute): Promise<SelectionQuote | null> {
    const signed = await options.db
      .transaction((tx) => options.tariffs.currentInTransaction(tx, route.endpointId, input.candidate.model))
      .catch((error: unknown) => {
        if (error instanceof StateConflict) return null;
        throw error;
      });
    if (signed === null || signed.statement.capability !== SERVICE_CAPABILITY[input.operationClass]) return null;
    return {
      provider: input.candidate.provider,
      model: input.candidate.model,
      ref: tariffDigest(signed),
      accountId: input.accountId,
      maximumMicroUsd: signed.statement.maximumMicros,
      source: "attested",
      current: true,
    };
  }

  async function atlas(
    input: StudioQuoteInput,
    prepared: StudioPreparedTransport,
    authorize: (transport: OperationTransport) => Promise<void>,
    route: StudioRoute,
    read: { readonly method: "POST"; readonly endpointId: string; readonly url: string },
  ): Promise<SelectionQuote | null> {
    const calculated = calculateInputOf(input.operationClass, prepared.handle);
    const model = input.candidate.model.startsWith("atlas:") ? input.candidate.model.slice(6) : input.candidate.model;
    if (calculated === null || calculated.model !== model) return null;
    const body = JSON.stringify(calculated);
    const transport: OperationTransport = { endpointId: read.endpointId, url: read.url, method: read.method, bodyDigest: sha256Hex(body) };
    // A refusal here is an authorization failure and propagates: it is not a missing quote.
    await authorize(transport);
    const record = await options.db.get<{ schema: number; revision: number; state: string }>(`providerCredentials/${hostedCredentialDocumentId(options.accountId, input.candidate.provider)}`);
    if (record === null || record.schema !== 1 || record.state !== "active") return null;
    // The read holds its own claim (E-L52): the key is released only for this provider and revision.
    const claim = { state: "held" as const, provider: input.candidate.provider, credentialRevision: record.revision };
    const apiKey = await options.credentials.forRead(input.candidate.provider, record.revision, { kind: "quote", claim });
    if (apiKey === null) return null;
    const response = await fetchFn(read.url, {
      method: read.method,
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "User-Agent": "backlot" },
      body,
    }).catch(() => null);
    if (response === null || !response.ok) return null;
    const text = await response.text();
    const answer = answerOf(text);
    if (answer === null) return null;

    const fraction = decimalFraction(answer.priceDollars);
    if (fraction === null) return null;
    const price = (fraction.numerator * 1_000_000n + fraction.denominator - 1n) / fraction.denominator;
    const buffered = answer.tokenBilled ? (price * 11n + 9n) / 10n : price;
    const maximum = ((buffered + BigInt(MICROS_PER_CENT) - 1n) / BigInt(MICROS_PER_CENT)) * BigInt(MICROS_PER_CENT);
    if (maximum <= 0n || maximum > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    const priceMicros = Number(price);
    const maximumMicros = Number(maximum);
    const owned = createOwnedArtifactStore({
      accountId: options.accountId,
      source: { productionId: input.productionId, unitId: input.actionId, operation: "atlas-calculate" },
      state: options.db,
      store: options.store,
    });
    const stored = await owned.put(new TextEncoder().encode(text), "application/json");
    const evidence: StudioQuoteEvidence = {
      format: STUDIO_QUOTE_EVIDENCE_FORMAT,
      accountId: options.accountId,
      productionId: input.productionId,
      actionId: input.actionId,
      provider: input.candidate.provider,
      model: input.candidate.model,
      endpointId: route.endpointId,
      requestDigest: operationInputDigest(input.request as unknown as Json),
      transportDigest: operationTransportDigest(prepared.transport),
      // The body was built from JSON and is read back as the same JSON, so it is a Json value.
      input: JSON.parse(body) as Json,
      responseDigest: stored.digest,
      estimated: answer.estimated,
      priceMicros,
      maximumMicros,
      observedAtMs: clock(),
    };
    const ref = await recordStudioQuoteEvidence(options.db, evidence);
    return {
      provider: input.candidate.provider,
      model: input.candidate.model,
      ref,
      accountId: options.accountId,
      maximumMicroUsd: maximumMicros,
      source: answer.estimated ? "provider_estimate" : "provider_quote",
      current: true,
    };
  }

  return {
    async quote(input: StudioQuoteInput): Promise<SelectionQuote | null> {
      if (input.accountId !== options.accountId) throw new StateConflict("the quote source serves another account");
      const { prepared, authorize } = input;
      if (prepared === undefined || authorize === undefined) throw new Error("a studio quote needs the prepared request and its authorization");
      const route = studioRouteFor(input.candidate.provider, input.operationClass);
      if (route === null) return null;
      if (input.request.provider !== input.candidate.provider || input.request.model !== input.candidate.model || input.request.operationClass !== input.operationClass || prepared.operationClass !== input.operationClass || prepared.transport.endpointId !== route.endpointId) return null;
      if (route.quote === "provider_facts") {
        const catalog = (options.catalog ?? loadProviderCatalog)();
        const entry = catalog.entry(input.candidate.provider, input.candidate.model);
        if (entry === undefined) return null;
        const maximumMicroUsd = quoteFromRate(entry, input.request);
        if (maximumMicroUsd === null) return null;
        return {
          ...input.candidate,
          ref: studioDigest({ catalogRevision: catalog.revision, entryRevision: entry.revision, requestDigest: operationInputDigest(input.request as unknown as Json) }),
          accountId: input.accountId,
          maximumMicroUsd,
          source: "provider_facts",
          current: true,
        };
      }
      if (route.quote === "attested") return input.candidate.provider === "oxen" ? attested(input, route) : null;
      const read = STUDIO_QUOTE_READS[input.candidate.provider];
      return read === undefined ? null : atlas(input, prepared, authorize, route, read);
    },
  };
}
