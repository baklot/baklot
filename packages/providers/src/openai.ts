import type { SpeechGenerator, SpeechRequest } from "../../core/src/ports.ts";
import type { ProviderDescriptor } from "./registry.ts";

export class OpenAISpeechError extends Error {
  readonly status: number;
  readonly code: string;
  readonly responseBody: string;

  constructor(status: number, code: string, message: string, responseBody: string = "") {
    super(`OpenAI Speech API error (${status} ${code}): ${message}`);
    this.name = "OpenAISpeechError";
    this.status = status;
    this.code = code;
    this.responseBody = responseBody;
  }
}

export const OPENAI_TTS_VOICES = [
  "alloy",
  "ash",
  "coral",
  "echo",
  "fable",
  "onyx",
  "nova",
  "sage",
  "shimmer",
] as const;

export type OpenAITTSVoice = (typeof OPENAI_TTS_VOICES)[number];

export const OPENAI_TTS_FORMATS = [
  "mp3",
  "opus",
  "aac",
  "flac",
  "wav",
  "pcm",
] as const;

export type OpenAITTSFormat = (typeof OPENAI_TTS_FORMATS)[number];

export const OPENAI_TTS_MODELS = [
  "tts-1",
  "tts-1-hd",
] as const;

export type OpenAITTSModel = (typeof OPENAI_TTS_MODELS)[number];

/** Format to MIME content type mapping. */
export const OPENAI_FORMAT_MEDIA_TYPES: Record<OpenAITTSFormat, string> = {
  mp3: "audio/mpeg",
  opus: "audio/opus",
  aac: "audio/aac",
  flac: "audio/flac",
  wav: "audio/wav",
  pcm: "audio/pcm",
};

/** Documented native output sample rates in Hz. */
export const OPENAI_SAMPLE_RATES: Record<OpenAITTSFormat, number> = {
  mp3: 24000,
  opus: 48000,
  aac: 24000,
  flac: 24000,
  wav: 24000,
  pcm: 24000,
};

/**
 * Honest capability declaration for OpenAI text-to-speech.
 *
 * OpenAI TTS (/v1/audio/speech) returns raw audio bytes only.
 * It provides no timing metadata, no word boundaries, and no phoneme alignments.
 * The engine measured-narration path must measure the returned audio via ffprobe.
 */
export const OPENAI_SPEECH_CAPABILITIES = {
  voices: OPENAI_TTS_VOICES,
  formats: OPENAI_TTS_FORMATS,
  sampleRates: OPENAI_SAMPLE_RATES,
  speedLimits: {
    min: 0.25,
    max: 4.0,
  },
  wordBoundaries: false,
  timestamps: false,
  phonemes: false,
} as const;

export const OPENAI_SPEECH_DESCRIPTOR: ProviderDescriptor = {
  id: "openai",
  label: "OpenAI Speech Generator",
  capability: "speech",
  models: [
    "openai",
    "tts-1",
    "tts-1-hd",
  ],
  credential: {
    envVar: "OPENAI_API_KEY",
    required: true,
  },
};

export interface OpenAISpeechConfig {
  readonly apiKey?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly defaultModel?: OpenAITTSModel | undefined;
  readonly defaultVoice?: OpenAITTSVoice | undefined;
  readonly defaultFormat?: OpenAITTSFormat | undefined;
}

/**
 * Calculate cost in cents for OpenAI TTS based on character count.
 * List price:
 *   tts-1: $0.015 per 1,000 characters = 1.5 cents per 1k characters
 *   tts-1-hd: $0.030 per 1,000 characters = 3.0 cents per 1k characters
 */
export function openAISpeechCostCents(textLength: number, model: string = "tts-1-hd"): number {
  const ratePerThousand = model === "tts-1" ? 1.5 : 3.0;
  return Number(((textLength / 1000) * ratePerThousand).toFixed(4));
}

function parseOpenAIError(status: number, responseText: string): { code: string; message: string } {
  let code = String(status);
  let message = `HTTP ${status}`;
  try {
    const parsed = JSON.parse(responseText);
    if (parsed && typeof parsed === "object" && "error" in parsed) {
      const err = parsed.error;
      if (err && typeof err === "object") {
        if (typeof err.code === "string") code = err.code;
        else if (typeof err.type === "string") code = err.type;
        if (typeof err.message === "string") message = err.message;
      }
    }
  } catch {
    // Keep fallback code and message
  }
  return { code, message };
}

export class OpenAISpeechGenerator implements SpeechGenerator {
  readonly id = "openai";
  readonly models = ["openai", "tts-1", "tts-1-hd"] as const;

  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;
  private readonly defaultModel: OpenAITTSModel;
  private readonly defaultVoice: OpenAITTSVoice;
  private readonly defaultFormat: OpenAITTSFormat;

  constructor(config: OpenAISpeechConfig = {}) {
    this.apiKey = config.apiKey ?? process.env.OPENAI_API_KEY;
    this.baseUrl = config.baseUrl ?? "https://api.openai.com/v1";
    this.defaultModel = config.defaultModel ?? "tts-1-hd";
    this.defaultVoice = config.defaultVoice ?? "alloy";
    this.defaultFormat = config.defaultFormat ?? "mp3";
  }

  async synthesize(req: SpeechRequest): Promise<{ bytes: Uint8Array; mediaType: string; costCents: number }> {
    const text = req.text.trim();
    if (text === "") {
      throw new OpenAISpeechError(400, "EMPTY_TEXT", "Text must not be empty.");
    }

    // Refuse timing / word boundary requests honestly: OpenAI does not support them
    const settings = req.settings ?? {};
    if (
      settings["requireTimestamps"] ||
      settings["timestamps"] ||
      settings["wordBoundaries"] ||
      settings["alignment"] ||
      settings["phonemes"]
    ) {
      throw new OpenAISpeechError(
        400,
        "TIMING_UNSUPPORTED",
        "OpenAI Speech API does not support word boundaries or timestamps. Engine measured-narration must measure returned audio with ffprobe."
      );
    }

    // Resolve voice
    const rawVoice = (req.voiceId && req.voiceId.trim() !== "" ? req.voiceId.trim() : (settings["voice"] as string | undefined)) ?? this.defaultVoice;
    const voice = rawVoice.toLowerCase() as OpenAITTSVoice;
    if (!OPENAI_TTS_VOICES.includes(voice)) {
      throw new OpenAISpeechError(
        400,
        "INVALID_VOICE",
        `Voice '${rawVoice}' is not supported. Supported voices: ${OPENAI_TTS_VOICES.join(", ")}.`
      );
    }

    // Resolve model
    const rawModel = (settings["modelId"] ?? settings["model"] ?? this.defaultModel) as string;
    const model: OpenAITTSModel = rawModel === "openai" ? "tts-1-hd" : (rawModel as OpenAITTSModel);
    if (!OPENAI_TTS_MODELS.includes(model)) {
      throw new OpenAISpeechError(
        400,
        "INVALID_MODEL",
        `Model '${rawModel}' is not supported. Supported models: ${OPENAI_TTS_MODELS.join(", ")}.`
      );
    }

    // Resolve format
    const rawFormat = (settings["response_format"] ?? settings["format"] ?? this.defaultFormat) as string;
    const format = rawFormat.toLowerCase() as OpenAITTSFormat;
    if (!OPENAI_TTS_FORMATS.includes(format)) {
      throw new OpenAISpeechError(
        400,
        "INVALID_FORMAT",
        `Format '${rawFormat}' is not supported. Supported formats: ${OPENAI_TTS_FORMATS.join(", ")}.`
      );
    }

    // Resolve speed
    let speed = 1.0;
    if (settings["speed"] !== undefined) {
      const parsedSpeed = Number(settings["speed"]);
      if (!Number.isFinite(parsedSpeed) || parsedSpeed < 0.25 || parsedSpeed > 4.0) {
        throw new OpenAISpeechError(
          400,
          "INVALID_SPEED",
          `Speed ${settings["speed"]} is out of range. Supported speed range: 0.25 to 4.0.`
        );
      }
      speed = parsedSpeed;
    }

    const key = this.apiKey;
    if (!key || key.trim() === "") {
      throw new OpenAISpeechError(401, "MISSING_API_KEY", "OPENAI_API_KEY is not configured.");
    }

    const endpoint = `${this.baseUrl}/audio/speech`;
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        input: text,
        voice,
        response_format: format,
        speed,
      }),
    });

    if (!res.ok) {
      const responseText = await res.text();
      const { code, message } = parseOpenAIError(res.status, responseText);
      throw new OpenAISpeechError(res.status, code, message, responseText);
    }

    const arrayBuffer = await res.arrayBuffer();
    const bytes = new Uint8Array(arrayBuffer);
    if (bytes.byteLength === 0) {
      throw new OpenAISpeechError(502, "EMPTY_AUDIO", "OpenAI Speech API returned 200 with an empty body.");
    }

    const mediaType = OPENAI_FORMAT_MEDIA_TYPES[format] ?? "audio/mpeg";
    const costCents = openAISpeechCostCents(text.length, model);

    return {
      bytes,
      mediaType,
      costCents,
    };
  }
}
