import { afterEach, describe, expect, it } from "bun:test";
import {
  ElevenLabsMusicError,
  ElevenLabsMusicGenerator,
  INSTRUMENTAL_NEGATIVE_STYLES,
  elevenLabsMusicMaxCostCents,
  type MusicSection,
} from "../src/elevenlabs-music.ts";
import { ElevenLabsError } from "../src/elevenlabs.ts";

interface CapturedRequest {
  readonly url: string;
  readonly method: string | undefined;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
}

const originalFetch = globalThis.fetch;

function installFetch(respond: () => Response): CapturedRequest[] {
  const calls: CapturedRequest[] = [];
  const fn = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const parsed: unknown = JSON.parse(String(init?.body ?? "{}"));
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    calls.push({
      url: String(input),
      method: init?.method,
      headers,
      body: parsed !== null && typeof parsed === "object" ? Object.fromEntries(Object.entries(parsed)) : {},
    });
    return respond();
  };
  globalThis.fetch = Object.assign(fn, { preconnect: () => {} });
  return calls;
}

function chunksOf(body: Record<string, unknown>): Record<string, unknown>[] {
  const plan = body["composition_plan"];
  if (plan === null || typeof plan !== "object" || !("chunks" in plan) || !Array.isArray(plan.chunks)) {
    throw new Error("request carries no composition_plan.chunks");
  }
  return plan.chunks.map((chunk: unknown) =>
    chunk !== null && typeof chunk === "object" ? Object.fromEntries(Object.entries(chunk)) : {}
  );
}

function audioResponse(headers: Record<string, string> = {}): Response {
  return new Response(new Uint8Array([0xff, 0xfb, 0x90, 0x64]), {
    status: 200,
    headers: { "content-type": "audio/mpeg", ...headers },
  });
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const SECTIONS: readonly MusicSection[] = [
  { name: "Pastoral", durationMs: 11_867, positiveStyles: ["bassoon", "pizzicato strings"], negativeStyles: ["electronic"] },
  { name: "Chase", durationMs: 21_733, positiveStyles: ["xylophone runs", "brass stabs"] },
  { name: "Button", durationMs: 5_100, positiveStyles: ["brassy final chord"], contextAdherence: "medium" },
];

async function rejectionOf(work: () => Promise<unknown>): Promise<ElevenLabsMusicError> {
  try {
    await work();
  } catch (err) {
    if (err instanceof ElevenLabsMusicError) return err;
    throw err;
  }
  throw new Error("expected an ElevenLabsMusicError, but the call resolved");
}

describe("ElevenLabsMusicGenerator", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("sends a composition plan whose chunk durations carry the length, without prompt-only fields", async () => {
    const calls = installFetch(() => audioResponse({ "song-id": "song_123" }));
    const generator = new ElevenLabsMusicGenerator({ apiKey: "test-key", outputFormat: "mp3_48000_192" });

    const result = await generator.composePlan({ sections: SECTIONS, instrumental: true, seed: 7 });

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    const url = new URL(call.url);
    expect(url.origin + url.pathname).toBe("https://api.elevenlabs.io/v1/music");
    expect(url.searchParams.get("output_format")).toBe("mp3_48000_192");
    expect(call.method).toBe("POST");
    expect(call.headers["xi-api-key"]).toBe("test-key");

    expect(call.body["model_id"]).toBe("music_v2_5");
    expect(call.body["seed"]).toBe(7);
    expect("prompt" in call.body).toBe(false);
    expect("music_length_ms" in call.body).toBe(false);
    expect("force_instrumental" in call.body).toBe(false);

    const chunks = chunksOf(call.body);
    expect(chunks.map((c) => c["duration_ms"])).toEqual([11_867, 21_733, 5_100]);
    expect(chunks.map((c) => c["text"])).toEqual(["[Pastoral]", "[Chase]", "[Button]"]);
    expect(chunks.map((c) => c["context_adherence"])).toEqual(["high", "high", "medium"]);
    expect(chunks[0]!["positive_styles"]).toEqual(["bassoon", "pizzicato strings"]);
    for (const chunk of chunks) {
      const negative = chunk["negative_styles"];
      expect(Array.isArray(negative)).toBe(true);
      expect(INSTRUMENTAL_NEGATIVE_STYLES.every((style) => Array.isArray(negative) && negative.includes(style))).toBe(true);
    }
    expect(chunks[0]!["negative_styles"]).toContain("electronic");

    expect(result.lengthMs).toBe(38_700);
    expect(result.songId).toBe("song_123");
    expect(result.mediaType).toBe("audio/mpeg");
    expect(result.bytes.byteLength).toBe(4);
    expect(result.costCents).toBe(elevenLabsMusicMaxCostCents(38_700));
  });

  it("sends prompt mode with the exact length and the instrumental flag", async () => {
    const calls = installFetch(() => audioResponse());
    const generator = new ElevenLabsMusicGenerator({ apiKey: "test-key", modelId: "music_v2" });

    const result = await generator.compose({ prompt: "1950s cartoon orchestra", seconds: 12.5, instrumental: true });

    const body = calls[0]!.body;
    expect(new URL(calls[0]!.url).searchParams.has("output_format")).toBe(false);
    expect(body["model_id"]).toBe("music_v2");
    expect(body["prompt"]).toBe("1950s cartoon orchestra");
    expect(body["music_length_ms"]).toBe(12_500);
    expect(body["force_instrumental"]).toBe(true);
    expect("composition_plan" in body).toBe(false);
    expect("seed" in body).toBe(false);
    expect(result.lengthMs).toBe(12_500);
    expect(result.songId).toBeNull();
  });

  it("refuses an unbuildable request before any network call", async () => {
    const calls = installFetch(() => audioResponse());
    const generator = new ElevenLabsMusicGenerator({ apiKey: "test-key" });

    const tooShortSection = await rejectionOf(() =>
      generator.composePlan({
        sections: [{ name: "Sting", durationMs: 2_999, positiveStyles: ["sting"] }],
        instrumental: true,
      })
    );
    expect(tooShortSection.status).toBe(400);
    expect(tooShortSection.code).toBe("section_duration_out_of_range");

    const lyrics = await rejectionOf(() =>
      generator.composePlan({
        sections: [{ name: "Verse", durationMs: 5_000, positiveStyles: ["folk"], lines: ["la la la"] }],
        instrumental: true,
      })
    );
    expect(lyrics.code).toBe("lyrics_in_instrumental_plan");

    const tooMany = await rejectionOf(() =>
      generator.composePlan({
        sections: Array.from({ length: 31 }, (_, i) => ({ name: `S${i}`, durationMs: 3_000, positiveStyles: ["x"] })),
        instrumental: true,
      })
    );
    expect(tooMany.code).toBe("section_count_out_of_range");

    const shortPrompt = await rejectionOf(() =>
      generator.compose({ prompt: "sting", seconds: 2.9, instrumental: true })
    );
    expect(shortPrompt.code).toBe("length_out_of_range");

    const v1Plan = await rejectionOf(() =>
      new ElevenLabsMusicGenerator({ apiKey: "test-key", modelId: "music_v1" }).composePlan({
        sections: SECTIONS,
        instrumental: true,
      })
    );
    expect(v1Plan.code).toBe("plan_model_unsupported");

    expect(calls).toHaveLength(0);
  });

  it("refuses without an API key and without a request", async () => {
    const calls = installFetch(() => audioResponse());
    const err = await rejectionOf(() =>
      new ElevenLabsMusicGenerator({ apiKey: "" }).compose({ prompt: "x", seconds: 10, instrumental: true })
    );
    expect(err.status).toBe(401);
    expect(err).toBeInstanceOf(ElevenLabsError);
    expect(calls).toHaveLength(0);
  });

  it("types account, plan and validation refusals with their status, code and suggestion", async () => {
    const generator = new ElevenLabsMusicGenerator({ apiKey: "test-key" });

    installFetch(() => jsonResponse(402, { detail: { status: "payment_required", message: "upgrade" } }));
    const payment = await rejectionOf(() => generator.composePlan({ sections: SECTIONS, instrumental: true }));
    expect(payment.status).toBe(402);
    expect(payment.code).toBe("payment_required");
    expect(payment.suggestion).toBeNull();

    const suggested = { chunks: [{ text: "[Intro]", duration_ms: 3_000 }] };
    installFetch(() =>
      jsonResponse(400, {
        detail: { status: "bad_composition_plan", message: "copyrighted", data: { composition_plan_suggestion: suggested } },
      })
    );
    const badPlan = await rejectionOf(() => generator.composePlan({ sections: SECTIONS, instrumental: true }));
    expect(badPlan.status).toBe(400);
    expect(badPlan.code).toBe("bad_composition_plan");
    expect(badPlan.suggestion).toEqual(suggested);

    installFetch(() =>
      jsonResponse(422, { detail: [{ loc: ["body", "music_length_ms"], msg: "too small", type: "greater_than_equal" }] })
    );
    const invalid = await rejectionOf(() => generator.compose({ prompt: "x", seconds: 10, instrumental: true }));
    expect(invalid.status).toBe(422);
    expect(invalid.code).toBe("validation_error");

    installFetch(() => new Response("upstream down", { status: 503 }));
    const unavailable = await rejectionOf(() => generator.compose({ prompt: "x", seconds: 10, instrumental: true }));
    expect(unavailable.status).toBe(503);
    expect(unavailable.code).toBe("503");
    expect(unavailable.responseBody).toBe("upstream down");

    installFetch(() => new Response(new Uint8Array(0), { status: 200, headers: { "content-type": "audio/mpeg" } }));
    const empty = await rejectionOf(() => generator.compose({ prompt: "x", seconds: 10, instrumental: true }));
    expect(empty.code).toBe("empty_audio");
  });
});
