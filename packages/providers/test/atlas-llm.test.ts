import { describe, expect, it } from "bun:test";
import {
  enterSpendGrant,
  grantAnalysisSpend,
  IntentRequired,
} from "../../core/src/spend-authority.ts";
import {
  ATLAS_PUBLISHED_PRICING,
  AtlasLlmAuthError,
  AtlasLlmClient,
  AtlasLlmCostExceededError,
  AtlasLlmParseError,
  AtlasLlmPricingError,
  AtlasLlmRateLimitError,
  calculateAtlasLlmCostCents,
  getAtlasModelPricing,
} from "../src/atlas-llm.ts";

describe("Atlas Cloud LLM Client (FrontEndSpec §6 S3, FrontEndSpec2 §6 S3)", () => {
  it("refuses any call outside a spend grant", async () => {
    enterSpendGrant(undefined);

    const client = new AtlasLlmClient({
      apiKey: "test-atlas-key",
      disableKeychain: true,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: "{}" } }],
            usage: { prompt_tokens: 10, completion_tokens: 10 },
          }),
          { status: 200 }
        ),
    });

    await expect(
      client.generate({
        model: "anthropic/claude-sonnet-4.6",
        prompt: "Hello",
      })
    ).rejects.toThrow(IntentRequired);
  });

  it("refuses when Atlas Cloud API key is missing", async () => {
    const origKey = process.env.ATLASCLOUD_API_KEY;
    const origAtlasKey = process.env.ATLAS_API_KEY;
    delete process.env.ATLASCLOUD_API_KEY;
    delete process.env.ATLAS_API_KEY;

    try {
      enterSpendGrant(grantAnalysisSpend());

      const client = new AtlasLlmClient({
        apiKey: "",
        disableKeychain: true,
        fetchFn: async () => new Response("{}", { status: 200 }),
      });

      await expect(
        client.generate({
          model: "anthropic/claude-sonnet-4.6",
          prompt: "Hello",
        })
      ).rejects.toThrow(AtlasLlmAuthError);
    } finally {
      if (origKey !== undefined) process.env.ATLASCLOUD_API_KEY = origKey;
      if (origAtlasKey !== undefined) process.env.ATLAS_API_KEY = origAtlasKey;
    }
  });

  it("refuses to run when model has no published pricing", async () => {
    enterSpendGrant(grantAnalysisSpend());

    const client = new AtlasLlmClient({
      apiKey: "fake-key",
      disableKeychain: true,
    });

    await expect(
      client.generate({
        model: "unknown-vendor/unpriced-model-xyz",
        prompt: "Hello",
      })
    ).rejects.toThrow(AtlasLlmPricingError);
  });

  it("successfully calls Atlas chat completions under analysis grant", async () => {
    enterSpendGrant(grantAnalysisSpend());

    let capturedUrl = "";
    let capturedHeaders: HeadersInit | undefined;
    let capturedBody: unknown = null;

    const mockFetch = async (input: RequestInfo | URL | string, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedHeaders = init?.headers;
      capturedBody = init?.body ? JSON.parse(String(init.body)) : null;

      return new Response(
        JSON.stringify({
          id: "chat-001",
          model: "anthropic/claude-sonnet-4.6",
          choices: [
            {
              message: {
                role: "assistant",
                content: '{"keepWatching":"yes","why":"relevant"}',
              },
            },
          ],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 50,
            total_tokens: 150,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const client = new AtlasLlmClient({
      apiKey: "fake-atlas-key",
      disableKeychain: true,
      fetchFn: mockFetch,
    });

    const result = await client.generate({
      model: "anthropic/claude-sonnet-4.6",
      prompt: "Analyze this script",
      systemPrompt: "You are an ordinary viewer.",
      temperature: 0.7,
      maxTokens: 500,
    });

    expect(capturedUrl).toBe("https://api.atlascloud.ai/v1/chat/completions");
    const headers = capturedHeaders as Record<string, string>;
    expect(headers["Authorization"]).toBe("Bearer fake-atlas-key");
    expect(headers["Content-Type"]).toBe("application/json");

    const bodyObj = capturedBody as Record<string, unknown>;
    expect(bodyObj.model).toBe("anthropic/claude-sonnet-4.6");
    expect(bodyObj.response_format).toEqual({ type: "json_object" });
    expect(bodyObj.temperature).toBe(0.7);
    expect(bodyObj.max_tokens).toBe(500);
    expect(bodyObj.messages).toEqual([
      { role: "system", content: "You are an ordinary viewer." },
      { role: "user", content: "Analyze this script" },
    ]);

    expect(result.output).toBe('{"keepWatching":"yes","why":"relevant"}');
    expect(result.provider).toBe("atlas");
    expect(result.model).toBe("anthropic/claude-sonnet-4.6");

    // Cost calculation:
    // Sonnet 4.6 pricing: prompt $0.000003, completion $0.000015
    // 100 * 0.000003 = 0.0003, 50 * 0.000015 = 0.00075 -> total $0.00105 = 0.105 cents
    expect(result.costCents).toBe(0.105);
  });

  it("calculates cost for google/gemini-3.1-pro-preview correctly", async () => {
    enterSpendGrant(grantAnalysisSpend());

    const client = new AtlasLlmClient({
      apiKey: "fake-key",
      disableKeychain: true,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: '{"prefer":"first"}' } }],
            usage: {
              prompt_tokens: 200,
              completion_tokens: 100,
            },
          }),
          { status: 200 }
        ),
    });

    const result = await client.generate({
      model: "google/gemini-3.1-pro-preview",
      prompt: "Choose between videos",
    });

    // Gemini 3.1 Pro Preview pricing: prompt $0.000002, completion $0.000012
    // 200 * 0.000002 = 0.0004, 100 * 0.000012 = 0.0012 -> total $0.0016 = 0.16 cents
    expect(result.costCents).toBe(0.16);
  });

  it("refuses when cost exceeds maxCentsPerCall", async () => {
    enterSpendGrant(grantAnalysisSpend());

    const client = new AtlasLlmClient({
      apiKey: "fake-key",
      disableKeychain: true,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: "{}" } }],
            usage: {
              prompt_tokens: 100_000,
              completion_tokens: 50_000,
            },
          }),
          { status: 200 }
        ),
    });

    await expect(
      client.generate({
        model: "anthropic/claude-sonnet-4.6",
        prompt: "Long task",
        maxCentsPerCall: 5.0, // 5 cents max
      })
    ).rejects.toThrow(AtlasLlmCostExceededError);
  });

  it("handles 429 rate limit with wait and retry", async () => {
    enterSpendGrant(grantAnalysisSpend());

    let calls = 0;
    const waitedMs: number[] = [];

    const client = new AtlasLlmClient({
      apiKey: "fake-key",
      disableKeychain: true,
      wait: async (ms) => {
        waitedMs.push(ms);
      },
      fetchFn: async () => {
        calls++;
        if (calls === 1) {
          return new Response("rate limited, resets in 2s", { status: 429 });
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: '{"status":"ok"}' } }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
          { status: 200 }
        );
      },
    });

    const result = await client.generate({
      model: "google/gemini-2.5-flash",
      prompt: "test",
    });

    expect(calls).toBe(2);
    expect(waitedMs).toEqual([3000]); // 2s + 1s = 3000ms
    expect(result.output).toBe('{"status":"ok"}');
  });

  it("throws AtlasLlmRateLimitError when retries are exhausted", async () => {
    enterSpendGrant(grantAnalysisSpend());

    const client = new AtlasLlmClient({
      apiKey: "fake-key",
      disableKeychain: true,
      wait: async () => {},
      fetchFn: async () => new Response("rate limited", { status: 429 }),
    });

    await expect(
      client.generate({
        model: "google/gemini-2.5-flash",
        prompt: "test",
      })
    ).rejects.toThrow(AtlasLlmRateLimitError);
  });

  it("throws AtlasLlmParseError on malformed response", async () => {
    enterSpendGrant(grantAnalysisSpend());

    const client = new AtlasLlmClient({
      apiKey: "fake-key",
      disableKeychain: true,
      fetchFn: async () => new Response("Not valid JSON <html/>", { status: 200 }),
    });

    await expect(
      client.generate({
        model: "google/gemini-2.5-flash",
        prompt: "test",
      })
    ).rejects.toThrow(AtlasLlmParseError);
  });

  it("correctly prices published Atlas models", () => {
    const sonnet = getAtlasModelPricing("anthropic/claude-sonnet-4.6");
    expect(sonnet).not.toBeNull();
    expect(sonnet?.promptDollars).toBe(0.000003);
    expect(sonnet?.completionDollars).toBe(0.000015);

    const gemini = getAtlasModelPricing("google/gemini-3.1-pro-preview");
    expect(gemini).not.toBeNull();
    expect(gemini?.promptDollars).toBe(0.000002);
    expect(gemini?.completionDollars).toBe(0.000012);

    expect(calculateAtlasLlmCostCents("anthropic/claude-sonnet-4.6", { prompt_tokens: 1000, completion_tokens: 100 })).toBe(0.45);
  });
});
