import { recordIdSchema } from "../../../../core/src/studio/common.ts";
import { validateRightsRecord, type RightsRecord } from "../../../../core/src/studio/rights.ts";
import { studioProjectChain, type StudioProjects } from "../../../../core/src/studio/projects.ts";
import { hostedProductionPath, StateConflict, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget, canonicalStateJson, StateValueIntegrityError } from "../state-values.ts";
import { studioLayerRoot, type StudioWriteLayer } from "./scope-store.ts";
import { checkedStudioProjects, studioProjectsPath } from "./projects.ts";

export type RightsKind = RightsRecord["kind"];
export type StudioRightsUse = {
 readonly kind: RightsKind;
 readonly subject: string;
 readonly at: string;
 readonly cites?: string | null;
 readonly terms?: RightsRecord["terms"];
 readonly scope?: RightsRecord["scope"];
 readonly scopeId?: string | undefined;
};
export type StudioRightsCoverage =
 | { readonly covered: true; readonly grant: RightsRecord }
 | { readonly covered: false; readonly reason: "rights_missing" | "rights_withdrawn" };

type Reader = Pick<StateTransaction, "get">;
type RightsIndex = { readonly recordIds: readonly string[] };
const idValid = (id: unknown): id is string => recordIdSchema.safeParse(id).success;

function layerRoot(accountId: string, layer: StudioWriteLayer): string {
 return layer.kind === "production" ? hostedProductionPath(accountId, layer.productionId) : studioLayerRoot(accountId, layer);
}

export function studioRightsPath(accountId: string, layer: StudioWriteLayer, recordId: string): string {
 if (!idValid(recordId)) throw new StateValueIntegrityError("invalid rights record id");
 return `${layerRoot(accountId, layer)}/rightsRecords/${Buffer.from(recordId, "utf8").toString("base64url")}`;
}

export function studioRightsIndexPath(accountId: string, layer: StudioWriteLayer): string {
 return `${layerRoot(accountId, layer)}/rightsIndex/current`;
}

/** A historical version is the unchanged RightsRecord replaced by a later state. */
export function studioRightsHistoryPath(accountId: string, layer: StudioWriteLayer, recordId: string, revision: number): string {
 if (!Number.isSafeInteger(revision) || revision < 1) throw new StateValueIntegrityError("invalid rights revision");
 return `${studioRightsPath(accountId, layer, recordId)}/revisions/${String(revision).padStart(20, "0")}`;
}

function checkedRecord(value: unknown): RightsRecord {
 const parsed = validateRightsRecord(value);
 if (!parsed.valid) throw new StateValueIntegrityError(`invalid rights record: ${JSON.stringify(parsed.failures)}`);
 return parsed.value;
}

function checkedIndex(value: unknown): RightsIndex {
 if (value === null) return { recordIds: [] };
 if (typeof value !== "object" || Array.isArray(value) || value === null || Object.keys(value).length !== 1 || !("recordIds" in value) || !Array.isArray(value.recordIds) || !value.recordIds.every(idValid) || new Set(value.recordIds).size !== value.recordIds.length) {
  throw new StateValueIntegrityError("invalid rights index");
 }
 return { recordIds: value.recordIds };
}

/** Read the current record and its history in the same transaction. */
export async function readStudioRightsRecord(reader: Reader, accountId: string, layer: StudioWriteLayer, recordId: string): Promise<RightsRecord | null> {
 const raw = await reader.get<unknown>(studioRightsPath(accountId, layer, recordId));
 const history = await reader.get<unknown>(studioRightsHistoryPath(accountId, layer, recordId, 1));
 if (raw === null) {
  if (history !== null) throw new StateValueIntegrityError("rights history has no current record");
  return null;
 }
 const current = checkedRecord(raw);
 if (current.useId !== recordId) throw new StateValueIntegrityError("rights record id differs from its path");
 if (current.status === "active") {
  if (history !== null) throw new StateValueIntegrityError("active rights record has a withdrawal history");
  return current;
 }
 if (history === null) throw new StateValueIntegrityError("withdrawn grant has no earlier version");
 const original = checkedRecord(history);
 if (original.status !== "active" || original.cites !== null || current.cites !== null || current.withdrawnBy?.kind !== "person" || current.withdrawnBy.accountId !== accountId || canonicalStateJson({ ...current, status: "active", withdrawnAt: null, withdrawnBy: null }) !== canonicalStateJson(original)) {
  throw new StateValueIntegrityError("withdrawal does not match its grant history");
 }
 return current;
}

function validMoment(value: string): number | null {
 const match = /^(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z)?$/.exec(value);
 if (!match) return null;
 const time = Date.parse(value);
 if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== match[1]) return null;
 return time;
}

function termsCover(grant: RightsRecord, use: StudioRightsUse): boolean {
 const at = validMoment(use.at);
 const recorded = validMoment(grant.recordedAt);
 if (at === null || recorded === null || recorded > at) return false;
 if (grant.terms.expires !== undefined) {
  const end = validMoment(grant.terms.expires);
  if (end === null || end <= at) return false;
  if (use.terms?.expires !== undefined) {
   const useEnd = validMoment(use.terms.expires);
   if (useEnd === null || useEnd <= at || useEnd > end) return false;
  }
 }
 if (use.terms?.expires !== undefined) {
  const useEnd = validMoment(use.terms.expires);
  if (useEnd === null || useEnd <= at) return false;
 }
 if (grant.terms.commercialUse === "prohibited" && use.terms?.commercialUse !== "prohibited") return false;
 const territory = grant.terms.territory?.trim().toLowerCase();
 const requested = use.terms?.territory?.trim().toLowerCase();
 if (requested !== undefined && territory !== "worldwide" && territory !== requested) return false;
 if (requested === undefined && territory !== undefined && territory !== "worldwide") return false;
 if (grant.scope === "shot" || grant.scope === "cue") {
  if (use.scope !== grant.scope || use.scopeId !== grant.scopeId) return false;
 }
 return true;
}

function matchingGrant(records: readonly RightsRecord[], use: StudioRightsUse, grantId?: string): StudioRightsCoverage {
 const named = grantId === undefined ? records : records.filter((record) => record.cites === null && record.useId === grantId);
 // A citation names exactly one grant, never whichever duplicate happens to appear first.
 if (grantId !== undefined && named.length !== 1) return { covered: false, reason: "rights_missing" };
 const grants = named.filter((record) => record.cites === null && record.kind === use.kind && record.subject === use.subject);
 if (grantId !== undefined && grants.length !== 1) return { covered: false, reason: "rights_missing" };
 if (grantId !== undefined && grants[0]!.status === "withdrawn") return { covered: false, reason: "rights_withdrawn" };
 const active = grants.find((grant) => grant.status === "active" && termsCover(grant, use));
 if (active) return { covered: true, grant: active };
 return { covered: false, reason: grants.some((grant) => grant.status === "withdrawn" && termsCover(grant, use)) ? "rights_withdrawn" : "rights_missing" };
}

/**
 * Whether a grant that is active today covers one new use, read from the grant alone. A use that was recorded earlier and still cites a withdrawn
 * grant is not consulted: it stays held, through its own citation, and is neither released nor made to block a new use that cites a fresh grant
 * (docs/plans/studio-application/build/L-IJ-spec.md:333, a use cites exactly one grant and a withdrawn grant holds the uses that cite it).
 */
export function studioRightsGrantCovers(records: readonly RightsRecord[], use: StudioRightsUse): StudioRightsCoverage {
 if (validMoment(use.at) === null) return { covered: false, reason: "rights_missing" };
 return matchingGrant(records, use);
}

/** Check only the records supplied by the caller, which must be the layers this production takes. */
export function studioRightsCover(records: readonly RightsRecord[], use: StudioRightsUse): StudioRightsCoverage {
 if (validMoment(use.at) === null) return { covered: false, reason: "rights_missing" };
 if (use.cites !== undefined && use.cites !== null) return matchingGrant(records, use, use.cites);
 // Without a specific use, do not let another active grant hide any use that still cites a withdrawal.
 const uses = studioLiveRightsUses(records).filter((entry) => entry.kind === use.kind && entry.subject === use.subject);
 if (uses.length > 0) {
  const checks = uses.map((entry) => matchingGrant(records, { kind: entry.kind, subject: entry.subject, at: use.at, terms: entry.terms, scope: entry.scope, scopeId: entry.scopeId }, entry.cites!));
  const withdrawn = checks.find((check) => !check.covered && check.reason === "rights_withdrawn");
  if (withdrawn) return withdrawn;
  const missing = checks.find((check) => !check.covered);
  if (missing) return missing;
 }
 return matchingGrant(records, use);
}

function projectsOf(value: unknown): StudioProjects {
 if (value === null) return { schemaVersion: 1, projects: [], placements: [] };
 return checkedStudioProjects(value);
}

function checkLayer(projects: StudioProjects, layer: StudioWriteLayer, record: RightsRecord): readonly StudioWriteLayer[] {
 const placement = layer.kind === "production" ? projects.placements.find((entry) => entry.productionId === layer.productionId) : null;
 if (layer.kind === "production" && (!placement || !(record.scope === "production" || record.scope === "shot" || record.scope === "cue") || (record.scope === "production" && record.scopeId !== undefined && record.scopeId !== layer.productionId))) throw new StateConflict("rights record does not match its production layer");
 const projectId = layer.kind === "project" ? layer.projectId : placement!.projectId;
 if (layer.kind === "project" && (record.scope !== "project" || record.scopeId !== projectId)) throw new StateConflict("rights record does not match its project layer");
 let chain: string[];
 try { chain = studioProjectChain(projects, projectId).map((project) => project.projectId); }
 catch { throw new StateConflict("rights project does not exist"); }
 const layers: StudioWriteLayer[] = chain.map((id) => ({ kind: "project", projectId: id }));
 if (layer.kind === "production") layers.push(layer);
 return layers;
}

/** Create one grant or use. A cited grant and its withdrawal are read in the same transaction. */
export async function recordStudioRights(db: StateDatabase, accountId: string, layer: StudioWriteLayer, record: RightsRecord): Promise<void> {
 await db.transaction((tx) => recordStudioRightsInTransaction(tx, accountId, layer, record));
}

/**
 * Everything a new grant or use needs read and checked inside a transaction the caller owns, and the writes that record it, which the
 * caller runs once its own reads are done: a transaction reads everything before it writes anything.
 */
export async function prepareStudioRightsInTransaction(tx: StateTransaction, accountId: string, layer: StudioWriteLayer, record: RightsRecord): Promise<() => void> {
 const entry = checkedRecord(record);
 if (entry.status !== "active" || validMoment(entry.recordedAt) === null || (entry.terms.expires !== undefined && validMoment(entry.terms.expires) === null)) throw new StateConflict("new rights records must be active and dated");
 if ((entry.recordedBy.kind === "person" && entry.recordedBy.accountId !== accountId) || (entry.recordedBy.kind === "agent" && entry.recordedBy.onBehalfOf !== accountId)) throw new StateConflict("rights record belongs to another account");
 if (entry.cites !== null && (layer.kind !== "production" || entry.cites === entry.useId)) throw new StateConflict("a rights use must cite a grant for its production");
 const projects = projectsOf(await tx.get<unknown>(studioProjectsPath(accountId)));
 const layers = checkLayer(projects, layer, entry);
 if (layer.kind === "production" && await tx.get(hostedProductionPath(accountId, layer.productionId)) === null) throw new StateConflict("rights production does not exist");
 const indexPath = studioRightsIndexPath(accountId, layer);
 const indexValue = await tx.get<unknown>(indexPath);
 const index = checkedIndex(indexValue);
 const path = studioRightsPath(accountId, layer, entry.useId);
 if (index.recordIds.includes(entry.useId) || await tx.get(path) !== null || await tx.get(studioRightsHistoryPath(accountId, layer, entry.useId, 1)) !== null) throw new StateConflict("rights record already exists");
 if (entry.cites !== null) {
  const grants: RightsRecord[] = [];
  for (const candidate of layers) {
   const grant = await readStudioRightsRecord(tx, accountId, candidate, entry.cites);
   if (grant !== null) grants.push(grant);
  }
  const coverage = matchingGrant(grants, { kind: entry.kind, subject: entry.subject, at: entry.recordedAt, terms: entry.terms, scope: entry.scope, scopeId: entry.scopeId }, entry.cites);
  if (!coverage.covered) throw new StateConflict(`rights use is not covered: ${coverage.reason}`);
 }
 if (entry.replaces !== undefined && entry.replaces !== null) {
  // The only way a use ends is a later use that names it: one of the same kind, subject and scope, and never one another use already replaced.
  const earlier = await readStudioRightsRecord(tx, accountId, layer, entry.replaces);
  if (earlier === null || earlier.cites === null || earlier.kind !== entry.kind || earlier.subject !== entry.subject || earlier.scope !== entry.scope || (earlier.scopeId ?? null) !== (entry.scopeId ?? null)) throw new StateConflict("a use replaces an earlier use of the same kind, subject and scope");
  for (const id of index.recordIds) {
   if ((await readStudioRightsRecord(tx, accountId, layer, id))?.replaces === entry.replaces) throw new StateConflict("that use is already replaced");
  }
 }
 const next = { recordIds: [...index.recordIds, entry.useId] };
 assertStateMutationBudget([entry, next]);
 return () => {
  tx.create(path, entry);
  if (indexValue === null) tx.create(indexPath, next); else tx.set(indexPath, next);
 };
}

/** The same write inside a transaction the caller owns, so a grant commits with the act that records it, or not at all. */
export async function recordStudioRightsInTransaction(tx: StateTransaction, accountId: string, layer: StudioWriteLayer, record: RightsRecord): Promise<void> {
 (await prepareStudioRightsInTransaction(tx, accountId, layer, record))();
}

/** Read every layer from one snapshot, including each grant's current withdrawal. */
export async function listStudioRights(db: StateDatabase, accountId: string, layers: readonly StudioWriteLayer[]): Promise<RightsRecord[]> {
 return (await listStudioRightsByLayer(db, accountId, layers)).map((entry) => entry.record);
}

export interface StudioLayeredRightsRecord { readonly layer: StudioWriteLayer; readonly record: RightsRecord }

/** The same snapshot as listStudioRights, keeping the layer each record is held at. */
export async function listStudioRightsByLayer(db: StateDatabase, accountId: string, layers: readonly StudioWriteLayer[]): Promise<StudioLayeredRightsRecord[]> {
 return db.transaction((tx) => readStudioRightsByLayer(tx, accountId, layers));
}

/** Every record of the given layers with its layer, read through the caller's own reader, so a transaction or a plain read sees one snapshot of them. */
export async function readStudioRightsByLayer(reader: Reader, accountId: string, layers: readonly StudioWriteLayer[]): Promise<StudioLayeredRightsRecord[]> {
 const records: StudioLayeredRightsRecord[] = [];
 const seen = new Set<string>();
 for (const layer of layers) {
  const indexPath = studioRightsIndexPath(accountId, layer);
  if (seen.has(indexPath)) throw new StateValueIntegrityError("duplicate rights layer");
  seen.add(indexPath);
  const index = checkedIndex(await reader.get<unknown>(indexPath));
  for (const id of index.recordIds) {
   const record = await readStudioRightsRecord(reader, accountId, layer, id);
   if (record === null) throw new StateValueIntegrityError("rights index names a missing record");
   records.push({ layer, record });
  }
 }
 return records;
}

/**
 * The grant a recorded use cites, among the records of one production's layers: exactly one grant with that id, and
 * of the use's kind and subject. A duplicate id anywhere in those layers credits no grant. A withdrawn grant still resolves.
 */
export function studioRightsCitedGrant(records: readonly StudioLayeredRightsRecord[], use: RightsRecord): StudioLayeredRightsRecord | null {
 if (use.cites === null) return null;
 const named = records.filter((entry) => entry.record.cites === null && entry.record.useId === use.cites);
 if (named.length !== 1) return null;
 const grant = named[0]!;
 return grant.record.kind === use.kind && grant.record.subject === use.subject ? grant : null;
}

/** What the asset page says under a withdrawn grant and what a held admission says: one sentence (addendum 79). */
export const STUDIO_RIGHTS_HELD_SENTENCE = "Productions that relied on it are held until each use is recorded under a new grant.";

/** What a held make says when no grant is on record for its file at all, and how to add one: a picture's rights are declared when it is added. */
export const STUDIO_RIGHTS_NONE_SENTENCE = "No rights are on record for this file. Add the picture again and say what rights you have for it.";

/** What a held make says when grants are on record for its file, but none of them is recorded for this place. */
export const STUDIO_RIGHTS_ELSEWHERE_SENTENCE = "The rights on record for this file do not cover this place. Add the picture again here and say what rights you have for it.";

const KIND_WORDS: Readonly<Record<RightsKind, string>> = { likeness: "likeness", voice: "voice", consent: "consent", source_licence: "source licence", music_licence: "music licence" };

/** A recorded use that no grant covers any more, with the grant it cites when exactly one grant of that id is on record. */
export interface StudioRightsHold {
 readonly reason: "rights_missing" | "rights_withdrawn";
 readonly use: RightsRecord;
 readonly grant: RightsRecord | null;
}

/**
 * Paid work lost the rights it relies on between its preparation and its reservation, its fee approval or its dispatch. It is
 * a StateConflict, so a caller that only knows conflicts refuses as it always did, and it is typed, so a worker that knows it
 * holds the work with the sentence instead of failing it or retrying it.
 */
export class StudioRightsHeld extends StateConflict {
 constructor(readonly reason: "rights_missing" | "rights_withdrawn", readonly detail: string) {
  super(`${reason}: ${detail}`);
  this.name = "StudioRightsHeld";
 }
}

/**
 * The uses a production relies on now: every recorded use that no later use replaces by name. A use is replaced only by the
 * explicit link of a use of the same kind, subject and scope, which is how a use is recorded under a new grant. Another use,
 * under another grant or in another territory, never ends it. Uses are create-only, so a replaced use stays in the ledger as history.
 */
export function studioLiveRightsUses(records: readonly RightsRecord[]): RightsRecord[] {
 const replaced = new Set<string>();
 for (const record of records) if (record.replaces !== undefined && record.replaces !== null) replaced.add(record.replaces);
 return records.filter((record) => record.cites !== null && !replaced.has(record.useId));
}

/**
 * Whether every use a production relies on is still covered. Each live use is asked of the one grant it cites, so a new grant
 * covers nothing until a use is recorded under it. A withdrawn grant is reported before a grant that merely no longer covers.
 */
export function studioRightsHold(records: readonly RightsRecord[], at: string): StudioRightsHold | null {
 let missing: StudioRightsHold | null = null;
 for (const use of studioLiveRightsUses(records)) {
  const coverage = studioRightsCover(records, { kind: use.kind, subject: use.subject, at, cites: use.cites, terms: use.terms, scope: use.scope, scopeId: use.scopeId });
  if (coverage.covered) continue;
  const named = records.filter((record) => record.cites === null && record.useId === use.cites);
  const hold: StudioRightsHold = { reason: coverage.reason, use, grant: named.length === 1 ? named[0]! : null };
  if (hold.reason === "rights_withdrawn") return hold;
  missing ??= hold;
 }
 return missing;
}

/** The detail of a held admission: which grant, and addendum 79's sentence when it was withdrawn. `subject` words the file or person the grant is for when the record's own subject would not read. */
export function studioRightsHoldDetail(hold: StudioRightsHold, subject: string = hold.use.subject): string {
 const what = `${KIND_WORDS[hold.use.kind]} grant for ${subject}`;
 if (hold.reason === "rights_withdrawn") {
  const on = hold.grant?.withdrawnAt ?? null;
  const day = on === null ? "" : ` on ${new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", timeZone: "UTC" }).format(new Date(on))}`;
  return `The ${what} was withdrawn${day}. ${STUDIO_RIGHTS_HELD_SENTENCE}`;
 }
 return `A use of the ${what} is not covered: the grant it cites is not on record, or it no longer covers this use.`;
}
