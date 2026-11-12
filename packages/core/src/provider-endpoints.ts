import { PAID_ENDPOINTS } from "./spend-authority.ts";
import type { OperationClass } from "./operation-classes.ts";

/**
 * The spend endpoints a studio route sends to and polls (studio-application phase E, DISPATCH-steps-6-12.md sections 4
 * and 5; decision L42). A studio operation keeps its catalog credential id as `provider` and names the wire endpoint its
 * transport sends to here. Credentials stay keyed by credential id; tariffs and poll evidence are keyed by endpoint id.
 *
 * A synchronous route returns its bytes from the one request it makes and has no poll endpoint. An asynchronous route
 * returns a job id from its submit and is polled by that id. Every endpoint id is a PAID_ENDPOINTS id (spend-authority.ts).
 */

export type StudioRouteMode = "synchronous" | "asynchronous";

export interface StudioRoute {
  readonly provider: string;
  readonly operationClass: OperationClass;
  readonly endpointId: string;
  readonly pollEndpointId: string | null;
  readonly mode: StudioRouteMode;
}

function route(provider: string, operationClass: OperationClass, endpointId: string, pollEndpointId: string | null): StudioRoute {
  return { provider, operationClass, endpointId, pollEndpointId, mode: pollEndpointId === null ? "synchronous" : "asynchronous" };
}

/** Every studio route. The audio classes are included under Q2 answer A; their stations and actions come in Phase H. */
export const STUDIO_ROUTES: readonly StudioRoute[] = [
  route("fal", "shot-still", "fal.flux", null),
  route("atlasCloud", "shot-still", "atlas.image", "atlas.image"),
  route("kie", "shot-video", "kie.video", "kie.video"),
  route("atlasCloud", "shot-video", "atlas.video", "atlas.video"),
  route("oxen", "shot-video", "oxen.video", "oxen.video.poll"),
  route("elevenLabs", "final-voice", "elevenlabs.tts", null),
  route("atlasCloud", "final-voice", "atlas.audio", "atlas.audio"),
  route("kie", "score", "kie.music", "kie.music"),
  route("atlasCloud", "score", "atlas.audio", "atlas.audio"),
  route("elevenLabs", "sound-effect", "elevenlabs.sfx", null),
  route("kie", "lip-sync", "kie.video", "kie.video"),
  route("openai", "change-interpretation", "openai.responses", null),
  route("gemini", "change-interpretation", "gemini.generate-content", null),
];

/** The host a paid endpoint is served from. The quote read below takes its host from the endpoint table, not from a literal. */
function hostOf(endpointId: string): string {
  const endpoint = PAID_ENDPOINTS.find((candidate) => candidate.id === endpointId);
  if (endpoint === undefined) throw new Error(`provider endpoints: ${endpointId} is not a PAID_ENDPOINTS id`);
  return endpoint.host;
}

/**
 * The quote reads a studio admission makes before its submit. Each is one request to exactly the destination named here,
 * and that destination is governed by the endpoint it names. Atlas prices a request with `calculate`; no other studio
 * provider has a quote read.
 */
export const STUDIO_QUOTE_READS: Readonly<Record<string, { readonly method: "POST"; readonly endpointId: string; readonly url: string }>> = {
  atlasCloud: { method: "POST", endpointId: "atlas.image", url: `https://${hostOf("atlas.image")}/api/v1/model/calculate` },
};

/** The route for one provider and operation class, or null when the class has no studio route for it. */
export function studioRouteFor(provider: string, operationClass: OperationClass): StudioRoute | null {
  return STUDIO_ROUTES.find((row) => row.provider === provider && row.operationClass === operationClass) ?? null;
}
