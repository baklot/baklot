/**
 * The shapes of a route the studio holds and of a provider it lists without a route. The server decides them (server/route-holds.ts)
 * and passes them in, because the studio package never reads the server's fetch-policy table. No instrument imports this file.
 */

/** A decision or plan line that states why: the document (relative to the repository root), the lines, and a phrase those lines contain. */
export interface StudioDecisionAnchor {
  readonly document: string;
  readonly lines: string;
  readonly quote: string;
}

/**
 * A route that exists in the registry and is not run.
 * `reason` finishes "The studio holds this route:". `sentence` is what a refused admission tells the person.
 */
export type StudioRouteHold =
  | { readonly kind: "mesh_delivery"; readonly reason: string; readonly sentence: string }
  | { readonly kind: "deferred"; readonly reason: string; readonly sentence: string; readonly anchor: StudioDecisionAnchor }
  | { readonly kind: "result_route_unverified"; readonly reason: string; readonly sentence: string };

/** Why a listed provider has no route, with the lines that say so. */
export interface StudioProviderStandingNote {
  readonly standing: "listed_only" | "blocked";
  /** One plain sentence, shown beside "Listed. The studio cannot use it yet." */
  readonly reason: string;
  readonly anchors: readonly StudioDecisionAnchor[];
}
