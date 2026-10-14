import type { ImageGenerator, ImageRequest, ImageResult } from "./image.ts";
import type { ProviderDescriptor } from "./registry.ts";

export class ReplicateError extends Error {
  readonly status: number;
  readonly code: string | number;
  readonly responseBody: string;

  constructor(status: number, code: string | number, message: string, responseBody: string) {
    super(`Replicate error (${status} ${code}): ${message}`);
    this.name = "ReplicateError";
    this.status = status;
    this.code = code;
    this.responseBody = responseBody;
  }
}

export interface ReplicateConfig {
  readonly apiKey?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly defaultModel?: string | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly pollTimeoutMs?: number | undefined;
  readonly fetchFn?: ((input: string | URL | Request, init?: RequestInit) => Promise<Response>) | undefined;
}

export const REPLICATE_FLUX_DESCRIPTOR: ProviderDescriptor = {
  id: "replicate-flux",
  label: "Replicate Flux Image Generator",
  capability: "image",
  models: [
    "black-forest-labs/flux-schnell",
    "black-forest-labs/flux-dev",
  ],
  credential: {
    envVar: "REPLICATE_API_TOKEN",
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

export class ReplicateFluxImageGenerator implements ImageGenerator {
  readonly id = "replicate-flux";

  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;
  private readonly defaultModel: string;
  private readonly pollIntervalMs: number;
  private readonly pollTimeoutMs: number;
  private readonly fetchFn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

  constructor(config: ReplicateConfig = {}) {
    this.apiKey = config.apiKey ?? process.env.REPLICATE_API_TOKEN;
    this.baseUrl = (config.baseUrl ?? "https://api.replicate.com/v1").replace(/\/+$/, "");
    this.defaultModel = config.defaultModel ?? "black-forest-labs/flux-schnell";
    this.pollIntervalMs = config.pollIntervalMs ?? 1000;
    this.pollTimeoutMs = config.pollTimeoutMs ?? 60_000;
    this.fetchFn = config.fetchFn ?? fetch;
  }

  private resolveAspectRatio(req: ImageRequest): string {
    if (req.aspectRatio) return req.aspectRatio;
    if (req.width && req.height) {
      if (req.width === req.height) return "1:1";
      if (req.width > req.height) return "16:9";
      return "9:16";
    }
    return "1:1";
  }

  private calculateCostCents(model: string): number {
    if (model.includes("dev")) return 2.5;
    return 0.3;
  }

  async generate(req: ImageRequest): Promise<ImageResult> {
    const key = this.apiKey;
    if (!key || key.trim() === "") {
      throw new ReplicateError(401, "UNAUTHORIZED", "REPLICATE_API_TOKEN is not configured", "");
    }

    const model = req.model ?? this.defaultModel;
    const aspectRatio = this.resolveAspectRatio(req);
    const url = `${this.baseUrl}/models/${model}/predictions`;

    const input: Record<string, unknown> = {
      prompt: req.prompt,
      aspect_ratio: aspectRatio,
      output_format: "jpg",
    };
    if (req.seed !== undefined) {
      input.seed = req.seed;
    }

    let response: Response;
    let responseText = "";
    try {
      response = await this.fetchFn(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          Prefer: "wait",
        },
        body: JSON.stringify({ input }),
      });
      responseText = await response.text();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ReplicateError(0, "NETWORK_ERROR", msg, "");
    }

    if (!response.ok) {
      let errDetail = responseText;
      try {
        const parsed = JSON.parse(responseText) as { detail?: string; title?: string };
        if (parsed.detail) errDetail = parsed.detail;
      } catch {
        // Retain raw
      }
      throw new ReplicateError(response.status, "API_ERROR", errDetail, responseText);
    }

    let prediction: {
      id?: string;
      status?: "starting" | "processing" | "succeeded" | "failed" | "canceled";
      output?: string | string[];
      error?: string;
      urls?: { get?: string };
    };
    try {
      prediction = JSON.parse(responseText);
    } catch {
      throw new ReplicateError(response.status, "PARSE_ERROR", "Invalid JSON from Replicate", responseText);
    }

    const startTime = Date.now();
    while (prediction.status !== "succeeded") {
      if (prediction.status === "failed" || prediction.status === "canceled") {
        throw new ReplicateError(500, "PREDICTION_FAILED", prediction.error ?? `Prediction ${prediction.status}`, responseText);
      }

      if (Date.now() - startTime > this.pollTimeoutMs) {
        throw new ReplicateError(408, "TIMEOUT", "Timed out waiting for Replicate prediction", responseText);
      }

      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, this.pollIntervalMs);
      await promise;

      const pollUrl = prediction.urls?.get ?? `${this.baseUrl}/predictions/${prediction.id}`;
      const pollRes = await this.fetchFn(pollUrl, {
        headers: { Authorization: `Bearer ${key}` },
      });
      const pollText = await pollRes.text();
      if (!pollRes.ok) {
        throw new ReplicateError(pollRes.status, "POLL_ERROR", pollText, pollText);
      }
      prediction = JSON.parse(pollText);
    }

    const outputUrl = Array.isArray(prediction.output) ? prediction.output[0] : prediction.output;
    if (!outputUrl || typeof outputUrl !== "string") {
      throw new ReplicateError(500, "EMPTY_OUTPUT", "Prediction succeeded but output URL is missing", responseText);
    }

    let imgRes: Response;
    let imgBuf: ArrayBuffer;
    try {
      imgRes = await this.fetchFn(outputUrl);
      imgBuf = await imgRes.arrayBuffer();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ReplicateError(0, "IMAGE_FETCH_ERROR", `Failed to download image from ${outputUrl}: ${msg}`, "");
    }

    const bytes = new Uint8Array(imgBuf);
    const mediaType = imgRes.headers?.get("content-type") ?? "image/jpeg";
    const width = req.width ?? 1024;
    const height = req.height ?? 1024;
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
