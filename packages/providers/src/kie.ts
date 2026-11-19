import type {
 GenerationOutcome,
 GenerationRequest,
 MusicGenerator,
 MusicRequest,
 Submission,
 VideoGenerator,
} from "../../core/src/ports.ts";
import { paidFetch } from "../../core/src/spend-authority.ts";
import type { ProviderDescriptor } from "./registry.ts";
import { responseContainsCredential } from "../../core/src/secret-scan.ts";
import { KIE_REQUEST_SHAPES, KIE_SHOT_VIDEO_MODEL } from "../../core/src/kie-request-shape.ts";

/** The executor authorizes before dispatch and durably records acknowledgement
 * or output before returning. Throws after dispatch have unknown cost. Quotes
 * and costs returned by these clients are estimates, not settlement evidence. */
export interface HostedProviderOperation {
 readonly accountId: string;
 readonly operationId: string;
 readonly credentialRevision: number;
 readonly execute: <T>(
  request: {
   readonly accountId: string; readonly operationId: string; readonly credentialRevision: number;
   readonly provider: string; readonly model: string; readonly maxCostCents: number | null; readonly phase: "submit" | "request"
  },
  dispatch: () => Promise<{ readonly value: T; readonly acknowledgement?: { readonly providerJobId: string } }>,
 ) => Promise<T>;
}

/** Credential-free wire bytes. Persist before quoting and dispatch unchanged. */
export interface PreparedProviderRequest {
 readonly endpointId: string;
 readonly url: string;
 readonly method: "POST";
 readonly body: string;
 readonly model: string;
 /** Estimate only; never a settlement or admission authority. */
 readonly maxCostCents: number | null;
}
export interface PreparedKieVideoRequest extends PreparedProviderRequest {
 readonly idempotencyKey: string;
 readonly submissionMaxCents: number | null;
}

function hostedRequest<T>(
 operation: HostedProviderOperation,
 request: { provider: string; model: string; maxCostCents: number | null; phase: "submit" | "request" },
 dispatch: () => Promise<{ value: T; acknowledgement?: { providerJobId: string } }>,
): Promise<T> {
 return operation.execute({
  accountId: operation.accountId, operationId: operation.operationId,
  credentialRevision: operation.credentialRevision, ...request,
 }, dispatch);
}

function validateHosted(config: KieConfig): void {
 if (config.credentialMode === "hosted" &&
  (!config.apiKey || !config.operation?.accountId || !config.operation.operationId || !Number.isSafeInteger(config.operation.credentialRevision) || config.operation.credentialRevision < 1 || !config.operation.execute)) {
  throw new KieError(401, "HOSTED_CONFIG", "Hosted KIE requires an account key and operation context", "");
 }
}

export class KieError extends Error {
 readonly status: number;
 readonly code: string | number;
 readonly responseBody: string;

 constructor(status: number, code: string | number, message: string, responseBody: string) {
  super(`KIE.ai API error (${status}, code: ${code}): ${message}`);
  this.name = "KieError";
  this.status = status;
  this.code = code;
  this.responseBody = responseBody;
 }
}

function safeKieError(error: unknown, credential: string): unknown {
 const message = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
 if (responseContainsCredential(message, credential) || (error instanceof KieError && responseContainsCredential(error.responseBody, credential))) {
  return new KieError(502, "UNSAFE_RESPONSE", "KIE response cannot be retained safely", "");
 }
 return error;
}

/** Hosted implementations must enforce HTTPS egress policy, redirect checks and size limits. */
export type HostedMediaDownloader = (url: string) => Promise<{ bytes: Uint8Array; mediaType: string }>;

export interface KiePollEvidence {
 readonly providerJobId: string;
 readonly httpStatus: number;
 /** Exact provider response bytes, before JSON parsing. */
 readonly responseBytes: Uint8Array;
}

async function readPollResponse(
 response: Response,
 providerJobId: string,
 credential: string,
 record: ((evidence: KiePollEvidence) => Promise<void>) | undefined,
): Promise<string> {
 if (responseContainsCredential(providerJobId, credential) || responseContainsCredential(response.statusText, credential)) throw new KieError(502, "UNSAFE_POLL_RESPONSE", "KIE poll response cannot be retained safely", "");
 if (!record) {
  const text = await response.text();
  if (responseContainsCredential(text, credential)) throw new KieError(502, "UNSAFE_POLL_RESPONSE", "KIE poll response cannot be retained safely", "");
  return text;
 }
 const maxBytes = 1024 * 1024;
 const reader = response.body?.getReader();
 const chunks: Uint8Array[] = [];
 let size = 0;
 if (reader) {
  try {
   while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.byteLength;
    if (size > maxBytes) {
     await reader.cancel().catch(() => { });
     throw new KieError(502, "POLL_RESPONSE_TOO_LARGE", "KIE poll response exceeds the evidence limit", "");
    }
    chunks.push(chunk.value);
   }
  } finally {
   reader.releaseLock();
  }
 }
 const bytes = new Uint8Array(size);
 let offset = 0;
 for (const chunk of chunks) {
  bytes.set(chunk, offset);
  offset += chunk.byteLength;
 }
 const text = new TextDecoder().decode(bytes);
 if (responseContainsCredential(text, credential)) throw new KieError(502, "UNSAFE_POLL_RESPONSE", "KIE poll response cannot be retained safely", "");
 await record({ providerJobId, httpStatus: response.status, responseBytes: bytes });
 return text;
}

export interface KieConfig {
 readonly apiKey?: string | undefined;
 readonly credentialMode?: "local" | "hosted" | "prepare";
 readonly operation?: HostedProviderOperation;
 /** Publish or resolve an account-owned artifact digest to a provider-readable URL. */
 readonly resolveAssetUrl?: (digest: string) => Promise<string>;
 /** Server-owned durable evidence sink; callback failure fails the poll. */
 readonly recordPollEvidence?: (evidence: KiePollEvidence) => Promise<void>;
 /** Trusted server media broker; never send provider URLs directly to privileged fetch. */
 readonly downloadMedia?: HostedMediaDownloader;
 readonly baseUrl?: string | undefined;
 /**
  * Cost in cents per KIE credit.
  * KIE.ai list price is approximately $0.005 per credit = 0.5 cents per credit.
  */
 readonly centsPerCredit?: number | undefined;
 /**
  * Optional callback URL for KIE music generation. Modern music jobs may be
  * polled without one; the legacy local V4 route keeps its existing default.
  */
 readonly callbackUrl?: string | undefined;
 /** Optional polling interval in ms (default 3000ms). */
 readonly pollIntervalMs?: number | undefined;
 /** Optional polling timeout in ms (default 5 minutes). */
 readonly pollTimeoutMs?: number | undefined;
}

/**
 * Conservative maximum cost admitted before a KIE video submission.
 *
 * This is public because the spend ledger must reserve BEFORE submit. Returning
 * a ceiling only after KIE has accepted the paid task would make the cap
 * decorative. The same function is used by submit(), so quote and charge-path
 * cannot drift.
 */
export function kieVideoMaxCostCents(model: string, centsPerCredit = 0.5): number {
 const credits = model.startsWith("veo") ? 200 : 80;
 return Math.round(credits * centsPerCredit);
}

export const KIE_VIDEO_DESCRIPTOR: ProviderDescriptor = {
 id: "kie-video",
 label: "KIE Video Generator",
 capability: "video",
 models: [
  "wan/2-5-text-to-video",
  "wan/2-7-image-to-video",
  "veo3",
  "veo3_fast",
  "veo3_lite",
  "kling/v1-5-text-to-video",
  "kling/v2-text-to-video",
  KIE_SHOT_VIDEO_MODEL,
  "bytedance/seedance-2",
 ],
 credential: {
  envVar: "KIE_API_KEY",
  required: true,
 },
 capabilities: {
  textToVideo: true,
  imageToVideo: true,
  startFrameConditioning: true,
  endFrameConditioning: false,
  elementBinding: false,
  stockRetrieval: false,
  lipSync: false,
  durationLimits: {
   minSeconds: 5,
   maxSeconds: 15,
  },
  resolutionLimits: {
   maxWidth: 1920,
   maxHeight: 1080,
   supportedResolutions: ["720p", "1080p"],
   supportedAspectRatios: ["16:9", "9:16", "1:1"],
  },
 },
 modelCapabilities: {
  [KIE_SHOT_VIDEO_MODEL]: {
   textToVideo: true,
   imageToVideo: true,
   startFrameConditioning: true,
   endFrameConditioning: true,
   elementBinding: true,
   stockRetrieval: false,
   lipSync: false,
   durationLimits: { minSeconds: KIE_REQUEST_SHAPES[KIE_SHOT_VIDEO_MODEL].minSeconds, maxSeconds: KIE_REQUEST_SHAPES[KIE_SHOT_VIDEO_MODEL].maxSeconds },
   resolutionLimits: { maxWidth: 1920, maxHeight: 1080 },
  },
  "wan/2-5-text-to-video": {
   textToVideo: true,
   imageToVideo: false,
   startFrameConditioning: false,
   endFrameConditioning: false,
   elementBinding: false,
   stockRetrieval: false,
   lipSync: false,
   durationLimits: { minSeconds: 5, maxSeconds: 15 },
   resolutionLimits: { maxWidth: 1920, maxHeight: 1080 },
  },
  "wan/2-7-image-to-video": {
   textToVideo: false,
   imageToVideo: true,
   startFrameConditioning: true,
   endFrameConditioning: false,
   elementBinding: false,
   stockRetrieval: false,
   lipSync: false,
   durationLimits: { minSeconds: 5, maxSeconds: 15 },
   resolutionLimits: { maxWidth: 1920, maxHeight: 1080 },
  },
  "kling/v1-5-text-to-video": {
   textToVideo: true,
   imageToVideo: false,
   startFrameConditioning: false,
   endFrameConditioning: false,
   elementBinding: false,
   stockRetrieval: false,
   lipSync: false,
   durationLimits: { minSeconds: 5, maxSeconds: 10 },
   resolutionLimits: { maxWidth: 1920, maxHeight: 1080 },
  },
  "kling/v2-text-to-video": {
   textToVideo: true,
   imageToVideo: false,
   startFrameConditioning: false,
   endFrameConditioning: false,
   elementBinding: false,
   stockRetrieval: false,
   lipSync: false,
   durationLimits: { minSeconds: 5, maxSeconds: 10 },
   resolutionLimits: { maxWidth: 1920, maxHeight: 1080 },
  },
  "veo3": {
   textToVideo: true,
   imageToVideo: true,
   startFrameConditioning: true,
   endFrameConditioning: false,
   elementBinding: false,
   stockRetrieval: false,
   lipSync: false,
   durationLimits: { minSeconds: 5, maxSeconds: 8 },
   resolutionLimits: { maxWidth: 1920, maxHeight: 1080 },
  },
  "veo3_fast": {
   textToVideo: true,
   imageToVideo: true,
   startFrameConditioning: true,
   endFrameConditioning: false,
   elementBinding: false,
   stockRetrieval: false,
   lipSync: false,
   durationLimits: { minSeconds: 5, maxSeconds: 8 },
   resolutionLimits: { maxWidth: 1920, maxHeight: 1080 },
  },
  "veo3_lite": {
   textToVideo: true,
   imageToVideo: true,
   startFrameConditioning: true,
   endFrameConditioning: false,
   elementBinding: false,
   stockRetrieval: false,
   lipSync: false,
   durationLimits: { minSeconds: 5, maxSeconds: 8 },
   resolutionLimits: { maxWidth: 1920, maxHeight: 1080 },
  },
  "bytedance/seedance-2": {
   textToVideo: true,
   imageToVideo: true,
   startFrameConditioning: true,
   endFrameConditioning: false,
   elementBinding: false,
   stockRetrieval: false,
   lipSync: false,
   durationLimits: { minSeconds: 3, maxSeconds: 10 },
   resolutionLimits: { maxWidth: 1920, maxHeight: 1080 },
  },
 },
};

export const KIE_MUSIC_DESCRIPTOR: ProviderDescriptor = {
 id: "kie-music",
 label: "KIE Suno Music Generator",
 capability: "music",
 models: ["suno/v6", "suno/v6_mini", "suno/v6_wild"],
 credential: {
  envVar: "KIE_API_KEY",
  required: true,
 },
};

export class KieVideoGenerator implements VideoGenerator {
 readonly id = "kie-video";
 readonly models = [
  "wan/2-5-text-to-video",
  "wan/2-7-image-to-video",
  "veo3",
  "veo3_fast",
  "veo3_lite",
  "kling/v1-5-text-to-video",
  "kling/v2-text-to-video",
  KIE_SHOT_VIDEO_MODEL,
  "bytedance/seedance-2",
 ] as const;

 private readonly apiKey: string | undefined;
 private readonly baseUrl: string;
 private readonly centsPerCredit: number;
 private readonly operation: HostedProviderOperation | undefined;
 private readonly resolveAssetUrl: KieConfig["resolveAssetUrl"];
 private readonly recordPollEvidence: KieConfig["recordPollEvidence"];
 private readonly hosted: boolean;
 private readonly downloadMedia: HostedMediaDownloader | undefined;

 constructor(config: KieConfig = {}) {
  validateHosted(config);
  this.apiKey = config.credentialMode === "prepare" ? undefined :
   config.credentialMode === "hosted" ? config.apiKey : config.apiKey ?? process.env.KIE_API_KEY;
  this.operation = config.operation;
  this.resolveAssetUrl = config.resolveAssetUrl;
  this.recordPollEvidence = config.recordPollEvidence;
  this.hosted = config.credentialMode === "hosted";
  this.downloadMedia = config.downloadMedia;
  this.baseUrl = config.baseUrl ?? "https://api.kie.ai";
  this.centsPerCredit = config.centsPerCredit ?? 0.5;
 }

 /**
  * Returns documented per-model shot ceiling in seconds.
  */
 maxShotSeconds(model: string): number {
  switch (model) {
   case KIE_SHOT_VIDEO_MODEL:
    return KIE_REQUEST_SHAPES[KIE_SHOT_VIDEO_MODEL].maxSeconds;
   case "wan/2-7-image-to-video":
    return 15;
   case "wan/2-5-text-to-video":
    return 10;

   case "veo3":
   case "veo3_fast":
   case "veo3_lite":
    // Citing https://docs.kie.ai/veo3-api/generate-veo-3-video: Google Veo 3.1 baseline
    // maximum single generation duration is 8 seconds. Beyond 8s requires extension API.
    return 8;

   case "kling/v1-5-text-to-video":
   case "kling/v2-text-to-video":
    // Citing https://docs.kie.ai/market/kling/kling-3-0: Kling standard single generation
    // duration enum/range has a 10s ceiling (5s or 10s).
    return 10;

   case "bytedance/seedance-2":
    // Citing https://docs.kie.ai/market/bytedance/seedance-2: Seedance 2 supports durations up to 15s.
    return 15;

   default:
    // UNVERIFIED: conservative 5-second floor for unknown video models on KIE.ai.
    return 5;
  }
 }

 async prepareSubmission(model: string, req: GenerationRequest, idempotencyKey: string): Promise<PreparedKieVideoRequest> {

  const maxSeconds = this.maxShotSeconds(model);
  const requestedSeconds = req.frames / Math.max(1, req.fps);
  const documentedModel = model === KIE_SHOT_VIDEO_MODEL || model === "wan/2-7-image-to-video";
  const minimumSeconds = model === KIE_SHOT_VIDEO_MODEL ? KIE_REQUEST_SHAPES[KIE_SHOT_VIDEO_MODEL].minSeconds : 2;
  if (documentedModel && (!Number.isInteger(requestedSeconds) || requestedSeconds < minimumSeconds || requestedSeconds > maxSeconds)) {
   throw new KieError(400, "UNSUPPORTED_DURATION", `${model} requires an integer duration from ${minimumSeconds} to ${maxSeconds} seconds`, "");
  }
  const targetDuration = documentedModel ? requestedSeconds : Math.min(maxSeconds, Math.max(5, Math.round(requestedSeconds)));

  let aspectRatio = "16:9";
  if (typeof req.settings["aspect_ratio"] === "string") {
   aspectRatio = req.settings["aspect_ratio"];
  } else if (req.width && req.height) {
   const ratio = req.width / req.height;
   if (ratio < 0.8) {
    aspectRatio = "9:16";
   } else if (ratio >= 0.8 && ratio <= 1.2) {
    aspectRatio = "1:1";
   } else {
    aspectRatio = "16:9";
   }
  }

  const resolution = req.width >= 1920 || req.height >= 1920 ? "1080p" : "720p";

  const refs = req.referenceImages;
  const elements = req.elements ?? [];
  if (refs.length > 0 && model !== KIE_SHOT_VIDEO_MODEL && model !== "wan/2-7-image-to-video") {
   throw new KieError(400, "UNSUPPORTED_REFERENCE_IMAGES", `${model} has no supported reference image mapping in this client`, "");
  }
  if (elements.length > 0 && model !== KIE_SHOT_VIDEO_MODEL) {
   throw new KieError(400, "UNSUPPORTED_ELEMENTS", `${model} does not support this client's element mapping`, "");
  }
  if (refs.length > 2) throw new KieError(400, "TOO_MANY_REFERENCE_IMAGES", `${model} supports at most first and last frame`, "");
  if (elements.length > 3) throw new KieError(400, "TOO_MANY_ELEMENTS", "Kling 3 supports at most three elements", "");
  if (model === KIE_SHOT_VIDEO_MODEL && req.seed !== null) {
   throw new KieError(400, "UNSUPPORTED_SEED", "Kling 3 does not document a seed parameter", "");
  }
  if (model !== KIE_SHOT_VIDEO_MODEL && req.settings["sound"] === true) {
   throw new KieError(400, "UNSUPPORTED_NATIVE_AUDIO", `${model} has no supported native sound mapping in this client`, "");
  }
  if ((refs.length > 0 || elements.length > 0) && !this.resolveAssetUrl) {
   throw new KieError(400, "ASSET_RESOLVER_REQUIRED", "Reference and element artifacts require an account-scoped asset resolver", "");
  }
  const resolve = async (digest: string): Promise<string> => {
   const url = await this.resolveAssetUrl!(digest);
   let protocol: string;
   try { protocol = new URL(url).protocol; } catch { protocol = ""; }
   if (protocol !== "https:" && protocol !== "http:") {
    throw new KieError(400, "INVALID_ASSET_URL", "Resolved asset must have an HTTP(S) URL", "");
   }
   return url;
  };
  let payloadInput: Record<string, unknown>;
  if (model === KIE_SHOT_VIDEO_MODEL) {
   for (const k of Object.keys(req.settings)) {
    if (!["aspect_ratio", "mode", "sound"].includes(k)) throw new KieError(400, "UNSUPPORTED_SETTING", `Kling 3 setting '${k}' is not supported`, "");
   }
   const sound = req.settings["sound"] ?? false;
   const mode = req.settings["mode"] ?? (resolution === "1080p" ? "pro" : "std");
   if (typeof sound !== "boolean" || (mode !== "std" && mode !== "pro" && mode !== "4K") || !(KIE_REQUEST_SHAPES[KIE_SHOT_VIDEO_MODEL].aspectRatios as readonly string[]).includes(aspectRatio)) {
    throw new KieError(400, "INVALID_KLING_SETTINGS", "Invalid Kling 3 sound, mode, or aspect ratio", "");
   }
   const prompt = req.negativePrompt ? `${req.prompt}\nAvoid: ${req.negativePrompt}` : req.prompt;
   const names = new Set<string>();
   for (const element of elements) {
    const name = element.name.replace(/^@/, "");
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (!name || names.has(name) || !new RegExp(`@${escaped}(?![a-zA-Z0-9_])`).test(prompt)) {
     throw new KieError(400, "INVALID_ELEMENT_NAME", `Element '${element.name}' must be unique and referenced in the prompt`, "");
    }
    names.add(name);
    if (!element.video && (element.images.length < 2 || element.images.length > 4)) {
     throw new KieError(400, "INVALID_ELEMENT_IMAGES", "Kling 3 image elements require two to four images", "");
    }
   }
   if (prompt.length > KIE_REQUEST_SHAPES[KIE_SHOT_VIDEO_MODEL].maxPromptChars) throw new KieError(400, "PROMPT_TOO_LONG", "Kling 3 permits at most 2500 prompt characters", "");
   const imageUrls = await Promise.all(refs.map(resolve));
   const klingElements = await Promise.all(elements.map(async (element) => ({
    name: element.name.replace(/^@/, ""),
    description: element.description,
    element_input_urls: await Promise.all((element.video ? [element.video] : element.images).map(resolve)),
   })));
   payloadInput = { prompt, duration: String(targetDuration), aspect_ratio: aspectRatio, mode, sound, multi_shots: false };
   if (imageUrls.length) payloadInput["image_urls"] = imageUrls;
   if (klingElements.length) payloadInput["kling_elements"] = klingElements;
  } else {
   payloadInput = { prompt: req.prompt, duration: model === "wan/2-7-image-to-video" ? targetDuration : String(targetDuration), aspect_ratio: aspectRatio, resolution };
   if (req.negativePrompt) payloadInput["negative_prompt"] = req.negativePrompt;
   if (typeof req.seed === "number") payloadInput["seed"] = req.seed;
   for (const [k, v] of Object.entries(req.settings)) {
    if (k === "sound" && model === "wan/2-7-image-to-video") continue;
    if (k !== "aspect_ratio" && k !== "resolution") payloadInput[k] = v;
   }
   if (model !== "wan/2-7-image-to-video" && "driving_audio_url" in req.settings) {
    throw new KieError(400, "UNSUPPORTED_DRIVING_AUDIO", `${model} has no supported driving audio mapping in this client`, "");
   }
   if (model === "wan/2-7-image-to-video") {
    delete payloadInput["aspect_ratio"];
    if (refs.length && ("first_frame_url" in req.settings || "last_frame_url" in req.settings)) {
     throw new KieError(400, "CONFLICTING_REFERENCE_IMAGES", "Reference digests cannot be combined with frame URL settings", "");
    }
    const imageUrls = await Promise.all(refs.map(resolve));
    if (imageUrls[0]) payloadInput["first_frame_url"] = imageUrls[0];
    if (imageUrls[1]) payloadInput["last_frame_url"] = imageUrls[1];
    if (!payloadInput["first_frame_url"] && !payloadInput["first_clip_url"]) {
     throw new KieError(400, "MISSING_REFERENCE_IMAGE", "Wan 2.7 requires a first frame or first clip", "");
    }
   }
  }

  const maxCostCents = kieVideoMaxCostCents(model, this.centsPerCredit);
  return Object.freeze({
   endpointId: "kie.video", url: `${this.baseUrl}/api/v1/jobs/createTask`, method: "POST",
   body: JSON.stringify({ model, input: payloadInput }), model, maxCostCents,
   idempotencyKey, submissionMaxCents: documentedModel ? null : maxCostCents,
  });
 }

 async submit(model: string, req: GenerationRequest, idempotencyKey: string): Promise<Submission> {
  return this.submitPrepared(await this.prepareSubmission(model, req, idempotencyKey));
 }

 async submitPrepared(request: PreparedKieVideoRequest): Promise<Submission> {
  const key = this.apiKey;
  if (!key) throw new KieError(401, "UNAUTHORIZED", "KIE_API_KEY is not configured", "");
  if (this.hosted && !this.downloadMedia) throw new KieError(500, "MEDIA_BROKER_REQUIRED", "Hosted video requires a safe media broker", "");
  const prepared = Object.freeze({ ...request });
  if (prepared.endpointId !== "kie.video" || prepared.method !== "POST") {
   throw new KieError(400, "INVALID_TRANSPORT", "Invalid KIE video transport", "");
  }
  const dispatch = async (): Promise<{ value: Submission; acknowledgement: { providerJobId: string } }> => {

   // Note on idempotency:
   // KIE.ai does not document native idempotency keys on /api/v1/jobs/createTask.
   // We send the Idempotency-Key header defensively, but KIE does not guarantee
   // server-side deduplication. Callers MUST persist the operation row and
   // idempotency key locally before invoking submit() to prevent duplicate charges.
   const res = await paidFetch(prepared.endpointId, prepared.url, {
    method: prepared.method,
    headers: {
     Authorization: `Bearer ${key}`,
     "Content-Type": "application/json",
     "Idempotency-Key": prepared.idempotencyKey,
    },
    body: prepared.body,
   });

   const responseText = await res.text();
   if (responseContainsCredential(responseText, key) || responseContainsCredential(res.statusText, key)) throw new KieError(502, "UNSAFE_RESPONSE", "KIE response cannot be retained safely", "");
   if (!res.ok) {
    throw new KieError(res.status, res.status, res.statusText, responseText);
   }

   let parsed: { code?: number; msg?: string; data?: { taskId?: string } };
   try {
    parsed = JSON.parse(responseText);
   } catch {
    throw new KieError(500, "INVALID_JSON", "KIE returned non-JSON response", responseText);
   }

   if (parsed.code !== 200 || !parsed.data?.taskId) {
    throw new KieError(res.status, parsed.code ?? 500, parsed.msg || "Failed to create task", responseText);
   }

   // An estimated credit price is not a vendor cap.
   const value: Submission = { providerJobId: parsed.data.taskId, maxCents: prepared.submissionMaxCents };
   return { value, acknowledgement: { providerJobId: value.providerJobId } };
  };
  try {
   if (this.operation) return await hostedRequest(this.operation, { provider: "kie.video", model: prepared.model, maxCostCents: prepared.maxCostCents, phase: "submit" }, dispatch);
   return (await dispatch()).value;
  } catch (error) { throw safeKieError(error, key); }
 }

 async poll(providerJobId: string): Promise<GenerationOutcome> {
  const key = this.apiKey;
  if (!key) {
   return {
    kind: "failed",
    reason: "KIE_API_KEY is not configured",
    retryable: false,
   };
  }
  if (responseContainsCredential(providerJobId, key)) throw new KieError(502, "UNSAFE_POLL_RESPONSE", "KIE poll response cannot be retained safely", "");

  const endpoint = `${this.baseUrl}/api/v1/jobs/recordInfo?taskId=${encodeURIComponent(providerJobId)}`;
  let res: Response;
  try {
   res = await paidFetch("kie.video", endpoint, {
    headers: {
     Authorization: `Bearer ${key}`,
    },
   });
  } catch (err) {
   return {
    kind: "failed",
    reason: responseContainsCredential(err instanceof Error ? err.message : String(err), key) ? "Network error polling KIE task" : `Network error polling KIE task: ${err instanceof Error ? err.message : String(err)}`,
    retryable: true,
   };
  }
  const responseText = await readPollResponse(res, providerJobId, key, this.recordPollEvidence);

  if (res.status === 429) {
   return { kind: "pending" };
  }

  if (res.status >= 500) {
   return {
    kind: "failed",
    reason: `KIE server error (${res.status}): ${res.statusText}`,
    retryable: true,
   };
  }


  if (!res.ok) {
   return {
    kind: "failed",
    reason: `KIE polling error (${res.status}): ${responseText}`,
    retryable: res.status === 408 || res.status === 503 || res.status === 504,
   };
  }

  let parsed: {
   code?: number;
   msg?: string;
   data?: {
    taskId?: string;
    state?: string;
    resultJson?: string;
    failCode?: string;
    failMsg?: string;
    creditsConsumed?: number;
   };
  };

  try {
   parsed = JSON.parse(responseText);
  } catch {
   return {
    kind: "failed",
    reason: `KIE returned invalid JSON while polling: ${responseText}`,
    retryable: true,
   };
  }

  const data = parsed.data;
  if (!data) {
   return {
    kind: "failed",
    reason: `KIE recordInfo returned no data: ${responseText}`,
    retryable: true,
   };
  }

  const state = (data.state || "").toLowerCase();

  if (state === "waiting" || state === "queuing" || state === "generating") {
   return { kind: "pending" };
  }

  if (state === "success") {
   if (!data.resultJson) {
    return {
     kind: "failed",
     reason: "KIE task succeeded but resultJson was empty",
     retryable: false,
    };
   }

   let resultParsed: { resultUrls?: string[] };
   try {
    resultParsed = JSON.parse(data.resultJson);
   } catch {
    return {
     kind: "failed",
     reason: `KIE resultJson failed to parse: ${data.resultJson}`,
     retryable: false,
    };
   }

   const fileUrl = resultParsed.resultUrls?.[0];
   if (!fileUrl) {
    return {
     kind: "failed",
     reason: "KIE resultJson did not contain any resultUrls",
     retryable: false,
    };
   }

   // Expiring provider URLs are transport, not durable storage.
   try {
    let bytes: Uint8Array;
    let mediaType: string;
    if (this.hosted) {
     if (!this.downloadMedia) throw new KieError(500, "MEDIA_BROKER_REQUIRED", "Hosted video requires a safe media broker", "");
     ({ bytes, mediaType } = await this.downloadMedia(fileUrl));
    } else {
     const fileRes = await fetch(fileUrl);
     if (!fileRes.ok) {
      return { kind: "failed", reason: `Failed to download generated video from KIE URL (${fileRes.status})`, retryable: true };
     }
     bytes = new Uint8Array(await fileRes.arrayBuffer());
     mediaType = fileRes.headers.get("content-type") || "video/mp4";
    }
    if (responseContainsCredential(bytes, key) || responseContainsCredential(mediaType, key)) {
     return { kind: "failed", reason: "KIE media cannot be retained safely", retryable: true };
    }

    const credits = typeof data.creditsConsumed === "number" ? data.creditsConsumed : 50;
    const costCents = Math.max(1, Math.round(credits * this.centsPerCredit));

    return {
     kind: "ready",
     bytes,
     mediaType,
     costCents,
    };
   } catch (err) {
    return {
     kind: "failed",
     reason: responseContainsCredential(err instanceof Error ? err.message : String(err), key) ? "Network error downloading video bytes from KIE" : `Network error downloading video bytes from KIE: ${err instanceof Error ? err.message : String(err)}`,
     retryable: true,
    };
   }
  }

  if (state === "fail") {
   const failMsg = data.failMsg || "Task failed";
   const failCode = data.failCode || "";
   const lower = `${failCode} ${failMsg}`.toLowerCase();

   // Determine retryability honestly
   const isTransient =
    lower.includes("timeout") ||
    lower.includes("busy") ||
    lower.includes("queue full") ||
    lower.includes("rate limit") ||
    lower.includes("server error") ||
    lower.includes("try again");

   return {
    kind: "failed",
    reason: `KIE video generation failed: [${failCode}] ${failMsg}`,
    retryable: isTransient,
   };
  }

  return {
   kind: "failed",
   reason: `Unknown KIE task state: '${state}'`,
   retryable: false,
  };
 }

 async cancel(_providerJobId: string): Promise<void> {
  // KIE.ai does not offer a public cancellation endpoint for queued tasks.
  // Calling cancel records caller-side abandonment.
 }
}
const SUNO_V6_MODELS: Readonly<Record<string, string>> = {
 "suno/v6": "V6",
 "suno/v6_mini": "V6_MINI",
 "suno/v6_wild": "V6_WILD",
};


export class KieMusicGenerator implements MusicGenerator {
 readonly id = "kie-music";
 readonly models = ["suno/v6", "suno/v6_mini", "suno/v6_wild"] as const;

 private readonly apiKey: string | undefined;
 private readonly baseUrl: string;
 private readonly centsPerCredit: number;
 private readonly callbackUrl: string | undefined;
 private readonly pollIntervalMs: number;
 private readonly pollTimeoutMs: number;
 private readonly operation: HostedProviderOperation | undefined;
 private readonly hosted: boolean;
 private readonly preparationOnly: boolean;
 private readonly recordPollEvidence: KieConfig["recordPollEvidence"];
 private readonly downloadMedia: HostedMediaDownloader | undefined;

 constructor(config: KieConfig = {}) {
  validateHosted(config);
  this.hosted = config.credentialMode === "hosted";
  this.preparationOnly = config.credentialMode === "prepare";
  this.apiKey = config.credentialMode === "prepare" ? undefined :
   this.hosted ? config.apiKey : config.apiKey ?? process.env.KIE_API_KEY;
  this.operation = config.operation;
  this.recordPollEvidence = config.recordPollEvidence;
  this.downloadMedia = config.downloadMedia;
  this.baseUrl = config.baseUrl ?? "https://api.kie.ai";
  this.centsPerCredit = config.centsPerCredit ?? 0.5;
  if ((this.hosted || this.preparationOnly) && config.callbackUrl !== undefined) {
   let callback: URL;
   try { callback = new URL(config.callbackUrl); }
   catch { throw new KieError(400, "CALLBACK_INVALID", "Hosted KIE music callback must be an HTTPS URL", ""); }
   if (callback.protocol !== "https:" || callback.username || callback.password) {
    throw new KieError(400, "CALLBACK_INVALID", "Hosted KIE music callback must be an HTTPS URL", "");
   }
  }
  this.callbackUrl = config.callbackUrl && config.callbackUrl.trim() !== ""
   ? config.callbackUrl
   : this.hosted || this.preparationOnly ? undefined : "https://api.kie.ai/callback/backlot-suno";
  this.pollIntervalMs = config.pollIntervalMs ?? 3000;
  this.pollTimeoutMs = config.pollTimeoutMs ?? 5 * 60 * 1000;
 }

 prepareSubmission(req: MusicRequest): PreparedProviderRequest {
  const selected = req.model ?? (this.hosted || this.preparationOnly ? undefined : "suno/v4");
  if (selected === "suno/v4" && !this.hosted && !this.preparationOnly) {
   return Object.freeze({
    endpointId: "kie.music", url: `${this.baseUrl}/api/v1/generate`, method: "POST",
    model: selected, maxCostCents: Math.ceil(15 * this.centsPerCredit),
    body: JSON.stringify({ prompt: req.prompt, customMode: false, instrumental: req.instrumental, model: "V4", callBackUrl: this.callbackUrl }),
   });
  }
  if (!selected || !this.models.includes(selected as typeof this.models[number])) {
   throw new KieError(400, "UNSUPPORTED_MODEL", "Select a supported Suno V6 model; V4 and V5 are discontinued", "");
  }
  const wireModel = SUNO_V6_MODELS[selected];
  if (!req.prompt.trim() || req.prompt.length > 1000) {
   throw new KieError(400, "INVALID_PROMPT", "Suno V6 requires a nonempty style of at most 1000 characters", "");
  }
  if (!Number.isFinite(req.seconds) || req.seconds < 10 || req.seconds > 360) {
   throw new KieError(400, "INVALID_DURATION", "Suno V6 duration must be between 10 and 360 seconds", "");
  }
  // V6 permits omitting callBackUrl and polling jobs/recordInfo instead:
  // https://docs.kie.ai/suno-api/generate-music
  // Custom mode accepts both style and the requested target duration.
  return Object.freeze({
   endpointId: "kie.music", url: `${this.baseUrl}/api/v1/jobs/createTask`, method: "POST",
   model: selected, maxCostCents: null,
   body: JSON.stringify({
    model: "ai-music-api/generate", callBackUrl: this.callbackUrl,
    input: { model: wireModel, custom_mode: true, instrumental: req.instrumental, title: req.prompt.trim().slice(0, 80), style: req.prompt, duration: req.seconds },
   }),
  });
 }

 async submit(req: MusicRequest): Promise<Submission> {
  return this.submitPrepared(this.prepareSubmission(req));
 }

 async submitPrepared(request: PreparedProviderRequest): Promise<Submission> {
  const key = this.apiKey;
  if (!key) throw new KieError(401, "UNAUTHORIZED", "KIE_API_KEY is not configured", "");
  if (this.hosted && !this.downloadMedia) throw new KieError(500, "MEDIA_BROKER_REQUIRED", "Hosted music requires a safe media broker", "");
  const prepared = Object.freeze({ ...request });
  if (prepared.endpointId !== "kie.music" || prepared.method !== "POST" ||
   !(this.models.includes(prepared.model as typeof this.models[number]) || (!this.hosted && prepared.model === "suno/v4"))) {
   throw new KieError(400, "INVALID_TRANSPORT", "Invalid KIE music transport", "");
  }
  if (this.hosted) {
   let body: { callBackUrl?: unknown; model?: unknown; input?: { model?: unknown } };
   try { body = JSON.parse(prepared.body); }
   catch { throw new KieError(400, "INVALID_TRANSPORT", "Invalid KIE music request body", ""); }
   if (body?.callBackUrl !== this.callbackUrl) {
    throw new KieError(400, "CALLBACK_MISMATCH", "Prepared callback differs from the hosted callback", "");
   }
   if (prepared.url !== `${this.baseUrl}/api/v1/jobs/createTask` ||
    body.model !== "ai-music-api/generate" || body.input?.model !== SUNO_V6_MODELS[prepared.model]) {
    throw new KieError(400, "INVALID_TRANSPORT", "Prepared music model or endpoint does not match the selected model", "");
   }
  }
  const dispatch = async (): Promise<{ value: Submission; acknowledgement: { providerJobId: string } }> => {
   const res = await paidFetch(prepared.endpointId, prepared.url, {
    method: prepared.method,
    headers: {
     Authorization: `Bearer ${key}`,
     "Content-Type": "application/json",
    },
    body: prepared.body,
   });

   const responseText = await res.text();
   if (responseContainsCredential(responseText, key) || responseContainsCredential(res.statusText, key)) throw new KieError(502, "UNSAFE_RESPONSE", "KIE response cannot be retained safely", "");
   if (!res.ok) {
    throw new KieError(res.status, res.status, res.statusText, responseText);
   }

   let parsed: { code?: number; msg?: string; data?: { taskId?: string } };
   try {
    parsed = JSON.parse(responseText);
   } catch {
    throw new KieError(500, "INVALID_JSON", "KIE returned non-JSON response", responseText);
   }

   if (parsed.code !== 200 || !parsed.data?.taskId) {
    throw new KieError(res.status, parsed.code ?? 500, parsed.msg || "Failed to submit Suno music task", responseText);
   }

   const value = { providerJobId: parsed.data.taskId, maxCents: prepared.maxCostCents };
   return { value, acknowledgement: { providerJobId: value.providerJobId } };
  };
  try {
   if (this.operation) return await hostedRequest(this.operation, { provider: "kie.music", model: prepared.model, maxCostCents: prepared.maxCostCents, phase: "submit" }, dispatch);
   return (await dispatch()).value;
  } catch (error) { throw safeKieError(error, key); }
 }

 async poll(taskId: string, model?: string): Promise<{ kind: "pending" } | { kind: "ready"; bytes: Uint8Array; mediaType: string; costCents: number | null }> {
  const key = this.apiKey;
  if (!key) throw new KieError(401, "UNAUTHORIZED", "KIE_API_KEY is not configured", "");
  try {
  if (responseContainsCredential(taskId, key)) throw new KieError(502, "UNSAFE_POLL_RESPONSE", "KIE poll response cannot be retained safely", "");
  const modern = this.hosted || (model !== undefined && model !== "suno/v4");
  if (model !== undefined && model !== "suno/v4" && !this.models.includes(model as typeof this.models[number])) {
   throw new KieError(400, "UNSUPPORTED_MODEL", `Unsupported KIE music model '${model}'`, "");
  }
  const path = modern ? "/api/v1/jobs/recordInfo" : "/api/v1/generate/record-info";
  const pollRes = await paidFetch("kie.music", `${this.baseUrl}${path}?taskId=${encodeURIComponent(taskId)}`, {
   headers: { Authorization: `Bearer ${key}` },
  });
  const pollText = await readPollResponse(pollRes, taskId, key, this.recordPollEvidence);
  if (!pollRes.ok) {
   if (pollRes.status === 429 || pollRes.status >= 500) return { kind: "pending" };
   throw new KieError(pollRes.status, pollRes.status, "Suno polling request failed", pollText);
  }
  if (modern) {
   const text = pollText;
   let result: {
    code?: number; msg?: string;
    data?: {
     state?: string; failCode?: string; failMsg?: string; resultJson?: string;
     response?: { data?: Array<{ audio_url?: string; stream_audio_url?: string }> };
    };
   };
   try { result = JSON.parse(text); }
   catch { throw new KieError(500, "INVALID_JSON", "Suno task response was not JSON", text); }
   if (result.code === 429) return { kind: "pending" };
   if (result.code !== 200 || !result.data) throw new KieError(500, result.code ?? "NO_DATA", result.msg ?? "Suno task response missing data", text);
   const state = result.data.state;
   if (state === "waiting" || state === "queuing" || state === "generating") return { kind: "pending" };
   if (state === "fail") throw new KieError(500, result.data.failCode ?? "TASK_FAILED", result.data.failMsg ?? "Suno music task failed", text);
   if (state !== "success") throw new KieError(500, "UNKNOWN_TASK_STATE", `Unknown Suno task state '${state}'`, text);
   let tracks = result.data.response?.data;
   if (!tracks && result.data.resultJson) {
    try {
     const parsed: { data?: Array<{ audio_url?: string; stream_audio_url?: string }> } = JSON.parse(result.data.resultJson);
     tracks = parsed.data;
    } catch { throw new KieError(500, "INVALID_RESULT_JSON", "Suno task result was not JSON", text); }
   }
   const audioUrl = tracks?.[0]?.audio_url ?? tracks?.[0]?.stream_audio_url;
   if (!audioUrl) throw new KieError(500, "NO_AUDIO_URL", "Suno task succeeded without an audio URL", text);
   if (this.hosted) {
    if (!this.downloadMedia) throw new KieError(500, "MEDIA_BROKER_REQUIRED", "Hosted music requires a safe media broker", "");
    const media = await this.downloadMedia(audioUrl);
    if (responseContainsCredential(media.bytes, key) || responseContainsCredential(media.mediaType, key)) throw new KieError(502, "UNSAFE_MEDIA", "KIE media cannot be retained safely", "");
    return { kind: "ready", bytes: media.bytes, mediaType: media.mediaType, costCents: null };
   }
   const fileRes = await fetch(audioUrl);
   if (!fileRes.ok) throw new KieError(fileRes.status, "DOWNLOAD_FAILED", "Failed to download Suno audio", "");
   const bytes = new Uint8Array(await fileRes.arrayBuffer());
   const contentType = fileRes.headers.get("content-type");
   if (responseContainsCredential(bytes, key) || (contentType !== null && responseContainsCredential(contentType, key))) throw new KieError(502, "UNSAFE_MEDIA", "KIE media cannot be retained safely", "");
   return { kind: "ready", bytes, mediaType: contentType?.startsWith("audio/") ? contentType : "audio/mpeg", costCents: null };
  }


  let pollParsed: {
   code?: number;
   msg?: string;
   data?: {
    status?: string;
    errorMessage?: string;
    response?: {
     sunoData?: Array<Record<string, string | undefined>>;
    };
   };
  };

  try {
   pollParsed = JSON.parse(pollText);
  } catch {
   return { kind: "pending" };
  }

  const status = pollParsed.data?.status;
  if (status === "SUCCESS" || status === "FIRST_SUCCESS") {
   // FIRST_SUCCESS means the track exists but Suno has not finished publishing
   // the file, so the url is briefly absent. Treating that as a hard failure
   // aborts a job that was about to succeed. Keep polling instead, and accept
   // whichever url key is populated.
   const item = pollParsed.data?.response?.sunoData?.[0] ?? {};
   const audioUrl =
    item["audioUrl"] ?? item["audio_url"] ?? item["sourceAudioUrl"] ?? item["source_audio_url"] ?? item["streamAudioUrl"] ?? item["stream_audio_url"];
   if (!audioUrl) {
    if (status === "FIRST_SUCCESS") return { kind: "pending" };
    throw new KieError(500, "NO_AUDIO_URL", "Suno music task reported SUCCESS but returned no audioUrl", pollText);
   }

   const fileRes = await fetch(audioUrl);
   if (!fileRes.ok) {
    throw new KieError(fileRes.status, "DOWNLOAD_FAILED", `Failed to download Suno audio from ${audioUrl}`, "");
   }

   const bytes = new Uint8Array(await fileRes.arrayBuffer());
   const contentType = fileRes.headers.get("content-type");
   const mediaType = contentType && contentType.startsWith("audio/") ? contentType : "audio/mpeg";
   if (responseContainsCredential(bytes, key) || responseContainsCredential(mediaType, key)) throw new KieError(502, "UNSAFE_MEDIA", "KIE media cannot be retained safely", "");
   // Suno generations on KIE cost approximately 15 credits (~8 cents at 0.5 cents/credit)
   const costCents = Math.round(15 * this.centsPerCredit);

   return {
    kind: "ready",
    bytes,
    mediaType,
    costCents,
   };
  }

  if (
   status === "FAILED" ||
   status === "CREATE_TASK_FAILED" ||
   status === "GENERATE_AUDIO_FAILED" ||
   status === "SENSITIVE_WORD_ERROR" ||
   status === "CALLBACK_EXCEPTION" ||
   status?.endsWith("_FAILED")
  ) {
   const msg = pollParsed.data?.errorMessage || `Suno music generation failed with status: ${status}`;
   throw new KieError(500, status, msg, pollText);
  }
  return { kind: "pending" };
  } catch (error) { throw safeKieError(error, key); }
 }

 async compose(req: MusicRequest): Promise<{ bytes: Uint8Array; mediaType: string; costCents: number }> {
  if (this.hosted) {
   throw new KieError(400, "HOSTED_SPLIT_REQUIRED", "Hosted music requires separate submit and poll operations", "");
  }
  if (req.model && req.model !== "suno/v4") {
   throw new KieError(400, "SPLIT_REQUIRED", "Modern Suno requires separate submit and poll because cost is unknown", "");
  }
  const { providerJobId } = await this.submit(req);
  const startTime = Date.now();
  while (Date.now() - startTime < this.pollTimeoutMs) {
   if (this.pollIntervalMs > 0) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, this.pollIntervalMs);
    await promise;
   }
   const result = await this.poll(providerJobId, req.model);
   if (result.kind === "ready") {
    if (result.costCents === null) throw new KieError(500, "COST_UNKNOWN", "Modern Suno output is available through poll, but its cost is not verified", "");
    return { bytes: result.bytes, mediaType: result.mediaType, costCents: result.costCents };
   }
  }
  throw new KieError(408, "TIMEOUT", `Timed out waiting for Suno music task ${providerJobId}`, "");
 }
}
