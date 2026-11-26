import { OPERATION_CLASSES, type OperationClass, type ServiceCapability } from "../../../../core/src/operation-classes.ts";
import { recordIdSchema } from "../../../../core/src/studio/common.ts";
import { studioProjectChain } from "../../../../core/src/studio/projects.ts";
import type { RightsRecord } from "../../../../core/src/studio/rights.ts";
import type { StateTransaction } from "../production-state.ts";
import { StateValueIntegrityError } from "../state-values.ts";
import type { StudioAddress } from "./controller-core.ts";
import { readStudioProjects, studioPlacementOf } from "./projects.ts";
import { readStudioRightsRecord, studioRightsHold, studioRightsIndexPath, type StudioRightsHold } from "./rights-ledger.ts";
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

/** The work that makes a picture, a voice or a sound: what a person's likeness, voice or a licence covers. Reading and checking work (text, review, vision) uses none of them. */
const RIGHTS_EXERCISED_BY: Readonly<Partial<Record<ServiceCapability, true>>> = { image: true, video: true, image_edit: true, video_edit: true, mesh: true, speech: true, music: true, sound_effect: true, lip_sync: true };
export function studioClassExercisesRights(operationClass: OperationClass): boolean {
 return OPERATION_CLASSES[operationClass].serviceCapabilities.some((capability) => RIGHTS_EXERCISED_BY[capability] === true);
}

/**
 * Whether a use the production recorded no longer has the grant it cites. A listing of rights is a snapshot and never a fence:
 * a caller that spends on it reads this again inside the transaction that authorizes the spend, before its first write.
 */
export async function readStudioRightsHold(reader: Pick<StateTransaction, "get">, address: StudioAddress, at: string): Promise<StudioRightsHold | null> {
 return studioRightsHold(await ledgerRights(reader, address), at);
}
