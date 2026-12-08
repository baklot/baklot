import { describe, expect, it } from "bun:test";
import {
  checkShotCapabilities,
  createDefaultRegistry,
  ModelUnavailableError,
} from "../src/registry.ts";

describe("Video Capabilities and Refusals", () => {
  const registry = createDefaultRegistry();

  it("exposes Kling Elements only with a nonblank upload path, without a generic fallback", () => {
    for (const defaults of [{}, { kieUploadPath: "" }, { kieUploadPath: " \t " }]) {
      const unconfigured = createDefaultRegistry(defaults);
      expect(unconfigured.hasVideoModel("kling-3.0/video")).toBe(false);
      expect(unconfigured.listVideoModels()).not.toContain("kling-3.0/video");
      expect(unconfigured.getProviderForModel("kling-3.0/video")).toBeUndefined();
      expect(unconfigured.getProvider("kie-video")?.models).not.toContain("kling-3.0/video");
      expect(() => unconfigured.getVideoGenerator("kling-3.0/video")).toThrow(ModelUnavailableError);
      expect(unconfigured.getVideoGenerator("wan/2-5-text-to-video").id).toBe("kie-video");
    }

    const configured = createDefaultRegistry({ kieUploadPath: "uploads" });
    expect(configured.hasVideoModel("kling-3.0/video")).toBe(true);
    expect(configured.listVideoModels()).toContain("kling-3.0/video");
    expect(configured.getProviderForModel("kling-3.0/video")?.id).toBe("kie-kling-elements");
    expect(configured.getVideoGenerator("kling-3.0/video").id).toBe("kie-kling-elements");
  });

  it("refuses a shot requiring start plus end frame conditioning against a model that does not declare it, refused by name before spend", () => {
    const shotWithEndFrame = {
      id: "shot-endframe-refused",
      contract: {
        id: "shot-endframe-refused",
        model: "fal-ai/ltx-video",
        targetFrames: 96,
        startFrame: "sha256:startframe1234567890abcdef",
        endFrame: "sha256:endframe1234567890abcdef",
      },
    };

    const falProvider = registry.getProviderForModel("fal-ai/ltx-video");
    expect(falProvider).toBeDefined();

    const issues = checkShotCapabilities(shotWithEndFrame, falProvider!, 24);
    expect(issues.length).toBeGreaterThan(0);
    expect(issues[0]!.field).toBe("shots[shot-endframe-refused].requiredCapabilities");
    expect(issues[0]!.reason).toBe(
      'Shot "shot-endframe-refused" requires capability "end-frame-conditioning" which selected provider "fal-video" does not declare'
    );
  });

  it("accepts a shot requiring start plus end frame conditioning against a model that declares it", () => {
    const shotWithEndFrameAccepted = {
      id: "shot-endframe-accepted",
      contract: {
        id: "shot-endframe-accepted",
        model: "fal-ai/luma-dream-machine/image-to-video",
        targetFrames: 120,
        startFrame: "sha256:startframe1234567890abcdef",
        endFrame: "sha256:endframe1234567890abcdef",
      },
    };

    const falProvider = registry.getProviderForModel("fal-ai/luma-dream-machine/image-to-video");
    expect(falProvider).toBeDefined();

    const issues = checkShotCapabilities(shotWithEndFrameAccepted, falProvider!, 24);
    expect(issues).toEqual([]);
  });

  it("refuses end frame conditioning against Replicate minimax/video-01 but accepts on luma/ray-2-720p", () => {
    const repShot = {
      id: "shot-rep-endframe",
      contract: {
        id: "shot-rep-endframe",
        model: "minimax/video-01",
        targetFrames: 144,
        startFrame: "sha256:start123",
        endFrame: "sha256:end456",
      },
    };

    const repProvider = registry.getProviderForModel("minimax/video-01");
    expect(repProvider).toBeDefined();

    const issuesMinimax = checkShotCapabilities(repShot, repProvider!, 24);
    expect(issuesMinimax.length).toBeGreaterThan(0);
    expect(issuesMinimax[0]!.field).toBe("shots[shot-rep-endframe].requiredCapabilities");
    expect(issuesMinimax[0]!.reason).toBe(
      'Shot "shot-rep-endframe" requires capability "end-frame-conditioning" which selected provider "replicate-video" does not declare'
    );

    const lumaShot = {
      ...repShot,
      contract: {
        ...repShot.contract,
        model: "luma/ray-2-720p",
      },
    };
    const issuesLuma = checkShotCapabilities(lumaShot, repProvider!, 24);
    expect(issuesLuma).toEqual([]);
  });

  it("refuses image-to-video on KIE wan/2-5-text-to-video and accepts on wan/2-7-image-to-video", () => {
    const kieI2VShot = {
      id: "shot-kie-i2v",
      contract: {
        id: "shot-kie-i2v",
        model: "wan/2-5-text-to-video",
        targetFrames: 120,
        imageToVideo: true,
      },
    };

    const kieProvider = registry.getProviderForModel("wan/2-5-text-to-video");
    expect(kieProvider).toBeDefined();

    const issuesT2V = checkShotCapabilities(kieI2VShot, kieProvider!, 24);
    expect(issuesT2V.length).toBeGreaterThan(0);
    expect(issuesT2V[0]!.field).toBe("shots[shot-kie-i2v].requiredCapabilities");
    expect(issuesT2V[0]!.reason).toBe(
      'Shot "shot-kie-i2v" requires capability "image-to-video" which selected provider "kie-video" does not declare'
    );

    const kieAcceptShot = {
      ...kieI2VShot,
      contract: {
        ...kieI2VShot.contract,
        model: "wan/2-7-image-to-video",
      },
    };
    const issuesI2V = checkShotCapabilities(kieAcceptShot, kieProvider!, 24);
    expect(issuesI2V).toEqual([]);
  });

  it("raises ModelUnavailableError for an unregistered model with no implicit fallback", () => {
    const unregistered = "completely-unknown-video-vendor/v99";
    expect(registry.hasVideoModel(unregistered)).toBe(false);

    expect(() => registry.getVideoGenerator(unregistered)).toThrow(ModelUnavailableError);
    try {
      registry.getVideoGenerator(unregistered);
      expect().fail("Expected ModelUnavailableError");
    } catch (err) {
      expect(err).toBeInstanceOf(ModelUnavailableError);
      const mErr = err as ModelUnavailableError;
      expect(mErr.code).toBe("MODEL_UNAVAILABLE");
      expect(mErr.capability).toBe("video");
      expect(mErr.model).toBe(unregistered);
      expect(mErr.message).toContain("Implicit vendor fallback is prohibited");
    }
  });

  it("refuses duration exceeding model maximum duration", () => {
    const longShot = {
      id: "shot-too-long",
      contract: {
        id: "shot-too-long",
        model: "fal-ai/ltx-video",
        targetFrames: 240, // 10s at 24fps, max for ltx-video is 5s
      },
    };

    const falProvider = registry.getProviderForModel("fal-ai/ltx-video")!;
    const issues = checkShotCapabilities(longShot, falProvider, 24);
    expect(issues.length).toBeGreaterThan(0);
    expect(issues[0]!.field).toBe("shots[shot-too-long].targetFrames");
    expect(issues[0]!.reason).toContain("exceeds maximum duration 5s");
  });

  it("refuses resolution exceeding model maximum width/height", () => {
    const wideShot = {
      id: "shot-too-wide",
      contract: {
        id: "shot-too-wide",
        model: "fal-ai/fast-svd/text-to-video",
        width: 1920, // max is 1024
        height: 1080,
      },
    };

    const falProvider = registry.getProviderForModel("fal-ai/fast-svd/text-to-video")!;
    const issues = checkShotCapabilities(wideShot, falProvider, 24);
    expect(issues.length).toBeGreaterThan(0);
    expect(issues[0]!.field).toBe("shots[shot-too-wide].resolution");
    expect(issues[0]!.reason).toContain("width 1920px exceeds maximum width 1024px");
  });
});
