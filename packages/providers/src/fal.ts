import type { ImageGenerator, ImageRequest, ImageResult } from "./image.ts";
import type { ProviderDescriptor } from "./registry.ts";
import { paidFetch } from "../../core/src/spend-authority.ts";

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
  readonly baseUrl?: string | undefined;
  readonly defaultModel?: string | undefined;
  readonly fetchFn?: ((input: string | URL | Request, init?: RequestInit) => Promise<Response>) | undefined;
}

export const FAL_FLUX_DESCRIPTOR: ProviderDescriptor = {
  id: "fal-flux",
  label: "fal Flux Image Generator",
  capability: "image",
  models: [
    "fal-ai/flux/schnell",
    "fal-ai/flux/dev",
    "flux-schnell",
    "flux-dev",
  ],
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

  constructor(config: FalConfig = {}) {
    this.apiKey = config.apiKey ?? process.env.FAL_KEY;
    this.baseUrl = (config.baseUrl ?? "https://fal.run").replace(/\/+$/, "");
    this.defaultModel = config.defaultModel ?? "fal-ai/flux/schnell";
    this.fetchFn = config.fetchFn ?? fetch;
  }

  private resolveModel(requestedModel?: string): string {
    if (!requestedModel) return this.defaultModel;
    if (requestedModel === "flux-schnell") return "fal-ai/flux/schnell";
    if (requestedModel === "flux-dev") return "fal-ai/flux/dev";
    return requestedModel;
  }

  private calculateCostCents(model: string): number {
    if (model.includes("dev")) return 2.5;
    return 0.35;
  }

  async maxCostCents(req: ImageRequest): Promise<number> {
    return this.calculateCostCents(this.resolveModel(req.model));
  }

  async generate(req: ImageRequest): Promise<ImageResult> {
    const key = this.apiKey;
    if (!key || key.trim() === "") {
      throw new FalError(401, "UNAUTHORIZED", "FAL_KEY is not configured", "");
    }

    const model = this.resolveModel(req.model);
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

    let response: Response;
    let responseText = "";
    try {
      response = await paidFetch(
        "fal.flux",
        url,
        {
          method: "POST",
          headers: {
            Authorization: `Key ${key}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        },
        this.fetchFn
      );
      responseText = await response.text();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new FalError(0, "NETWORK_ERROR", msg, "");
    }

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

    // Fetch the image bytes from the returned URL
    let imageResponse: Response;
    let imageBuffer: ArrayBuffer;
    try {
      imageResponse = await this.fetchFn(firstImage.url);
      imageBuffer = await imageResponse.arrayBuffer();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new FalError(0, "IMAGE_FETCH_ERROR", `Failed to download image from ${firstImage.url}: ${msg}`, "");
    }

    const bytes = new Uint8Array(imageBuffer);
    const mediaType = firstImage.content_type ?? imageResponse.headers?.get("content-type") ?? "image/jpeg";
    const width = firstImage.width ?? req.width ?? 1024;
    const height = firstImage.height ?? req.height ?? 1024;
    const costCents = this.calculateCostCents(model);

    return {
      bytes,
      mediaType,
      width,
      height,
      costCents,
    };
  }
}
