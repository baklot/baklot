import { describe, expect, it } from "bun:test";
import {
  AtlasSpeechGenerator,
  type AtlasSpeechRequest,
} from "../src/atlas-speech.ts";
import {
  grantAnimaticNarrationSpend,
  grantTestSpend,
  enterSpendGrant,
  type VerifiedIntentLock,
} from "../../core/src/spend-authority.ts";
import { AtlasError, type FetchFn } from "../src/atlas-client.ts";

const validLock: VerifiedIntentLock = {
  kind: "essay-film",
  productionId: "test-prod",
  relicId: "relic-123",
  version: 1,
  versionDigest: "digest-abc",
  decisionId: "dec-456",
  approver: "jason@example.com",
  verifiedAt: new Date().toISOString(),
};

describe("AtlasSpeechGenerator", () => {
  it("sends exact body, carries atlas.audio on quote and poll, and downloads only outputs[0]", async () => {
    const fetchedUrls: string[] = [];
    let calculateBody: unknown = null;
    let submitBody: unknown = null;

    const fakeFetch: FetchFn = async (input, init) => {
      const url = String(input);
      fetchedUrls.push(url);

      if (url.includes("/api/v1/model/calculate")) {
        calculateBody = JSON.parse(String(init?.body));
        return new Response(
          JSON.stringify({
            code: 200,
            msg: "succeed",
            data: { price: "0.005", estimated_cost_cents: 0.5 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.includes("/api/v1/model/generateAudio")) {
        submitBody = JSON.parse(String(init?.body));
        return new Response(
          JSON.stringify({
            code: 200,
            data: { id: "pred-speech-123" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.includes("/api/v1/model/prediction/")) {
        return new Response(
          JSON.stringify({
            code: 200,
            data: {
              id: "pred-speech-123",
              status: "completed",
              outputs: [
                "https://cdn.example.com/audio-speech-1.mp3",
                "https://cdn.example.com/audio-speech-2.mp3",
              ],
              price: "0.004",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url === "https://cdn.example.com/audio-speech-1.mp3") {
        return new Response(new Uint8Array([1, 2, 3, 4, 5]), {
          status: 200,
          headers: { "Content-Type": "audio/mpeg" },
        });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const generator = new AtlasSpeechGenerator({
      apiKey: "secret-key",
      pollIntervalMs: 1,
      fetchFn: fakeFetch,
    });

    const request: AtlasSpeechRequest = {
      model: "elevenlabs/v3/text-to-speech",
      text: "We keep getting handed two answers about AI.",
      voice: "cjVigY5qzO86Huf0OWal",
      stability: 0.3,
      applyTextNormalization: "auto",
      idempotencyKey: "idem-speech-1",
    };

    enterSpendGrant(grantAnimaticNarrationSpend(validLock, 100));
    try {
      // 1. Quote
      const quote = await generator.quote(request);
      expect(quote.estimatedCents).toBe(0.5);
      expect(calculateBody).toEqual({
        model: "elevenlabs/v3/text-to-speech",
        text: "We keep getting handed two answers about AI.",
        voice: "cjVigY5qzO86Huf0OWal",
        stability: 0.3,
        apply_text_normalization: "auto",
      });

      // 2. Generate
      const result = await generator.generate(request);
      expect(submitBody).toEqual({
        model: "elevenlabs/v3/text-to-speech",
        text: "We keep getting handed two answers about AI.",
        voice: "cjVigY5qzO86Huf0OWal",
        stability: 0.3,
        apply_text_normalization: "auto",
      });
      expect(result.predictionId).toBe("pred-speech-123");
      expect(result.outputUrl).toBe("https://cdn.example.com/audio-speech-1.mp3");
      expect(result.settledCents).toBe(0.4);
      expect(result.bytes).toEqual(new Uint8Array([1, 2, 3, 4, 5]));
      expect(result.mediaType).toBe("audio/mpeg");

      // Verify that the second output was NOT fetched
      expect(fetchedUrls).not.toContain("https://cdn.example.com/audio-speech-2.mp3");
    } finally {
      enterSpendGrant(grantTestSpend());
    }
  });

  it("validates text length rejecting empty text and text > 5000 characters", async () => {
    const generator = new AtlasSpeechGenerator({ apiKey: "secret-key" });

    // Empty text
    await expect(
      generator.quote({
        model: "elevenlabs/v3/text-to-speech",
        text: "",
        voice: "cjVigY5qzO86Huf0OWal",
        stability: 0.3,
      }),
    ).rejects.toThrow(RangeError);

    // Text > 5000 chars
    const longText = "a".repeat(5001);
    await expect(
      generator.quote({
        model: "elevenlabs/v3/text-to-speech",
        text: longText,
        voice: "cjVigY5qzO86Huf0OWal",
        stability: 0.3,
      }),
    ).rejects.toThrow(/exceeds 5000 characters maximum/);
  });

  it("validates voice and stability ranges", async () => {
    const generator = new AtlasSpeechGenerator({ apiKey: "secret-key" });

    // Empty voice
    await expect(
      generator.quote({
        model: "elevenlabs/v3/text-to-speech",
        text: "test",
        voice: "   ",
        stability: 0.3,
      }),
    ).rejects.toThrow(/voice must be a non-empty string/);

    // Stability < 0
    await expect(
      generator.quote({
        model: "elevenlabs/v3/text-to-speech",
        text: "test",
        voice: "cjVigY5qzO86Huf0OWal",
        stability: -0.1,
      }),
    ).rejects.toThrow(/stability must be a number between 0 and 1/);

    // Stability > 1
    await expect(
      generator.quote({
        model: "elevenlabs/v3/text-to-speech",
        text: "test",
        voice: "cjVigY5qzO86Huf0OWal",
        stability: 1.5,
      }),
    ).rejects.toThrow(/stability must be a number between 0 and 1/);
  });

  it("throws AtlasError when output audio is empty or download fails", async () => {
    const fakeFetch: FetchFn = async (input) => {
      const url = String(input);
      if (url.includes("/api/v1/model/generateAudio")) {
        return new Response(JSON.stringify({ code: 200, data: { id: "pred-err" } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/api/v1/model/prediction/")) {
        return new Response(
          JSON.stringify({
            code: 200,
            data: {
              id: "pred-err",
              status: "completed",
              outputs: ["https://cdn.example.com/audio-empty.mp3"],
              price: "0.01",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("audio-empty.mp3")) {
        return new Response(new Uint8Array([]), {
          status: 200,
          headers: { "Content-Type": "audio/mpeg" },
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    };

    const generator = new AtlasSpeechGenerator({
      apiKey: "secret-key",
      pollIntervalMs: 1,
      fetchFn: fakeFetch,
    });

    enterSpendGrant(grantAnimaticNarrationSpend(validLock, 100));
    try {
      await expect(
        generator.generate({
          model: "elevenlabs/v3/text-to-speech",
          text: "Test line",
          voice: "cjVigY5qzO86Huf0OWal",
          stability: 0.3,
        }),
      ).rejects.toThrow(AtlasError);
    } finally {
      enterSpendGrant(grantTestSpend());
    }
  });
});
