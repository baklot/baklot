import { afterEach, describe, expect, it } from "bun:test";
import { ElevenLabsError, ElevenLabsSpeechGenerator } from "../src/elevenlabs.ts";

const originalFetch = globalThis.fetch;

function captureBodies(): Record<string, unknown>[] {
  const bodies: Record<string, unknown>[] = [];
  const fn = async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const parsed: unknown = JSON.parse(String(init?.body ?? "{}"));
    bodies.push(parsed !== null && typeof parsed === "object" ? Object.fromEntries(Object.entries(parsed)) : {});
    return new Response(new Uint8Array([0xff, 0xfb]), {
      status: 200,
      headers: { "content-type": "audio/mpeg", "character-cost": "40" },
    });
  };
  globalThis.fetch = Object.assign(fn, { preconnect: () => {} });
  return bodies;
}

describe("ElevenLabsSpeechGenerator", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("throws ElevenLabsError when API key is missing", async () => {
    let fetchCalled = false;
    globalThis.fetch = Object.assign(
      async () => {
        fetchCalled = true;
        throw new Error("fetch should not be called when API key is missing");
      },
      { preconnect: () => {} }
    );

    const generator = new ElevenLabsSpeechGenerator({ apiKey: "" });
    try {
      await generator.synthesize({
        text: "Test without key",
        voiceId: "voice-1",
        settings: {},
      });
      expect().fail("Expected ElevenLabsError but succeeded");
    } catch (err) {
      expect(err).toBeInstanceOf(ElevenLabsError);
      expect((err as ElevenLabsError).status).toBe(401);
    }
    expect(fetchCalled).toBe(false);
  });

  it("throws ElevenLabsError when voiceId is missing", async () => {
    let fetchCalled = false;
    globalThis.fetch = Object.assign(
      async () => {
        fetchCalled = true;
        throw new Error("fetch should not be called when voiceId is missing");
      },
      { preconnect: () => {} }
    );

    const generator = new ElevenLabsSpeechGenerator({ apiKey: "test-token" });
    try {
      await generator.synthesize({
        text: "Test without voice",
        voiceId: "",
        settings: {},
      });
      expect().fail("Expected ElevenLabsError but succeeded");
    } catch (err) {
      expect(err).toBeInstanceOf(ElevenLabsError);
      expect((err as ElevenLabsError).status).toBe(400);
    }
    expect(fetchCalled).toBe(false);
  });

  it("forwards pace and seed only when the caller sets them", async () => {
    const bodies = captureBodies();
    const generator = new ElevenLabsSpeechGenerator({ apiKey: "test-key" });

    await generator.synthesize({ text: "Shh!", voiceId: "voice-1", settings: { speed: 0.9, seed: 1234, stability: 0 } });
    await generator.synthesize({ text: "Shh!", voiceId: "voice-1", settings: {} });

    const withPace = bodies[0]!;
    expect(withPace["seed"]).toBe(1234);
    expect(withPace["voice_settings"]).toMatchObject({ speed: 0.9, stability: 0 });

    const defaults = bodies[1]!;
    expect("seed" in defaults).toBe(false);
    const voiceSettings = defaults["voice_settings"];
    expect(voiceSettings !== null && typeof voiceSettings === "object" && "speed" in voiceSettings).toBe(false);
    expect(defaults["model_id"]).toBe("eleven_v3");
  });
});
