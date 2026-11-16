import {
  AtlasClient,
  AtlasError,
  atlasPollTarget,
  atlasSettledPriceDollars,
  type AtlasCalculateQuote,
  type AtlasClientConfig,
  type FetchFn,
} from "./atlas-client.ts";
import type { ImageGenerator, ImageRequest, ImageResult } from "./image.ts";
import type { ProviderDescriptor } from "./registry.ts";
import type { PreparedProviderRequest } from "./kie.ts";
import { responseContainsCredential } from "../../core/src/secret-scan.ts";
import { ATLAS_FLUX3_ASPECTS as FLUX_3_ASPECTS, atlasRequestShape } from "../../core/src/atlas-request-shape.ts";
import { paidFetch } from "../../core/src/spend-authority.ts";

/**
 * Registry ids carry the provider, so an Atlas-hosted model never shares a route with the
 * same model on another host: `atlas:black-forest-labs/flux-dev` is Atlas, while
 * `black-forest-labs/flux-dev` stays Replicate's.
 */
export const ATLAS_IMAGE_PREFIX = "atlas:";

interface AtlasImageModel {
  /** The request parameters that set the price: everything but the prompt and the seed. */
  readonly shape: (request: ImageRequest) => Record<string, unknown>;
  /** Whether the model takes a seed. One that does not cannot redraw a turned-down image on a new one. */
  readonly seeded: boolean;
}


function greatestCommonDivisor(a: number, b: number): number {
  return b === 0 ? a : greatestCommonDivisor(b, a % b);
}

function requireSize(request: ImageRequest, model: string): { readonly width: number; readonly height: number } {
  if (!request.width || !request.height) {
    throw new AtlasError(400, "MISSING_SIZE", `${model} needs an explicit width and height`);
  }
  return { width: request.width, height: request.height };
}

/** The Atlas text-to-image models backlot routes to, and how each one reads a request. */
const ATLAS_IMAGE_MODELS: Readonly<Record<string, AtlasImageModel>> = {
  "black-forest-labs/flux-dev": {
    seeded: true,
    shape: (request) => {
      const { width, height } = requireSize(request, "black-forest-labs/flux-dev");
      return { size: `${width}*${height}`, num_images: 1 };
    },
  },
  "black-forest-labs/flux-3/text-to-image": {
    seeded: false,
    shape: (request) => {
      const { width, height } = requireSize(request, "black-forest-labs/flux-3/text-to-image");
      const shape = atlasRequestShape({ model: "atlas:black-forest-labs/flux-3/text-to-image" }, { kind: "image", width, height });
      if (!shape.usable || !shape.stillAspect) {
        const divisor = greatestCommonDivisor(width, height);
        const aspect = `${width / divisor}:${height / divisor}`;
        throw new AtlasError(400, "UNSUPPORTED_ASPECT", `black-forest-labs/flux-3/text-to-image has no ${aspect} aspect ratio`);
      }
      return { aspect_ratio: shape.stillAspect, resolution: "1k", output_format: "jpeg" };
    },
  },
};

export const ATLAS_IMAGE_DESCRIPTOR: ProviderDescriptor = {
  id: "atlas-image",
  label: "Atlas Cloud Image Generator",
  capability: "image",
  models: Object.keys(ATLAS_IMAGE_MODELS).map((model) => `${ATLAS_IMAGE_PREFIX}${model}`),
  credential: {
    envVar: "ATLASCLOUD_API_KEY",
    required: true,
  },
  capabilities: {
    textToImage: true,
    resolutionLimits: {
      maxWidth: 2048,
      maxHeight: 2048,
      supportedAspectRatios: FLUX_3_ASPECTS,
    },
  },
};

export interface AtlasImageConfig extends AtlasClientConfig {
  /** The registry id used when a request names no model. */
  readonly defaultModel?: string | undefined;
}

const ATLAS_IMAGE_ENDPOINT = "atlas.image";
const ATLAS_IMAGE_PATH = "/api/v1/model/generateImage";

/** One Atlas image request as its submit body, before any network call. The quote is read in generatePrepared. */
export interface PreparedAtlasImageRequest extends PreparedProviderRequest {
  /** The Atlas model the quote prices, without the registry prefix. */
  readonly atlasModel: string;
  readonly shape: Readonly<Record<string, unknown>>;
  readonly width: number | undefined;
  readonly height: number | undefined;
}

export interface AtlasImageResult {
  readonly image: ImageResult;
  /** The prediction id Atlas issued for the submitted body. */
  readonly predictionId: string;
}

/** The account key for one hosted Atlas image call. It is supplied per call and never read from configuration or the keychain. */
export interface AtlasHostedKey {
  readonly apiKey: string;
}

/** A hosted poll also takes the trusted media broker, which fetches a finished image. A hosted output is never fetched directly. */
export interface AtlasHostedPoll extends AtlasHostedKey {
  readonly downloadMedia: (url: string) => Promise<{ readonly bytes: Uint8Array; readonly mediaType: string }>;
}

/** The provider's HTTP answer to one hosted call, kept as evidence for settlement. */
export interface AtlasHttpEvidence {
  readonly httpStatus: number;
  readonly responseBytes: Uint8Array;
}

export type AtlasSubmitOutcome =
  | { readonly kind: "accepted"; readonly predictionId: string; readonly evidence: AtlasHttpEvidence }
  | { readonly kind: "refused"; readonly message: string; readonly evidence: AtlasHttpEvidence };

export type AtlasPollOutcome =
  | { readonly state: "pending"; readonly evidence: AtlasHttpEvidence }
  | { readonly state: "result"; readonly bytes: Uint8Array; readonly mediaType: string; readonly evidence: AtlasHttpEvidence }
  | { readonly state: "failed"; readonly reason: string; readonly evidence: AtlasHttpEvidence };

/**
 * Text-to-image on Atlas Cloud. Every call is priced first through Atlas's calculate
 * endpoint, and the settled price the finished prediction reports is what it costs.
 */
export class AtlasImageGenerator implements ImageGenerator {
  readonly id = "atlas-image";

  private readonly client: AtlasClient;
  private readonly fetchFn: FetchFn;
  private readonly defaultModel: string;
  /** Atlas prices by model and size, never by prompt, so one quote serves every call of a shape. */
  private readonly quotes = new Map<string, Promise<AtlasCalculateQuote>>();

  constructor(config: AtlasImageConfig = {}) {
    this.fetchFn = config.fetchFn ?? globalThis.fetch;
    this.client = new AtlasClient({
      ...config,
      fetchFn: async (input, init) => {
        const response = await safeHostedFetch(this.fetchFn)(input, init);
        if (responseContainsCredential(new Uint8Array(await response.clone().arrayBuffer()), this.client.getApiKey())) throw new AtlasError(502, "UNSAFE_RESPONSE", "Atlas response cannot be retained safely");
        return response;
      },
    });
    this.defaultModel = config.defaultModel ?? `${ATLAS_IMAGE_PREFIX}black-forest-labs/flux-dev`;
  }

  /** The Atlas model a request names and the parameters that price it. */
  private resolve(request: ImageRequest): { readonly model: string; readonly entry: AtlasImageModel; readonly shape: Record<string, unknown> } {
    const registryId = request.model ?? this.defaultModel;
    const model = registryId.startsWith(ATLAS_IMAGE_PREFIX) ? registryId.slice(ATLAS_IMAGE_PREFIX.length) : registryId;
    const entry = ATLAS_IMAGE_MODELS[model];
    if (!entry) throw new AtlasError(400, "UNSUPPORTED_MODEL", `Atlas image model '${registryId}' is not routed`);
    return { model, entry, shape: entry.shape(request) };
  }

  private quote(model: string, shape: Record<string, unknown>): Promise<AtlasCalculateQuote> {
    const key = JSON.stringify({ model, ...shape });
    let quote = this.quotes.get(key);
    if (!quote) {
      quote = this.client.calculate({ model, ...shape });
      this.quotes.set(key, quote);
      quote.catch(() => this.quotes.delete(key));
    }
    return quote;
  }

  async maxCostCents(request: ImageRequest): Promise<number> {
    const { model, shape } = this.resolve(request);
    return (await this.quote(model, shape)).upperBoundCents;
  }

  /**
   * The Atlas submit request for one image, built without a network call. The body is the string submit sends, so a
   * caller that digests it at admission digests the bytes that go out.
   */
  prepare(request: ImageRequest): PreparedAtlasImageRequest {
    const { model, entry, shape } = this.resolve(request);
    const seed = entry.seeded && request.seed !== undefined ? { seed: request.seed } : {};
    return Object.freeze({
      endpointId: ATLAS_IMAGE_ENDPOINT,
      url: `${this.client.baseUrl}${ATLAS_IMAGE_PATH}`,
      method: "POST",
      body: JSON.stringify({ model, prompt: request.prompt, ...shape, ...seed }),
      model: `${ATLAS_IMAGE_PREFIX}${model}`,
      maxCostCents: null,
      atlasModel: model,
      shape: Object.freeze({ ...shape }),
      width: request.width,
      height: request.height,
    });
  }

  /**
   * Quotes, submits the prepared body unchanged, polls, and downloads. The prediction id is the one Atlas issued at submit.
   */
  async generatePrepared(prepared: PreparedAtlasImageRequest): Promise<AtlasImageResult> {
    if (
      prepared.endpointId !== ATLAS_IMAGE_ENDPOINT ||
      prepared.method !== "POST" ||
      prepared.url !== `${this.client.baseUrl}${ATLAS_IMAGE_PATH}`
    ) {
      throw new AtlasError(400, "INVALID_TRANSPORT", "Invalid Atlas image transport");
    }
    const quote = await this.quote(prepared.atlasModel, prepared.shape);
    const submission = await this.client.submit(prepared.url, prepared.body, { endpointId: prepared.endpointId });
    const done = await this.client.pollUntilDone(atlasPollTarget(submission.rawResponse, submission.predictionId));

    const download = await safeHostedFetch(this.fetchFn)(done.resultUrl);
    if (!download.ok) {
      throw new AtlasError(download.status, "DOWNLOAD_FAILED", `Failed to download the image from ${done.resultUrl}: HTTP ${download.status}`);
    }
    const bytes = new Uint8Array(await download.arrayBuffer());
    const mediaType = download.headers.get("content-type") ?? "image/jpeg";
    const key = this.client.getApiKey();
    if (responseContainsCredential(bytes, key) || responseContainsCredential(mediaType, key)) throw new AtlasError(502, "UNSAFE_RESPONSE", "Atlas output cannot be retained safely");
    if (bytes.length === 0) throw new AtlasError(200, "EMPTY_IMAGE", `Prediction ${done.predictionId} returned an empty image`);
    const settledDollars = atlasSettledPriceDollars(done.rawResponse);

    return {
      image: {
        bytes,
        mediaType,
        width: prepared.width ?? 0,
        height: prepared.height ?? 0,
        costCents: settledDollars === undefined ? quote.estimatedCents : Math.round(settledDollars * 100 * 1000) / 1000,
      },
      predictionId: submission.predictionId,
    };
  }

  async generate(request: ImageRequest): Promise<ImageResult> {
    return (await this.generatePrepared(this.prepare(request))).image;
  }

  /**
   * Hosted submit: one POST of the prepared body, byte for byte, under the caller's hosted authorization. It takes no quote,
   * because the quote was taken at admission. Definite 4xx refusals exclude 408 and 429, which remain uncertain.
   * A response containing the account credential is never returned, retained or parsed.
   */
  async submitPrepared(prepared: PreparedAtlasImageRequest, call: AtlasHostedKey, idempotencyKey?: string): Promise<AtlasSubmitOutcome> {
    assertHostedKey(call.apiKey);
    assertPreparedTransport(prepared);
    const res = await paidFetch(
      ATLAS_IMAGE_ENDPOINT,
      prepared.url,
      { method: prepared.method, headers: { ...atlasHeaders(call.apiKey, true), ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}) }, body: prepared.body },
      safeHostedFetch(this.fetchFn),
    );
    const responseBytes = new Uint8Array(await res.arrayBuffer());
    if (responseContainsCredential(responseBytes, call.apiKey)) throw new AtlasError(502, "UNSAFE_RESPONSE", "Atlas response cannot be retained safely");
    const text = new TextDecoder().decode(responseBytes);
    const evidence: AtlasHttpEvidence = { httpStatus: res.status, responseBytes };
    if (!res.ok) {
      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) return { kind: "refused", message: envelopeError(res.status, text).message, evidence };
      throw envelopeError(res.status, text);
    }
    const parsed = parseEnvelope(res.status, text);
    const predictionId = parsed.data?.id ?? parsed.id;
    if ((parsed.code !== undefined && parsed.code !== 200 && parsed.code !== "200") || !predictionId) {
      throw new AtlasError(res.status, parsed.code ?? "SUBMIT_FAILED", parsed.msg ?? parsed.message ?? "Atlas submission failed", text);
    }
    assertPredictionId(predictionId);
    return { kind: "accepted", predictionId, evidence };
  }

  /**
   * Hosted poll: one GET of the prediction by its id, under the caller's hosted authorization. A finished image is fetched
   * through the media broker. A transport error or a non-2xx answer throws, so nothing is inferred from it.
   */
  async pollPrediction(predictionId: string, call: AtlasHostedPoll): Promise<AtlasPollOutcome> {
    assertHostedKey(call.apiKey);
    assertPredictionId(predictionId);
    const res = await paidFetch(
      ATLAS_IMAGE_ENDPOINT,
      `${this.client.baseUrl}/api/v1/model/prediction/${encodeURIComponent(predictionId)}`,
      { headers: atlasHeaders(call.apiKey, false) },
      safeHostedFetch(this.fetchFn),
    );
    const responseBytes = new Uint8Array(await res.arrayBuffer());
    if (responseContainsCredential(responseBytes, call.apiKey)) throw new AtlasError(502, "UNSAFE_RESPONSE", "Atlas response cannot be retained safely");
    const text = new TextDecoder().decode(responseBytes);
    const evidence: AtlasHttpEvidence = { httpStatus: res.status, responseBytes };
    if (!res.ok) throw envelopeError(res.status, text);
    const parsed = parseEnvelope(res.status, text);
    if (parsed.code !== undefined && parsed.code !== 200 && parsed.code !== "200") {
      throw new AtlasError(res.status, parsed.code, parsed.msg ?? parsed.message ?? text, text);
    }
    const status = (parsed.data?.status ?? "").toLowerCase();
    if (status === "completed" || status === "succeeded" || status === "success") {
      const output = parsed.data?.outputs?.[0];
      if (!output) {
        return { state: "failed", reason: new AtlasError(200, "EMPTY_OUTPUTS", `Task ${predictionId} completed but returned no outputs`).message, evidence };
      }
      let media: { readonly bytes: Uint8Array; readonly mediaType: string };
      try { media = await call.downloadMedia(output); }
      catch { throw new AtlasError(502, "DOWNLOAD_FAILED", "Atlas media download failed"); }
      if (responseContainsCredential(media.bytes, call.apiKey) || responseContainsCredential(media.mediaType, call.apiKey)) throw new AtlasError(502, "UNSAFE_RESPONSE", "Atlas output cannot be retained safely");
      if (media.bytes.length === 0) {
        return { state: "failed", reason: new AtlasError(200, "EMPTY_IMAGE", `Prediction ${predictionId} returned an empty image`).message, evidence };
      }
      return { state: "result", bytes: media.bytes, mediaType: media.mediaType, evidence };
    }
    if (status === "failed") {
      const reason = parsed.data?.error ?? parsed.msg ?? parsed.message ?? "Atlas task failed";
      return { state: "failed", reason: new AtlasError(200, "GENERATION_FAILED", reason).message, evidence };
    }
    return { state: "pending", evidence };
  }
}

interface AtlasEnvelope {
  readonly code?: number | string | undefined;
  readonly msg?: string | undefined;
  readonly message?: string | undefined;
  readonly id?: string | undefined;
  readonly data?: {
    readonly id?: string | undefined;
    readonly status?: string | undefined;
    readonly outputs?: readonly string[] | null | undefined;
    readonly error?: string | undefined;
  } | undefined;
}

function assertHostedKey(apiKey: string): void {
  if (typeof apiKey !== "string" || apiKey.trim() === "") {
    throw new AtlasError(401, "ATLAS_CREDENTIAL_MISSING", "Atlas Cloud API key is required for a hosted call");
  }
}

/** Endpoint and method only. The admitted URL and body digest are pinned by the hosted authorization, which refuses any other request before it is sent. */
function assertPreparedTransport(prepared: PreparedAtlasImageRequest): void {
  if (prepared.endpointId !== ATLAS_IMAGE_ENDPOINT || prepared.method !== "POST") {
    throw new AtlasError(400, "INVALID_TRANSPORT", "Invalid Atlas image transport");
  }
}

function assertPredictionId(predictionId: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(predictionId)) {
    throw new AtlasError(502, "INVALID_PREDICTION_ID", "Atlas returned an invalid prediction ID");
  }
}

function atlasHeaders(apiKey: string, json: boolean): Record<string, string> {
  const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}`, "User-Agent": "backlot" };
  if (json) headers["Content-Type"] = "application/json";
  return headers;
}

/** Provider network errors can contain credentials; do not return their text to the engine. */
function safeHostedFetch(fetchFn: FetchFn): FetchFn {
  return async (input, init) => {
    try { return await fetchFn(input, { ...init, redirect: "error" }); }
    catch { throw new AtlasError(502, "NETWORK_ERROR", "Atlas request could not be read"); }
  };
}

function parseEnvelope(status: number, text: string): AtlasEnvelope {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new AtlasError(status, "INVALID_JSON", `Atlas returned invalid JSON: ${text}`, text);
  }
  if (typeof value !== "object" || value === null) {
    throw new AtlasError(status, "INVALID_JSON", `Atlas returned a non-object body: ${text}`, text);
  }
  return value as AtlasEnvelope;
}

/** The error an Atlas answer with a non-2xx status names, in the same words the client uses. */
function envelopeError(status: number, text: string): AtlasError {
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    parsed = undefined;
  }
  const code = (parsed?.code as number | string | undefined) ?? status;
  const msg = (parsed?.msg as string | undefined) ?? (parsed?.message as string | undefined) ?? text;
  return new AtlasError(status, code, msg, text);
}
