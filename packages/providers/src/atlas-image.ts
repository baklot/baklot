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

const FLUX_3_ASPECTS = ["21:9", "2:1", "16:9", "3:2", "7:5", "4:3", "5:4", "1:1", "4:5", "3:4", "5:7", "2:3", "9:16", "1:2"];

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
      const divisor = greatestCommonDivisor(width, height);
      const aspect = `${width / divisor}:${height / divisor}`;
      if (!FLUX_3_ASPECTS.includes(aspect)) {
        throw new AtlasError(400, "UNSUPPORTED_ASPECT", `black-forest-labs/flux-3/text-to-image has no ${aspect} aspect ratio`);
      }
      return { aspect_ratio: aspect, resolution: "1k", output_format: "jpeg" };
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
    this.client = new AtlasClient(config);
    this.fetchFn = config.fetchFn ?? globalThis.fetch;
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

    const download = await this.fetchFn(done.resultUrl);
    if (!download.ok) {
      throw new AtlasError(download.status, "DOWNLOAD_FAILED", `Failed to download the image from ${done.resultUrl}: HTTP ${download.status}`);
    }
    const bytes = new Uint8Array(await download.arrayBuffer());
    if (bytes.length === 0) throw new AtlasError(200, "EMPTY_IMAGE", `Prediction ${done.predictionId} returned an empty image`);
    const settledDollars = atlasSettledPriceDollars(done.rawResponse);

    return {
      image: {
        bytes,
        mediaType: download.headers.get("content-type") ?? "image/jpeg",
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
}
