import {
  ElementsUnsupportedError,
  type GenerationOutcome,
  type GenerationRequest,
  type Submission,
  type VideoGenerator,
} from "../../core/src/ports.ts";
import {
  ModelUnavailableError,
  type ProviderDescriptor,
} from "./registry.ts";

export class LumaError extends Error {
  readonly status: number;
  readonly code: string | number;
  readonly responseBody: string;

  constructor(status: number, code: string | number, message: string, responseBody: string) {
    super(`Luma API error (${status}, code: ${code}): ${message}`);
    this.name = "LumaError";
    this.status = status;
    this.code = code;
    this.responseBody = responseBody;
  }
}

export interface LumaVideoConfig {
  readonly apiKey?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly pollTimeoutMs?: number | undefined;
  readonly fetchFn?: ((input: string | URL | Request, init?: RequestInit) => Promise<Response>) | undefined;
}

export const LUMA_VIDEO_MODELS = ["luma/dream-machine", "ray-1.6", "ray-2"] as const;
export type LumaVideoModel = (typeof LUMA_VIDEO_MODELS)[number];

export function lumaVideoMaxCostCents(_model: string): number {
  return 35;
}

/**
 * UNVERIFIED AGAINST LIVE API:
 * No LUMA_API_KEY is provisioned in this environment.
 * Implementation is unit-tested against documented Luma Dream Machine REST API.
 */
export const LUMA_VIDEO_DESCRIPTOR: ProviderDescriptor = {
  id: "luma-video",
  label: "Luma Dream Machine Video Generator",
  capability: "video",
  models: LUMA_VIDEO_MODELS,
  credential: {
    envVar: "LUMA_API_KEY",
    required: true,
  },
  capabilities: {
    textToVideo: true,
    imageToVideo: true,
    startFrameConditioning: true,
    endFrameConditioning: true,
    elementBinding: false,
    stockRetrieval: false,
    lipSync: false,
    durationLimits: {
      minSeconds: 5,
      maxSeconds: 9,
    },
    resolutionLimits: {
      maxWidth: 1920,
      maxHeight: 1080,
      supportedResolutions: ["720p", "1080p"],
      supportedAspectRatios: ["16:9", "9:16", "4:3", "3:4", "21:9", "9:21"],
    },
  },
};

export class LumaVideoGenerator implements VideoGenerator {
  readonly id = "luma-video";
  readonly models = LUMA_VIDEO_DESCRIPTOR.models;

  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;
  private readonly fetchFn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

  constructor(config: LumaVideoConfig = {}) {
    this.apiKey = config.apiKey ?? process.env.LUMA_API_KEY;
    this.baseUrl = (config.baseUrl ?? "https://api.lumalabs.ai/dream-machine/v1").replace(/\/+$/, "");
    this.fetchFn = config.fetchFn ?? fetch;
  }

  maxShotSeconds(_model: string): number {
    return 9;
  }

  async submit(model: string, req: GenerationRequest, _idempotencyKey: string): Promise<Submission> {
    if (!this.models.includes(model as LumaVideoModel)) {
      throw new ModelUnavailableError("video", model);
    }

    const key = this.apiKey;
    if (!key) {
      throw new LumaError(401, "UNAUTHORIZED", "LUMA_API_KEY is not configured", "");
    }

    if (req.elements && req.elements.length > 0) {
      throw new ElementsUnsupportedError(this.id);
    }

    const startImage =
      (req.settings["first_frame_url"] as string | undefined) ??
      (req.settings["image_url"] as string | undefined) ??
      (req.settings["start_image_url"] as string | undefined);

    const endImage =
      (req.settings["end_frame_url"] as string | undefined) ??
      (req.settings["tail_image_url"] as string | undefined) ??
      (req.settings["end_image_url"] as string | undefined);

    const body: Record<string, unknown> = {
      prompt: req.prompt,
    };

    if (req.settings["aspect_ratio"]) {
      body["aspect_ratio"] = req.settings["aspect_ratio"];
    }
    if (req.settings["loop"] !== undefined) {
      body["loop"] = Boolean(req.settings["loop"]);
    }

    if (startImage || endImage) {
      const keyframes: Record<string, unknown> = {};
      if (startImage) {
        keyframes["frame0"] = { type: "image", url: startImage };
      }
      if (endImage) {
        keyframes["frame1"] = { type: "image", url: endImage };
      }
      body["keyframes"] = keyframes;
    }

    const endpoint = `${this.baseUrl}/generations`;
    const res = await this.fetchFn(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const text = await res.text();
      let code: string | number = res.status;
      let message = res.statusText;
      try {
        const parsed = JSON.parse(text) as { detail?: string; error?: string; message?: string };
        message = parsed.detail ?? parsed.error ?? parsed.message ?? message;
      } catch {
        // use raw text
      }
      throw new LumaError(res.status, code, message, text);
    }

    const data = (await res.json()) as { id?: string };
    const id = data.id;
    if (!id) {
      throw new LumaError(500, "INVALID_RESPONSE", "Luma did not return generation id", JSON.stringify(data));
    }

    return {
      providerJobId: `luma:${id}`,
      maxCents: lumaVideoMaxCostCents(model),
    };
  }

  async poll(providerJobId: string): Promise<GenerationOutcome> {
    const key = this.apiKey;
    if (!key) {
      throw new LumaError(401, "UNAUTHORIZED", "LUMA_API_KEY is not configured", "");
    }

    const parts = providerJobId.split(":");
    if (parts.length < 2 || parts[0] !== "luma") {
      return {
        kind: "failed",
        reason: `Invalid luma providerJobId format: ${providerJobId}`,
        retryable: false,
      };
    }

    const id = parts[1]!;
    const endpoint = `${this.baseUrl}/generations/${id}`;

    const res = await this.fetchFn(endpoint, {
      headers: {
        Authorization: `Bearer ${key}`,
      },
    });

    if (res.status === 404) {
      return {
        kind: "failed",
        reason: `Luma generation not found: ${providerJobId}`,
        retryable: false,
      };
    }

    if (!res.ok) {
      const text = await res.text();
      return {
        kind: "failed",
        reason: `Luma status check failed with HTTP ${res.status}: ${text}`,
        retryable: res.status >= 500,
      };
    }

    const data = (await res.json()) as {
      state?: "queued" | "dreaming" | "completed" | "failed";
      failure_reason?: string;
      assets?: { video?: string };
    };

    if (data.state === "queued" || data.state === "dreaming") {
      return { kind: "pending" };
    }

    if (data.state === "failed") {
      return {
        kind: "failed",
        reason: data.failure_reason || "Luma generation failed",
        retryable: false,
      };
    }

    if (data.state === "completed") {
      const videoUrl = data.assets?.video;
      if (!videoUrl) {
        return {
          kind: "failed",
          reason: `Luma response completed without video asset: ${JSON.stringify(data)}`,
          retryable: false,
        };
      }

      const mediaRes = await this.fetchFn(videoUrl);
      if (!mediaRes.ok) {
        return {
          kind: "failed",
          reason: `Failed to download Luma video bytes from ${videoUrl}: HTTP ${mediaRes.status}`,
          retryable: true,
        };
      }

      const arrayBuf = await mediaRes.arrayBuffer();
      const bytes = new Uint8Array(arrayBuf);
      const mediaType = mediaRes.headers.get("content-type") || "video/mp4";

      return {
        kind: "ready",
        bytes,
        mediaType,
        costCents: lumaVideoMaxCostCents("luma/dream-machine"),
      };
    }

    return { kind: "pending" };
  }

  async cancel(_providerJobId: string): Promise<void> {
    // Luma v1 API does not expose a public generation cancellation endpoint
  }
}
