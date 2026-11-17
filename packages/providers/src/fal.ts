import type { ImageGenerator, ImageRequest, ImageResult } from "./image.ts";
import type { ProviderDescriptor } from "./registry.ts";
import { paidFetch } from "../../core/src/spend-authority.ts";
import { FAL_STILL_MODELS } from "../../core/src/fal-request-shape.ts";
import type { HostedMediaDownloader, HostedProviderOperation, PreparedProviderRequest } from "./kie.ts";
import { responseContainsCredential } from "../../core/src/secret-scan.ts";

export class FalError extends Error {
  readonly status: number;
  readonly code: string | number;
  readonly responseBody: string;

  constructor(status: number, code: string | number, message: string, responseBody: string) {
    super(`fal error (${status} ${code}): ${message}`);
    this.name = "FalError";
    this.status = status;
    this.code = code;
    this.responseBody = responseBody;
  }
}

export interface FalConfig {
  readonly apiKey?: string | undefined;
  readonly credentialMode?: "local" | "hosted" | "prepare";
  readonly operation?: HostedProviderOperation;
  readonly downloadMedia?: HostedMediaDownloader;
  readonly baseUrl?: string | undefined;
  readonly defaultModel?: string | undefined;
  readonly fetchFn?: ((input: string | URL | Request, init?: RequestInit) => Promise<Response>) | undefined;
}

export interface PreparedFalImageRequest extends PreparedProviderRequest {
  readonly width: number | undefined;
  readonly height: number | undefined;
}

export const FAL_FLUX_DESCRIPTOR: ProviderDescriptor = {
  id: "fal-flux",
  label: "fal Flux Image Generator",
  capability: "image",
  models: Object.keys(FAL_STILL_MODELS),
  credential: {
    envVar: "FAL_KEY",
    required: true,
  },
  capabilities: {
    textToImage: true,
    resolutionLimits: {
      maxWidth: 2048,
      maxHeight: 2048,
      supportedAspectRatios: ["1:1", "16:9", "9:16", "4:3", "3:4"],
    },
  },
};

export class FalFluxImageGenerator implements ImageGenerator {
  readonly id = "fal-flux";

  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;
  private readonly defaultModel: string;
  private readonly fetchFn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  private readonly operation: HostedProviderOperation | undefined;
  private readonly hosted: boolean;
  private readonly preparationOnly: boolean;
  private readonly downloadMedia: HostedMediaDownloader | undefined;

  constructor(config: FalConfig = {}) {
    this.hosted = config.credentialMode === "hosted";
    this.preparationOnly = config.credentialMode === "prepare";
    if (this.preparationOnly && !config.defaultModel?.trim()) {
      throw new FalError(400, "MODEL_REQUIRED", "Image preparation requires a configured model", "");
    }
    if (this.hosted &&
      (!config.apiKey?.trim() || !config.defaultModel?.trim() || !config.operation?.accountId ||
        !config.operation.operationId || !Number.isSafeInteger(config.operation.credentialRevision) ||
        config.operation.credentialRevision < 1 || !config.operation.execute)) {
      throw new FalError(401, "HOSTED_CONFIG", "Hosted fal requires an account key, configured model and operation context", "");
    }
    this.apiKey = this.preparationOnly ? undefined : this.hosted ? config.apiKey : config.apiKey ?? process.env.FAL_KEY;
    this.operation = config.operation;
    this.downloadMedia = config.downloadMedia;
    this.baseUrl = (config.baseUrl ?? "https://fal.run").replace(/\/+$/, "");
    this.defaultModel = config.defaultModel ?? "fal-ai/flux/schnell";
    this.fetchFn = config.fetchFn ?? fetch;
  }

  private resolveModel(requestedModel?: string): string {
    if (!requestedModel) return this.defaultModel;
    return Object.hasOwn(FAL_STILL_MODELS, requestedModel) ? FAL_STILL_MODELS[requestedModel as keyof typeof FAL_STILL_MODELS] : requestedModel;
  }

  private calculateCostCents(model: string): number {
    if (model.includes("dev")) return 2.5;
    return 0.35;
  }

  async maxCostCents(req: ImageRequest): Promise<number> {
    return this.calculateCostCents(this.resolveModel(req.model));
  }

  prepare(req: ImageRequest): PreparedFalImageRequest {

    const model = this.resolveModel(req.model);
    if ((this.hosted || this.preparationOnly) && model !== this.defaultModel) {
      throw new FalError(400, "MODEL_MISMATCH", "Requested model differs from the hosted operation model", "");
    }
    const url = `${this.baseUrl}/${model}`;

    const body: Record<string, unknown> = {
      prompt: req.prompt,
      enable_safety_checker: false,
    };

    if (req.width && req.height) {
      body.image_size = { width: req.width, height: req.height };
    } else if (req.aspectRatio) {
      if (req.aspectRatio === "16:9") {
        body.image_size = "landscape_16_9";
      } else if (req.aspectRatio === "9:16") {
        body.image_size = "portrait_16_9";
      } else if (req.aspectRatio === "4:3") {
        body.image_size = "landscape_4_3";
      } else if (req.aspectRatio === "1:1") {
        body.image_size = "square_hd";
      }
    }

    if (req.seed !== undefined) {
      body.seed = req.seed;
    }

    return Object.freeze({
      endpointId: "fal.flux", url, method: "POST", body: JSON.stringify(body),
      model, maxCostCents: this.calculateCostCents(model), width: req.width, height: req.height,
    });
  }

  async generate(req: ImageRequest): Promise<ImageResult> {
    if (!this.apiKey) throw new FalError(401, "UNAUTHORIZED", "FAL_KEY is not configured", "");
    return this.generatePrepared(this.prepare(req));
  }

  async generatePrepared(request: PreparedFalImageRequest): Promise<ImageResult> {
    const key = this.apiKey;
    if (!key || key.trim() === "") throw new FalError(401, "UNAUTHORIZED", "FAL_KEY is not configured", "");
    if (this.hosted && !this.downloadMedia) throw new FalError(500, "MEDIA_BROKER_REQUIRED", "Hosted image generation requires a safe media broker", "");
    const prepared = Object.freeze({ ...request });
    if (prepared.endpointId !== "fal.flux" || prepared.method !== "POST" ||
      (this.hosted && prepared.model !== this.defaultModel)) {
      throw new FalError(400, "INVALID_TRANSPORT", "Invalid hosted image transport", "");
    }
    const dispatch = async (): Promise<{ value: ImageResult; acknowledgement?: { providerJobId: string } }> => {
      let response: Response;
      let responseText = "";
      try {
        response = await paidFetch(
          prepared.endpointId,
          prepared.url,
          {
            method: prepared.method,
            headers: {
              Authorization: `Key ${key}`,
              "Content-Type": "application/json",
            },
            body: prepared.body,
          },
          this.fetchFn
        );
        responseText = await response.text();
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new FalError(0, "NETWORK_ERROR", responseContainsCredential(msg, key) ? "fal request failed" : msg, "");
      }

      if (responseContainsCredential(responseText, key)) {
        throw new FalError(response.status, "SECRET_IN_RESPONSE", "fal response contained a credential", "");
      }
      const requestId = response.headers.get("x-fal-request-id") ?? response.headers.get("x-request-id");
      if (requestId && responseContainsCredential(requestId, key)) throw new FalError(response.status, "SECRET_IN_RESPONSE", "fal response contained a credential", "");

      if (!response.ok) {
        throw new FalError(response.status, "API_ERROR", responseText, responseText);
      }

      let parsed: {
        images?: Array<{ url: string; width?: number; height?: number; content_type?: string }>;
      };
      try {
        parsed = JSON.parse(responseText);
      } catch {
        throw new FalError(response.status, "PARSE_ERROR", "Invalid JSON from fal API", responseText);
      }

      const firstImage = parsed.images?.[0];
      if (!firstImage?.url) {
        throw new FalError(response.status, "EMPTY_OUTPUT", "fal response contained no images", responseText);
      }

      let bytes: Uint8Array;
      let mediaType: string;
      if (this.hosted) {
        const media = await this.downloadMedia!(firstImage.url);
        bytes = media.bytes;
        mediaType = media.mediaType;
      } else {
        let imageResponse: Response;
        let imageBuffer: ArrayBuffer;
        try {
          imageResponse = await this.fetchFn(firstImage.url);
          if (!imageResponse.ok) {
            throw new FalError(imageResponse.status, "IMAGE_FETCH_ERROR", "Failed to download generated image", "");
          }
          imageBuffer = await imageResponse.arrayBuffer();
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new FalError(0, "IMAGE_FETCH_ERROR", responseContainsCredential(msg, key) ? "Failed to download image" : `Failed to download image: ${msg}`, "");
        }
        bytes = new Uint8Array(imageBuffer);
        mediaType = firstImage.content_type ?? imageResponse.headers?.get("content-type") ?? "image/jpeg";
      }
      if (responseContainsCredential(bytes, key) || responseContainsCredential(mediaType, key)) {
        throw new FalError(response.status, "SECRET_IN_RESPONSE", "fal media contained a credential", "");
      }
      const width = firstImage.width ?? prepared.width ?? 1024;
      const height = firstImage.height ?? prepared.height ?? 1024;
      const costCents = this.calculateCostCents(prepared.model);
      const acknowledgement = requestId ? { providerJobId: requestId } : undefined;
      return { value: { bytes, mediaType, width, height, costCents }, ...(acknowledgement ? { acknowledgement } : {}) };
    };
    if (this.operation) {
      return this.operation.execute({
        accountId: this.operation.accountId, operationId: this.operation.operationId,
        credentialRevision: this.operation.credentialRevision, provider: "fal.flux",
        model: prepared.model, maxCostCents: prepared.maxCostCents, phase: "request",
      }, dispatch);
    }
    return (await dispatch()).value;
  }
}
