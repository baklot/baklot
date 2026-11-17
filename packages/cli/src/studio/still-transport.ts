/**
 * The studio still transport (studio-application phases C3, C4 and E11c, DISPATCH.md S4). It prepares and sends one `shot-still`
 * request through a provider's image adapter. The digest the engine binds at admission is the digest of the body the adapter
 * sends: `prepare` takes the body from the adapter's own prepare, and `send` posts that same prepared request.
 *
 * Local provider configuration supplies a key. Hosted configuration has no key: preparation is credentialless, and the
 * runtime supplies the operation's account key and media broker at send. A hosted send makes one paid request: fal's
 * generation, or Atlas's submit. An Atlas submit returns its job id as pending, and `poll` makes one read of that job by id.
 * A finished Atlas image is fetched through the broker. A hosted call never calls Atlas's calculate: the quote was taken at admission.
 *
 * A provider with no configuration is refused by name. A send or poll that throws is an outcome the transport could not
 * determine. The runtime reconciles it and never resends.
 */
import { createHash } from "node:crypto";
import { atlasRequestShape } from "../../../core/src/atlas-request-shape.ts";
import { FAL_STILL_MODELS, falRequestShape } from "../../../core/src/fal-request-shape.ts";
import { operationTransportDigest, type OperationTransport } from "../../../pipeline/src/hosted/operation-state.ts";
import type {
  StudioGenerationRequest,
  StudioMediaRequest,
  StudioMediaTransport,
  StudioPollResult,
  StudioPreparedTransport,
  StudioPrepareContext,
  StudioSendContext,
  StudioSendResult,
} from "../../../pipeline/src/hosted/studio/contract.ts";
import {
  AtlasImageGenerator,
  type AtlasPollOutcome,
  type PreparedAtlasImageRequest,
} from "../../../providers/src/atlas-image.ts";
import { AtlasError } from "../../../providers/src/atlas-client.ts";
import { FalError, FalFluxImageGenerator, type PreparedFalImageRequest } from "../../../providers/src/fal.ts";
import type { HostedProviderOperation } from "../../../providers/src/kie.ts";
import { responseContainsCredential } from "../../../core/src/secret-scan.ts";
import { validateFalOutputUrl } from "./fal-queue-transport.ts";

const ATLAS_ENDPOINT = "atlas.image";
const FAL_ENDPOINT = "fal.flux";

export type StudioStillProviderOptions = {
  readonly fetch?: ((input: string | URL | Request, init?: RequestInit) => Promise<Response>) | undefined;
} & (
    | { readonly credentialMode: "hosted"; readonly apiKey?: never }
    | { readonly credentialMode?: never; readonly apiKey: string }
  );

export interface StudioStillTransportOptions {
  /** fal is routed only when it is configured. */
  readonly fal?: StudioStillProviderOptions | undefined;
  /** atlasCloud is routed only when it is configured. pollIntervalMs is the adapter's wait between polls in local mode; omitted, the adapter's default applies. */
  readonly atlas?: (StudioStillProviderOptions & { readonly pollIntervalMs?: number | undefined }) | undefined;
}

/** A request the transport will not send. The engine treats a refusal from prepare as a refusal before admission. */
export class StudioStillRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StudioStillRefused";
  }
}

/**
 * The hosted fal send needs the operation's account for the adapter's operation identity. The contract's StudioSendContext does
 * not carry it yet (contract.ts belongs to the integration owner). Until it does, the runtime passes `accountId` on the context,
 * and a hosted fal send without it is refused.
 */
type StillSendContext = StudioSendContext & { readonly accountId: string };

type StillCredential =
  | { readonly credentialMode: "hosted"; readonly apiKey?: never }
  | { readonly credentialMode: "local"; readonly apiKey: string };

/** What prepare hands to send. Hosted handles never carry a credential. */
type FalStillHandle = StillCredential & {
  readonly provider: "fal";
  readonly shotId: string;
  readonly prepared: PreparedFalImageRequest;
  readonly fetch: StudioStillProviderOptions["fetch"];
};

type AtlasStillHandle = StillCredential & {
  readonly provider: "atlasCloud";
  readonly prepared: PreparedAtlasImageRequest;
  readonly fetch: StudioStillProviderOptions["fetch"];
  readonly pollIntervalMs: number | undefined;
};

type StillHandle = FalStillHandle | AtlasStillHandle;

/** Atlas outcomes where the provider answered and produced no image: the prediction failed, or completed with no output. */
const ATLAS_NO_OUTPUT_CODES: Readonly<Record<string, true>> = { GENERATION_FAILED: true, EMPTY_OUTPUTS: true, EMPTY_IMAGE: true };

type StillRequest = StudioGenerationRequest | (StudioMediaRequest & { readonly kind: "image" });

function isStillClass(value: string): boolean {
  return value === "shot-still" || value === "poc-study" || value === "board-study";
}

export function createStudioStillTransport(options: StudioStillTransportOptions): StudioMediaTransport {
  return {
    async prepare(request: StudioGenerationRequest | StudioMediaRequest, context?: StudioPrepareContext): Promise<StudioPreparedTransport> {
      refuseUnroutable(request, options);
      const prepareStill = (input: StillRequest) => input.provider === "fal"
        ? prepareFal(input, configured(options.fal, "fal"))
        : prepareAtlas(input, configured(options.atlas, "atlasCloud"));
      const current = prepareStill(request);
      if (context?.admittedTransportDigest === undefined || request.steering.length === 0 ||
          operationTransportDigest(current.transport) === context.admittedTransportDigest) return current;
      const earlier = prepareStill({
        ...request,
        prompt: [request.prompt, ...request.steering.map((reason) => `Avoid: ${reason}`)].join("\n"),
        steering: [],
      });
      return operationTransportDigest(earlier.transport) === context.admittedTransportDigest ? earlier : current;
    },

    async send(prepared: StudioPreparedTransport, context?: StudioSendContext): Promise<StudioSendResult> {
      if (!isStillClass(prepared.operationClass) || (context !== undefined && context.operation.operationClass !== prepared.operationClass)) {
        throw new StudioStillRefused(`operation class ${context?.operation.operationClass ?? prepared.operationClass} does not match the prepared still`);
      }
      const handle = prepared.handle as StillHandle | null;
      if (handle?.provider === "fal") {
        const credential = stillCredential(configured(options.fal, "fal"), "fal");
        if (context === undefined && credential.credentialMode === "hosted") {
          throw new StudioStillRefused("a hosted fal still needs a send context");
        }
        return sendFal(handle, context === undefined ? undefined : hostedFalContext(context));
      }
      if (handle?.provider === "atlasCloud") {
        const credential = stillCredential(configured(options.atlas, "atlasCloud"), "atlasCloud");
        if (context === undefined && credential.credentialMode === "hosted") {
          throw new StudioStillRefused("a hosted atlasCloud still needs a send context");
        }
        return context === undefined ? sendAtlas(handle) : submitAtlas(handle, context);
      }
      throw new StudioStillRefused("the prepared transport is not a still this transport prepared");
    },

    async poll(context: StudioSendContext & { readonly providerJobId: string }): Promise<StudioPollResult> {
      if (!isStillClass(context.operation.operationClass)) {
        throw new StudioStillRefused(`operation class ${context.operation.operationClass} is not a still`);
      }
      if (context.operation.provider !== "atlasCloud") {
        throw new StudioStillRefused(`provider ${context.operation.provider} has no still poll`);
      }
      const atlas = configured(options.atlas, "atlasCloud");
      stillCredential(atlas, "atlasCloud");
      const generator = new AtlasImageGenerator({ fetchFn: atlas.fetch });
      const outcome = await generator.pollPrediction(context.providerJobId, {
        apiKey: context.apiKey,
        downloadMedia: (url) => context.downloadMedia(ATLAS_ENDPOINT, url),
      });
      return toPollResult(outcome);
    },
  };
}

function prepareFal(request: StillRequest, config: StudioStillProviderOptions): StudioPreparedTransport {
  const credential = stillCredential(config, "fal");
  // The adapter's prepare mode binds the canonical model. Stored aliases resolve to the same model as local preparation.
  const generator = credential.credentialMode === "hosted"
    ? new FalFluxImageGenerator({
      credentialMode: "prepare",
      defaultModel: FAL_STILL_MODELS[request.model as keyof typeof FAL_STILL_MODELS],
      fetchFn: config.fetch,
    })
    : new FalFluxImageGenerator({ apiKey: credential.apiKey, defaultModel: request.model, fetchFn: config.fetch });
  const prepared = generator.prepare({
    prompt: promptFor(request),
    width: request.width,
    height: request.height,
    model: request.model,
  });
  const handle: FalStillHandle = { ...credential, provider: "fal", shotId: "shotId" in request ? request.shotId : request.operationClass, prepared, fetch: config.fetch };
  return { operationClass: request.operationClass, transport: transportOf(prepared), handle };
}

function prepareAtlas(request: StillRequest, config: StudioStillProviderOptions & { readonly pollIntervalMs?: number | undefined }): StudioPreparedTransport {
  const credential = stillCredential(config, "atlasCloud");
  const generator = new AtlasImageGenerator({ fetchFn: config.fetch });
  const prepared = generator.prepare({
    prompt: promptFor(request),
    width: request.width,
    height: request.height,
    model: request.model,
  });
  const handle: AtlasStillHandle = {
    ...credential,
    provider: "atlasCloud",
    prepared,
    fetch: config.fetch,
    pollIntervalMs: config.pollIntervalMs,
  };
  return { operationClass: request.operationClass, transport: transportOf(prepared), handle };
}

function transportOf(prepared: { readonly endpointId: string; readonly url: string; readonly method: "POST"; readonly body: string }): OperationTransport {
  return {
    endpointId: prepared.endpointId,
    url: prepared.url,
    method: prepared.method,
    bodyDigest: createHash("sha256").update(prepared.body).digest("hex"),
  };
}

/** fal sends synchronously: one generation request, then one download of the output, which a hosted send takes through the broker. */
async function sendFal(handle: FalStillHandle, context: StillSendContext | undefined): Promise<StudioSendResult> {
  let apiKey: string;
  if (context !== undefined) apiKey = context.apiKey;
  else if (handle.credentialMode === "local") {
    if (typeof handle.apiKey !== "string" || handle.apiKey.trim() === "") {
      throw new StudioStillRefused("fal local configuration requires an API key");
    }
    apiKey = handle.apiKey;
  } else throw new StudioStillRefused("a hosted fal still needs a send context");
  const acknowledged: { providerJobId: string | null } = { providerJobId: null };
  // The adapter reports the job id only through its operation hook, which keeps the acknowledgement and passes the value on.
  const operation: HostedProviderOperation = {
    accountId: context?.accountId ?? "studio-still",
    operationId: context?.operation.id ?? `still/${handle.shotId}`,
    credentialRevision: context?.operation.credentialRevision ?? 1,
    async execute(_request, dispatch) {
      const outcome = await dispatch();
      if (outcome.acknowledgement) acknowledged.providerJobId = outcome.acknowledgement.providerJobId;
      return outcome.value;
    },
  };
  const safeFetch: NonNullable<StudioStillProviderOptions["fetch"]> = (input, init) => {
    const target = input instanceof Request ? input.url : String(input);
    if (target !== handle.prepared.url || (init?.method ?? "GET").toUpperCase() !== "POST") validateFalOutputUrl(target);
    return (handle.fetch ?? fetch)(input, init);
  };
  const generator = context === undefined
    ? new FalFluxImageGenerator({ apiKey, defaultModel: handle.prepared.model, fetchFn: safeFetch, operation })
    : new FalFluxImageGenerator({
      credentialMode: "hosted",
      apiKey,
      defaultModel: handle.prepared.model,
      fetchFn: safeFetch,
      downloadMedia: (url) => context.downloadMedia(FAL_ENDPOINT, validateFalOutputUrl(url)),
      operation,
    });
  try {
    const image = await generator.generatePrepared(handle.prepared);
    return {
      providerJobId: acknowledged.providerJobId,
      result: { bytes: image.bytes, mediaType: image.mediaType },
    };
  } catch (error) {
    // The provider answered and refused, or answered with no image: the request was processed and produced nothing.
    // Network, download and parse failures leave the outcome unknown, so they propagate for reconciliation.
    if (error instanceof FalError && (error.code === "API_ERROR" || error.code === "EMPTY_OUTPUT" ||
        (error.code === "SECRET_IN_RESPONSE" && error.status >= 400))) {
      return { providerJobId: acknowledged.providerJobId, failed: error.code === "EMPTY_OUTPUT" ? "fal returned no image" : `fal refused the image request (${error.status})` };
    }
    const message = error instanceof Error ? error.message : String(error);
    if (responseContainsCredential(message, apiKey) || (error instanceof FalError && responseContainsCredential(error.responseBody, apiKey))) {
      throw new StudioStillRefused("fal image request failed");
    }
    throw error;
  }
}

/** Local Atlas: generatePrepared quotes, submits, polls and downloads inside the send, and answers with the finished image. */
async function sendAtlas(handle: AtlasStillHandle): Promise<StudioSendResult> {
  if (handle.credentialMode !== "local") throw new StudioStillRefused("a hosted atlasCloud still needs a send context");
  if (typeof handle.apiKey !== "string" || handle.apiKey.trim() === "") {
    throw new StudioStillRefused("atlasCloud local configuration requires an API key");
  }
  const generator = new AtlasImageGenerator({ apiKey: handle.apiKey, fetchFn: handle.fetch, pollIntervalMs: handle.pollIntervalMs });
  try {
    const { image, predictionId } = await generator.generatePrepared(handle.prepared);
    return {
      providerJobId: predictionId,
      result: { bytes: image.bytes, mediaType: image.mediaType },
    };
  } catch (error) {
    // The prediction produced no image. Its id is not carried on this error, so the job id is null for it.
    // Submit, poll, and download failures, timeouts and network errors leave the outcome unknown, so they propagate.
    if (error instanceof AtlasError && ATLAS_NO_OUTPUT_CODES[String(error.code)] === true) {
      return { providerJobId: null, failed: error.message };
    }
    throw error;
  }
}

/**
 * Hosted Atlas: one submit, answered as pending with the prediction id Atlas issued. A 4xx answer refuses the request, so it is
 * a failed send with no job id. Any other failure propagates, because the prediction may have been created.
 */
async function submitAtlas(handle: AtlasStillHandle, context: StudioSendContext): Promise<StudioSendResult> {
  const generator = new AtlasImageGenerator({ fetchFn: handle.fetch });
  const outcome = await generator.submitPrepared(handle.prepared, { apiKey: context.apiKey }, context.operation.id);
  if (outcome.kind === "refused") return { providerJobId: null, failed: outcome.message };
  return { providerJobId: outcome.predictionId, pending: true };
}

function toPollResult(outcome: AtlasPollOutcome): StudioPollResult {
  if (outcome.state === "pending") return { state: "pending" };
  if (outcome.state === "failed") return { state: "failed", reason: outcome.reason, evidence: outcome.evidence };
  return { state: "result", bytes: outcome.bytes, mediaType: outcome.mediaType, evidence: outcome.evidence };
}

function hostedFalContext(context: StudioSendContext): StillSendContext {
  const accountId = (context as Partial<StillSendContext>).accountId;
  if (typeof accountId !== "string" || accountId === "") {
    throw new StudioStillRefused("a hosted fal still needs the operation's account on its send context");
  }
  return context as StillSendContext;
}

function refuseUnroutable(request: StudioGenerationRequest | StudioMediaRequest, options: StudioStillTransportOptions): asserts request is StillRequest {
  if (!isStillClass(request.operationClass)) {
    throw new StudioStillRefused(`operation class ${request.operationClass} is not a still`);
  }
  if ("kind" in request) {
    if (request.kind !== "image") throw new StudioStillRefused("a study needs an image request");
  } else {
    if (request.operationClass !== "shot-still") throw new StudioStillRefused("a shot request must use shot-still");
    if (request.startFrame !== null) throw new StudioStillRefused("a still takes no start frame");
  }
  if (request.provider === "fal") {
    const shape = falRequestShape({ model: request.model, operationClass: request.operationClass }, request);
    if (!shape.usable) {
      if (shape.reason === "stillModel") throw new StudioStillRefused(`fal model ${request.model} is not a fal image model`);
      if (shape.reason === "resolution") throw new StudioStillRefused(`still size ${request.width}x${request.height} must be positive integers`);
      throw new StudioStillRefused(`fal cannot prepare this still: ${shape.reason}`);
    }
  } else if (request.provider === "atlasCloud") {
    const shape = atlasRequestShape({ model: request.model, operationClass: request.operationClass }, request);
    if (!shape.usable) {
      if (shape.reason === "stillModel") {
        throw new StudioStillRefused(`atlasCloud model ${request.model} is not an Atlas image model`);
      }
      if (shape.reason === "resolution") {
        throw new StudioStillRefused(`still size ${request.width}x${request.height} must be positive integers`);
      }
      if (shape.reason === "aspect") {
        configured(options.atlas, "atlasCloud");
        // Keep the adapter's existing unsupported-aspect error while sharing the acceptance predicate.
        new AtlasImageGenerator().prepare({ model: request.model, prompt: request.prompt, width: request.width, height: request.height });
      }
      throw new StudioStillRefused(`atlasCloud cannot prepare this still: ${shape.reason}`);
    }
  } else {
    throw new StudioStillRefused(`provider ${request.provider} has no still transport`);
  }
}

function stillCredential(config: StudioStillProviderOptions, provider: string): StillCredential {
  if (config.credentialMode === "hosted") {
    if ("apiKey" in config) throw new StudioStillRefused(`${provider} hosted configuration cannot contain a local key`);
    return { credentialMode: "hosted" };
  }
  if (config.credentialMode !== undefined || typeof config.apiKey !== "string" || config.apiKey.trim() === "") {
    throw new StudioStillRefused(`${provider} local configuration requires an API key`);
  }
  return { credentialMode: "local", apiKey: config.apiKey };
}

/** The provider's configuration, or a refusal that names the provider when none was given. */
function configured<T>(config: T | undefined, provider: string): T {
  if (config === undefined) throw new StudioStillRefused(`${provider} has no configuration in this still transport`);
  return config;
}

/** The prompt the adapter sends. Steering reasons follow the prompt, one line each, because the adapter has no field for them. */
function promptFor(request: StillRequest): string {
  if (request.steering.length === 0) return request.prompt;
  return [request.prompt, ...request.steering.map((reason) => `Change: ${reason}`)].join("\n");
}
