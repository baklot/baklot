import { createHash } from "node:crypto";
import type { FetchImpl } from "../../../core/src/spend-authority.ts";
import { falQueueModelShape, falRequestShape, type FalQueueModelShape } from "../../../core/src/fal-request-shape.ts";
import type {
  StudioGenerationRequest, StudioInputRef, StudioMediaRequest, StudioMediaTransport, StudioPollResult,
  StudioPreparedTransport, StudioProviderResponse, StudioSendContext, StudioSendResult,
} from "../../../pipeline/src/hosted/studio/contract.ts";
import { studioClassHold } from "../../../pipeline/src/hosted/studio/class-holds.ts";
import { responseContainsCredential } from "../../../core/src/secret-scan.ts";
import { FalQueueClient, FAL_QUEUE_ENDPOINT, falQueueUrl } from "../../../providers/src/fal-queue.ts";

type FalRequest = Extract<StudioMediaRequest, { readonly kind: "image_edit" | "mesh" }>;
interface FalQueueHandle {
  readonly model: string;
  readonly operationClass: "still-edit" | "model-3d";
  readonly input: Readonly<Record<string, unknown>>;
}

export interface StudioFalQueueTransportOptions {
  readonly fetch?: FetchImpl;
}

type FalPrepareContext = { readonly publishInput: (input: StudioInputRef) => Promise<{ readonly url: string }> };
type FalPollContext = StudioSendContext & { readonly providerJobId: string; readonly phase?: unknown };

/** The operation stores this token, never a provider-supplied URL, between the two reads. */
export const FAL_RESULT_PHASE = "fal-result";

export class StudioFalQueueRefused extends Error {
  constructor(message: string) { super(message); this.name = "StudioFalQueueRefused"; }
}

const OUTPUT_HOSTS: Readonly<Record<string, true>> = {
  "fal.media": true,
  "v3.fal.media": true,
  "v3b.fal.media": true,
  "storage.googleapis.com": true,
};

export function validateFalOutputUrl(value: unknown): string {
  if (typeof value !== "string") throw new StudioFalQueueRefused("fal returned no media URL");
  let url: URL;
  try { url = new URL(value); } catch { throw new StudioFalQueueRefused("fal returned an invalid media URL"); }
  if (url.protocol !== "https:" || url.username || url.password || url.hash || url.port || OUTPUT_HOSTS[url.hostname] !== true) {
    throw new StudioFalQueueRefused("fal returned a media URL on an unapproved host");
  }
  return url.href;
}

function modelOf(value: string): FalQueueModelShape {
  const shape = falQueueModelShape(value);
  if (shape === null) throw new StudioFalQueueRefused("fal queue model is not supported");
  return shape;
}

function requestOf(request: StudioGenerationRequest | StudioMediaRequest): { readonly request: FalRequest; readonly shape: FalQueueModelShape } {
  if (!("kind" in request) || request.provider !== "fal") throw new StudioFalQueueRefused("the request is not a fal edit or mesh");
  const result = falRequestShape({ model: request.model, operationClass: request.operationClass }, request);
  if (!result.usable) {
    switch (result.reason) {
      case "queueModel": throw new StudioFalQueueRefused("fal queue model is not supported");
      case "modelKind": throw new StudioFalQueueRefused("fal model does not accept this request kind");
      case "editArea": throw new StudioFalQueueRefused("fal does not document an edit area for this model");
      case "singleImage": throw new StudioFalQueueRefused("this fal model needs exactly one image");
      case "untextured": throw new StudioFalQueueRefused("this fal model does not document an untextured output");
      default: throw new StudioFalQueueRefused("the request is not a fal edit or mesh");
    }
  }
  if ((request.kind !== "image_edit" && request.kind !== "mesh") || result.kind === "image") {
    throw new StudioFalQueueRefused("the request is not a fal edit or mesh");
  }
  return { request, shape: result.shape };
}

function inputOf(request: FalRequest, url: string, shape: FalQueueModelShape): Readonly<Record<string, unknown>> {
  if (request.kind === "image_edit" && shape.kind === "image_edit") {
    return { prompt: request.instruction, [shape.image]: shape.image === "image_urls" ? [url] : url };
  }
  if (request.kind === "mesh" && shape.kind === "mesh") {
    return {
      [shape.image]: url,
      ...(shape.resolution === undefined ? {} : { resolution: shape.resolution }),
      ...(shape.texturedField === true ? { textured_mesh: request.textured } : {}),
    };
  }
  throw new StudioFalQueueRefused("fal model does not accept this request");
}

function queueContext(context: StudioSendContext, operationClass: string, model: string): void {
  if (context.operation.provider !== "fal" || context.operation.endpointId !== FAL_QUEUE_ENDPOINT ||
      context.operation.operationClass !== operationClass || context.operation.model !== model || !context.apiKey.trim()) {
    throw new StudioFalQueueRefused("fal operation does not match the prepared request");
  }
}

function evidenceOf(response: { readonly httpStatus: number; readonly responseBytes: Uint8Array }): StudioProviderResponse {
  return { httpStatus: response.httpStatus, responseBytes: response.responseBytes };
}

export function createStudioFalQueueTransport(options: StudioFalQueueTransportOptions): StudioMediaTransport {
  return {
    async prepare(request, context?: FalPrepareContext): Promise<StudioPreparedTransport> {
      const hold = studioClassHold(request.operationClass);
      if (hold !== null) throw new StudioFalQueueRefused(`fal 3D output is unavailable: ${hold.reason}`);
      const { request: input, shape } = requestOf(request);
      const ref = input.kind === "image_edit" ? input.base : input.images[0]!;
      if (!context) throw new StudioFalQueueRefused("a fal queue input needs an action-bound publisher");
      const published = await context.publishInput(ref);
      let url: URL;
      try { url = new URL(published.url); } catch { throw new StudioFalQueueRefused("the published input URL is invalid"); }
      if (url.protocol !== "https:" || url.username || url.password || url.hash) throw new StudioFalQueueRefused("the published input URL is invalid");
      const model = input.model;
      const body = inputOf(input, url.href, shape);
      const operationClass = input.kind === "image_edit" ? "still-edit" : "model-3d";
      const handle: FalQueueHandle = { model, operationClass, input: body };
      return { operationClass, handle, transport: { endpointId: FAL_QUEUE_ENDPOINT, method: "POST", url: falQueueUrl(model), bodyDigest: createHash("sha256").update(JSON.stringify(body)).digest("hex") } };
    },

    async send(prepared: StudioPreparedTransport, context?: StudioSendContext): Promise<StudioSendResult> {
      const hold = studioClassHold(prepared.operationClass);
      if (hold !== null) throw new StudioFalQueueRefused(`fal 3D output is unavailable: ${hold.reason}`);
      if (!context) throw new StudioFalQueueRefused("a fal queue send needs the operation credential");
      const handle = prepared.handle as FalQueueHandle | null;
      if (!handle || (handle.operationClass !== "still-edit" && handle.operationClass !== "model-3d")) throw new StudioFalQueueRefused("invalid fal queue preparation");
      const model = handle.model;
      modelOf(model);
      queueContext(context, handle.operationClass, model);
      if (prepared.operationClass !== handle.operationClass || prepared.transport.endpointId !== FAL_QUEUE_ENDPOINT || prepared.transport.method !== "POST" ||
          prepared.transport.url !== falQueueUrl(model) || prepared.transport.bodyDigest !== createHash("sha256").update(JSON.stringify(handle.input)).digest("hex")) {
        throw new StudioFalQueueRefused("fal queue preparation changed");
      }
      const submission = await new FalQueueClient({ apiKey: context.apiKey, fetch: options.fetch }).submit(model, handle.input);
      return { providerJobId: submission.requestId, pending: true };
    },

    async poll(context: FalPollContext): Promise<StudioPollResult> {
      const model = context.operation.model;
      const shape = modelOf(model);
      const kind = shape.kind;
      queueContext(context, kind === "mesh" ? "model-3d" : "still-edit", model);
      if (context.operation.providerJobId !== context.providerJobId) throw new StudioFalQueueRefused("fal poll does not match the acknowledged request");
      const client = new FalQueueClient({ apiKey: context.apiKey, fetch: options.fetch });
      if (context.phase === undefined || context.phase === null) {
        const status = await client.status(model, context.providerJobId);
        const state = status.value["status"];
        if (state === "IN_QUEUE" || state === "IN_PROGRESS") return { state: "pending" };
        if (state === "FAILED" || (state === "COMPLETED" && typeof status.value["error"] === "string")) {
          return { state: "failed", reason: "fal could not complete the request", evidence: evidenceOf(status) };
        }
        if (state !== "COMPLETED") throw new StudioFalQueueRefused("fal returned an unknown queue status");
        return { state: "pending", nextPhase: FAL_RESULT_PHASE };
      }
      if (context.phase !== FAL_RESULT_PHASE) throw new StudioFalQueueRefused("invalid fal queue poll phase");
      const result = await client.result(model, context.providerJobId);
      const field = shape.output;
      const output = result.value[field];
      const file = field === "images" && Array.isArray(output) ? output[0] : output;
      const url = validateFalOutputUrl(typeof file === "object" && file !== null ? (file as Record<string, unknown>)["url"] : undefined);
      let media: { readonly bytes: Uint8Array; readonly mediaType: string };
      try {
        media = await context.downloadMedia(FAL_QUEUE_ENDPOINT, url);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (responseContainsCredential(message, context.apiKey)) throw new StudioFalQueueRefused("fal media download failed");
        throw error;
      }
      if (responseContainsCredential(media.bytes, context.apiKey) || responseContainsCredential(media.mediaType, context.apiKey)) {
        throw new StudioFalQueueRefused("fal media contained a credential");
      }
      return { state: "result", bytes: media.bytes, mediaType: media.mediaType, evidence: evidenceOf(result) };
    },
  };
}
