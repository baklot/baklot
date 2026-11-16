import { createHash } from "node:crypto";
import { paidFetch, type FetchImpl } from "../../../core/src/spend-authority.ts";
import type { OperationClass } from "../../../core/src/operation-classes.ts";
import type {
  StudioMediaRequest,
  StudioMediaTransport,
  StudioPollResult,
  StudioPreparedTransport,
  StudioProviderResponse,
  StudioSendContext,
  StudioSendResult,
} from "../../../pipeline/src/hosted/studio/contract.ts";

const CREATE_URL = "https://api.kie.ai/api/v1/jobs/createTask";
const RECORD_URL = "https://api.kie.ai/api/v1/jobs/recordInfo";
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MUSIC_MODELS: Readonly<Record<string, string>> = {
  "suno/v6": "V6",
  "suno/v6_mini": "V6_MINI",
  "suno/v6_wild": "V6_WILD",
};
const EDIT_MODELS: Readonly<Record<string, { readonly field: "video_url" | "video_list"; readonly minSeconds: number; readonly maxSeconds: number }>> = {
  // contracts/provider-catalog/sources/raw/kie/doc-market-happyhorse-video-edit.md: prompt, video_url, 3 to 60 seconds.
  "happyhorse/video-edit": { field: "video_url", minSeconds: 3, maxSeconds: 60 },
  // contracts/provider-catalog/sources/raw/kie/doc-market-wan-2-7-videoedit.md: prompt, video_url, 2 to 10 seconds.
  "wan/2-7-videoedit": { field: "video_url", minSeconds: 2, maxSeconds: 10 },
  // contracts/provider-catalog/sources/raw/kie/doc-market-google-gemini-omni-flash-1-2.md: prompt, video_list, at most 15 seconds; do not send duration.
  "google/gemini-omni-flash-1-2": { field: "video_list", minSeconds: 0, maxSeconds: 15 },
};
const LIP_SYNC_MODEL = "volcengine/video-to-video-lip-sync";

/** Optional fetch injection is used by the vendor wire fake. */
export interface StudioKieTransportOptions {
  readonly fetch?: FetchImpl;
}

export class StudioKieRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StudioKieRefused";
  }
}

interface KieHandle {
  readonly provider: "kie";
  readonly model: string;
  readonly operationClass: OperationClass;
  readonly endpointId: "kie.video" | "kie.music";
  readonly body: string;
}

function digest(body: string): string {
  return createHash("sha256").update(body).digest("hex");
}

function validInputUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
}

function bodyOf(prepared: StudioPreparedTransport, context: StudioSendContext): KieHandle {
  const value = prepared.handle;
  if (typeof value !== "object" || value === null || !("provider" in value) || !("model" in value) || !("operationClass" in value) || !("endpointId" in value) || !("body" in value)) {
    throw new StudioKieRefused("Invalid prepared KIE request");
  }
  const handle = value as KieHandle;
  const operation = context.operation;
  const music = operation.operationClass === "temp-score" || operation.operationClass === "score";
  const expectedEndpoint = music ? "kie.music" : "kie.video";
  const supported = music ? Object.hasOwn(MUSIC_MODELS, operation.model)
    : operation.operationClass === "shot-edit" ? Object.hasOwn(EDIT_MODELS, operation.model)
    : operation.operationClass === "lip-sync" && operation.model === LIP_SYNC_MODEL;
  if (!supported) throw new StudioKieRefused("KIE model and operation class do not match");
  if (handle.provider !== "kie" || operation.provider !== "kie" || handle.model !== operation.model || handle.operationClass !== operation.operationClass || prepared.operationClass !== operation.operationClass || handle.endpointId !== expectedEndpoint || operation.endpointId !== expectedEndpoint || prepared.transport.endpointId !== expectedEndpoint || prepared.transport.method !== "POST" || prepared.transport.url !== CREATE_URL || typeof handle.body !== "string" || prepared.transport.bodyDigest !== digest(handle.body) || !context.apiKey || handle.body.includes(context.apiKey)) {
    throw new StudioKieRefused("Prepared KIE request does not match its operation");
  }
  let body: unknown;
  try { body = JSON.parse(handle.body); } catch { throw new StudioKieRefused("Invalid prepared KIE request"); }
  if (typeof body !== "object" || body === null || !("model" in body) || !("input" in body) || typeof body.input !== "object" || body.input === null || Array.isArray(body.input)) throw new StudioKieRefused("Invalid prepared KIE request");
  const wireModel = music ? "ai-music-api/generate" : operation.model;
  if (body.model !== wireModel || (music && (!("model" in body.input) || body.input.model !== MUSIC_MODELS[operation.model]))) throw new StudioKieRefused("Prepared KIE model does not match its operation");
  return handle;
}

async function responseBytes(response: Response): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new StudioKieRefused("KIE response exceeds the evidence limit");
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

function hasSecret(text: string, key: string): boolean {
  return text.includes(key) || text.includes(JSON.stringify(key).slice(1, -1));
}

/** Prepare the KIE edit, lip-sync or music body without a provider request. */
export function createStudioKieTransport(options: StudioKieTransportOptions = {}): StudioMediaTransport {
  return {
    async prepare(request, context): Promise<StudioPreparedTransport> {
      if (!("kind" in request) || request.provider !== "kie") throw new StudioKieRefused("Not a KIE media request");
      const media: StudioMediaRequest = request;
      let endpointId: "kie.video" | "kie.music";
      let input: Record<string, unknown>;
      let wireModel = media.model;
      if (media.kind === "video_edit" && media.operationClass === "shot-edit") {
        const model = EDIT_MODELS[media.model];
        if (!Object.hasOwn(EDIT_MODELS, media.model) || !model) throw new StudioKieRefused("KIE edit model is not supported");
        if (media.area !== null) throw new StudioKieRefused("KIE edit model cannot apply a specified area");
        if (media.base.durationSeconds !== null && (media.base.durationSeconds < model.minSeconds || media.base.durationSeconds > model.maxSeconds)) throw new StudioKieRefused("KIE edit input duration is outside the model's limits");
        if (!context) throw new StudioKieRefused("KIE input publication needs the claimed action");
        const published = await context.publishInput(media.base);
        if (!validInputUrl(published.url)) throw new StudioKieRefused("Invalid signed KIE input URL");
        // Model-specific fields are taken only from the three captured edit schemas above.
        input = model.field === "video_list" ? { prompt: media.instruction, video_list: [published.url] } : { prompt: media.instruction, video_url: published.url };
        endpointId = "kie.video";
      } else if (media.kind === "lip_sync" && media.operationClass === "lip-sync" && media.model === LIP_SYNC_MODEL) {
        // contracts/provider-catalog/sources/raw/kie/doc-market-volcengine-video-to-video-lip-sync.md: mode, video_url, audio_url.
        if (!context) throw new StudioKieRefused("KIE input publication needs the claimed action");
        if (media.audio.durationSeconds !== null && (media.audio.durationSeconds <= 1 || media.audio.durationSeconds > 240)) throw new StudioKieRefused("KIE lip-sync audio duration is outside the model's limits");
        const [video, audio] = await Promise.all([context.publishInput(media.video), context.publishInput(media.audio)]);
        if (!validInputUrl(video.url) || !validInputUrl(audio.url)) throw new StudioKieRefused("Invalid signed KIE input URL");
        input = { mode: "lite", video_url: video.url, audio_url: audio.url };
        endpointId = "kie.video";
      } else if (media.kind === "music" && (media.operationClass === "temp-score" || media.operationClass === "score")) {
        // contracts/provider-catalog/sources/raw/kie/doc-suno-generate-music.md: model, custom_mode, instrumental, title, style, duration.
        const model = MUSIC_MODELS[media.model];
        if (!Object.hasOwn(MUSIC_MODELS, media.model) || !model) throw new StudioKieRefused("KIE music model is not supported");
        if (!Number.isFinite(media.durationSeconds) || media.durationSeconds < 10 || media.durationSeconds > 240) throw new StudioKieRefused("KIE music duration is outside the model's limits");
        input = { model, custom_mode: true, instrumental: media.instrumental, title: media.title, style: media.brief, duration: media.durationSeconds };
        wireModel = "ai-music-api/generate";
        endpointId = "kie.music";
      } else {
        throw new StudioKieRefused("KIE request kind, model and operation class do not match");
      }
      const body = JSON.stringify({ model: wireModel, input });
      const handle: KieHandle = Object.freeze({ provider: "kie", model: media.model, operationClass: media.operationClass, endpointId, body });
      return { operationClass: media.operationClass, transport: { endpointId, url: CREATE_URL, method: "POST", bodyDigest: digest(body) }, handle };
    },

    async send(prepared, context): Promise<StudioSendResult> {
      if (!context) throw new StudioKieRefused("A KIE send needs its operation and credential");
      const handle = bodyOf(prepared, context);
      try {
        // KIE does not document deduplication; the operation is never resent if its answer is lost.
        const response = await paidFetch(handle.endpointId, CREATE_URL, {
          method: "POST", headers: { authorization: `Bearer ${context.apiKey}`, "content-type": "application/json", "idempotency-key": context.operation.id }, body: handle.body, redirect: "error",
        }, options.fetch);
        const text = new TextDecoder().decode(await responseBytes(response));
        if (!response.ok || hasSecret(text, context.apiKey)) throw new Error();
        const value: unknown = JSON.parse(text);
        if (typeof value !== "object" || value === null || !("code" in value) || value.code !== 200 || !("data" in value) || typeof value.data !== "object" || value.data === null || !("taskId" in value.data) || typeof value.data.taskId !== "string" || !value.data.taskId || value.data.taskId.includes(context.apiKey)) throw new Error();
        return { providerJobId: value.data.taskId, pending: true };
      } catch {
        throw new StudioKieRefused("KIE submission outcome is unknown");
      }
    },

    async poll(context): Promise<StudioPollResult> {
      const operation = context.operation;
      const music = operation.operationClass === "score" || operation.operationClass === "temp-score";
      const endpointId = music ? "kie.music" : "kie.video";
      const supported = music ? Object.hasOwn(MUSIC_MODELS, operation.model)
        : operation.operationClass === "shot-edit" ? Object.hasOwn(EDIT_MODELS, operation.model)
        : operation.operationClass === "lip-sync" && operation.model === LIP_SYNC_MODEL;
      if (!supported || operation.provider !== "kie" || operation.endpointId !== endpointId || !context.apiKey || !context.providerJobId || context.providerJobId.includes(context.apiKey) || operation.providerJobId !== context.providerJobId) throw new StudioKieRefused("KIE poll does not match its acknowledged operation");
      const url = `${RECORD_URL}?taskId=${encodeURIComponent(context.providerJobId)}`;
      let response: Response;
      let bytes: Uint8Array;
      try {
        response = await paidFetch(endpointId, url, { method: "GET", headers: { authorization: `Bearer ${context.apiKey}` }, redirect: "error" }, options.fetch);
        bytes = await responseBytes(response);
      } catch {
        return { state: "pending" };
      }
      const text = new TextDecoder().decode(bytes);
      if (!response.ok || hasSecret(text, context.apiKey)) return { state: "pending" };
      let payload: unknown;
      try { payload = JSON.parse(text); } catch { return { state: "pending" }; }
      if (typeof payload !== "object" || payload === null || !("code" in payload) || payload.code !== 200 || !("data" in payload) || typeof payload.data !== "object" || payload.data === null || !("taskId" in payload.data) || payload.data.taskId !== context.providerJobId || !("state" in payload.data)) return { state: "pending" };
      const data = payload.data as { readonly state: unknown; readonly resultJson?: unknown; readonly response?: { readonly data?: readonly { readonly audio_url?: unknown }[] } };
      const evidence: StudioProviderResponse = { httpStatus: response.status, responseBytes: bytes };
      if (data.state === "fail") return { state: "failed", reason: "KIE reported that the task failed", evidence };
      if (data.state !== "success") return { state: "pending" };
      let result: { readonly resultUrls?: readonly unknown[]; readonly data?: readonly { readonly audio_url?: unknown }[] } | null = null;
      if (typeof data.resultJson === "string") {
        try { result = JSON.parse(data.resultJson); } catch { return { state: "pending" }; }
      }
      const output = music ? (data.response?.data?.[0]?.audio_url ?? result?.data?.[0]?.audio_url) : result?.resultUrls?.[0];
      if (typeof output !== "string" || !validInputUrl(output)) return { state: "pending" };
      try {
        // The injected broker enforces this endpoint's configured host, DNS, redirect and size policy.
        const media = await context.downloadMedia(endpointId, output);
        return { state: "result", bytes: media.bytes, mediaType: media.mediaType, evidence };
      } catch {
        return { state: "pending" };
      }
    },
  };
}
