import { createHash } from "node:crypto";
import { finishBoundedFreeResponse, freeSendSubject, openAIResponsesInputCount, paidFetch, type ArmFreeSend, type FetchImpl } from "../../core/src/spend-authority.ts";
import type { TextModelFacts } from "./text-model-facts.ts";

/**
 * Text transports for the hosted change interpreter. Preparation makes no network
 * call. Free counts use bounded send permits; paid requests use paidFetch.
 */

/** The output cap every interpretation request sends (L77). The pricing module carries the same value; a test pins them equal. */
export const TEXT_OUTPUT_CAP = 4096;

const RESPONSE_LIMIT_BYTES = 128 * 1024;
const COUNT_LIMIT_BYTES = 64 * 1024;
const COUNT_TIMEOUT_MS = 30_000;
const SEND_TIMEOUT_MS = 90_000;
const GEMINI_MODELS = "https://generativelanguage.googleapis.com/v1beta/models/";

export type TextEndpointId = "openai.responses" | "gemini.generate-content";

/** User content only. A file URI is a Gemini Files API resource, never a user-supplied URL. */
export type TextRequestPart =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "image"; readonly mediaType: string; readonly base64: string }
  | { readonly kind: "video" | "audio"; readonly mediaType: string; readonly fileUri: string };

export interface TextInterpretationRequest {
  readonly instructions: string;
  /** The user message as the caller serialized it. The transport sends it as data, never as an instruction. */
  readonly userMessage: string;
  readonly schemaName: string;
  readonly schema: Record<string, unknown>;
  /** Omitted for the existing interpreter, which sends userMessage as its only part. */
  readonly parts?: readonly TextRequestPart[];
  readonly maxOutputTokens?: number;
}

export interface TextRequestParameters {
  readonly outputCap: number;
  readonly thinkingDisabled: boolean;
  readonly schemaName: string;
}

export interface PreparedTextRequest {
  readonly provider: "openai" | "gemini";
  readonly model: string;
  readonly factsRevision: string;
  readonly endpointId: TextEndpointId;
  readonly url: string;
  readonly countUrl: string;
  readonly method: "POST";
  readonly body: string;
  readonly countBody: string;
  /** Hex SHA-256 of `body`, the form an operation transport carries. */
  readonly bodyDigest: string;
  readonly instructionsDigest: string;
  readonly schemaDigest: string;
  readonly parameters: TextRequestParameters;
  /** Binds the endpoint, URL, method, body digest, model, instructions, schema, parameters and facts revision. */
  readonly transportDigest: string;
}

export interface TextCountEvidence {
  readonly kind: "openai-responses-input-count-v1" | "gemini-count-tokens-v1";
  readonly provider: "openai" | "gemini";
  readonly model: string;
  readonly countBodyDigest: string;
  readonly receiptDigest: string;
  readonly factsRevision: string;
  readonly inputTokens: number;
  readonly rawReceipt: string;
  readonly evidenceDigest: string;
}

export type TextCountResult =
  | { readonly ok: true; readonly evidence: TextCountEvidence }
  | { readonly ok: false; readonly status: number | null; readonly reason: string };

export interface TextCountOptions {
  /** The account's saved key, resolved by the caller. The transport never stores it. */
  resolveCredential(): Promise<string | null>;
  /** Rechecks the caller's state around the count. */
  authorize(): Promise<void>;
  /** Arms an Archive-visible permit for the exact prepared count request. */
  arm: ArmFreeSend;
  fetchImpl?: FetchImpl;
}

export interface TextResponse {
  readonly provider: "openai" | "gemini";
  readonly model: string;
  readonly providerResponseId: string | null;
  /** The single answer text, or null when the answer is incomplete, refused or not a single text output. */
  readonly answer: string | null;
  /** The raw response bytes, kept for settlement. */
  readonly receipt: Uint8Array;
}

export type TextSendResult = { readonly ok: true; readonly response: TextResponse } | { readonly ok: false; readonly status: number };

export interface TextSendOptions {
  /** The account's saved key for this one request. It travels in a header and is never echoed in an error. */
  readonly apiKey: string;
  readonly fetchImpl?: FetchImpl;
}

const sha256Hex = (bytes: string | Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const prefixed = (hex: string): string => `sha256:${hex}`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Key-sorted JSON, so an equal value always yields the same digest input. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isRecord(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

/**
 * Builds the exact wire bytes for one candidate's facts. No network call happens here. The request binds its model,
 * instructions digest, schema digest and parameters into the transport digest.
 */
export function prepareTextRequest(facts: TextModelFacts, request: TextInterpretationRequest): PreparedTextRequest {
  if (!facts.structuredOutput) throw new Error("text model has no structured output");
  if (typeof request.instructions !== "string" || request.instructions.length === 0) throw new Error("instructions are required");
  const parts = request.parts ?? [{ kind: "text" as const, text: request.userMessage }];
  if (parts.length === 0 || parts.some((part) => part.kind === "text" && (typeof part.text !== "string" || part.text.length === 0))) throw new Error("user content is required");
  const outputCap = request.maxOutputTokens ?? TEXT_OUTPUT_CAP;
  if (!Number.isSafeInteger(outputCap) || outputCap < 1 || outputCap > 16384 || outputCap > facts.limits.maxOutputTokens) throw new Error("output cap is invalid");
  for (const part of parts) {
    if (part.kind === "image" && (!/^image\/[a-z0-9.+-]+$/i.test(part.mediaType) || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(part.base64) || part.base64.length === 0 || Buffer.byteLength(part.base64, "base64") > 20_000_000)) throw new Error("image input is invalid or too large");
    if ((part.kind === "video" || part.kind === "audio") && (!new RegExp(`^${part.kind}/[a-z0-9.+-]+$`, "i").test(part.mediaType) || !/^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/files\/[A-Za-z0-9_-]+$/.test(part.fileUri))) throw new Error("file input is invalid");
    if (facts.provider === "openai" && (part.kind === "video" || part.kind === "audio")) throw new Error("OpenAI does not accept video or audio");
  }
  if (typeof request.schemaName !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(request.schemaName)) throw new Error("schema name is invalid");
  if (!isRecord(request.schema)) throw new Error("schema must be an object");

  const thinkingDisabled = !facts.thinking.boundedByOutputCap && facts.thinking.canDisable === true;
  const parameters: TextRequestParameters = { outputCap, thinkingDisabled, schemaName: request.schemaName };
  const instructionsDigest = prefixed(sha256Hex(request.instructions));
  const schemaDigest = prefixed(sha256Hex(canonical(request.schema)));

  let endpointId: TextEndpointId, url: string, countUrl: string, body: string, countBody: string;
  if (facts.provider === "openai") {
    // The count projection is exactly the fields the vendor counts: model, instructions, input and text (L77).
    const input = [{
      role: "user", content: parts.map((part) => {
        if (part.kind === "text") return { type: "input_text", text: part.text };
        if (part.kind === "image") return { type: "input_image", image_url: `data:${part.mediaType};base64,${part.base64}` };
        throw new Error("OpenAI does not accept video or audio");
      })
    }];
    const text = { format: { type: "json_schema", name: request.schemaName, strict: true, schema: request.schema } };
    countBody = JSON.stringify({ model: facts.model, instructions: request.instructions, input, text });
    body = JSON.stringify({
      model: facts.model, instructions: request.instructions, input, text,
      max_output_tokens: outputCap, service_tier: "default", truncation: "disabled", store: false,
      ...(thinkingDisabled ? { reasoning: { effort: "none" } } : {}),
    });
    endpointId = "openai.responses";
    url = "https://api.openai.com/v1/responses";
    countUrl = "https://api.openai.com/v1/responses/input_tokens";
  } else {
    const systemInstruction = { parts: [{ text: request.instructions }] };
    const contents = [{
      role: "user", parts: parts.map((part) => {
        if (part.kind === "text") return { text: part.text };
        if (part.kind === "image") return { inline_data: { mime_type: part.mediaType, data: part.base64 } };
        return { file_data: { mime_type: part.mediaType, file_uri: part.fileUri } };
      })
    }];
    body = JSON.stringify({
      systemInstruction, contents,
      generationConfig: {
        maxOutputTokens: outputCap, responseMimeType: "application/json", responseSchema: request.schema,
        ...(thinkingDisabled ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
      },
    });
    if (parts.some((part) => part.kind === "image") && Buffer.byteLength(body, "utf8") > 20_000_000) throw new Error("Gemini inline image request exceeds 20 MB");
    countBody = JSON.stringify({ generateContentRequest: { model: `models/${facts.model}`, systemInstruction, contents } });
    endpointId = "gemini.generate-content";
    url = `${GEMINI_MODELS}${encodeURIComponent(facts.model)}:generateContent`;
    countUrl = `${GEMINI_MODELS}${encodeURIComponent(facts.model)}:countTokens`;
  }

  const bodyDigest = sha256Hex(body);
  const transportDigest = prefixed(sha256Hex(canonical({
    endpointId, url, method: "POST", bodyDigest, model: facts.model, instructionsDigest, schemaDigest, parameters, factsRevision: facts.revision,
  })));
  Object.freeze(parameters);
  return Object.freeze({
    provider: facts.provider, model: facts.model, factsRevision: facts.revision, endpointId, url, countUrl, method: "POST",
    body, countBody, bodyDigest, instructionsDigest, schemaDigest, parameters, transportDigest,
  });
}

async function readBounded(response: Response, limit: number): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (; ;) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new Error("provider response too large");
    }
    chunks.push(part.value);
  }
  return Buffer.concat(chunks);
}

async function geminiCount(prepared: PreparedTextRequest, key: string, arm: ArmFreeSend, authorize: () => Promise<void>, fetchImpl: FetchImpl | undefined): Promise<Response> {
  const url = prepared.countUrl;
  if (url !== `${GEMINI_MODELS}${encodeURIComponent(prepared.model)}:countTokens`) throw new Error("invalid Gemini count URL");
  const init: RequestInit = { method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": key }, body: prepared.countBody, redirect: "error" };
  const permit = await arm(freeSendSubject("gemini.count", url, init));
  await permit.authorize();
  const signal = AbortSignal.any([permit.signal(), AbortSignal.timeout(COUNT_TIMEOUT_MS)]);
  const response = await (fetchImpl ?? fetch)(url, { ...init, signal });
  return finishBoundedFreeResponse(response, signal, permit, authorize, COUNT_LIMIT_BYTES);
}

/**
 * The vendor's free exact input count of the prepared request, without a paid
 * reservation. A bounded send permit covers its physical request.
 */
export async function countTextInput(prepared: PreparedTextRequest, options: TextCountOptions): Promise<TextCountResult> {
  await options.authorize();
  const key = await options.resolveCredential();
  if (!key) return { ok: false, status: null, reason: "no credential" };
  const response = prepared.provider === "openai"
    ? await openAIResponsesInputCount(prepared.countBody, key, { kind: "studio", arm: options.arm, authorize: options.authorize }, options.fetchImpl)
    : await geminiCount(prepared, key, options.arm, options.authorize, options.fetchImpl);
  if (!response.ok) return { ok: false, status: response.status, reason: "count refused" };
  const raw = await readBounded(response, COUNT_LIMIT_BYTES);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return { ok: false, status: response.status, reason: "count receipt is not JSON" }; }
  if (!isRecord(parsed)) return { ok: false, status: response.status, reason: "count receipt is not an object" };
  const inputTokens = prepared.provider === "openai"
    ? (parsed["object"] === "response.input_tokens" ? parsed["input_tokens"] : undefined)
    : parsed["totalTokens"];
  if (typeof inputTokens !== "number" || !Number.isSafeInteger(inputTokens) || inputTokens < 0) return { ok: false, status: response.status, reason: "count has no whole input total" };
  await options.authorize();
  const record = {
    kind: prepared.provider === "openai" ? "openai-responses-input-count-v1" as const : "gemini-count-tokens-v1" as const,
    provider: prepared.provider, model: prepared.model,
    countBodyDigest: prefixed(sha256Hex(prepared.countBody)), receiptDigest: prefixed(sha256Hex(raw)),
    factsRevision: prepared.factsRevision, inputTokens, rawReceipt: text,
  };
  return { ok: true, evidence: { ...record, evidenceDigest: prefixed(sha256Hex(JSON.stringify(record))) } };
}

function openAIAnswer(root: Record<string, unknown>): string | null {
  if (root["status"] !== "completed" || !Array.isArray(root["output"])) return null;
  const texts: string[] = [];
  let refused = false;
  for (const item of root["output"]) {
    if (!isRecord(item)) { refused = true; continue; }
    if (item["type"] === "reasoning") continue;
    if (item["type"] !== "message" || !Array.isArray(item["content"])) { refused = true; continue; }
    for (const part of item["content"]) {
      if (isRecord(part) && part["type"] === "output_text" && typeof part["text"] === "string") texts.push(part["text"]);
      else refused = true;
    }
  }
  return !refused && texts.length === 1 ? texts[0]! : null;
}

function geminiAnswer(root: Record<string, unknown>): string | null {
  const candidates = root["candidates"];
  if (!Array.isArray(candidates) || candidates.length !== 1 || !isRecord(candidates[0])) return null;
  const candidate = candidates[0];
  if (candidate["finishReason"] !== "STOP") return null;
  const content = candidate["content"];
  if (!isRecord(content) || !Array.isArray(content["parts"]) || content["parts"].length !== 1) return null;
  const part = content["parts"][0];
  return isRecord(part) && typeof part["text"] === "string" ? part["text"] : null;
}

/**
 * Sends the prepared request exactly once through paidFetch. It runs only inside a hosted operation scope, so the
 * permit allows this one request and refuses any second fetch. A network error propagates, and the caller treats the
 * operation as unknown. A refused status returns without an answer.
 */
export async function sendTextRequest(prepared: PreparedTextRequest, options: TextSendOptions): Promise<TextSendResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
  try {
    const headers = prepared.provider === "openai"
      ? { "content-type": "application/json", authorization: `Bearer ${options.apiKey}` }
      : { "content-type": "application/json", "x-goog-api-key": options.apiKey };
    const response = await paidFetch(prepared.endpointId, prepared.url, { method: "POST", headers, body: prepared.body, signal: controller.signal }, options.fetchImpl);
    if (!response.ok) {
      await response.body?.cancel();
      return { ok: false, status: response.status };
    }
    const receipt = await readBounded(response, RESPONSE_LIMIT_BYTES);
    let root: unknown;
    try { root = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(receipt)); } catch { throw new Error("invalid provider response"); }
    if (!isRecord(root)) throw new Error("invalid provider response");
    if (prepared.provider === "openai") {
      if (root["model"] !== prepared.model) throw new Error("provider model mismatch");
      const id = typeof root["id"] === "string" && root["id"].length <= 500 ? root["id"] : null;
      return { ok: true, response: { provider: "openai", model: prepared.model, providerResponseId: id, answer: openAIAnswer(root), receipt } };
    }
    const id = typeof root["responseId"] === "string" && root["responseId"].length <= 500 ? root["responseId"] : null;
    return { ok: true, response: { provider: "gemini", model: prepared.model, providerResponseId: id, answer: geminiAnswer(root), receipt } };
  } finally {
    clearTimeout(timer);
  }
}
