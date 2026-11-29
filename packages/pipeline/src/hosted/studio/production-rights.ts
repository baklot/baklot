import { OPERATION_CLASSES, type OperationClass, type ServiceCapability } from "../../../../core/src/operation-classes.ts";
import { recordIdSchema } from "../../../../core/src/studio/common.ts";
import { STUDIO_OWN_PROJECT_ID, studioProjectChain, type StudioProjects } from "../../../../core/src/studio/projects.ts";
import type { RightsRecord } from "../../../../core/src/studio/rights.ts";
import { StateConflict, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { StateValueIntegrityError } from "../state-values.ts";
import type { StudioAssetGenerationRequest } from "./asset-generation-request.ts";
import type { StudioAddress } from "./controller-core.ts";
import { readStudioPolicy } from "./production.ts";
import { readStudioProjects, studioPlacementOf } from "./projects.ts";
import { readStudioRightsRecord, STUDIO_RIGHTS_ELSEWHERE_SENTENCE, STUDIO_RIGHTS_HELD_SENTENCE, recordStudioRights, STUDIO_RIGHTS_NONE_SENTENCE, StudioRightsHeld, studioLiveRightsUses, studioRightsCover, studioRightsHold, studioRightsHoldDetail, studioRightsIndexPath, type StudioLayeredRightsRecord, type StudioRightsHold } from "./rights-ledger.ts";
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

/** The production policy is read on the same snapshot as the rights check. */
export async function studioConsentUseTerms(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<RightsRecord["terms"]> {
 const db: StateDatabase = {
  get: reader.get.bind(reader),
  async transaction() { throw new Error("policy lookup cannot open a transaction"); },
  async listActions() { throw new Error("policy lookup cannot list actions"); },
 };
 const policy = await readStudioPolicy(db, address);
 return { commercialUse: policy.nonCommercial === true ? "prohibited" : "allowed" };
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
 const records = await ledgerRights(reader, address);
 const hold = studioRightsHold(records, at);
 if (hold !== null) return hold;
 const restricted = studioLiveRightsUses(records).filter((use) => use.kind === "consent" && use.terms.commercialUse === "prohibited");
 if (restricted.length === 0 || (await studioConsentUseTerms(reader, address)).commercialUse === "prohibited") return null;
 const use = restricted[0]!;
 const grants = records.filter((record) => record.cites === null && record.useId === use.cites && record.kind === use.kind && record.subject === use.subject);
 return { reason: "rights_missing", use, grant: grants.length === 1 ? grants[0]! : null };
}

/** A Shared library make's hold: why, and the sentence the owner reads. */
export interface StudioAssetRightsRefusal { readonly reason: "rights_missing" | "rights_withdrawn"; readonly detail: string }

/**
 * The voice a spoken line is made in, and what it is made for: the speaker, the terms the use asks for, the line, and the shot when a lip
 * sync joins that voice to a take. Fixed when the make is queued, asked again at admission and dispatch.
 */
export interface StudioSpeakerVoiceUse { readonly speakerId: string; readonly commercial: boolean; readonly lineId: string; readonly shotId?: string }

const NO_VOICE_GRANT = "No grant for this voice is on record. Record the rights you have for it before it is used.";

function speakerCover(records: readonly RightsRecord[], use: StudioSpeakerVoiceUse, at: string) {
 const ask = (scope: "shot" | "cue", scopeId: string) => studioRightsCover(records, { kind: "voice", subject: use.speakerId, at, scope, scopeId, terms: { commercialUse: use.commercial ? "allowed" : "prohibited" } });
 const shot = use.shotId === undefined ? null : ask("shot", use.shotId);
 if (shot !== null && shot.covered) return { coverage: shot, scope: "shot" as const, scopeId: use.shotId! };
 const cue = ask("cue", use.lineId);
 // A grant withdrawn is said as withdrawn even when the shot-scoped ask came first and found nothing.
 return { coverage: shot !== null && !cue.covered && shot.reason === "rights_withdrawn" ? shot : cue, scope: "cue" as const, scopeId: use.lineId };
}

function speakerRefusal(coverage: { readonly covered: false; readonly reason: "rights_missing" | "rights_withdrawn" }, anyRecord: boolean): StudioAssetRightsRefusal {
 if (coverage.reason === "rights_withdrawn") return { reason: "rights_withdrawn", detail: `A grant for this voice was withdrawn. ${STUDIO_RIGHTS_HELD_SENTENCE}` };
 return { reason: "rights_missing", detail: anyRecord ? "The rights on record for this voice do not cover this line, or the use it is made for." : NO_VOICE_GRANT };
}

/**
 * Whether the rights on record for the speaker's voice cover this line, for the terms the use asks for. A speaker with no covering grant is
 * held: a voice is not used on the strength of nothing. A listing is a snapshot: whoever spends on it asks again inside the transaction
 * that authorizes the spend.
 */
export async function readStudioSpeakerRightsHold(reader: Pick<StateTransaction, "get">, address: StudioAddress, use: StudioSpeakerVoiceUse, at: string): Promise<StudioAssetRightsRefusal | null> {
 const records = await ledgerRights(reader, address);
 const { coverage } = speakerCover(records, use, at);
 return coverage.covered ? null : speakerRefusal(coverage, records.some((record) => record.kind === "voice" && record.subject === use.speakerId));
}

/**
 * Before a spoken line is queued: the same check, and the use recorded. The use is a voice use at the line's (or the shot's) scope that cites
 * the grant covering it, so a grant withdrawn later is found by the production's own scan of the uses it relies on, and not only by this
 * speaker's check. Recording it twice records it once.
 */
export async function ensureStudioSpeakerVoiceUse(db: StateDatabase, address: StudioAddress, use: StudioSpeakerVoiceUse, at: string): Promise<StudioAssetRightsRefusal | null> {
 const records = await ledgerRights(db, address);
 const { coverage, scope, scopeId } = speakerCover(records, use, at);
 if (!coverage.covered) return speakerRefusal(coverage, records.some((record) => record.kind === "voice" && record.subject === use.speakerId));
 const useId = `voice-use-${scope}-${scopeId}-${use.speakerId}`.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 128);
 if (records.some((record) => record.useId === useId && record.status === "active" && record.cites === coverage.grant.useId)) return null;
 const entry: RightsRecord = {
  schemaVersion: 1, useId, kind: "voice", subject: use.speakerId, scope, scopeId, evidenceDigest: coverage.grant.evidenceDigest,
  terms: { commercialUse: use.commercial ? "allowed" : "prohibited" }, recordedBy: { kind: "system", component: "studio.production-audio" },
  recordedAt: at, status: "active", withdrawnAt: null, withdrawnBy: null, cites: coverage.grant.useId,
 };
 try {
  await recordStudioRights(db, address.accountId, { kind: "production", productionId: address.productionId }, entry);
 } catch (error) {
  // Another call recorded the same use first: the record is there, which is all this asks.
  if (!(error instanceof StateConflict)) throw error;
  if (!(await ledgerRights(db, address)).some((record) => record.useId === useId)) throw error;
 }
 return null;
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
