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

export class MinimaxError extends Error {
  readonly status: number;
  readonly code: string | number;
  readonly responseBody: string;

  constructor(status: number, code: string | number, message: string, responseBody: string) {
    super(`Minimax API error (${status}, code: ${code}): ${message}`);
    this.name = "MinimaxError";
    this.status = status;
    this.code = code;
    this.responseBody = responseBody;
  }
}

export interface MinimaxVideoConfig {
  readonly apiKey?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly pollTimeoutMs?: number | undefined;
  readonly fetchFn?: ((input: string | URL | Request, init?: RequestInit) => Promise<Response>) | undefined;
}

export const MINIMAX_VIDEO_MODELS = ["video-01", "video-01-live"] as const;
export type MinimaxVideoModel = (typeof MINIMAX_VIDEO_MODELS)[number];

export function minimaxVideoMaxCostCents(_model: string): number {
  return 30;
}

/**
 * UNVERIFIED AGAINST LIVE API:
 * No MINIMAX_API_KEY is provisioned in this environment.
 * Implementation is unit-tested against documented Minimax Video-01 REST API.
 */
export const MINIMAX_VIDEO_DESCRIPTOR: ProviderDescriptor = {
  id: "minimax-video",
  label: "Minimax Hailuo Video Generator",
  capability: "video",
  models: MINIMAX_VIDEO_MODELS,
  credential: {
    envVar: "MINIMAX_API_KEY",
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
      minSeconds: 6,
      maxSeconds: 6,
    },
    resolutionLimits: {
      maxWidth: 1920,
      maxHeight: 1080,
      supportedResolutions: ["720p", "1080p"],
      supportedAspectRatios: ["16:9", "9:16", "1:1"],
    },
  },
};

export class MinimaxVideoGenerator implements VideoGenerator {
  readonly id = "minimax-video";
  readonly models = MINIMAX_VIDEO_DESCRIPTOR.models;

  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;
  private readonly fetchFn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

  constructor(config: MinimaxVideoConfig = {}) {
    this.apiKey = config.apiKey ?? process.env.MINIMAX_API_KEY;
    this.baseUrl = (config.baseUrl ?? "https://api.minimax.chat/v1").replace(/\/+$/, "");
    this.fetchFn = config.fetchFn ?? fetch;
  }

  maxShotSeconds(_model: string): number {
    return 6;
  }

  async submit(model: string, req: GenerationRequest, _idempotencyKey: string): Promise<Submission> {
    if (!this.models.includes(model as MinimaxVideoModel)) {
      throw new ModelUnavailableError("video", model);
    }

    const key = this.apiKey;
    if (!key) {
      throw new MinimaxError(401, "UNAUTHORIZED", "MINIMAX_API_KEY is not configured", "");
    }

    if (req.elements && req.elements.length > 0) {
      throw new ElementsUnsupportedError(this.id);
    }

    const startImage =
      (req.settings["first_frame_image"] as string | undefined) ??
      (req.settings["first_frame_url"] as string | undefined) ??
      (req.settings["image_url"] as string | undefined);

    const body: Record<string, unknown> = {
      model,
      prompt: req.prompt,
    };

    if (startImage) {
      body["first_frame_image"] = startImage;
    }
    if (req.settings["prompt_optimizer"] !== undefined) {
      body["prompt_optimizer"] = Boolean(req.settings["prompt_optimizer"]);
    }

    const endpoint = `${this.baseUrl}/video_generation`;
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
        const parsed = JSON.parse(text) as { base_resp?: { status_code?: number; status_msg?: string } };
        if (parsed.base_resp) {
          code = parsed.base_resp.status_code ?? code;
          message = parsed.base_resp.status_msg ?? message;
        }
      } catch {
        // use raw text
      }
      throw new MinimaxError(res.status, code, message, text);
    }

    const data = (await res.json()) as {
      task_id?: string;
      base_resp?: { status_code?: number; status_msg?: string };
    };

    const taskId = data.task_id;
    if (!taskId) {
      const msg = data.base_resp?.status_msg || "Minimax did not return task_id";
      throw new MinimaxError(500, data.base_resp?.status_code ?? "INVALID_RESPONSE", msg, JSON.stringify(data));
    }

    return {
      providerJobId: `minimax:${taskId}`,
      maxCents: minimaxVideoMaxCostCents(model),
    };
  }

  async poll(providerJobId: string): Promise<GenerationOutcome> {
    const key = this.apiKey;
    if (!key) {
      throw new MinimaxError(401, "UNAUTHORIZED", "MINIMAX_API_KEY is not configured", "");
    }

    const parts = providerJobId.split(":");
    if (parts.length < 2 || parts[0] !== "minimax") {
      return {
        kind: "failed",
        reason: `Invalid minimax providerJobId format: ${providerJobId}`,
        retryable: false,
      };
    }

    const taskId = parts[1]!;
    const endpoint = `${this.baseUrl}/query/video_generation?task_id=${encodeURIComponent(taskId)}`;

    const res = await this.fetchFn(endpoint, {
      headers: {
        Authorization: `Bearer ${key}`,
      },
    });

    if (res.status === 404) {
      return {
        kind: "failed",
        reason: `Minimax task not found: ${providerJobId}`,
        retryable: false,
      };
    }

    if (!res.ok) {
      const text = await res.text();
      return {
        kind: "failed",
        reason: `Minimax status check failed with HTTP ${res.status}: ${text}`,
        retryable: res.status >= 500,
      };
    }

    const data = (await res.json()) as {
      status?: "Queueing" | "Processing" | "Success" | "Fail";
      file_id?: string;
      base_resp?: { status_code?: number; status_msg?: string };
    };

    if (data.status === "Queueing" || data.status === "Processing") {
      return { kind: "pending" };
    }

    if (data.status === "Fail") {
      return {
        kind: "failed",
        reason: data.base_resp?.status_msg || "Minimax video generation failed",
        retryable: false,
      };
    }

    if (data.status === "Success" && data.file_id) {
      const fileEndpoint = `${this.baseUrl}/files/retrieve?file_id=${encodeURIComponent(data.file_id)}`;
      const fileRes = await this.fetchFn(fileEndpoint, {
        headers: {
          Authorization: `Bearer ${key}`,
        },
      });

      if (!fileRes.ok) {
        const text = await fileRes.text();
        return {
          kind: "failed",
          reason: `Failed to retrieve Minimax file URL: HTTP ${fileRes.status}: ${text}`,
          retryable: true,
        };
      }

      const fileData = (await fileRes.json()) as {
        file?: { download_url?: string };
      };

      const downloadUrl = fileData.file?.download_url;
      if (!downloadUrl) {
        return {
          kind: "failed",
          reason: `Minimax file retrieve did not return download_url: ${JSON.stringify(fileData)}`,
          retryable: false,
        };
      }

      const mediaRes = await this.fetchFn(downloadUrl);
      if (!mediaRes.ok) {
        return {
          kind: "failed",
          reason: `Failed to download Minimax video bytes from ${downloadUrl}: HTTP ${mediaRes.status}`,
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
        costCents: minimaxVideoMaxCostCents("video-01"),
      };
    }

    return { kind: "pending" };
  }

  async cancel(_providerJobId: string): Promise<void> {
    // Minimax does not offer a public cancellation API for video tasks
  }
}
