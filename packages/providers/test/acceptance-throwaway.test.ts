import { describe, expect, it } from "bun:test";
import {
  checkShotCapabilities,
  createDefaultRegistry,
  ModelUnavailableError,
  ProviderRegistry,
} from "../src/registry.ts";
import {
  THROWAWAY_PROVIDER_DESCRIPTOR,
  ThrowawayVideoGenerator,
} from "./fixtures/throwaway-provider.ts";

describe("Acceptance: Provider Capability Boundary and Throwaway Provider", () => {
  it("registers a throwaway fourth provider with smallest plausible capability set", () => {
    const registry = createDefaultRegistry();

    // Register throwaway provider
    const generator = new ThrowawayVideoGenerator();
    registry.registerProvider(THROWAWAY_PROVIDER_DESCRIPTOR, generator);

    // Verify lookup by provider ID and model
    const descriptor = registry.getProvider("throwaway-minimal-video");
    expect(descriptor).toBeDefined();
    expect(descriptor?.id).toBe("throwaway-minimal-video");
    expect(descriptor?.capability).toBe("video");
    expect(descriptor?.capabilities?.textToVideo).toBe(true);
    expect(descriptor?.capabilities?.endFrameConditioning).toBeFalsy();
    expect(descriptor?.capabilities?.imageToVideo).toBeFalsy();

    const providerForModel = registry.getProviderForModel("throwaway/minimal-v1");
    expect(providerForModel?.id).toBe("throwaway-minimal-video");

    expect(registry.hasVideoModel("throwaway/minimal-v1")).toBe(true);
    expect(registry.getVideoGenerator("throwaway/minimal-v1")).toBe(generator);
  });

  it("refuses a shot needing end-frame conditioning against throwaway provider", () => {
    const shotWithEndFrame = {
      id: "shot-endframe-01",
      contract: {
        id: "shot-endframe-01",
        targetFrames: 60,
        endFrame: "sha256:endframe1234567890abcdef",
      },
    };

    const issues = checkShotCapabilities(shotWithEndFrame, THROWAWAY_PROVIDER_DESCRIPTOR, 24);
    expect(issues.length).toBeGreaterThan(0);
    expect(issues[0]!.field).toBe("shots[shot-endframe-01].requiredCapabilities");
    expect(issues[0]!.reason).toBe(
      'Shot "shot-endframe-01" requires capability "end-frame-conditioning" which selected provider "throwaway-minimal-video" does not declare'
    );
  });

  it("refuses a shot needing image-to-video against throwaway provider", () => {
    const shotWithImageToVideo = {
      id: "shot-i2v-01",
      contract: {
        id: "shot-i2v-01",
        targetFrames: 60,
        imageToVideo: true,
      },
    };

    const issues = checkShotCapabilities(shotWithImageToVideo, THROWAWAY_PROVIDER_DESCRIPTOR, 24);
    expect(issues.length).toBeGreaterThan(0);
    expect(issues[0]!.field).toBe("shots[shot-i2v-01].requiredCapabilities");
    expect(issues[0]!.reason).toBe(
      'Shot "shot-i2v-01" requires capability "image-to-video" which selected provider "throwaway-minimal-video" does not declare'
    );
  });

  it("accepts a conforming text-to-video shot against throwaway provider", () => {
    const shotTextToVideo = {
      id: "shot-t2v-01",
      contract: {
        id: "shot-t2v-01",
        targetFrames: 60,
        textToVideo: true,
      },
    };

    const issues = checkShotCapabilities(shotTextToVideo, THROWAWAY_PROVIDER_DESCRIPTOR, 24);
    expect(issues).toEqual([]);
  });

  it("proves that ModelUnavailableError is thrown with no implicit fallback for unregistered models", () => {
    const registry = new ProviderRegistry();
    registry.registerProvider(THROWAWAY_PROVIDER_DESCRIPTOR, new ThrowawayVideoGenerator());

    expect(() => registry.getVideoGenerator("nonexistent-video-model")).toThrow(
      ModelUnavailableError
    );
    expect(() => registry.getVideoGenerator("nonexistent-video-model")).toThrow(
      "Model unavailable for capability 'video': 'nonexistent-video-model'. Implicit vendor fallback is prohibited."
    );

    expect(() => registry.getSpeechGenerator("nonexistent-speech-model")).toThrow(
      ModelUnavailableError
    );
    expect(() => registry.getSpeechGenerator("nonexistent-speech-model")).toThrow(
      "Model unavailable for capability 'speech': 'nonexistent-speech-model'. Implicit vendor fallback is prohibited."
    );

    expect(() => registry.getMusicGenerator("nonexistent-music-model")).toThrow(
      ModelUnavailableError
    );
    expect(() => registry.getMusicGenerator("nonexistent-music-model")).toThrow(
      "Model unavailable for capability 'music': 'nonexistent-music-model'. Implicit vendor fallback is prohibited."
    );

    expect(() => registry.getReviewGate("nonexistent-review-model")).toThrow(
      ModelUnavailableError
    );
    expect(() => registry.getReviewGate("nonexistent-review-model")).toThrow(
      "Model unavailable for capability 'review': 'nonexistent-review-model'. Implicit vendor fallback is prohibited."
    );
  });
});
