import type { ImageGenerator, ImageRequest, ImageResult } from "./image.ts";
import type { ProviderDescriptor } from "./registry.ts";
import { paidFetch } from "../../core/src/spend-authority.ts";

export class OpenAIImageError extends Error {
  readonly status: number;
  readonly code: string | number;
  readonly responseBody: string;

  constructor(status: number, code: string | number, message: string, responseBody: string) {
    super(`OpenAI image error (${status} ${code}): ${message}`);
    this.name = "OpenAIImageError";
    this.status = status;
    this.code = code;
    this.responseBody = responseBody;
  }
}

export interface OpenAIImageConfig {
  readonly apiKey?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly defaultModel?: string | undefined;
  readonly fetchFn?: ((input: string | URL | Request, init?: RequestInit) => Promise<Response>) | undefined;
}

export const OPENAI_IMAGE_DESCRIPTOR: ProviderDescriptor = {
  id: "openai-image",
  label: "OpenAI Image Generator",
  capability: "image",
  models: [
    "gpt-image-1",
    "dall-e-3",
    "dall-e-2",
  ],
  credential: {
    envVar: "OPENAI_API_KEY",
    required: true,
  },
  capabilities: {
    textToImage: true,
    resolutionLimits: {
      maxWidth: 1792,
      maxHeight: 1792,
      supportedResolutions: ["1024x1024", "1792x1024", "1024x1792", "512x512", "256x256"],
      supportedAspectRatios: ["1:1", "16:9", "9:16"],
    },
  },
};

export class OpenAIImageGenerator implements ImageGenerator {
  readonly id = "openai-image";

  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;
  private readonly defaultModel: string;
  private readonly fetchFn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

  constructor(config: OpenAIImageConfig = {}) {
    this.apiKey = config.apiKey ?? process.env.OPENAI_API_KEY;
    this.baseUrl = (config.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    this.defaultModel = config.defaultModel ?? "dall-e-3";
    this.fetchFn = config.fetchFn ?? fetch;
  }

  private resolveSize(req: ImageRequest): string {
    if (req.width && req.height) {
      if (req.width === req.height) return "1024x1024";
      if (req.width > req.height) return "1792x1024";
      return "1024x1792";
    }
    if (req.aspectRatio === "16:9") return "1792x1024";
    if (req.aspectRatio === "9:16") return "1024x1792";
    return "1024x1024";
  }

  private calculateCostCents(model: string, size: string): number {
    if (model === "dall-e-2") return 1.8;
    if (size === "1792x1024" || size === "1024x1792") return 8.0;
    return 4.0;
  }

  async maxCostCents(req: ImageRequest): Promise<number> {
    return this.calculateCostCents(req.model ?? this.defaultModel, this.resolveSize(req));
  }

  async generate(req: ImageRequest): Promise<ImageResult> {
    const key = this.apiKey;
    if (!key || key.trim() === "") {
      throw new OpenAIImageError(401, "UNAUTHORIZED", "OPENAI_API_KEY is not configured", "");
    }

    const model = req.model ?? this.defaultModel;
    const size = this.resolveSize(req);
    const url = `${this.baseUrl}/images/generations`;

    const body: Record<string, unknown> = {
      model,
      prompt: req.prompt,
      n: 1,
      size,
    };

    let response: Response;
    let responseText = "";
    try {
      response = await paidFetch(
        "openai.image",
        url,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        },
        this.fetchFn
      );
      responseText = await response.text();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new OpenAIImageError(0, "NETWORK_ERROR", msg, "");
    }

    if (!response.ok) {
      let errCode: string | number = response.status;
      let errMsg = responseText;
      try {
        const errJson = JSON.parse(responseText) as { error?: { message?: string; code?: string } };
        if (errJson.error?.message) errMsg = errJson.error.message;
        if (errJson.error?.code) errCode = errJson.error.code;
      } catch {
        // Retain raw text
      }
      throw new OpenAIImageError(response.status, errCode, errMsg, responseText);
    }

    let parsed: {
      data?: Array<{ b64_json?: string; url?: string }>;
    };
    try {
      parsed = JSON.parse(responseText);
    } catch {
      throw new OpenAIImageError(response.status, "PARSE_ERROR", "Invalid JSON from OpenAI API", responseText);
    }

    const item = parsed.data?.[0];
    if (!item) {
      throw new OpenAIImageError(response.status, "EMPTY_OUTPUT", "OpenAI response contained no image data", responseText);
    }

    let bytes: Uint8Array;
    let mediaType = "image/png";

    if (item.b64_json) {
      bytes = Buffer.from(item.b64_json, "base64");
    } else if (item.url) {
      try {
        const imageRes = await this.fetchFn(item.url);
        const arrayBuf = await imageRes.arrayBuffer();
        bytes = new Uint8Array(arrayBuf);
        mediaType = imageRes.headers?.get("content-type") ?? "image/png";
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new OpenAIImageError(0, "IMAGE_FETCH_ERROR", `Failed to download image from ${item.url}: ${msg}`, "");
      }
    } else {
      throw new OpenAIImageError(response.status, "INVALID_DATA", "Image item had neither b64_json nor url", responseText);
    }

    const [wStr, hStr] = size.split("x");
    const width = Number(wStr) || 1024;
    const height = Number(hStr) || 1024;
    const costCents = this.calculateCostCents(model, size);

    return {
      bytes,
      mediaType,
      width,
      height,
      costCents,
    };
  }
}
