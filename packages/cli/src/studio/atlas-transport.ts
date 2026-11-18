import { createHash } from "node:crypto";
import { studioRouteFor } from "../../../core/src/provider-endpoints.ts";
import { atlasPollRoute } from "../../../core/src/atlas-poll-route.ts";
import { atlasRequestShape, type AtlasShapeRefusal } from "../../../core/src/atlas-request-shape.ts";
import { paidFetch } from "../../../core/src/spend-authority.ts";
import type { OperationTransport } from "../../../pipeline/src/hosted/operation-state.ts";
import type {
  StudioInputRef, StudioMediaRequest, StudioMediaTransport, StudioPollResult,
  StudioPreparedTransport, StudioProviderResponse, StudioSendContext, StudioSendResult,
} from "../../../pipeline/src/hosted/studio/contract.ts";
import { ATLAS_API_BASE_URL, AtlasClient, AtlasError, type FetchFn } from "../../../providers/src/atlas-client.ts";
import { buildAtlas3DPayload, type Atlas3DModel } from "../../../providers/src/atlas-3d.ts";
import { studioClassHold } from "../../../pipeline/src/hosted/studio/class-holds.ts";
import { responseContainsCredential } from "../../../core/src/secret-scan.ts";

export interface StudioAtlasTransportOptions {
  readonly fetch?: FetchFn | undefined;
}

export class StudioAtlasRefused extends Error {
  constructor(message: string) { super(message); this.name = "StudioAtlasRefused"; }
}

type AtlasEndpoint = "atlas.image" | "atlas.video" | "atlas.audio" | "atlas.3d";
interface AtlasHandle {
  readonly provider: "atlasCloud";
  readonly model: string;
  readonly endpointId: AtlasEndpoint;
  readonly url: string;
  readonly body: string;
}


function digest(body: string): string { return createHash("sha256").update(body).digest("hex"); }
function reject(message: string): never { throw new StudioAtlasRefused(message); }
function namedModel(model: string): string { return model.startsWith("atlas:") ? model.slice(6) : model; }
function inputUrl(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { return reject("The published input URL is invalid"); }
  if (url.protocol !== "https:" || url.username || url.password || url.hash) reject("The published input URL is invalid");
  return value;
}

/** Build only fields documented for the selected model; an unsupported request is refused before admission. */
async function bodyFor(request: StudioMediaRequest, publishInput: ((input: StudioInputRef) => Promise<{ readonly url: string }>) | undefined): Promise<{ endpointId: AtlasEndpoint; body: Record<string, unknown> }> {
  if (request.provider !== "atlasCloud") reject("The request is not for Atlas Cloud");
  const model = namedModel(request.model);
  const publish = async (input: StudioInputRef) => {
    if (!publishInput) return reject("Atlas input publication requires the claimed action");
    return inputUrl((await publishInput(input)).url);
  };
  switch (request.kind) {
    case "image_edit": {
      const shape = atlasRequestShape({ model }, request);
      if (!shape.usable) return reject(shapeMessage(shape.reason, request.kind));
      const field = shape.inputField;
      if (!field || !["image", "images", "reference_images", "image_urls"].includes(field)) return reject("This Atlas image edit model has no documented input mapping");
      const url = await publish(request.base);
      return { endpointId: "atlas.image", body: { model, prompt: request.instruction, [field]: field === "image" ? url : [url] } };
    }
    case "video_edit": {
      const shape = atlasRequestShape({ model }, request);
      if (!shape.usable) return reject(shapeMessage(shape.reason, request.kind));
      if (shape.inputField === "video_clips") {
        return { endpointId: "atlas.video", body: { model, prompt: request.instruction, video_clips: [{ url: await publish(request.base), start: 0, ends: request.base.durationSeconds }] } };
      }
      if (shape.inputField !== "video") return reject("This Atlas video edit model has no documented input mapping");
      return { endpointId: "atlas.video", body: { model, prompt: request.instruction, video: await publish(request.base) } };
    }
    case "mesh": {
      const shape = atlasRequestShape({ model }, request);
      if (!shape.usable) return reject(shapeMessage(shape.reason, request.kind));
      const images = await Promise.all(request.images.map(publish));
      const first = images[0]!;
      if (shape.meshProfile === "standard") {
        const body = buildAtlas3DPayload({ model: model as Atlas3DModel, images, should_texture: request.textured, enable_pbr: request.textured, generate_type: request.textured ? "Normal" : "Geometry" });
        return { endpointId: "atlas.3d", body };
      }
      if (shape.meshProfile === "hi3d") {
        return { endpointId: "atlas.3d", body: { ...buildAtlas3DPayload({ model: "hi3d/v3.0-quality/image-to-3d", images, should_texture: request.textured, enable_pbr: request.textured }), model } };
      }
      if (shape.meshProfile === "meshy_single") return { endpointId: "atlas.3d", body: { model, image: first, should_texture: request.textured, enable_pbr: request.textured, target_formats: ["glb"] } };
      if (shape.meshProfile === "hunyuan_rapid") return { endpointId: "atlas.3d", body: { model, image: first, format: "GLB" } };
      return reject("This Atlas 3D model has no documented input mapping");
    }
    case "speech": {
      const shape = atlasRequestShape({ model }, request);
      if (!shape.usable) return reject(shapeMessage(shape.reason, request.kind));
      if (!shape.speechSettings) return reject("Invalid Atlas speech settings");
      return { endpointId: "atlas.audio", body: { model, text: request.text, voice: request.voice.id, stability: shape.speechSettings.stability, apply_text_normalization: shape.speechSettings.normalization, ...(request.languageCode === null ? {} : { language_code: request.languageCode }) } };
    }
    case "music": {
      const shape = atlasRequestShape({ model }, request);
      if (!shape.usable) return reject(shapeMessage(shape.reason, request.kind));
      return { endpointId: "atlas.audio", body: { model, custom: true, instrumental: request.instrumental, style: request.brief, negative_tags: "", title: request.title, duration: request.durationSeconds, variety: "off" } };
    }
    default: return reject("This media kind is not an Atlas edit, audio or 3D request");
  }
}

function shapeMessage(reason: AtlasShapeRefusal, kind: StudioMediaRequest["kind"]): string {
  switch (reason) {
    case "stillModel":
    case "resolution":
    case "aspect":
    case "startFrame":
    case "seed":
    case "promptLength":
    case "videoModel": return "This Atlas request shape is unavailable";
    case "operationClass": return kind === "image_edit" ? "The request is not a still edit" : kind === "video_edit" ? "The request is not a shot edit" : kind === "mesh" ? "The request is not a 3D model" : kind === "speech" ? "The request is not speech" : "The request is not music";
    case "unsupported":
    case "extraFields": return "This Atlas request shape is unavailable";
    case "editArea": return kind === "video_edit" ? "Atlas Cloud has no documented rectangular video edit input for this request" : "Atlas Cloud has no documented rectangular edit input for this request";
    case "submitRoute": return "The documented submit route is not available for this Atlas image edit";
    case "editInput": return "This Atlas image edit model has no documented input mapping";
    case "videoInput": return "This Atlas video edit model has no documented input mapping";
    case "durationSeconds": return kind === "music" ? "Atlas music requires a whole duration from 10 to 360 seconds" : "This Atlas model cannot represent the whole input video";
    case "maxImages": return "A 3D model needs one to four input images";
    case "singleImage": return "This Atlas 3D model accepts one input image";
    case "untextured": return "This Atlas 3D model does not document an untextured mode";
    case "meshModel": return "This Atlas 3D model has no documented input mapping";
    case "voiceModel": return "This Atlas voice has no documented speech mapping";
    case "voiceSettings": return "Invalid Atlas speech settings";
    case "voiceSettingsUnsupported": return "Unsupported Atlas speech setting";
    case "musicModel": return "This Atlas music model has no documented input mapping";
    case "musicStyle": return "Atlas music style allows at most 500 characters";
    case "instrumental": return "Atlas custom music requires lyrics for a vocal request";
  }
}

function routeUrl(endpoint: AtlasEndpoint): string {
  const route = endpoint === "atlas.video" ? "generateVideo" : endpoint === "atlas.audio" ? "generateAudio" : "generateImage";
  return `${ATLAS_API_BASE_URL}/api/v1/model/${route}`;
}
function handleOf(prepared: StudioPreparedTransport): AtlasHandle {
  const value = prepared.handle;
  if (!value || typeof value !== "object" || !("provider" in value) || value.provider !== "atlasCloud" || !("body" in value) || typeof value.body !== "string" || !("model" in value) || typeof value.model !== "string" || !("url" in value) || typeof value.url !== "string" || !("endpointId" in value) || typeof value.endpointId !== "string" || !["atlas.image", "atlas.video", "atlas.audio", "atlas.3d"].includes(value.endpointId)) reject("Invalid prepared Atlas request");
  const handle = value as AtlasHandle;
  if (handle.url !== routeUrl(handle.endpointId) || prepared.transport.endpointId !== handle.endpointId || prepared.transport.url !== handle.url || prepared.transport.method !== "POST" || prepared.transport.bodyDigest !== digest(handle.body)) reject("Prepared Atlas request does not match its transport");
  return handle;
}
function assertContext(context: StudioSendContext, endpoint: string, operationClass: string, model?: string): void {
  const route = studioRouteFor("atlasCloud", context.operation.operationClass);
  if (!context.apiKey || !context.operation.id.trim() || !Number.isSafeInteger(context.operation.credentialRevision) || context.operation.credentialRevision < 1 || route?.endpointId !== endpoint || context.operation.provider !== "atlasCloud" || context.operation.endpointId !== endpoint || context.operation.operationClass !== operationClass || (model !== undefined && namedModel(context.operation.model) !== model)) reject("Atlas operation does not match the prepared request");
}

/** The operation id is sent as the key; Atlas does not document deduplication. */
export function createStudioAtlasTransport(options: StudioAtlasTransportOptions = {}): StudioMediaTransport {
  return {
    async prepare(request, context) {
      if (!("kind" in request)) reject("Atlas shot requests use the existing still and video transports");
      const hold = studioClassHold(request.operationClass);
      if (hold !== null) reject(hold.reason);
      if (atlasPollRoute(request.model) === null) reject("This Atlas model has no documented result endpoint");
      const made = await bodyFor(request, context?.publishInput);
      const body = JSON.stringify(made.body);
      const url = routeUrl(made.endpointId);
      const handle: AtlasHandle = { provider: "atlasCloud", model: namedModel(request.model), endpointId: made.endpointId, url, body };
      const transport: OperationTransport = { endpointId: made.endpointId, url, method: "POST", bodyDigest: digest(body) };
      return { operationClass: request.operationClass, transport, handle };
    },
    async send(prepared, context): Promise<StudioSendResult> {
      if (!context) reject("An Atlas send needs its operation context");
      const handle = handleOf(prepared);
      assertContext(context, handle.endpointId, prepared.operationClass, handle.model);
      const fetchFn: FetchFn = async (input, init) => {
        const response = await (options.fetch ?? globalThis.fetch)(input, { ...init, redirect: "error" });
        if (responseContainsCredential(new Uint8Array(await response.clone().arrayBuffer()), context.apiKey)) throw new StudioAtlasRefused("Atlas response cannot be retained safely");
        return response;
      };
      const client = new AtlasClient({ apiKey: context.apiKey, disableKeychain: true, fetchFn });
      try {
        const result = await client.submit(handle.url, handle.body, { endpointId: handle.endpointId, idempotencyKey: context.operation.id });
        if (!/^[A-Za-z0-9_-]{1,500}$/.test(result.predictionId)) throw new Error("Invalid Atlas prediction id");
        return { providerJobId: result.predictionId, pending: true };
      } catch (error) {
        if (error instanceof AtlasError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) return { providerJobId: null, failed: `Atlas submission refused (HTTP ${error.status})` };
        throw new StudioAtlasRefused("Atlas submission outcome is unknown");
      }
    },
    async poll(context): Promise<StudioPollResult> {
      const endpoint = context.operation.endpointId;
      if (!["atlas.image", "atlas.video", "atlas.audio", "atlas.3d"].includes(endpoint)) reject("Invalid Atlas poll endpoint");
      assertContext(context, endpoint, context.operation.operationClass);
      if (!/^[A-Za-z0-9_-]{1,500}$/.test(context.providerJobId) || context.providerJobId !== context.operation.providerJobId) reject("Atlas poll does not name the acknowledged prediction");
      const route = atlasPollRoute(context.operation.model);
      if (route === null) reject("This Atlas model has no documented result endpoint");
      const target = `${ATLAS_API_BASE_URL}/api/v1/model/${route.path}/${context.providerJobId}`;
      let response: Response;
      try {
        response = await paidFetch(endpoint, target, { method: "GET", headers: { Authorization: `Bearer ${context.apiKey}`, "User-Agent": "backlot" }, redirect: "error" }, options.fetch);
      } catch {
        throw new StudioAtlasRefused("Atlas prediction could not be read");
      }
      const responseBytes = new Uint8Array(await response.arrayBuffer());
      if (responseContainsCredential(responseBytes, context.apiKey)) reject("Atlas response cannot be retained safely");
      if (!response.ok) reject("Atlas prediction could not be read");
      const evidence: StudioProviderResponse = { httpStatus: response.status, responseBytes };
      let parsed: unknown;
      try { parsed = JSON.parse(new TextDecoder().decode(responseBytes)); }
      catch { return reject("Atlas prediction returned invalid JSON"); }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) reject("Atlas prediction returned invalid JSON");
      if ("code" in parsed && parsed.code !== 200 && parsed.code !== "200") reject("Atlas prediction could not be read");
      const nested = "data" in parsed ? parsed.data : null;
      const value = nested && typeof nested === "object" && !Array.isArray(nested) ? nested : parsed;
      if ("id" in value && value.id !== context.providerJobId) reject("Atlas prediction returned a different job");
      const status = "status" in value && typeof value.status === "string" ? value.status.toLowerCase() : "";
      if (status === "failed" || status === "timeout") return { state: "failed", reason: "Atlas reported that the prediction failed", evidence };
      if (status !== "completed" && status !== "succeeded" && status !== "success") return { state: "pending" };
      const outputs = route.output in value ? value[route.output as keyof typeof value] : undefined;
      const url = Array.isArray(outputs) && typeof outputs[0] === "string" ? outputs[0] : undefined;
      if (!url) return { state: "failed", reason: "Atlas completed without an output", evidence };
      if (responseContainsCredential(url, context.apiKey)) reject("Atlas output URL cannot be used safely");
      // The injected broker applies the endpoint's configured host, redirect and public-address policy.
      let result: { readonly bytes: Uint8Array; readonly mediaType: string };
      try { result = await context.downloadMedia(endpoint, url); }
      catch { throw new StudioAtlasRefused("Atlas media download failed"); }
      if (responseContainsCredential(result.bytes, context.apiKey) || responseContainsCredential(result.mediaType, context.apiKey)) reject("Atlas output cannot be retained safely");
      return { state: "result", bytes: result.bytes, mediaType: result.mediaType, evidence };
    },
  };
}
