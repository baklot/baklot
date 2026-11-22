import { recordIdSchema } from "../../../../core/src/studio/common.ts";
import { studioProjectChain } from "../../../../core/src/studio/projects.ts";
import type { RightsRecord } from "../../../../core/src/studio/rights.ts";
import type { StateTransaction } from "../production-state.ts";
import { StateValueIntegrityError } from "../state-values.ts";
import type { StudioAddress } from "./controller-core.ts";
import { readStudioProjects, studioPlacementOf } from "./projects.ts";
import { readStudioRightsRecord, studioRightsIndexPath } from "./rights-ledger.ts";
import type { StudioWriteLayer } from "./scope-store.ts";

/** Read exactly the production's inherited layers inside the caller's transaction. */
export async function ledgerRights(tx: Pick<StateTransaction, "get">, address: StudioAddress): Promise<RightsRecord[]> {
 const projects = await readStudioProjects(tx, address.accountId);
 const placement = studioPlacementOf(projects, address.productionId);
 const chain = placement === null ? [] : studioProjectChain(projects, placement.projectId);
 const layers: StudioWriteLayer[] = [
  ...chain.map((project): StudioWriteLayer => ({ kind: "project", projectId: project.projectId })),
  { kind: "production", productionId: address.productionId },
 ];
 const records: RightsRecord[] = [];
 for (const layer of layers) {
  const raw = await tx.get<unknown>(studioRightsIndexPath(address.accountId, layer));
  if (raw === null) continue;
  if (typeof raw !== "object" || Array.isArray(raw) || !("recordIds" in raw) ||
   Object.keys(raw).length !== 1 || !Array.isArray(raw.recordIds)) throw new StateValueIntegrityError("invalid rights index");
  const ids: unknown[] = raw.recordIds;
  if (!ids.every((id): id is string => recordIdSchema.safeParse(id).success) || new Set(ids).size !== ids.length) throw new StateValueIntegrityError("invalid rights index");
  for (const id of ids) {
   const record = await readStudioRightsRecord(tx, address.accountId, layer, id);
   if (record === null) throw new StateValueIntegrityError("rights index names a missing record");
   records.push(record);
  }
 }
 return records;
}
