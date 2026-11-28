import { OPERATION_CLASSES, type OperationClass, type ServiceCapability } from "../../../../core/src/operation-classes.ts";
import { recordIdSchema } from "../../../../core/src/studio/common.ts";
import { STUDIO_OWN_PROJECT_ID, studioProjectChain, type StudioProjects } from "../../../../core/src/studio/projects.ts";
import type { RightsRecord } from "../../../../core/src/studio/rights.ts";
import type { StateTransaction } from "../production-state.ts";
import { StateValueIntegrityError } from "../state-values.ts";
import type { StudioAssetGenerationRequest } from "./asset-generation-request.ts";
import type { StudioAddress } from "./controller-core.ts";
import { readStudioProjects, studioPlacementOf } from "./projects.ts";
import { readStudioRightsRecord, STUDIO_RIGHTS_ELSEWHERE_SENTENCE, STUDIO_RIGHTS_HELD_SENTENCE, STUDIO_RIGHTS_NONE_SENTENCE, StudioRightsHeld, studioRightsCover, studioRightsHold, studioRightsHoldDetail, studioRightsIndexPath, type StudioLayeredRightsRecord, type StudioRightsHold } from "./rights-ledger.ts";
import type { StudioWriteLayer } from "./scope-store.ts";

/** Every record of the given layers with the layer it is recorded at, read inside the caller's transaction. */
async function layeredRecordsOfLayers(tx: Pick<StateTransaction, "get">, accountId: string, layers: readonly StudioWriteLayer[]): Promise<StudioLayeredRightsRecord[]> {
 const records: StudioLayeredRightsRecord[] = [];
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
   records.push({ layer, record });
  }
 }
 return records;
}

/** Every record of the given layers, read inside the caller's transaction. */
async function recordsOfLayers(tx: Pick<StateTransaction, "get">, accountId: string, layers: readonly StudioWriteLayer[]): Promise<RightsRecord[]> {
 return (await layeredRecordsOfLayers(tx, accountId, layers)).map((entry) => entry.record);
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

/** The voice a narration line is made in, and the terms the use asks for: fixed when the line is queued, asked again at admission. */
export interface StudioSpeakerVoiceUse { readonly speakerId: string; readonly commercial: boolean }

/**
 * Whether the rights on record for the speaker's voice cover this line, with the terms the use asks for. A speaker the ledger holds no
 * voice record of is governed by none (a requirement is never inferred from a missing grant). A speaker it does hold a record of must be
 * covered for this line: a grant withdrawn, never given for this cue, or given without commercial use when the production is commercial,
 * holds the line. A listing is a snapshot: whoever spends on it asks again inside the transaction that authorizes the spend.
 */
export async function readStudioSpeakerRightsHold(reader: Pick<StateTransaction, "get">, address: StudioAddress, use: StudioSpeakerVoiceUse, lineId: string, at: string): Promise<StudioAssetRightsRefusal | null> {
 const records = await ledgerRights(reader, address);
 if (!records.some((record) => record.kind === "voice" && record.subject === use.speakerId)) return null;
 const coverage = studioRightsCover(records, { kind: "voice", subject: use.speakerId, at, scope: "cue", scopeId: lineId, terms: { commercialUse: use.commercial ? "allowed" : "prohibited" } });
 if (coverage.covered) return null;
 return coverage.reason === "rights_withdrawn"
  ? { reason: "rights_withdrawn", detail: `A grant for this voice was withdrawn. ${STUDIO_RIGHTS_HELD_SENTENCE}` }
  : { reason: "rights_missing", detail: "The rights on record for this voice do not cover this line, or the use it is made for." };
}

/** Every grant of the account that names this file, with the project it is recorded at: a file is the same file wherever it is used. */
async function grantsForFile(reader: Pick<StateTransaction, "get">, accountId: string, projects: StudioProjects, digest: string): Promise<StudioLayeredRightsRecord[]> {
 const layers = [STUDIO_OWN_PROJECT_ID, ...projects.projects.map((project) => project.projectId)].map((projectId): StudioWriteLayer => ({ kind: "project", projectId }));
 return (await layeredRecordsOfLayers(reader, accountId, layers)).filter(({ record }) => record.cites === null && record.kind === "source_licence" && record.subject === digest);
}

/**
 * Whether the client's own file a Shared library make edits is covered. The file is found by its identity (its digest) among every
 * grant of the account, but a grant's authority stays inside the project it is recorded at: only an active grant recorded at the
 * make's own project, or at a project above it, covers the make, so one client's licence never authorizes another client's use.
 * The hold reaches further than the cover, deliberately: a grant for this file withdrawn in any project holds a make that has no
 * covering grant of its own (it reads as withdrawn here though the withdrawal was elsewhere), and a file that no grant names is
 * held too, since the studio fails closed. A still an earlier make produced carries that make's rights and is not asked. Like the
 * production's hold, a listing of this is a snapshot: whoever spends on it reads it again inside the transaction.
 */
export async function readStudioAssetRightsHold(reader: Pick<StateTransaction, "get">, accountId: string, request: Pick<StudioAssetGenerationRequest, "assetRef" | "content">, at: string): Promise<StudioAssetRightsRefusal | null> {
 const base = request.content.draft.base;
 if (!base.artifactId.startsWith("source/")) return null;
 const projects = await readStudioProjects(reader, accountId);
 const named = await grantsForFile(reader, accountId, projects, base.digest);
 if (named.length === 0) return { reason: "rights_missing", detail: STUDIO_RIGHTS_NONE_SENTENCE };
 let above: ReadonlySet<string>;
 try { above = new Set(studioProjectChain(projects, request.assetRef.projectId).map((project) => project.projectId)); }
 catch { above = new Set(); }
 const coverage = studioRightsCover(named.filter(({ layer }) => layer.kind === "project" && above.has(layer.projectId)).map(({ record }) => record), { kind: "source_licence", subject: base.digest, at });
 if (coverage.covered) return null;
 const withdrawn = named.map(({ record }) => record).find((record) => record.status === "withdrawn");
 if (withdrawn !== undefined) return { reason: "rights_withdrawn", detail: studioRightsHoldDetail({ reason: "rights_withdrawn", use: withdrawn, grant: withdrawn }, "this file") };
 return { reason: "rights_missing", detail: STUDIO_RIGHTS_ELSEWHERE_SENTENCE };
}

/** Refuses with the typed hold when the file a Shared library make edits is no longer covered. */
export async function assertStudioAssetRights(reader: Pick<StateTransaction, "get">, accountId: string, request: Pick<StudioAssetGenerationRequest, "assetRef" | "content">, atMs: number): Promise<void> {
 const refusal = await readStudioAssetRightsHold(reader, accountId, request, new Date(atMs).toISOString());
 if (refusal !== null) throw new StudioRightsHeld(refusal.reason, refusal.detail);
}
