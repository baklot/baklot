import type {
  GenerationOutcome,
  GenerationRequest,
  MusicGenerator,
  MusicRequest,
  Submission,
  VideoGenerator,
} from "../../core/src/ports.ts";
import type { ProviderDescriptor } from "./registry.ts";

export class KieError extends Error {
  readonly status: number;
  readonly code: string | number;
  readonly responseBody: string;

  constructor(status: number, code: string | number, message: string, responseBody: string) {
    super(`KIE.ai API error (${status}, code: ${code}): ${message}`);
    this.name = "KieError";
    this.status = status;
    this.code = code;
    this.responseBody = responseBody;
  }
}

export interface KieConfig {
  readonly apiKey?: string | undefined;
  readonly baseUrl?: string | undefined;
  /**
   * Cost in cents per KIE credit.
   * KIE.ai list price is approximately $0.005 per credit = 0.5 cents per credit.
   */
  readonly centsPerCredit?: number | undefined;
  /**
   * Optional callback URL for KIE music generation.
   * Defaults to "https://api.kie.ai/callback/backlot-suno" when omitted.
   */
  readonly callbackUrl?: string | undefined;
  /** Optional polling interval in ms (default 3000ms). */
  readonly pollIntervalMs?: number | undefined;
  /** Optional polling timeout in ms (default 5 minutes). */
  readonly pollTimeoutMs?: number | undefined;
}

/**
 * Conservative maximum cost admitted before a KIE video submission.
 *
 * This is public because the spend ledger must reserve BEFORE submit. Returning
 * a ceiling only after KIE has accepted the paid task would make the cap
 * decorative. The same function is used by submit(), so quote and charge-path
 * cannot drift.
 */
export function kieVideoMaxCostCents(model: string, centsPerCredit = 0.5): number {
  const credits = model.startsWith("veo") ? 200 : 80;
  return Math.round(credits * centsPerCredit);
}

export const KIE_VIDEO_DESCRIPTOR: ProviderDescriptor = {
  id: "kie-video",
  label: "KIE Video Generator",
  capability: "video",
  models: [
    "wan/2-5-text-to-video",
    "wan/2-7-image-to-video",
    "veo3",
    "veo3_fast",
    "veo3_lite",
    "kling/v1-5-text-to-video",
    "kling/v2-text-to-video",
    "bytedance/seedance-2",
  ],
  credential: {
    envVar: "KIE_API_KEY",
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
      maxSeconds: 15,
    },
    resolutionLimits: {
      maxWidth: 1920,
      maxHeight: 1080,
      supportedResolutions: ["720p", "1080p"],
      supportedAspectRatios: ["16:9", "9:16", "1:1"],
    },
  },
  modelCapabilities: {
    "wan/2-5-text-to-video": {
      textToVideo: true,
      imageToVideo: false,
      startFrameConditioning: false,
      endFrameConditioning: false,
      elementBinding: false,
      stockRetrieval: false,
      lipSync: false,
      durationLimits: { minSeconds: 5, maxSeconds: 15 },
      resolutionLimits: { maxWidth: 1920, maxHeight: 1080 },
    },
    "wan/2-7-image-to-video": {
      textToVideo: false,
      imageToVideo: true,
      startFrameConditioning: true,
      endFrameConditioning: false,
      elementBinding: false,
      stockRetrieval: false,
      lipSync: false,
      durationLimits: { minSeconds: 5, maxSeconds: 15 },
      resolutionLimits: { maxWidth: 1920, maxHeight: 1080 },
    },
    "kling/v1-5-text-to-video": {
      textToVideo: true,
      imageToVideo: false,
      startFrameConditioning: false,
      endFrameConditioning: false,
      elementBinding: false,
      stockRetrieval: false,
      lipSync: false,
      durationLimits: { minSeconds: 5, maxSeconds: 10 },
      resolutionLimits: { maxWidth: 1920, maxHeight: 1080 },
    },
    "kling/v2-text-to-video": {
      textToVideo: true,
      imageToVideo: false,
      startFrameConditioning: false,
      endFrameConditioning: false,
      elementBinding: false,
      stockRetrieval: false,
      lipSync: false,
      durationLimits: { minSeconds: 5, maxSeconds: 10 },
      resolutionLimits: { maxWidth: 1920, maxHeight: 1080 },
    },
    "veo3": {
      textToVideo: true,
      imageToVideo: true,
      startFrameConditioning: true,
      endFrameConditioning: false,
      elementBinding: false,
      stockRetrieval: false,
      lipSync: false,
      durationLimits: { minSeconds: 5, maxSeconds: 8 },
      resolutionLimits: { maxWidth: 1920, maxHeight: 1080 },
    },
    "veo3_fast": {
      textToVideo: true,
      imageToVideo: true,
      startFrameConditioning: true,
      endFrameConditioning: false,
      elementBinding: false,
      stockRetrieval: false,
      lipSync: false,
      durationLimits: { minSeconds: 5, maxSeconds: 8 },
      resolutionLimits: { maxWidth: 1920, maxHeight: 1080 },
    },
    "veo3_lite": {
      textToVideo: true,
      imageToVideo: true,
      startFrameConditioning: true,
      endFrameConditioning: false,
      elementBinding: false,
      stockRetrieval: false,
      lipSync: false,
      durationLimits: { minSeconds: 5, maxSeconds: 8 },
      resolutionLimits: { maxWidth: 1920, maxHeight: 1080 },
    },
    "bytedance/seedance-2": {
      textToVideo: true,
      imageToVideo: true,
      startFrameConditioning: true,
      endFrameConditioning: false,
      elementBinding: false,
      stockRetrieval: false,
      lipSync: false,
      durationLimits: { minSeconds: 3, maxSeconds: 10 },
      resolutionLimits: { maxWidth: 1920, maxHeight: 1080 },
    },
  },
};

export const KIE_MUSIC_DESCRIPTOR: ProviderDescriptor = {
  id: "kie-music",
  label: "KIE Suno Music Generator",
  capability: "music",
  models: ["suno/v4", "suno/v5", "suno/v5_5"],
  credential: {
    envVar: "KIE_API_KEY",
    required: true,
  },
};

export class KieVideoGenerator implements VideoGenerator {
  readonly id = "kie-video";
  readonly models = [
    "wan/2-5-text-to-video",
    "wan/2-7-image-to-video",
    "veo3",
    "veo3_fast",
    "veo3_lite",
    "kling/v1-5-text-to-video",
    "kling/v2-text-to-video",
    "bytedance/seedance-2",
  ] as const;

  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;
  private readonly centsPerCredit: number;

  constructor(config: KieConfig = {}) {
    this.apiKey = config.apiKey ?? process.env.KIE_API_KEY;
    this.baseUrl = config.baseUrl ?? "https://api.kie.ai";
    this.centsPerCredit = config.centsPerCredit ?? 0.5;
  }

  /**
   * Returns documented per-model shot ceiling in seconds.
   */
  maxShotSeconds(model: string): number {
    switch (model) {
      case "wan/2-5-text-to-video":
      case "wan/2-7-image-to-video":
        // Citing https://docs.kie.ai/market/wan/2-5-text-to-video: duration enum is ['5', '10'].
        // Maximum single shot duration supported is 10 seconds.
        return 10;

      case "veo3":
      case "veo3_fast":
      case "veo3_lite":
        // Citing https://docs.kie.ai/veo3-api/generate-veo-3-video: Google Veo 3.1 baseline
        // maximum single generation duration is 8 seconds. Beyond 8s requires extension API.
        return 8;

      case "kling/v1-5-text-to-video":
      case "kling/v2-text-to-video":
        // Citing https://docs.kie.ai/market/kling/kling-3-0: Kling standard single generation
        // duration enum/range has a 10s ceiling (5s or 10s).
        return 10;

      case "bytedance/seedance-2":
        // Citing https://docs.kie.ai/market/bytedance/seedance-2: Seedance 2 supports durations up to 15s.
        return 15;

      default:
        // UNVERIFIED: conservative 5-second floor for unknown video models on KIE.ai.
        return 5;
    }
  }

  async submit(model: string, req: GenerationRequest, idempotencyKey: string): Promise<Submission> {
    const key = this.apiKey;
    if (!key) {
      throw new KieError(401, "UNAUTHORIZED", "KIE_API_KEY is not configured", "");
    }

    const maxSeconds = this.maxShotSeconds(model);
    const requestedSeconds = Math.round(req.frames / Math.max(1, req.fps));
    const targetDuration = Math.min(maxSeconds, Math.max(5, requestedSeconds));

    let aspectRatio = "16:9";
    if (typeof req.settings["aspect_ratio"] === "string") {
      aspectRatio = req.settings["aspect_ratio"];
    } else if (req.width && req.height) {
      const ratio = req.width / req.height;
      if (ratio < 0.8) {
        aspectRatio = "9:16";
      } else if (ratio >= 0.8 && ratio <= 1.2) {
        aspectRatio = "1:1";
      } else {
        aspectRatio = "16:9";
      }
    }

    const resolution = req.width >= 1920 || req.height >= 1920 ? "1080p" : "720p";

    const payloadInput: Record<string, unknown> = {
      prompt: req.prompt,
      duration: String(targetDuration),
      aspect_ratio: aspectRatio,
      resolution,
    };

    if (req.negativePrompt) {
      payloadInput["negative_prompt"] = req.negativePrompt;
    }
    if (typeof req.seed === "number") {
      payloadInput["seed"] = req.seed;
    }

    // Merge any explicit model-specific settings
    for (const [k, v] of Object.entries(req.settings)) {
      if (k !== "aspect_ratio" && k !== "resolution") {
        payloadInput[k] = v;
      }
    }

    const endpoint = `${this.baseUrl}/api/v1/jobs/createTask`;

    // Note on idempotency:
    // KIE.ai does not document native idempotency keys on /api/v1/jobs/createTask.
    // We send the Idempotency-Key header defensively, but KIE does not guarantee
    // server-side deduplication. Callers MUST persist the operation row and
    // idempotency key locally before invoking submit() to prevent duplicate charges.
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify({
        model,
        input: payloadInput,
      }),
    });

    const responseText = await res.text();
    if (!res.ok) {
      throw new KieError(res.status, res.status, res.statusText, responseText);
    }

    let parsed: { code?: number; msg?: string; data?: { taskId?: string } };
    try {
      parsed = JSON.parse(responseText);
    } catch {
      throw new KieError(500, "INVALID_JSON", "KIE returned non-JSON response", responseText);
    }

    if (parsed.code !== 200 || !parsed.data?.taskId) {
      throw new KieError(res.status, parsed.code ?? 500, parsed.msg || "Failed to create task", responseText);
    }

    const maxCents = kieVideoMaxCostCents(model, this.centsPerCredit);

    return {
      providerJobId: parsed.data.taskId,
      maxCents,
    };
  }

  async poll(providerJobId: string): Promise<GenerationOutcome> {
    const key = this.apiKey;
    if (!key) {
      return {
        kind: "failed",
        reason: "KIE_API_KEY is not configured",
        retryable: false,
      };
    }

    const endpoint = `${this.baseUrl}/api/v1/jobs/recordInfo?taskId=${encodeURIComponent(providerJobId)}`;
    let res: Response;
    try {
      res = await fetch(endpoint, {
        headers: {
          Authorization: `Bearer ${key}`,
        },
      });
    } catch (err) {
      return {
        kind: "failed",
        reason: `Network error polling KIE task: ${err instanceof Error ? err.message : String(err)}`,
        retryable: true,
      };
    }

    if (res.status === 429) {
      return { kind: "pending" };
    }

    if (res.status >= 500) {
      return {
        kind: "failed",
        reason: `KIE server error (${res.status}): ${res.statusText}`,
        retryable: true,
      };
    }

    const responseText = await res.text();
    if (!res.ok) {
      return {
        kind: "failed",
        reason: `KIE polling error (${res.status}): ${responseText}`,
        retryable: res.status === 408 || res.status === 503 || res.status === 504,
      };
    }

    let parsed: {
      code?: number;
      msg?: string;
      data?: {
        taskId?: string;
        state?: string;
        resultJson?: string;
        failCode?: string;
        failMsg?: string;
        creditsConsumed?: number;
      };
    };

    try {
      parsed = JSON.parse(responseText);
    } catch {
      return {
        kind: "failed",
        reason: `KIE returned invalid JSON while polling: ${responseText}`,
        retryable: true,
      };
    }

    const data = parsed.data;
    if (!data) {
      return {
        kind: "failed",
        reason: `KIE recordInfo returned no data: ${responseText}`,
        retryable: true,
      };
    }

    const state = (data.state || "").toLowerCase();

    if (state === "waiting" || state === "queuing" || state === "generating") {
      return { kind: "pending" };
    }

    if (state === "success") {
      if (!data.resultJson) {
        return {
          kind: "failed",
          reason: "KIE task succeeded but resultJson was empty",
          retryable: false,
        };
      }

      let resultParsed: { resultUrls?: string[] };
      try {
        resultParsed = JSON.parse(data.resultJson);
      } catch {
        return {
          kind: "failed",
          reason: `KIE resultJson failed to parse: ${data.resultJson}`,
          retryable: false,
        };
      }

      const fileUrl = resultParsed.resultUrls?.[0];
      if (!fileUrl) {
        return {
          kind: "failed",
          reason: "KIE resultJson did not contain any resultUrls",
          retryable: false,
        };
      }

      // Download bytes immediately: expiring vendor URLs are not storage
      try {
        const fileRes = await fetch(fileUrl);
        if (!fileRes.ok) {
          return {
            kind: "failed",
            reason: `Failed to download generated video from KIE URL (${fileRes.status}): ${fileUrl}`,
            retryable: true,
          };
        }
        const buffer = await fileRes.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        const mediaType = fileRes.headers.get("content-type") || "video/mp4";

        const credits = typeof data.creditsConsumed === "number" ? data.creditsConsumed : 50;
        const costCents = Math.max(1, Math.round(credits * this.centsPerCredit));

        return {
          kind: "ready",
          bytes,
          mediaType,
          costCents,
        };
      } catch (err) {
        return {
          kind: "failed",
          reason: `Network error downloading video bytes from KIE: ${err instanceof Error ? err.message : String(err)}`,
          retryable: true,
        };
      }
    }

    if (state === "fail") {
      const failMsg = data.failMsg || "Task failed";
      const failCode = data.failCode || "";
      const lower = `${failCode} ${failMsg}`.toLowerCase();

      // Determine retryability honestly
      const isTransient =
        lower.includes("timeout") ||
        lower.includes("busy") ||
        lower.includes("queue full") ||
        lower.includes("rate limit") ||
        lower.includes("server error") ||
        lower.includes("try again");

      return {
        kind: "failed",
        reason: `KIE video generation failed: [${failCode}] ${failMsg}`,
        retryable: isTransient,
      };
    }

    return {
      kind: "failed",
      reason: `Unknown KIE task state: '${state}'`,
      retryable: false,
    };
  }

  async cancel(_providerJobId: string): Promise<void> {
    // KIE.ai does not offer a public cancellation endpoint for queued tasks.
    // Calling cancel records caller-side abandonment.
  }
}

export class KieMusicGenerator implements MusicGenerator {
  readonly id = "kie-music";
  readonly models = ["suno-v4"] as const;

  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;
  private readonly centsPerCredit: number;
  private readonly callbackUrl: string;
  private readonly pollIntervalMs: number;
  private readonly pollTimeoutMs: number;

  constructor(config: KieConfig = {}) {
    this.apiKey = config.apiKey ?? process.env.KIE_API_KEY;
    this.baseUrl = config.baseUrl ?? "https://api.kie.ai";
    this.centsPerCredit = config.centsPerCredit ?? 0.5;
    this.callbackUrl =
      config.callbackUrl && config.callbackUrl.trim() !== ""
        ? config.callbackUrl
        : "https://api.kie.ai/callback/backlot-suno";
    this.pollIntervalMs = config.pollIntervalMs ?? 3000;
    this.pollTimeoutMs = config.pollTimeoutMs ?? 5 * 60 * 1000;
  }

  async compose(req: MusicRequest): Promise<{ bytes: Uint8Array; mediaType: string; costCents: number }> {
    const key = this.apiKey;
    if (!key) {
      throw new KieError(401, "UNAUTHORIZED", "KIE_API_KEY is not configured", "");
    }

    const endpoint = `${this.baseUrl}/api/v1/generate`;
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        prompt: req.prompt,
        customMode: false,
        instrumental: req.instrumental,
        model: "V4",
        callBackUrl: this.callbackUrl,
      }),
    });

    const responseText = await res.text();
    if (!res.ok) {
      throw new KieError(res.status, res.status, res.statusText, responseText);
    }

    let parsed: { code?: number; msg?: string; data?: { taskId?: string } };
    try {
      parsed = JSON.parse(responseText);
    } catch {
      throw new KieError(500, "INVALID_JSON", "KIE returned non-JSON response", responseText);
    }

    if (parsed.code !== 200 || !parsed.data?.taskId) {
      throw new KieError(res.status, parsed.code ?? 500, parsed.msg || "Failed to submit Suno music task", responseText);
    }

    const taskId = parsed.data.taskId;

    // Poll until ready or failed
    const startTime = Date.now();

    while (Date.now() - startTime < this.pollTimeoutMs) {
      if (this.pollIntervalMs > 0) {
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, this.pollIntervalMs);
        await promise;
      }

      const pollRes = await fetch(`${this.baseUrl}/api/v1/generate/record-info?taskId=${encodeURIComponent(taskId)}`, {
        headers: { Authorization: `Bearer ${key}` },
      });

      if (!pollRes.ok) continue;

      const pollText = await pollRes.text();
      let pollParsed: {
        code?: number;
        msg?: string;
        data?: {
          status?: string;
          errorMessage?: string;
          response?: {
            sunoData?: Array<Record<string, string | undefined>>;
          };
        };
      };

      try {
        pollParsed = JSON.parse(pollText);
      } catch {
        continue;
      }

      const status = pollParsed.data?.status;
      if (status === "SUCCESS" || status === "FIRST_SUCCESS") {
        // FIRST_SUCCESS means the track exists but Suno has not finished publishing
        // the file, so the url is briefly absent. Treating that as a hard failure
        // aborts a job that was about to succeed. Keep polling instead, and accept
        // whichever url key is populated.
        const item = pollParsed.data?.response?.sunoData?.[0] ?? {};
        const audioUrl =
          item["audioUrl"] ?? item["audio_url"] ?? item["sourceAudioUrl"] ?? item["source_audio_url"] ?? item["streamAudioUrl"] ?? item["stream_audio_url"];
        if (!audioUrl) {
          if (status === "FIRST_SUCCESS") continue;
          throw new KieError(500, "NO_AUDIO_URL", "Suno music task reported SUCCESS but returned no audioUrl", pollText);
        }

        const fileRes = await fetch(audioUrl);
        if (!fileRes.ok) {
          throw new KieError(fileRes.status, "DOWNLOAD_FAILED", `Failed to download Suno audio from ${audioUrl}`, "");
        }

        const bytes = new Uint8Array(await fileRes.arrayBuffer());
        const contentType = fileRes.headers.get("content-type");
        const mediaType = contentType && contentType.startsWith("audio/") ? contentType : "audio/mpeg";
        // Suno generations on KIE cost approximately 15 credits (~8 cents at 0.5 cents/credit)
        const costCents = Math.round(15 * this.centsPerCredit);

        return {
          bytes,
          mediaType,
          costCents,
        };
      }

      if (
        status === "FAILED" ||
        status === "CREATE_TASK_FAILED" ||
        status === "GENERATE_AUDIO_FAILED" ||
        status === "SENSITIVE_WORD_ERROR" ||
        status === "CALLBACK_EXCEPTION" ||
        status?.endsWith("_FAILED")
      ) {
        const msg = pollParsed.data?.errorMessage || `Suno music generation failed with status: ${status}`;
        throw new KieError(500, status, msg, pollText);
      }
    }

    throw new KieError(408, "TIMEOUT", `Timed out waiting for Suno music task ${taskId}`, "");
  }
}
