/**
 * fal LLM client for any-llm and openrouter/router endpoints (FrontEndSpec §6 S3, FrontEndSpec2 §6 S3).
 *
 * All paid HTTP traffic routes through `paidFetch` with endpoint ID "fal.any-llm" or "fal.openrouter-router".
 * Calls outside an admitted spend grant refuse before network execution (docs/decisions/0008).
 */

import { paidFetch, SpendRefused, type FetchImpl } from "../../core/src/spend-authority.ts";

export class FalLlmError extends Error {
 readonly status: number;
 readonly code: string | number;
 readonly responseBody: string;

 constructor(status: number, code: string | number, message: string, responseBody: string = "") {
  super(`fal LLM error (${status} ${code}): ${message}`);
  this.name = "FalLlmError";
  this.status = status;
  this.code = code;
  this.responseBody = responseBody;
 }
}

export class FalLlmAuthError extends FalLlmError {
 constructor(message: string = "FAL_KEY environment variable is required") {
  super(401, "UNAUTHORIZED", message);
  this.name = "FalLlmAuthError";
 }
}

export class FalLlmRateLimitError extends FalLlmError {
 constructor(message: string, status: number = 429) {
  super(status, "RATE_LIMITED", message);
  this.name = "FalLlmRateLimitError";
 }
}

export class FalLlmCostExceededError extends FalLlmError {
 readonly costCents: number;
 readonly maxCents: number;

 constructor(costCents: number, maxCents: number) {
  super(
   400,
   "COST_EXCEEDED",
   `Call cost ${costCents}¢ exceeded admitted maximum of ${maxCents}¢ per call`
  );
  this.name = "FalLlmCostExceededError";
  this.costCents = costCents;
  this.maxCents = maxCents;
 }
}

export class FalLlmParseError extends FalLlmError {
 constructor(message: string, responseBody: string) {
  super(200, "PARSE_ERROR", message, responseBody);
  this.name = "FalLlmParseError";
 }
}

/** Standard models on fal-ai/any-llm priced at $0.001 per request (0.1 cents) */
export const ANY_LLM_STANDARD_MODELS = [
 "google/gemini-2.5-flash",
 "google/gemini-flash-1.5",
 "meta-llama/llama-3.1-8b-instruct",
 "meta-llama/llama-3.2-3b-instruct",
 "meta-llama/llama-3.3-70b-instruct",
 "mistralai/mistral-7b-instruct",
 "deepseek/deepseek-r1",
 "deepseek/deepseek-v3",
 "qwen/qwen-2.5-72b-instruct",
] as const;

/** Premium models on fal-ai/any-llm priced at $0.01 per request (1.0 cents) */
export const ANY_LLM_PREMIUM_MODELS = [
 "anthropic/claude-3-5-sonnet",
 "anthropic/claude-3-5-haiku",
 "anthropic/claude-3-opus",
 "openai/gpt-4o",
 "openai/gpt-4o-mini",
 "openai/o1-mini",
 "openai/o1-preview",
] as const;

/** Models supported through openrouter/router */
export const OPENROUTER_MODELS = [
 "anthropic/claude-3-5-sonnet",
 "anthropic/claude-3-opus",
 "anthropic/claude-3-haiku",
 "anthropic/claude-opus-5-5",
 "google/gemini-pro-latest",
 "google/gemini-2.5-flash",
 "google/gemini-2.5-pro",
 "google/gemini-flash-1.5",
 "openai/gpt-4o",
 "openai/gpt-4o-mini",
 "meta-llama/llama-3.3-70b-instruct",
 "deepseek/deepseek-r1",
 "mistralai/mistral-large",
] as const;

export function isAnyLlmStandardModel(model: string): boolean {
 return (ANY_LLM_STANDARD_MODELS as readonly string[]).includes(model);
}

export function isAnyLlmPremiumModel(model: string): boolean {
 return (ANY_LLM_PREMIUM_MODELS as readonly string[]).includes(model);
}

export function isAnyLlmModel(model: string): boolean {
 return isAnyLlmStandardModel(model) || isAnyLlmPremiumModel(model);
}

export function isOpenRouterModel(model: string): boolean {
 return (OPENROUTER_MODELS as readonly string[]).includes(model) || model.includes("/");
}

export function resolveLlmEndpoint(
 model: string,
 preferredEndpoint?: string
): "fal-ai/any-llm" | "openrouter/router" {
 if (preferredEndpoint) {
  if (preferredEndpoint.includes("openrouter")) return "openrouter/router";
  if (preferredEndpoint.includes("any-llm")) return "fal-ai/any-llm";
 }
 if (isAnyLlmModel(model)) return "fal-ai/any-llm";
 return "openrouter/router";
}

/** Standard cost quote in cents per request */
export function modelQuoteCostCents(
 model: string,
 endpoint: string,
 maxCentsPerCall?: number
): number {
 if (maxCentsPerCall !== undefined && maxCentsPerCall > 0) {
  return maxCentsPerCall;
 }
 if (endpoint.includes("openrouter")) {
  // OpenRouter settles per token; estimate conservative 1.0 cent for quote
  return 1.0;
 }
 if (isAnyLlmStandardModel(model)) {
  return 0.1; // $0.001 = 0.1 cents
 }
 return 1.0; // Premium any-llm: $0.01 = 1.0 cents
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

export interface FalLlmConfig {
 readonly apiKey?: string | undefined;
 readonly baseUrl?: string | undefined;
 readonly defaultEndpoint?: string | undefined;
 readonly maxCentsPerCall?: number | undefined;
 readonly fetchFn?: FetchImpl | undefined;
 readonly wait?: ((milliseconds: number) => Promise<void>) | undefined;
}

const DEFAULT_BASE_URL = "https://fal.run";
const THROTTLE_RETRIES = 12;

export class FalLlmClient implements LlmClient {
 private readonly apiKey: string | undefined;
 private readonly baseUrl: string;
 private readonly defaultEndpoint: string;
 private readonly maxCentsPerCall?: number | undefined;
 private readonly fetchFn?: FetchImpl | undefined;
 private readonly wait: (milliseconds: number) => Promise<void>;

 constructor(config: FalLlmConfig = {}) {
  this.apiKey = config.apiKey ?? process.env.FAL_KEY;
  this.baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  this.defaultEndpoint = config.defaultEndpoint ?? "fal-ai/any-llm";
  this.maxCentsPerCall = config.maxCentsPerCall;
  this.fetchFn = config.fetchFn;
  this.wait = config.wait ?? Bun.sleep;
 }

 async maxCostCents(request: LlmRequest): Promise<number> {
  const endpoint = request.endpoint ?? this.defaultEndpoint;
  const maxCents = request.maxCentsPerCall ?? this.maxCentsPerCall;
  return modelQuoteCostCents(request.model, endpoint, maxCents);
 }

 async generate(request: LlmRequest): Promise<LlmResult> {
  const key = this.apiKey ?? process.env.FAL_KEY;
  if (!key || key.trim() === "") {
   throw new FalLlmAuthError("FAL_KEY environment variable is required");
  }

  const endpoint = resolveLlmEndpoint(request.model, request.endpoint ?? this.defaultEndpoint);
  const endpointPath = endpoint.replace(/^\/+/, "");
  const url = `${this.baseUrl}/${endpointPath}`;

  // Select endpoint identifier registered in spend-authority
  const endpointId = endpoint.includes("openrouter")
   ? "fal.openrouter-router"
   : "fal.any-llm";

  let body: Record<string, unknown>;
  if (endpoint.includes("openrouter")) {
   body = {
    model: request.model,
    prompt: request.prompt,
    messages: [
     ...(request.systemPrompt ? [{ role: "system", content: request.systemPrompt }] : []),
     { role: "user", content: request.prompt },
    ],
   };
  } else {
   body = {
    prompt: request.prompt,
    model: request.model,
   };
   if (request.systemPrompt) {
    body.system_prompt = request.systemPrompt;
   }
  }

  if (request.temperature !== undefined) {
   body.temperature = request.temperature;
  }
  if (request.maxTokens !== undefined) {
   body.max_tokens = request.maxTokens;
  }

  let responseText = "";
  let responseStatus = 0;

  for (let attempt = 0; ; attempt++) {
   let response: Response;
   try {
    response = await paidFetch(
     endpointId,
     url,
     {
      method: "POST",
      headers: {
       "Content-Type": "application/json",
       Authorization: `Key ${key}`,
      },
      body: JSON.stringify(body),
     },
     this.fetchFn
    );
   } catch (err: unknown) {
    if (err instanceof SpendRefused || err instanceof FalLlmError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new FalLlmError(0, "NETWORK_ERROR", msg, "");
   }

   responseStatus = response.status;
   try {
    responseText = await response.text();
   } catch {
    responseText = "";
   }

   if (responseStatus === 429) {
    if (attempt >= THROTTLE_RETRIES) {
     throw new FalLlmRateLimitError(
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
     throw new FalLlmAuthError(`Unauthorized: HTTP 401 from ${endpoint}: ${responseText}`);
    }
    throw new FalLlmError(responseStatus, "API_ERROR", responseText, responseText);
   }

   break;
  }

  let parsed: Record<string, unknown>;
  try {
   parsed = JSON.parse(responseText) as Record<string, unknown>;
  } catch {
   throw new FalLlmParseError("Invalid JSON response from fal LLM API", responseText);
  }

  // Extract text output from response
  let outputText = "";
  if (typeof parsed.output === "string") {
   outputText = parsed.output;
  } else if (Array.isArray(parsed.choices) && parsed.choices.length > 0) {
   const firstChoice = parsed.choices[0] as Record<string, unknown>;
   if (firstChoice && typeof firstChoice.message === "object" && firstChoice.message !== null) {
    const msgObj = firstChoice.message as Record<string, unknown>;
    if (typeof msgObj.content === "string") {
     outputText = msgObj.content;
    }
   } else if (typeof firstChoice?.text === "string") {
    outputText = firstChoice.text;
   }
  } else if (typeof parsed.text === "string") {
   outputText = parsed.text;
  } else if (typeof parsed.completion === "string") {
   outputText = parsed.completion;
  } else {
   throw new FalLlmParseError("No text output found in fal LLM response", responseText);
  }

  // Determine settled cost in cents
  let costCents: number;
  const usage = parsed.usage as Record<string, unknown> | undefined;
  if (usage && typeof usage.cost === "number") {
   // OpenRouter usage.cost is reported in dollars
   costCents = Math.round(usage.cost * 100 * 10_000) / 10_000;
  } else {
   costCents = modelQuoteCostCents(request.model, endpoint);
  }

  const admittedMaxCents = request.maxCentsPerCall ?? this.maxCentsPerCall;
  if (admittedMaxCents !== undefined && admittedMaxCents > 0 && costCents > admittedMaxCents) {
   throw new FalLlmCostExceededError(costCents, admittedMaxCents);
  }

  return {
   output: outputText,
   costCents,
   provider: endpoint,
   model: request.model,
   raw: parsed,
  };
 }
}
