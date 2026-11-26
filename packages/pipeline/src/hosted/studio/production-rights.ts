import { OPERATION_CLASSES, type OperationClass, type ServiceCapability } from "../../../../core/src/operation-classes.ts";
import { recordIdSchema } from "../../../../core/src/studio/common.ts";
import { studioProjectChain } from "../../../../core/src/studio/projects.ts";
import type { RightsRecord } from "../../../../core/src/studio/rights.ts";
import type { StateTransaction } from "../production-state.ts";
import { StateValueIntegrityError } from "../state-values.ts";
import type { StudioAssetGenerationRequest } from "./asset-generation-request.ts";
import type { StudioAddress } from "./controller-core.ts";
import { readStudioProjects, studioPlacementOf } from "./projects.ts";
import { readStudioRightsRecord, StudioRightsHeld, studioRightsCover, studioRightsHold, studioRightsHoldDetail, studioRightsIndexPath, type StudioRightsHold } from "./rights-ledger.ts";
import type { StudioWriteLayer } from "./scope-store.ts";

/** Every record of the given layers, read inside the caller's transaction. */
async function recordsOfLayers(tx: Pick<StateTransaction, "get">, accountId: string, layers: readonly StudioWriteLayer[]): Promise<RightsRecord[]> {
 const records: RightsRecord[] = [];
 for (const layer of layers) {
  const raw = await tx.get<unknown>(studioRightsIndexPath(accountId, layer));
  if (raw === null) continue;
  if (typeof raw !== "object" || Array.isArray(raw) || !("recordIds" in raw) ||
   Object.keys(raw).length !== 1 || !Array.isArray(raw.recordIds)) throw new StateValueIntegrityError("invalid rights index");
  const ids: unknown[] = raw.recordIds;
  if (!ids.every((id): id is string => recordIdSchema.safeParse(id).success) || new Set(ids).size !== ids.length) throw new StateValueIntegrityError("invalid rights index");
  for (const id of ids) {
   const record = await readStudioRightsRecord(tx, accountId, layer, id);
   if (record === null) throw new StateValueIntegrityError("rights index names a missing record");
   records.push(record);
  }
 }
 return records;
}

/** Read exactly the production's inherited layers inside the caller's transaction. */
export async function ledgerRights(tx: Pick<StateTransaction, "get">, address: StudioAddress): Promise<RightsRecord[]> {
 const projects = await readStudioProjects(tx, address.accountId);
 const placement = studioPlacementOf(projects, address.productionId);
 const chain = placement === null ? [] : studioProjectChain(projects, placement.projectId);
 const layers: StudioWriteLayer[] = [
  ...chain.map((project): StudioWriteLayer => ({ kind: "project", projectId: project.projectId })),
  { kind: "production", productionId: address.productionId },
 ];
 return recordsOfLayers(tx, address.accountId, layers);
}

/** The grants a project's own work relies on: those of the project and of every project above it. */
async function projectRights(tx: Pick<StateTransaction, "get">, accountId: string, projectId: string): Promise<RightsRecord[]> {
 const chain = studioProjectChain(await readStudioProjects(tx, accountId), projectId);
 return recordsOfLayers(tx, accountId, chain.map((project): StudioWriteLayer => ({ kind: "project", projectId: project.projectId })));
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

/**
 * Whether the source licence a Shared library make relies on still covers it. The make's source is the picture it edits, bound from
 * the verified asset request: the grants on record for that file among those of the request's project and the projects above it.
 * A make with no grant on record for its file relies on none, as a production with no recorded use relies on none. Like the
 * production's hold, a listing of this is a snapshot: whoever spends on it reads it again inside the transaction that spends.
 */
export async function readStudioAssetRightsHold(reader: Pick<StateTransaction, "get">, accountId: string, request: Pick<StudioAssetGenerationRequest, "assetRef" | "content">, at: string): Promise<StudioRightsHold | null> {
 const subject = request.content.draft.base.digest;
 const records = await projectRights(reader, accountId, request.assetRef.projectId);
 const grants = records.filter((record) => record.cites === null && record.kind === "source_licence" && record.subject === subject);
 if (grants.length === 0) return null;
 const coverage = studioRightsCover(records, { kind: "source_licence", subject, at });
 if (coverage.covered) return null;
 const grant = (coverage.reason === "rights_withdrawn" ? grants.find((record) => record.status === "withdrawn") : undefined) ?? grants[0]!;
 return { reason: coverage.reason, use: grant, grant };
}

/** Refuses with the typed hold when the rights a Shared library make relies on no longer cover it. */
export async function assertStudioAssetRights(reader: Pick<StateTransaction, "get">, accountId: string, request: Pick<StudioAssetGenerationRequest, "assetRef" | "content">, atMs: number): Promise<void> {
 const hold = await readStudioAssetRightsHold(reader, accountId, request, new Date(atMs).toISOString());
 if (hold !== null) throw new StudioRightsHeld(hold.reason, studioRightsHoldDetail(hold, "this file"));
}
