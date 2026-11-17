import type { OperationClass } from "../../../../core/src/operation-classes.ts";

/** P9 removes this entry when the download broker accepts mesh and archive media for the class. */
export function studioClassHold(operationClass: OperationClass): { readonly reason: "mesh_delivery" } | null {
 return operationClass === "model-3d" ? { reason: "mesh_delivery" } : null;
}
