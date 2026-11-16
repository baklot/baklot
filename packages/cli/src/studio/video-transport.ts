/**
 * The studio video transport (studio-application phase E, slice E7; L46, L48, L49, L56). It prepares and submits one
 * `shot-video` take through a provider's video adapter. A take starts from its approved still: the still's digest is
 * published as a signed URL by the process (publishStartFrame) and placed in the one field the model documents for a
 * first frame. Nothing else is placed: no end frame, no elements, no second reference.
 *
 * prepare makes no provider request and holds no provider key. send makes exactly one paid request, the submit, and
 * returns its job id as pending. poll makes one read of that job and returns the completion bytes as evidence. The
 * caller runs each request inside its hosted authorization; this module never calls paidFetch itself.
 */
import { createHash } from "node:crypto";
import type { ArtifactDigest, ShotContract } from "../../../core/src/domain.ts";
import type { GenerationRequest } from "../../../core/src/ports.ts";
import type { OperationTransport } from "../../../pipeline/src/hosted/operation-state.ts";
import type {
  StudioGenerationRequest,
  StudioMediaTransport,
  StudioPollResult,
  StudioPreparedTransport,
  StudioProviderResponse,
  StudioSendContext,
  StudioSendResult,
  StudioStartFrame,
} from "../../../pipeline/src/hosted/studio/contract.ts";
import type { FetchFn } from "../../../providers/src/atlas-client.ts";
import { ATLAS_KLING_IMAGE, AtlasVideoGenerator } from "../../../providers/src/atlas-video.ts";
import {
  type HostedMediaDownloader,
  type HostedProviderOperation,
  KieVideoGenerator,
  type PreparedKieVideoRequest,
  type PreparedProviderRequest,
} from "../../../providers/src/kie.ts";
import { OXEN_POLL_ENDPOINT, OXEN_VIDEO_ENDPOINT } from "../../../providers/src/oxen-client.ts";
import { OXEN_VIDEO_MODEL_FACTS, OXEN_VIDEO_MODELS, OxenVideoGenerator, type PreparedOxenRequest } from "../../../providers/src/oxen-video.ts";

/** The one KIE model with a sourced first-frame fact (kie.json, kling-3.0/video). Its first frame is `image_urls[0]`. */
export const KIE_START_FRAME_MODEL = "kling-3.0/video";

const KIE_VIDEO_ENDPOINT = "kie.video";
const ATLAS_VIDEO_ENDPOINT = "atlas.video";
/** The operation's label on the hosted authorization. Spend is authorized by the caller's grant, not by this label. */
const HOSTED_ACCOUNT_LABEL = "studio";
/** Every field a typed take request carries. Any other field is a second reference or an element, and is refused. */
const REQUEST_FIELDS: ReadonlySet<string> = new Set([
  "schemaVersion", "operationClass", "shotId", "provider", "model", "prompt", "steering", "width", "height", "aspect",
  "fps", "frames", "durationSeconds", "audioMode", "startFrame", "seed",
]);
/** Pixel heights the Oxen resolution labels name. A label a model does not document is refused by the adapter. */
const OXEN_RESOLUTION_LABELS: Readonly<Record<number, string>> = { 360: "360p", 480: "480p", 720: "720p", 768: "768p", 1080: "1080p", 1440: "2k", 2160: "4k" };

export interface StudioVideoTransportOptions {
  /** Routes kling-3.0/video. Its key arrives with each send, from the operation's credential. */
  readonly kie?: { readonly centsPerCredit?: number } | undefined;
  /** Routes Atlas Kling image-to-video. `fetch` carries the client's requests; a poll's response bytes are read from it as evidence. */
  readonly atlas?: { readonly baseUrl?: string; readonly fetch?: FetchFn | undefined } | undefined;
  /** Routes the Oxen models. `targetRepo` names the repository the generations are queued into. */
  readonly oxen?: { readonly targetRepo: string; readonly targetNamespace?: string; readonly fetch?: FetchFn | undefined } | undefined;
  /**
   * Publishes the take's approved still behind the URL its model reads (L49). The process runs it under the take's claim
   * and signs once per action and digest. The transport takes the URL from here and from nowhere else.
   */
  readonly publishStartFrame: (startFrame: StudioStartFrame) => Promise<{ readonly url: string }>;
}

/** A request the transport will not send. The engine treats a refusal from prepare as a refusal before admission. */
export class StudioVideoRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StudioVideoRefused";
  }
}

/** What prepare hands to send: the provider, the model and the adapter's own prepared request, typed by its provider. */
type VideoHandle =
  | { readonly provider: "kie"; readonly model: string; readonly prepared: PreparedKieVideoRequest }
  | { readonly provider: "atlasCloud"; readonly model: string; readonly prepared: PreparedProviderRequest }
  | { readonly provider: "oxen"; readonly model: string; readonly prepared: PreparedOxenRequest };

/** One poll read as the adapters report it. */
type PollOutcome =
  | { readonly kind: "pending" }
  | { readonly kind: "failed"; readonly reason: string; readonly retryable: boolean }
  | { readonly kind: "ready"; readonly bytes: Uint8Array; readonly mediaType: string };

/**
 * The URL field a provider's first-frame model takes its approved still in, or null when the transport does not place it.
 * The catalog conformance test reads this table: a model whose sourced start-frame fact has no placement fails there.
 */
export function startFramePlacement(provider: string, model: string): string | null {
  if (provider === "kie" && model === KIE_START_FRAME_MODEL) return "image_urls";
  if (provider === "atlasCloud" && model === ATLAS_KLING_IMAGE) return "image";
  if (provider === "oxen" && (OXEN_VIDEO_MODELS as readonly string[]).includes(model)) return "input_image";
  return null;
}

export function createStudioVideoTransport(options: StudioVideoTransportOptions): StudioMediaTransport {
  return {
    async prepare(request: StudioGenerationRequest): Promise<StudioPreparedTransport> {
      const startFrame = refuseUnroutable(request, options);
      const published = await options.publishStartFrame(startFrame);
      return prepareVideo(request, startFrame, published.url, options);
    },

    async send(prepared: StudioPreparedTransport, context?: StudioSendContext): Promise<StudioSendResult> {
      if (prepared.operationClass !== "shot-video" || (context !== undefined && context.operation.operationClass !== prepared.operationClass)) {
        throw new StudioVideoRefused(`operation class ${context?.operation.operationClass ?? prepared.operationClass} does not match the prepared video`);
      }
      if (context === undefined) throw new StudioVideoRefused("a video send needs its send context: the key and the download broker");
      return sendVideo(handleOf(prepared), context, options);
    },

    async poll(context: StudioSendContext & { readonly providerJobId: string }): Promise<StudioPollResult> {
      if (context.operation.operationClass !== "shot-video") {
        throw new StudioVideoRefused(`operation class ${context.operation.operationClass} is not a video`);
      }
      return pollVideo(context, options);
    },
  };
}

/** Refuses a request this transport does not place, and returns its start frame. Every refusal names what it refused. */
function refuseUnroutable(request: StudioGenerationRequest, options: StudioVideoTransportOptions): StudioStartFrame {
  for (const key of Object.keys(request)) {
    if (!REQUEST_FIELDS.has(key)) throw new StudioVideoRefused(`the start-frame transport places no ${key}: a take takes one start frame and nothing else`);
  }
  if (request.operationClass !== "shot-video") throw new StudioVideoRefused(`operation class ${request.operationClass} is not a video`);
  const startFrame = request.startFrame;
  if (startFrame === null) throw new StudioVideoRefused("a take starts from its approved still, and the request names none");
  if (request.provider === "fal") throw new StudioVideoRefused("fal has no sourced start-frame fact, so it is refused for a generated take");
  if (startFramePlacement(request.provider, request.model) === null) {
    throw new StudioVideoRefused(`${request.provider} model ${request.model} has no sourced start-frame fact that this transport places, so it is refused for a generated take`);
  }
  if (request.provider === "kie" && options.kie === undefined) throw new StudioVideoRefused("kie has no configuration in this video transport");
  if (request.provider === "atlasCloud" && options.atlas === undefined) throw new StudioVideoRefused("atlasCloud has no configuration in this video transport");
  if (request.provider === "oxen" && options.oxen === undefined) throw new StudioVideoRefused("oxen has no configuration in this video transport");
  if (request.frames === null || request.fps === null) throw new StudioVideoRefused("a take needs its frame count and frame rate");
  return startFrame;
}

async function prepareVideo(request: StudioGenerationRequest, startFrame: StudioStartFrame, url: string, options: StudioVideoTransportOptions): Promise<StudioPreparedTransport> {
  const requestDigest = digestOf(JSON.stringify(request));
  const resolveAssetUrl = async (digest: string): Promise<string> => {
    if (digest !== startFrame.digest) throw new StudioVideoRefused("the start-frame resolver serves only the take's approved still");
    return url;
  };
  const sound = request.audioMode === "native_joint";
  if (request.provider === "kie") {
    const generator = new KieVideoGenerator({
      credentialMode: "prepare",
      resolveAssetUrl,
      ...(options.kie?.centsPerCredit === undefined ? {} : { centsPerCredit: options.kie.centsPerCredit }),
    });
    const prepared = await generator.prepareSubmission(request.model, generationRequest(request, startFrame, { aspect_ratio: request.aspect, sound }), requestDigest);
    return wrap({ provider: "kie", model: request.model, prepared });
  }
  if (request.provider === "atlasCloud") {
    const generator = new AtlasVideoGenerator({
      credentialMode: "prepare",
      resolveAssetUrl,
      ...(options.atlas?.baseUrl === undefined ? {} : { baseUrl: options.atlas.baseUrl }),
    });
    const prepared = await generator.prepareSubmission(request.model, generationRequest(request, startFrame, { aspect_ratio: request.aspect, sound }));
    return wrap({ provider: "atlasCloud", model: request.model, prepared });
  }
  const oxen = options.oxen;
  if (oxen === undefined) throw new StudioVideoRefused("oxen has no configuration in this video transport");
  const resolution = oxenResolutionOf(request.model, request.height);
  const generator = new OxenVideoGenerator({
    credentialMode: "prepare",
    resolveAssetUrl,
    targetRepo: oxen.targetRepo,
    ...(oxen.targetNamespace === undefined ? {} : { targetNamespace: oxen.targetNamespace }),
  });
  // The folder is a hash of this id and is fixed in the prepared body, so the id is the request's own digest.
  const prepared = await generator.prepareSubmission(request.model, generationRequest(request, startFrame, resolution === undefined ? {} : { resolution }), `studio-take:${requestDigest}`);
  return wrap({ provider: "oxen", model: request.model, prepared });
}

function wrap(handle: VideoHandle): StudioPreparedTransport {
  const transport: OperationTransport = {
    endpointId: handle.prepared.endpointId,
    url: handle.prepared.url,
    method: handle.prepared.method,
    bodyDigest: digestOf(handle.prepared.body),
  };
  // The quote source prices an Atlas video from the body on the handle's top level (E6); the send reads `prepared` (E7).
  return { operationClass: "shot-video", transport, handle: { ...handle, body: handle.prepared.body } };
}

/** The adapter's request, built from the typed take. The adapters read no shot field; the typed request carries only the id. */
function generationRequest(request: StudioGenerationRequest, startFrame: StudioStartFrame, settings: Readonly<Record<string, string | number | boolean>>): GenerationRequest {
  return {
    shot: { id: request.shotId } as unknown as ShotContract,
    prompt: promptFor(request),
    negativePrompt: null,
    referenceImages: [startFrame.digest as ArtifactDigest],
    elements: [],
    frames: request.frames as number,
    fps: request.fps as number,
    width: request.width,
    height: request.height,
    seed: null,
    settings,
  };
}

function oxenResolutionOf(model: string, height: number): string | undefined {
  const facts = OXEN_VIDEO_MODEL_FACTS.find((candidate) => candidate.id === model);
  if (facts === undefined || facts.resolutions === null) return undefined;
  return OXEN_RESOLUTION_LABELS[height] ?? `${height}p`;
}

/** The prompt the adapter sends. Steering reasons follow the prompt, one line each, because the adapter has no field for them. */
function promptFor(request: StudioGenerationRequest): string {
  if (request.steering.length === 0) return request.prompt;
  return [request.prompt, ...request.steering.map((reason) => `Avoid: ${reason}`)].join("\n");
}

async function sendVideo(handle: VideoHandle, context: StudioSendContext, options: StudioVideoTransportOptions): Promise<StudioSendResult> {
  switch (handle.provider) {
    case "kie": {
      const generator = new KieVideoGenerator({
        credentialMode: "hosted",
        apiKey: context.apiKey,
        operation: hostedOperation(context),
        downloadMedia: mediaOf(context, KIE_VIDEO_ENDPOINT),
        ...(options.kie?.centsPerCredit === undefined ? {} : { centsPerCredit: options.kie.centsPerCredit }),
      });
      // KIE documents no idempotency key. The operation row is persisted before send, so its id is the key (kie.ts:520).
      const prepared: PreparedKieVideoRequest = { ...handle.prepared, idempotencyKey: context.operation.id };
      return submitted(() => generator.submitPrepared(prepared));
    }
    case "atlasCloud": {
      const generator = new AtlasVideoGenerator({
        credentialMode: "hosted",
        apiKey: context.apiKey,
        operation: hostedOperation(context),
        downloadMedia: mediaOf(context, ATLAS_VIDEO_ENDPOINT),
        ...(options.atlas?.baseUrl === undefined ? {} : { baseUrl: options.atlas.baseUrl }),
        ...(options.atlas?.fetch === undefined ? {} : { fetchFn: options.atlas.fetch }),
      });
      return submitted(() => generator.submitPrepared(handle.prepared, context.operation.id));
    }
    case "oxen": {
      const oxen = options.oxen;
      if (oxen === undefined) throw new StudioVideoRefused("oxen has no configuration in this video transport");
      const generator = new OxenVideoGenerator({
        credentialMode: "hosted",
        apiKey: context.apiKey,
        operation: hostedOperation(context),
        downloadMedia: mediaOf(context, OXEN_VIDEO_ENDPOINT),
        targetRepo: oxen.targetRepo,
        ...(oxen.targetNamespace === undefined ? {} : { targetNamespace: oxen.targetNamespace }),
        ...(oxen.fetch === undefined ? {} : { fetchFn: oxen.fetch }),
      });
      // Enqueue only: the folder was fixed at prepare, and a studio send never reconciles by folder (L56).
      return submitted(() => generator.enqueuePrepared(handle.prepared));
    }
  }
}

async function pollVideo(context: StudioSendContext & { readonly providerJobId: string }, options: StudioVideoTransportOptions): Promise<StudioPollResult> {
  const endpoint = context.operation.endpointId;
  if (context.operation.provider === "kie" && endpoint === KIE_VIDEO_ENDPOINT) {
    let completion: StudioProviderResponse | null = null;
    const generator = new KieVideoGenerator({
      credentialMode: "hosted",
      apiKey: context.apiKey,
      operation: hostedOperation(context),
      downloadMedia: mediaOf(context, KIE_VIDEO_ENDPOINT),
      recordPollEvidence: async (record) => {
        completion = { httpStatus: record.httpStatus, responseBytes: record.responseBytes };
      },
      ...(options.kie?.centsPerCredit === undefined ? {} : { centsPerCredit: options.kie.centsPerCredit }),
    });
    const outcome = await generator.poll(context.providerJobId);
    return settle(outcome, completion);
  }
  if (context.operation.provider === "atlasCloud" && endpoint === ATLAS_VIDEO_ENDPOINT) {
    const tap = evidenceTap(options.atlas?.fetch, /\/api\/v1\/model\/prediction\//);
    const generator = new AtlasVideoGenerator({
      credentialMode: "hosted",
      apiKey: context.apiKey,
      operation: hostedOperation(context),
      downloadMedia: mediaOf(context, ATLAS_VIDEO_ENDPOINT),
      fetchFn: tap.fetch,
      ...(options.atlas?.baseUrl === undefined ? {} : { baseUrl: options.atlas.baseUrl }),
    });
    const outcome = await generator.poll(context.providerJobId);
    return settle(outcome, tap.evidence());
  }
  const oxen = options.oxen;
  if (context.operation.provider === "oxen" && oxen !== undefined && (endpoint === OXEN_VIDEO_ENDPOINT || endpoint === OXEN_POLL_ENDPOINT)) {
    const tap = evidenceTap(oxen.fetch, /\/api\/ai\/queue\//);
    const generator = new OxenVideoGenerator({
      credentialMode: "hosted",
      apiKey: context.apiKey,
      operation: hostedOperation(context),
      downloadMedia: mediaOf(context, OXEN_VIDEO_ENDPOINT),
      targetRepo: oxen.targetRepo,
      fetchFn: tap.fetch,
    });
    const outcome = await generator.poll(context.providerJobId);
    return settle(outcome, tap.evidence());
  }
  throw new StudioVideoRefused(`no video poll route for ${context.operation.provider} at ${endpoint}`);
}

/** Runs one submit. A 4xx refusal is a definite answer that no job exists; anything else leaves the outcome unknown. */
async function submitted(run: () => Promise<{ readonly providerJobId: string }>): Promise<StudioSendResult> {
  try {
    const submission = await run();
    return { providerJobId: submission.providerJobId, pending: true };
  } catch (error) {
    if (providerRefused(error)) return { providerJobId: null, failed: error instanceof Error ? error.message : String(error) };
    throw error;
  }
}

function providerRefused(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("status" in error)) return false;
  const status = error.status;
  return typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/**
 * Maps one poll read to the engine's result. A retryable failure is not a vendor verdict: the job may still run, so the read
 * reports pending and the next read tries again. Only a failure the vendor reported is a failed poll.
 */
function settle(outcome: PollOutcome, evidence: StudioProviderResponse | null): StudioPollResult {
  switch (outcome.kind) {
    case "pending":
      return { state: "pending" };
    case "failed":
      if (outcome.retryable) return { state: "pending" };
      return { state: "failed", reason: outcome.reason, evidence };
    case "ready":
      return { state: "result", bytes: outcome.bytes, mediaType: outcome.mediaType, evidence };
  }
}

/** The hosted operation the adapter runs its dispatch under. The caller's spend grant authorizes the request. */
function hostedOperation(context: StudioSendContext): HostedProviderOperation {
  return {
    accountId: HOSTED_ACCOUNT_LABEL,
    operationId: context.operation.id,
    credentialRevision: context.operation.credentialRevision,
    execute: async (_request, dispatch) => (await dispatch()).value,
  };
}

function mediaOf(context: StudioSendContext, endpointId: string): HostedMediaDownloader {
  return (url: string) => context.downloadMedia(endpointId, url);
}

/**
 * Records the response of the one poll read the client makes through `fetch`. The adapter keeps no response bytes, so this
 * is the only place the completion body is seen. The request is passed on unchanged.
 */
function evidenceTap(base: FetchFn | undefined, path: RegExp): { readonly fetch: FetchFn; readonly evidence: () => StudioProviderResponse | null } {
  let captured: StudioProviderResponse | null = null;
  const inner: FetchFn = base ?? ((input, init) => globalThis.fetch(input, init));
  return {
    fetch: async (input, init) => {
      const response = await inner(input, init);
      const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if ((init?.method ?? "GET").toUpperCase() === "GET" && path.test(new URL(href).pathname)) {
        captured = { httpStatus: response.status, responseBytes: new Uint8Array(await response.clone().arrayBuffer()) };
      }
      return response;
    },
    evidence: () => captured,
  };
}

/**
 * Reads back the handle wrap() wrote. The provider tag is checked at runtime. The prepared request's type follows that tag,
 * and this transport is the only writer of the handle, so the one cast below is the boundary's known shape.
 */
function handleOf(prepared: StudioPreparedTransport): VideoHandle {
  const handle: unknown = prepared.handle;
  if (typeof handle !== "object" || handle === null || !("provider" in handle) || !("model" in handle) || !("prepared" in handle)) {
    throw new StudioVideoRefused("the prepared transport is not a take this transport prepared");
  }
  if (handle.provider !== "kie" && handle.provider !== "atlasCloud" && handle.provider !== "oxen") {
    throw new StudioVideoRefused("the prepared transport is not a take this transport prepared");
  }
  return handle as VideoHandle;
}

function digestOf(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
