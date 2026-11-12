/**
 * The studio still transport (studio-application phases C3 and C4, DISPATCH.md S4). It prepares and sends one `shot-still`
 * request through a provider's image adapter. The digest the engine binds at admission is the digest of the body the adapter
 * sends: `prepare` takes the body from the adapter's own prepare, and `send` posts that same prepared request.
 *
 * Two providers are routed, fal (FalFluxImageGenerator) and atlasCloud (AtlasImageGenerator). A provider with no
 * configuration is refused by name. A provider's stills run only through its adapter's prepare and generatePrepared pair.
 *
 * send is one provider request. Its spend grant is the caller's: paidFetch refuses a call without one, so the engine
 * sends inside its hosted dispatch scope.
 */
import { createHash } from "node:crypto";
import type { OperationTransport } from "../../../pipeline/src/hosted/operation-state.ts";
import type { StudioGenerationRequest, StudioMediaTransport, StudioPreparedTransport, StudioSendResult } from "../../../pipeline/src/hosted/studio/contract.ts";
import { ATLAS_IMAGE_DESCRIPTOR, AtlasImageGenerator, type PreparedAtlasImageRequest } from "../../../providers/src/atlas-image.ts";
import { AtlasError } from "../../../providers/src/atlas-client.ts";
import { FAL_FLUX_DESCRIPTOR, FalError, FalFluxImageGenerator, type PreparedFalImageRequest } from "../../../providers/src/fal.ts";
import type { HostedProviderOperation } from "../../../providers/src/kie.ts";

export interface StudioStillProviderOptions {
  readonly apiKey: string;
  readonly fetch?: ((input: string | URL | Request, init?: RequestInit) => Promise<Response>) | undefined;
}

export interface StudioStillTransportOptions {
  /** fal is routed only when it is configured. */
  readonly fal?: StudioStillProviderOptions | undefined;
  /** atlasCloud is routed only when it is configured. pollIntervalMs is the adapter's wait between polls; omitted, the adapter's default applies. */
  readonly atlas?: (StudioStillProviderOptions & { readonly pollIntervalMs?: number | undefined }) | undefined;
}

/** A request the transport will not send. The engine treats a refusal from prepare as a refusal before admission. */
export class StudioStillRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StudioStillRefused";
  }
}

/** What prepare hands to send. The generator and prepared request are the adapter's own; the acknowledgement is filled by the adapter's operation hook. */
interface FalStillHandle {
  readonly provider: "fal";
  readonly generator: FalFluxImageGenerator;
  readonly prepared: PreparedFalImageRequest;
  readonly acknowledged: { providerJobId: string | null };
}

interface AtlasStillHandle {
  readonly provider: "atlasCloud";
  readonly generator: AtlasImageGenerator;
  readonly prepared: PreparedAtlasImageRequest;
}

type StillHandle = FalStillHandle | AtlasStillHandle;

/** Atlas outcomes where the provider answered and produced no image: the prediction failed, or completed with no output. */
const ATLAS_NO_OUTPUT_CODES: Readonly<Record<string, true>> = { GENERATION_FAILED: true, EMPTY_OUTPUTS: true, EMPTY_IMAGE: true };

export function createStudioStillTransport(options: StudioStillTransportOptions): StudioMediaTransport {
  return {
    async prepare(request: StudioGenerationRequest): Promise<StudioPreparedTransport> {
      refuseUnroutable(request);
      if (request.provider === "fal") return prepareFal(request, configured(options.fal, "fal"));
      return prepareAtlas(request, configured(options.atlas, "atlasCloud"));
    },

    async send(prepared: StudioPreparedTransport): Promise<StudioSendResult> {
      const handle = prepared.handle as StillHandle | null;
      if (handle?.provider === "fal") return sendFal(handle);
      if (handle?.provider === "atlasCloud") return sendAtlas(handle);
      throw new StudioStillRefused("the prepared transport is not a still this transport prepared");
    },
  };
}

function prepareFal(request: StudioGenerationRequest, config: StudioStillProviderOptions): StudioPreparedTransport {
  const acknowledged: { providerJobId: string | null } = { providerJobId: null };
  // The adapter reports the job id only through its operation hook. Local mode carries no operation, so the hook
  // here does nothing but pass the dispatch through and keep the acknowledgement.
  const operation: HostedProviderOperation = {
    accountId: "studio-still",
    operationId: `still/${request.shotId}`,
    credentialRevision: 1,
    async execute(_context, dispatch) {
      const outcome = await dispatch();
      if (outcome.acknowledgement) acknowledged.providerJobId = outcome.acknowledgement.providerJobId;
      return outcome.value;
    },
  };
  const generator = new FalFluxImageGenerator({
    apiKey: config.apiKey,
    defaultModel: request.model,
    fetchFn: config.fetch,
    operation,
  });
  const prepared = generator.prepare({
    prompt: promptFor(request),
    width: request.width,
    height: request.height,
    model: request.model,
  });
  const transport: OperationTransport = {
    endpointId: prepared.endpointId,
    url: prepared.url,
    method: prepared.method,
    bodyDigest: createHash("sha256").update(prepared.body).digest("hex"),
  };
  const handle: FalStillHandle = { provider: "fal", generator, prepared, acknowledged };
  return { transport, handle };
}

function prepareAtlas(request: StudioGenerationRequest, config: StudioStillProviderOptions & { readonly pollIntervalMs?: number | undefined }): StudioPreparedTransport {
  const generator = new AtlasImageGenerator({
    apiKey: config.apiKey,
    fetchFn: config.fetch,
    pollIntervalMs: config.pollIntervalMs,
  });
  const prepared = generator.prepare({
    prompt: promptFor(request),
    width: request.width,
    height: request.height,
    model: request.model,
  });
  const transport: OperationTransport = {
    endpointId: prepared.endpointId,
    url: prepared.url,
    method: prepared.method,
    bodyDigest: createHash("sha256").update(prepared.body).digest("hex"),
  };
  const handle: AtlasStillHandle = { provider: "atlasCloud", generator, prepared };
  return { transport, handle };
}

async function sendFal(handle: FalStillHandle): Promise<StudioSendResult> {
  handle.acknowledged.providerJobId = null;
  try {
    const image = await handle.generator.generatePrepared(handle.prepared);
    return {
      providerJobId: handle.acknowledged.providerJobId,
      result: { bytes: image.bytes, mediaType: image.mediaType },
    };
  } catch (error) {
    // The provider answered and refused, or answered with no image: the request was processed and produced nothing.
    // Network, download and parse failures leave the outcome unknown, so they propagate for reconciliation.
    if (error instanceof FalError && (error.code === "API_ERROR" || error.code === "EMPTY_OUTPUT")) {
      return { providerJobId: handle.acknowledged.providerJobId, failed: error.message };
    }
    throw error;
  }
}

async function sendAtlas(handle: AtlasStillHandle): Promise<StudioSendResult> {
  try {
    const { image, predictionId } = await handle.generator.generatePrepared(handle.prepared);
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

function refuseUnroutable(request: StudioGenerationRequest): void {
  if (request.operationClass !== "shot-still") {
    throw new StudioStillRefused(`operation class ${request.operationClass} is not a still`);
  }
  if (request.startFrame !== null) throw new StudioStillRefused("a still takes no start frame");
  if (request.provider === "fal") {
    if (!FAL_FLUX_DESCRIPTOR.models.includes(request.model)) {
      throw new StudioStillRefused(`fal model ${request.model} is not a fal image model`);
    }
  } else if (request.provider === "atlasCloud") {
    if (!ATLAS_IMAGE_DESCRIPTOR.models.includes(request.model)) {
      throw new StudioStillRefused(`atlasCloud model ${request.model} is not an Atlas image model`);
    }
  } else {
    throw new StudioStillRefused(`provider ${request.provider} has no still transport`);
  }
  if (!Number.isInteger(request.width) || request.width < 1 || !Number.isInteger(request.height) || request.height < 1) {
    throw new StudioStillRefused(`still size ${request.width}x${request.height} must be positive integers`);
  }
}

/** The provider's configuration, or a refusal that names the provider when none was given. */
function configured<T>(config: T | undefined, provider: string): T {
  if (config === undefined) throw new StudioStillRefused(`${provider} has no configuration in this still transport`);
  return config;
}

/** The prompt the adapter sends. Steering reasons follow the prompt, one line each, because the adapter has no field for them. */
function promptFor(request: StudioGenerationRequest): string {
  if (request.steering.length === 0) return request.prompt;
  return [request.prompt, ...request.steering.map((reason) => `Avoid: ${reason}`)].join("\n");
}
