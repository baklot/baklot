import { afterEach, describe, expect, it } from "bun:test";
import { ElevenLabsError } from "../src/elevenlabs.ts";
import {
  ElevenLabsSoundEffectsError,
  ElevenLabsSoundEffectsGenerator,
  elevenLabsSoundEffectMaxCostCents,
  type SoundEffectRequest,
} from "../src/elevenlabs-sound-effects.ts";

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

function audioResponse(headers: Record<string, string> = {}): Response {
  return new Response(new Uint8Array([0xff, 0xfb, 0x90, 0x64, 0x00]), {
    status: 200,
    headers: { "content-type": "audio/mpeg", ...headers },
  });
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

async function rejectionOf(work: () => Promise<unknown>): Promise<ElevenLabsSoundEffectsError> {
  try {
    await work();
  } catch (err) {
    if (err instanceof ElevenLabsSoundEffectsError) return err;
    throw err;
  }
  throw new Error("expected an ElevenLabsSoundEffectsError, but the call resolved");
}

const GULP: SoundEffectRequest = { text: "one wet cartoon swallow", durationSeconds: 0.7, promptInfluence: 0.6, loop: false };

describe("ElevenLabsSoundEffectsGenerator", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("posts every set field to /v1/sound-generation with the output format as a query parameter", async () => {
    const calls = installFetch(() => audioResponse({ "character-cost": "28" }));
    const generator = new ElevenLabsSoundEffectsGenerator({ apiKey: "test-key", outputFormat: "mp3_44100_192" });

    const result = await generator.generate({ text: "a whirlwind spinning in place", durationSeconds: 4, promptInfluence: 0.4, loop: true });

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    const url = new URL(call.url);
    expect(url.origin + url.pathname).toBe("https://api.elevenlabs.io/v1/sound-generation");
    expect(url.searchParams.get("output_format")).toBe("mp3_44100_192");
    expect(call.method).toBe("POST");
    expect(call.headers["xi-api-key"]).toBe("test-key");
    expect(call.headers["content-type"]).toBe("application/json");
    expect(call.body).toEqual({
      text: "a whirlwind spinning in place",
      model_id: "eleven_text_to_sound_v2",
      duration_seconds: 4,
      prompt_influence: 0.4,
      loop: true,
    });

    expect(result.mediaType).toBe("audio/mpeg");
    expect(result.bytes.byteLength).toBe(5);
    expect(result.durationSeconds).toBe(4);
    expect(result.costCents).toBe(elevenLabsSoundEffectMaxCostCents(4));
    expect(result.credits).toBe(28);
  });

  it("leaves unset fields to the API and bounds an unset length at the API maximum", async () => {
    const calls = installFetch(() => audioResponse());
    const generator = new ElevenLabsSoundEffectsGenerator({ apiKey: "test-key" });

    const result = await generator.generate({ text: "a creaking crate door", durationSeconds: null });

    const call = calls[0]!;
    expect(new URL(call.url).searchParams.has("output_format")).toBe(false);
    expect(call.body).toEqual({ text: "a creaking crate door", model_id: "eleven_text_to_sound_v2" });
    expect(result.durationSeconds).toBeNull();
    expect(result.credits).toBeNull();
    expect(result.costCents).toBe(elevenLabsSoundEffectMaxCostCents(30));
    expect(elevenLabsSoundEffectMaxCostCents(null)).toBe(elevenLabsSoundEffectMaxCostCents(30));
  });

  it("refuses an unbuildable request before any network call", async () => {
    const calls = installFetch(() => audioResponse());
    const generator = new ElevenLabsSoundEffectsGenerator({ apiKey: "test-key" });

    const blank = await rejectionOf(() => generator.generate({ ...GULP, text: "  " }));
    expect(blank.status).toBe(400);
    expect(blank.code).toBe("empty_text");

    for (const durationSeconds of [0.49, 30.01, Number.NaN]) {
      const err = await rejectionOf(() => generator.generate({ ...GULP, durationSeconds }));
      expect(err.status).toBe(400);
      expect(err.code).toBe("duration_out_of_range");
    }

    for (const promptInfluence of [-0.1, 1.1]) {
      const err = await rejectionOf(() => generator.generate({ ...GULP, promptInfluence }));
      expect(err.code).toBe("prompt_influence_out_of_range");
    }

    const noKey = await rejectionOf(() => new ElevenLabsSoundEffectsGenerator({ apiKey: "" }).generate(GULP));
    expect(noKey.status).toBe(401);
    expect(noKey.code).toBe("missing_api_key");
    expect(noKey).toBeInstanceOf(ElevenLabsError);

    expect(calls).toHaveLength(0);
  });

  it("accepts both ends of the length range", async () => {
    const calls = installFetch(() => audioResponse());
    const generator = new ElevenLabsSoundEffectsGenerator({ apiKey: "test-key" });

    await generator.generate({ ...GULP, durationSeconds: 0.5 });
    await generator.generate({ ...GULP, durationSeconds: 30 });

    expect(calls.map((c) => c.body["duration_seconds"])).toEqual([0.5, 30]);
  });

  it("types vendor refusals with their status and code", async () => {
    const generator = new ElevenLabsSoundEffectsGenerator({ apiKey: "test-key" });

    installFetch(() => jsonResponse(401, { detail: { status: "invalid_api_key", message: "nope" } }));
    const unauthorised = await rejectionOf(() => generator.generate(GULP));
    expect(unauthorised.status).toBe(401);
    expect(unauthorised.code).toBe("invalid_api_key");

    installFetch(() => jsonResponse(402, { detail: { status: "payment_required", message: "upgrade" } }));
    const payment = await rejectionOf(() => generator.generate(GULP));
    expect(payment.status).toBe(402);
    expect(payment.code).toBe("payment_required");

    installFetch(() => jsonResponse(429, { detail: { status: "too_many_concurrent_requests", message: "slow down" } }));
    const busy = await rejectionOf(() => generator.generate(GULP));
    expect(busy.status).toBe(429);
    expect(busy.code).toBe("too_many_concurrent_requests");

    installFetch(() =>
      jsonResponse(422, { detail: [{ loc: ["body", "duration_seconds"], msg: "too small", type: "greater_than_equal" }] })
    );
    const invalid = await rejectionOf(() => generator.generate(GULP));
    expect(invalid.status).toBe(422);
    expect(invalid.code).toBe("validation_error");

    installFetch(() => new Response("upstream down", { status: 503 }));
    const unavailable = await rejectionOf(() => generator.generate(GULP));
    expect(unavailable.status).toBe(503);
    expect(unavailable.code).toBe("503");
    expect(unavailable.responseBody).toBe("upstream down");
  });

  it("refuses a 200 that carries no audio", async () => {
    const generator = new ElevenLabsSoundEffectsGenerator({ apiKey: "test-key" });

    installFetch(() => jsonResponse(200, { detail: { status: "quota_exceeded", message: "out of credits" } }));
    const json = await rejectionOf(() => generator.generate(GULP));
    expect(json.status).toBe(502);
    expect(json.code).toBe("unexpected_content_type");
    expect(json.responseBody).toContain("quota_exceeded");

    installFetch(() => new Response("<html></html>", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }));
    const page = await rejectionOf(() => generator.generate(GULP));
    expect(page.code).toBe("unexpected_content_type");

    installFetch(() => new Response(new Uint8Array(0), { status: 200, headers: { "content-type": "audio/mpeg" } }));
    const empty = await rejectionOf(() => generator.generate(GULP));
    expect(empty.status).toBe(502);
    expect(empty.code).toBe("empty_audio");
  });
});
