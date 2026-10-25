/**
 * Atlas Cloud LLM client for chat completions (FrontEndSpec §6 S3, FrontEndSpec2 §6 S3).
 *
 * Connects to Atlas Cloud's OpenAI-compatible completions endpoint:
 * https://api.atlascloud.ai/v1/chat/completions
 *
 * Routes through `paidFetch("atlas.llm", ...)` under an admitted spend grant.
 * Computes cost from Atlas's published per-token prices, and refuses to run if unpriced.
 */

import { paidFetch, SpendRefused, type FetchImpl } from "../../core/src/spend-authority.ts";
import { resolveAtlasApiKey } from "./atlas-client.ts";

export class AtlasLlmError extends Error {
  readonly status: number;
  readonly code: string | number;
  readonly responseBody: string;

  constructor(status: number, code: string | number, message: string, responseBody: string = "") {
    super(`Atlas Cloud LLM error (${status} ${code}): ${message}`);
    this.name = "AtlasLlmError";
    this.status = status;
    this.code = code;
    this.responseBody = responseBody;
  }
}

export class AtlasLlmAuthError extends AtlasLlmError {
  constructor(message: string = "Atlas Cloud API key is required (set ATLASCLOUD_API_KEY or store in macOS Keychain under service 'backlot.atlascloud', account 'api-key')") {
    super(401, "ATLAS_CREDENTIAL_MISSING", message);
    this.name = "AtlasLlmAuthError";
  }
}

export class AtlasLlmRateLimitError extends AtlasLlmError {
  constructor(message: string, status: number = 429) {
    super(status, "RATE_LIMITED", message);
    this.name = "AtlasLlmRateLimitError";
  }
}

export class AtlasLlmCostExceededError extends AtlasLlmError {
  readonly costCents: number;
  readonly maxCents: number;

  constructor(costCents: number, maxCents: number) {
    super(
      400,
      "COST_EXCEEDED",
      `Call cost ${costCents}¢ exceeded admitted maximum of ${maxCents}¢ per call`
    );
    this.name = "AtlasLlmCostExceededError";
    this.costCents = costCents;
    this.maxCents = maxCents;
  }
}

export class AtlasLlmPricingError extends AtlasLlmError {
  constructor(model: string) {
    super(
      400,
      "UNPRICED_MODEL",
      `Cannot price model '${model}': not found in Atlas Cloud pricing catalogue. Refusing to run.`
    );
    this.name = "AtlasLlmPricingError";
  }
}

export class AtlasLlmParseError extends AtlasLlmError {
  constructor(message: string, responseBody: string) {
    super(200, "PARSE_ERROR", message, responseBody);
    this.name = "AtlasLlmParseError";
  }
}

export interface ModelPricing {
  /** Cost in dollars per prompt token */
  readonly promptDollars: number;
  /** Cost in dollars per completion token */
  readonly completionDollars: number;
}

/**
 * Atlas Cloud published per-token prices (in dollars per token).
 * Sourced from Atlas Cloud API (/v1/models).
 */
export const ATLAS_PUBLISHED_PRICING: Record<string, ModelPricing> = {
  // Anthropic family
  "anthropic/claude-sonnet-4.6": { promptDollars: 0.000003, completionDollars: 0.000015 },
  "anthropic/claude-sonnet-4.6-coding": { promptDollars: 0.000003, completionDollars: 0.000015 },
  "anthropic/claude-sonnet-4.6-aws": { promptDollars: 0.000003, completionDollars: 0.000015 },
  "anthropic/claude-sonnet-4.5-20250929": { promptDollars: 0.000003, completionDollars: 0.000015 },
  "anthropic/claude-sonnet-5": { promptDollars: 0.000003, completionDollars: 0.000015 },
  "anthropic/claude-opus-4.6": { promptDollars: 0.000015, completionDollars: 0.000075 },
  "anthropic/claude-opus-4.5-20251101": { promptDollars: 0.000015, completionDollars: 0.000075 },
  "anthropic/claude-opus-5": { promptDollars: 0.000015, completionDollars: 0.000075 },
  "anthropic/claude-opus-5.5": { promptDollars: 0.000015, completionDollars: 0.000075 },
  "anthropic/claude-haiku-4.5-20251001": { promptDollars: 0.000001, completionDollars: 0.000005 },

  // Google family
  "google/gemini-3.1-pro-preview": { promptDollars: 0.000002, completionDollars: 0.000012 },
  "google/gemini-2.5-pro": { promptDollars: 0.00000125, completionDollars: 0.000005 },
  "google/gemini-2.5-flash": { promptDollars: 0.00000015, completionDollars: 0.0000006 },
  "google/gemini-2.5-flash-lite": { promptDollars: 0.000000075, completionDollars: 0.0000003 },
  "google/gemini-3-flash-preview": { promptDollars: 0.0000002, completionDollars: 0.0000008 },
  "google/gemini-3.5-flash": { promptDollars: 0.0000002, completionDollars: 0.0000008 },
  "google/gemini-3.8-flash": { promptDollars: 0.0000002, completionDollars: 0.0000008 },
  "google/gemini-4-argon": { promptDollars: 0.000002, completionDollars: 0.00001 },

  // DeepSeek family
  "deepseek-ai/DeepSeek-V3": { promptDollars: 0.00000026, completionDollars: 0.00000038 },
  "deepseek-ai/DeepSeek-V3.2-Exp": { promptDollars: 0.00000026, completionDollars: 0.00000038 },
  "deepseek-ai/DeepSeek-R1": { promptDollars: 0.00000055, completionDollars: 0.00000219 },

  // Meta family
  "meta-llama/Llama-3.3-70B-Instruct": { promptDollars: 0.00000035, completionDollars: 0.0000004 },
  "meta-llama/Llama-3.1-8B-Instruct": { promptDollars: 0.0000001, completionDollars: 0.0000001 },

  // OpenAI family
  "openai/gpt-4o": { promptDollars: 0.0000025, completionDollars: 0.00001 },
  "openai/gpt-4o-mini": { promptDollars: 0.00000015, completionDollars: 0.0000006 },
};

export function getAtlasModelPricing(model: string): ModelPricing | null {
  const direct = ATLAS_PUBLISHED_PRICING[model];
  if (direct) return direct;

  // Check case-insensitive or stripped suffix
  const lower = model.toLowerCase();
  for (const [key, pricing] of Object.entries(ATLAS_PUBLISHED_PRICING)) {
    if (key.toLowerCase() === lower) return pricing;
  }

  return null;
}

export interface LlmRequest {
  readonly model: string;
  readonly prompt: string;
  readonly systemPrompt?: string | undefined;
  readonly temperature?: number | undefined;
  readonly maxTokens?: number | undefined;
  readonly endpoint?: string | undefined;
  readonly maxCentsPerCall?: number | undefined;
}

export function calculateAtlasLlmCostCents(
  model: string,
  usage: { readonly prompt_tokens?: number; readonly completion_tokens?: number } | undefined,
  customPricing?: ModelPricing
): number {
  const pricing = customPricing ?? getAtlasModelPricing(model);
  if (!pricing) {
    throw new AtlasLlmPricingError(model);
  }

  const promptTokens = usage?.prompt_tokens ?? 0;
  const completionTokens = usage?.completion_tokens ?? 0;

  const costDollars =
    promptTokens * pricing.promptDollars + completionTokens * pricing.completionDollars;

  return Math.round(costDollars * 100 * 10_000) / 10_000;
}


export interface LlmResult {
  readonly output: string;
  readonly costCents: number;
  readonly provider: string;
  readonly model: string;
  readonly raw: unknown;
}

export interface LlmClient {
  generate(request: LlmRequest): Promise<LlmResult>;
  maxCostCents(request: LlmRequest): Promise<number>;
}

export interface AtlasLlmConfig {
  readonly apiKey?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly maxCentsPerCall?: number | undefined;
  readonly disableKeychain?: boolean | undefined;
  readonly pricingOverrides?: Record<string, ModelPricing> | undefined;
  readonly fetchFn?: FetchImpl | undefined;
  readonly wait?: ((milliseconds: number) => Promise<void>) | undefined;
}

const DEFAULT_BASE_URL = "https://api.atlascloud.ai/v1";
const THROTTLE_RETRIES = 12;

export class AtlasLlmClient implements LlmClient {
  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;
  private readonly maxCentsPerCall?: number | undefined;
  private readonly disableKeychain: boolean;
  private readonly pricingOverrides?: Record<string, ModelPricing> | undefined;
  private readonly fetchFn?: FetchImpl | undefined;
  private readonly wait: (milliseconds: number) => Promise<void>;

  constructor(config: AtlasLlmConfig = {}) {
    this.disableKeychain = Boolean(config.disableKeychain);
    this.apiKey = resolveAtlasApiKey(config.apiKey, { disableKeychain: this.disableKeychain });
    this.baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.maxCentsPerCall = config.maxCentsPerCall;
    this.pricingOverrides = config.pricingOverrides;
    this.fetchFn = config.fetchFn;
    this.wait = config.wait ?? Bun.sleep;
  }

  private resolvePricing(model: string): ModelPricing {
    const override = this.pricingOverrides?.[model];
    if (override) return override;

    const pricing = getAtlasModelPricing(model);
    if (!pricing) {
      throw new AtlasLlmPricingError(model);
    }
    return pricing;
  }

  async maxCostCents(request: LlmRequest): Promise<number> {
    const pricing = this.resolvePricing(request.model);
    const estimatedPromptTokens = Math.max(
      10,
      Math.ceil(request.prompt.length / 4) +
        (request.systemPrompt ? Math.ceil(request.systemPrompt.length / 4) : 0)
    );
    const estimatedCompletionTokens = request.maxTokens ?? 600;

    const estimatedCostDollars =
      estimatedPromptTokens * pricing.promptDollars +
      estimatedCompletionTokens * pricing.completionDollars;
    const estimatedCents = Math.round(estimatedCostDollars * 100 * 10_000) / 10_000;

    const maxCents = request.maxCentsPerCall ?? this.maxCentsPerCall;
    if (maxCents !== undefined && maxCents > 0) {
      return Math.max(estimatedCents, maxCents);
    }
    return estimatedCents;
  }

  async generate(request: LlmRequest): Promise<LlmResult> {
    const key = this.apiKey ?? resolveAtlasApiKey(undefined, { disableKeychain: this.disableKeychain });
    if (!key || key.trim() === "") {
      throw new AtlasLlmAuthError();
    }

    // Verify model can be priced before making any network calls
    const pricing = this.resolvePricing(request.model);

    const url = `${this.baseUrl}/chat/completions`;

    const messages: Array<{ readonly role: "system" | "user"; readonly content: string }> = [];
    if (request.systemPrompt) {
      messages.push({ role: "system", content: request.systemPrompt });
    }
    messages.push({ role: "user", content: request.prompt });

    const body: Record<string, unknown> = {
      model: request.model,
      messages,
      response_format: { type: "json_object" },
    };

    if (request.temperature !== undefined) {
      body.temperature = request.temperature;
    }
    if (request.maxTokens !== undefined) {
      if (request.model.includes("gemini-3") || request.model.includes("preview")) {
        body.max_tokens = Math.max(request.maxTokens, 3000);
      } else {
        body.max_tokens = request.maxTokens;
      }
    }

    let responseText = "";
    let responseStatus = 0;

    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await paidFetch(
          "atlas.llm",
          url,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${key}`,
            },
            body: JSON.stringify(body),
          },
          this.fetchFn
        );
      } catch (err: unknown) {
        if (err instanceof SpendRefused || err instanceof AtlasLlmError) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        throw new AtlasLlmError(0, "NETWORK_ERROR", msg, "");
      }

      responseStatus = response.status;
      try {
        responseText = await response.text();
      } catch {
        responseText = "";
      }

      if (responseStatus === 429) {
        if (attempt >= THROTTLE_RETRIES) {
          throw new AtlasLlmRateLimitError(
            `Rate limit exceeded after ${attempt} retries: ${responseText}`,
            429
          );
        }
        const resetSecondsMatch = /resets in ~?(\d+)s/i.exec(responseText);
        const waitMs = resetSecondsMatch?.[1]
          ? (Number(resetSecondsMatch[1]) + 1) * 1000
          : 10_000;
        await this.wait(waitMs);
        continue;
      }

      if (!response.ok) {
        if (responseStatus === 401) {
          throw new AtlasLlmAuthError(`Unauthorized: HTTP 401 from Atlas Cloud completions: ${responseText}`);
        }
        throw new AtlasLlmError(responseStatus, "API_ERROR", responseText, responseText);
      }

      break;
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(responseText) as Record<string, unknown>;
    } catch {
      throw new AtlasLlmParseError("Invalid JSON response from Atlas Cloud completions", responseText);
    }

    let outputText = "";
    if (Array.isArray(parsed.choices) && parsed.choices.length > 0) {
      const firstChoice = parsed.choices[0] as Record<string, unknown>;
      if (firstChoice && typeof firstChoice.message === "object" && firstChoice.message !== null) {
        const msgObj = firstChoice.message as Record<string, unknown>;
        if (typeof msgObj.content === "string") {
          outputText = msgObj.content;
        }
      }
    } else if (typeof parsed.output === "string") {
      outputText = parsed.output;
    } else {
      throw new AtlasLlmParseError("No message content found in Atlas Cloud response", responseText);
    }

    // Compute settled cost from token usage and published prices
    const usage = parsed.usage as
      | { readonly prompt_tokens?: number; readonly completion_tokens?: number }
      | undefined;
    const costCents = calculateAtlasLlmCostCents(request.model, usage, pricing);

    const admittedMaxCents = request.maxCentsPerCall ?? this.maxCentsPerCall;
    if (admittedMaxCents !== undefined && admittedMaxCents > 0 && costCents > admittedMaxCents) {
      throw new AtlasLlmCostExceededError(costCents, admittedMaxCents);
    }

    // Record model that actually served the call
    const servedModel = typeof parsed.model === "string" ? parsed.model : request.model;

    return {
      output: outputText,
      costCents,
      provider: "atlas",
      model: servedModel,
      raw: parsed,
    };
  }
}
