/**
 * The series scope of the studio (Phase D slice PG4, decision L95). A production whose own `series-state` is an episode
 * arm names a series. The series bible (`series-state`) and the locks of its episodes (`series-state/<n>`) are stored
 * here, under the engine's series scope, and never under the production or under outbox-v2's series head. Each record is
 * the production artifact record (pointer, revision, type index), checked by the mirror the production store uses. The
 * content is published under the series scope before the transaction, as the production store publishes it.
 *
 * In phase D only `seedStudioStarter` writes this scope. A lock writer is later work.
 */
import type { Principal } from "../../../../core/src/studio/common.ts";
import { validateSeriesState } from "../../../../core/src/studio/documents/series-state.ts";
import { validateStudioPointer, validateStudioRevision, type StudioPointer, type StudioRevision } from "../../../../core/src/studio/revision.ts";
import type { Json, StateDatabase, StateTransaction } from "../production-state.ts";
import {
 assertStateMutationBudget,
 loadJsonValueByDigest,
 publishJsonValue,
 stateScopePath,
 StateValueIntegrityError,
 verifyPublishedJsonValueByDigest,
 type StateScope,
} from "../state-values.ts";
import { StudioArtifactConflict, StudioArtifactRefused, type StudioArtifactRead, type StudioFailure, type StudioStoreOptions } from "./artifact-store.ts";
import { studioDigest, type StudioArtifactIndex, type StudioArtifactSnapshot } from "./contract.ts";
import { STUDIO_ARTIFACT_INDEX_FORMAT } from "./kind.ts";

/** The id of the series bible. An episode's lock is `series-state/<n>`. */
export const SERIES_BIBLE_ID = "series-state";
const SERIES_TYPE = "series-state" as const;
const LOCK_ID = /^series-state\/([1-9][0-9]*)$/;

export interface StudioSeriesAddress {
 readonly accountId: string;
 readonly seriesId: string;
}

export interface StudioSeriesArtifactAddress extends StudioSeriesAddress {
 readonly artifactId: string;
 /** The revision to read. Omitted: the current revision. */
 readonly revision?: number;
}

export interface StudioSeriesArtifactWrite extends StudioSeriesAddress {
 readonly artifactId: string;
 /** The revision the caller read, or null when it creates the artifact. */
 readonly baseRevision: number | null;
 readonly content: Json;
 readonly author: Principal;
 readonly summary: string;
}

export function studioSeriesScope(accountId: string, seriesId: string): StateScope {
 return { kind: "series", accountId, seriesId };
}

export function studioSeriesArtifactPointerPath(address: StudioSeriesAddress, artifactId: string): string {
 const root = stateScopePath(studioSeriesScope(address.accountId, address.seriesId));
 return `${root}/studioArtifacts/${Buffer.from(artifactId, "utf8").toString("base64url")}`;
}

export function studioSeriesArtifactRevisionPath(address: StudioSeriesAddress, artifactId: string, revision: number): string {
 return `${studioSeriesArtifactPointerPath(address, artifactId)}/revisions/${String(revision).padStart(20, "0")}`;
}

export function studioSeriesArtifactIndexPath(address: StudioSeriesAddress): string {
 const root = stateScopePath(studioSeriesScope(address.accountId, address.seriesId));
 return `${root}/studioArtifactIndex/${SERIES_TYPE}`;
}

function refuse(message: string, failures: readonly StudioFailure[] = [{ field: "artifact", reason: message }]): never {
 throw new StudioArtifactRefused(message, failures);
}

/** What a series-state id names: the bible, or one episode's lock. Null for any other id. */
function seriesIdOf(artifactId: string): { readonly bible: true } | { readonly bible: false; readonly episodeNumber: number } | null {
 if (artifactId === SERIES_BIBLE_ID) return { bible: true };
 const match = LOCK_ID.exec(artifactId);
 if (match === null) return null;
 const episodeNumber = Number(match[1]);
 return Number.isSafeInteger(episodeNumber) ? { bible: false, episodeNumber } : null;
}

/**
 * Writes one revision of a series-state artifact. Refuses, writing nothing, for an author that is not a person of the
 * account, an id other than series-state or series-state/<n>, the episode arm under the bible id, the bible under a lock
 * id, an episode under another number, a seriesId other than the scope's, and a base revision that is not current.
 */
export async function writeStudioSeriesArtifact(db: StateDatabase, write: StudioSeriesArtifactWrite, options: StudioStoreOptions = {}): Promise<StudioRevision> {
 const { accountId, seriesId, artifactId, content, author } = write;
 if (author.kind !== "person" || author.accountId !== accountId) refuse("a series-state is written by a person of the series' account");
 const id = seriesIdOf(artifactId);
 if (id === null) refuse(`${artifactId} is not a series-state id (series-state or series-state/<n>)`);
 const checked = validateSeriesState(content);
 if (!checked.valid) refuse("series-state does not match its schema", checked.failures);
 const value = checked.value;
 if (value.seriesId !== seriesId) refuse(`series-state names series ${value.seriesId}, not ${seriesId}`);
 if (id.bible) {
  if (value.scope !== "series") refuse(`${artifactId} holds an episode state; the series bible belongs at ${SERIES_BIBLE_ID}`);
 } else if (value.scope !== "episode") {
  refuse(`${artifactId} holds the series bible; an episode state belongs at series-state/<n>`);
 } else if (value.episodeNumber !== id.episodeNumber) {
  refuse(`${artifactId} holds episode ${value.episodeNumber}, not episode ${id.episodeNumber}`);
 }

 const digest = studioDigest(content);
 const scope = studioSeriesScope(accountId, seriesId);
 const published = await publishJsonValue(db, scope, "studio-document", content);
 if (published.digest !== digest) throw new StateValueIntegrityError("published digest differs from the content digest");

 const createdAt = new Date((options.clock ?? Date.now)()).toISOString();
 const pointerPath = studioSeriesArtifactPointerPath(write, artifactId);
 const indexPath = studioSeriesArtifactIndexPath(write);
 return db.transaction(async (tx: StateTransaction) => {
  const pointer = await tx.get<StudioPointer>(pointerPath);
  const index = await tx.get<StudioArtifactIndex>(indexPath);
  if (pointer !== null && !validateStudioPointer(pointer).valid) throw new StateValueIntegrityError("invalid artifact pointer");
  const currentRevision = pointer === null ? null : pointer.revision;
  if (write.baseRevision !== currentRevision) {
   throw new StudioArtifactConflict(`base revision ${write.baseRevision ?? "none"} is not current (${currentRevision ?? "none"})`, pointer);
  }
  const entry = index?.entries[artifactId];
  if (pointer === null) {
   if (entry !== undefined) throw new StateValueIntegrityError("artifact index names an artifact without a pointer");
  } else if (entry === undefined || entry.revision !== pointer.revision || entry.digest !== pointer.digest) {
   throw new StateValueIntegrityError("artifact index is out of step with its pointer");
  }
  await verifyPublishedJsonValueByDigest(tx, scope, "studio-document", digest);

  const revision = pointer === null ? 1 : pointer.revision + 1;
  const candidate: Record<string, unknown> = {
   artifactId,
   type: SERIES_TYPE,
   revision,
   digest,
   parentRevision: currentRevision,
   baseDigest: pointer === null ? null : pointer.digest,
   schemaVersion: value.schemaVersion,
   createdAt,
   author,
   origin: "human_edit",
   summary: write.summary,
  };
  const checkedRevision = validateStudioRevision(candidate);
  if (!checkedRevision.valid) refuse("revision record is not valid", checkedRevision.failures);
  const record = checkedRevision.value;
  const nextPointer: StudioPointer = { schemaVersion: 1, artifactId, type: SERIES_TYPE, revision, digest };
  const nextIndex: StudioArtifactIndex = {
   format: STUDIO_ARTIFACT_INDEX_FORMAT,
   type: SERIES_TYPE,
   entries: { ...(index?.entries ?? {}), [artifactId]: { revision, digest } },
  };
  assertStateMutationBudget([record, nextPointer, nextIndex]);

  tx.create(studioSeriesArtifactRevisionPath(write, artifactId, revision), record);
  if (pointer === null) tx.create(pointerPath, nextPointer);
  else tx.set(pointerPath, nextPointer);
  if (index === null) tx.create(indexPath, nextIndex);
  else tx.set(indexPath, nextIndex);
  return record;
 });
}

/** The current pointer of a series artifact, or one revision of it with its content. Null when it does not exist. */
export async function readStudioSeriesArtifact(db: StateDatabase, address: StudioSeriesArtifactAddress): Promise<StudioArtifactRead | null> {
 const { artifactId } = address;
 const pointer = await db.get<StudioPointer>(studioSeriesArtifactPointerPath(address, artifactId));
 if (pointer === null) return null;
 if (!validateStudioPointer(pointer).valid) throw new StateValueIntegrityError("invalid artifact pointer");
 const wanted = address.revision ?? pointer.revision;
 if (!Number.isSafeInteger(wanted) || wanted < 1 || wanted > pointer.revision) return null;
 const record = await db.get<StudioRevision>(studioSeriesArtifactRevisionPath(address, artifactId, wanted));
 if (record === null) throw new StateValueIntegrityError("artifact revision record missing");
 const valid = validateStudioRevision(record).valid;
 if (!valid || record.artifactId !== artifactId || record.revision !== wanted || (wanted === pointer.revision && record.digest !== pointer.digest)) {
  throw new StateValueIntegrityError("artifact revision record does not match its pointer");
 }
 const content = await loadJsonValueByDigest(db, studioSeriesScope(address.accountId, address.seriesId), "studio-document", record.digest);
 return { pointer, revision: record, content };
}

/** Every current series-state artifact of the series, each index entry verified against its pointer and revision record. */
export async function loadStudioSeriesArtifacts(db: StateDatabase, address: StudioSeriesAddress): Promise<StudioArtifactSnapshot[]> {
 const index = await db.get<StudioArtifactIndex>(studioSeriesArtifactIndexPath(address));
 if (index === null) return [];
 if (index.format !== STUDIO_ARTIFACT_INDEX_FORMAT || index.type !== SERIES_TYPE) throw new StateValueIntegrityError("invalid artifact index");
 const snapshots: StudioArtifactSnapshot[] = [];
 for (const artifactId of Object.keys(index.entries).sort()) {
  const entry = index.entries[artifactId];
  if (entry === undefined) throw new StateValueIntegrityError("artifact index entry missing");
  const pointer = await db.get<StudioPointer>(studioSeriesArtifactPointerPath(address, artifactId));
  if (pointer === null || !validateStudioPointer(pointer).valid || pointer.type !== SERIES_TYPE || pointer.revision !== entry.revision || pointer.digest !== entry.digest) {
   throw new StateValueIntegrityError("artifact index is out of step with its pointer");
  }
  const record = await db.get<StudioRevision>(studioSeriesArtifactRevisionPath(address, artifactId, entry.revision));
  if (record === null || !validateStudioRevision(record).valid || record.digest !== entry.digest) {
   throw new StateValueIntegrityError("artifact revision record missing or mismatched");
  }
  const content = await loadJsonValueByDigest(db, studioSeriesScope(address.accountId, address.seriesId), "studio-document", entry.digest);
  snapshots.push({ artifactId, type: SERIES_TYPE, revision: entry.revision, digest: entry.digest, content, inputDigest: record.inputDigest ?? null });
 }
 return snapshots;
}

/**
 * The series a production's own series-state names (L95): when the production's `series-state` is an episode arm, that
 * arm's seriesId and the series' artifacts. Null when the production holds no series-state or holds the series bible.
 */
export async function loadStudioSeriesLink(
 db: StateDatabase,
 accountId: string,
 artifacts: readonly StudioArtifactSnapshot[],
): Promise<{ readonly seriesId: string; readonly artifacts: StudioArtifactSnapshot[] } | null> {
 const own = artifacts.find((artifact) => artifact.artifactId === SERIES_BIBLE_ID);
 if (own === undefined || own.content === null) return null;
 const checked = validateSeriesState(own.content);
 if (!checked.valid) throw new StateValueIntegrityError("the production's series-state does not validate");
 if (checked.value.scope !== "episode") return null;
 const seriesId = checked.value.seriesId;
 return { seriesId, artifacts: await loadStudioSeriesArtifacts(db, { accountId, seriesId }) };
}
