import { describe, expect, it } from "bun:test";
import { ElevenLabsError, ElevenLabsSpeechGenerator } from "../src/elevenlabs.ts";

describe("ElevenLabsSpeechGenerator", () => {
  it("throws ElevenLabsError when API key is missing", async () => {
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
  });

  it("throws ElevenLabsError when voiceId is missing", async () => {
    const generator = new ElevenLabsSpeechGenerator();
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
  });
});
