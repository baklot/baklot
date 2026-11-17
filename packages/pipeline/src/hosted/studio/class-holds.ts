import type { OperationClass } from "../../../../core/src/operation-classes.ts";

/** Mesh delivery stays held until the broker, store, and real mesh consumer all protect the selected route. */
export function studioClassHold(operationClass: OperationClass): { readonly reason: "mesh_delivery" } | null {
 return operationClass === "model-3d" ? { reason: "mesh_delivery" } : null;
}
