import {
  ElementsUnsupportedError,
  type GenerationOutcome,
  type GenerationRequest,
  type Submission,
  type VideoGenerator,
} from "../../core/src/ports.ts";
import {
  ModelUnavailableError,
  type ProviderCapabilitySet,
  type ProviderDescriptor,
} from "./registry.ts";

export class FalError extends Error {
  readonly status: number;
  readonly code: string | number;
  readonly responseBody: string;

  constructor(status: number, code: string | number, message: string, responseBody: string) {
    super(`fal.ai API error (${status}, code: ${code}): ${message}`);
    this.name = "FalError";
    this.status = status;
    this.code = code;
    this.responseBody = responseBody;
  }
}

export interface FalVideoConfig {
  readonly apiKey?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly pollTimeoutMs?: number | undefined;
  readonly fetchFn?: ((input: string | URL | Request, init?: RequestInit) => Promise<Response>) | undefined;
}

export const FAL_VIDEO_MODELS = [
  "fal-ai/fast-svd/text-to-video",
  "fal-ai/ltx-video",
  "fal-ai/ltx-video/image-to-video",
  "fal-ai/luma-dream-machine",
  "fal-ai/luma-dream-machine/image-to-video",
  "fal-ai/kling-video/v1/standard/text-to-video",
  "fal-ai/kling-video/v1/standard/image-to-video",
  "fal-ai/minimax-video",
  "fal-ai/minimax-video/image-to-video",
  "fal-ai/hunyuan-video",
] as const;

export type FalVideoModel = (typeof FAL_VIDEO_MODELS)[number];

export function falVideoMaxCostCents(model: string): number {
  if (model.includes("fast-svd")) return 5;
  if (model.includes("ltx-video")) return 10;
  if (model.includes("hunyuan")) return 20;
  if (model.includes("kling")) return 50;
  if (model.includes("luma")) return 50;
  if (model.includes("minimax")) return 50;
  return 35;
}

export const FAL_VIDEO_MODEL_CAPABILITIES: Readonly<Record<string, ProviderCapabilitySet>> = {
  "fal-ai/fast-svd/text-to-video": {
    textToVideo: true,
    imageToVideo: false,
    startFrameConditioning: false,
    endFrameConditioning: false,
    elementBinding: false,
    stockRetrieval: false,
    lipSync: false,
    durationLimits: {
      minSeconds: 2,
      maxSeconds: 4,
    },
    resolutionLimits: {
      maxWidth: 1024,
      maxHeight: 576,
      supportedAspectRatios: ["16:9", "4:3", "1:1"],
    },
  },
  "fal-ai/ltx-video": {
    textToVideo: true,
    imageToVideo: false,
    startFrameConditioning: false,
    endFrameConditioning: false,
    elementBinding: false,
    stockRetrieval: false,
    lipSync: false,
    durationLimits: {
      minSeconds: 1,
      maxSeconds: 5,
    },
    resolutionLimits: {
      maxWidth: 1280,
      maxHeight: 720,
    },
  },
  "fal-ai/ltx-video/image-to-video": {
    textToVideo: false,
    imageToVideo: true,
    startFrameConditioning: true,
    endFrameConditioning: false,
    elementBinding: false,
    stockRetrieval: false,
    lipSync: false,
    durationLimits: {
      minSeconds: 1,
      maxSeconds: 5,
    },
    resolutionLimits: {
      maxWidth: 1280,
      maxHeight: 720,
    },
  },
  "fal-ai/luma-dream-machine": {
    textToVideo: true,
    imageToVideo: false,
    startFrameConditioning: false,
    endFrameConditioning: false,
    elementBinding: false,
    stockRetrieval: false,
    lipSync: false,
    durationLimits: {
      minSeconds: 5,
      maxSeconds: 5,
    },
    resolutionLimits: {
      maxWidth: 1920,
      maxHeight: 1080,
      supportedAspectRatios: ["16:9", "9:16", "4:3", "3:4", "21:9", "9:21"],
    },
  },
  "fal-ai/luma-dream-machine/image-to-video": {
    textToVideo: false,
    imageToVideo: true,
    startFrameConditioning: true,
    endFrameConditioning: true,
    elementBinding: false,
    stockRetrieval: false,
    lipSync: false,
    durationLimits: {
      minSeconds: 5,
      maxSeconds: 5,
    },
    resolutionLimits: {
      maxWidth: 1920,
      maxHeight: 1080,
      supportedAspectRatios: ["16:9", "9:16", "4:3", "3:4", "21:9", "9:21"],
    },
  },
  "fal-ai/kling-video/v1/standard/text-to-video": {
    textToVideo: true,
    imageToVideo: false,
    startFrameConditioning: false,
    endFrameConditioning: false,
    elementBinding: false,
    stockRetrieval: false,
    lipSync: false,
    durationLimits: {
      minSeconds: 5,
      maxSeconds: 10,
    },
    resolutionLimits: {
      maxWidth: 1920,
      maxHeight: 1080,
      supportedAspectRatios: ["16:9", "9:16", "1:1"],
    },
  },
  "fal-ai/kling-video/v1/standard/image-to-video": {
    textToVideo: false,
    imageToVideo: true,
    startFrameConditioning: true,
    endFrameConditioning: true,
    elementBinding: false,
    stockRetrieval: false,
    lipSync: false,
    durationLimits: {
      minSeconds: 5,
      maxSeconds: 10,
    },
    resolutionLimits: {
      maxWidth: 1920,
      maxHeight: 1080,
      supportedAspectRatios: ["16:9", "9:16", "1:1"],
    },
  },
  "fal-ai/minimax-video": {
    textToVideo: true,
    imageToVideo: false,
    startFrameConditioning: false,
    endFrameConditioning: false,
    elementBinding: false,
    stockRetrieval: false,
    lipSync: false,
    durationLimits: {
      minSeconds: 6,
      maxSeconds: 6,
    },
    resolutionLimits: {
      maxWidth: 1920,
      maxHeight: 1080,
    },
  },
  "fal-ai/minimax-video/image-to-video": {
    textToVideo: false,
    imageToVideo: true,
    startFrameConditioning: true,
    endFrameConditioning: false,
    elementBinding: false,
    stockRetrieval: false,
    lipSync: false,
    durationLimits: {
      minSeconds: 6,
      maxSeconds: 6,
    },
    resolutionLimits: {
      maxWidth: 1920,
      maxHeight: 1080,
    },
  },
  "fal-ai/hunyuan-video": {
    textToVideo: true,
    imageToVideo: false,
    startFrameConditioning: false,
    endFrameConditioning: false,
    elementBinding: false,
    stockRetrieval: false,
    lipSync: false,
    durationLimits: {
      minSeconds: 3,
      maxSeconds: 5,
    },
    resolutionLimits: {
      maxWidth: 1280,
      maxHeight: 720,
    },
  },
};

export const FAL_VIDEO_DESCRIPTOR: ProviderDescriptor = {
  id: "fal-video",
  label: "fal.ai Video Generator",
  capability: "video",
  models: FAL_VIDEO_MODELS,
  credential: {
    envVar: "FAL_KEY",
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
      minSeconds: 1,
      maxSeconds: 10,
    },
    resolutionLimits: {
      maxWidth: 1920,
      maxHeight: 1080,
      supportedResolutions: ["512p", "720p", "1080p"],
      supportedAspectRatios: ["16:9", "9:16", "4:3", "3:4", "1:1", "21:9", "9:21"],
    },
  },
  modelCapabilities: FAL_VIDEO_MODEL_CAPABILITIES,
};

export class FalVideoGenerator implements VideoGenerator {
  readonly id = "fal-video";
  readonly models = FAL_VIDEO_DESCRIPTOR.models;

  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;
  private readonly fetchFn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

  constructor(config: FalVideoConfig = {}) {
    this.apiKey = config.apiKey ?? process.env.FAL_KEY;
    this.baseUrl = (config.baseUrl ?? "https://queue.fal.run").replace(/\/+$/, "");
    this.fetchFn = config.fetchFn ?? fetch;
  }

  maxShotSeconds(model: string): number {
    const caps = FAL_VIDEO_MODEL_CAPABILITIES[model];
    return caps?.durationLimits?.maxSeconds ?? 5;
  }

  async submit(model: string, req: GenerationRequest, _idempotencyKey: string): Promise<Submission> {
    if (!this.models.includes(model as FalVideoModel)) {
      throw new ModelUnavailableError("video", model);
    }

    const key = this.apiKey;
    if (!key) {
      throw new FalError(401, "UNAUTHORIZED", "FAL_KEY is not configured", "");
    }

    if (req.elements && req.elements.length > 0) {
      throw new ElementsUnsupportedError(this.id);
    }

    const startImage =
      (req.settings["first_frame_url"] as string | undefined) ??
      (req.settings["image_url"] as string | undefined) ??
      (req.settings["first_frame_base64"] as string | undefined);

    const endImage =
      (req.settings["end_frame_url"] as string | undefined) ??
      (req.settings["tail_image_url"] as string | undefined) ??
      (req.settings["last_frame_url"] as string | undefined);

    const payload: Record<string, unknown> = {
      prompt: req.prompt,
    };

    if (req.negativePrompt) {
      payload["negative_prompt"] = req.negativePrompt;
    }
    if (req.seed !== null && req.seed !== undefined) {
      payload["seed"] = req.seed;
    }

    if (startImage) {
      payload["image_url"] = startImage;
    }

    if (model.includes("luma")) {
      if (endImage) {
        payload["end_image_url"] = endImage;
      }
      if (req.settings["aspect_ratio"]) {
        payload["aspect_ratio"] = req.settings["aspect_ratio"];
      }
      if (req.settings["loop"] !== undefined) {
        payload["loop"] = Boolean(req.settings["loop"]);
      }
    } else if (model.includes("kling")) {
      if (endImage) {
        payload["tail_image_url"] = endImage;
      }
      const durationSeconds = Math.max(5, Math.min(10, Math.round(req.frames / Math.max(1, req.fps))));
      payload["duration"] = durationSeconds >= 8 ? "10" : "5";
    } else if (model.includes("fast-svd")) {
      if (req.fps) {
        payload["fps"] = req.fps;
      }
      if (req.settings["video_size"]) {
        payload["video_size"] = req.settings["video_size"];
      }
    }

    for (const [k, v] of Object.entries(req.settings)) {
      if (!(k in payload) && !k.endsWith("_url") && !k.endsWith("_base64")) {
        payload[k] = v;
      }
    }

    const endpoint = `${this.baseUrl}/${model}`;
    const res = await this.fetchFn(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Key ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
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
      throw new FalError(res.status, code, message, text);
    }

    const data = (await res.json()) as {
      request_id?: string;
      status_url?: string;
      response_url?: string;
    };

    const requestId = data.request_id;
    if (!requestId) {
      throw new FalError(500, "INVALID_RESPONSE", "fal.ai did not return request_id", JSON.stringify(data));
    }

    const providerJobId = `fal:${model}:${requestId}`;
    return {
      providerJobId,
      maxCents: falVideoMaxCostCents(model),
    };
  }

  async poll(providerJobId: string): Promise<GenerationOutcome> {
    const key = this.apiKey;
    if (!key) {
      throw new FalError(401, "UNAUTHORIZED", "FAL_KEY is not configured", "");
    }

    const parts = providerJobId.split(":");
    if (parts.length < 3 || parts[0] !== "fal") {
      return {
        kind: "failed",
        reason: `Invalid fal providerJobId format: ${providerJobId}`,
        retryable: false,
      };
    }

    const model = parts.slice(1, parts.length - 1).join(":");
    const requestId = parts[parts.length - 1]!;

    const statusUrl = `${this.baseUrl}/${model}/requests/${requestId}/status`;
    const statusRes = await this.fetchFn(statusUrl, {
      headers: {
        Authorization: `Key ${key}`,
      },
    });

    if (statusRes.status === 404) {
      return {
        kind: "failed",
        reason: `Job not found: ${providerJobId}`,
        retryable: false,
      };
    }

    if (!statusRes.ok) {
      const text = await statusRes.text();
      return {
        kind: "failed",
        reason: `Status check failed with HTTP ${statusRes.status}: ${text}`,
        retryable: statusRes.status >= 500,
      };
    }

    const statusData = (await statusRes.json()) as {
      status?: "IN_QUEUE" | "IN_PROGRESS" | "COMPLETED" | "FAILED";
      error?: string;
    };

    if (statusData.status === "IN_QUEUE" || statusData.status === "IN_PROGRESS") {
      return { kind: "pending" };
    }

    if (statusData.status === "FAILED") {
      return {
        kind: "failed",
        reason: statusData.error || "fal.ai task execution failed",
        retryable: false,
      };
    }

    if (statusData.status === "COMPLETED") {
      const responseUrl = `${this.baseUrl}/${model}/requests/${requestId}`;
      const respRes = await this.fetchFn(responseUrl, {
        headers: {
          Authorization: `Key ${key}`,
        },
      });

      if (!respRes.ok) {
        const text = await respRes.text();
        return {
          kind: "failed",
          reason: `Failed to fetch completed result: HTTP ${respRes.status}: ${text}`,
          retryable: true,
        };
      }

      const respData = (await respRes.json()) as {
        video?: { url?: string; content_type?: string };
      };

      const videoUrl = respData.video?.url;
      if (!videoUrl) {
        return {
          kind: "failed",
          reason: `fal.ai response did not contain video.url: ${JSON.stringify(respData)}`,
          retryable: false,
        };
      }

      const mediaRes = await this.fetchFn(videoUrl);
      if (!mediaRes.ok) {
        return {
          kind: "failed",
          reason: `Failed to download video bytes from ${videoUrl}: HTTP ${mediaRes.status}`,
          retryable: true,
        };
      }

      const arrayBuf = await mediaRes.arrayBuffer();
      const bytes = new Uint8Array(arrayBuf);
      const mediaType = respData.video?.content_type || "video/mp4";
      const costCents = falVideoMaxCostCents(model);

      return {
        kind: "ready",
        bytes,
        mediaType,
        costCents,
      };
    }

    return { kind: "pending" };
  }

  async cancel(providerJobId: string): Promise<void> {
    const key = this.apiKey;
    if (!key) return;

    const parts = providerJobId.split(":");
    if (parts.length < 3 || parts[0] !== "fal") return;

    const model = parts.slice(1, parts.length - 1).join(":");
    const requestId = parts[parts.length - 1]!;
    const cancelUrl = `${this.baseUrl}/${model}/requests/${requestId}/cancel`;

    try {
      await this.fetchFn(cancelUrl, {
        method: "PUT",
        headers: {
          Authorization: `Key ${key}`,
        },
      });
    } catch {
      // Best-effort cancellation
    }
  }
}
