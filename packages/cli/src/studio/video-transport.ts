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
import { atlasRequestShape } from "../../../core/src/atlas-request-shape.ts";
import { KIE_SHOT_VIDEO_MODEL, kieRequestShape } from "../../../core/src/kie-request-shape.ts";
import { oxenRequestShape, oxenResolutionOf } from "../../../core/src/oxen-request-shape.ts";
import { sandRequestShape } from "../../../core/src/sand-request-shape.ts";
import type { CatalogEntry } from "../../../core/src/provider-catalog-entry.ts";
import { studioShotExtraField } from "../../../core/src/studio-generation-fields.ts";
import { operationTransportDigest, type OperationTransport } from "../../../pipeline/src/hosted/operation-state.ts";
import { PROVIDER_POLL_EVIDENCE_MAX_BYTES } from "../../../pipeline/src/hosted/studio/poll-limits.ts";
import { loadStudioPack } from "../../../pipeline/src/hosted/studio/pack/load.ts";
import { loadProviderCatalog } from "../../../pipeline/src/hosted/provider-catalog.ts";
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
import { OxenVideoGenerator, type PreparedOxenRequest } from "../../../providers/src/oxen-video.ts";
import { SandClient, SandError, SAND_TASKS_URL } from "../../../providers/src/sand-client.ts";
import { SAND_MAGI_2, SandVideoGenerator } from "../../../providers/src/sand-video.ts";
import { responseContainsCredential } from "../../../core/src/secret-scan.ts";

/** The one KIE model with a sourced first-frame fact (kie.json, kling-3.0/video). Its first frame is `image_urls[0]`. */
export const KIE_START_FRAME_MODEL = KIE_SHOT_VIDEO_MODEL;

const KIE_VIDEO_ENDPOINT = "kie.video";
/** Added at send from the persisted operation id, never from a prepared request. */
export const OXEN_OPERATION_BOUND_FIELD = "target_directory";
const ATLAS_VIDEO_ENDPOINT = "atlas.video";
/** The operation's label on the hosted authorization. Spend is authorized by the caller's grant, not by this label. */
const HOSTED_ACCOUNT_LABEL = "studio";

export interface StudioVideoTransportOptions {
  /** Routes kling-3.0/video. Its key arrives with each send, from the operation's credential. */
  readonly kie?: { readonly centsPerCredit?: number } | undefined;
  /** Routes Atlas Kling image-to-video. `fetch` carries the client's requests; a poll's response bytes are read from it as evidence. */
  readonly atlas?: { readonly baseUrl?: string; readonly fetch?: FetchFn | undefined } | undefined;
  /** Routes the Oxen models. `targetRepo` names the repository the generations are queued into. */
  readonly oxen?: { readonly targetRepo: string; readonly targetNamespace?: string; readonly fetch?: FetchFn | undefined } | undefined;
  /** Sand remains held by the host until its pilot and output policy are authorized. */
  readonly sand?: { readonly fetch?: FetchFn | undefined; readonly catalog?: () => CatalogEntry | null } | undefined;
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

type PreparedSandRequest = { readonly endpointId: "sand.video"; readonly url: string; readonly method: "POST"; readonly body: string };

/** What prepare hands to send, typed by provider. */
type VideoHandle =
  | { readonly provider: "kie"; readonly model: string; readonly prepared: PreparedKieVideoRequest }
  | { readonly provider: "atlasCloud"; readonly model: string; readonly prepared: PreparedProviderRequest }
  | { readonly provider: "oxen"; readonly model: string; readonly prepared: PreparedOxenRequest }
  | { readonly provider: "sand"; readonly model: string; readonly prepared: PreparedSandRequest };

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
  if (provider === "oxen" && loadStudioPack().code.providerData.oxen.some((fact) => fact.id === model)) return "input_image";
  if (provider === "sand" && model === SAND_MAGI_2) return "content.image_url.first_frame";
  return null;
}

export function createStudioVideoTransport(options: StudioVideoTransportOptions): StudioMediaTransport {
  return {
    async prepare(request: StudioGenerationRequest, context): Promise<StudioPreparedTransport> {
      const startFrame = refuseUnroutable(request, options);
      if (context?.admittedTransportDigest === undefined) {
        const offer = { model: request.model, operationClass: request.operationClass };
        const sandEntry = request.provider === "sand" ? (options.sand?.catalog?.() ?? loadProviderCatalog().entry("sand", request.model)) : null;
        const shape = request.provider === "kie" ? kieRequestShape(offer, request)
          : request.provider === "atlasCloud" ? atlasRequestShape(offer, request)
          : request.provider === "sand" ? (sandEntry == null ? { usable: false as const, reason: "videoModel" } : sandRequestShape(sandEntry, request))
          : oxenRequestShape(offer, request, loadStudioPack().code.providerData.oxen);
        if (!shape.usable) throw new StudioVideoRefused(`${request.provider} cannot prepare this take: ${shape.reason}`);
      }
      const published = await options.publishStartFrame(startFrame);
      const current = await prepareVideo(request, startFrame, published.url, options, context?.operationId, false);
      if (context?.admittedTransportDigest && context.admittedTransportDigest !== operationTransportDigest(current.transport)) {
        const earlier = await prepareVideo(request, startFrame, published.url, options, context.operationId, true);
        if (operationTransportDigest(earlier.transport) === context.admittedTransportDigest) return earlier;
      }
      return current;
    },

    async send(prepared: StudioPreparedTransport, context?: StudioSendContext): Promise<StudioSendResult> {
      if (prepared.operationClass !== "shot-video" || (context !== undefined && context.operation.operationClass !== prepared.operationClass)) {
        throw new StudioVideoRefused(`operation class ${context?.operation.operationClass ?? prepared.operationClass} does not match the prepared video`);
      }
      if (context === undefined) throw new StudioVideoRefused("a video send needs its send context: the key and the download broker");
      const handle = handleOf(prepared);
      if (handle.provider === "oxen" && (context.operation.provider !== "oxen" || context.operation.endpointId !== OXEN_VIDEO_ENDPOINT ||
        context.operation.model !== handle.model || prepared.transport.endpointId !== handle.prepared.endpointId ||
        prepared.transport.url !== handle.prepared.url || prepared.transport.method !== handle.prepared.method ||
        prepared.transport.bodyDigest !== digestOf(handle.prepared.body))) {
        throw new StudioVideoRefused("the Oxen operation does not match its prepared transport");
      }
      if (handle.provider === "sand" && (context.operation.provider !== "sand" || context.operation.endpointId !== "sand.video" ||
        context.operation.model !== handle.model || prepared.transport.endpointId !== handle.prepared.endpointId ||
        prepared.transport.url !== handle.prepared.url || prepared.transport.method !== handle.prepared.method ||
        prepared.transport.bodyDigest !== digestOf(handle.prepared.body))) {
        throw new StudioVideoRefused("the Sand operation does not match its prepared transport");
      }
      return sendVideo(handle, context, options);
    },

    async poll(context: StudioSendContext & { readonly providerJobId: string }): Promise<StudioPollResult> {
      if (context.operation.operationClass !== "shot-video") {
        throw new StudioVideoRefused(`operation class ${context.operation.operationClass} is not a video`);
      }
      return pollVideo(context, options);
    },
  };
}

export interface OxenReconcileContext {
  readonly operation: StudioSendContext["operation"] & { readonly state: "unknown" };
  readonly apiKey: string;
  readonly targetRepo: string;
  readonly targetNamespace?: string;
  readonly fetch?: FetchFn;
  /** Runs each filtered listing inside its own hosted one-request authority scope. */
  readonly withRead?: <T>(read: () => Promise<T>) => Promise<T>;
  authorize(transport: OperationTransport): Promise<void>;
}

export type StudioOxenReconciliation =
  | { readonly kind: "adopted"; readonly providerJobId: string }
  | { readonly kind: "held"; readonly reason: "none_found" | "multiple_found" };

/** P9 authorizes each exact operation folder and its five status reads on an unknown operation. */
export const OXEN_RECONCILIATION_READ = {
  endpointId: OXEN_POLL_ENDPOINT, method: "GET", host: "hub.oxen.ai", path: "/api/ai/queue",
  folder: "studio-op/<operationId>", requiredQuery: ["repo", "folder", "status"], optionalQuery: ["namespace"],
  statuses: ["queued", "processing", "succeeded", "failed", "cancelled"],
} as const;

/** The listing does not establish non-submission: oxen-queue.md lines 95-112 documents filters, not consistency. */
export async function reconcileOxenOperation(context: OxenReconcileContext): Promise<StudioOxenReconciliation> {
  const operation = context.operation;
  if (operation.state !== "unknown" || operation.provider !== "oxen" || operation.endpointId !== OXEN_VIDEO_ENDPOINT ||
    operation.operationClass !== "shot-video" || operation.providerJobId !== null || !/^[A-Za-z0-9_-]+$/.test(operation.id) || !context.targetRepo) {
    throw new StudioVideoRefused("Oxen reconciliation needs an unknown video operation.");
  }
  const folder = `studio-op/${operation.id}`;
  const fetchFn: FetchFn = async (input, init) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href);
    const keys = [...url.searchParams.keys()];
    const expectedKeys: readonly string[] = context.targetNamespace === undefined ? OXEN_RECONCILIATION_READ.requiredQuery : [...OXEN_RECONCILIATION_READ.requiredQuery, ...OXEN_RECONCILIATION_READ.optionalQuery];
    if (url.protocol !== "https:" || url.host !== OXEN_RECONCILIATION_READ.host || url.pathname !== OXEN_RECONCILIATION_READ.path || url.username || url.password || url.hash ||
      (init?.method ?? "GET") !== OXEN_RECONCILIATION_READ.method || keys.length !== expectedKeys.length || expectedKeys.some((key) => keys.filter((part) => part === key).length !== 1) ||
      url.searchParams.get("repo") !== context.targetRepo || url.searchParams.get("folder") !== folder ||
      (context.targetNamespace !== undefined && url.searchParams.get("namespace") !== context.targetNamespace) ||
      !(OXEN_RECONCILIATION_READ.statuses as readonly string[]).includes(url.searchParams.get("status") ?? "")) {
      throw new StudioVideoRefused("Invalid Oxen reconciliation read.");
    }
    await context.authorize({ endpointId: OXEN_POLL_ENDPOINT, method: "GET", url: href, bodyDigest: digestOf("") });
    const response = await (context.fetch ?? globalThis.fetch)(input, init);
    if (responseContainsCredential(new Uint8Array(await response.clone().arrayBuffer()), context.apiKey)) throw new StudioVideoRefused("Oxen returned unsafe evidence.");
    return response;
  };
  const generator = new OxenVideoGenerator({
    facts: loadStudioPack().code.providerData.oxen,
    apiKey: context.apiKey, targetRepo: context.targetRepo,
    ...(context.targetNamespace === undefined ? {} : { targetNamespace: context.targetNamespace }), fetchFn,
  });
  try {
    const found = await generator.findOperationGenerations(context.targetRepo, folder, context.withRead);
    if (found.length === 0) return { kind: "held", reason: "none_found" };
    if (found.length > 1) return { kind: "held", reason: "multiple_found" };
    return { kind: "adopted", providerJobId: found[0]!.generationId };
  } catch {
    throw new StudioVideoRefused("Oxen reconciliation could not be read safely.");
  }
}

/** Refuses a request this transport does not place, and returns its start frame. Every refusal names what it refused. */
function refuseUnroutable(request: StudioGenerationRequest, options: StudioVideoTransportOptions): StudioStartFrame {
  const extra = studioShotExtraField(request);
  if (extra !== null) throw new StudioVideoRefused(`the start-frame transport places no ${extra}: a take takes one start frame and nothing else`);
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
  if (request.provider === "sand" && options.sand === undefined) throw new StudioVideoRefused("sand has no configuration in this video transport");
  if (request.frames === null || request.fps === null) throw new StudioVideoRefused("a take needs its frame count and frame rate");
  return startFrame;
}

async function prepareVideo(request: StudioGenerationRequest, startFrame: StudioStartFrame, url: string, options: StudioVideoTransportOptions, operationId: string | undefined, legacy: boolean): Promise<StudioPreparedTransport> {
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
    const prepared = await generator.prepareSubmission(request.model, generationRequest(request, startFrame, { aspect_ratio: request.aspect, sound }, legacy), requestDigest);
    return wrap({ provider: "kie", model: request.model, prepared });
  }
  if (request.provider === "atlasCloud") {
    const generator = new AtlasVideoGenerator({
      credentialMode: "prepare",
      resolveAssetUrl,
      ...(options.atlas?.baseUrl === undefined ? {} : { baseUrl: options.atlas.baseUrl }),
    });
    const prepared = await generator.prepareSubmission(request.model, generationRequest(request, startFrame, { aspect_ratio: request.aspect, sound }, legacy));
    return wrap({ provider: "atlasCloud", model: request.model, prepared });
  }
  if (request.provider === "sand") {
    const generator = new SandVideoGenerator({ credentialMode: "prepare", resolveAssetUrl });
    const body = await generator.prepareSubmission(request.model, generationRequest(request, startFrame, { generate_audio: false }, legacy));
    return wrap({ provider: "sand", model: request.model, prepared: { endpointId: "sand.video", url: SAND_TASKS_URL, method: "POST", body: JSON.stringify(body) } });
  }
  const oxen = options.oxen;
  if (oxen === undefined) throw new StudioVideoRefused("oxen has no configuration in this video transport");
  const resolution = oxenResolutionOf(request.model, request.height, loadStudioPack().code.providerData.oxen);
  const generator = new OxenVideoGenerator({
    facts: loadStudioPack().code.providerData.oxen,
    credentialMode: "prepare",
    resolveAssetUrl,
    targetRepo: oxen.targetRepo,
    ...(oxen.targetNamespace === undefined ? {} : { targetNamespace: oxen.targetNamespace }),
  });
  if (!legacy && (!operationId || !/^[A-Za-z0-9_-]+$/.test(operationId))) throw new StudioVideoRefused("Oxen preparation needs its operation id");
  const prepared = await generator.prepareSubmission(request.model, generationRequest(request, startFrame, resolution === undefined ? {} : { resolution }, legacy), legacy ? `studio-take:${requestDigest}` : operationId!);
  if (legacy) return wrap({ provider: "oxen", model: request.model, prepared });
  const body = JSON.parse(prepared.body) as Record<string, unknown>;
  const operationFolder = `studio-op/${operationId}`;
  body[OXEN_OPERATION_BOUND_FIELD] = operationFolder;
  return wrap({ provider: "oxen", model: request.model, prepared: { ...prepared, body: JSON.stringify(body), operationFolder } });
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
function generationRequest(request: StudioGenerationRequest, startFrame: StudioStartFrame, settings: Readonly<Record<string, string | number | boolean>>, legacy: boolean): GenerationRequest {
  return {
    shot: { id: request.shotId } as unknown as ShotContract,
    prompt: legacy ? [request.prompt, ...request.steering.map((reason) => `Avoid: ${reason}`)].join("\n") : promptFor(request),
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


/** The prompt the adapter sends. Steering reasons follow the prompt, one line each, because the adapter has no field for them. */
function promptFor(request: StudioGenerationRequest): string {
  if (request.steering.length === 0) return request.prompt;
  return [request.prompt, ...request.steering.map((reason) => `Change: ${reason}`)].join("\n");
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
      return submitted(() => generator.submitPrepared(prepared), context.apiKey);
    }
    case "atlasCloud": {
      const generator = new AtlasVideoGenerator({
        credentialMode: "hosted",
        apiKey: context.apiKey,
        operation: hostedOperation(context),
        downloadMedia: mediaOf(context, ATLAS_VIDEO_ENDPOINT),
        ...(options.atlas?.baseUrl === undefined ? {} : { baseUrl: options.atlas.baseUrl }),
        fetchFn: safeProviderFetch(options.atlas?.fetch, context.apiKey),
      });
      return submitted(() => generator.submitPrepared(handle.prepared, context.operation.id), context.apiKey);
    }
    case "oxen": {
      const oxen = options.oxen;
      if (oxen === undefined) throw new StudioVideoRefused("oxen has no configuration in this video transport");
      const generator = new OxenVideoGenerator({
        facts: loadStudioPack().code.providerData.oxen,
        credentialMode: "hosted",
        apiKey: context.apiKey,
        operation: hostedOperation(context),
        downloadMedia: mediaOf(context, OXEN_VIDEO_ENDPOINT),
        targetRepo: oxen.targetRepo,
        ...(oxen.targetNamespace === undefined ? {} : { targetNamespace: oxen.targetNamespace }),
        fetchFn: safeProviderFetch(oxen.fetch, context.apiKey),
      });
      // The operation folder is part of the prepared and authorized request bytes.
      if (handle.prepared.operationFolder !== `studio-op/${context.operation.id}`) throw new StudioVideoRefused("the Oxen folder does not match the operation");
      try {
        const submission = await generator.enqueuePrepared(handle.prepared);
        return { providerJobId: submission.providerJobId, pending: true };
      } catch (error) {
        if (providerRefused(error)) return { providerJobId: null, failed: "Oxen rejected the submission." };
        throw new StudioVideoRefused("Oxen submission outcome is unknown.");
      }
    }
    case "sand": {
      if (options.sand === undefined) throw new StudioVideoRefused("sand has no configuration in this video transport");
      const client = new SandClient(context.apiKey, boundedSandFetch(options.sand.fetch, context.apiKey));
      return submitted(async () => ({ providerJobId: await client.createPrepared(handle.prepared.body) }), context.apiKey);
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
        if (responseContainsCredential(record.responseBytes, context.apiKey)) throw new StudioVideoRefused("The provider returned unsafe evidence.");
        completion = { httpStatus: record.httpStatus, responseBytes: record.responseBytes };
      },
      ...(options.kie?.centsPerCredit === undefined ? {} : { centsPerCredit: options.kie.centsPerCredit }),
    });
    try {
      const outcome = await generator.poll(context.providerJobId);
      if (outcome.kind === "failed" && responseContainsCredential(outcome.reason, context.apiKey)) throw new StudioVideoRefused("The provider returned unsafe error text.");
      return settle(outcome, completion);
    } catch {
      throw new StudioVideoRefused("The KIE poll could not be read safely.");
    }
  }
  if (context.operation.provider === "atlasCloud" && endpoint === ATLAS_VIDEO_ENDPOINT) {
    const tap = evidenceTap(options.atlas?.fetch, /\/api\/v1\/model\/prediction\//, context.apiKey);
    const generator = new AtlasVideoGenerator({
      credentialMode: "hosted",
      apiKey: context.apiKey,
      operation: hostedOperation(context),
      downloadMedia: mediaOf(context, ATLAS_VIDEO_ENDPOINT),
      fetchFn: tap.fetch,
      ...(options.atlas?.baseUrl === undefined ? {} : { baseUrl: options.atlas.baseUrl }),
    });
    try {
      const outcome = await generator.poll(context.providerJobId);
      if (outcome.kind === "failed" && responseContainsCredential(outcome.reason, context.apiKey)) throw new StudioVideoRefused("The provider returned unsafe error text.");
      return settle(outcome, tap.evidence());
    } catch {
      throw new StudioVideoRefused("The Atlas poll could not be read safely.");
    }
  }
  const oxen = options.oxen;
  if (context.operation.provider === "oxen" && oxen !== undefined && (endpoint === OXEN_VIDEO_ENDPOINT || endpoint === OXEN_POLL_ENDPOINT)) {
    if (context.operation.providerJobId !== context.providerJobId) throw new StudioVideoRefused("the poll does not match the acknowledged generation");
    const tap = evidenceTap(oxen.fetch, /\/api\/ai\/queue\//, context.apiKey);
    const generator = new OxenVideoGenerator({
      facts: loadStudioPack().code.providerData.oxen,
      credentialMode: "hosted",
      apiKey: context.apiKey,
      operation: hostedOperation(context),
      downloadMedia: async (url) => {
        if (responseContainsCredential(url, context.apiKey)) throw new StudioVideoRefused("Oxen returned an unsafe output URL.");
        const media = await context.downloadMedia(OXEN_VIDEO_ENDPOINT, url);
        if (responseContainsCredential(media.bytes, context.apiKey) || responseContainsCredential(media.mediaType, context.apiKey)) throw new StudioVideoRefused("Oxen returned unsafe media.");
        return media;
      },
      targetRepo: oxen.targetRepo,
      fetchFn: tap.fetch,
    });
    try {
      const outcome = await generator.poll(context.providerJobId);
      if (outcome.kind === "failed" && responseContainsCredential(outcome.reason, context.apiKey)) throw new StudioVideoRefused("Oxen returned unsafe error text.");
      return settle(outcome, tap.evidence());
    } catch {
      throw new StudioVideoRefused("Oxen poll could not be read safely.");
    }
  }
  if (context.operation.provider === "sand" && endpoint === "sand.video" && options.sand !== undefined) {
    if (context.operation.model !== SAND_MAGI_2 || context.operation.providerJobId !== context.providerJobId) throw new StudioVideoRefused("the poll does not match the acknowledged Sand job");
    const tap = evidenceTap(boundedSandFetch(options.sand.fetch, context.apiKey), /\/compatible\/ark\/api\/v3\/contents\/generations\/tasks\//, context.apiKey);
    const generator = new SandVideoGenerator({
      apiKey: context.apiKey, resolveAssetUrl: async () => { throw new StudioVideoRefused("poll does not publish inputs"); },
      downloadMedia: mediaOf(context, "sand.video"), fetchFn: tap.fetch,
    });
    try {
      return settle(await generator.poll(context.providerJobId), tap.evidence());
    } catch {
      throw new StudioVideoRefused("The Sand poll could not be read safely.");
    }
  }
  throw new StudioVideoRefused(`no video poll route for ${context.operation.provider} at ${endpoint}`);
}

/** Runs one submit. A 4xx refusal is a definite answer that no job exists; anything else leaves the outcome unknown. */
async function submitted(run: () => Promise<{ readonly providerJobId: string }>, secret: string): Promise<StudioSendResult> {
  try {
    const submission = await run();
    if (responseContainsCredential(submission.providerJobId, secret)) throw new StudioVideoRefused("The provider returned an unsafe job id.");
    return { providerJobId: submission.providerJobId, pending: true };
  } catch (error) {
    if (error instanceof SandError && error.code === "InsufficientBalance") return { providerJobId: null, failed: "Sand reported insufficient balance." };
    if (providerRefused(error)) return { providerJobId: null, failed: "The provider rejected the submission." };
    throw new StudioVideoRefused("The provider submission outcome is unknown.");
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
  return async (url) => {
    if (responseContainsCredential(url, context.apiKey)) throw new StudioVideoRefused("The provider returned an unsafe output URL.");
    const media = await context.downloadMedia(endpointId, url);
    if (responseContainsCredential(media.bytes, context.apiKey) || responseContainsCredential(media.mediaType, context.apiKey)) throw new StudioVideoRefused("The provider returned unsafe media.");
    return media;
  };
}

function safeProviderFetch(base: FetchFn | undefined, secret: string): FetchFn {
  return async (input, init) => {
    const response = await (base ?? globalThis.fetch)(input, init);
    if (responseContainsCredential(new Uint8Array(await response.clone().arrayBuffer()), secret)) throw new StudioVideoRefused("Oxen returned unsafe evidence.");
    return response;
  };
}

/** Bound Sand's response before either the JSON parser or evidence tap buffers it. */
function boundedSandFetch(base: FetchFn | undefined, secret: string): FetchFn {
  return async (input, init) => {
    const response = await (base ?? globalThis.fetch)(input, init);
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader) {
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          size += chunk.value.byteLength;
          if (size > PROVIDER_POLL_EVIDENCE_MAX_BYTES) {
            await reader.cancel();
            throw new StudioVideoRefused("The Sand response exceeds the evidence limit.");
          }
          chunks.push(chunk.value);
        }
      } finally {
        reader.releaseLock();
      }
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    if (responseContainsCredential(bytes, secret)) throw new StudioVideoRefused("The Sand response contains unsafe evidence.");
    return new Response(size === 0 ? null : bytes, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}

/**
 * Records the response of the one poll read the client makes through `fetch`. The adapter keeps no response bytes, so this
 * is the only place the completion body is seen. The request is passed on unchanged.
 */
function evidenceTap(base: FetchFn | undefined, path: RegExp, secret?: string): { readonly fetch: FetchFn; readonly evidence: () => StudioProviderResponse | null } {
  let captured: StudioProviderResponse | null = null;
  const inner: FetchFn = base ?? ((input, init) => globalThis.fetch(input, init));
  return {
    fetch: async (input, init) => {
      const response = await inner(input, init);
      const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if ((init?.method ?? "GET").toUpperCase() === "GET" && path.test(new URL(href).pathname)) {
        const responseBytes = new Uint8Array(await response.clone().arrayBuffer());
        if (secret !== undefined && responseContainsCredential(responseBytes, secret)) throw new StudioVideoRefused("The provider returned unsafe evidence.");
        captured = { httpStatus: response.status, responseBytes };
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
  if (handle.provider !== "kie" && handle.provider !== "atlasCloud" && handle.provider !== "oxen" && handle.provider !== "sand") {
    throw new StudioVideoRefused("the prepared transport is not a take this transport prepared");
  }
  return handle as VideoHandle;
}

function digestOf(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
