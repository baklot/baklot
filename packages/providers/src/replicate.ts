import type {
  MusicGenerator,
  MusicRequest,
  SpeechGenerator,
  SpeechRequest,
} from "../../core/src/ports.ts";
import type { ProviderDescriptor } from "./registry.ts";

export class ReplicateError extends Error {
  readonly status: number;
  readonly code: string;
  readonly responseBody: string;

  constructor(status: number, code: string, message: string, responseBody: string = "") {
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
  readonly apiToken?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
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

  private readonly apiToken: string | undefined;
  private readonly baseUrl: string;
  private readonly pollIntervalMs: number;
  private readonly timeoutMs: number;

  constructor(config: ReplicateConfig = {}) {
    this.apiToken = config.apiToken ?? process.env.REPLICATE_API_TOKEN;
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

    const token = this.apiToken;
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
    const res = await fetch(createUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiToken}`,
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

      const pollRes = await fetch(pollUrl, {
        headers: {
          Authorization: `Bearer ${this.apiToken}`,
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

  private readonly apiToken: string | undefined;
  private readonly baseUrl: string;
  private readonly pollIntervalMs: number;
  private readonly timeoutMs: number;

  constructor(config: ReplicateConfig = {}) {
    this.apiToken = config.apiToken ?? process.env.REPLICATE_API_TOKEN;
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

    const token = this.apiToken;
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
    const res = await fetch(createUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiToken}`,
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

      const pollRes = await fetch(pollUrl, {
        headers: {
          Authorization: `Bearer ${this.apiToken}`,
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
