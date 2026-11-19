import {
  ElementsUnsupportedError,
  type GenerationOutcome,
  type GenerationRequest,
  type Submission,
  type VideoGenerator,
} from "../../core/src/ports.ts";
import { paidFetch } from "../../core/src/spend-authority.ts";
import { FalError } from "./fal.ts";
import { responseContainsCredential } from "../../core/src/secret-scan.ts";
import type { HostedMediaDownloader, HostedProviderOperation, PreparedProviderRequest } from "./kie.ts";
import {
  ModelUnavailableError,
  type ProviderCapabilitySet,
  type ProviderDescriptor,
} from "./registry.ts";


export interface FalVideoConfig {
  readonly apiKey?: string | undefined;
  readonly credentialMode?: "local" | "hosted" | "prepare";
  readonly operation?: HostedProviderOperation;
  readonly resolveAssetUrl?: (digest: string) => Promise<string>;
  readonly downloadMedia?: HostedMediaDownloader;
  readonly baseUrl?: string | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly pollTimeoutMs?: number | undefined;
  readonly fetchFn?: ((input: string | URL | Request, init?: RequestInit) => Promise<Response>) | undefined;
}

export type FalVideoStatus = { kind: "pending" } | { kind: "result_ready" } | { kind: "failed"; reason: string; retryable: boolean };
export type FalVideoResult = { kind: "ready"; bytes: Uint8Array; mediaType: string; costCents: number | null } |
{ kind: "failed"; reason: string; retryable: boolean };

function assertFalVideoResponseSafe(body: string | Uint8Array, key: string, status: number): void {
  if (responseContainsCredential(body, key)) throw new FalError(status, "SECRET_IN_RESPONSE", "fal response contained a credential", "");
}

async function falVideoCall<T>(key: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (responseContainsCredential(message, key) || (error instanceof FalError && responseContainsCredential(error.responseBody, key))) {
      throw new FalError(0, "SECRET_IN_RESPONSE", "fal request contained a credential", "");
    }
    throw error;
  }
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
  private readonly operation: HostedProviderOperation | undefined;
  private readonly resolveAssetUrl: FalVideoConfig["resolveAssetUrl"];
  private readonly hosted: boolean;
  private readonly preparationOnly: boolean;
  private readonly downloadMedia: HostedMediaDownloader | undefined;

  constructor(config: FalVideoConfig = {}) {
    this.hosted = config.credentialMode === "hosted";
    this.preparationOnly = config.credentialMode === "prepare";
    if (this.hosted && (!config.apiKey?.trim() || !config.operation?.accountId || !config.operation.operationId ||
      !Number.isSafeInteger(config.operation.credentialRevision) || config.operation.credentialRevision < 1 || !config.operation.execute)) {
      throw new FalError(401, "HOSTED_CONFIG", "Hosted fal video requires an account key and operation context", "");
    }
    this.apiKey = this.preparationOnly ? undefined : this.hosted ? config.apiKey : config.apiKey ?? process.env.FAL_KEY;
    this.operation = config.operation;
    this.resolveAssetUrl = config.resolveAssetUrl;
    this.downloadMedia = config.downloadMedia;
    this.baseUrl = (config.baseUrl ?? "https://queue.fal.run").replace(/\/+$/, "");
    this.fetchFn = config.fetchFn ?? fetch;
  }

  maxShotSeconds(model: string): number {
    const caps = FAL_VIDEO_MODEL_CAPABILITIES[model];
    return caps?.durationLimits?.maxSeconds ?? 5;
  }

  async prepareSubmission(model: string, req: GenerationRequest): Promise<PreparedProviderRequest> {
    if (!this.models.includes(model as FalVideoModel)) {
      throw new ModelUnavailableError("video", model);
    }
    if ((this.hosted || this.preparationOnly) &&
      (model === "fal-ai/fast-svd/text-to-video" || model.startsWith("fal-ai/luma-dream-machine") ||
        model.startsWith("fal-ai/kling-video/v1/"))) {
      throw new FalError(400, "MODEL_DEPRECATED", `fal marks '${model}' as no longer supported`, "");
    }


    if (req.elements && req.elements.length > 0) {
      throw new ElementsUnsupportedError(this.id);
    }

    const caps = FAL_VIDEO_MODEL_CAPABILITIES[model];
    if (req.referenceImages.length > 2 || (req.referenceImages.length > 0 && !caps?.startFrameConditioning) ||
      (req.referenceImages.length > 1 && !caps?.endFrameConditioning)) {
      throw new FalError(400, "UNSUPPORTED_REFERENCE_IMAGES", `Model '${model}' cannot represent the requested frame references`, "");
    }
    if (req.referenceImages.length && !this.resolveAssetUrl) {
      throw new FalError(400, "ASSET_RESOLVER_REQUIRED", "Frame references require an account-scoped asset resolver", "");
    }
    const configuredStart = (req.settings["first_frame_url"] as string | undefined) ??
      (req.settings["image_url"] as string | undefined) ?? (req.settings["first_frame_base64"] as string | undefined);
    const configuredEnd = (req.settings["end_frame_url"] as string | undefined) ??
      (req.settings["tail_image_url"] as string | undefined) ?? (req.settings["last_frame_url"] as string | undefined);
    if (req.referenceImages.length && (configuredStart || configuredEnd)) {
      throw new FalError(400, "CONFLICTING_REFERENCE_IMAGES", "Frame digests cannot be combined with frame URL settings", "");
    }
    if ((this.hosted || this.preparationOnly) && req.settings["sound"] === true) {
      throw new FalError(400, "UNSUPPORTED_NATIVE_AUDIO", "This fal video adapter cannot prove native audio support", "");
    }
    if ((this.hosted || this.preparationOnly) && model.includes("kling")) {
      const seconds = req.frames / req.fps;
      if (seconds !== 5 && seconds !== 10) {
        throw new FalError(400, "UNSUPPORTED_DURATION", "This Kling endpoint accepts 5 or 10 seconds", "");
      }
    }
    const urls = await Promise.all(req.referenceImages.map(async (digest) => {
      const url = await this.resolveAssetUrl!(digest);
      let protocol: string;
      try { protocol = new URL(url).protocol; } catch { protocol = ""; }
      if (protocol !== "https:" && protocol !== "http:") throw new FalError(400, "INVALID_ASSET_URL", "Resolved frame requires an HTTP(S) URL", "");
      return url;
    }));
    const startImage = urls[0] ?? configuredStart;
    const endImage = urls[1] ?? configuredEnd;

    const hostedHunyuan = (this.hosted || this.preparationOnly) && model === "fal-ai/hunyuan-video";
    if (hostedHunyuan) {
      if ((req.frames !== 85 && req.frames !== 129) ||
        !((req.width === 1280 && req.height === 720) || (req.width === 720 && req.height === 1280))) {
        throw new FalError(400, "UNSUPPORTED_VIDEO_SHAPE", "Hunyuan requires 85 or 129 frames at 1280x720 or 720x1280", "");
      }
      for (const key of Object.keys(req.settings)) {
        if (!["pro_mode", "enable_safety_checker", "sound", "aspect_ratio"].includes(key)) {
          throw new FalError(400, "UNSUPPORTED_SETTING", `Unsupported Hunyuan setting '${key}'`, "");
        }
      }
      if (req.settings["aspect_ratio"] !== undefined &&
        req.settings["aspect_ratio"] !== (req.width > req.height ? "16:9" : "9:16")) {
        throw new FalError(400, "UNSUPPORTED_ASPECT", "Hunyuan aspect ratio conflicts with the requested resolution", "");
      }
    }
    const payload: Record<string, unknown> = {
      prompt: hostedHunyuan && req.negativePrompt ? `${req.prompt}\nAvoid: ${req.negativePrompt}` : req.prompt,
    };
    if (req.negativePrompt && !hostedHunyuan) {
      payload["negative_prompt"] = req.negativePrompt;
    }
    if (req.seed !== null && req.seed !== undefined) {
      payload["seed"] = req.seed;
    }
    if (hostedHunyuan) {
      payload["num_frames"] = req.frames;
      payload["aspect_ratio"] = req.width > req.height ? "16:9" : "9:16";
      payload["resolution"] = "720p";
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
      if (hostedHunyuan && k === "sound" && v === false) continue;
      if (!(k in payload) && !k.endsWith("_url") && !k.endsWith("_base64")) {
        payload[k] = v;
      }
    }

    return Object.freeze({
      endpointId: "fal.video", url: `${this.baseUrl}/${model}`, method: "POST",
      model, maxCostCents: this.hosted || this.preparationOnly ? null : falVideoMaxCostCents(model),
      body: JSON.stringify(payload),
    });
  }

  async submit(model: string, req: GenerationRequest, _idempotencyKey: string): Promise<Submission> {
    return this.submitPrepared(await this.prepareSubmission(model, req));
  }

  async submitPrepared(request: PreparedProviderRequest): Promise<Submission> {
    const key = this.apiKey;
    if (!key) throw new FalError(401, "UNAUTHORIZED", "FAL_KEY is not configured", "");
    if (this.hosted && !this.downloadMedia) throw new FalError(500, "MEDIA_BROKER_REQUIRED", "Hosted video requires a safe media broker", "");
    const prepared = Object.freeze({ ...request });
    if (prepared.endpointId !== "fal.video" || prepared.method !== "POST" ||
      !this.models.includes(prepared.model as FalVideoModel) || prepared.url !== `${this.baseUrl}/${prepared.model}`) {
      throw new FalError(400, "INVALID_TRANSPORT", "Invalid fal video transport", "");
    }
    const dispatch = async (): Promise<{ value: Submission; acknowledgement: { providerJobId: string } }> => {
      const res = await falVideoCall(key, () => paidFetch(
        prepared.endpointId, prepared.url,
        { method: prepared.method, headers: { Authorization: `Key ${key}`, "Content-Type": "application/json" }, body: prepared.body },
        this.fetchFn
      ));
      const text = await falVideoCall(key, () => res.text());
      assertFalVideoResponseSafe(text, key, res.status);
      assertFalVideoResponseSafe(res.statusText, key, res.status);
      if (!res.ok) {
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

      const data = JSON.parse(text) as {
        request_id?: string;
        status_url?: string;
        response_url?: string;
      };

      const requestId = data.request_id;
      if (!requestId || !/^[A-Za-z0-9_-]+$/.test(requestId) ||
        (this.hosted && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId))) {
        throw new FalError(500, "INVALID_RESPONSE", "fal.ai returned an invalid request_id", JSON.stringify(data));
      }
      const providerJobId = this.hosted ? requestId : `fal:${prepared.model}:${requestId}`;
      const value: Submission = { providerJobId, maxCents: prepared.maxCostCents };
      return { value, acknowledgement: { providerJobId } };
    };
    if (this.operation) {
      return this.operation.execute({
        accountId: this.operation.accountId, operationId: this.operation.operationId,
        credentialRevision: this.operation.credentialRevision, provider: "fal.video",
        model: prepared.model, maxCostCents: prepared.maxCostCents, phase: "submit",
      }, dispatch);
    }
    return (await dispatch()).value;
  }

  private jobRoute(providerJobId: string, selectedModel?: string): { model: string; requestId: string; root: string } | null {
    let model: string;
    let requestId: string;
    if (this.hosted) {
      model = selectedModel ?? "";
      requestId = providerJobId;
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)) return null;
    } else {
      const parts = providerJobId.split(":");
      if (parts.length !== 3 || parts[0] !== "fal") return null;
      model = parts[1] ?? "";
      requestId = parts[2] ?? "";
      if (!/^[A-Za-z0-9_-]+$/.test(requestId)) return null;
    }
    if (!this.models.includes(model as FalVideoModel)) return null;
    const segments = model.split("/");
    if (segments.length < 2 || !segments[0] || !segments[1]) return null;
    return { model, requestId, root: `${this.baseUrl}/${segments[0]}/${segments[1]}/requests/${requestId}` };
  }

  /** One authenticated GET; hosted callers authorize it in its own poll scope. */
  async pollStatus(providerJobId: string, selectedModel?: string): Promise<FalVideoStatus> {
    const key = this.apiKey;
    if (!key) throw new FalError(401, "UNAUTHORIZED", "FAL_KEY is not configured", "");
    const job = this.jobRoute(providerJobId, selectedModel);
    if (!job) return { kind: "failed", reason: "Invalid fal job identity", retryable: false };
    const response = await falVideoCall(key, () => paidFetch("fal.video", `${job.root}/status`, {
      headers: { Authorization: `Key ${key}` },
    }, this.fetchFn));
    const text = await falVideoCall(key, () => response.text());
    assertFalVideoResponseSafe(text, key, response.status);
    if (!response.ok) {
      return { kind: "failed", reason: `Status check failed with HTTP ${response.status}: ${text}`, retryable: response.status >= 500 || response.status === 429 };
    }
    const data = JSON.parse(text) as { status?: string; error?: string };
    if (data.status === "IN_QUEUE" || data.status === "IN_PROGRESS") return { kind: "pending" };
    if (data.status === "FAILED" || data.error) return { kind: "failed", reason: data.error || "fal.ai task execution failed", retryable: false };
    if (data.status === "COMPLETED") return { kind: "result_ready" };
    return { kind: "failed", reason: `Unknown fal task status '${data.status}'`, retryable: true };
  }

  /** One authenticated result GET, followed by an unauthenticated media download. */
  async fetchResult(providerJobId: string, selectedModel?: string): Promise<FalVideoResult> {
    const key = this.apiKey;
    if (!key) throw new FalError(401, "UNAUTHORIZED", "FAL_KEY is not configured", "");
    const job = this.jobRoute(providerJobId, selectedModel);
    if (!job) return { kind: "failed", reason: "Invalid fal job identity", retryable: false };
    const response = await falVideoCall(key, () => paidFetch("fal.video", job.root, {
      headers: { Authorization: `Key ${key}` },
    }, this.fetchFn));
    const text = await falVideoCall(key, () => response.text());
    assertFalVideoResponseSafe(text, key, response.status);
    if (!response.ok) {
      return { kind: "failed", reason: `Failed to fetch completed result: HTTP ${response.status}: ${text}`, retryable: response.status >= 500 || response.status === 429 };
    }
    const data = JSON.parse(text) as { video?: { url?: string; content_type?: string } };
    const videoUrl = data.video?.url;
    if (!videoUrl) return { kind: "failed", reason: "fal.ai response did not contain video.url", retryable: false };
    if (this.hosted) {
      if (!this.downloadMedia) throw new FalError(500, "MEDIA_BROKER_REQUIRED", "Hosted video requires a safe media broker", "");
      const download = this.downloadMedia;
      const media = await falVideoCall(key, () => download(videoUrl));
      assertFalVideoResponseSafe(media.bytes, key, response.status);
      assertFalVideoResponseSafe(media.mediaType, key, response.status);
      return { kind: "ready", bytes: media.bytes, mediaType: media.mediaType, costCents: null };
    }
    const media = await falVideoCall(key, () => this.fetchFn(videoUrl));
    if (!media.ok) return { kind: "failed", reason: `Failed to download video bytes: HTTP ${media.status}`, retryable: true };
    const bytes = new Uint8Array(await falVideoCall(key, () => media.arrayBuffer()));
    assertFalVideoResponseSafe(bytes, key, media.status);
    return { kind: "ready", bytes, mediaType: data.video?.content_type || "video/mp4", costCents: falVideoMaxCostCents(job.model) };
  }

  async poll(providerJobId: string): Promise<GenerationOutcome> {
    if (this.hosted) {
      return { kind: "failed", reason: "Hosted fal polling requires separate pollStatus and fetchResult operations", retryable: false };
    }
    const status = await this.pollStatus(providerJobId);
    if (status.kind !== "result_ready") return status;
    const result = await this.fetchResult(providerJobId);
    if (result.kind === "failed") return result;
    if (result.costCents === null) return { kind: "failed", reason: "fal video cost is unknown", retryable: false };
    return { kind: "ready", bytes: result.bytes, mediaType: result.mediaType, costCents: result.costCents };
  }

  async cancel(providerJobId: string): Promise<void> {
    if (this.hosted) throw new FalError(400, "HOSTED_CANCEL_UNSUPPORTED", "Hosted cancellation requires an authorized operation", "");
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

export { FalError };
