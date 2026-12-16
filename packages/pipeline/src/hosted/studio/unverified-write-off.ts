import { studioRouteFor } from "../../../../core/src/provider-endpoints.ts";
import type { ProviderOperation } from "../operation-state.ts";
import type { Action } from "../production-state.ts";
import { STUDIO_POLL_UNUSABLE_LIMIT_MS } from "./poll-limits.ts";
import { unverifiedHoldOf, type UnverifiedHold } from "./settlement.ts";

/**
 * Whether an Oxen operation's write-off must still wait. The Oxen reconcile may resolve the operation until the limit has passed
 * since the parent action finished: it adopts a job by transport digest when the Oxen target repo is set, then polls it. Non-Oxen
 * operations never wait here. A missing clock keeps the wait in place. The settle list and the write-off both call this, for
 * acknowledged and unknown operations alike.
 */
export function oxenWriteOffHeldBack(operation: Pick<ProviderOperation, "provider" | "endpointId">, parentFinishedAtMs: number, nowMs: number | null): boolean {
 if ((operation.endpointId ?? operation.provider) !== "oxen.video") return false;
 return nowMs === null || !(nowMs - parentFinishedAtMs >= STUDIO_POLL_UNUSABLE_LIMIT_MS);
}

/** A registered synchronous route whose persisted provider, class, and endpoint agree. */
export function isSynchronousStudioOperation(operation: Pick<ProviderOperation, "state" | "provider" | "endpointId" | "operationClass" | "dispatchConsumed" | "providerJobId" | "resultDigest">): boolean {
 if (operation.state !== "acknowledged" || operation.dispatchConsumed !== true || operation.providerJobId === null || operation.resultDigest !== null || operation.operationClass === undefined) return false;
 const route = studioRouteFor(operation.provider, operation.operationClass);
 return route !== null && route.endpointId === operation.endpointId && route.pollEndpointId === null;
}

/**
 * The held route an owner may write off for one acknowledged operation, or null. The settle list and the write-off both call this,
 * so they accept the same operations. It needs an acknowledged operation whose parent action finished with a recorded route, and an
 * Oxen operation is held back by oxenWriteOffHeldBack. A verified provider failure takes the verified branch instead, so the caller
 * checks for one separately.
 */
export function unverifiedWriteOffHold(operation: Pick<ProviderOperation, "state" | "provider" | "endpointId" | "operationClass" | "dispatchConsumed" | "providerJobId" | "resultDigest">, parent: Pick<Action, "status" | "result" | "updatedAtMs"> | null, nowMs: number | null = null): UnverifiedHold | null {
 if (operation.state !== "acknowledged" || parent === null) return null;
 if (parent.status !== "succeeded" && parent.status !== "failed") return null;
 const hold = unverifiedHoldOf(parent.result);
 if (hold === null) return null;
 if (hold.route === "F" && !isSynchronousStudioOperation(operation)) return null;
 if (oxenWriteOffHeldBack(operation, parent.updatedAtMs, nowMs)) return null;
 return hold;
}
