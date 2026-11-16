/**
 * The studio media transport the engine injects (studio-application phase E, slices E7 and E11c). A prepare routes by
 * operation class; a send or poll uses that class and the endpoint, including when several classes share an endpoint.
 */
import { STUDIO_ROUTES } from "../../../core/src/provider-endpoints.ts";
import type { OperationClass } from "../../../core/src/operation-classes.ts";
import type { StudioMediaTransport, StudioPollResult, StudioPreparedTransport, StudioSendContext, StudioSendResult } from "../../../pipeline/src/hosted/studio/contract.ts";

export interface StudioTransportParts {
  readonly still: StudioMediaTransport;
  readonly video: StudioMediaTransport;
}

/** A class or endpoint this transport cannot safely route. */
export class StudioTransportRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StudioTransportRefused";
  }
}

export function createStudioTransport(parts: StudioTransportParts): StudioMediaTransport {
  return {
    async prepare(request) {
      let prepared: StudioPreparedTransport;
      if (request.operationClass === "shot-still" || request.operationClass === "poc-study" || request.operationClass === "board-study") {
        prepared = await parts.still.prepare(request);
      } else if (request.operationClass === "shot-video") {
        prepared = await parts.video.prepare(request);
      } else {
        throw new StudioTransportRefused(`no studio transport prepares operation class ${request.operationClass}`);
      }
      if (prepared.operationClass !== request.operationClass) {
        throw new StudioTransportRefused(`prepared operation class ${prepared.operationClass} does not match ${request.operationClass} at ${prepared.transport.endpointId}`);
      }
      return prepared;
    },

    async send(prepared: StudioPreparedTransport, context?: StudioSendContext): Promise<StudioSendResult> {
      if (context !== undefined && prepared.operationClass !== context.operation.operationClass) {
        throw new StudioTransportRefused(`prepared operation class ${prepared.operationClass} cannot be sent for ${context.operation.operationClass} at ${prepared.transport.endpointId}`);
      }
      return transportAt(prepared.transport.endpointId, prepared.operationClass, context?.operation.provider).send(prepared, context);
    },

    async poll(context: StudioSendContext & { readonly providerJobId: string }): Promise<StudioPollResult> {
      const transport = transportAt(context.operation.endpointId, context.operation.operationClass, context.operation.provider);
      if (transport.poll === undefined) throw new StudioTransportRefused(`the studio transport at ${context.operation.endpointId} has no poll for ${context.operation.operationClass}`);
      return transport.poll(context);
    },
  };

  function transportAt(endpointId: string, operationClass: OperationClass, provider?: string): StudioMediaTransport {
    const route = STUDIO_ROUTES.find((row) => row.operationClass === operationClass &&
      (row.endpointId === endpointId || row.pollEndpointId === endpointId) &&
      (provider === undefined || row.provider === provider));
    if (route === undefined) throw new StudioTransportRefused(`no studio transport routes operation class ${operationClass} at endpoint ${endpointId}`);
    if (operationClass === "shot-still") return parts.still;
    if (operationClass === "shot-video") return parts.video;
    throw new StudioTransportRefused(`no studio transport routes operation class ${operationClass} at endpoint ${endpointId}`);
  }
}
