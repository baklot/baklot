/**
 * The studio still transport (studio-application phases C3 and C4, DISPATCH.md S4). It prepares and sends one `shot-still`
 * request through the fal image adapter. The digest the engine binds at admission is the digest of the body the adapter
 * sends: `prepare` takes the body from `FalFluxImageGenerator.prepare`, and `send` posts that same prepared request.
 *
 * Only fal is routed. AtlasImageGenerator builds its submit body inside generate(), after a price read it makes itself,
 * and returns no job id, so no body exists to digest before the call. Atlas requests are refused until that adapter
 * exposes a prepare and generatePrepared pair (the change is in the S4 report).
 *
 * send is one provider request. Its spend grant is the caller's: paidFetch refuses a call without one, so the engine
 * sends inside its hosted dispatch scope.
 */
import { createHash } from "node:crypto";
import type { OperationTransport } from "../../../pipeline/src/hosted/operation-state.ts";
import type { StudioGenerationRequest, StudioMediaTransport, StudioPreparedTransport, StudioSendResult } from "../../../pipeline/src/hosted/studio/contract.ts";
import { FAL_FLUX_DESCRIPTOR, FalError, FalFluxImageGenerator, type PreparedFalImageRequest } from "../../../providers/src/fal.ts";
import type { HostedProviderOperation } from "../../../providers/src/kie.ts";

export interface StudioStillTransportOptions {
  readonly fal: {
    readonly apiKey: string;
    readonly fetch?: ((input: string | URL | Request, init?: RequestInit) => Promise<Response>) | undefined;
  };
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

export function createStudioStillTransport(options: StudioStillTransportOptions): StudioMediaTransport {
  return {
    async prepare(request: StudioGenerationRequest): Promise<StudioPreparedTransport> {
      refuseUnroutable(request);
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
        apiKey: options.fal.apiKey,
        defaultModel: request.model,
        fetchFn: options.fal.fetch,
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
    },

    async send(prepared: StudioPreparedTransport): Promise<StudioSendResult> {
      const handle = prepared.handle as FalStillHandle | null;
      if (handle?.provider !== "fal") throw new StudioStillRefused("the prepared transport is not a fal still");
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
    },
  };
}

function refuseUnroutable(request: StudioGenerationRequest): void {
  if (request.operationClass !== "shot-still") {
    throw new StudioStillRefused(`operation class ${request.operationClass} is not a still`);
  }
  if (request.startFrame !== null) throw new StudioStillRefused("a still takes no start frame");
  if (request.provider === "atlasCloud") {
    throw new StudioStillRefused("atlasCloud stills are not routed: AtlasImageGenerator has no prepare and send split (see the S4 report)");
  }
  if (request.provider !== "fal") throw new StudioStillRefused(`provider ${request.provider} has no still transport`);
  if (!FAL_FLUX_DESCRIPTOR.models.includes(request.model)) {
    throw new StudioStillRefused(`fal model ${request.model} is not a fal image model`);
  }
  if (!Number.isInteger(request.width) || request.width < 1 || !Number.isInteger(request.height) || request.height < 1) {
    throw new StudioStillRefused(`still size ${request.width}x${request.height} must be positive integers`);
  }
}

/** The prompt the adapter sends. Steering reasons follow the prompt, one line each, because the adapter has no field for them. */
function promptFor(request: StudioGenerationRequest): string {
  if (request.steering.length === 0) return request.prompt;
  return [request.prompt, ...request.steering.map((reason) => `Avoid: ${reason}`)].join("\n");
}
