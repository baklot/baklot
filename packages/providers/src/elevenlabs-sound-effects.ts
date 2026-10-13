import { ElevenLabsError, readElevenLabsRefusal } from "./elevenlabs.ts";

/**
 * ElevenLabs Sound Effects: POST /v1/sound-generation
 * (https://elevenlabs.io/docs/api-reference/text-to-sound-effects/convert).
 *
 * One text description in, one effect out:
 *
 *  - `duration_seconds` (0.5-30) fixes the length. Left out, the model picks a
 *    length from the description. The API bills a fixed length by the second.
 *  - `prompt_influence` (0-1, API default 0.3): higher follows the description
 *    more literally and varies less between takes.
 *  - `loop` asks for an effect that repeats with no audible seam.
 *  - `output_format` (query) is `codec_samplerate_bitrate`, e.g. `mp3_44100_192`.
 *
 * The optional fields are sent only when the caller sets them, so an unset
 * value keeps the API default rather than a guess made here.
 */

export const ELEVENLABS_SFX_MIN_SECONDS = 0.5;
export const ELEVENLABS_SFX_MAX_SECONDS = 30;

export type ElevenLabsSoundEffectsModel = "eleven_text_to_sound_v2";

export class ElevenLabsSoundEffectsError extends ElevenLabsError {
  /** Vendor `detail.status`, `validation_error` for a 422, the HTTP status
   *  for an unrecognised body, or a local code for a refusal made before any
   *  request. */
  readonly code: string;

  constructor(status: number, code: string, message: string, responseBody: string) {
    super(status, message, responseBody);
    this.name = "ElevenLabsSoundEffectsError";
    this.code = code;
  }
}

export interface SoundEffectRequest {
  /** What the effect sounds like. */
  readonly text: string;
  /** 0.5-30 s. Null lets the model choose a length from the description. */
  readonly durationSeconds: number | null;
  /** 0-1. Undefined keeps the API default. */
  readonly promptInfluence?: number | undefined;
  /** A seamless loop. Undefined keeps the API default (no loop). */
  readonly loop?: boolean | undefined;
}

export interface ElevenLabsSoundEffectsConfig {
  readonly apiKey?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly modelId?: ElevenLabsSoundEffectsModel | undefined;
  /** `codec_samplerate_bitrate`, e.g. `mp3_44100_192`. Omitted lets the API pick. */
  readonly outputFormat?: string | undefined;
  /** API list price, $0.12 per generated minute = 12 cents. */
  readonly centsPerMinute?: number | undefined;
}

export interface ElevenLabsSoundEffectResult {
  readonly bytes: Uint8Array;
  readonly mediaType: string;
  readonly costCents: number;
  /** Requested length. Null when the model chose it. */
  readonly durationSeconds: number | null;
  /** `character-cost` response header: the credits the API reports charging.
   *  Null when the header is absent or not a number. */
  readonly credits: number | null;
}

/**
 * Upper bound reserved before a generation, from the requested length. With
 * no length the model may choose up to the API maximum, so that is the bound.
 * Public so a spend ledger can reserve before the call; generate() charges with
 * the same function, so quote and charge cannot drift.
 */
export function elevenLabsSoundEffectMaxCostCents(durationSeconds: number | null, centsPerMinute = 12): number {
  const seconds = durationSeconds ?? ELEVENLABS_SFX_MAX_SECONDS;
  return Math.ceil((seconds / 60) * centsPerMinute);
}

/** A refusal made before any request: every one is a 400 with no vendor body. */
function refuse(code: string, message: string): ElevenLabsSoundEffectsError {
  return new ElevenLabsSoundEffectsError(400, code, message, "");
}

export class ElevenLabsSoundEffectsGenerator {
  readonly id = "elevenlabs-sound-effects";
  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;
  readonly modelId: ElevenLabsSoundEffectsModel;
  readonly outputFormat: string | undefined;
  private readonly centsPerMinute: number;

  constructor(config: ElevenLabsSoundEffectsConfig = {}) {
    this.apiKey = config.apiKey ?? process.env.ELEVENLABS_API_KEY;
    this.baseUrl = config.baseUrl ?? "https://api.elevenlabs.io/v1";
    this.modelId = config.modelId ?? "eleven_text_to_sound_v2";
    this.outputFormat = config.outputFormat;
    this.centsPerMinute = config.centsPerMinute ?? 12;
  }

  async generate(req: SoundEffectRequest): Promise<ElevenLabsSoundEffectResult> {
    if (req.text.trim() === "") {
      throw refuse("empty_text", "a sound effect needs a non-empty description");
    }
    const seconds = req.durationSeconds;
    if (
      seconds !== null &&
      (!Number.isFinite(seconds) || seconds < ELEVENLABS_SFX_MIN_SECONDS || seconds > ELEVENLABS_SFX_MAX_SECONDS)
    ) {
      throw refuse(
        "duration_out_of_range",
        `duration ${seconds} s is outside ${ELEVENLABS_SFX_MIN_SECONDS}-${ELEVENLABS_SFX_MAX_SECONDS} s`
      );
    }
    const influence = req.promptInfluence;
    if (influence !== undefined && (!Number.isFinite(influence) || influence < 0 || influence > 1)) {
      throw refuse("prompt_influence_out_of_range", `prompt influence ${influence} is outside 0-1`);
    }

    const key = this.apiKey;
    if (!key) {
      throw new ElevenLabsSoundEffectsError(401, "missing_api_key", "ELEVENLABS_API_KEY is not configured", "");
    }

    const url = new URL(`${this.baseUrl}/sound-generation`);
    if (this.outputFormat) {
      url.searchParams.set("output_format", this.outputFormat);
    }

    const res = await fetch(url.toString(), {
      method: "POST",
      headers: {
        "xi-api-key": key,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        text: req.text,
        model_id: this.modelId,
        ...(seconds !== null ? { duration_seconds: seconds } : {}),
        ...(influence !== undefined ? { prompt_influence: influence } : {}),
        ...(req.loop !== undefined ? { loop: req.loop } : {}),
      }),
    });

    if (!res.ok) {
      const responseText = await res.text();
      const refusal = readElevenLabsRefusal(res.status, res.statusText, responseText);
      throw new ElevenLabsSoundEffectsError(res.status, refusal.code, refusal.message, responseText);
    }

    // A 200 that carries JSON or a page is a refusal in disguise, not audio.
    const mediaType = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (!mediaType.startsWith("audio/") && mediaType !== "application/octet-stream") {
      const responseText = await res.text();
      throw new ElevenLabsSoundEffectsError(
        502,
        "unexpected_content_type",
        `sound generation answered 200 with '${mediaType || "no content type"}', not audio`,
        responseText
      );
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength === 0) {
      throw new ElevenLabsSoundEffectsError(502, "empty_audio", "sound generation returned 200 with an empty body", "");
    }

    const creditHeader = res.headers.get("character-cost");
    const credits = creditHeader !== null && /^\d+(\.\d+)?$/.test(creditHeader.trim()) ? Number(creditHeader) : null;

    return {
      bytes,
      mediaType,
      costCents: elevenLabsSoundEffectMaxCostCents(seconds, this.centsPerMinute),
      durationSeconds: seconds,
      credits,
    };
  }
}
