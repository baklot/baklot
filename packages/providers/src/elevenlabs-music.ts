import type { MusicGenerator, MusicRequest } from "../../core/src/ports.ts";
import { ElevenLabsError } from "./elevenlabs.ts";

/**
 * ElevenLabs Music: POST /v1/music.
 *
 * Two request shapes, and the API rejects any mix of them
 * (https://elevenlabs.io/docs/api-reference/music/compose):
 *
 *  - prompt mode: `prompt`, `music_length_ms` (the exact length) and
 *    `force_instrumental`. All three are prompt-only fields.
 *  - plan mode: `composition_plan` with ordered chunks, each carrying its own
 *    `duration_ms`. The length is the sum of the chunks, which `music_v2` and
 *    `music_v2_5` always enforce, so a plan is how section boundaries are made
 *    to land on picture cuts. `force_instrumental` is refused in this mode, so
 *    an instrumental plan is enforced here instead: lyric lines are refused
 *    before any request and voice styles are excluded from every chunk.
 */

export const ELEVENLABS_MUSIC_MIN_MS = 3_000;
export const ELEVENLABS_MUSIC_MAX_MS = 600_000;
export const ELEVENLABS_MUSIC_SECTION_MIN_MS = 3_000;
export const ELEVENLABS_MUSIC_SECTION_MAX_MS = 120_000;
export const ELEVENLABS_MUSIC_MAX_SECTIONS = 30;
export const ELEVENLABS_MUSIC_MAX_STYLES = 50;

/** Excluded from every chunk of an instrumental plan. */
export const INSTRUMENTAL_NEGATIVE_STYLES: readonly string[] = [
  "vocals",
  "singing",
  "lyrics",
  "choir",
  "humming",
  "spoken word",
];

export type ElevenLabsMusicModel = "music_v1" | "music_v2" | "music_v2_5";
export type ElevenLabsPlanModel = "music_v2" | "music_v2_5";

export class ElevenLabsMusicError extends ElevenLabsError {
  /** Vendor `detail.status` (e.g. `bad_composition_plan`), `validation_error`
   *  for a 422, or a local code for a refusal made before any request. */
  readonly code: string;
  /** The replacement prompt or plan the API offers when it refuses
   *  copyrighted material. Null when none was offered. */
  readonly suggestion: unknown;

  constructor(status: number, code: string, message: string, responseBody: string, suggestion: unknown = null) {
    super(status, message, responseBody);
    this.name = "ElevenLabsMusicError";
    this.code = code;
    this.suggestion = suggestion;
  }
}

export interface MusicSection {
  /** Sent as the chunk's `[name]` heading. */
  readonly name: string;
  readonly durationMs: number;
  readonly positiveStyles: readonly string[];
  readonly negativeStyles?: readonly string[] | undefined;
  /** Lyric lines. An instrumental plan refuses any. */
  readonly lines?: readonly string[] | undefined;
  readonly contextAdherence?: "low" | "medium" | "high" | undefined;
}

export interface MusicPlanRequest {
  readonly sections: readonly MusicSection[];
  readonly instrumental: boolean;
  /** Best-effort determinism. The API accepts a seed only with a plan. */
  readonly seed?: number | undefined;
}

export interface ElevenLabsMusicConfig {
  readonly apiKey?: string | undefined;
  readonly baseUrl?: string | undefined;
  /** Defaults to `music_v2_5`. Plans need `music_v2` or `music_v2_5`. */
  readonly modelId?: ElevenLabsMusicModel | undefined;
  /** `codec_samplerate_bitrate`, e.g. `mp3_48000_192`. Omitted lets the API pick. */
  readonly outputFormat?: string | undefined;
  /** API list price, $0.15 per generated minute = 15 cents. */
  readonly centsPerMinute?: number | undefined;
}

export interface ElevenLabsMusicResult {
  readonly bytes: Uint8Array;
  readonly mediaType: string;
  readonly costCents: number;
  /** Requested length. The plan's chunk sum in plan mode. */
  readonly lengthMs: number;
  /** `song-id` response header, needed to inpaint or condition on this take. */
  readonly songId: string | null;
}

/**
 * Upper bound reserved before a generation, from the requested length.
 * Public so a spend ledger can reserve before submit; compose() charges with
 * the same function, so quote and charge cannot drift.
 */
export function elevenLabsMusicMaxCostCents(lengthMs: number, centsPerMinute = 15): number {
  return Math.ceil((lengthMs / 60_000) * centsPerMinute);
}

/** A refusal made before any request: every one is a 400 with no vendor body. */
function refuse(code: string, message: string): ElevenLabsMusicError {
  return new ElevenLabsMusicError(400, code, message, "");
}

function withoutDuplicates(styles: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const style of styles) {
    const key = style.trim().toLowerCase();
    if (key === "" || seen.has(key)) continue;
    seen.add(key);
    out.push(style.trim());
  }
  return out;
}

/**
 * Turn a non-2xx response into a typed error. The body is outside data, so
 * every field is narrowed before it is read: an unexpected shape keeps the
 * HTTP status as the code rather than inventing one.
 */
function refusalFromResponse(status: number, statusText: string, responseText: string): ElevenLabsMusicError {
  let code = String(status);
  let message = statusText;
  let suggestion: unknown = null;

  let parsed: unknown = null;
  try {
    parsed = JSON.parse(responseText);
  } catch {
    // Not JSON: keep the HTTP status as the code and statusText as the message.
  }
  const detail = parsed !== null && typeof parsed === "object" && "detail" in parsed ? parsed.detail : undefined;

  if (Array.isArray(detail)) {
    code = "validation_error";
    message = detail
      .map((item: unknown) => {
        if (item === null || typeof item !== "object") return String(item);
        const loc = "loc" in item && Array.isArray(item.loc) ? item.loc.join(".") : "";
        const msg = "msg" in item && typeof item.msg === "string" ? item.msg : "";
        return `${loc}: ${msg}`;
      })
      .join("; ");
  } else if (typeof detail === "string") {
    message = detail;
  } else if (detail !== null && typeof detail === "object") {
    if ("status" in detail && typeof detail.status === "string") {
      code = detail.status;
    } else if ("code" in detail && typeof detail.code === "string") {
      code = detail.code;
    }
    if ("message" in detail && typeof detail.message === "string") {
      message = detail.message;
    }
    if ("data" in detail && detail.data !== null && typeof detail.data === "object") {
      const data = detail.data;
      if ("composition_plan_suggestion" in data) {
        suggestion = data.composition_plan_suggestion;
      } else if ("prompt_suggestion" in data) {
        suggestion = data.prompt_suggestion;
      }
    }
  }

  return new ElevenLabsMusicError(status, code, message, responseText, suggestion);
}

export class ElevenLabsMusicGenerator implements MusicGenerator {
  readonly id = "elevenlabs-music";
  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;
  private readonly modelId: ElevenLabsMusicModel;
  private readonly outputFormat: string | undefined;
  private readonly centsPerMinute: number;

  constructor(config: ElevenLabsMusicConfig = {}) {
    this.apiKey = config.apiKey ?? process.env.ELEVENLABS_API_KEY;
    this.baseUrl = config.baseUrl ?? "https://api.elevenlabs.io/v1";
    this.modelId = config.modelId ?? "music_v2_5";
    this.outputFormat = config.outputFormat;
    this.centsPerMinute = config.centsPerMinute ?? 15;
  }

  /** Prompt mode: one prompt, an exact length, optionally instrumental. */
  async compose(req: MusicRequest): Promise<ElevenLabsMusicResult> {
    const lengthMs = Math.round(req.seconds * 1000);
    if (!Number.isFinite(lengthMs) || lengthMs < ELEVENLABS_MUSIC_MIN_MS || lengthMs > ELEVENLABS_MUSIC_MAX_MS) {
      throw refuse(
        "length_out_of_range",
        `music length ${lengthMs} ms is outside ${ELEVENLABS_MUSIC_MIN_MS}-${ELEVENLABS_MUSIC_MAX_MS} ms`
      );
    }
    if (req.prompt.trim() === "") {
      throw refuse("empty_prompt", "prompt mode needs a non-empty prompt");
    }
    return this.post(
      {
        model_id: this.modelId,
        prompt: req.prompt,
        music_length_ms: lengthMs,
        force_instrumental: req.instrumental,
      },
      lengthMs
    );
  }

  /** Plan mode: ordered sections whose durations the model enforces. */
  async composePlan(req: MusicPlanRequest): Promise<ElevenLabsMusicResult> {
    if (this.modelId === "music_v1") {
      throw refuse("plan_model_unsupported", "chunk composition plans need music_v2 or music_v2_5, not music_v1");
    }
    const sections = req.sections;
    if (sections.length === 0 || sections.length > ELEVENLABS_MUSIC_MAX_SECTIONS) {
      throw refuse(
        "section_count_out_of_range",
        `a plan needs 1-${ELEVENLABS_MUSIC_MAX_SECTIONS} sections, got ${sections.length}`
      );
    }

    let lengthMs = 0;
    const chunks = sections.map((section, index) => {
      if (
        !Number.isInteger(section.durationMs) ||
        section.durationMs < ELEVENLABS_MUSIC_SECTION_MIN_MS ||
        section.durationMs > ELEVENLABS_MUSIC_SECTION_MAX_MS
      ) {
        throw refuse(
          "section_duration_out_of_range",
          `section ${index} '${section.name}' is ${section.durationMs} ms; each must be an integer ` +
            `${ELEVENLABS_MUSIC_SECTION_MIN_MS}-${ELEVENLABS_MUSIC_SECTION_MAX_MS} ms`
        );
      }
      const lines = section.lines ?? [];
      if (req.instrumental && lines.some((line) => line.trim() !== "")) {
        throw refuse(
          "lyrics_in_instrumental_plan",
          `section ${index} '${section.name}' carries lyric lines but the plan is instrumental`
        );
      }
      const negative = withoutDuplicates([
        ...(section.negativeStyles ?? []),
        ...(req.instrumental ? INSTRUMENTAL_NEGATIVE_STYLES : []),
      ]);
      const positive = withoutDuplicates(section.positiveStyles);
      if (positive.length > ELEVENLABS_MUSIC_MAX_STYLES || negative.length > ELEVENLABS_MUSIC_MAX_STYLES) {
        throw refuse(
          "too_many_styles",
          `section ${index} '${section.name}' exceeds ${ELEVENLABS_MUSIC_MAX_STYLES} styles`
        );
      }
      lengthMs += section.durationMs;
      return {
        text: [`[${section.name}]`, ...lines].join("\n"),
        duration_ms: section.durationMs,
        positive_styles: positive,
        negative_styles: negative,
        context_adherence: section.contextAdherence ?? "high",
      };
    });

    if (lengthMs < ELEVENLABS_MUSIC_MIN_MS || lengthMs > ELEVENLABS_MUSIC_MAX_MS) {
      throw refuse(
        "length_out_of_range",
        `plan totals ${lengthMs} ms, outside ${ELEVENLABS_MUSIC_MIN_MS}-${ELEVENLABS_MUSIC_MAX_MS} ms`
      );
    }

    return this.post(
      {
        model_id: this.modelId,
        composition_plan: { chunks },
        ...(req.seed !== undefined ? { seed: req.seed } : {}),
      },
      lengthMs
    );
  }

  private async post(body: Record<string, unknown>, lengthMs: number): Promise<ElevenLabsMusicResult> {
    const key = this.apiKey;
    if (!key) {
      throw new ElevenLabsMusicError(401, "missing_api_key", "ELEVENLABS_API_KEY is not configured", "");
    }

    const url = new URL(`${this.baseUrl}/music`);
    if (this.outputFormat) {
      url.searchParams.set("output_format", this.outputFormat);
    }

    const res = await fetch(url.toString(), {
      method: "POST",
      headers: {
        "xi-api-key": key,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      throw refusalFromResponse(res.status, res.statusText, await res.text());
    }

    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength === 0) {
      throw new ElevenLabsMusicError(502, "empty_audio", "music API returned 200 with an empty body", "");
    }
    const contentType = res.headers.get("content-type");
    const mediaType = contentType && contentType.startsWith("audio/") ? contentType : "audio/mpeg";

    return {
      bytes,
      mediaType,
      costCents: elevenLabsMusicMaxCostCents(lengthMs, this.centsPerMinute),
      lengthMs,
      songId: res.headers.get("song-id"),
    };
  }
}
