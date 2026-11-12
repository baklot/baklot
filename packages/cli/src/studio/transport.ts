/**
 * The studio media transport the engine injects (studio-application phase E, slices E7 and E11c). It routes each call to the
 * still or the video transport. A prepare routes by its operation class. A send and a poll route by their endpoint, through
 * the core route table, so a poll reaches the transport that submitted its job whatever the request looked like.
 */
import { STUDIO_ROUTES } from "../../../core/src/provider-endpoints.ts";
import type { StudioMediaTransport, StudioPollResult, StudioPreparedTransport, StudioSendContext, StudioSendResult } from "../../../pipeline/src/hosted/studio/contract.ts";

export interface StudioTransportParts {
  readonly still: StudioMediaTransport;
  readonly video: StudioMediaTransport;
}

export function createStudioTransport(parts: StudioTransportParts): StudioMediaTransport {
  return {
    async prepare(request) {
      if (request.operationClass === "shot-still") return parts.still.prepare(request);
      if (request.operationClass === "shot-video") return parts.video.prepare(request);
      throw new Error(`no studio transport prepares operation class ${request.operationClass}`);
    },

    async send(prepared: StudioPreparedTransport, context?: StudioSendContext): Promise<StudioSendResult> {
      return transportAt(prepared.transport.endpointId).send(prepared, context);
    },

    async poll(context: StudioSendContext & { readonly providerJobId: string }): Promise<StudioPollResult> {
      const transport = transportAt(context.operation.endpointId);
      if (transport.poll === undefined) throw new Error(`the studio transport at ${context.operation.endpointId} has no poll`);
      return transport.poll(context);
    },
  };

  function transportAt(endpointId: string): StudioMediaTransport {
    const route = STUDIO_ROUTES.find((row) => row.endpointId === endpointId || row.pollEndpointId === endpointId);
    if (route === undefined) throw new Error(`no studio transport routes endpoint ${endpointId}`);
    if (route.operationClass === "shot-still") return parts.still;
    if (route.operationClass === "shot-video") return parts.video;
    throw new Error(`no studio transport routes operation class ${route.operationClass} at ${endpointId}`);
  }
}
