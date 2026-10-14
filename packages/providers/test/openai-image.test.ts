import { describe, expect, it } from "bun:test";
import { OpenAIImageError, OpenAIImageGenerator, OPENAI_IMAGE_DESCRIPTOR } from "../src/index.ts";

describe("OpenAIImageGenerator", () => {
  it("declares honest descriptor metadata", () => {
    expect(OPENAI_IMAGE_DESCRIPTOR.id).toBe("openai-image");
    expect(OPENAI_IMAGE_DESCRIPTOR.capability).toBe("image");
    expect(OPENAI_IMAGE_DESCRIPTOR.credential).toEqual({
      envVar: "OPENAI_API_KEY",
      required: true,
    });
    expect(OPENAI_IMAGE_DESCRIPTOR.capabilities?.textToImage).toBe(true);
    expect(OPENAI_IMAGE_DESCRIPTOR.models).toContain("dall-e-3");
    expect(OPENAI_IMAGE_DESCRIPTOR.models).toContain("gpt-image-1");
  });

  it("throws OpenAIImageError with 401 when OPENAI_API_KEY is not configured", async () => {
    const generator = new OpenAIImageGenerator({ apiKey: "" });

    try {
      await generator.generate({ prompt: "A studio plate" });
      expect(true).toBe(false);
    } catch (err: unknown) {
      expect(err).toBeInstanceOf(OpenAIImageError);
      const oErr = err as OpenAIImageError;
      expect(oErr.status).toBe(401);
      expect(oErr.code).toBe("UNAUTHORIZED");
    }
  });

  it("generates image with base64 response format", async () => {
    const rawBytes = new Uint8Array([137, 80, 78, 71]);
    const b64 = Buffer.from(rawBytes).toString("base64");
    let calledBody: Record<string, unknown> = {};

    const mockFetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      calledBody = JSON.parse(init?.body as string);
      return new Response(
        JSON.stringify({
          created: 123456789,
          data: [{ b64_json: b64 }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const generator = new OpenAIImageGenerator({
      apiKey: "test-openai-key",
      fetchFn: mockFetch,
    });

    const result = await generator.generate({
      prompt: "A moody cinematic lighting setup",
      width: 1024,
      height: 1024,
    });

    expect(calledBody.model).toBe("dall-e-3");
    expect(calledBody.prompt).toBe("A moody cinematic lighting setup");
    expect(calledBody.size).toBe("1024x1024");

    expect(result.width).toBe(1024);
    expect(result.height).toBe(1024);
    expect(result.bytes).toEqual(rawBytes);
    expect(result.costCents).toBe(4.0);
  });

  it("resolves widescreen 16:9 aspect ratio and assigns HD pricing", async () => {
    const rawBytes = new Uint8Array([1, 2, 3]);
    let calledBody: Record<string, unknown> = {};

    const mockFetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      calledBody = JSON.parse(init?.body as string);
      return new Response(
        JSON.stringify({
          data: [{ b64_json: Buffer.from(rawBytes).toString("base64") }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const generator = new OpenAIImageGenerator({
      apiKey: "test-openai-key",
      fetchFn: mockFetch,
    });

    const result = await generator.generate({
      prompt: "Wide panorama plate",
      aspectRatio: "16:9",
    });

    expect(calledBody.size).toBe("1792x1024");
    expect(result.width).toBe(1792);
    expect(result.height).toBe(1024);
    expect(result.costCents).toBe(8.0);
  });

  it("handles OpenAI API quota exhaustion error", async () => {
    const mockFetch = async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          error: {
            message: "You have no credits remaining.",
            code: "credit_balance_exhausted",
          },
        }),
        { status: 429, headers: { "Content-Type": "application/json" } }
      );
    };

    const generator = new OpenAIImageGenerator({
      apiKey: "test-openai-key",
      fetchFn: mockFetch,
    });

    try {
      await generator.generate({ prompt: "A sunset over mountains" });
      expect(true).toBe(false);
    } catch (err: unknown) {
      expect(err).toBeInstanceOf(OpenAIImageError);
      const oErr = err as OpenAIImageError;
      expect(oErr.status).toBe(429);
      expect(oErr.code).toBe("credit_balance_exhausted");
      expect(oErr.message).toContain("You have no credits remaining");
    }
  });
});
