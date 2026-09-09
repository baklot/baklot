import { describe, expect, it } from "bun:test";
import {
  createDefaultRegistry,
  ModelUnavailableError,
  ProviderRegistry,
} from "../src/registry.ts";
import { FixtureVideoGenerator } from "../src/fixture.ts";

describe("ProviderRegistry", () => {
  it("creates default registry with explicit routes for all supported models", () => {
    const registry = createDefaultRegistry();

    // Video models
    expect(registry.hasVideoModel("fixture-video")).toBe(true);
    expect(registry.hasVideoModel("fixture-video-v1")).toBe(true);
    expect(registry.hasVideoModel("wan/2-5-text-to-video")).toBe(true);
    expect(registry.hasVideoModel("wan/2-7-image-to-video")).toBe(true);
    expect(registry.hasVideoModel("veo3")).toBe(true);
    expect(registry.hasVideoModel("veo3_fast")).toBe(true);
    expect(registry.hasVideoModel("veo3_lite")).toBe(true);
    expect(registry.hasVideoModel("kling/v1-5-text-to-video")).toBe(true);
    expect(registry.hasVideoModel("kling/v2-text-to-video")).toBe(true);
    expect(registry.hasVideoModel("bytedance/seedance-2")).toBe(true);
    expect(registry.hasVideoModel("pexels/stock")).toBe(true);

    // Speech models
    expect(registry.hasSpeechModel("fixture-speech")).toBe(true);
    expect(registry.hasSpeechModel("elevenlabs")).toBe(true);
    expect(registry.hasSpeechModel("eleven_turbo_v2_5")).toBe(true);
    expect(registry.hasSpeechModel("eleven_multilingual_v2")).toBe(true);

    // Music models
    expect(registry.hasMusicModel("fixture-music")).toBe(true);
    expect(registry.hasMusicModel("suno/v4")).toBe(true);
    expect(registry.hasMusicModel("suno/v5")).toBe(true);
    expect(registry.hasMusicModel("suno/v5_5")).toBe(true);

    // Resolves generators
    const fixtureVid = registry.getVideoGenerator("fixture-video");
    expect(fixtureVid.id).toBe("fixture-video");

    const kieVid = registry.getVideoGenerator("wan/2-5-text-to-video");
    expect(kieVid.id).toBe("kie-video");

    const pexelsVid = registry.getVideoGenerator("pexels/stock");
    expect(pexelsVid.id).toBe("pexels-stock");

    const elSpeech = registry.getSpeechGenerator("eleven_turbo_v2_5");
    expect(elSpeech.id).toBe("elevenlabs");

    const kieMusic = registry.getMusicGenerator("suno/v4");
    expect(kieMusic.id).toBe("kie-music");
  });

  it("throws typed ModelUnavailableError on missing video model with no implicit fallback", () => {
    const registry = createDefaultRegistry();
    const missingModel = "nonexistent-future-model";

    expect(registry.hasVideoModel(missingModel)).toBe(false);

    try {
      registry.getVideoGenerator(missingModel);
      expect().fail("Expected ModelUnavailableError but call succeeded");
    } catch (err) {
      expect(err).toBeInstanceOf(ModelUnavailableError);
      const mErr = err as ModelUnavailableError;
      expect(mErr.code).toBe("MODEL_UNAVAILABLE");
      expect(mErr.capability).toBe("video");
      expect(mErr.model).toBe(missingModel);
      expect(mErr.message).toContain("Implicit vendor fallback is prohibited");
    }
  });

  it("throws typed ModelUnavailableError on missing speech model", () => {
    const registry = createDefaultRegistry();
    const missingSpeech = "unsupported-tts-engine";

    expect(registry.hasSpeechModel(missingSpeech)).toBe(false);

    try {
      registry.getSpeechGenerator(missingSpeech);
      expect().fail("Expected ModelUnavailableError but call succeeded");
    } catch (err) {
      expect(err).toBeInstanceOf(ModelUnavailableError);
      const mErr = err as ModelUnavailableError;
      expect(mErr.code).toBe("MODEL_UNAVAILABLE");
      expect(mErr.capability).toBe("speech");
      expect(mErr.model).toBe(missingSpeech);
    }
  });

  it("throws typed ModelUnavailableError on missing music model", () => {
    const registry = createDefaultRegistry();
    const missingMusic = "unsupported-music-model";

    expect(registry.hasMusicModel(missingMusic)).toBe(false);

    try {
      registry.getMusicGenerator(missingMusic);
      expect().fail("Expected ModelUnavailableError but call succeeded");
    } catch (err) {
      expect(err).toBeInstanceOf(ModelUnavailableError);
      const mErr = err as ModelUnavailableError;
      expect(mErr.code).toBe("MODEL_UNAVAILABLE");
      expect(mErr.capability).toBe("music");
      expect(mErr.model).toBe(missingMusic);
    }
  });

  it("supports explicit registration and inspection of custom generators", () => {
    const registry = new ProviderRegistry();
    const customGen = new FixtureVideoGenerator();

    expect(registry.listVideoModels()).toEqual([]);
    registry.registerVideo("custom-experimental", customGen);

    expect(registry.hasVideoModel("custom-experimental")).toBe(true);
    expect(registry.listVideoModels()).toEqual(["custom-experimental"]);
    expect(registry.getVideoGenerator("custom-experimental")).toBe(customGen);
  });
});
