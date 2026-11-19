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
import { responseContainsCredential } from "../../../core/src/secret-scan.ts";
import { KIE_REQUEST_SHAPES, kieRequestShape } from "../../../core/src/kie-request-shape.ts";

const CREATE_URL = "https://api.kie.ai/api/v1/jobs/createTask";
const RECORD_URL = "https://api.kie.ai/api/v1/jobs/recordInfo";
const MAX_RESPONSE_BYTES = 1024 * 1024;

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
  const model = Object.hasOwn(KIE_REQUEST_SHAPES, operation.model) ? KIE_REQUEST_SHAPES[operation.model as keyof typeof KIE_REQUEST_SHAPES] : undefined;
  if (!model || model.kind === "shot_video" || !(model.operationClasses as readonly string[]).includes(operation.operationClass)) throw new StudioKieRefused("KIE model and operation class do not match");
  const expectedEndpoint = model.kind === "music" ? "kie.music" : "kie.video";
  if (handle.provider !== "kie" || operation.provider !== "kie" || handle.model !== operation.model || handle.operationClass !== operation.operationClass || prepared.operationClass !== operation.operationClass || handle.endpointId !== expectedEndpoint || operation.endpointId !== expectedEndpoint || prepared.transport.endpointId !== expectedEndpoint || prepared.transport.method !== "POST" || prepared.transport.url !== CREATE_URL || typeof handle.body !== "string" || prepared.transport.bodyDigest !== digest(handle.body) || !context.apiKey || responseContainsCredential(handle.body, context.apiKey)) {
    throw new StudioKieRefused("Prepared KIE request does not match its operation");
  }
  let body: unknown;
  try { body = JSON.parse(handle.body); } catch { throw new StudioKieRefused("Invalid prepared KIE request"); }
  if (typeof body !== "object" || body === null || !("model" in body) || !("input" in body) || typeof body.input !== "object" || body.input === null || Array.isArray(body.input)) throw new StudioKieRefused("Invalid prepared KIE request");
  const wireModel = model.kind === "music" ? "ai-music-api/generate" : operation.model;
  if (body.model !== wireModel || (model.kind === "music" && (!("model" in body.input) || body.input.model !== model.musicModel))) throw new StudioKieRefused("Prepared KIE model does not match its operation");
  return handle;
}

async function responseBytes(response: Response): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (; ;) {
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

/** Prepare the KIE edit, lip-sync or music body without a provider request. */
export function createStudioKieTransport(options: StudioKieTransportOptions = {}): StudioMediaTransport {
  return {
    async prepare(request, context): Promise<StudioPreparedTransport> {
      if (!("kind" in request) || request.provider !== "kie") throw new StudioKieRefused("Not a KIE media request");
      const media: StudioMediaRequest = request;
      const shape = kieRequestShape(media, media);
      if (!shape.usable) {
        if (shape.reason === "videoInput") throw new StudioKieRefused("KIE edit model is not supported");
        if (shape.reason === "editArea") throw new StudioKieRefused("KIE edit model cannot apply a specified area");
        if (shape.reason === "musicModel") throw new StudioKieRefused("KIE music model is not supported");
        if (shape.reason === "durationSeconds") {
          if (media.kind === "video_edit") throw new StudioKieRefused("KIE edit input duration is outside the model's limits");
          if (media.kind === "lip_sync") throw new StudioKieRefused("KIE lip-sync audio duration is outside the model's limits");
          throw new StudioKieRefused("KIE music duration is outside the model's limits");
        }
        throw new StudioKieRefused("KIE request kind, model and operation class do not match");
      }
      let endpointId: "kie.video" | "kie.music";
      let input: Record<string, unknown>;
      let wireModel = media.model;
      if (media.kind === "video_edit" && shape.kind === "video_edit") {
        if (!context) throw new StudioKieRefused("KIE input publication needs the claimed action");
        const published = await context.publishInput(media.base);
        if (!validInputUrl(published.url)) throw new StudioKieRefused("Invalid signed KIE input URL");
        input = shape.inputField === "video_list" ? { prompt: media.instruction, video_list: [published.url] } : { prompt: media.instruction, video_url: published.url };
        endpointId = "kie.video";
      } else if (media.kind === "lip_sync" && shape.kind === "lip_sync") {
        if (!context) throw new StudioKieRefused("KIE input publication needs the claimed action");
        const [video, audio] = await Promise.all([context.publishInput(media.video), context.publishInput(media.audio)]);
        if (!validInputUrl(video.url) || !validInputUrl(audio.url)) throw new StudioKieRefused("Invalid signed KIE input URL");
        input = { mode: shape.mode, video_url: video.url, audio_url: audio.url };
        endpointId = "kie.video";
      } else if (media.kind === "music" && shape.kind === "music") {
        input = { model: shape.musicModel, custom_mode: true, instrumental: media.instrumental, title: media.title, style: media.brief, duration: media.durationSeconds };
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
        if (responseContainsCredential(text, context.apiKey) || !response.ok) throw new Error();
        const value: unknown = JSON.parse(text);
        if (typeof value !== "object" || value === null || !("code" in value) || value.code !== 200 || !("data" in value) || typeof value.data !== "object" || value.data === null || !("taskId" in value.data) || typeof value.data.taskId !== "string" || !value.data.taskId || value.data.taskId.includes(context.apiKey)) throw new Error();
        return { providerJobId: value.data.taskId, pending: true };
      } catch {
        throw new StudioKieRefused("KIE submission outcome is unknown");
      }
    },

    async poll(context): Promise<StudioPollResult> {
      const operation = context.operation;
      const model = Object.hasOwn(KIE_REQUEST_SHAPES, operation.model) ? KIE_REQUEST_SHAPES[operation.model as keyof typeof KIE_REQUEST_SHAPES] : undefined;
      const music = model?.kind === "music";
      const endpointId = music ? "kie.music" : "kie.video";
      if (!model || model.kind === "shot_video" || !(model.operationClasses as readonly string[]).includes(operation.operationClass) || operation.provider !== "kie" || operation.endpointId !== endpointId || !context.apiKey || !context.providerJobId || context.providerJobId.includes(context.apiKey) || operation.providerJobId !== context.providerJobId) throw new StudioKieRefused("KIE poll does not match its acknowledged operation");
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
      if (responseContainsCredential(text, context.apiKey) || !response.ok) return { state: "pending" };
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
        if (responseContainsCredential(output, context.apiKey) || responseContainsCredential(decodeURIComponent(output), context.apiKey)) return { state: "pending" };
      } catch { return { state: "pending" }; }
      try {
        // The injected broker enforces this endpoint's configured host, DNS, redirect and size policy.
        const media = await context.downloadMedia(endpointId, output);
        if (responseContainsCredential(media.bytes, context.apiKey) || responseContainsCredential(media.mediaType, context.apiKey)) return { state: "pending" };
        return { state: "result", bytes: media.bytes, mediaType: media.mediaType, evidence };
      } catch {
        return { state: "pending" };
      }
    },
  };
}
