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
export type StudioTransportPart = "still" | "video" | "edit" | "audio" | "mesh" | "model";
export type StudioQuoteBasis = "provider_quote" | "provider_facts" | "attested";
export type StudioSettlementBasis =
  | "atlas-prediction-price-v1"
  | "kie-credits-v1"
  | "fal-billing-event-v1"
  | "elevenlabs-characters-v1"
  | "usage-receipt"
  | "owner-write-off";

export interface StudioRoute {
  readonly provider: string;
  readonly operationClass: OperationClass;
  readonly endpointId: string;
  readonly pollEndpointId: string | null;
  readonly mode: StudioRouteMode;
  readonly transport: StudioTransportPart;
  readonly quote: StudioQuoteBasis;
  readonly settles: StudioSettlementBasis;
}

function route(
  provider: string,
  operationClass: OperationClass,
  endpointId: string,
  pollEndpointId: string | null,
  transport: StudioTransportPart,
  quote: StudioQuoteBasis,
  settles: StudioSettlementBasis,
): StudioRoute {
  return { provider, operationClass, endpointId, pollEndpointId, mode: pollEndpointId === null ? "synchronous" : "asynchronous", transport, quote, settles };
}

/** Routes with no launch providers are registered when their sourced catalog entries are available. */
export const STUDIO_ROUTES: readonly StudioRoute[] = [
  route("fal", "poc-study", "fal.flux", null, "still", "provider_facts", "fal-billing-event-v1"),
  route("atlasCloud", "poc-study", "atlas.image", "atlas.image", "still", "provider_quote", "atlas-prediction-price-v1"),
  route("fal", "board-study", "fal.flux", null, "still", "provider_facts", "fal-billing-event-v1"),
  route("atlasCloud", "board-study", "atlas.image", "atlas.image", "still", "provider_quote", "atlas-prediction-price-v1"),
  route("fal", "shot-still", "fal.flux", null, "still", "provider_facts", "fal-billing-event-v1"),
  route("atlasCloud", "shot-still", "atlas.image", "atlas.image", "still", "provider_quote", "atlas-prediction-price-v1"),
  route("fal", "still-edit", "fal.queue", "fal.queue", "edit", "provider_facts", "fal-billing-event-v1"),
  route("atlasCloud", "still-edit", "atlas.image", "atlas.image", "edit", "provider_quote", "atlas-prediction-price-v1"),
  route("kie", "shot-video", "kie.video", "kie.video", "video", "provider_facts", "kie-credits-v1"),
  route("atlasCloud", "shot-video", "atlas.video", "atlas.video", "video", "provider_quote", "atlas-prediction-price-v1"),
  route("oxen", "shot-video", "oxen.video", "oxen.video.poll", "video", "attested", "owner-write-off"),
  route("sand", "shot-video", "sand.video", "sand.video.poll", "video", "provider_facts", "owner-write-off"),
  route("kie", "shot-edit", "kie.video", "kie.video", "edit", "provider_facts", "kie-credits-v1"),
  route("atlasCloud", "shot-edit", "atlas.video", "atlas.video", "edit", "provider_quote", "atlas-prediction-price-v1"),
  route("fal", "model-3d", "fal.queue", "fal.queue", "mesh", "provider_facts", "fal-billing-event-v1"),
  route("atlasCloud", "model-3d", "atlas.3d", "atlas.3d", "mesh", "provider_quote", "atlas-prediction-price-v1"),
  route("elevenLabs", "scratch-narration", "elevenlabs.tts", null, "audio", "provider_facts", "elevenlabs-characters-v1"),
  route("atlasCloud", "scratch-narration", "atlas.audio", "atlas.audio", "audio", "provider_quote", "atlas-prediction-price-v1"),
  route("elevenLabs", "final-voice", "elevenlabs.tts", null, "audio", "provider_facts", "elevenlabs-characters-v1"),
  route("atlasCloud", "final-voice", "atlas.audio", "atlas.audio", "audio", "provider_quote", "atlas-prediction-price-v1"),
  route("kie", "temp-score", "kie.music", "kie.music", "audio", "provider_facts", "kie-credits-v1"),
  route("atlasCloud", "temp-score", "atlas.audio", "atlas.audio", "audio", "provider_quote", "atlas-prediction-price-v1"),
  route("kie", "score", "kie.music", "kie.music", "audio", "provider_facts", "kie-credits-v1"),
  route("atlasCloud", "score", "atlas.audio", "atlas.audio", "audio", "provider_quote", "atlas-prediction-price-v1"),
  route("elevenLabs", "sound-effect", "elevenlabs.sfx", null, "audio", "provider_facts", "owner-write-off"),
  route("kie", "lip-sync", "kie.video", "kie.video", "audio", "provider_facts", "kie-credits-v1"),
  route("openai", "model-review", "openai.responses", null, "model", "provider_facts", "usage-receipt"),
  route("gemini", "model-review", "gemini.generate-content", null, "model", "provider_facts", "usage-receipt"),
  route("openai", "gate-instrument", "openai.responses", null, "model", "provider_facts", "usage-receipt"),
  route("gemini", "gate-instrument", "gemini.generate-content", null, "model", "provider_facts", "usage-receipt"),
  route("openai", "change-interpretation", "openai.responses", null, "model", "provider_facts", "usage-receipt"),
  route("gemini", "change-interpretation", "gemini.generate-content", null, "model", "provider_facts", "usage-receipt"),
  route("openai", "agent-authoring", "openai.responses", null, "model", "provider_facts", "usage-receipt"),
  route("gemini", "agent-authoring", "gemini.generate-content", null, "model", "provider_facts", "usage-receipt"),
];

/** Every provider with at least one studio route. */
export const STUDIO_KEY_PROVIDERS: readonly string[] = [...new Set(STUDIO_ROUTES.map((row) => row.provider))].sort();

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
