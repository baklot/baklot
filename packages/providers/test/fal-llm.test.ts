import { describe, expect, it } from "bun:test";
import {
  enterSpendGrant,
  grantAnalysisSpend,
  grantTestSpend,
  IntentRequired,
} from "../../core/src/spend-authority.ts";
import {
  ANY_LLM_PREMIUM_MODELS,
  ANY_LLM_STANDARD_MODELS,
  FalLlmAuthError,
  FalLlmClient,
  FalLlmCostExceededError,
  FalLlmError,
  FalLlmParseError,
  FalLlmRateLimitError,
  isAnyLlmModel,
  isAnyLlmPremiumModel,
  isAnyLlmStandardModel,
  isOpenRouterModel,
  modelQuoteCostCents,
  OPENROUTER_MODELS,
  resolveLlmEndpoint,
} from "../src/fal-llm.ts";

describe("fal-llm provider (FrontEndSpec §6 S3, FrontEndSpec2 §6 S3)", () => {
  it("refuses any call outside a spend grant", async () => {
    // Ensure no spend grant is active
    enterSpendGrant(undefined);

    const client = new FalLlmClient({
      apiKey: "test-fal-key",
      fetchFn: async () => new Response(JSON.stringify({ output: "hello" }), { status: 200 }),
    });

    await expect(
      client.generate({
        model: "google/gemini-2.5-flash",
        prompt: "Hello",
      })
    ).rejects.toThrow(IntentRequired);
  });

  it("refuses when FAL_KEY is missing", async () => {
    const origKey = process.env.FAL_KEY;
    delete process.env.FAL_KEY;

    try {
      enterSpendGrant(grantAnalysisSpend());

      const client = new FalLlmClient({
        apiKey: "",
        fetchFn: async () => new Response("{}", { status: 200 }),
      });

      await expect(
        client.generate({
          model: "google/gemini-2.5-flash",
          prompt: "Hello",
        })
      ).rejects.toThrow(FalLlmAuthError);
    } finally {
      if (origKey !== undefined) process.env.FAL_KEY = origKey;
    }
  });

  it("successfully calls fal-ai/any-llm under analysis grant", async () => {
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
          output: "Simulated reader response",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const client = new FalLlmClient({
      apiKey: "fake-key-123",
      fetchFn: mockFetch,
    });

    const result = await client.generate({
      model: "google/gemini-2.5-flash",
      prompt: "Analyze this script",
      systemPrompt: "You are an ordinary viewer.",
      temperature: 0.7,
      maxTokens: 500,
    });

    expect(capturedUrl).toBe("https://fal.run/fal-ai/any-llm");
    const headers = capturedHeaders as Record<string, string>;
    expect(headers["Authorization"]).toBe("Key fake-key-123");
    expect(headers["Content-Type"]).toBe("application/json");

    expect(capturedBody).toEqual({
      prompt: "Analyze this script",
      system_prompt: "You are an ordinary viewer.",
      model: "google/gemini-2.5-flash",
      temperature: 0.7,
      max_tokens: 500,
    });

    expect(result.output).toBe("Simulated reader response");
    expect(result.provider).toBe("fal-ai/any-llm");
    expect(result.model).toBe("google/gemini-2.5-flash");
    expect(result.costCents).toBe(0.1); // Standard model: 0.1 cents
  });

  it("calculates premium any-llm cost at 1.0 cents", async () => {
    enterSpendGrant(grantAnalysisSpend());

    const client = new FalLlmClient({
      apiKey: "fake-key",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: "Premium response" } }],
          }),
          { status: 200 }
        ),
    });

    const result = await client.generate({
      model: "anthropic/claude-3-5-sonnet",
      prompt: "Read this",
    });

    expect(result.output).toBe("Premium response");
    expect(result.costCents).toBe(1.0); // Premium model: 1.0 cents
  });

  it("calls openrouter/router and settles at reported usage.cost", async () => {
    enterSpendGrant(grantAnalysisSpend());

    let capturedUrl = "";
    let capturedBody: unknown = null;

    const client = new FalLlmClient({
      apiKey: "fake-key",
      fetchFn: async (input, init) => {
        capturedUrl = String(input);
        capturedBody = init?.body ? JSON.parse(String(init.body)) : null;

        return new Response(
          JSON.stringify({
            choices: [{ message: { content: '{"prefer":"first","why":"better"}' } }],
            usage: {
              prompt_tokens: 150,
              completion_tokens: 50,
              total_tokens: 200,
              cost: 0.0025, // $0.0025 = 0.25 cents
            },
          }),
          { status: 200 }
        );
      },
    });

    const result = await client.generate({
      model: "google/gemini-pro-latest",
      endpoint: "openrouter/router",
      prompt: "Choose between A and B",
      systemPrompt: "You are a viewer.",
    });

    expect(capturedUrl).toBe("https://fal.run/openrouter/router");
    expect(result.provider).toBe("openrouter/router");
    expect(result.costCents).toBe(0.25);
    expect(result.output).toBe('{"prefer":"first","why":"better"}');

    const bodyObj = capturedBody as Record<string, unknown>;
    expect(bodyObj.model).toBe("google/gemini-pro-latest");
    expect(bodyObj.messages).toEqual([
      { role: "system", content: "You are a viewer." },
      { role: "user", content: "Choose between A and B" },
    ]);
  });

  it("refuses when openrouter cost exceeds maxCentsPerCall", async () => {
    enterSpendGrant(grantAnalysisSpend());

    const client = new FalLlmClient({
      apiKey: "fake-key",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: "ok" } }],
            usage: { cost: 0.05 }, // $0.05 = 5 cents
          }),
          { status: 200 }
        ),
    });

    await expect(
      client.generate({
        model: "openai/gpt-4o",
        endpoint: "openrouter/router",
        prompt: "Choose",
        maxCentsPerCall: 2.0, // 2 cents cap
      })
    ).rejects.toThrow(FalLlmCostExceededError);
  });

  it("handles 429 rate limit with wait and retry", async () => {
    enterSpendGrant(grantAnalysisSpend());

    let calls = 0;
    const waitedMs: number[] = [];

    const client = new FalLlmClient({
      apiKey: "fake-key",
      wait: async (ms) => {
        waitedMs.push(ms);
      },
      fetchFn: async () => {
        calls++;
        if (calls === 1) {
          return new Response("rate limited, resets in 3s", { status: 429 });
        }
        return new Response(JSON.stringify({ output: "recovered" }), { status: 200 });
      },
    });

    const result = await client.generate({
      model: "google/gemini-2.5-flash",
      prompt: "test",
    });

    expect(calls).toBe(2);
    expect(waitedMs).toEqual([4000]); // 3s + 1s = 4s = 4000ms
    expect(result.output).toBe("recovered");
  });

  it("throws FalLlmRateLimitError when retries are exhausted", async () => {
    enterSpendGrant(grantAnalysisSpend());

    const client = new FalLlmClient({
      apiKey: "fake-key",
      wait: async () => {},
      fetchFn: async () => new Response("still rate limited", { status: 429 }),
    });

    await expect(
      client.generate({
        model: "google/gemini-2.5-flash",
        prompt: "test",
      })
    ).rejects.toThrow(FalLlmRateLimitError);
  });

  it("throws FalLlmParseError on malformed JSON response", async () => {
    enterSpendGrant(grantAnalysisSpend());

    const client = new FalLlmClient({
      apiKey: "fake-key",
      fetchFn: async () => new Response("Not valid JSON <html/>", { status: 200 }),
    });

    await expect(
      client.generate({
        model: "google/gemini-2.5-flash",
        prompt: "test",
      })
    ).rejects.toThrow(FalLlmParseError);
  });

  it("correctly queries model catalogue and endpoint resolution", () => {
    expect(isAnyLlmStandardModel("google/gemini-2.5-flash")).toBe(true);
    expect(isAnyLlmStandardModel("meta-llama/llama-3.1-8b-instruct")).toBe(true);
    expect(isAnyLlmStandardModel("anthropic/claude-3-5-sonnet")).toBe(false);

    expect(isAnyLlmPremiumModel("anthropic/claude-3-5-sonnet")).toBe(true);
    expect(isAnyLlmPremiumModel("openai/gpt-4o")).toBe(true);
    expect(isAnyLlmPremiumModel("google/gemini-2.5-flash")).toBe(false);

    expect(isAnyLlmModel("google/gemini-2.5-flash")).toBe(true);
    expect(isAnyLlmModel("anthropic/claude-3-5-sonnet")).toBe(true);

    expect(isOpenRouterModel("anthropic/claude-opus-5-5")).toBe(true);
    expect(isOpenRouterModel("google/gemini-pro-latest")).toBe(true);

    // Endpoint resolution
    expect(resolveLlmEndpoint("google/gemini-2.5-flash")).toBe("fal-ai/any-llm");
    expect(resolveLlmEndpoint("anthropic/claude-3-5-sonnet")).toBe("fal-ai/any-llm");
    expect(resolveLlmEndpoint("anthropic/claude-opus-5-5")).toBe("openrouter/router");
    expect(resolveLlmEndpoint("google/gemini-2.5-flash", "openrouter/router")).toBe("openrouter/router");

    // Quotes
    expect(modelQuoteCostCents("google/gemini-2.5-flash", "fal-ai/any-llm")).toBe(0.1);
    expect(modelQuoteCostCents("anthropic/claude-3-5-sonnet", "fal-ai/any-llm")).toBe(1.0);
    expect(modelQuoteCostCents("google/gemini-pro-latest", "openrouter/router")).toBe(1.0);
    expect(modelQuoteCostCents("custom-model", "openrouter/router", 5.0)).toBe(5.0);
  });
});
