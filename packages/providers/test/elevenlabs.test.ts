import { afterEach, describe, expect, it } from "bun:test";
import { ElevenLabsError, ElevenLabsSpeechGenerator } from "../src/elevenlabs.ts";
import type { HostedProviderOperation } from "../src/kie.ts";
import { grantTestSpend, withSpendGrant } from "../../core/src/spend-authority.ts";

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
  it("prepares credential-free speech transport and dispatches exact prepared bytes", async () => {
    const preparer = new ElevenLabsSpeechGenerator({ credentialMode: "prepare", apiKey: "ignored" });
    const prepared = preparer.prepare({ text: "A line of dialogue", voiceId: "voice", settings: {} });
    expect(Object.isFrozen(prepared)).toBe(true);
    await expect(preparer.synthesizePrepared(prepared)).rejects.toThrow("ELEVENLABS_API_KEY");
    let sent: { url: string; method: string | undefined; body: BodyInit | null | undefined } | undefined;
    globalThis.fetch = Object.assign(async (url: RequestInfo | URL, init?: RequestInit) => {
      sent = { url: String(url), method: init?.method, body: init?.body };
      return new Response(new Uint8Array([1, 2]), { headers: { "content-type": "audio/mpeg" } });
    }, { preconnect: () => { } });
    const operation: HostedProviderOperation = {
      accountId: "account", operationId: "speech-op", credentialRevision: 1,
      async execute(_request, dispatch) { return (await dispatch()).value; },
    };
    const client = new ElevenLabsSpeechGenerator({ credentialMode: "hosted", apiKey: "key", operation });
    await withSpendGrant(grantTestSpend(), () => client.synthesizePrepared(prepared));
    expect(sent).toEqual({ url: prepared.url, method: prepared.method, body: prepared.body });
  });



  it("uses account-specific hosted speech credentials and reports lost responses as unknown", async () => {
    const originalKey = process.env.ELEVENLABS_API_KEY;
    const headers: string[] = [];
    const events: string[] = [];
    const operation = (accountId: string): HostedProviderOperation => ({
      accountId, operationId: `speech-${accountId}`, credentialRevision: 1,
      async execute(request, dispatch) {
        events.push(`reserve:${request.accountId}`);
        try {
          const result = await dispatch();
          events.push(`result:${request.accountId}`);
          return result.value;
        } catch (error) {
          events.push(`unknown:${request.accountId}`);
          throw error;
        }
      },
    });
    process.env.ELEVENLABS_API_KEY = "ambient";
    try {
      expect(() => new ElevenLabsSpeechGenerator({ credentialMode: "hosted", operation: operation("missing") })).toThrow();
      globalThis.fetch = Object.assign(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const key = new Headers(init?.headers).get("xi-api-key") ?? "";
        headers.push(key);
        if (key === "lost") throw new Error("connection lost");
        return new Response(new Uint8Array([1]), { headers: { "character-cost": "1", "content-type": "audio/mpeg" } });
      }, { preconnect: () => { } });
      const req = { text: "hello", voiceId: "voice", settings: {} };
      for (const id of ["a", "b"]) {
        await new ElevenLabsSpeechGenerator({ credentialMode: "hosted", apiKey: `key-${id}`, operation: operation(id) }).synthesize(req);
      }
      await expect(new ElevenLabsSpeechGenerator({ credentialMode: "hosted", apiKey: "lost", operation: operation("lost") }).synthesize(req)).rejects.toThrow("connection lost");
      expect(headers).toEqual(["key-a", "key-b", "lost"]);
      expect(events).toEqual(["reserve:a", "result:a", "reserve:b", "result:b", "reserve:lost", "unknown:lost"]);
    } finally {
      if (originalKey === undefined) delete process.env.ELEVENLABS_API_KEY;
      else process.env.ELEVENLABS_API_KEY = originalKey;
    }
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
