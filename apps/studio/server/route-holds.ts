import { studioRouteFor } from "../../../packages/core/src/provider-endpoints.ts";
import type { OperationClass } from "../../../packages/core/src/operation-classes.ts";
import { studioClassHold } from "../../../packages/pipeline/src/hosted/studio/class-holds.ts";
import type { StudioDecisionAnchor, StudioProviderStandingNote, StudioRouteHold } from "../../../packages/pipeline/src/hosted/studio/route-hold.ts";
import { STUDIO_ROUTE_HOLD_SENTENCES } from "../../../packages/pipeline/src/hosted/studio/production-words.ts";
import { studioFetchPolicy } from "./fetch-policy.ts";

/** ElevenLabs returns its audio in the request's own answer, so these routes have no result host to fetch from. */
export const DIRECT_AUDIO_ENDPOINTS: Readonly<Record<string, true>> = { "elevenlabs.tts": true, "elevenlabs.sfx": true };

const SPEC = "docs/plans/studio-application/provider-capabilities/SPEC.md";

/**
 * Routes the owner has deferred. A result-host row does not lift one: only removing the entry does, which is the owner's decision.
 * The deferral is recorded in the provider capabilities specification (section 6 "Oxen" and section 8 item 5); decision 0020,
 * which slice S5 writes, will carry it.
 */
const DEFERRED_ROUTES: readonly { readonly provider: string; readonly endpointId: string; readonly anchors: readonly [StudioDecisionAnchor, ...StudioDecisionAnchor[]] }[] = [
  {
    provider: "oxen", endpointId: "oxen.video",
    anchors: [
      { document: SPEC, lines: "492", quote: "the deferral becomes explicit" },
      { document: SPEC, lines: "632", quote: "stays deferred" },
    ],
  },
];

type HoldBinding = { readonly provider: string; readonly operationClass: OperationClass; readonly model?: string };
/** What the broker may fetch for a route: the policy's name and the media types it accepts. */
export interface StudioResultPolicy {
  readonly name: string;
  readonly types: readonly string[];
}
type PolicyLookup = (binding: Pick<HoldBinding, "provider" | "operationClass"> & { readonly model: string }, endpointId: string) => StudioResultPolicy | null;

/**
 * Why a studio route is not run, or null when it is. The first that applies wins: 3D delivery, deferred by the owner,
 * result route not verified. A route whose answer carries its own bytes or text has no result route to verify.
 * `policyOf` is the result-host lookup; a test passes its own to prove no host row lifts a deferral.
 */
export function studioRouteHold(binding: HoldBinding, endpointId: string, policyOf: PolicyLookup = studioFetchPolicy): StudioRouteHold | null {
  if (studioClassHold(binding.operationClass) !== null) {
    return {
      kind: "mesh_delivery",
      reason: "3D models are held until the render worker can receive a model without the studio server reading it",
      sentence: "3D models are held. Nothing was sent or reserved.",
    };
  }
  // The Sand pilot has no authorized account or verified result host yet.
  if (binding.provider === "sand" && endpointId === "sand.video") {
    return {
      kind: "result_route_unverified",
      reason: "its pilot and result route are not authorized yet",
      sentence: STUDIO_ROUTE_HOLD_SENTENCES.result_route_unverified,
    };
  }
  const deferred = DEFERRED_ROUTES.find((route) => route.provider === binding.provider && route.endpointId === endpointId);
  if (deferred !== undefined) {
    return {
      kind: "deferred", anchor: deferred.anchors[0],
      reason: "deferred by the owner",
      sentence: STUDIO_ROUTE_HOLD_SENTENCES.deferred,
    };
  }
  if (DIRECT_AUDIO_ENDPOINTS[endpointId] === true || studioRouteFor(binding.provider, binding.operationClass)?.transport === "model") return null;
  if (policyOf({ provider: binding.provider, model: binding.model ?? "", operationClass: binding.operationClass }, endpointId) === null) {
    return {
      kind: "result_route_unverified",
      reason: "its result route is not verified yet",
      sentence: STUDIO_ROUTE_HOLD_SENTENCES.result_route_unverified,
    };
  }
  return null;
}

/** The hold on one provider's route for a class, or null when it has no route or the route runs. */
export function studioRouteHoldOf(provider: string, operationClass: OperationClass, policyOf: PolicyLookup = studioFetchPolicy): StudioRouteHold | null {
  const route = studioRouteFor(provider, operationClass);
  return route === null ? null : studioRouteHold({ provider, operationClass }, route.endpointId, policyOf);
}

/**
 * The result-host policy for a route, or null. A deferred route never has one, so downloading and reconciling its results stay
 * refused whatever the host table holds.
 */
export function studioResultPolicy(binding: Pick<HoldBinding, "provider" | "operationClass"> & { readonly model: string }, endpointId: string, policyOf: PolicyLookup = studioFetchPolicy): StudioResultPolicy | null {
  return DEFERRED_ROUTES.some((route) => route.provider === binding.provider && route.endpointId === endpointId) ? null : policyOf(binding, endpointId);
}

const LISTED = "docs/decisions/0019-provider-categories-and-launch-routes.md";
const termsNotSettled: StudioDecisionAnchor = { document: LISTED, lines: "29", quote: "not cleared for commercial work until Jason confirms them" };

function listedOnly(name: string): StudioProviderStandingNote {
  return {
    standing: "listed_only",
    reason: `${name} is listed only. The studio has no route to it, and its terms for commercial work are not confirmed.`,
    anchors: [{ document: LISTED, lines: "27", quote: name }, termsNotSettled],
  };
}

/**
 * The ten providers the catalog lists and the studio does not route, each with the lines that say why. Every other provider in
 * PROVIDER_RECORDS has a studio route (STUDIO_KEY_PROVIDERS). Building a listed provider's route makes it usable on productions
 * marked non-commercial only, until its terms are confirmed (SPEC.md section 0, correction 1).
 */
export const PROVIDER_STANDING: Readonly<Record<string, StudioProviderStandingNote>> = {
  luma: listedOnly("Luma"),
  minimax: listedOnly("MiniMax"),
  replicate: listedOnly("Replicate"),
  runway: listedOnly("Runway"),
  meshy: listedOnly("Meshy"),
  tripo: listedOnly("Tripo"),
  hyper3d: listedOnly("Hyper3D"),
  stability: listedOnly("Stability AI"),
  pexels: {
    standing: "listed_only",
    reason: "Pexels is stock footage, not a generator. The studio can use it only as a stock substitution, which the contract keeps.",
    anchors: [
      { document: LISTED, lines: "27", quote: "Pexels" },
      { document: "docs/decisions/0017-provider-routing-and-selection.md", lines: "32", quote: "`stock`" },
    ],
  },
  twelveLabs: {
    standing: "blocked",
    reason: "TwelveLabs is blocked. Its terms let it train on what is sent unless the person opts out, and sharing a key with an agent needs its written permission.",
    anchors: [{ document: LISTED, lines: "27", quote: "TwelveLabs is not routed" }],
  },
};
