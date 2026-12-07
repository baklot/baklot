import { describe, expect, it } from "bun:test";
import { grantTestSpend, withSpendGrant } from "../../core/src/spend-authority.ts";
import { TwelveLabsClient, TwelveLabsValidationError } from "../src/index.ts";

describe("TwelveLabsClient transport", () => {
  function fixture() {
    const bodies: Record<string, unknown>[] = [];
    const fetchFn = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ data: { result: "pass", confidence: 1, reason: "ok" } }), { status: 200 });
    }) as typeof fetch;
    return { bodies, client: new TwelveLabsClient({ apiKey: "test", fetchFn }) };
  }

  it("preserves the URL request body", async () => {
    const { client, bodies } = fixture();
    await withSpendGrant(grantTestSpend(), () => client.analyze({ videoUrl: "https://example.com/clip.mp4", prompt: "Describe" }));
    expect(bodies[0]).toEqual({ model_name: "pegasus1.5", video: { type: "url", url: "https://example.com/clip.mp4" }, stream: false, temperature: 0, prompt: "Describe" });
  });

  it("sends inline video and reference images", async () => {
    const { client, bodies } = fixture();
    await withSpendGrant(grantTestSpend(), () => client.analyze({ videoBase64: "dmlkZW8=", prompt: "Compare <@ref>", referenceImages: [{ name: "ref", base64: "aW1hZ2U=" }] }));
    expect(bodies[0]?.video).toEqual({ type: "base64_string", base64_string: "dmlkZW8=" });
    expect(bodies[0]?.prompt_v2).toEqual({ input_text: "Compare <@ref>", media_sources: [{ name: "ref", media_type: "image", base64_string: "aW1hZ2U=" }] });
  });

  it("rejects oversized inline video and image before fetching", async () => {
    const { client, bodies } = fixture();
    await expect(client.analyze({ videoBase64: "A".repeat(30_000_001), prompt: "Describe" })).rejects.toThrow("30 MB encoded video limit");
    await expect(client.analyze({ videoUrl: "https://example.com/clip.mp4", prompt: "Describe", referenceImages: [{ name: "ref", base64: "A".repeat(26_666_668) }] })).rejects.toThrow("20 MB decoded image limit");
    expect(bodies).toEqual([]);
  });

  it("forwards inline video through analyzeVerdict", async () => {
    const { client, bodies } = fixture();
    await withSpendGrant(grantTestSpend(), () => client.analyzeVerdict({ videoBase64: "dmlkZW8=", prompt: "Describe", passCriteria: "Visible" }));
    expect(bodies[0]?.video).toEqual({ type: "base64_string", base64_string: "dmlkZW8=" });
  });

  it("rejects missing or ambiguous video sources", async () => {
    const { client } = fixture();
    await expect(client.analyze({ prompt: "Describe" } as never)).rejects.toBeInstanceOf(TwelveLabsValidationError);
    await expect(client.analyze({ videoUrl: "https://example.com/clip.mp4", videoBase64: "dmlkZW8=", prompt: "Describe" } as never)).rejects.toBeInstanceOf(TwelveLabsValidationError);
  });
});
