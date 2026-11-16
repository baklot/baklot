import { createHash } from "node:crypto";
import type { FetchImpl } from "../../../core/src/spend-authority.ts";
import type {
  StudioGenerationRequest, StudioInputRef, StudioMediaRequest, StudioMediaTransport, StudioPollResult,
  StudioPreparedTransport, StudioProviderResponse, StudioSendContext, StudioSendResult,
} from "../../../pipeline/src/hosted/studio/contract.ts";
import { FalQueueClient, FAL_QUEUE_ENDPOINT, falQueueUrl } from "../../../providers/src/fal-queue.ts";

/** Input and output fields come from these committed fal model pages. */
export const FAL_QUEUE_INPUTS = {
  // contracts/provider-catalog/sources/raw/fal/kontext-llms.txt:31-33,72-74,105-108
  "fal-ai/flux-pro/kontext": { kind: "image_edit", image: "image_url", output: "images" },
  // contracts/provider-catalog/sources/raw/fal/nano-banana-edit-llms.txt:33-35,64-67,109-112
  "fal-ai/nano-banana/edit": { kind: "image_edit", image: "image_urls", output: "images" },
  // contracts/provider-catalog/sources/raw/fal/trellis-llms.txt:33-35,95-100
  "fal-ai/trellis": { kind: "mesh", image: "image_url", output: "model_mesh" },
  // contracts/provider-catalog/sources/raw/fal/trellis-2-llms.txt:36-39,175-177,223-229
  "fal-ai/trellis-2": { kind: "mesh", image: "image_url", output: "model_glb" },
  // contracts/provider-catalog/sources/raw/fal/hunyuan3d-v2-llms.txt:33-35,56-58,82-88
  "fal-ai/hunyuan3d/v2": { kind: "mesh", image: "input_image_url", output: "model_mesh" },
} as const;

type FalQueueModel = keyof typeof FAL_QUEUE_INPUTS;
type FalRequest = Extract<StudioMediaRequest, { readonly kind: "image_edit" | "mesh" }>;
interface FalQueueHandle {
  readonly model: FalQueueModel;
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

function modelOf(value: string): FalQueueModel {
  if (!Object.hasOwn(FAL_QUEUE_INPUTS, value)) throw new StudioFalQueueRefused("fal queue model is not supported");
  return value as FalQueueModel;
}

function requestOf(request: StudioGenerationRequest | StudioMediaRequest): FalRequest {
  if (!("kind" in request) || request.provider !== "fal" ||
      !((request.kind === "image_edit" && request.operationClass === "still-edit") || (request.kind === "mesh" && request.operationClass === "model-3d"))) {
    throw new StudioFalQueueRefused("the request is not a fal edit or mesh");
  }
  const model = modelOf(request.model);
  if (FAL_QUEUE_INPUTS[model].kind !== request.kind) throw new StudioFalQueueRefused("fal model does not accept this request kind");
  if (request.kind === "image_edit" && request.area !== null) throw new StudioFalQueueRefused("fal does not document an edit area for this model");
  if (request.kind === "mesh" && request.images.length !== 1) throw new StudioFalQueueRefused("this fal model needs exactly one image");
  if (request.kind === "mesh" && !request.textured && model !== "fal-ai/hunyuan3d/v2") throw new StudioFalQueueRefused("this fal model does not document an untextured output");
  return request as FalRequest;
}

function inputOf(request: FalRequest, url: string): Readonly<Record<string, unknown>> {
  switch (request.model) {
    case "fal-ai/flux-pro/kontext":
      if (request.kind !== "image_edit") break;
      return { prompt: request.instruction, image_url: url };
    case "fal-ai/nano-banana/edit":
      if (request.kind !== "image_edit") break;
      return { prompt: request.instruction, image_urls: [url] };
    case "fal-ai/trellis": return { image_url: url };
    case "fal-ai/trellis-2": return { image_url: url, resolution: 1024 };
    case "fal-ai/hunyuan3d/v2":
      if (request.kind !== "mesh") break;
      return { input_image_url: url, textured_mesh: request.textured };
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
      const input = requestOf(request);
      const ref = input.kind === "image_edit" ? input.base : input.images[0]!;
      if (!context) throw new StudioFalQueueRefused("a fal queue input needs an action-bound publisher");
      const published = await context.publishInput(ref);
      let url: URL;
      try { url = new URL(published.url); } catch { throw new StudioFalQueueRefused("the published input URL is invalid"); }
      if (url.protocol !== "https:" || url.username || url.password || url.hash) throw new StudioFalQueueRefused("the published input URL is invalid");
      const model = modelOf(input.model);
      const body = inputOf(input, url.href);
      const operationClass = input.kind === "image_edit" ? "still-edit" : "model-3d";
      const handle: FalQueueHandle = { model, operationClass, input: body };
      return { operationClass, handle, transport: { endpointId: FAL_QUEUE_ENDPOINT, method: "POST", url: falQueueUrl(model), bodyDigest: createHash("sha256").update(JSON.stringify(body)).digest("hex") } };
    },

    async send(prepared: StudioPreparedTransport, context?: StudioSendContext): Promise<StudioSendResult> {
      if (!context) throw new StudioFalQueueRefused("a fal queue send needs the operation credential");
      const handle = prepared.handle as FalQueueHandle | null;
      if (!handle || (handle.operationClass !== "still-edit" && handle.operationClass !== "model-3d")) throw new StudioFalQueueRefused("invalid fal queue preparation");
      const model = modelOf(handle.model);
      queueContext(context, handle.operationClass, model);
      if (prepared.operationClass !== handle.operationClass || prepared.transport.endpointId !== FAL_QUEUE_ENDPOINT || prepared.transport.method !== "POST" ||
          prepared.transport.url !== falQueueUrl(model) || prepared.transport.bodyDigest !== createHash("sha256").update(JSON.stringify(handle.input)).digest("hex")) {
        throw new StudioFalQueueRefused("fal queue preparation changed");
      }
      const submission = await new FalQueueClient({ apiKey: context.apiKey, fetch: options.fetch }).submit(model, handle.input);
      return { providerJobId: submission.requestId, pending: true };
    },

    async poll(context: FalPollContext): Promise<StudioPollResult> {
      const model = modelOf(context.operation.model);
      const kind = FAL_QUEUE_INPUTS[model].kind;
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
      const field = FAL_QUEUE_INPUTS[model].output;
      const output = result.value[field];
      const file = field === "images" && Array.isArray(output) ? output[0] : output;
      const url = validateFalOutputUrl(typeof file === "object" && file !== null ? (file as Record<string, unknown>)["url"] : undefined);
      const media = await context.downloadMedia(FAL_QUEUE_ENDPOINT, url);
      return { state: "result", bytes: media.bytes, mediaType: media.mediaType, evidence: evidenceOf(result) };
    },
  };
}
