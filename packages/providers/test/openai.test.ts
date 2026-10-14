import { afterEach, describe, expect, it } from "bun:test";
import {
  OPENAI_SPEECH_CAPABILITIES,
  OPENAI_SPEECH_DESCRIPTOR,
  OPENAI_TTS_FORMATS,
  OPENAI_TTS_MODELS,
  OPENAI_TTS_VOICES,
  OpenAISpeechError,
  OpenAISpeechGenerator,
  openAISpeechCostCents,
} from "../src/openai.ts";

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
    let parsed: Record<string, unknown> = {};
    if (init?.body) {
      try {
        parsed = JSON.parse(String(init.body));
      } catch {
        parsed = {};
      }
    }
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    calls.push({
      url: String(input),
      method: init?.method,
      headers,
      body: parsed,
    });
    return respond();
  };
  globalThis.fetch = Object.assign(fn, { preconnect: () => {} });
  return calls;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("OpenAI Speech Provider", () => {
  describe("Descriptor and Capabilities", () => {
    it("declares honest descriptor matching ports and registry contract", () => {
      expect(OPENAI_SPEECH_DESCRIPTOR.id).toBe("openai");
      expect(OPENAI_SPEECH_DESCRIPTOR.capability).toBe("speech");
      expect(OPENAI_SPEECH_DESCRIPTOR.models).toContain("openai");
      expect(OPENAI_SPEECH_DESCRIPTOR.models).toContain("tts-1");
      expect(OPENAI_SPEECH_DESCRIPTOR.models).toContain("tts-1-hd");
      expect(OPENAI_SPEECH_DESCRIPTOR.credential).toEqual({
        envVar: "OPENAI_API_KEY",
        required: true,
      });
    });

    it("declares honest capability envelope without timing or word boundaries", () => {
      expect(OPENAI_SPEECH_CAPABILITIES.wordBoundaries).toBe(false);
      expect(OPENAI_SPEECH_CAPABILITIES.timestamps).toBe(false);
      expect(OPENAI_SPEECH_CAPABILITIES.phonemes).toBe(false);
      expect(OPENAI_SPEECH_CAPABILITIES.voices).toEqual(OPENAI_TTS_VOICES);
      expect(OPENAI_SPEECH_CAPABILITIES.formats).toEqual(OPENAI_TTS_FORMATS);
      expect(OPENAI_SPEECH_CAPABILITIES.sampleRates.mp3).toBe(24000);
      expect(OPENAI_SPEECH_CAPABILITIES.sampleRates.opus).toBe(48000);
      expect(OPENAI_SPEECH_CAPABILITIES.speedLimits.min).toBe(0.25);
      expect(OPENAI_SPEECH_CAPABILITIES.speedLimits.max).toBe(4.0);
    });

    it("calculates cost accurately per model and character length", () => {
      // tts-1 is $0.015 per 1,000 characters = 1.5 cents per 1,000 chars
      expect(openAISpeechCostCents(1000, "tts-1")).toBe(1.5);
      expect(openAISpeechCostCents(500, "tts-1")).toBe(0.75);

      // tts-1-hd is $0.030 per 1,000 characters = 3.0 cents per 1,000 chars
      expect(openAISpeechCostCents(1000, "tts-1-hd")).toBe(3.0);
      expect(openAISpeechCostCents(2000, "tts-1-hd")).toBe(6.0);
    });
  });

  describe("Synthesis and Refusals", () => {
    it("synthesizes audio with default voice and format", async () => {
      const mockAudio = new Uint8Array([0xff, 0xfb, 0x90, 0x64]);
      const calls = installFetch(() => new Response(mockAudio, {
        status: 200,
        headers: { "Content-Type": "audio/mpeg" },
      }));

      const generator = new OpenAISpeechGenerator({ apiKey: "test-openai-key" });
      const result = await generator.synthesize({
        text: "Hello from backlot narration engine.",
        voiceId: "alloy",
        settings: {
          modelId: "tts-1-hd",
        },
      });

      expect(calls.length).toBe(1);
      const call = calls[0]!;
      expect(call.url).toBe("https://api.openai.com/v1/audio/speech");
      expect(call.headers["authorization"]).toBe("Bearer test-openai-key");
      expect(call.body["model"]).toBe("tts-1-hd");
      expect(call.body["input"]).toBe("Hello from backlot narration engine.");
      expect(call.body["voice"]).toBe("alloy");
      expect(call.body["response_format"]).toBe("mp3");
      expect(call.body["speed"]).toBe(1.0);

      expect(result.bytes).toEqual(mockAudio);
      expect(result.mediaType).toBe("audio/mpeg");
      expect(result.costCents).toBeGreaterThan(0);
    });

    it("respects custom format, voice, and speed settings", async () => {
      const mockAudio = new Uint8Array([0x4f, 0x67, 0x67, 0x53]); // OggS
      const calls = installFetch(() => new Response(mockAudio, {
        status: 200,
        headers: { "Content-Type": "audio/opus" },
      }));

      const generator = new OpenAISpeechGenerator({ apiKey: "test-openai-key" });
      const result = await generator.synthesize({
        text: "Fast narration test.",
        voiceId: "nova",
        settings: {
          modelId: "tts-1",
          response_format: "opus",
          speed: 1.25,
        },
      });

      expect(calls.length).toBe(1);
      const call = calls[0]!;
      expect(call.body["model"]).toBe("tts-1");
      expect(call.body["voice"]).toBe("nova");
      expect(call.body["response_format"]).toBe("opus");
      expect(call.body["speed"]).toBe(1.25);
      expect(result.mediaType).toBe("audio/opus");
    });

    it("refuses empty text before sending any request", async () => {
      const calls = installFetch(() => new Response("ok"));
      const generator = new OpenAISpeechGenerator({ apiKey: "test-key" });

      try {
        await generator.synthesize({
          text: "   ",
          voiceId: "alloy",
          settings: {},
        });
        expect().fail("Expected empty text refusal");
      } catch (err) {
        expect(err).toBeInstanceOf(OpenAISpeechError);
        const speechErr = err as OpenAISpeechError;
        expect(speechErr.status).toBe(400);
        expect(speechErr.code).toBe("EMPTY_TEXT");
      }
      expect(calls.length).toBe(0);
    });

    it("refuses timing and word boundary requests honestly", async () => {
      const calls = installFetch(() => new Response("ok"));
      const generator = new OpenAISpeechGenerator({ apiKey: "test-key" });

      const refusalKeys = ["requireTimestamps", "timestamps", "wordBoundaries", "alignment", "phonemes"];
      for (const key of refusalKeys) {
        try {
          await generator.synthesize({
            text: "Testing unsupported timing request.",
            voiceId: "alloy",
            settings: {
              [key]: true,
            },
          });
          expect().fail(`Expected TIMING_UNSUPPORTED refusal for ${key}`);
        } catch (err) {
          expect(err).toBeInstanceOf(OpenAISpeechError);
          const speechErr = err as OpenAISpeechError;
          expect(speechErr.status).toBe(400);
          expect(speechErr.code).toBe("TIMING_UNSUPPORTED");
          expect(speechErr.message).toContain("word boundaries");
        }
      }
      expect(calls.length).toBe(0);
    });

    it("refuses invalid voice names", async () => {
      const calls = installFetch(() => new Response("ok"));
      const generator = new OpenAISpeechGenerator({ apiKey: "test-key" });

      try {
        await generator.synthesize({
          text: "Valid text.",
          voiceId: "unsupported-synthetic-voice",
          settings: {},
        });
        expect().fail("Expected INVALID_VOICE refusal");
      } catch (err) {
        expect(err).toBeInstanceOf(OpenAISpeechError);
        const speechErr = err as OpenAISpeechError;
        expect(speechErr.status).toBe(400);
        expect(speechErr.code).toBe("INVALID_VOICE");
      }
      expect(calls.length).toBe(0);
    });

    it("refuses invalid formats", async () => {
      const calls = installFetch(() => new Response("ok"));
      const generator = new OpenAISpeechGenerator({ apiKey: "test-key" });

      try {
        await generator.synthesize({
          text: "Valid text.",
          voiceId: "alloy",
          settings: {
            format: "unsupported-audio-codec",
          },
        });
        expect().fail("Expected INVALID_FORMAT refusal");
      } catch (err) {
        expect(err).toBeInstanceOf(OpenAISpeechError);
        const speechErr = err as OpenAISpeechError;
        expect(speechErr.status).toBe(400);
        expect(speechErr.code).toBe("INVALID_FORMAT");
      }
      expect(calls.length).toBe(0);
    });

    it("refuses out-of-range speed settings", async () => {
      const calls = installFetch(() => new Response("ok"));
      const generator = new OpenAISpeechGenerator({ apiKey: "test-key" });

      try {
        await generator.synthesize({
          text: "Valid text.",
          voiceId: "alloy",
          settings: {
            speed: 5.0, // max is 4.0
          },
        });
        expect().fail("Expected INVALID_SPEED refusal");
      } catch (err) {
        expect(err).toBeInstanceOf(OpenAISpeechError);
        const speechErr = err as OpenAISpeechError;
        expect(speechErr.status).toBe(400);
        expect(speechErr.code).toBe("INVALID_SPEED");
      }
      expect(calls.length).toBe(0);
    });

    it("handles API error responses and parses error details", async () => {
      installFetch(() => new Response(JSON.stringify({
        error: {
          message: "You have no credits remaining.",
          type: "insufficient_quota",
          code: "credit_balance_exhausted",
        },
      }), {
        status: 429,
        headers: { "Content-Type": "application/json" },
      }));

      const generator = new OpenAISpeechGenerator({ apiKey: "test-key" });
      try {
        await generator.synthesize({
          text: "Narration line.",
          voiceId: "alloy",
          settings: {},
        });
        expect().fail("Expected 429 error");
      } catch (err) {
        expect(err).toBeInstanceOf(OpenAISpeechError);
        const speechErr = err as OpenAISpeechError;
        expect(speechErr.status).toBe(429);
        expect(speechErr.code).toBe("credit_balance_exhausted");
        expect(speechErr.message).toContain("You have no credits remaining");
      }
    });

    it("throws MISSING_API_KEY when key is absent", async () => {
      const generator = new OpenAISpeechGenerator({ apiKey: "" });
      try {
        await generator.synthesize({
          text: "Narration line.",
          voiceId: "alloy",
          settings: {},
        });
        expect().fail("Expected MISSING_API_KEY");
      } catch (err) {
        expect(err).toBeInstanceOf(OpenAISpeechError);
        const speechErr = err as OpenAISpeechError;
        expect(speechErr.status).toBe(401);
        expect(speechErr.code).toBe("MISSING_API_KEY");
      }
    });
  });
});
