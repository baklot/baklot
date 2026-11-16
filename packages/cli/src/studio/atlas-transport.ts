import { createHash } from "node:crypto";
import { studioRouteFor } from "../../../core/src/provider-endpoints.ts";
import type { OperationTransport } from "../../../pipeline/src/hosted/operation-state.ts";
import type {
  StudioInputRef, StudioMediaRequest, StudioMediaTransport, StudioPollResult,
  StudioPreparedTransport, StudioProviderResponse, StudioSendContext, StudioSendResult,
} from "../../../pipeline/src/hosted/studio/contract.ts";
import { ATLAS_API_BASE_URL, AtlasClient, AtlasError, type FetchFn } from "../../../providers/src/atlas-client.ts";
import { ATLAS_3D_MODELS, buildAtlas3DPayload, type Atlas3DModel } from "../../../providers/src/atlas-3d.ts";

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

/* Each edit model's request fields are in contracts/provider-catalog/sources/raw/atlasCloud/
 * <model-id-with-slashes-replaced-by-hyphens>.json, components.schemas.Input.properties.
 * These lists bind the selected model to its documented single-image placement. */
const IMAGE_ARRAY_MODELS: readonly string[] = [
  "alibaba/wan-2.5/image-edit", "alibaba/wan-2.6/image-edit", "alibaba/wan-2.7-pro/image-edit", "alibaba/wan-2.7/image-edit",
  "black-forest-labs/flux-2-flex/edit", "black-forest-labs/flux-2-pro/edit",
  "bytedance/seedream-v4/edit", "bytedance/seedream-v4/edit-sequential", "bytedance/seedream-v4.5/edit", "bytedance/seedream-v4.5/edit-sequential",
  "bytedance/seedream-v4.7/edit", "bytedance/seedream-v4.7/edit-sequential", "bytedance/seedream-v5.0-flash/edit", "bytedance/seedream-v5.0-lite/edit", "bytedance/seedream-v5.0-lite/edit-sequential", "bytedance/seedream-v5.0-pro/edit",
  "google/nano-banana/edit", "google/nano-banana/edit-developer", "google/nano-banana-pro/edit", "google/nano-banana-pro/edit-developer", "google/nano-banana-pro/edit-ultra",
  "google/nano-banana-2/edit", "google/nano-banana-2/edit-developer", "google/nano-banana-2-lite/edit", "google/nano-banana-2-lite/edit-developer",
  "openai/gpt-image-1-mini/edit", "openai/gpt-image-1.5/edit", "openai/gpt-image-2/edit", "openai/gpt-image-2-developer/edit",
  "openai/gpt-image-2.5-flare/edit", "openai/gpt-image-2.5-flare-developer/edit", "openai/gpt-image-2.5-sunburst/edit", "openai/gpt-image-2.5-sunburst-developer/edit", "openai/gpt-image-2.6-flare/edit", "openai/gpt-image-2.6-sunburst/edit",
  "qwen/qwen-image-2.0/edit", "qwen/qwen-image-2.0-pro/edit",
];
const IMAGE_SINGLE_MODELS: readonly string[] = [
  "atlascloud/qwen-image/edit", "black-forest-labs/flux-kontext-dev", "black-forest-labs/flux-kontext-dev-lora", "luma/uni-1/edit", "luma/uni-1-max/edit",
  "microsoft/mai-image-2.5/edit", "microsoft/mai-image-2.5-flash/edit", "microsoft/mai-image-2.5-pro/edit",
  "tencent/vega-image-1.0-flash/edit", "tencent/vega-image-1.0-lite/edit", "tencent/vega-image-1.0-pro/edit", "tencent/vega-image-1.5-pro/edit",
];
const IMAGE_REFERENCE_MODELS: readonly string[] = [
  "black-forest-labs/flux-3/edit", "bytedance/seedream-v5.5/edit", "google/nano-banana-2.1/edit", "google/nano-banana-2.1-developer/edit",
  "microsoft/mai-image-2.6/edit", "microsoft/mai-image-2.6-flash/edit", "minimax/h3-image/edit", "minimax/h3-image-highspeed/edit",
];
const IMAGE_URLS_MODELS: readonly string[] = ["xai/grok-imagine-image/edit", "xai/grok-imagine-image-quality/edit", "xai/grok-imagine-image-2.0/edit", "xai/grok-imagine-image-2.0-developer/edit"];
const VIDEO_EDIT_MODELS: readonly string[] = [
  "alibaba/happyhorse-1.0/video-edit", "alibaba/wan-2.7/video-edit", "google/gemini-omni-flash/video-edit", "google/gemini-omni-1.1-flash/video-edit", "google/gemini-omni-1.2-flash/video-edit",
  "kwaivgi/kling-v4.0/video-edit", "kwaivgi/kling-v4.0-flash/video-edit", "kwaivgi/kling-video-o3-pro/video-edit", "kwaivgi/kling-video-o3-std/video-edit", "luma/ray-3.2/video-to-video",
];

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
      if (request.operationClass !== "still-edit") reject("The request is not a still edit");
      if (request.area !== null) reject("Atlas Cloud has no documented rectangular edit input for this request");
      let field: string;
      if (IMAGE_ARRAY_MODELS.includes(model)) field = "images";
      else if (IMAGE_SINGLE_MODELS.includes(model)) field = "image";
      else if (IMAGE_REFERENCE_MODELS.includes(model)) field = "reference_images";
      else if (IMAGE_URLS_MODELS.includes(model)) field = "image_urls";
      else reject("This Atlas image edit model has no documented input mapping");
      const url = await publish(request.base);
      return { endpointId: "atlas.image", body: { model, prompt: request.instruction, [field]: field === "image" ? url : [url] } };
    }
    case "video_edit": {
      if (request.operationClass !== "shot-edit") reject("The request is not a shot edit");
      if (request.area !== null) reject("Atlas Cloud has no documented rectangular video edit input for this request");
      if (model === "google/gemini-omni-flash/reference-to-video-developer") {
        // google-gemini-omni-flash-reference-to-video-developer.json documents a single
        // video_clips entry with integer start and ends, at most ten seconds long.
        const duration = request.base.durationSeconds;
        if (duration === null || !Number.isInteger(duration) || duration < 1 || duration > 10) reject("This Atlas model cannot represent the whole input video");
        return { endpointId: "atlas.video", body: { model, prompt: request.instruction, video_clips: [{ url: await publish(request.base), start: 0, ends: duration }] } };
      }
      if (!VIDEO_EDIT_MODELS.includes(model)) reject("This Atlas video edit model has no documented input mapping");
      return { endpointId: "atlas.video", body: { model, prompt: request.instruction, video: await publish(request.base) } };
    }
    case "mesh": {
      if (request.operationClass !== "model-3d") reject("The request is not a 3D model");
      if (request.images.length < 1 || request.images.length > 4) reject("A 3D model needs one to four input images");
      const multi = model === "meshy-v7/multi-image-to-3d" || model.startsWith("hi3d/");
      if (!multi && request.images.length !== 1) reject("This Atlas 3D model accepts one input image");
      // The Seed3D and Hunyuan rapid schemas do not document an untextured mode.
      if (!request.textured && (model === "bytedance/seed3d-v2.0/image-to-3d" || model === "tencent/hunyuan3d-rapid/image-to-3d")) reject("This Atlas 3D model does not document an untextured mode");
      const images = await Promise.all(request.images.map(publish));
      const first = images[0]!;
      if ((ATLAS_3D_MODELS as readonly string[]).includes(model)) {
        // The five model-specific image, texture and GLB fields are documented by their captured schemas.
        const body = buildAtlas3DPayload({ model: model as Atlas3DModel, images, should_texture: request.textured, enable_pbr: request.textured, ...(model === "tencent/hunyuan3d-pro/image-to-3d" ? { generate_type: request.textured ? "Normal" as const : "Geometry" as const } : {}) });
        return { endpointId: "atlas.3d", body };
      }
      // hi3d-v2.1-{fast,pro} and hi3d-v3.0-master image-to-3d schemas document the same fields as quality.
      if (["hi3d/v2.1-fast/image-to-3d", "hi3d/v2.1-pro/image-to-3d", "hi3d/v3.0-master/image-to-3d"].includes(model)) {
        return { endpointId: "atlas.3d", body: { ...buildAtlas3DPayload({ model: "hi3d/v3.0-quality/image-to-3d", images, should_texture: request.textured, enable_pbr: request.textured }), model } };
      }
      // meshy-v7-image-to-3d.json and tencent-hunyuan3d-rapid-image-to-3d.json.
      if (model === "meshy-v7/image-to-3d") return { endpointId: "atlas.3d", body: { model, image: first, should_texture: request.textured, enable_pbr: request.textured, target_formats: ["glb"] } };
      if (model === "tencent/hunyuan3d-rapid/image-to-3d") return { endpointId: "atlas.3d", body: { model, image: first, format: "GLB" } };
      return reject("This Atlas 3D model has no documented input mapping");
    }
    case "speech": {
      if (request.operationClass !== "scratch-narration" && request.operationClass !== "final-voice") reject("The request is not speech");
      if (model !== "elevenlabs/v3/text-to-speech" || request.voice.provider !== "atlasCloud") reject("This Atlas voice has no documented speech mapping");
      const settings = request.settings;
      if (settings !== null && (typeof settings !== "object" || Array.isArray(settings))) reject("Invalid Atlas speech settings");
      const values = (settings ?? {}) as Record<string, unknown>;
      if (Object.keys(values).some((key) => key !== "stability" && key !== "apply_text_normalization")) reject("Unsupported Atlas speech setting");
      const stability = values["stability"] ?? 0.5;
      const normalization = values["apply_text_normalization"] ?? "auto";
      if (typeof stability !== "number" || !Number.isFinite(stability) || stability < 0 || stability > 1 || !["auto", "on", "off"].includes(String(normalization))) reject("Invalid Atlas speech settings");
      // elevenlabs-v3-text-to-speech.json documents each field and its defaults.
      return { endpointId: "atlas.audio", body: { model, text: request.text, voice: request.voice.id, stability, apply_text_normalization: normalization, ...(request.languageCode === null ? {} : { language_code: request.languageCode }) } };
    }
    case "music": {
      if (request.operationClass !== "temp-score" && request.operationClass !== "score") reject("The request is not music");
      if (model !== "suno/chirp-v6") reject("This Atlas music model has no documented input mapping");
      if (!Number.isInteger(request.durationSeconds) || request.durationSeconds < 10 || request.durationSeconds > 360) reject("Atlas music requires a whole duration from 10 to 360 seconds");
      if (Array.from(request.brief).length > 500) reject("Atlas music style allows at most 500 characters");
      if (!request.instrumental) reject("Atlas custom music requires lyrics for a vocal request");
      // suno-chirp-v6.json documents custom mode, style, title, duration, variety and instrumental.
      return { endpointId: "atlas.audio", body: { model, custom: true, instrumental: request.instrumental, style: request.brief, negative_tags: "", title: request.title, duration: request.durationSeconds, variety: "off" } };
    }
    default: return reject("This media kind is not an Atlas edit, audio or 3D request");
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
      const fetchFn: FetchFn = (input, init) => (options.fetch ?? globalThis.fetch)(input, { ...init, redirect: "error" });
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
      let evidence: StudioProviderResponse | null = null;
      const fetchFn: FetchFn = async (input, init) => {
        const response = await (options.fetch ?? globalThis.fetch)(input, { ...init, redirect: "error" });
        const bytes = new Uint8Array(await response.clone().arrayBuffer());
        if (new TextDecoder().decode(bytes).includes(context.apiKey)) throw new StudioAtlasRefused("Atlas response cannot be retained safely");
        evidence = { httpStatus: response.status, responseBytes: bytes };
        return response;
      };
      const client = new AtlasClient({ apiKey: context.apiKey, disableKeychain: true, fetchFn });
      let status;
      try { status = await client.poll(context.providerJobId, { endpointId: endpoint }); }
      catch { throw new StudioAtlasRefused("Atlas prediction could not be read"); }
      if (status.status === "failed") return { state: "failed", reason: "Atlas reported that the prediction failed", evidence };
      if (status.status !== "completed") return { state: "pending" };
      const url = status.outputs?.[0];
      if (!url) return { state: "failed", reason: "Atlas completed without an output", evidence };
      // The injected broker applies the endpoint's configured host, redirect and public-address policy.
      const result = await context.downloadMedia(endpoint, url);
      return { state: "result", bytes: result.bytes, mediaType: result.mediaType, evidence };
    },
  };
}
