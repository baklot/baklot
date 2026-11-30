import type { OperationClass } from "../../../../core/src/operation-classes.ts";

/**
 * 3D generation stays held. Its condition, that meshes are read only inside the render worker, is not met as built: the
 * studio server reads stored meshes to stream them to the render worker (render-client.ts). Lift this only when the server
 * hands the worker a digest-bound reference instead of the bytes (L-AGENTS 3.6). Until then this is the hold reason.
 */
export function studioClassHold(operationClass: OperationClass): { readonly reason: "mesh_delivery" } | null {
 return operationClass === "model-3d" ? { reason: "mesh_delivery" } : null;
}
