import type {
  MusicGenerator,
  MusicRequest,
  SpeechGenerator,
  SpeechRequest,
} from "../../core/src/ports.ts";
import { paidFetch } from "../../core/src/spend-authority.ts";
import type {
  ImageGenerator,
  ImageRequest,
  ImageResult,
} from "./image.ts";
import type { ProviderDescriptor } from "./registry.ts";

export class ReplicateError extends Error {
  readonly status: number;
  readonly code: string | number;
  readonly responseBody: string;

  constructor(status: number, code: string | number, message: string, responseBody: string = "") {
    super(`Replicate API error (${status} ${code}): ${message}`);
    this.name = "ReplicateError";
    this.status = status;
    this.code = code;
    this.responseBody = responseBody;
  }
}

export const REPLICATE_SPEECH_DESCRIPTOR: ProviderDescriptor = {
  id: "replicate-speech",
  label: "Replicate Speech Generator (Kokoro)",
  capability: "speech",
  models: [
    "replicate-speech",
    "kokoro-82m",
    "jaaari/kokoro-82m",
  ],
  credential: {
    envVar: "REPLICATE_API_TOKEN",
    required: true,
  },
};

export const REPLICATE_MUSIC_DESCRIPTOR: ProviderDescriptor = {
  id: "replicate-music",
  label: "Replicate Music Generator (MusicGen)",
  capability: "music",
  models: [
    "replicate-music",
    "musicgen",
    "meta/musicgen",
  ],
  credential: {
    envVar: "REPLICATE_API_TOKEN",
    required: true,
  },
  capabilities: {
    durationLimits: {
      minSeconds: 1,
      maxSeconds: 30,
    },
  },
};
export const REPLICATE_MODEL_VERSIONS: Record<string, string> = {
  "jaaari/kokoro-82m": "f559560eb822dc509045f3921a1921234918b91739db4bf3daab2169b71c7a13",
  "kokoro-82m": "f559560eb822dc509045f3921a1921234918b91739db4bf3daab2169b71c7a13",
  "meta/musicgen": "671ac645ce5e552cc63a54a2bbff63fcf798043055d2dac5fc9e36a837eedcfb",
  "musicgen": "671ac645ce5e552cc63a54a2bbff63fcf798043055d2dac5fc9e36a837eedcfb",
};


export interface ReplicateConfig {
  readonly apiKey?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly defaultModel?: string | undefined;
  readonly fetchFn?: ((input: string | URL | Request, init?: RequestInit) => Promise<Response>) | undefined;
}

interface ReplicatePrediction {
  readonly id: string;
  readonly status: "starting" | "processing" | "succeeded" | "failed" | "canceled";
  readonly output?: unknown;
  readonly error?: unknown;
  readonly urls?: {
    readonly get?: string;
    readonly cancel?: string;
  };
  readonly metrics?: {
    readonly predict_time?: number;
  };
}

function parseReplicateError(status: number, responseText: string): { code: string; message: string } {
  let code = String(status);
  let message = `HTTP ${status}`;
  try {
    const parsed = JSON.parse(responseText);
    if (parsed && typeof parsed === "object") {
      if (typeof parsed.title === "string") code = parsed.title;
      else if (typeof parsed.status === "string" || typeof parsed.status === "number") code = String(parsed.status);
      if (typeof parsed.detail === "string") message = parsed.detail;
    }
  } catch {
    // Keep fallback code and message
  }
  return { code, message };
}

export class ReplicateSpeechGenerator implements SpeechGenerator {
  readonly id = "replicate-speech";
  readonly models = ["replicate-speech", "kokoro-82m", "jaaari/kokoro-82m"] as const;

  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;
  private readonly pollIntervalMs: number;
  private readonly timeoutMs: number;

  constructor(config: ReplicateConfig = {}) {
    this.apiKey = config.apiKey ?? process.env.REPLICATE_API_TOKEN;
    this.baseUrl = config.baseUrl ?? "https://api.replicate.com/v1";
    this.pollIntervalMs = config.pollIntervalMs ?? 1500;
    this.timeoutMs = config.timeoutMs ?? 120_000;
  }

  async synthesize(req: SpeechRequest): Promise<{ bytes: Uint8Array; mediaType: string; costCents: number }> {
    const text = req.text.trim();
    if (text === "") {
      throw new ReplicateError(400, "EMPTY_TEXT", "Text must not be empty.");
    }

    const settings = req.settings ?? {};
    if (
      settings["requireTimestamps"] ||
      settings["timestamps"] ||
      settings["wordBoundaries"] ||
      settings["alignment"]
    ) {
      throw new ReplicateError(
        400,
        "TIMING_UNSUPPORTED",
        "Kokoro-82m on Replicate does not support word boundaries or timestamps. Engine measured-narration must measure returned audio with ffprobe."
      );
    }

    const token = this.apiKey;
    if (!token || token.trim() === "") {
      throw new ReplicateError(401, "MISSING_API_TOKEN", "REPLICATE_API_TOKEN is not configured.");
    }

    const voice = req.voiceId && req.voiceId.trim() !== "" ? req.voiceId.trim() : (settings["voice"] as string | undefined) ?? "af_heart";
    const speed = settings["speed"] !== undefined ? Number(settings["speed"]) : 1.0;

    const prediction = await this.runPrediction("jaaari/kokoro-82m", {
      text,
      voice,
      speed,
    });

    const outputUrl = typeof prediction.output === "string" ? prediction.output : undefined;
    if (!outputUrl) {
      throw new ReplicateError(502, "EMPTY_OUTPUT", "Prediction finished without an audio output URL.");
    }

    const audioRes = await fetch(outputUrl);
    if (!audioRes.ok) {
      throw new ReplicateError(
        audioRes.status,
        "DOWNLOAD_FAILED",
        `Failed to download synthesized audio: ${audioRes.statusText}`
      );
    }

    const bytes = new Uint8Array(await audioRes.arrayBuffer());
    const mediaType = audioRes.headers.get("content-type") ?? "audio/wav";
    const predictTime = prediction.metrics?.predict_time ?? 1.0;
    // Typical Replicate rate for Nvidia T4 compute: ~$0.000225/sec ~= 0.0225 cents/sec
    const costCents = Math.max(1, Math.round(predictTime * 0.0225));

    return {
      bytes,
      mediaType,
      costCents,
    };
  }

  private async runPrediction(model: string, input: Record<string, unknown>): Promise<ReplicatePrediction> {
    const version = REPLICATE_MODEL_VERSIONS[model] ?? model;
    const createUrl = `${this.baseUrl}/predictions`;
    const res = await paidFetch("replicate.speech", createUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
        Prefer: "wait",
      },
      body: JSON.stringify({ version, input }),
    });

    if (!res.ok) {
      const errText = await res.text();
      const { code, message } = parseReplicateError(res.status, errText);
      throw new ReplicateError(res.status, code, message, errText);
    }

    let prediction = (await res.json()) as ReplicatePrediction;
    if (prediction.status === "succeeded") {
      return prediction;
    }
    if (prediction.status === "failed" || prediction.status === "canceled") {
      const errMsg = typeof prediction.error === "string" ? prediction.error : "Prediction failed";
      throw new ReplicateError(500, "PREDICTION_FAILED", errMsg);
    }

    // Poll until complete
    const pollUrl = prediction.urls?.get ?? `${this.baseUrl}/predictions/${prediction.id}`;
    const startTime = Date.now();

    while (Date.now() - startTime < this.timeoutMs) {
      if (this.pollIntervalMs > 0) {
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, this.pollIntervalMs);
        await promise;
      }

      const pollRes = await paidFetch("replicate.speech", pollUrl, {
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
        },
      });

      if (!pollRes.ok) {
        const errText = await pollRes.text();
        const { code, message } = parseReplicateError(pollRes.status, errText);
        throw new ReplicateError(pollRes.status, code, message, errText);
      }

      prediction = (await pollRes.json()) as ReplicatePrediction;
      if (prediction.status === "succeeded") {
        return prediction;
      }
      if (prediction.status === "failed" || prediction.status === "canceled") {
        const errMsg = typeof prediction.error === "string" ? prediction.error : "Prediction failed";
        throw new ReplicateError(500, "PREDICTION_FAILED", errMsg);
      }
    }

    throw new ReplicateError(504, "TIMEOUT", `Replicate prediction timed out after ${this.timeoutMs}ms`);
  }
}

export class ReplicateMusicGenerator implements MusicGenerator {
  readonly id = "replicate-music";
  readonly models = ["replicate-music", "musicgen", "meta/musicgen"] as const;

  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;
  private readonly pollIntervalMs: number;
  private readonly timeoutMs: number;

  constructor(config: ReplicateConfig = {}) {
    this.apiKey = config.apiKey ?? process.env.REPLICATE_API_TOKEN;
    this.baseUrl = config.baseUrl ?? "https://api.replicate.com/v1";
    this.pollIntervalMs = config.pollIntervalMs ?? 2000;
    this.timeoutMs = config.timeoutMs ?? 180_000;
  }

  async compose(req: MusicRequest): Promise<{ bytes: Uint8Array; mediaType: string; costCents: number }> {
    const prompt = req.prompt.trim();
    if (prompt === "") {
      throw new ReplicateError(400, "EMPTY_PROMPT", "Music prompt must not be empty.");
    }

    const duration = Math.round(req.seconds);
    if (!Number.isFinite(duration) || duration < 1 || duration > 30) {
      throw new ReplicateError(
        400,
        "DURATION_OUT_OF_RANGE",
        `MusicGen duration ${req.seconds}s is out of range. Supported duration is 1 to 30 seconds.`
      );
    }

    const token = this.apiKey;
    if (!token || token.trim() === "") {
      throw new ReplicateError(401, "MISSING_API_TOKEN", "REPLICATE_API_TOKEN is not configured.");
    }

    const prediction = await this.runPrediction("meta/musicgen", {
      prompt,
      duration,
      model_version: "stereo-large",
    });

    const outputUrl = typeof prediction.output === "string" ? prediction.output : undefined;
    if (!outputUrl) {
      throw new ReplicateError(502, "EMPTY_OUTPUT", "Prediction finished without an audio output URL.");
    }

    const audioRes = await fetch(outputUrl);
    if (!audioRes.ok) {
      throw new ReplicateError(
        audioRes.status,
        "DOWNLOAD_FAILED",
        `Failed to download generated music: ${audioRes.statusText}`
      );
    }

    const bytes = new Uint8Array(await audioRes.arrayBuffer());
    const mediaType = audioRes.headers.get("content-type") ?? "audio/wav";
    const predictTime = prediction.metrics?.predict_time ?? duration * 1.5;
    // MusicGen compute on Replicate: ~$0.000575/sec ~= 0.0575 cents/sec
    const costCents = Math.max(1, Math.round(predictTime * 0.0575));

    return {
      bytes,
      mediaType,
      costCents,
    };
  }

  private async runPrediction(model: string, input: Record<string, unknown>): Promise<ReplicatePrediction> {
    const version = REPLICATE_MODEL_VERSIONS[model] ?? model;
    const createUrl = `${this.baseUrl}/predictions`;
    const res = await paidFetch("replicate.music", createUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
        Prefer: "wait",
      },
      body: JSON.stringify({ version, input }),
    });

    if (!res.ok) {
      const errText = await res.text();
      const { code, message } = parseReplicateError(res.status, errText);
      throw new ReplicateError(res.status, code, message, errText);
    }

    let prediction = (await res.json()) as ReplicatePrediction;
    if (prediction.status === "succeeded") {
      return prediction;
    }
    if (prediction.status === "failed" || prediction.status === "canceled") {
      const errMsg = typeof prediction.error === "string" ? prediction.error : "Prediction failed";
      throw new ReplicateError(500, "PREDICTION_FAILED", errMsg);
    }

    // Poll until complete
    const pollUrl = prediction.urls?.get ?? `${this.baseUrl}/predictions/${prediction.id}`;
    const startTime = Date.now();

    while (Date.now() - startTime < this.timeoutMs) {
      if (this.pollIntervalMs > 0) {
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, this.pollIntervalMs);
        await promise;
      }

      const pollRes = await paidFetch("replicate.music", pollUrl, {
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
        },
      });

      if (!pollRes.ok) {
        const errText = await pollRes.text();
        const { code, message } = parseReplicateError(pollRes.status, errText);
        throw new ReplicateError(pollRes.status, code, message, errText);
      }

      prediction = (await pollRes.json()) as ReplicatePrediction;
      if (prediction.status === "succeeded") {
        return prediction;
      }
      if (prediction.status === "failed" || prediction.status === "canceled") {
        const errMsg = typeof prediction.error === "string" ? prediction.error : "Prediction failed";
        throw new ReplicateError(500, "PREDICTION_FAILED", errMsg);
      }
    }

    throw new ReplicateError(504, "TIMEOUT", `Replicate prediction timed out after ${this.timeoutMs}ms`);
  }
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
  private readonly timeoutMs: number;
  private readonly fetchFn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

  constructor(config: ReplicateConfig = {}) {
    this.apiKey = config.apiKey ?? process.env.REPLICATE_API_TOKEN;
    this.baseUrl = (config.baseUrl ?? "https://api.replicate.com/v1").replace(/\/+$/, "");
    this.defaultModel = config.defaultModel ?? "black-forest-labs/flux-schnell";
    this.pollIntervalMs = config.pollIntervalMs ?? 1000;
    this.timeoutMs = config.timeoutMs ?? 60_000;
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

  async maxCostCents(req: ImageRequest): Promise<number> {
    return this.calculateCostCents(req.model ?? this.defaultModel);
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
      response = await paidFetch(
        "replicate.flux",
        url,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
            Prefer: "wait",
          },
          body: JSON.stringify({ input }),
        },
        this.fetchFn
      );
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

      if (Date.now() - startTime > this.timeoutMs) {
        throw new ReplicateError(408, "TIMEOUT", "Timed out waiting for Replicate prediction", responseText);
      }

      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, this.pollIntervalMs);
      await promise;

      const pollUrl = prediction.urls?.get ?? `${this.baseUrl}/predictions/${prediction.id}`;
      const pollRes = await paidFetch("replicate.flux", pollUrl, {
        headers: { Authorization: `Bearer ${key}` },
      }, this.fetchFn);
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
