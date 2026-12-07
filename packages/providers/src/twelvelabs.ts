/**
 * Twelve Labs Pegasus 1.5 Analysis Provider Client.
 *
 * Pegasus 1.5 provides video understanding directly from video URLs with no
 * pre-indexing requirement. It accepts up to 4 reference images inside the
 * prompt via prompt_v2 using <@image_name> placeholders, and supports
 * structured JSON output via response_format.
 *
 * Auth requires TWELVELABS_API_KEY. If the key is absent, client construction
 * throws MissingTwelveLabsApiKeyError immediately rather than degrading to a pass.
 */

import type { ProviderDescriptor } from "./registry.ts";
import { paidFetch } from "../../core/src/spend-authority.ts";

export const TWELVELABS_REVIEW_DESCRIPTOR: ProviderDescriptor = {
 id: "twelvelabs-pegasus",
 label: "Twelve Labs Pegasus Semantic Gate",
 capability: "review",
 models: [
  "twelvelabs-pegasus",
  "pegasus-1.5",
  "pegasus",
 ],
 credential: {
  envVar: "TWELVELABS_API_KEY",
  required: true,
 },
};

export class MissingTwelveLabsApiKeyError extends Error {
 constructor(
  message = "Twelve Labs API key is missing. Pass options.apiKey or set TWELVELABS_API_KEY."
 ) {
  super(message);
  this.name = "MissingTwelveLabsApiKeyError";
 }
}

export class TwelveLabsError extends Error {
 readonly status: number | undefined;
 readonly rawResponse: string | undefined;

 constructor(message: string, status?: number, rawResponse?: string) {
  super(message);
  this.name = "TwelveLabsError";
  this.status = status;
  this.rawResponse = rawResponse;
 }
}

export class TwelveLabsApiError extends TwelveLabsError {
 constructor(status: number, message: string, rawResponse?: string) {
  super(`Twelve Labs API error (${status}): ${message}`, status, rawResponse);
  this.name = "TwelveLabsApiError";
 }
}

export class TwelveLabsParseError extends TwelveLabsError {
 constructor(message: string, rawResponse?: string) {
  super(`Twelve Labs parse error: ${message}`, undefined, rawResponse);
  this.name = "TwelveLabsParseError";
 }
}

export class TwelveLabsValidationError extends TwelveLabsError {
 constructor(message: string) {
  super(`Twelve Labs validation error: ${message}`);
  this.name = "TwelveLabsValidationError";
 }
}

export interface PegasusReferenceImage {
 /**
  * Reference image identifier referenced inside prompt_v2 as <@name>.
  */
 readonly name: string;
 readonly url?: string | undefined;
 readonly base64?: string | undefined;
}

/** Exactly one video source must be supplied. */
export type PegasusVideoSource =
 | { readonly videoUrl: string; readonly videoBase64?: never }
 | { readonly videoUrl?: never; readonly videoBase64: string };

export type PegasusAnalyzeRequest<TSchema = Record<string, unknown>> = PegasusVideoSource & {
 /** Evaluation prompt text */
 readonly prompt: string;
 /** Up to 4 reference images with names referenced in prompt as <@name> */
 readonly referenceImages?: readonly PegasusReferenceImage[] | undefined;
 /** JSON schema for structured output enforcement */
 readonly responseSchema?: TSchema | undefined;
 /** Optional temperature (default: 0.0) */
 readonly temperature?: number | undefined;
 /** Optional maximum output tokens */
 readonly maxTokens?: number | undefined;
};

export interface PegasusAnalyzeResponse<T = unknown> {
 readonly id?: string | undefined;
 readonly finishReason?: string | undefined;
 readonly rawText: string;
 /** Parsed structured data conforming to responseSchema */
 readonly data: T;
 readonly usage?: {
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
 } | undefined;
}

export interface PegasusVerdictPayload {
 readonly result: "pass" | "fail";
 readonly confidence: number;
 readonly reason: string;
 readonly detectedDefects?: readonly string[] | undefined;
}

export type PegasusVerdictRequest = PegasusVideoSource & {
 readonly prompt: string;
 readonly passCriteria: string;
 readonly failIndicators?: readonly string[] | undefined;
 readonly referenceImages?: readonly PegasusReferenceImage[] | undefined;
 readonly minConfidence?: number | undefined;
 readonly temperature?: number | undefined;
 readonly maxTokens?: number | undefined;
};

export interface PegasusVerdictResult {
 readonly ok: boolean;
 readonly passed: boolean;
 readonly status: "pass" | "reject";
 readonly confidence: number;
 readonly reason: string;
 readonly detectedDefects: readonly string[];
 readonly failures: readonly string[];
 readonly rawText: string;
 readonly id?: string | undefined;
}

export interface TwelveLabsConfig {
 readonly apiKey?: string | undefined;
 readonly baseUrl?: string | undefined;
 readonly modelName?: string | undefined;
 readonly fetchFn?: typeof fetch | undefined;
 readonly requestTimeoutMs?: number | undefined;
}

export const VERDICT_JSON_SCHEMA = {
 type: "object",
 properties: {
  result: {
   type: "string",
   enum: ["pass", "fail"],
  },
  confidence: {
   type: "number",
   minimum: 0.0,
   maximum: 1.0,
  },
  reason: {
   type: "string",
  },
  detectedDefects: {
   type: "array",
   items: { type: "string" },
  },
 },
 required: ["result", "confidence", "reason"],
 additionalProperties: false,
} as const;

export class TwelveLabsClient {
 readonly id = "twelvelabs-pegasus";
 private readonly apiKey: string;
 private readonly baseUrl: string;
 private readonly modelName: string;
 private readonly fetchFn: typeof fetch;
 private readonly requestTimeoutMs: number;

 constructor(config: TwelveLabsConfig = {}) {
  const key = config.apiKey ?? process.env["TWELVELABS_API_KEY"];
  if (!key || key.trim() === "") {
   throw new MissingTwelveLabsApiKeyError();
  }
  this.apiKey = key.trim();
  this.baseUrl = (config.baseUrl ?? "https://api.twelvelabs.io/v1.3").replace(/\/+$/, "");
  this.modelName = config.modelName ?? "pegasus1.5";
  this.fetchFn = config.fetchFn ?? fetch;
  this.requestTimeoutMs = config.requestTimeoutMs ?? 60_000;
 }

 async analyze<T = unknown>(req: PegasusAnalyzeRequest): Promise<PegasusAnalyzeResponse<T>> {
  const hasUrl = typeof req.videoUrl === "string" && req.videoUrl.trim() !== "";
  const hasBase64 = typeof req.videoBase64 === "string" && req.videoBase64.trim() !== "";
  if (hasUrl === hasBase64) {
   throw new TwelveLabsValidationError("Provide exactly one of videoUrl or videoBase64 for Twelve Labs Pegasus analysis.");
  }
  // https://docs.twelvelabs.io/api-reference/analyze-videos/analyze
  // The base64-encoded video is limited to 30 MB; decoded images to 20 MB.
  if (hasBase64 && req.videoBase64!.length > 30_000_000) {
   throw new TwelveLabsValidationError("videoBase64 exceeds the 30 MB encoded video limit.");
  }
  if (!req.prompt || req.prompt.trim() === "") {
   throw new TwelveLabsValidationError("prompt is required for Twelve Labs Pegasus analysis.");
  }

  const videoInput = hasUrl
   ? { type: "url", url: req.videoUrl }
   : { type: "base64_string", base64_string: req.videoBase64 };
  const body: Record<string, unknown> = {
   model_name: this.modelName,
   video: videoInput,
   stream: false,
   temperature: req.temperature ?? 0.0,
  };

  if (req.maxTokens !== undefined) {
   body.max_tokens = req.maxTokens;
  }

  if (req.responseSchema) {
   body.response_format = {
    type: "json_schema",
    json_schema: req.responseSchema,
   };
  }

  if (req.referenceImages && req.referenceImages.length > 0) {
   if (req.referenceImages.length > 4) {
    throw new TwelveLabsValidationError(
     `Pegasus 1.5 accepts at most 4 reference images; received ${req.referenceImages.length}.`
    );
   }

   const mediaSources = req.referenceImages.map((img) => {
    if (!img.name || img.name.trim() === "") {
     throw new TwelveLabsValidationError("Each reference image must have a non-empty name.");
    }
    const source: Record<string, unknown> = {
     name: img.name,
     media_type: "image",
    };
    if (img.url) {
     source.url = img.url;
    } else if (img.base64) {
     source.base64_string = img.base64;
     const padding = img.base64.endsWith("==") ? 2 : img.base64.endsWith("=") ? 1 : 0;
     const decodedBytes = Math.floor(img.base64.length * 3 / 4) - padding;
     if (decodedBytes > 20_000_000) {
      throw new TwelveLabsValidationError(`Reference image '${img.name}' exceeds the 20 MB decoded image limit.`);
     }
    } else {
     throw new TwelveLabsValidationError(
      `Reference image '${img.name}' must provide either url or base64.`
     );
    }
    return source;
   });
   body.prompt_v2 = {
    input_text: req.prompt,
    media_sources: mediaSources,
   };
  } else {
   body.prompt = req.prompt;
  }

  let response: Response;
  try {
   response = await paidFetch(
    "twelvelabs.analysis",
    `${this.baseUrl}/analyze`,
    {
     method: "POST",
     headers: {
      "x-api-key": this.apiKey,
      "Content-Type": "application/json",
     },
     body: JSON.stringify(body),
     signal: AbortSignal.timeout(this.requestTimeoutMs),
    },
    this.fetchFn
   );
  } catch (err: unknown) {
   const msg = err instanceof Error ? err.message : String(err);
   throw new TwelveLabsApiError(0, `Network request failed: ${msg}`);
  }

  const rawText = await response.text();

  if (response.status !== 200) {
   let msg = `HTTP status ${response.status}`;
   try {
    const errJson = JSON.parse(rawText) as {
     readonly message?: string;
     readonly error?: { readonly message?: string };
    };
    if (errJson.message) {
     msg = errJson.message;
    } else if (errJson.error?.message) {
     msg = errJson.error.message;
    }
   } catch {
    // use default HTTP status message
   }
   throw new TwelveLabsApiError(response.status, msg, rawText);
  }

  let parsedResponse: {
   readonly id?: string;
   readonly data?: unknown;
   readonly finish_reason?: string;
   readonly usage?: {
    readonly input_tokens?: number;
    readonly output_tokens?: number;
   };
  };

  try {
   parsedResponse = JSON.parse(rawText) as typeof parsedResponse;
  } catch (err: unknown) {
   throw new TwelveLabsParseError(
    `Invalid response JSON: ${err instanceof Error ? err.message : String(err)}`,
    rawText
   );
  }

  if (parsedResponse.finish_reason === "length") {
   throw new TwelveLabsParseError(
    "Twelve Labs response truncated due to output token limit (finish_reason: length)",
    rawText
   );
  }

  if (parsedResponse.data === undefined || parsedResponse.data === null) {
   throw new TwelveLabsParseError("Twelve Labs response missing 'data' field", rawText);
  }

  let structuredData: T;
  if (typeof parsedResponse.data === "string") {
   const trimmed = parsedResponse.data.trim();
   if (req.responseSchema || trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
     structuredData = JSON.parse(parsedResponse.data) as T;
    } catch (err: unknown) {
     throw new TwelveLabsParseError(
      `Failed to parse structured JSON from response data: ${err instanceof Error ? err.message : String(err)}`,
      rawText
     );
    }
   } else {
    structuredData = parsedResponse.data as unknown as T;
   }
  } else {
   structuredData = parsedResponse.data as T;
  }

  return {
   id: parsedResponse.id,
   finishReason: parsedResponse.finish_reason,
   rawText,
   data: structuredData,
   usage: parsedResponse.usage
    ? {
     inputTokens: parsedResponse.usage.input_tokens,
     outputTokens: parsedResponse.usage.output_tokens,
    }
    : undefined,
  };
 }

 async analyzeVerdict(req: PegasusVerdictRequest): Promise<PegasusVerdictResult> {
  const minConfidence = req.minConfidence ?? 0.75;
  const failIndicatorsList = (req.failIndicators ?? [])
   .map((item) => `- ${item}`)
   .join("\n");

  const fullPrompt = [
   "Evaluate the provided video clip against the following rubric clause.",
   "",
   "Evaluation Prompt:",
   req.prompt,
   "",
   "Pass Criteria:",
   req.passCriteria,
   "",
   "Fail Indicators:",
   failIndicatorsList.length > 0 ? failIndicatorsList : "None specified",
   "",
   "Provide your verdict in structured JSON conforming to the schema:",
   '- result: "pass" if the clip meets all pass criteria and exhibits none of the fail indicators; otherwise "fail".',
   "- confidence: float from 0.0 to 1.0 reflecting visual clarity and certainty.",
   "- reason: concise explanation of observed visual evidence.",
   "- detectedDefects: list of observed defect indicator descriptions (empty if none).",
  ].join("\n");

  const analysis = await this.analyze<PegasusVerdictPayload>({
   ...(req.videoUrl !== undefined ? { videoUrl: req.videoUrl } : { videoBase64: req.videoBase64 }),
   prompt: fullPrompt,
   referenceImages: req.referenceImages,
   responseSchema: VERDICT_JSON_SCHEMA,
   temperature: req.temperature ?? 0.0,
   maxTokens: req.maxTokens ?? 1024,
  });

  const payload = analysis.data;
  if (!payload || typeof payload !== "object") {
   throw new TwelveLabsParseError("Parsed verdict payload is not an object", analysis.rawText);
  }

  if (payload.result !== "pass" && payload.result !== "fail") {
   throw new TwelveLabsParseError(
    `Verdict result must be 'pass' or 'fail', got '${String(payload.result)}'`,
    analysis.rawText
   );
  }

  const confidence = typeof payload.confidence === "number" ? payload.confidence : 0.0;
  const reason = typeof payload.reason === "string" ? payload.reason : "";
  const detectedDefects = Array.isArray(payload.detectedDefects)
   ? payload.detectedDefects.map(String)
   : [];

  const failures: string[] = [];
  if (payload.result === "fail") {
   failures.push(`clause_failed: ${reason}`);
  } else if (confidence < minConfidence) {
   failures.push(
    `low_confidence: Model confidence ${confidence} is below required threshold ${minConfidence}`
   );
  }

  const ok = failures.length === 0;

  return {
   ok,
   passed: ok,
   status: ok ? "pass" : "reject",
   confidence,
   reason,
   detectedDefects,
   failures,
   rawText: analysis.rawText,
   id: analysis.id,
  };
 }
}
