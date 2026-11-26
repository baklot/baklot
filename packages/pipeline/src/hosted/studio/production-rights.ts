import { OPERATION_CLASSES, type OperationClass, type ServiceCapability } from "../../../../core/src/operation-classes.ts";
import { recordIdSchema } from "../../../../core/src/studio/common.ts";
import { STUDIO_OWN_PROJECT_ID, studioProjectChain } from "../../../../core/src/studio/projects.ts";
import type { RightsRecord } from "../../../../core/src/studio/rights.ts";
import type { StateTransaction } from "../production-state.ts";
import { StateValueIntegrityError } from "../state-values.ts";
import type { StudioAssetGenerationRequest } from "./asset-generation-request.ts";
import type { StudioAddress } from "./controller-core.ts";
import { readStudioProjects, studioPlacementOf } from "./projects.ts";
import { readStudioRightsRecord, STUDIO_RIGHTS_NONE_SENTENCE, StudioRightsHeld, studioRightsCover, studioRightsHold, studioRightsHoldDetail, studioRightsIndexPath, type StudioRightsHold } from "./rights-ledger.ts";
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

/** A Shared library make's hold: why, and the sentence the owner reads. */
export interface StudioAssetRightsRefusal { readonly reason: "rights_missing" | "rights_withdrawn"; readonly detail: string }

/** Every grant of the account that names this file, in any of its projects: a file is the same file wherever it is used. */
async function grantsForFile(reader: Pick<StateTransaction, "get">, accountId: string, digest: string): Promise<RightsRecord[]> {
 const projects = await readStudioProjects(reader, accountId);
 const layers = [STUDIO_OWN_PROJECT_ID, ...projects.projects.map((project) => project.projectId)].map((projectId): StudioWriteLayer => ({ kind: "project", projectId }));
 return (await recordsOfLayers(reader, accountId, layers)).filter((record) => record.cites === null && record.kind === "source_licence" && record.subject === digest);
}

/**
 * Whether the client's own file a Shared library make edits is covered, by the file's identity (its digest) across every grant of
 * the account, never by the project the make is for: a grant withdrawn on this file holds it in every project, and a file no grant
 * names is held as well, since the studio fails closed. A still an earlier make produced carries that make's rights and is not
 * asked. Like the production's hold, a listing of this is a snapshot: whoever spends on it reads it again inside the transaction.
 */
export async function readStudioAssetRightsHold(reader: Pick<StateTransaction, "get">, accountId: string, request: Pick<StudioAssetGenerationRequest, "assetRef" | "content">, at: string): Promise<StudioAssetRightsRefusal | null> {
 const base = request.content.draft.base;
 if (!base.artifactId.startsWith("source/")) return null;
 const grants = await grantsForFile(reader, accountId, base.digest);
 if (grants.length === 0) return { reason: "rights_missing", detail: STUDIO_RIGHTS_NONE_SENTENCE };
 const coverage = studioRightsCover(grants, { kind: "source_licence", subject: base.digest, at });
 if (coverage.covered) return null;
 if (coverage.reason === "rights_missing") return { reason: "rights_missing", detail: "The source licence on record for this file does not cover this use. Record one that does, under Sources & rights." };
 const grant = grants.find((record) => record.status === "withdrawn") ?? grants[0]!;
 return { reason: "rights_withdrawn", detail: studioRightsHoldDetail({ reason: "rights_withdrawn", use: grant, grant }, "this file") };
}

/** Refuses with the typed hold when the file a Shared library make edits is no longer covered. */
export async function assertStudioAssetRights(reader: Pick<StateTransaction, "get">, accountId: string, request: Pick<StudioAssetGenerationRequest, "assetRef" | "content">, atMs: number): Promise<void> {
 const refusal = await readStudioAssetRightsHold(reader, accountId, request, new Date(atMs).toISOString());
 if (refusal !== null) throw new StudioRightsHeld(refusal.reason, refusal.detail);
}
