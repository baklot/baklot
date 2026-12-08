import { describe, expect, it } from "bun:test";
import {
  createDefaultRegistry,
  ModelUnavailableError,
  ProviderRegistry,
} from "../src/registry.ts";
import { FixtureVideoGenerator } from "../src/fixture.ts";
import { ATLAS_KLING_IMAGE, ATLAS_KLING_TEXT, ATLAS_VIDEO_DESCRIPTOR } from "../src/atlas-video.ts";

describe("ProviderRegistry", () => {
  it("creates default registry with explicit routes for all supported models", () => {
    const registry = createDefaultRegistry();

    expect(registry.getProvider("atlas-video")).toEqual(ATLAS_VIDEO_DESCRIPTOR);
    expect(registry.getProviderForModel(ATLAS_KLING_TEXT)?.id).toBe("atlas-video");
    expect(registry.getProviderForModel(ATLAS_KLING_IMAGE)?.modelCapabilities?.[ATLAS_KLING_IMAGE]?.elementBinding).toBe(true);
    // Descriptor lookup does not pretend that the numeric-cost legacy route is usable.
    expect(registry.hasVideoModel(ATLAS_KLING_TEXT)).toBe(false);
    expect(() => registry.getVideoGenerator(ATLAS_KLING_TEXT)).toThrow(ModelUnavailableError);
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
    expect(registry.hasVideoModel("veo-2.0-generate-001")).toBe(true);
    expect(registry.hasVideoModel("veo-3.0-generate-preview")).toBe(true);
    expect(registry.hasVideoModel("kling-3.0/video")).toBe(false);
    expect(registry.hasVideoModel("fal-ai/ltx-video")).toBe(true);
    expect(registry.hasVideoModel("fal-ai/luma-dream-machine/image-to-video")).toBe(true);
    expect(registry.hasVideoModel("fal-ai/fast-svd/text-to-video")).toBe(true);
    expect(registry.hasVideoModel("minimax/video-01")).toBe(true);
    expect(registry.hasVideoModel("luma/ray-2-720p")).toBe(true);
    expect(registry.hasVideoModel("lightricks/ltx-video")).toBe(true);
    expect(registry.hasVideoModel("luma/dream-machine")).toBe(true);
    expect(registry.hasVideoModel("video-01")).toBe(true);
    expect(registry.hasVideoModel("gen3a_turbo")).toBe(true);
    // Speech models
    expect(registry.hasSpeechModel("fixture-speech")).toBe(true);
    expect(registry.hasSpeechModel("elevenlabs")).toBe(true);
    expect(registry.hasSpeechModel("eleven_turbo_v2_5")).toBe(true);
    expect(registry.hasSpeechModel("eleven_multilingual_v2")).toBe(true);
    expect(registry.hasSpeechModel("openai")).toBe(true);
    expect(registry.hasSpeechModel("tts-1")).toBe(true);
    expect(registry.hasSpeechModel("tts-1-hd")).toBe(true);
    expect(registry.hasSpeechModel("replicate-speech")).toBe(true);
    expect(registry.hasSpeechModel("kokoro-82m")).toBe(true);
    expect(registry.hasSpeechModel("jaaari/kokoro-82m")).toBe(true);

    // Music models
    expect(registry.hasMusicModel("fixture-music")).toBe(true);
    expect(registry.hasMusicModel("suno/v6")).toBe(true);
    expect(registry.hasMusicModel("suno/v6_mini")).toBe(true);
    expect(registry.hasMusicModel("suno/v6_wild")).toBe(true);
    expect(registry.hasMusicModel("suno/v4")).toBe(false);
    expect(registry.hasMusicModel("suno/v5")).toBe(false);
    expect(registry.hasMusicModel("suno/v5_5")).toBe(false);
    expect(registry.hasMusicModel("elevenlabs-music")).toBe(true);
    expect(registry.hasMusicModel("music_v1")).toBe(true);
    expect(registry.hasMusicModel("music_v2")).toBe(true);
    expect(registry.hasMusicModel("music_v2_5")).toBe(true);
    expect(registry.hasMusicModel("replicate-music")).toBe(true);
    expect(registry.hasMusicModel("musicgen")).toBe(true);
    expect(registry.hasMusicModel("meta/musicgen")).toBe(true);

    // Review models
    // The synthetic pack has no TwelveLabs policy, so it must not advertise that route.
    expect(registry.hasReviewModel("twelvelabs-pegasus")).toBe(false);
    expect(registry.hasReviewModel("pegasus-1.5")).toBe(false);
    expect(() => registry.getReviewGate("twelvelabs-pegasus")).toThrow(ModelUnavailableError);
    expect(registry.hasReviewModel("gemini-2.5-flash")).toBe(true);
    expect(registry.hasReviewModel("gemini-1.5-pro")).toBe(true);
    expect(registry.hasReviewModel("fixture-review")).toBe(true);
    // Resolves generators
    const fixtureVid = registry.getVideoGenerator("fixture-video");
    expect(fixtureVid.id).toBe("fixture-video");

    const kieVid = registry.getVideoGenerator("wan/2-5-text-to-video");
    expect(kieVid.id).toBe("kie-video");

    const pexelsVid = registry.getVideoGenerator("pexels/stock");
    expect(pexelsVid.id).toBe("pexels-stock");

    const elSpeech = registry.getSpeechGenerator("eleven_turbo_v2_5");
    expect(elSpeech.id).toBe("elevenlabs");

    const openAiSpeech = registry.getSpeechGenerator("tts-1-hd");
    expect(openAiSpeech.id).toBe("openai");

    const repSpeech = registry.getSpeechGenerator("kokoro-82m");
    expect(repSpeech.id).toBe("replicate-speech");

    const elMusic = registry.getMusicGenerator("music_v2_5");
    expect(elMusic.id).toBe("elevenlabs-music");

    const repMusic = registry.getMusicGenerator("meta/musicgen");
    expect(repMusic.id).toBe("replicate-music");

    const kieMusic = registry.getMusicGenerator("suno/v6");
    expect(kieMusic.id).toBe("kie-music");

    const geminiVid = registry.getVideoGenerator("veo-2.0-generate-001");
    expect(geminiVid.id).toBe("gemini-video");

    const falVid = registry.getVideoGenerator("fal-ai/ltx-video");
    expect(falVid.id).toBe("fal-video");

    const repVid = registry.getVideoGenerator("minimax/video-01");
    expect(repVid.id).toBe("replicate-video");

    const lumaVid = registry.getVideoGenerator("luma/dream-machine");
    expect(lumaVid.id).toBe("luma-video");

    const minimaxVid = registry.getVideoGenerator("video-01");
    expect(minimaxVid.id).toBe("minimax-video");

    const runwayVid = registry.getVideoGenerator("gen3a_turbo");
    expect(runwayVid.id).toBe("runway-video");

    const defaultReview = registry.getReviewGate();
    expect(defaultReview.id).toBe("fixture-review");

    const geminiReview = registry.getReviewGate("gemini-2.5-flash");
    expect(geminiReview.id).toBe("gemini-review");

    const fixtureReview = registry.getReviewGate("fixture-review");
    expect(fixtureReview.id).toBe("fixture-review");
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

  it("throws typed ModelUnavailableError on missing review model", () => {
    const registry = createDefaultRegistry();
    const missingReview = "unsupported-vision-reviewer";

    expect(registry.hasReviewModel(missingReview)).toBe(false);

    try {
      registry.getReviewGate(missingReview);
      expect().fail("Expected ModelUnavailableError but call succeeded");
    } catch (err) {
      expect(err).toBeInstanceOf(ModelUnavailableError);
      const mErr = err as ModelUnavailableError;
      expect(mErr.code).toBe("MODEL_UNAVAILABLE");
      expect(mErr.capability).toBe("review");
      expect(mErr.model).toBe(missingReview);
      expect(mErr.message).toContain("Implicit vendor fallback is prohibited");
    }
  });

  it("lists providers and looks up descriptors without naming vendors in types", () => {
    const registry = createDefaultRegistry();

    const allProviders = registry.listProviders();
    expect(allProviders.length).toBeGreaterThanOrEqual(7);

    const videoProviders = registry.listProviders("video");
    expect(videoProviders.map((p) => p.id)).toContain("gemini-video");
    expect(videoProviders.map((p) => p.id)).toContain("kie-video");
    expect(videoProviders.map((p) => p.id)).toContain("pexels-stock");
    expect(videoProviders.map((p) => p.id)).toContain("fixture-video");
    expect(videoProviders.map((p) => p.id)).toContain("fal-video");
    expect(videoProviders.map((p) => p.id)).toContain("replicate-video");
    expect(videoProviders.map((p) => p.id)).toContain("luma-video");
    expect(videoProviders.map((p) => p.id)).toContain("minimax-video");
    expect(videoProviders.map((p) => p.id)).toContain("runway-video");

    const reviewProviders = registry.listProviders("review");
    expect(reviewProviders.map((p) => p.id)).not.toContain("twelvelabs-pegasus");
    expect(reviewProviders.map((p) => p.id)).toContain("gemini-review");
    expect(reviewProviders.map((p) => p.id)).toContain("fixture-review");

    // Descriptor lookups
    const geminiDesc = registry.getProvider("gemini-video");
    expect(geminiDesc?.credential).toEqual({ envVar: "GEMINI_API_KEY", required: true });
    expect(geminiDesc?.capabilities?.endFrameConditioning).toBe(false);

    const modelProvider = registry.getProviderForModel("veo-3.0-generate-preview");
    expect(modelProvider?.id).toBe("gemini-video");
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
