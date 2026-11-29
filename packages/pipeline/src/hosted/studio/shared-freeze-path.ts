import { hostedProductionPath } from "../production-state.ts";

export function studioSharedFreezePath(address: { readonly accountId: string; readonly productionId: string }): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/studioSharedFreeze/current`;
}
