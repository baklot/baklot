import { describe, expect, it } from "bun:test";
import { FalError, FalFluxImageGenerator, FAL_FLUX_DESCRIPTOR } from "../src/index.ts";
import type { HostedProviderOperation } from "../src/kie.ts";
import { grantTestSpend, withSpendGrant } from "../../core/src/spend-authority.ts";

const downloadMedia = async (_url: string) => ({ bytes: new Uint8Array([1, 2]), mediaType: "image/png" });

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

  it("prepares credential-free frozen image bytes and dispatches those exact bytes", async () => {
    const preparer = new FalFluxImageGenerator({ credentialMode: "prepare", apiKey: "ignored", defaultModel: "fal-ai/flux/schnell" });
    const prepared = preparer.prepare({ prompt: "A hand-drawn study", width: 1024, height: 768 });
    expect(Object.isFrozen(prepared)).toBe(true);
    await expect(preparer.generatePrepared(prepared)).rejects.toThrow("FAL_KEY");
    const seen: Array<{ url: string; method: string | undefined; body: BodyInit | null | undefined }> = [];
    const operation: HostedProviderOperation = {
      accountId: "account", operationId: "image-op", credentialRevision: 1,
      async execute(_request, dispatch) { return (await dispatch()).value; },
    };
    const missingBroker = new FalFluxImageGenerator({ credentialMode: "hosted", apiKey: "account-key", defaultModel: "fal-ai/flux/schnell", operation });
    await expect(missingBroker.generatePrepared(prepared)).rejects.toThrow("broker");
    const client = new FalFluxImageGenerator({
      credentialMode: "hosted", apiKey: "account-key", defaultModel: "fal-ai/flux/schnell", operation, downloadMedia,
      fetchFn: async (input, init) => {
        if (String(input) === prepared.url) {
          seen.push({ url: String(input), method: init?.method, body: init?.body });
          return new Response(JSON.stringify({ images: [{ url: "https://assets.example/image" }] }));
        }
        return new Response(new Uint8Array([1]), { headers: { "content-type": "image/png" } });
      },
    });
    await withSpendGrant(grantTestSpend(), () => client.generatePrepared(prepared));
    expect(seen).toEqual([{ url: prepared.url, method: prepared.method, body: prepared.body }]);
  });

  it("binds hosted image requests to account credentials and records lost responses as unknown", async () => {
    const prior = process.env.FAL_KEY;
    const events: string[] = [];
    const headers: string[] = [];
    const operation = (accountId: string): HostedProviderOperation => ({
      accountId, operationId: `image-${accountId}`, credentialRevision: 1,
      async execute(request, dispatch) {
        events.push(`reserved:${request.accountId}`);
        try {
          const result = await dispatch();
          if (typeof result.value !== "object" || result.value === null || !("bytes" in result.value)) {
            throw new Error("Image result has no bytes");
          }
          expect(result.value.bytes).toEqual(new Uint8Array([1, 2]));
          events.push(`persisted:${request.accountId}`);
          return result.value;
        } catch (error) {
          events.push(`unknown:${request.accountId}`);
          throw error;
        }
      },
    });
    const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes("fal.run")) {
        const key = new Headers(init?.headers).get("authorization") ?? "";
        headers.push(key);
        if (key === "Key lost") throw new Error("response lost");
        return new Response(JSON.stringify({ images: [{ url: "https://assets.example/image", content_type: "image/png" }] }));
      }
      return new Response(new Uint8Array([1, 2]), { headers: { "content-type": "image/png" } });
    };
    process.env.FAL_KEY = "ambient";
    try {
      expect(() => new FalFluxImageGenerator({ credentialMode: "hosted", defaultModel: "fal-ai/flux/schnell", operation: operation("missing") })).toThrow();
      for (const id of ["a", "b"]) {
        const client = new FalFluxImageGenerator({ credentialMode: "hosted", apiKey: `key-${id}`, defaultModel: "fal-ai/flux/schnell", operation: operation(id), fetchFn, downloadMedia });
        await withSpendGrant(grantTestSpend(), () => client.generate({ prompt: "study" }));
      }
      const lost = new FalFluxImageGenerator({ credentialMode: "hosted", apiKey: "lost", defaultModel: "fal-ai/flux/schnell", operation: operation("lost"), fetchFn, downloadMedia });
      const error = await withSpendGrant(grantTestSpend(), () => lost.generate({ prompt: "study" })).catch((value: unknown) => value);
      expect(error).toBeInstanceOf(FalError);
      expect(String(error)).toContain("fal request failed");
      expect(String(error)).not.toContain("lost");
      expect(headers).toEqual(["Key key-a", "Key key-b", "Key lost"]);
      expect(events).toEqual(["reserved:a", "persisted:a", "reserved:b", "persisted:b", "reserved:lost", "unknown:lost"]);
    } finally {
      if (prior === undefined) delete process.env.FAL_KEY;
      else process.env.FAL_KEY = prior;
    }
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
