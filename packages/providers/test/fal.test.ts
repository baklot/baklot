import { describe, expect, it } from "bun:test";
import { FalError, FalFluxImageGenerator, FAL_FLUX_DESCRIPTOR } from "../src/index.ts";

describe("FalFluxImageGenerator", () => {
  it("declares honest descriptor metadata", () => {
    expect(FAL_FLUX_DESCRIPTOR.id).toBe("fal-flux");
    expect(FAL_FLUX_DESCRIPTOR.capability).toBe("image");
    expect(FAL_FLUX_DESCRIPTOR.credential).toEqual({
      envVar: "FAL_KEY",
      required: true,
    });
    expect(FAL_FLUX_DESCRIPTOR.capabilities?.textToImage).toBe(true);
    expect(FAL_FLUX_DESCRIPTOR.models).toContain("fal-ai/flux/schnell");
    expect(FAL_FLUX_DESCRIPTOR.models).toContain("fal-ai/flux/dev");
  });

  it("throws FalError with 401 when FAL_KEY is not configured", async () => {
    const generator = new FalFluxImageGenerator({ apiKey: "" });

    try {
      await generator.generate({ prompt: "A cinematic film still" });
      expect(true).toBe(false);
    } catch (err: unknown) {
      expect(err).toBeInstanceOf(FalError);
      const fErr = err as FalError;
      expect(fErr.status).toBe(401);
      expect(fErr.code).toBe("UNAUTHORIZED");
    }
  });

  it("prices a call before making it, without touching the network", async () => {
    const generator = new FalFluxImageGenerator({ apiKey: "test-fal-key", fetchFn: async () => { throw new Error("no call expected"); } });
    expect(await generator.maxCostCents({ prompt: "A film frame" })).toBe(0.35);
    expect(await generator.maxCostCents({ prompt: "A film frame", model: "flux-dev" })).toBe(2.5);
  });

  it("submits generation request to fal and fetches image bytes", async () => {
    const fakeImageBytes = new Uint8Array([1, 2, 3, 4, 5]);
    let calledUrl = "";
    let calledBody: Record<string, unknown> = {};

    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = input.toString();
      if (url.includes("fal.run")) {
        calledUrl = url;
        calledBody = JSON.parse(init?.body as string);
        return new Response(
          JSON.stringify({
            images: [
              {
                url: "https://v3.fal.media/files/sample.jpg",
                width: 1024,
                height: 768,
                content_type: "image/jpeg",
              },
            ],
            seed: 12345,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.includes("sample.jpg")) {
        return new Response(fakeImageBytes, {
          status: 200,
          headers: { "Content-Type": "image/jpeg" },
        });
      }
      return new Response("Not found", { status: 404 });
    };

    const generator = new FalFluxImageGenerator({
      apiKey: "test-fal-key",
      fetchFn: mockFetch,
    });

    const result = await generator.generate({
      prompt: "A retro sci-fi landscape",
      width: 1024,
      height: 768,
      seed: 42,
    });

    expect(calledUrl).toBe("https://fal.run/fal-ai/flux/schnell");
    expect(calledBody.prompt).toBe("A retro sci-fi landscape");
    expect(calledBody.image_size).toEqual({ width: 1024, height: 768 });
    expect(calledBody.seed).toBe(42);

    expect(result.width).toBe(1024);
    expect(result.height).toBe(768);
    expect(result.mediaType).toBe("image/jpeg");
    expect(result.bytes).toEqual(fakeImageBytes);
    expect(result.costCents).toBe(0.35);
  });

  it("routes flux-dev model and assigns higher cost", async () => {
    const fakeImageBytes = new Uint8Array([10, 20]);
    let calledUrl = "";

    const mockFetch = async (input: string | URL | Request): Promise<Response> => {
      const url = input.toString();
      if (url.includes("fal.run")) {
        calledUrl = url;
        return new Response(
          JSON.stringify({
            images: [
              {
                url: "https://v3.fal.media/files/dev-sample.jpg",
                width: 512,
                height: 512,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(fakeImageBytes, { status: 200 });
    };

    const generator = new FalFluxImageGenerator({
      apiKey: "test-fal-key",
      fetchFn: mockFetch,
    });

    const result = await generator.generate({
      prompt: "High fidelity portrait",
      model: "flux-dev",
    });

    expect(calledUrl).toBe("https://fal.run/fal-ai/flux/dev");
    expect(result.costCents).toBe(2.5);
  });

  it("handles fal API errors", async () => {
    const mockFetch = async (): Promise<Response> => {
      return new Response(
        JSON.stringify({ detail: "Quota exceeded on fal account" }),
        { status: 429, headers: { "Content-Type": "application/json" } }
      );
    };

    const generator = new FalFluxImageGenerator({
      apiKey: "test-fal-key",
      fetchFn: mockFetch,
    });

    try {
      await generator.generate({ prompt: "A serene lake" });
      expect(true).toBe(false);
    } catch (err: unknown) {
      expect(err).toBeInstanceOf(FalError);
      const fErr = err as FalError;
      expect(fErr.status).toBe(429);
      expect(fErr.responseBody).toContain("Quota exceeded");
    }
  });
});
