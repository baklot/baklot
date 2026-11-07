import type { SpeechGenerator, SpeechRequest } from "../../core/src/ports.ts";
import type { ProviderDescriptor } from "./registry.ts";
import { paidFetch } from "../../core/src/spend-authority.ts";
import type { HostedProviderOperation, PreparedProviderRequest } from "./kie.ts";

export class ElevenLabsError extends Error {
 readonly status: number;
 readonly responseBody: string;

 constructor(status: number, message: string, responseBody: string) {
  super(`ElevenLabs API error (${status}): ${message}`);
  this.name = "ElevenLabsError";
  this.status = status;
  this.responseBody = responseBody;
 }
}

export const ELEVENLABS_SPEECH_DESCRIPTOR: ProviderDescriptor = {
 id: "elevenlabs",
 label: "ElevenLabs Speech Generator",
 capability: "speech",
 models: [
  "elevenlabs",
  "eleven_turbo_v2_5",
  "eleven_multilingual_v2",
  "eleven_flash_v2_5",
 ],
 credential: {
  envVar: "ELEVENLABS_API_KEY",
  required: true,
 },
};

/** A vendor refusal read out of a non-2xx body. */
export interface ElevenLabsRefusal {
 /** Vendor `detail.status` (or `detail.code`), `validation_error` for a 422
  *  list, otherwise the HTTP status as a string. */
 readonly code: string;
 readonly message: string;
 /** `detail.data.composition_plan_suggestion` or `prompt_suggestion`, which
  *  the music API offers when it refuses copyrighted material. Null otherwise. */
 readonly suggestion: unknown;
}

/**
 * Read a refusal from a non-2xx response. The body is outside data, so every
 * field is narrowed before it is read: an unexpected shape keeps the HTTP
 * status as the code rather than inventing one.
 */
export function readElevenLabsRefusal(status: number, statusText: string, responseText: string): ElevenLabsRefusal {
 let code = String(status);
 let message = statusText;
 let suggestion: unknown = null;

 let parsed: unknown = null;
 try {
  parsed = JSON.parse(responseText);
 } catch {
  // Not JSON: keep the HTTP status as the code and statusText as the message.
 }
 const detail = parsed !== null && typeof parsed === "object" && "detail" in parsed ? parsed.detail : undefined;

 if (Array.isArray(detail)) {
  code = "validation_error";
  message = detail
   .map((item: unknown) => {
    if (item === null || typeof item !== "object") return String(item);
    const loc = "loc" in item && Array.isArray(item.loc) ? item.loc.join(".") : "";
    const msg = "msg" in item && typeof item.msg === "string" ? item.msg : "";
    return `${loc}: ${msg}`;
   })
   .join("; ");
 } else if (typeof detail === "string") {
  message = detail;
 } else if (detail !== null && typeof detail === "object") {
  if ("status" in detail && typeof detail.status === "string") {
   code = detail.status;
  } else if ("code" in detail && typeof detail.code === "string") {
   code = detail.code;
  }
  if ("message" in detail && typeof detail.message === "string") {
   message = detail.message;
  }
  if ("data" in detail && detail.data !== null && typeof detail.data === "object") {
   const data = detail.data;
   if ("composition_plan_suggestion" in data) {
    suggestion = data.composition_plan_suggestion;
   } else if ("prompt_suggestion" in data) {
    suggestion = data.prompt_suggestion;
   }
  }
 }

 return { code, message, suggestion };
}

export interface ElevenLabsConfig {
 readonly apiKey?: string | undefined;
 readonly credentialMode?: "local" | "hosted" | "prepare";
 readonly operation?: HostedProviderOperation;
 readonly baseUrl?: string | undefined;
 readonly defaultModelId?: string | undefined;
 /**
  * Cost in cents per character credit.
  * Standard pay-as-you-go rate is $0.30 per 1,000 characters = 0.03 cents per character.
  */
 readonly centsPerCredit?: number | undefined;
}

export interface PreparedSpeechRequest extends PreparedProviderRequest {
 readonly characterCount: number;
}

export class ElevenLabsSpeechGenerator implements SpeechGenerator {
 readonly id = "elevenlabs";
 private readonly apiKey: string | undefined;
 private readonly baseUrl: string;
 private readonly defaultModelId: string;
 private readonly centsPerCredit: number;
 private readonly operation: HostedProviderOperation | undefined;

 constructor(config: ElevenLabsConfig = {}) {
  if (config.credentialMode === "hosted" &&
   (!config.apiKey || !config.operation?.accountId || !config.operation.operationId || !Number.isSafeInteger(config.operation.credentialRevision) || config.operation.credentialRevision < 1 || !config.operation.execute)) {
   throw new ElevenLabsError(401, "Hosted ElevenLabs requires an account key and operation context", "");
  }
  this.apiKey = config.credentialMode === "prepare" ? undefined :
   config.credentialMode === "hosted" ? config.apiKey : config.apiKey ?? process.env.ELEVENLABS_API_KEY;
  this.operation = config.operation;
  this.baseUrl = config.baseUrl ?? "https://api.elevenlabs.io/v1";
  // Quality model, NOT turbo. Turbo is latency-optimized and reads flat and
  // synthetic, which is what "robotic" sounds like. A film engine has no
  // latency budget worth trading a performance for.
  this.defaultModelId = config.defaultModelId ?? "eleven_v3";
  this.centsPerCredit = config.centsPerCredit ?? 0.03;
 }

 prepare(req: SpeechRequest): PreparedSpeechRequest {

  const voiceId = req.voiceId;
  if (!voiceId) {
   throw new ElevenLabsError(400, "SpeechRequest.voiceId is required", "");
  }

  const settings = req.settings ?? {};
  const modelId = typeof settings["modelId"] === "string" ? settings["modelId"] : this.defaultModelId;
  const stability = typeof settings["stability"] === "number" ? settings["stability"] : 0.5;
  const similarityBoost = typeof settings["similarityBoost"] === "number" ? settings["similarityBoost"] : 0.75;
  // style raises delivery expressiveness; speaker boost improves timbre fidelity.
  // Both are what separate a read that sounds performed from one that sounds synthesized.
  const style = typeof settings["style"] === "number" ? settings["style"] : 0.35;
  const speakerBoost = settings["speakerBoost"] !== false;
  // Pace (0.7 to 1.2, 1.0 unchanged) and a best-effort sampling seed. Both are
  // sent only when the caller sets them, so an unset value keeps the API
  // default rather than a guess made here.
  const speed = typeof settings["speed"] === "number" ? settings["speed"] : undefined;
  const seed = typeof settings["seed"] === "number" ? settings["seed"] : undefined;

  return Object.freeze({
   endpointId: "elevenlabs.tts",
   url: `${this.baseUrl}/text-to-speech/${encodeURIComponent(voiceId)}`,
   method: "POST",
   model: modelId,
   maxCostCents: Math.max(1, Math.ceil(req.text.length * this.centsPerCredit)),
   characterCount: req.text.length,
   body: JSON.stringify({
    text: req.text,
    model_id: modelId,
    voice_settings: {
     stability,
     similarity_boost: similarityBoost,
     style,
     use_speaker_boost: speakerBoost,
     ...(speed !== undefined ? { speed } : {}),
    },
    ...(seed !== undefined ? { seed } : {}),
   }),
  });
 }

 async synthesize(req: SpeechRequest): Promise<{ bytes: Uint8Array; mediaType: string; costCents: number }> {
  if (!this.apiKey) throw new ElevenLabsError(401, "ELEVENLABS_API_KEY is not configured", "");
  return this.synthesizePrepared(this.prepare(req));
 }

 async synthesizePrepared(request: PreparedSpeechRequest): Promise<{ bytes: Uint8Array; mediaType: string; costCents: number }> {
  const key = this.apiKey;
  if (!key) throw new ElevenLabsError(401, "ELEVENLABS_API_KEY is not configured", "");
  const prepared = Object.freeze({ ...request });
  if (prepared.endpointId !== "elevenlabs.tts" || prepared.method !== "POST") {
   throw new ElevenLabsError(400, "Invalid ElevenLabs transport", "");
  }
  const dispatch = async (): Promise<{ value: { bytes: Uint8Array; mediaType: string; costCents: number } }> => {
   const res = await paidFetch(prepared.endpointId, prepared.url, {
    method: prepared.method,
    headers: { "xi-api-key": key, "Content-Type": "application/json", Accept: "audio/mpeg" },
    body: prepared.body,
   });

   if (!res.ok) {
    const errorText = await res.text();
    let msg = res.statusText;
    try {
     const parsed = JSON.parse(errorText);
     if (parsed.detail?.message) {
      msg = parsed.detail.message;
     } else if (parsed.message) {
      msg = parsed.message;
     }
    } catch {
     // Keep statusText if body is not JSON
    }
    throw new ElevenLabsError(res.status, msg, errorText);
   }

   const buffer = await res.arrayBuffer();
   const bytes = new Uint8Array(buffer);
   const mediaType = res.headers.get("content-type") || "audio/mpeg";

   const costHeader = res.headers.get("character-cost");
   const rawCost = costHeader ? Number.parseInt(costHeader, 10) : Number.NaN;
   const characterCount = Number.isFinite(rawCost) ? rawCost : prepared.characterCount;

   const calculatedCents = Math.round(characterCount * this.centsPerCredit);
   const costCents = characterCount > 0 ? Math.max(1, calculatedCents) : 0;
   const requestId = res.headers.get("request-id");
   const acknowledgement = requestId ? { providerJobId: requestId } : undefined;
   return { value: { bytes, mediaType, costCents }, ...(acknowledgement ? { acknowledgement } : {}) };
  };
  if (this.operation) {
   return this.operation.execute({
    accountId: this.operation.accountId, operationId: this.operation.operationId,
    credentialRevision: this.operation.credentialRevision, provider: "elevenlabs.tts",
    model: prepared.model, maxCostCents: prepared.maxCostCents, phase: "request",
   }, dispatch);
  }
  return (await dispatch()).value;
 }
}
