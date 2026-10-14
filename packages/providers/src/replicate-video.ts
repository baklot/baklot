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

export class ReplicateError extends Error {
  readonly status: number;
  readonly code: string | number;
  readonly responseBody: string;

  constructor(status: number, code: string | number, message: string, responseBody: string) {
    super(`Replicate API error (${status}, code: ${code}): ${message}`);
    this.name = "ReplicateError";
    this.status = status;
    this.code = code;
    this.responseBody = responseBody;
  }
}

export interface ReplicateVideoConfig {
  readonly apiToken?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly pollTimeoutMs?: number | undefined;
  readonly fetchFn?: ((input: string | URL | Request, init?: RequestInit) => Promise<Response>) | undefined;
}

export const REPLICATE_VIDEO_MODELS = [
  "minimax/video-01",
  "luma/ray-2-720p",
  "lightricks/ltx-video",
  "fofr/ltx-video",
  "wavespeedai/wan-2.1-t2v-480p",
  "stability-ai/stable-video-diffusion",
] as const;

export type ReplicateVideoModel = (typeof REPLICATE_VIDEO_MODELS)[number];

export const REPLICATE_COMMUNITY_MODEL_VERSIONS: Readonly<Record<string, string>> = {
  "lightricks/ltx-video": "8c47da666861d081eeb4d1261853087de23923a268a69b63febdf5dc1dee08e4",
  "fofr/ltx-video": "8c47da666861d081eeb4d1261853087de23923a268a69b63febdf5dc1dee08e4",
  "stability-ai/stable-video-diffusion": "3f0457e4619da29518381f6d38483d72b224d7d06e604e30cc21a31f29481d26",
  "wavespeedai/wan-2.1-t2v-480p": "7677a619127ea34d1ed873fb5b77448e4b9889fbd83809b44a2c459ace99192a",
};

export function replicateVideoMaxCostCents(model: string): number {
  if (model.includes("minimax")) return 25;
  if (model.includes("luma")) return 35;
  if (model.includes("ltx-video")) return 15;
  if (model.includes("wan-2.1")) return 10;
  if (model.includes("stable-video-diffusion")) return 10;
  return 25;
}

export const REPLICATE_VIDEO_MODEL_CAPABILITIES: Readonly<Record<string, ProviderCapabilitySet>> = {
  "minimax/video-01": {
    textToVideo: true,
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
      maxWidth: 1280,
      maxHeight: 720,
    },
  },
  "luma/ray-2-720p": {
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
      maxWidth: 1280,
      maxHeight: 720,
      supportedAspectRatios: ["16:9", "9:16", "4:3", "3:4", "21:9", "9:21"],
    },
  },
  "lightricks/ltx-video": {
    textToVideo: true,
    imageToVideo: true,
    startFrameConditioning: true,
    endFrameConditioning: false,
    elementBinding: false,
    stockRetrieval: false,
    lipSync: false,
    durationLimits: {
      minSeconds: 4,
      maxSeconds: 5,
    },
    resolutionLimits: {
      maxWidth: 1280,
      maxHeight: 720,
    },
  },
  "fofr/ltx-video": {
    textToVideo: true,
    imageToVideo: true,
    startFrameConditioning: true,
    endFrameConditioning: false,
    elementBinding: false,
    stockRetrieval: false,
    lipSync: false,
    durationLimits: {
      minSeconds: 4,
      maxSeconds: 5,
    },
    resolutionLimits: {
      maxWidth: 1280,
      maxHeight: 720,
    },
  },
  "wavespeedai/wan-2.1-t2v-480p": {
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
      maxWidth: 854,
      maxHeight: 480,
      supportedAspectRatios: ["16:9", "9:16", "1:1"],
    },
  },
  "stability-ai/stable-video-diffusion": {
    textToVideo: false,
    imageToVideo: true,
    startFrameConditioning: true,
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
    },
  },
};

export const REPLICATE_VIDEO_DESCRIPTOR: ProviderDescriptor = {
  id: "replicate-video",
  label: "Replicate Video Generator",
  capability: "video",
  models: REPLICATE_VIDEO_MODELS,
  credential: {
    envVar: "REPLICATE_API_TOKEN",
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
      minSeconds: 2,
      maxSeconds: 9,
    },
    resolutionLimits: {
      maxWidth: 1280,
      maxHeight: 720,
      supportedResolutions: ["480p", "720p"],
      supportedAspectRatios: ["16:9", "9:16", "4:3", "3:4", "1:1", "21:9", "9:21"],
    },
  },
  modelCapabilities: REPLICATE_VIDEO_MODEL_CAPABILITIES,
};

export class ReplicateVideoGenerator implements VideoGenerator {
  readonly id = "replicate-video";
  readonly models = REPLICATE_VIDEO_DESCRIPTOR.models;

  private readonly apiToken: string | undefined;
  private readonly baseUrl: string;
  private readonly fetchFn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

  constructor(config: ReplicateVideoConfig = {}) {
    this.apiToken = config.apiToken ?? process.env.REPLICATE_API_TOKEN;
    this.baseUrl = (config.baseUrl ?? "https://api.replicate.com/v1").replace(/\/+$/, "");
    this.fetchFn = config.fetchFn ?? fetch;
  }

  maxShotSeconds(model: string): number {
    const caps = REPLICATE_VIDEO_MODEL_CAPABILITIES[model];
    return caps?.durationLimits?.maxSeconds ?? 6;
  }

  async submit(model: string, req: GenerationRequest, _idempotencyKey: string): Promise<Submission> {
    if (!this.models.includes(model as ReplicateVideoModel)) {
      throw new ModelUnavailableError("video", model);
    }

    const token = this.apiToken;
    if (!token) {
      throw new ReplicateError(401, "UNAUTHORIZED", "REPLICATE_API_TOKEN is not configured", "");
    }

    if (req.elements && req.elements.length > 0) {
      throw new ElementsUnsupportedError(this.id);
    }

    const startImage =
      (req.settings["first_frame_url"] as string | undefined) ??
      (req.settings["image_url"] as string | undefined) ??
      (req.settings["start_image_url"] as string | undefined) ??
      (req.settings["first_frame_base64"] as string | undefined);

    const endImage =
      (req.settings["end_frame_url"] as string | undefined) ??
      (req.settings["tail_image_url"] as string | undefined) ??
      (req.settings["end_image_url"] as string | undefined) ??
      (req.settings["last_frame_url"] as string | undefined);

    const input: Record<string, unknown> = {
      prompt: req.prompt,
    };

    if (req.negativePrompt) {
      input["negative_prompt"] = req.negativePrompt;
    }
    if (req.seed !== null && req.seed !== undefined) {
      input["seed"] = req.seed;
    }

    if (model.includes("minimax")) {
      if (startImage) {
        input["first_frame_image"] = startImage;
      }
    } else if (model.includes("luma")) {
      if (startImage) {
        input["start_image_url"] = startImage;
      }
      if (endImage) {
        input["end_image_url"] = endImage;
      }
      const durSeconds = Math.round(req.frames / Math.max(1, req.fps));
      input["duration"] = durSeconds >= 7 ? 9 : 5;
      if (req.settings["aspect_ratio"]) {
        input["aspect_ratio"] = req.settings["aspect_ratio"];
      }
    } else if (model.includes("ltx-video")) {
      if (startImage) {
        input["image"] = startImage;
      }
      input["length"] = 97;
      input["target_size"] = 640;
    } else if (model.includes("stable-video-diffusion")) {
      delete input["prompt"];
      input["input_image"] = startImage;
    }

    for (const [k, v] of Object.entries(req.settings)) {
      if (!(k in input) && !k.endsWith("_url") && !k.endsWith("_base64")) {
        input[k] = v;
      }
    }

    const version = REPLICATE_COMMUNITY_MODEL_VERSIONS[model];
    const endpoint = version ? `${this.baseUrl}/predictions` : `${this.baseUrl}/models/${model}/predictions`;
    const bodyPayload = version ? { version, input } : { input };

    const res = await this.fetchFn(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(bodyPayload),
    });

    if (!res.ok) {
      const text = await res.text();
      let code: string | number = res.status;
      let message = res.statusText;
      try {
        const parsed = JSON.parse(text) as { detail?: string; error?: string; message?: string; title?: string };
        message = parsed.detail ?? parsed.error ?? parsed.title ?? parsed.message ?? message;
      } catch {
        // use raw text
      }
      throw new ReplicateError(res.status, code, message, text);
    }

    const data = (await res.json()) as { id?: string };
    const predictionId = data.id;
    if (!predictionId) {
      throw new ReplicateError(500, "INVALID_RESPONSE", "Replicate did not return prediction id", JSON.stringify(data));
    }

    return {
      providerJobId: `replicate:${predictionId}`,
      maxCents: replicateVideoMaxCostCents(model),
    };
  }

  async poll(providerJobId: string): Promise<GenerationOutcome> {
    const token = this.apiToken;
    if (!token) {
      throw new ReplicateError(401, "UNAUTHORIZED", "REPLICATE_API_TOKEN is not configured", "");
    }

    const parts = providerJobId.split(":");
    if (parts.length < 2 || parts[0] !== "replicate") {
      return {
        kind: "failed",
        reason: `Invalid replicate providerJobId format: ${providerJobId}`,
        retryable: false,
      };
    }

    const predictionId = parts[1]!;
    const endpoint = `${this.baseUrl}/predictions/${predictionId}`;

    const res = await this.fetchFn(endpoint, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    if (res.status === 404) {
      return {
        kind: "failed",
        reason: `Prediction not found: ${providerJobId}`,
        retryable: false,
      };
    }

    if (!res.ok) {
      const text = await res.text();
      return {
        kind: "failed",
        reason: `Status check failed with HTTP ${res.status}: ${text}`,
        retryable: res.status >= 500,
      };
    }

    const data = (await res.json()) as {
      status?: "starting" | "processing" | "succeeded" | "failed" | "canceled";
      error?: string;
      output?: unknown;
      model?: string;
    };

    if (data.status === "starting" || data.status === "processing") {
      return { kind: "pending" };
    }

    if (data.status === "failed" || data.status === "canceled") {
      return {
        kind: "failed",
        reason: data.error || `Replicate prediction ${data.status}`,
        retryable: false,
      };
    }

    if (data.status === "succeeded") {
      let videoUrl: string | undefined;
      if (typeof data.output === "string") {
        videoUrl = data.output;
      } else if (Array.isArray(data.output) && typeof data.output[0] === "string") {
        videoUrl = data.output[0];
      }

      if (!videoUrl) {
        return {
          kind: "failed",
          reason: `Replicate response did not contain output video url: ${JSON.stringify(data.output)}`,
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
      const mediaType = mediaRes.headers.get("content-type") || "video/mp4";
      const modelName = data.model ?? "replicate-video";
      const costCents = replicateVideoMaxCostCents(modelName);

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
    const token = this.apiToken;
    if (!token) return;

    const parts = providerJobId.split(":");
    if (parts.length < 2 || parts[0] !== "replicate") return;

    const predictionId = parts[1]!;
    const endpoint = `${this.baseUrl}/predictions/${predictionId}/cancel`;

    try {
      await this.fetchFn(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
    } catch {
      // Best-effort cancellation
    }
  }
}
