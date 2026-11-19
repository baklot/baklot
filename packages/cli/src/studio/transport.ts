/**
 * The studio media transport the engine injects (studio-application phase E, slices E7 and E11c). A prepare routes by
 * operation class; a send or poll uses that class and the endpoint, including when several classes share an endpoint.
 */
import { STUDIO_ROUTES, studioRouteFor, type StudioRoute } from "../../../core/src/provider-endpoints.ts";
import type { OperationClass } from "../../../core/src/operation-classes.ts";
import type { StudioMediaTransport, StudioPollContext, StudioPollResult, StudioPreparedTransport, StudioSendContext, StudioSendResult } from "../../../pipeline/src/hosted/studio/contract.ts";

export interface StudioTransportParts {
  readonly still: StudioMediaTransport;
  readonly video: StudioMediaTransport;
  readonly atlas?: StudioMediaTransport;
  readonly kie?: StudioMediaTransport;
  readonly falQueue?: StudioMediaTransport;
  readonly elevenLabs?: StudioMediaTransport;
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
    async prepare(request, context) {
      const route = studioRouteFor(request.provider, request.operationClass);
      if (route === null || route.transport === "model") throw new StudioTransportRefused(`no studio transport prepares operation class ${request.operationClass} for ${request.provider}`);
      const prepared = await partFor(route).prepare(request, context);
      if (prepared.operationClass !== request.operationClass) {
        throw new StudioTransportRefused(`prepared operation class ${prepared.operationClass} does not match ${request.operationClass} at ${prepared.transport.endpointId}`);
      }
      if (prepared.transport.endpointId !== route.endpointId) {
        throw new StudioTransportRefused(`prepared endpoint ${prepared.transport.endpointId} does not match ${route.endpointId} for ${request.provider}`);
      }
      return prepared;
    },

    async send(prepared: StudioPreparedTransport, context?: StudioSendContext): Promise<StudioSendResult> {
      if (context !== undefined && (prepared.operationClass !== context.operation.operationClass || prepared.transport.endpointId !== context.operation.endpointId)) {
        throw new StudioTransportRefused(`prepared operation does not match ${context.operation.operationClass} at ${context.operation.endpointId}`);
      }
      return transportAt(prepared.transport.endpointId, prepared.operationClass, context?.operation.provider, false).send(prepared, context);
    },

    async poll(context: StudioPollContext): Promise<StudioPollResult> {
      const transport = transportAt(context.operation.endpointId, context.operation.operationClass, context.operation.provider, true);
      if (transport.poll === undefined) throw new StudioTransportRefused(`the studio transport at ${context.operation.endpointId} has no poll for ${context.operation.operationClass}`);
      return transport.poll(context);
    },
  };

  function partFor(route: StudioRoute): StudioMediaTransport {
    let part: StudioMediaTransport | undefined;
    if (route.transport === "still") part = parts.still;
    else if (route.transport === "video") part = parts.video;
    else if (route.transport !== "model") {
      if (route.provider === "fal") part = parts.falQueue;
      else if (route.provider === "atlasCloud") part = parts.atlas;
      else if (route.provider === "kie") part = parts.kie;
      else if (route.provider === "elevenLabs") part = parts.elevenLabs;
    }
    if (part === undefined) throw new StudioTransportRefused(`no studio transport routes operation class ${route.operationClass} at endpoint ${route.endpointId} for ${route.provider}`);
    return part;
  }

  function transportAt(endpointId: string, operationClass: OperationClass, provider: string | undefined, poll: boolean): StudioMediaTransport {
    const matches = STUDIO_ROUTES.filter((row) => row.operationClass === operationClass &&
      (provider === undefined || row.provider === provider) &&
      (poll ? row.pollEndpointId !== null && (row.endpointId === endpointId || row.pollEndpointId === endpointId) : row.endpointId === endpointId));
    if (matches.length !== 1 || matches[0]!.transport === "model") throw new StudioTransportRefused(`no studio transport routes operation class ${operationClass} at endpoint ${endpointId}`);
    return partFor(matches[0]!);
  }
}
