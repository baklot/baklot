import { describe, expect, it } from "bun:test";
import {
  createDefaultRegistry,
  ModelUnavailableError,
  ProviderRegistry,
  FIXTURE_IMAGE_DESCRIPTOR,
  FixtureImageGenerator,
  FAL_FLUX_DESCRIPTOR,
  OPENAI_IMAGE_DESCRIPTOR,
  REPLICATE_FLUX_DESCRIPTOR,
  OPENAI_REVIEW_DESCRIPTOR,
} from "../src/index.ts";

describe("Image capability in ProviderRegistry", () => {
  it("registers and retrieves image generators by model", () => {
    const registry = new ProviderRegistry();
    const generator = new FixtureImageGenerator();

    registry.registerImage("fixture-image", generator, FIXTURE_IMAGE_DESCRIPTOR);

    expect(registry.hasImageModel("fixture-image")).toBe(true);
    expect(registry.hasImageModel("unregistered-model")).toBe(false);
    expect(registry.getImageGenerator("fixture-image")).toBe(generator);
    expect(registry.listImageModels()).toContain("fixture-image");
  });

  it("throws ModelUnavailableError with capability image when model is unmapped", () => {
    const registry = new ProviderRegistry();

    try {
      registry.getImageGenerator("nonexistent-image-model");
      expect(true).toBe(false);
    } catch (err: unknown) {
      expect(err).toBeInstanceOf(ModelUnavailableError);
      const mErr = err as ModelUnavailableError;
      expect(mErr.capability).toBe("image");
      expect(mErr.model).toBe("nonexistent-image-model");
      expect(mErr.message).toContain("Implicit vendor fallback is prohibited");
    }
  });

  it("registers image providers via registerProvider", () => {
    const registry = new ProviderRegistry();
    const generator = new FixtureImageGenerator();

    registry.registerProvider(FIXTURE_IMAGE_DESCRIPTOR, generator);

    for (const model of FIXTURE_IMAGE_DESCRIPTOR.models) {
      expect(registry.hasImageModel(model)).toBe(true);
      expect(registry.getImageGenerator(model)).toBe(generator);
    }
    expect(registry.getProvider("fixture-image")).toEqual(FIXTURE_IMAGE_DESCRIPTOR);
  });

  it("populates default registry with image generators and openai vision reviewer", () => {
    const registry = createDefaultRegistry();

    // Image providers
    expect(registry.getProvider(FIXTURE_IMAGE_DESCRIPTOR.id)).toBeDefined();
    expect(registry.getProvider(FAL_FLUX_DESCRIPTOR.id)).toBeDefined();
    expect(registry.getProvider(OPENAI_IMAGE_DESCRIPTOR.id)).toBeDefined();
    expect(registry.getProvider(REPLICATE_FLUX_DESCRIPTOR.id)).toBeDefined();

    // Image models
    expect(registry.hasImageModel("fixture-image")).toBe(true);
    expect(registry.hasImageModel("fal-ai/flux/schnell")).toBe(true);
    expect(registry.hasImageModel("fal-ai/flux/dev")).toBe(true);
    expect(registry.hasImageModel("dall-e-3")).toBe(true);
    expect(registry.hasImageModel("gpt-image-1")).toBe(true);
    expect(registry.hasImageModel("black-forest-labs/flux-schnell")).toBe(true);

    // Review providers
    expect(registry.getProvider(OPENAI_REVIEW_DESCRIPTOR.id)).toBeDefined();
    expect(registry.hasReviewModel("gpt-4o")).toBe(true);
    expect(registry.hasReviewModel("gpt-4o-mini")).toBe(true);
    expect(registry.hasReviewModel("openai-vision")).toBe(true);

    const openaiReviewGate = registry.getReviewGate("gpt-4o");
    expect(openaiReviewGate.id).toBe("openai-vision");
  });

  it("lists providers filtered by image capability", () => {
    const registry = createDefaultRegistry();
    const imageProviders = registry.listProviders("image");

    expect(imageProviders.length).toBeGreaterThanOrEqual(4);
    const ids = imageProviders.map((p) => p.id);
    expect(ids).toContain("fixture-image");
    expect(ids).toContain("fal-flux");
    expect(ids).toContain("openai-image");
    expect(ids).toContain("replicate-flux");
  });
});
