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

export class RunwayError extends Error {
  readonly status: number;
  readonly code: string | number;
  readonly responseBody: string;

  constructor(status: number, code: string | number, message: string, responseBody: string) {
    super(`Runway API error (${status}, code: ${code}): ${message}`);
    this.name = "RunwayError";
    this.status = status;
    this.code = code;
    this.responseBody = responseBody;
  }
}

export interface RunwayVideoConfig {
  readonly apiKey?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly apiVersion?: string | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly pollTimeoutMs?: number | undefined;
  readonly fetchFn?: ((input: string | URL | Request, init?: RequestInit) => Promise<Response>) | undefined;
}

export const RUNWAY_VIDEO_MODELS = ["gen3a_turbo"] as const;
export type RunwayVideoModel = (typeof RUNWAY_VIDEO_MODELS)[number];

export function runwayVideoMaxCostCents(_model: string): number {
  return 50;
}

/**
 * UNVERIFIED AGAINST LIVE API:
 * No RUNWAY_API_KEY is provisioned in this environment.
 * Implementation is unit-tested against documented Runway Gen-3 Alpha REST API.
 */
export const RUNWAY_VIDEO_DESCRIPTOR: ProviderDescriptor = {
  id: "runway-video",
  label: "Runway Gen-3 Video Generator",
  capability: "video",
  models: RUNWAY_VIDEO_MODELS,
  credential: {
    envVar: "RUNWAY_API_KEY",
    required: true,
  },
  capabilities: {
    textToVideo: true,
    imageToVideo: true,
    startFrameConditioning: true,
    endFrameConditioning: false,
    elementBinding: false,
    stockRetrieval: false,
    lipSync: false,
    durationLimits: {
      minSeconds: 5,
      maxSeconds: 10,
    },
    resolutionLimits: {
      maxWidth: 1280,
      maxHeight: 768,
      supportedResolutions: ["768p"],
      supportedAspectRatios: ["16:9", "9:16"],
    },
  },
};

export class RunwayVideoGenerator implements VideoGenerator {
  readonly id = "runway-video";
  readonly models = RUNWAY_VIDEO_DESCRIPTOR.models;

  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;
  private readonly apiVersion: string;
  private readonly fetchFn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

  constructor(config: RunwayVideoConfig = {}) {
    this.apiKey = config.apiKey ?? process.env.RUNWAY_API_KEY;
    this.baseUrl = (config.baseUrl ?? "https://api.dev.runwayml.com/v1").replace(/\/+$/, "");
    this.apiVersion = config.apiVersion ?? "2024-09-13";
    this.fetchFn = config.fetchFn ?? fetch;
  }

  maxShotSeconds(_model: string): number {
    return 10;
  }

  async submit(model: string, req: GenerationRequest, _idempotencyKey: string): Promise<Submission> {
    if (!this.models.includes(model as RunwayVideoModel)) {
      throw new ModelUnavailableError("video", model);
    }

    const key = this.apiKey;
    if (!key) {
      throw new RunwayError(401, "UNAUTHORIZED", "RUNWAY_API_KEY is not configured", "");
    }

    if (req.elements && req.elements.length > 0) {
      throw new ElementsUnsupportedError(this.id);
    }

    const startImage =
      (req.settings["promptImage"] as string | undefined) ??
      (req.settings["first_frame_url"] as string | undefined) ??
      (req.settings["image_url"] as string | undefined);

    const durationSeconds = Math.max(5, Math.min(10, Math.round(req.frames / Math.max(1, req.fps))));
    const duration = durationSeconds >= 8 ? 10 : 5;

    const body: Record<string, unknown> = {
      model,
      promptText: req.prompt,
      duration,
      ratio: req.settings["ratio"] ?? "1280:768",
    };

    if (startImage) {
      body["promptImage"] = startImage;
    }

    const endpoint = `${this.baseUrl}/image_to_video`;
    const res = await this.fetchFn(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "X-Runway-Version": this.apiVersion,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const text = await res.text();
      let code: string | number = res.status;
      let message = res.statusText;
      try {
        const parsed = JSON.parse(text) as { error?: string; message?: string };
        message = parsed.error ?? parsed.message ?? message;
      } catch {
        // use raw text
      }
      throw new RunwayError(res.status, code, message, text);
    }

    const data = (await res.json()) as { id?: string };
    const id = data.id;
    if (!id) {
      throw new RunwayError(500, "INVALID_RESPONSE", "Runway did not return task id", JSON.stringify(data));
    }

    return {
      providerJobId: `runway:${id}`,
      maxCents: runwayVideoMaxCostCents(model),
    };
  }

  async poll(providerJobId: string): Promise<GenerationOutcome> {
    const key = this.apiKey;
    if (!key) {
      throw new RunwayError(401, "UNAUTHORIZED", "RUNWAY_API_KEY is not configured", "");
    }

    const parts = providerJobId.split(":");
    if (parts.length < 2 || parts[0] !== "runway") {
      return {
        kind: "failed",
        reason: `Invalid runway providerJobId format: ${providerJobId}`,
        retryable: false,
      };
    }

    const id = parts[1]!;
    const endpoint = `${this.baseUrl}/tasks/${id}`;

    const res = await this.fetchFn(endpoint, {
      headers: {
        Authorization: `Bearer ${key}`,
        "X-Runway-Version": this.apiVersion,
      },
    });

    if (res.status === 404) {
      return {
        kind: "failed",
        reason: `Runway task not found: ${providerJobId}`,
        retryable: false,
      };
    }

    if (!res.ok) {
      const text = await res.text();
      return {
        kind: "failed",
        reason: `Runway status check failed with HTTP ${res.status}: ${text}`,
        retryable: res.status >= 500,
      };
    }

    const data = (await res.json()) as {
      status?: "PENDING" | "THROTTLED" | "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELLED";
      failure?: string;
      failureCode?: string;
      output?: string[];
    };

    if (data.status === "PENDING" || data.status === "THROTTLED" || data.status === "RUNNING") {
      return { kind: "pending" };
    }

    if (data.status === "FAILED" || data.status === "CANCELLED") {
      return {
        kind: "failed",
        reason: data.failure || `Runway task ${data.status} (code: ${data.failureCode})`,
        retryable: false,
      };
    }

    if (data.status === "SUCCEEDED") {
      const videoUrl = data.output?.[0];
      if (!videoUrl) {
        return {
          kind: "failed",
          reason: `Runway response succeeded without video output: ${JSON.stringify(data)}`,
          retryable: false,
        };
      }

      const mediaRes = await this.fetchFn(videoUrl);
      if (!mediaRes.ok) {
        return {
          kind: "failed",
          reason: `Failed to download Runway video bytes from ${videoUrl}: HTTP ${mediaRes.status}`,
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
        costCents: runwayVideoMaxCostCents("gen3a_turbo"),
      };
    }

    return { kind: "pending" };
  }

  async cancel(providerJobId: string): Promise<void> {
    const key = this.apiKey;
    if (!key) return;

    const parts = providerJobId.split(":");
    if (parts.length < 2 || parts[0] !== "runway") return;

    const id = parts[1]!;
    const endpoint = `${this.baseUrl}/tasks/${id}`;

    try {
      await this.fetchFn(endpoint, {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${key}`,
          "X-Runway-Version": this.apiVersion,
        },
      });
    } catch {
      // Best-effort cancellation
    }
  }
}
