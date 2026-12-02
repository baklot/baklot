import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, existsSync } from "node:fs";
import { copyFile, link, mkdir, open, rm, stat as statFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArtifactDigest } from "../../../../core/src/domain.ts";
import { GcsPreconditionError, type GcsObjectMetadata, type GcsSendBoundary, type GcsStorageDriver } from "../../../../core/src/gcs-driver.ts";
import { GcsArtifactStore } from "../../../../core/src/gcs-store.ts";
import type { ArtifactStore, StoredArtifact } from "../../../../core/src/ports.ts";
import { hasArtifactLayerGrant, hasArtifactProductionGrant, hostedArtifactLayerGrantPath, hostedArtifactLayerSourceGrantPath, hostedArtifactPath, hostedArtifactProductionGrantPath, hostedArtifactSourceGrantPath, type ArtifactLayerGrant, type ArtifactLayerSourceGrant, type ArtifactProductionGrant, type ArtifactSourceGrant } from "../artifact-grants.ts";
import { createOwnedArtifactStore, type OwnedArtifact } from "../artifact-registry-v2.ts";
import { hostedProductionPath, StateConflict, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { verifyPreparedJsonValues } from "../state-prepared-values.ts";
import { reviewMediaFilesRefSchema, reviewMediaOutputsRefSchema, reviewMediaOutputsSchema, reviewMediaStagedFilesSchema } from "../../../../core/src/studio/review-media.ts";
import { studioLayerSchema, type StudioLayer } from "../../../../core/src/studio/shared-freeze.ts";
import { MEDIA_PROBE_TIMEOUT_MS } from "../../../../bridge/src/review-profile.ts";
import type { StudioAddress } from "./controller-core.ts";
import { assertStudioWorkActive, readStudioWorkFence } from "./resume-hold.ts";
import { armStudioSendPermit, type StudioSendCapacity } from "./send-permit.ts";
import { readStudioPlacement, readStudioProjects } from "./projects.ts";
import { studioProjectChain } from "../../../../core/src/studio/projects.ts";
import type { StageId, StudioMediaRef } from "./stage-view.ts";
import { studioAudioDigestConsent } from "./audio/consent.ts";
import type { StudioLayerMediaOwner, StudioMediaIntegrity, StudioMediaOwner, StudioMediaStore, StudioMediaWriteGuard, StudioReviewSend, StudioReviewStagingStore, StudioStagedReviewFile, StudioStoredMedia } from "./media-ports.ts";

export const STUDIO_MEDIA_PREFIX = "store-v2";
export const STUDIO_MEDIA_TYPES = ["video/mp4", "audio/mp4", "audio/mpeg", "audio/wav", "image/png", "image/jpeg", "image/webp", "application/json"] as const;
export const STUDIO_MEDIA_MAX_BYTES = 2 * 1024 * 1024 * 1024;
export const STUDIO_REVIEW_SOURCE_MAX_BYTES = 64 * 1024 * 1024;


export interface StudioReviewStagingName {
  readonly accountId: string;
  readonly productionId: string;
  readonly recordId: string;
  readonly generation: number;
  readonly digest: string;
}

/** Only a canonical attempt-owned review-staging object can be considered for reclamation. */
export function parseStudioReviewStagingName(name: string): StudioReviewStagingName | null {
  if (typeof name !== "string") return null;
  const parts = name.split("/");
  if (parts.length !== 6 || parts[0] !== "review-staging" ||
    parts.some((part) => Buffer.byteLength(part, "utf8") > 256)) return null;
  const [, encodedAccount, encodedProduction, recordId, generationText, hex] = parts;
  if (!encodedAccount || !encodedProduction || !recordId || !generationText || !hex ||
    !/^[A-Za-z0-9_-]+$/.test(encodedAccount) || !/^[A-Za-z0-9_-]+$/.test(encodedProduction) ||
    !/^rm_[a-f0-9]{40}$/.test(recordId) || !/^[1-9][0-9]*$/.test(generationText) || !/^[a-f0-9]{64}$/.test(hex)) return null;
  const generation = Number(generationText);
  if (!Number.isSafeInteger(generation)) return null;
  try {
    const account = Buffer.from(encodedAccount, "base64url"), production = Buffer.from(encodedProduction, "base64url");
    if (!account.length || !production.length || account.length > 256 || production.length > 256 ||
      account.toString("base64url") !== encodedAccount || production.toString("base64url") !== encodedProduction) return null;
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    return { accountId: decoder.decode(account), productionId: decoder.decode(production), recordId, generation, digest: `sha256:${hex}` };
  } catch {
    return null;
  }
}

export function studioReviewStagingObjectName(owner: StudioMediaOwner, digest: string): string {
  const staging = owner.staging;
  if (!staging || staging.recordId !== owner.operation || !/^review-media\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(owner.unitId) ||
    !/^sha256:[a-f0-9]{64}$/.test(digest)) throw new StateConflict("invalid review staging owner");
  const name = `review-staging/${Buffer.from(owner.accountId).toString("base64url")}/${Buffer.from(owner.productionId).toString("base64url")}/${staging.recordId}/${staging.generation}/${digest.slice(7)}`;
  const parsed = parseStudioReviewStagingName(name);
  if (!parsed || parsed.accountId !== owner.accountId || parsed.productionId !== owner.productionId ||
    parsed.recordId !== staging.recordId || parsed.generation !== staging.generation || parsed.digest !== digest) {
    throw new StateConflict("invalid review staging identity");
  }
  return name;
}

export interface StudioReviewSourceStagingName {
  readonly accountId: string;
  readonly productionId: string;
  readonly recordId: string;
  readonly digest: string;
}

export function parseStudioReviewSourceStagingName(name: string): StudioReviewSourceStagingName | null {
  if (typeof name !== "string") return null;
  const parts = name.split("/");
  if (parts.length !== 6 || parts[4] !== "source") return null;
  parts[4] = "1";
  const parsed = parseStudioReviewStagingName(parts.join("/"));
  if (!parsed) return null;
  const { accountId, productionId, recordId, digest } = parsed;
  return { accountId, productionId, recordId, digest };
}

export function studioReviewSourceStagingObjectName(owner: StudioMediaOwner, digest: string): string {
  if (!/^review-media\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(owner.unitId) ||
    (owner.staging !== undefined && (owner.staging.recordId !== owner.operation ||
      !Number.isSafeInteger(owner.staging.generation) || owner.staging.generation < 1)) ||
    !/^sha256:[a-f0-9]{64}$/.test(digest)) throw new StateConflict("invalid review source owner");
  const name = `review-staging/${Buffer.from(owner.accountId).toString("base64url")}/${Buffer.from(owner.productionId).toString("base64url")}/${owner.operation}/source/${digest.slice(7)}`;
  const parsed = parseStudioReviewSourceStagingName(name);
  if (!parsed || parsed.accountId !== owner.accountId || parsed.productionId !== owner.productionId ||
    parsed.recordId !== owner.operation || parsed.digest !== digest) throw new StateConflict("invalid review source identity");
  return name;
}

export function studioReviewSourcePath(address: StudioAddress, id: string): string {
  if (!/^rm_[a-f0-9]{40}$/.test(id)) throw new StateConflict("invalid review source record");
  return `${hostedProductionPath(address.accountId, address.productionId)}/reviewMedia/${id}/source/current`;
}

export function studioReviewSourceFencePath(address: StudioAddress, id: string, generation: number): string {
  if (!Number.isSafeInteger(generation) || generation < 1) throw new StateConflict("invalid review source generation");
  studioReviewSourcePath(address, id);
  return `${hostedProductionPath(address.accountId, address.productionId)}/reviewMedia/${id}/sourceReclaims/${generation}`;
}

export type StudioReviewSourceRecord = StudioStagedReviewFile & {
  readonly format: "studio-review-source-v1";
  readonly staged: number;
} & (
    | { readonly state: "staged" }
    | { readonly state: "reclaimed"; readonly reclaimed: { readonly generation: number; readonly atMs: number } }
  );

export async function readStudioReviewSourceRecord(reader: Pick<StateTransaction, "get">, address: StudioAddress, id: string): Promise<StudioReviewSourceRecord | null> {
  const raw = await reader.get<unknown>(studioReviewSourcePath(address, id));
  if (raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new StateConflict("invalid review source record");
  const record = raw as Record<string, unknown>;
  if (record.format !== "studio-review-source-v1" ||
    !validReviewSourceFile(record as unknown as StudioStagedReviewFile) ||
    !Number.isSafeInteger(record.staged) || (record.staged as number) < 1) throw new StateConflict("invalid review source record");
  if (record.state === "staged" && record.reclaimed === undefined) return record as unknown as StudioReviewSourceRecord;
  if (record.state === "reclaimed" && typeof record.reclaimed === "object" && record.reclaimed !== null && !Array.isArray(record.reclaimed)) {
    const fence = record.reclaimed as Record<string, unknown>;
    if (fence.generation === record.staged && Number.isSafeInteger(fence.atMs) && (fence.atMs as number) >= 0) {
      return record as unknown as StudioReviewSourceRecord;
    }
  }
  throw new StateConflict("invalid review source record");
}

/** The isolated decoder measures the exact bytes before they are stored. */
export type StudioMediaProbe = (source: { path: string }, mediaType: string, boundary?: GcsSendBoundary) => Promise<{ durationSeconds: number }>;

export class StudioMediaRefused extends Error {
  readonly code: "duration_unavailable" | "storage_unavailable";
  /** Where the refusal came from: a short label of the storage step, never a message or a path. Null for a refusal that names no step. */
  readonly phase: string | null;
  /** What a thrown value was, reduced to its class name and a code like `ENOSPC`: no message, path or value. Null when nothing was thrown. Not `cause`: the raw error stays hidden. */
  readonly thrown: { readonly name: string; readonly code: string | null } | null;
  constructor(code: "duration_unavailable" | "storage_unavailable" = "duration_unavailable", detail?: { readonly phase: string; readonly cause?: unknown }) {
    super(code);
    this.code = code;
    this.name = "StudioMediaRefused";
    this.phase = detail?.phase ?? null;
    this.thrown = detail === undefined || detail.cause === undefined ? null : studioMediaCauseOf(detail.cause);
  }
}

/** The class names a refusal may report for what was thrown: the built-in ones and this repository's own. Anything else (an SDK's class) is reported as `other`. */
const REPORTABLE_NAMES: ReadonlySet<string> = new Set([
  "Error", "TypeError", "RangeError", "SyntaxError", "AbortError", "TimeoutError", "StateConflict", "StateValueIntegrityError", "ArtifactCacheCapacityError",
  "ArtifactScopeRequired", "ArtifactStoreDisposed", "ArtifactCacheRootExists", "ArtifactCacheRootUnknown", "ArtifactCacheRootShared", "ArtifactCacheRootActive",
  "ArtifactCacheRootClosing", "GcsPreconditionError", "StudioMediaRefused", "StudioMediaInputError",
]);
/** The error codes a refusal may report: the Node file system and socket codes a cache or an upload can raise. Anything else is reported as `other`. */
const REPORTABLE_CODES: ReadonlySet<string> = new Set([
  "ENOENT", "ENOSPC", "EMFILE", "ENFILE", "EACCES", "EPERM", "EEXIST", "EISDIR", "ENOTDIR", "ENOTEMPTY", "EIO", "EBUSY", "EROFS", "EDQUOT", "ENOMEM", "ENAMETOOLONG",
  "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "EAI_AGAIN", "ENOTFOUND", "ERR_STREAM_PREMATURE_CLOSE",
]);

/** A thrown value reduced to what is safe to log: a class name and a code, each only when it is on the lists above and `other` otherwise. No message, path or value. */
export function studioMediaCauseOf(error: unknown): { readonly name: string; readonly code: string | null } {
  const name = error instanceof Error ? error.name : typeof error;
  const code: unknown = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return {
    name: REPORTABLE_NAMES.has(name) ? name : "other",
    code: code === undefined || code === null ? null : typeof code === "string" && REPORTABLE_CODES.has(code) ? code : "other",
  };
}

class StudioMediaInputError extends Error { }
type OwnedMedia = OwnedArtifact & { readonly durationSeconds?: number | null; readonly productionId?: unknown };
const DIGEST = /^sha256:[a-f0-9]{64}$/;

const VERIFIED_LIMIT = 64;
const VERIFY_CHUNK_BYTES = 1024 * 1024;
const driverIds = new WeakMap<GcsStorageDriver, number>();
const verified = new Map<string, true>();
type GenerationIntegrity = "matched" | "mismatch" | "unreadable";
interface GenerationVerification {
  readonly controller: AbortController;
  users: number;
  promise: Promise<GenerationIntegrity>;
}
const verifying = new Map<string, GenerationVerification>();
const ABORTED = Symbol("media-request-aborted");
let nextDriverId = 0;

async function storageCall<T>(run: () => Promise<T>, phase = "storage"): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof StudioMediaRefused) throw error;
    throw new StudioMediaRefused("storage_unavailable", { phase, cause: error });
  }
}

async function ownedCall<T>(run: () => Promise<T>, phase = "owned"): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof StudioMediaRefused || error instanceof StudioMediaInputError || error instanceof StateConflict) throw error;
    throw new StudioMediaRefused("storage_unavailable", { phase, cause: error });
  }
}

function objectPath(digest: string): string {
  const hex = digest.slice(7);
  return `${STUDIO_MEDIA_PREFIX}/sha256/${hex.slice(0, 2)}/${hex}`;
}

function validStagedFile(file: StudioStagedReviewFile): boolean {
  return DIGEST.test(file.digest) && Number.isSafeInteger(file.bytes) && file.bytes > 0 &&
    file.bytes <= STUDIO_MEDIA_MAX_BYTES && typeof file.mediaType === "string" &&
    file.mediaType.trim().length > 0 && Buffer.byteLength(file.mediaType, "utf8") <= 500;
}

function validReviewSourceFile(file: StudioStagedReviewFile): boolean {
  return validStagedFile(file) && file.mediaType === "application/json" && file.bytes <= STUDIO_REVIEW_SOURCE_MAX_BYTES;
}

function storedMetadataMatches(metadata: GcsObjectMetadata | null, file: StudioStagedReviewFile): boolean {
  const fields = metadata?.metadata;
  return metadata !== null && Number.isSafeInteger(metadata.generation) && metadata.generation > 0 &&
    metadata.size === file.bytes && metadata.contentType === file.mediaType && fields !== undefined &&
    Object.keys(fields).length === 3 && fields.digest === file.digest &&
    fields.mediaType === file.mediaType && fields.bytes === String(file.bytes);
}

async function hashLocalFile(path: string): Promise<{ readonly digest: ArtifactDigest; readonly bytes: number }> {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { digest: `sha256:${hash.digest("hex")}` as ArtifactDigest, bytes };
}

async function verifyNamedGeneration(driver: GcsStorageDriver, bucket: string, name: string, file: StudioStagedReviewFile, generation: number): Promise<boolean> {
  if (!validStagedFile(file) || !Number.isSafeInteger(generation) || generation < 1) return false;
  const before = await driver.stat(bucket, name);
  if (!before || before.generation !== generation || before.size !== file.bytes) return false;
  const hash = createHash("sha256");
  for (let offset = 0; offset < file.bytes; offset += VERIFY_CHUNK_BYTES) {
    const end = Math.min(file.bytes, offset + VERIFY_CHUNK_BYTES) - 1;
    const bytes = await driver.downloadRange(bucket, name, { start: offset, end }, generation);
    if (bytes === null || bytes.byteLength !== end - offset + 1) return false;
    hash.update(bytes);
  }
  const after = await driver.stat(bucket, name);
  return after?.generation === generation && after.size === file.bytes && `sha256:${hash.digest("hex")}` === file.digest;
}

function verificationKey(driver: GcsStorageDriver, bucket: string, digest: string, generation: number): string {
  let id = driverIds.get(driver);
  if (id === undefined) {
    id = ++nextDriverId;
    driverIds.set(driver, id);
  }
  return JSON.stringify([id, bucket, digest, generation]);
}

function forgetVerifiedObject(driver: GcsStorageDriver, bucket: string, digest: string, keepGeneration?: number): void {
  const id = driverIds.get(driver);
  if (id === undefined) return;
  const prefix = `${JSON.stringify([id, bucket, digest]).slice(0, -1)},`;
  const keep = keepGeneration === undefined ? null : JSON.stringify([id, bucket, digest, keepGeneration]);
  for (const key of verified.keys()) if (key.startsWith(prefix) && key !== keep) verified.delete(key);
}

function validOwnedMedia(record: OwnedMedia | null, digest: string): record is OwnedMedia {
  if (!record || record.digest !== digest || typeof record.mediaType !== "string" || !record.mediaType.trim() ||
    Buffer.byteLength(record.mediaType, "utf8") > 500 || !Number.isSafeInteger(record.bytes) ||
    record.bytes < 1 || record.bytes > STUDIO_MEDIA_MAX_BYTES ||
    !Number.isSafeInteger(record.verifiedAtMs) || record.verifiedAtMs < 1) return false;
  if (record.durationSeconds === undefined) return true;
  return /^(audio|video)\//i.test(record.mediaType)
    ? typeof record.durationSeconds === "number" && Number.isFinite(record.durationSeconds) && record.durationSeconds > 0
    : record.durationSeconds === null;
}

/** Resolve metadata and its grant from the caller's state snapshot. */
export async function studioGrantedMediaFrom(tx: Pick<StateTransaction, "get">, address: StudioAddress, digest: string, allowLayer: boolean): Promise<StudioStoredMedia | null> {
  if (!DIGEST.test(digest)) return null;
  const record = await tx.get<OwnedMedia>(hostedArtifactPath(address.accountId, digest));
  if (!validOwnedMedia(record, digest) || (record.productionId !== undefined && record.productionId !== address.productionId)) return null;
  let granted = await hasArtifactProductionGrant(tx, address.accountId, digest, address.productionId);
  if (!granted && allowLayer && record.productionId === undefined) {
    const placement = await readStudioPlacement(tx, address);
    if (placement !== null) {
      const layers = await Promise.all(placement.chain.map((project) =>
        hasArtifactLayerGrant(tx, address.accountId, digest, { kind: "project", projectId: project.projectId })));
      granted = layers.some(Boolean);
    }
  }
  return granted ? { digest, bytes: record.bytes, mediaType: record.mediaType, durationSeconds: record.durationSeconds ?? null } : null;
}

/** Resolve a layer-granted picture's metadata from the caller's state snapshot: the exact layer's own grant and a project that still exists. */
export async function studioLayerMediaFrom(tx: Pick<StateTransaction, "get">, accountId: string, layer: StudioLayer, digest: string): Promise<StudioStoredMedia | null> {
  if (!DIGEST.test(digest) || !studioLayerSchema.safeParse(layer).success) return null;
  const record = await tx.get<OwnedMedia>(hostedArtifactPath(accountId, digest));
  if (!validOwnedMedia(record, digest) || record.productionId !== undefined ||
    !await hasArtifactLayerGrant(tx, accountId, digest, layer)) return null;
  const projects = await readStudioProjects(tx, accountId);
  try { studioProjectChain(projects, layer.projectId); } catch { return null; }
  return { digest, bytes: record.bytes, mediaType: record.mediaType, durationSeconds: record.durationSeconds ?? null };
}

/** Each subscriber can leave without canceling work still needed by another subscriber. */
async function untilAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T | typeof ABORTED> {
  if (signal === undefined) return work;
  const { promise, resolve, reject } = Promise.withResolvers<T | typeof ABORTED>();
  const onAbort = () => resolve(ABORTED);
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  work.then(resolve, reject);
  try { return await promise; }
  finally { signal.removeEventListener("abort", onAbort); }
}

/** One generation has one verification pass, canceled when its last subscriber leaves. */
async function verifyGeneration(driver: GcsStorageDriver, bucket: string, digest: string, bytes: number, generation: number, signal?: AbortSignal): Promise<GenerationIntegrity> {
  const key = verificationKey(driver, bucket, digest, generation);
  while (!signal?.aborted) {
    if (verified.has(key)) {
      verified.delete(key);
      verified.set(key, true);
      return "matched";
    }
    let flight = verifying.get(key);
    if (flight?.controller.signal.aborted) {
      if (await untilAborted(flight.promise, signal) === ABORTED) return "unreadable";
      continue;
    }
    if (flight === undefined) {
      const controller = new AbortController();
      const created: GenerationVerification = { controller, users: 0, promise: Promise.resolve("unreadable") };
      created.promise = (async () => {
        const hash = createHash("sha256");
        const path = objectPath(digest);
        for (let start = 0; start < bytes; start += VERIFY_CHUNK_BYTES) {
          if (controller.signal.aborted) return "unreadable";
          const end = Math.min(start + VERIFY_CHUNK_BYTES, bytes) - 1;
          let part: Uint8Array | null;
          try { part = await driver.downloadRange(bucket, path, { start, end }, generation, controller.signal); }
          catch (error) { if (controller.signal.aborted) return "unreadable"; throw error; }
          if (controller.signal.aborted) return "unreadable";
          if (part === null || part.byteLength !== end - start + 1) {
            verified.delete(key);
            return "unreadable";
          }
          hash.update(part);
        }
        if (controller.signal.aborted) return "unreadable";
        if (`sha256:${hash.digest("hex")}` !== digest) {
          verified.delete(key);
          return "mismatch";
        }
        verified.set(key, true);
        if (verified.size > VERIFIED_LIMIT) verified.delete(verified.keys().next().value!);
        return "matched";
      })().finally(() => { if (verifying.get(key) === created) verifying.delete(key); });
      verifying.set(key, created);
      flight = created;
    }
    flight.users++;
    try {
      const result = await untilAborted(flight.promise, signal);
      return result === ABORTED ? "unreadable" : result;
    } finally {
      flight.users--;
      if (flight.users === 0 && verifying.get(key) === flight) flight.controller.abort();
    }
  }
  return "unreadable";
}

export function createStudioMediaStore(input: {
  readonly db: StateDatabase;
  readonly bucket: string;
  readonly driver: GcsStorageDriver;
  readonly cacheDir: string;
  readonly probe: StudioMediaProbe;
  readonly cache?: { readonly maxBytes: number; readonly requireScope: boolean };
  readonly privateCacheRoot?: true;
  readonly clock?: () => number;
  readonly maxClockSkewMs?: number;
}): StudioMediaStore {
  const { db, bucket, driver } = input;
  const permitRuntime = { db, ...(input.clock === undefined ? {} : { clock: input.clock }), maxClockSkewMs: input.maxClockSkewMs ?? 1_000 };
  const permit = (owner: StudioAddress & { readonly workEpoch?: string | null }, subject: unknown, guard: StudioMediaWriteGuard, capacity: StudioSendCapacity = "send") =>
    armStudioSendPermit(permitRuntime, owner, { kind: "gcs", subject, expectedEpoch: owner.workEpoch ?? null, ttlMs: 900_000 + 2 * permitRuntime.maxClockSkewMs, guard, capacity });
  const base = new GcsArtifactStore({
    bucket, storageDriver: driver, localCacheDir: input.cacheDir, prefix: STUDIO_MEDIA_PREFIX, immutableWrites: true,
    ...(input.cache === undefined ? {} : { cache: input.cache }), ...(input.privateCacheRoot === undefined ? {} : { privateCacheRoot: input.privateCacheRoot })
  });
  const heldFiles = new Map<string, string>();
  let disposed = false, active = 0;
  let drained: (() => void) | null = null, disposing: Promise<void> | null = null;
  const tracked = async <T>(run: () => Promise<T>): Promise<T> => {
    if (disposed) throw new StudioMediaRefused("storage_unavailable", { phase: "store_disposed" });
    active++;
    try { return await run(); }
    finally {
      active--;
      if (active === 0 && drained !== null) { const done = drained; drained = null; done(); }
    }
  };
  const staging: StudioReviewStagingStore = {
    ...(driver.list === undefined ? {} : {
      list: (after: string | null, limit: number) => driver.list!(bucket, {
        prefix: "review-staging/", limit, ...(after === null ? {} : { startAfter: after }),
      }),
    }),
    async stageSource(owner, bytes, mediaType, guard, attemptToken) {
      if (typeof guard !== "function" || !attemptToken) throw new StateConflict("review source attempt required");
      await assertStudioWorkActive(db, owner, owner.workEpoch ?? null);
      if (driver.list === undefined) throw new StudioMediaRefused("storage_unavailable", { phase: "driver_list_missing" });
      if (!(bytes instanceof Uint8Array) || bytes.byteLength < 1 || bytes.byteLength > STUDIO_REVIEW_SOURCE_MAX_BYTES ||
        mediaType !== "application/json") throw new StudioMediaInputError("Invalid review source");
      const file: StudioStagedReviewFile = {
        digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
        bytes: bytes.byteLength, mediaType,
      };
      if (!validReviewSourceFile(file)) throw new StudioMediaInputError("Invalid review source");
      const name = studioReviewSourceStagingObjectName(owner, file.digest);
      if (!driver.guardedUpload) throw new StudioMediaRefused("storage_unavailable", { phase: "driver_upload_missing" });
      const send = await permit(owner, { operation: "source", recordId: owner.operation, attemptToken, digest: file.digest }, guard);
      try {
        await driver.guardedUpload(bucket, name, bytes, {
          contentType: mediaType, metadata: { digest: file.digest, mediaType, bytes: String(file.bytes) },
          precondition: { ifGenerationMatch: 0 },
        }, send);
      } catch (error) {
        if (!(error instanceof GcsPreconditionError) && await driver.stat(bucket, name) === null) throw error;
      }
      const metadata = await driver.stat(bucket, name);
      if (!storedMetadataMatches(metadata, file) ||
        !(await verifyNamedGeneration(driver, bucket, name, file, metadata!.generation))) {
        throw new StateConflict("review source staging conflict");
      }
      return { ...file, generation: metadata!.generation };
    },
    async commitSource(owner, slot, guard) {
      if (!validReviewSourceFile(slot) || !Number.isSafeInteger(slot.generation) || slot.generation < 1 || typeof guard !== "function") {
        throw new StateConflict("invalid review source slot");
      }
      const name = studioReviewSourceStagingObjectName(owner, slot.digest);
      const metadata = await driver.stat(bucket, name);
      if (!storedMetadataMatches(metadata, slot) || metadata!.generation !== slot.generation ||
        !(await verifyNamedGeneration(driver, bucket, name, slot, slot.generation))) {
        throw new StateConflict("review source generation changed");
      }
      const source = { productionId: owner.productionId, unitId: owner.unitId, operation: owner.operation };
      const sourcePath = studioReviewSourcePath(owner, owner.operation);
      const fencePath = studioReviewSourceFencePath(owner, owner.operation, slot.generation);
      const artifactPath = hostedArtifactPath(owner.accountId, slot.digest);
      const productionPath = hostedArtifactProductionGrantPath(owner.accountId, slot.digest, owner.productionId);
      const grantPath = hostedArtifactSourceGrantPath(owner.accountId, slot.digest, source);
      await db.transaction(async (tx) => {
        const [current, fence, artifact, productionGrant, sourceGrant] = await Promise.all([
          readStudioReviewSourceRecord(tx, owner, owner.operation), tx.get<unknown>(fencePath),
          tx.get<OwnedMedia>(artifactPath), tx.get<ArtifactProductionGrant>(productionPath),
          tx.get<ArtifactSourceGrant>(grantPath),
        ]);
        await guard(tx);
        if (fence !== null || (current?.state === "reclaimed" && current.reclaimed.generation === slot.generation)) {
          throw new StateConflict("review source generation reclaimed");
        }
        if (current && (current.digest !== slot.digest || current.bytes !== slot.bytes || current.mediaType !== slot.mediaType ||
          (current.state === "staged" && current.staged !== slot.generation))) throw new StateConflict("review source record conflict");
        if (artifact && (!validOwnedMedia(artifact, slot.digest) || artifact.bytes !== slot.bytes ||
          artifact.mediaType !== slot.mediaType || (artifact.durationSeconds !== undefined && artifact.durationSeconds !== null))) {
          throw new StateConflict("media information conflict");
        }
        if (productionGrant && (productionGrant.digest !== slot.digest || productionGrant.productionId !== owner.productionId)) {
          throw new StateConflict("artifact production grant conflict");
        }
        if (sourceGrant && (sourceGrant.digest !== slot.digest || sourceGrant.productionId !== source.productionId ||
          sourceGrant.unitId !== source.unitId || sourceGrant.operation !== source.operation || sourceGrant.sourceDigest !== undefined)) {
          throw new StateConflict("artifact source grant conflict");
        }
        const record: StudioReviewSourceRecord = {
          format: "studio-review-source-v1", digest: slot.digest, bytes: slot.bytes, mediaType: slot.mediaType,
          state: "staged", staged: slot.generation,
        };
        if (current === null) tx.create(sourcePath, record);
        else if (current.state !== "staged") tx.set(sourcePath, record);
        if (!artifact) tx.create(artifactPath, { digest: slot.digest, bytes: slot.bytes, mediaType: slot.mediaType, verifiedAtMs: Date.now(), durationSeconds: null } satisfies OwnedMedia);
        else if (artifact.durationSeconds === undefined) tx.set(artifactPath, { ...artifact, durationSeconds: null });
        if (!productionGrant) tx.create(productionPath, { digest: slot.digest, productionId: owner.productionId } satisfies ArtifactProductionGrant);
        if (!sourceGrant) tx.create(grantPath, { digest: slot.digest, ...source } satisfies ArtifactSourceGrant);
      });
    },
    async readSource(owner, slot) {
      if (!validReviewSourceFile(slot) || !Number.isSafeInteger(slot.generation) || slot.generation < 1) return null;
      const name = studioReviewSourceStagingObjectName(owner, slot.digest);
      const allowed = await db.transaction(async (tx) => {
        const [record, fence] = await Promise.all([
          readStudioReviewSourceRecord(tx, owner, owner.operation),
          tx.get<unknown>(studioReviewSourceFencePath(owner, owner.operation, slot.generation)),
        ]);
        return record?.state === "staged" && record.staged === slot.generation && record.digest === slot.digest &&
          record.bytes === slot.bytes && record.mediaType === slot.mediaType && fence === null;
      });
      if (!allowed) return null;
      const metadata = await driver.stat(bucket, name);
      if (!storedMetadataMatches(metadata, slot) || metadata!.generation !== slot.generation) return null;
      const result = new Uint8Array(slot.bytes);
      const hash = createHash("sha256");
      for (let offset = 0; offset < slot.bytes; offset += VERIFY_CHUNK_BYTES) {
        const end = Math.min(slot.bytes, offset + VERIFY_CHUNK_BYTES) - 1;
        const chunk = await driver.downloadRange(bucket, name, { start: offset, end }, slot.generation);
        if (chunk === null || chunk.byteLength !== end - offset + 1) return null;
        result.set(chunk, offset);
        hash.update(chunk);
      }
      const after = await driver.stat(bucket, name);
      return storedMetadataMatches(after, slot) && after!.generation === slot.generation &&
        `sha256:${hash.digest("hex")}` === slot.digest ? result : null;
    },
    async sourceSlot(owner, file) {
      if (!validReviewSourceFile(file)) return null;
      const name = studioReviewSourceStagingObjectName(owner, file.digest);
      const record = await db.transaction(async (tx) => {
        const current = await readStudioReviewSourceRecord(tx, owner, owner.operation);
        if (current?.state !== "staged" || current.digest !== file.digest ||
          current.bytes !== file.bytes || current.mediaType !== file.mediaType) return null;
        const fence = await tx.get<unknown>(studioReviewSourceFencePath(owner, owner.operation, current.staged));
        return fence === null ? current : null;
      });
      if (record === null) return null;
      const metadata = await driver.stat(bucket, name);
      if (!storedMetadataMatches(metadata, file) || metadata!.generation !== record.staged ||
        !(await verifyNamedGeneration(driver, bucket, name, file, record.staged))) return null;
      return { generation: record.staged, bytes: file.bytes, mediaType: file.mediaType, slot: "source" };
    },
    async sourceMetadata(name) {
      if (!parseStudioReviewSourceStagingName(name)) throw new StateConflict("invalid review source name");
      return driver.stat(bucket, name);
    },
    async remove(name, generation, expectedEpoch = null) {
      const sourceName = parseStudioReviewSourceStagingName(name);
      if (sourceName !== null) {
        if (!Number.isSafeInteger(generation) || generation < 1) throw new StateConflict("invalid review staging removal");
        const allowed = async (tx: StateTransaction) => {
          const [record, rawFence, work] = await Promise.all([
            readStudioReviewSourceRecord(tx, sourceName, sourceName.recordId),
            tx.get<unknown>(studioReviewSourceFencePath(sourceName, sourceName.recordId, generation)),
            readStudioWorkFence(tx, sourceName),
          ]);
          if (work.state !== "active" || work.epoch !== expectedEpoch) return false;
          if (!record || record.digest !== sourceName.digest || (record.state === "staged" && record.staged === generation) ||
            typeof rawFence !== "object" || rawFence === null || Array.isArray(rawFence)) return false;
          const fence = rawFence as Record<string, unknown>;
          return fence.generation === generation && Number.isSafeInteger(fence.atMs) && (fence.atMs as number) >= 0;
        };
        if (!driver.guardedDelete) throw new StudioMediaRefused("storage_unavailable", { phase: "driver_delete_missing" });
        const send = await permit({ ...sourceName, workEpoch: expectedEpoch }, { operation: "remove-source", name, generation }, async (tx) => {
          if (!(await allowed(tx))) throw new StateConflict("review source removal is not fenced");
        });
        const deleted = await driver.guardedDelete(bucket, name, { precondition: { ifGenerationMatch: generation } }, send);
        return deleted ? "deleted" : "gone";
      }
      const parsed = parseStudioReviewStagingName(name);
      if (!parsed || !Number.isSafeInteger(generation) || generation < 1) throw new StateConflict("invalid review staging removal");
      const allowed = async (tx: StateTransaction) => {
        const path = `${hostedProductionPath(parsed.accountId, parsed.productionId)}/reviewMedia/${parsed.recordId}/claim/current`;
        const [raw, work] = await Promise.all([tx.get<unknown>(path), readStudioWorkFence(tx, parsed)]);
        if (work.state !== "active" || work.epoch !== expectedEpoch) return false;
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
        const claim = raw as Record<string, unknown>;
        if (claim.schemaVersion !== 1 || !Number.isSafeInteger(claim.generation) || (claim.generation as number) < 1) return false;
        if ((claim.generation as number) > parsed.generation) return true;
        if (claim.generation !== parsed.generation || claim.committed !== undefined ||
          typeof claim.reclaimed !== "object" || claim.reclaimed === null || Array.isArray(claim.reclaimed)) return false;
        const fence = claim.reclaimed as Record<string, unknown>;
        return fence.generation === parsed.generation && Number.isSafeInteger(fence.atMs) && (fence.atMs as number) >= 0;
      };
      if (!driver.guardedDelete) throw new StudioMediaRefused("storage_unavailable", { phase: "driver_delete_missing" });
      const send = await permit({ ...parsed, workEpoch: expectedEpoch }, { operation: "remove-output", name, generation }, async (tx) => {
        if (!(await allowed(tx))) throw new StateConflict("review staging removal is not fenced");
      });
      const deleted = await driver.guardedDelete(bucket, name, { precondition: { ifGenerationMatch: generation } }, send);
      heldFiles.delete(name);
      return deleted ? "deleted" : "gone";
    },
    async stored(file) {
      if (!validStagedFile(file)) return false;
      const metadata = await driver.stat(bucket, objectPath(file.digest));
      if (!storedMetadataMatches(metadata, file)) return false;
      return base.adoptExisting(file.digest as ArtifactDigest, file.mediaType);
    },
    async storedMetadata(digest) {
      if (!DIGEST.test(digest)) throw new StateConflict("invalid media digest");
      return driver.stat(bucket, objectPath(digest));
    },
    async source(owner, file) {
      if (!validStagedFile(file)) return null;
      const name = studioReviewStagingObjectName(owner, file.digest);
      const metadata = await driver.stat(bucket, name);
      if (!metadata || !(await verifyNamedGeneration(driver, bucket, name, file, metadata.generation))) return null;
      return { generation: metadata.generation, bytes: file.bytes, mediaType: file.mediaType };
    },
    async promote(owner, digest, source, recovery, prepared = null, guard) {
      const file: StudioStagedReviewFile = { digest, bytes: source.bytes, mediaType: source.mediaType };
      if ((input.cache !== undefined && source.slot !== "source") ||
        (source.slot !== undefined && source.slot !== "source") || !owner.staging ||
        !validStagedFile(file) || !Number.isSafeInteger(source.generation) || source.generation < 1) return null;
      const name = source.slot === "source"
        ? studioReviewSourceStagingObjectName(owner, digest) : studioReviewStagingObjectName(owner, digest);
      const guardFailure: { value: { readonly error: unknown } | null } = { value: null };
      const authorized = async (tx: StateTransaction) => {
        if (guard) {
          try { await guard(tx); }
          catch (error) { guardFailure.value = { error }; throw error; }
        }
        const path = `${hostedProductionPath(owner.accountId, owner.productionId)}/reviewMedia/${owner.staging!.recordId}/claim/current`;
        const [raw, fence] = await Promise.all([tx.get<unknown>(path), readStudioWorkFence(tx, owner)]);
        const epoch = owner.workEpoch ?? null;
        if (fence.state !== "active" || fence.epoch !== epoch) return false;
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
        const claim = raw as Record<string, unknown>;
        if (claim.schemaVersion !== 1 || claim.generation !== owner.staging!.generation ||
          typeof claim.committed !== "object" || claim.committed === null || Array.isArray(claim.committed)) return false;
        const committed = claim.committed as Record<string, unknown>;
        if (committed.format === "studio-review-commit-v2") {
          const ref = reviewMediaFilesRefSchema.safeParse(committed.files), outputRef = reviewMediaOutputsRefSchema.safeParse(committed.outputs);
          if (!ref.success || !outputRef.success || !prepared) return false;
          const outputs = reviewMediaOutputsSchema.safeParse(prepared.values.outputs);
          if (!outputs.success) return false;
          const refs = { outputs: outputRef.data, files: ref.data, ...(outputs.data.items ? { items: outputs.data.items } : {}) };
          await verifyPreparedJsonValues(tx, { kind: "production", accountId: owner.accountId, productionId: owner.productionId }, prepared, refs);
          const parsed = reviewMediaStagedFilesSchema.safeParse(prepared.values.files);
          if (!parsed.success || !parsed.data.some((entry) => entry.digest === digest && entry.generation === source.generation && entry.bytes === source.bytes && entry.mediaType === source.mediaType)) return false;
          const record = await tx.get<unknown>(`${hostedProductionPath(owner.accountId, owner.productionId)}/reviewMedia/${owner.operation}`);
          if (typeof record !== "object" || record === null || Array.isArray(record) ||
            !("sourceDigest" in record) || typeof record.sourceDigest !== "string" ||
            (record.sourceDigest === digest) !== (source.slot === "source")) return false;
        } else {
          if (prepared !== null || typeof committed.sources !== "object" || committed.sources === null || Array.isArray(committed.sources)) return false;
          const saved = (committed.sources as Record<string, unknown>)[digest];
          if (typeof saved !== "object" || saved === null || Array.isArray(saved)) return false;
          const entry = saved as Record<string, unknown>;
          if (entry.generation !== source.generation || entry.bytes !== source.bytes ||
            entry.mediaType !== source.mediaType || entry.slot !== source.slot) return false;
        }
        if (source.slot !== "source") return true;
        const [record, sourceFence, rawState] = await Promise.all([
          readStudioReviewSourceRecord(tx, owner, owner.operation),
          tx.get<unknown>(studioReviewSourceFencePath(owner, owner.operation, source.generation)),
          tx.get<unknown>(`${hostedProductionPath(owner.accountId, owner.productionId)}/reviewMedia/${owner.operation}/state/current`),
        ]);
        if (claim.reclaimed !== undefined || typeof rawState !== "object" || rawState === null || Array.isArray(rawState)) return false;
        const state = rawState as Record<string, unknown>;
        return state.schemaVersion === 1 && state.state === "running" && typeof state.runner === "string" && state.runner.length > 0 &&
          Number.isSafeInteger(state.attempt) && (state.attempt as number) > 0 && sourceFence === null &&
          record?.state === "staged" && record.staged === source.generation && record.digest === digest &&
          record.bytes === source.bytes && record.mediaType === source.mediaType;
      };
      if (!(await db.transaction(authorized))) return null;
      let temporary: string | null = null;
      try {
        let available = await staging.stored(file);
        if (!available && await driver.stat(bucket, objectPath(digest)) !== null) {
          available = await staging.stored(file);
          if (!available) return null;
        }
        if (!available) {
          // The job-private held inode has one writer and is not reopened for writing.
          let local = recovery ? undefined : heldFiles.get(name);
          if (local !== undefined) {
            try {
              const hashed = await hashLocalFile(local);
              if (hashed.digest !== digest || hashed.bytes !== source.bytes) local = undefined;
            } catch { local = undefined; }
          }
          if (local === undefined) {
            temporary = join(tmpdir(), `studio-review-recovery-${randomUUID()}.media`);
            const destination = await open(temporary, "wx");
            let ok = true;
            const hash = createHash("sha256");
            try {
              for (let offset = 0; offset < source.bytes; offset += VERIFY_CHUNK_BYTES) {
                const end = Math.min(source.bytes, offset + VERIFY_CHUNK_BYTES) - 1;
                const chunk = await driver.downloadRange(bucket, name, { start: offset, end }, source.generation);
                if (chunk === null || chunk.byteLength !== end - offset + 1) { ok = false; break; }
                hash.update(chunk);
                let written = 0;
                while (written < chunk.byteLength) {
                  const part = await destination.write(chunk, written, chunk.byteLength - written, offset + written);
                  if (part.bytesWritten < 1) throw new Error("review recovery write failed");
                  written += part.bytesWritten;
                }
              }
            } finally {
              await destination.close();
            }
            if (!ok || `sha256:${hash.digest("hex")}` !== digest) {
              available = await staging.stored(file);
              if (!available) return null;
            } else local = temporary;
          }
          if (!available) {
            if (!driver.guardedUploadFile) return null;
            const send = await permit(owner, { operation: "promote", recordId: owner.operation, claimGeneration: owner.staging.generation, digest, sourceGeneration: source.generation, slot: source.slot ?? null }, async (tx) => {
              if (!(await authorized(tx))) throw new StateConflict("review promotion authority lost");
            });
            try {
              await driver.guardedUploadFile(bucket, objectPath(digest), local!, {
                contentType: source.mediaType, metadata: { digest, mediaType: source.mediaType, bytes: String(source.bytes) },
                precondition: { ifGenerationMatch: 0 },
              }, send);
            } catch (error) {
              if (!(error instanceof GcsPreconditionError)) throw error;
            }
            available = await staging.stored(file);
          }
        }
        if (!available) return null;
        const metadata = await driver.stat(bucket, objectPath(digest));
        if (!storedMetadataMatches(metadata, file) ||
          !(await verifyNamedGeneration(driver, bucket, objectPath(digest), file, metadata!.generation))) return null;
        return { storeGeneration: metadata!.generation, bytes: source.bytes, mediaType: source.mediaType, verifiedAtMs: Date.now() };
      } catch {
        if (guardFailure.value !== null) throw guardFailure.value.error;
        return null;
      } finally {
        if (temporary !== null) await rm(temporary, { force: true });
      }
    },
  };
  const exposedStaging: StudioReviewStagingStore = {
    ...(staging.list === undefined ? {} : { list: (after: string | null, limit: number) => tracked(() => staging.list!(after, limit)) }),
    remove: (name, generation, expectedEpoch) => tracked(() => staging.remove(name, generation, expectedEpoch)),
    stored: (file) => tracked(() => staging.stored(file)),
    storedMetadata: (digest) => tracked(() => staging.storedMetadata(digest)),
    source: (owner, file) => tracked(() => staging.source(owner, file)),
    stageSource: (owner, bytes, mediaType, guard, attemptToken) => tracked(() => ownedCall(() => staging.stageSource!(owner, bytes, mediaType, guard, attemptToken))),
    commitSource: (owner, slot, guard) => tracked(() => ownedCall(() => staging.commitSource!(owner, slot, guard))),
    readSource: (owner, slot) => tracked(() => ownedCall(() => staging.readSource!(owner, slot))),
    sourceSlot: (owner, file) => tracked(() => ownedCall(() => staging.sourceSlot!(owner, file))),
    sourceMetadata: (name) => tracked(() => ownedCall(() => staging.sourceMetadata!(name))),
    promote: (owner, digest, source, recovery, prepared, guard) => tracked(() => staging.promote(owner, digest, source, recovery, prepared, guard)),
  };

  function stagedArtifactStore(owner: StudioMediaOwner, guard: StudioMediaWriteGuard, reviewSend?: StudioReviewSend): ArtifactStore {
    const checked: ArtifactStore = {
      async put(source, mediaType) {
        if (driver.list === undefined) throw new StudioMediaRefused("storage_unavailable", { phase: "driver_list_missing" });
        if (input.cache !== undefined) throw new StudioMediaRefused("storage_unavailable", { phase: "cached_store_staging" });
        const sourceIsFile = typeof source === "string" && existsSync(source);
        const expected = sourceIsFile ? (await statFile(source as string)).size
          : typeof source === "string" ? Buffer.byteLength(source) : source.byteLength;
        if (expected < 1 || expected > STUDIO_MEDIA_MAX_BYTES) throw new StudioMediaInputError("Media size is outside the allowed bounds");
        const local = join(tmpdir(), `studio-review-stage-${randomUUID()}.media`);
        try {
          // Each job-private source inode is written once by this process and never reopened for writing.
          if (sourceIsFile) {
            try { await link(source as string, local); }
            catch (error) {
              if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "EXDEV") throw error;
              await copyFile(source as string, local, constants.COPYFILE_EXCL);
            }
          } else await writeFile(local, source, { flag: "wx" });
          const hashed = await hashLocalFile(local);
          if (hashed.bytes !== expected) throw new StudioMediaInputError("Media size changed during staging");
          let durationSeconds: number | null = null;
          if (/^(audio|video)\//i.test(mediaType)) {
            if (!reviewSend?.workSignal) throw new StudioMediaRefused("storage_unavailable", { phase: "review_send_missing" });
            const workSignal = reviewSend.workSignal;
            const skew = permitRuntime.maxClockSkewMs;
            const probePermit = await armStudioSendPermit(permitRuntime, owner, {
              kind: "decoder", expectedEpoch: reviewSend.epoch, ttlMs: MEDIA_PROBE_TIMEOUT_MS + 60_000 + 2 * skew, guard,
              subject: { operation: "probe", recordId: reviewSend.recordId, runner: reviewSend.runner, attempt: reviewSend.attempt, generation: reviewSend.generation, epoch: reviewSend.epoch, digest: hashed.digest },
            });
            const boundary: GcsSendBoundary = {
              async authorize() { workSignal.throwIfAborted(); await probePermit.authorize(); workSignal.throwIfAborted(); },
              signal() { return AbortSignal.any([workSignal, probePermit.signal()]); },
              complete() { return probePermit.complete(); },
              workSignal,
            };
            try {
              workSignal.throwIfAborted();
              durationSeconds = (await input.probe({ path: local }, mediaType, boundary)).durationSeconds;
              workSignal.throwIfAborted();
            }
            catch (error) {
              if (error instanceof StateConflict && error.message === "send permits full") throw error;
              throw new StudioMediaRefused();
            }
            if (typeof durationSeconds !== "number" || !Number.isFinite(durationSeconds) || durationSeconds <= 0) throw new StudioMediaRefused();
          }
          const file: StudioStagedReviewFile = { digest: hashed.digest, bytes: hashed.bytes, mediaType };
          const name = studioReviewStagingObjectName(owner, hashed.digest);
          const heldDir = join(base.localCacheDir, ".review-held");
          await mkdir(heldDir, { recursive: true });
          const held = join(heldDir, createHash("sha256").update(name).digest("hex"));
          let existing = false;
          try { await link(local, held); }
          catch (error) {
            if (typeof error !== "object" || error === null || !("code" in error)) throw error;
            if (error.code === "EXDEV") {
              try { await copyFile(local, held, constants.COPYFILE_EXCL); }
              catch (copyError) {
                if (typeof copyError !== "object" || copyError === null || !("code" in copyError) || copyError.code !== "EEXIST") throw copyError;
                existing = true;
              }
            } else if (error.code === "EEXIST") existing = true;
            else throw error;
          }
          if (existing) {
            const previous = await hashLocalFile(held);
            if (previous.digest !== hashed.digest || previous.bytes !== hashed.bytes) throw new StateConflict("review holding file conflict");
          }
          heldFiles.set(name, held);
          await db.transaction(async (tx) => { await guard(tx); });
          if (!(await staging.stored(file))) {
            if (!driver.guardedUploadFile) throw new StudioMediaRefused("storage_unavailable", { phase: "driver_upload_missing" });
            const send = await permit(owner, { operation: "stage-output", recordId: owner.operation, claimGeneration: owner.staging?.generation, digest: file.digest }, guard);
            try {
              await driver.guardedUploadFile(bucket, name, held, {
                contentType: mediaType, metadata: { digest: file.digest, mediaType, bytes: String(file.bytes) },
                precondition: { ifGenerationMatch: 0 },
              }, reviewSend?.workSignal ? { authorize: send.authorize, signal: () => AbortSignal.any([send.signal(), reviewSend.workSignal!]), complete: send.complete } : send);
            } catch (error) {
              if (!(error instanceof GcsPreconditionError) && await driver.stat(bucket, name) === null) throw error;
            }
            const metadata = await driver.stat(bucket, name);
            if (!storedMetadataMatches(metadata, file) || !(await verifyNamedGeneration(driver, bucket, name, file, metadata!.generation))) {
              throw new StudioMediaRefused("storage_unavailable", { phase: "stage_verify_failed" });
            }
          }
          const recordPath = hostedArtifactPath(owner.accountId, file.digest);
          await db.transaction(async (tx) => {
            const current = await tx.get<OwnedMedia>(recordPath);
            await guard(tx);
            if (current) {
              const withDuration = { ...current, durationSeconds: current.durationSeconds === undefined ? durationSeconds : current.durationSeconds };
              if (!validOwnedMedia(withDuration, file.digest) || current.bytes !== file.bytes ||
                current.mediaType !== mediaType || withDuration.durationSeconds !== durationSeconds) throw new StateConflict("media information conflict");
              if (current.durationSeconds === undefined) tx.set(recordPath, withDuration);
            } else {
              tx.create(recordPath, { digest: file.digest, bytes: file.bytes, mediaType, verifiedAtMs: Date.now(), durationSeconds } satisfies OwnedMedia);
            }
          });
          return { digest: hashed.digest, bytes: file.bytes, mediaType, path: held };
        } finally {
          await rm(local, { force: true });
        }
      },
      get: (digest) => storageCall(() => base.get(digest)),
      async verify(digest) {
        const record = await db.get<OwnedMedia>(hostedArtifactPath(owner.accountId, digest));
        if (!validOwnedMedia(record, digest)) return false;
        const file = { digest, bytes: record.bytes, mediaType: record.mediaType };
        return await staging.stored(file) || await staging.source(owner, file) !== null;
      },
    };
    const owned = createOwnedArtifactStore({ accountId: owner.accountId, source: { productionId: owner.productionId, unitId: owner.unitId, operation: owner.operation }, state: db, store: checked, guard });
    return {
      put: (source, mediaType) => ownedCall(() => owned.put(source, mediaType)),
      get: (digest) => ownedCall(() => owned.get(digest)),
      verify: (digest) => ownedCall(async () => {
        const allowed = await db.transaction(async (tx) => {
          const record = await tx.get<OwnedMedia>(hostedArtifactPath(owner.accountId, digest));
          const granted = await hasArtifactProductionGrant(tx, owner.accountId, digest, owner.productionId);
          return validOwnedMedia(record, digest) && granted;
        });
        return allowed && await checked.verify(digest);
      }),
    };
  }

  function checkedMediaStore(accountId: string, guard?: StudioMediaWriteGuard, options?: { readonly files?: "cache" | "publish" }): ArtifactStore {
    return {
      async put(source, mediaType) {
        const timed = /^(audio|video)\//i.test(mediaType);
        const sourceIsFile = typeof source === "string" && existsSync(source);
        const size = sourceIsFile ? (await statFile(source as string)).size
          : typeof source === "string" ? Buffer.byteLength(source) : source.byteLength;
        if (size < 1 || size > STUDIO_MEDIA_MAX_BYTES) throw new StudioMediaInputError("Media size is outside the allowed bounds");
        const persist = () => sourceIsFile && options?.files === "publish"
          ? base.publishFile(source as string, mediaType) : base.put(source, mediaType);
        let durationSeconds: number | null = null;
        let artifact: StoredArtifact;
        if (timed) {
          const scratch = sourceIsFile ? null : join(tmpdir(), `studio-probe-${randomUUID()}.media`);
          const probePath = scratch ?? (source as string);
          try {
            if (scratch !== null) await writeFile(scratch, source, { flag: "wx" });
            if ((await statFile(probePath)).size !== size) throw new StudioMediaInputError("Media size changed during staging");
            try {
              durationSeconds = (await input.probe({ path: probePath }, mediaType)).durationSeconds;
            } catch {
              throw new StudioMediaRefused();
            }
            if (typeof durationSeconds !== "number" || !Number.isFinite(durationSeconds) || durationSeconds <= 0) throw new StudioMediaRefused();
            if ((await statFile(probePath)).size !== size) throw new StudioMediaInputError("Media size changed during probing");
            artifact = await storageCall(persist, "persist");
          } finally {
            if (scratch !== null) await rm(scratch, { force: true });
          }
        } else {
          artifact = await storageCall(persist, "persist");
        }
        if (artifact.bytes !== size || artifact.bytes > STUDIO_MEDIA_MAX_BYTES) throw new StudioMediaInputError("Media size changed during storage");
        if (!(await storageCall(() => base.verify(artifact.digest), "verify_call"))) throw new StudioMediaRefused("storage_unavailable", { phase: "verify_failed" });
        const recordPath = hostedArtifactPath(accountId, artifact.digest);
        await db.transaction(async (tx) => {
          const current = await tx.get<OwnedMedia>(recordPath);
          if (guard) await guard(tx);
          if (current) {
            const withDuration = { ...current, durationSeconds: current.durationSeconds === undefined ? durationSeconds : current.durationSeconds };
            if (!validOwnedMedia(withDuration, artifact.digest) || current.bytes !== artifact.bytes ||
              current.mediaType !== mediaType || withDuration.durationSeconds !== durationSeconds) throw new StateConflict("media information conflict");
            if (current.durationSeconds === undefined) tx.set(recordPath, withDuration);
          } else {
            tx.create(recordPath, { digest: artifact.digest, bytes: artifact.bytes, mediaType, verifiedAtMs: Date.now(), durationSeconds } satisfies OwnedMedia);
          }
        });
        return artifact;
      },
      get: (digest: ArtifactDigest) => storageCall(() => base.get(digest)),
      verify: (digest: ArtifactDigest) => storageCall(() => base.verify(digest)),
    };
  }

  function artifactStore(owner: StudioMediaOwner, guard?: StudioMediaWriteGuard, options?: { readonly files?: "cache" | "publish"; readonly reviewSend?: StudioReviewSend }): ArtifactStore {
    if (owner.staging !== undefined) {
      if (guard === undefined) throw new StateConflict("review staging requires a claim guard");
      return stagedArtifactStore(owner, guard, options?.reviewSend);
    }
    const checked = checkedMediaStore(owner.accountId, guard, options);
    const owned = createOwnedArtifactStore({ accountId: owner.accountId, source: { productionId: owner.productionId, unitId: owner.unitId, operation: owner.operation }, state: db, store: checked, ...(guard ? { guard } : {}) });
    return {
      put: (source, mediaType) => ownedCall(() => owned.put(source, mediaType)),
      get: (digest) => ownedCall(() => owned.get(digest)),
      verify: (digest) => ownedCall(() => owned.verify(digest)),
    };
  }

  async function stat(address: StudioAddress, digest: string): Promise<StudioStoredMedia | null> {
    return storageCall(() => db.transaction((tx) => studioGrantedMediaFrom(tx, address, digest, true)));
  }

  async function statLayer(accountId: string, layer: StudioLayer, digest: string): Promise<StudioStoredMedia | null> {
    return storageCall(() => db.transaction((tx) => studioLayerMediaFrom(tx, accountId, layer, digest)));
  }

  /** A board object is uploaded only under a send permit for its work epoch, so a Pause cannot commit between the check and the write. */
  async function fencedObjectWrite(owner: StudioMediaOwner, bytes: Uint8Array, mediaType: string, guard: StudioMediaWriteGuard, epoch: string | null): Promise<void> {
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    const name = objectPath(digest);
    if (await storageCall(() => driver.stat(bucket, name)) !== null) return;
    if (!driver.guardedUpload) throw new StudioMediaRefused("storage_unavailable", { phase: "driver_upload_missing" });
    const send = await permit({ ...owner, workEpoch: epoch }, { operation: "object", digest, bytes: bytes.byteLength, mediaType }, guard, "board");
    try {
      await driver.guardedUpload(bucket, name, bytes, {
        contentType: mediaType, metadata: { digest, mediaType, bytes: String(bytes.byteLength) }, precondition: { ifGenerationMatch: 0 },
      }, send);
    } catch (error) {
      if (!(error instanceof GcsPreconditionError) && await driver.stat(bucket, name) === null) throw error;
    }
  }

  async function verifyObject(digest: string, record: StudioStoredMedia, signal?: AbortSignal): Promise<
    | { readonly kind: "matched"; readonly generation: number }
    | { readonly kind: "mismatch" }
    | { readonly kind: "unavailable"; readonly reason: "object_missing" | "unreadable" }
  > {
    if (signal?.aborted) return { kind: "unavailable", reason: "unreadable" };
    const object = await untilAborted(storageCall(() => driver.stat(bucket, objectPath(digest))), signal);
    if (object === ABORTED || signal?.aborted) return { kind: "unavailable", reason: "unreadable" };
    if (!object || object.size !== record.bytes || !Number.isSafeInteger(object.generation) || object.generation < 1) {
      forgetVerifiedObject(driver, bucket, digest);
      return { kind: "unavailable", reason: "object_missing" };
    }
    forgetVerifiedObject(driver, bucket, digest, object.generation);
    const result = await storageCall(() => verifyGeneration(driver, bucket, digest, record.bytes, object.generation, signal));
    if (signal?.aborted || result === "unreadable") return { kind: "unavailable", reason: "unreadable" };
    return result === "mismatch" ? { kind: "mismatch" } : { kind: "matched", generation: object.generation };
  }

  async function putLayer(owner: StudioLayerMediaOwner, bytes: Uint8Array, mediaType: string): Promise<StudioStoredMedia> {
    if (!studioLayerSchema.safeParse(owner.layer).success || typeof owner.requestId !== "string" ||
      !owner.requestId.trim() || Buffer.byteLength(owner.requestId, "utf8") > 500) throw new StateConflict("invalid layer media owner");
    if (!(bytes instanceof Uint8Array) || typeof mediaType !== "string" || !mediaType.trim() ||
      Buffer.byteLength(mediaType, "utf8") > 500) throw new StudioMediaInputError("Invalid layer media");
    const projects = await readStudioProjects(db, owner.accountId);
    try { studioProjectChain(projects, owner.layer.projectId); } catch { throw new StateConflict("layer not found"); }
    const stored = await ownedCall(() => checkedMediaStore(owner.accountId).put(bytes, mediaType));
    await db.transaction(async (tx) => {
      const path = hostedArtifactPath(owner.accountId, stored.digest);
      const grantPath = hostedArtifactLayerGrantPath(owner.accountId, stored.digest, owner.layer);
      const sourcePath = hostedArtifactLayerSourceGrantPath(owner.accountId, stored.digest, owner.layer, owner.requestId);
      const record = await tx.get<OwnedMedia>(path);
      const grant = await tx.get<ArtifactLayerGrant>(grantPath);
      const source = await tx.get<ArtifactLayerSourceGrant>(sourcePath);
      const currentProjects = await readStudioProjects(tx, owner.accountId);
      try { studioProjectChain(currentProjects, owner.layer.projectId); } catch { throw new StateConflict("layer not found"); }
      if (!validOwnedMedia(record, stored.digest) || record.productionId !== undefined ||
        record.bytes !== stored.bytes || record.mediaType !== stored.mediaType) throw new StateConflict("media information conflict");
      if (grant && (grant.digest !== stored.digest || grant.layer?.kind !== owner.layer.kind || grant.layer.projectId !== owner.layer.projectId)) throw new StateConflict("media layer grant conflict");
      if (source && (source.digest !== stored.digest || source.layer?.kind !== owner.layer.kind ||
        source.layer.projectId !== owner.layer.projectId || source.requestId !== owner.requestId)) throw new StateConflict("media layer source conflict");
      if (!grant) tx.create(grantPath, { digest: stored.digest, layer: owner.layer } satisfies ArtifactLayerGrant);
      if (!source) tx.create(sourcePath, { digest: stored.digest, layer: owner.layer, requestId: owner.requestId } satisfies ArtifactLayerSourceGrant);
    });
    const media = await statLayer(owner.accountId, owner.layer, stored.digest);
    if (!media) throw new StudioMediaRefused("storage_unavailable", { phase: "layer_missing" });
    return media;
  }

  async function readAuthorizedRange(read: () => Promise<StudioStoredMedia | null>, digest: string,
    range: { readonly start: number; readonly end: number }, signal?: AbortSignal): Promise<Uint8Array | null> {
    if (signal?.aborted || !Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) || range.start < 0 || range.end < range.start) return null;
    const record = await untilAborted(read(), signal);
    if (record === ABORTED || !record || range.start >= record.bytes) return null;
    const object = await verifyObject(digest, record, signal);
    if (object.kind !== "matched" || signal?.aborted) return null;
    const key = verificationKey(driver, bucket, digest, object.generation);
    const end = Math.min(range.end, record.bytes - 1);
    const bytes = await untilAborted(storageCall(() => driver.downloadRange(bucket, objectPath(digest), { start: range.start, end }, object.generation, signal)), signal);
    if (bytes === ABORTED || signal?.aborted) return null;
    if (bytes === null || bytes.byteLength !== end - range.start + 1) {
      verified.delete(key);
      return null;
    }
    const current = await untilAborted(read(), signal);
    if (current === ABORTED || current === null || current.bytes !== record.bytes || current.mediaType !== record.mediaType) return null;
    return bytes;
  }

  return {
    artifactStore(owner, guard, options) {
      if (disposed) throw new StudioMediaRefused("storage_unavailable", { phase: "store_disposed" });
      const inner = artifactStore(owner, guard, options);
      return {
        put: (source, mediaType) => tracked(() => inner.put(source, mediaType)),
        get: (digest) => tracked(async () => {
          if (!(await studioAudioDigestConsent(db, owner, digest, input.clock)).covered) return null;
          const file = await inner.get(digest);
          return file !== null && (await studioAudioDigestConsent(db, owner, digest, input.clock)).covered ? file : null;
        }),
        verify: (digest) => tracked(() => inner.verify(digest)),
      };
    },
    staging: exposedStaging,
    reserveCapacity: (bytes, untilMs) => tracked(() => base.reserveCapacity(bytes, untilMs)),
    dispose() {
      if (disposing !== null) return disposing;
      disposed = true;
      disposing = (async () => {
        if (active > 0) {
          const wait = Promise.withResolvers<void>();
          drained = wait.resolve;
          await wait.promise;
        }
        heldFiles.clear();
        await base.dispose();
      })();
      return disposing;
    },
    put: (owner, bytes, mediaType, guard, reviewSend, fenceEpoch) => tracked(async () => {
      if (fenceEpoch !== undefined && guard) await fencedObjectWrite(owner, bytes, mediaType, guard, fenceEpoch);
      const stored = await artifactStore(owner, guard, reviewSend === undefined ? undefined : { reviewSend }).put(bytes, mediaType);
      const media = await stat(owner, stored.digest);
      if (!media) throw new StudioMediaRefused("storage_unavailable", { phase: "readback_missing" });
      return media;
    }),
    putLayer: (owner, bytes, mediaType) => tracked(() => putLayer(owner, bytes, mediaType)),
    statLayer: (accountId, layer, digest) => tracked(() => statLayer(accountId, layer, digest)),
    readRangeLayer: (accountId, layer, digest, range, signal) => tracked(() =>
      readAuthorizedRange(() => statLayer(accountId, layer, digest), digest, range, signal)),
    stat: (address, digest) => tracked(() => stat(address, digest)),
    checkIntegrity: (address, digest, signal) => tracked(async (): Promise<StudioMediaIntegrity> => {
      if (signal?.aborted) return { kind: "unavailable", reason: "unreadable" };
      const record = await untilAborted(stat(address, digest), signal);
      if (record === ABORTED || signal?.aborted) return { kind: "unavailable", reason: "unreadable" };
      if (!record) return { kind: "unavailable", reason: "not_granted" };
      const result = await verifyObject(digest, record, signal);
      if (result.kind === "unavailable") return result;
      return { kind: result.kind, bytes: record.bytes, mediaType: record.mediaType };
    }),
    readRange: (address, digest, range, signal) => tracked(() =>
      readAuthorizedRange(async () => {
        const record = await stat(address, digest);
        return record !== null && (await studioAudioDigestConsent(db, address, digest, input.clock)).covered ? record : null;
      }, digest, range, signal)),
  };
}

export function studioMediaUrl(productionId: string, stageId: StageId, digest: string): string {
  if (!DIGEST.test(digest)) throw new Error("Invalid media digest");
  return `/api/studio/productions/${encodeURIComponent(productionId)}/stages/${encodeURIComponent(stageId)}/media/${digest.slice(7)}`;
}

export function studioMediaRef(input: { readonly productionId: string; readonly stageId: StageId; readonly artifactId: string; readonly revision: number; readonly digest: string; readonly kind: StudioMediaRef["kind"] }): StudioMediaRef {
  return { artifactId: input.artifactId, revision: input.revision, digest: input.digest, kind: input.kind, url: studioMediaUrl(input.productionId, input.stageId, input.digest) };
}
