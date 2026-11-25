import { studioRouteFor } from "../../../packages/core/src/provider-endpoints.ts";
import type { StudioMediaFetchBinding } from "../../../packages/pipeline/src/hosted/studio/media-fetch.ts";
import fetchPolicies from "./media-fetch-policies.json";

/**
 * The broker policy is selected from the persisted provider, endpoint and operation class. The route row bounds the result types;
 * the family policy bounds what the broker accepts. It reads the route registry and the policy table and nothing else, so the
 * offline paid plan reads it without loading a vendor transport; runtime.ts exports it for the studio's own callers.
 */
export function studioFetchPolicy(binding: Pick<StudioMediaFetchBinding, "provider" | "operationClass" | "model">, endpointId: string): { readonly name: string; readonly types: readonly string[] } | null {
 const registered = studioRouteFor(binding.provider, binding.operationClass);
 if (registered === null || registered.endpointId !== endpointId) return null;
 const matches = fetchPolicies.routes.filter((entry) => entry.endpointId === endpointId && entry.operationClass === binding.operationClass);
 if (matches.length !== 1) return null;
 const route = matches[0]!;
 const policies: Readonly<Record<string, { readonly types: readonly string[] }>> = fetchPolicies.policies;
 const policy = policies[route.policy];
 if (policy === undefined || route.types.some((type) => !policy.types.includes(type))) return null;
 return { name: route.policy, types: route.types };
}
