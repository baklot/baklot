import { hostedOperationPath, type ProviderOperation } from "../operation-state.ts";
import { hostedActionPath, type Action, type StateDatabase } from "../production-state.ts";
import type { StudioMediaActionPayload } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { STUDIO_MEDIA_ACTION_KIND } from "./kind.ts";
import { loadStudioTechniqueRegistry } from "./techniques.ts";

/**
 * The registered technique a generated revision was made with, read from the record of what ran: the revision's operation,
 * the action that requested it, and the technique that action named. A revision whose action names none (a board study
 * runs with no technique) is attributed to none; the kind of output it is never says which technique made it.
 */
export async function studioPersistedTechnique(db: StateDatabase, address: StudioAddress, revision: { readonly operationId?: string | undefined }): Promise<{ readonly id: string; readonly name: string } | null> {
  if (revision.operationId === undefined) return null;
  const operation = await db.get<ProviderOperation>(hostedOperationPath(address.accountId, revision.operationId));
  if (operation === null || operation.productionId !== address.productionId) return null;
  const action = await db.get<Action>(hostedActionPath(address.accountId, operation.parentActionId));
  if (action === null || action.productionId !== address.productionId || action.kind !== STUDIO_MEDIA_ACTION_KIND) return null;
  const technique = (action.payload as unknown as StudioMediaActionPayload | null)?.technique;
  if (typeof technique !== "string") return null;
  const registry = loadStudioTechniqueRegistry();
  return Object.hasOwn(registry.byId, technique) ? { id: technique, name: registry.byId[technique]!.name } : null;
}
