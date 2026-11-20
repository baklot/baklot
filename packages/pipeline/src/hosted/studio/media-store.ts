import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, existsSync } from "node:fs";
import { copyFile, link, mkdir, open, rm, stat as statFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArtifactDigest } from "../../../../core/src/domain.ts";
import { GcsPreconditionError, type GcsObjectMetadata, type GcsStorageDriver } from "../../../../core/src/gcs-driver.ts";
import { GcsArtifactStore } from "../../../../core/src/gcs-store.ts";
import type { ArtifactStore, StoredArtifact } from "../../../../core/src/ports.ts";
import { hasArtifactLayerGrant, hasArtifactProductionGrant, hostedArtifactLayerGrantPath, hostedArtifactLayerSourceGrantPath, hostedArtifactPath, type ArtifactLayerGrant, type ArtifactLayerSourceGrant } from "../artifact-grants.ts";
import { createOwnedArtifactStore, type OwnedArtifact } from "../artifact-registry-v2.ts";
import { hostedProductionPath, StateConflict, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { verifyPreparedJsonValues } from "../state-prepared-values.ts";
import { reviewMediaFilesRefSchema, reviewMediaOutputsRefSchema, reviewMediaOutputsSchema, reviewMediaStagedFilesSchema } from "../../../../core/src/studio/review-media.ts";
import { studioLayerSchema, type StudioLayer } from "../../../../core/src/studio/shared-freeze.ts";
import type { StudioAddress } from "./controller-core.ts";
import { readStudioPlacement, readStudioProjects } from "./projects.ts";
import { studioProjectChain } from "../../../../core/src/studio/projects.ts";
import type { StageId, StudioMediaRef } from "./stage-view.ts";
import type { StudioLayerMediaOwner, StudioMediaOwner, StudioMediaStore, StudioMediaWriteGuard, StudioReviewStagingStore, StudioStagedReviewFile, StudioStoredMedia } from "./media-ports.ts";

export const STUDIO_MEDIA_PREFIX = "store-v2";
export const STUDIO_MEDIA_TYPES = ["video/mp4", "audio/mp4", "audio/mpeg", "audio/wav", "image/png", "image/jpeg", "image/webp", "application/json"] as const;
export const STUDIO_MEDIA_MAX_BYTES = 2 * 1024 * 1024 * 1024;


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

/** The isolated decoder measures the exact bytes before they are stored. */
export type StudioMediaProbe = (source: { path: string }, mediaType: string) => Promise<{ durationSeconds: number }>;

export class StudioMediaRefused extends Error {
  readonly code: "duration_unavailable" | "storage_unavailable";
  constructor(code: "duration_unavailable" | "storage_unavailable" = "duration_unavailable") {
    super(code);
    this.code = code;
    this.name = "StudioMediaRefused";
  }
}

class StudioMediaInputError extends Error { }
type OwnedMedia = OwnedArtifact & { readonly durationSeconds?: number | null; readonly productionId?: unknown };
const DIGEST = /^sha256:[a-f0-9]{64}$/;

const VERIFIED_LIMIT = 64;
const VERIFY_CHUNK_BYTES = 1024 * 1024;
const driverIds = new WeakMap<GcsStorageDriver, number>();
const verified = new Map<string, true>();
interface GenerationVerification {
  readonly controller: AbortController;
  users: number;
  promise: Promise<boolean>;
}
const verifying = new Map<string, GenerationVerification>();
const ABORTED = Symbol("media-request-aborted");
let nextDriverId = 0;

async function storageCall<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof StudioMediaRefused) throw error;
    throw new StudioMediaRefused("storage_unavailable");
  }
}

async function ownedCall<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof StudioMediaRefused || error instanceof StudioMediaInputError || error instanceof StateConflict) throw error;
    throw new StudioMediaRefused("storage_unavailable");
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

function forgetVerifiedObject(driver: GcsStorageDriver, bucket: string, digest: string): void {
  const id = driverIds.get(driver);
  if (id === undefined) return;
  const prefix = `${JSON.stringify([id, bucket, digest]).slice(0, -1)},`;
  for (const key of verified.keys()) if (key.startsWith(prefix)) verified.delete(key);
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
export async function studioGrantedMediaFrom(tx: StateTransaction, address: StudioAddress, digest: string, allowLayer: boolean): Promise<StudioStoredMedia | null> {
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
async function verifyGeneration(driver: GcsStorageDriver, bucket: string, digest: string, bytes: number, generation: number, signal?: AbortSignal): Promise<boolean> {
  const key = verificationKey(driver, bucket, digest, generation);
  while (!signal?.aborted) {
    if (verified.has(key)) {
      verified.delete(key);
      verified.set(key, true);
      return true;
    }
    let flight = verifying.get(key);
    if (flight?.controller.signal.aborted) {
      if (await untilAborted(flight.promise, signal) === ABORTED) return false;
      continue;
    }
    if (flight === undefined) {
      const controller = new AbortController();
      const created: GenerationVerification = { controller, users: 0, promise: Promise.resolve(false) };
      created.promise = (async () => {
        const hash = createHash("sha256");
        const path = objectPath(digest);
        for (let start = 0; start < bytes; start += VERIFY_CHUNK_BYTES) {
          if (controller.signal.aborted) return false;
          const end = Math.min(start + VERIFY_CHUNK_BYTES, bytes) - 1;
          let part: Uint8Array | null;
          try { part = await driver.downloadRange(bucket, path, { start, end }, generation, controller.signal); }
          catch (error) { if (controller.signal.aborted) return false; throw error; }
          if (controller.signal.aborted) return false;
          if (part === null || part.byteLength !== end - start + 1) {
            verified.delete(key);
            return false;
          }
          hash.update(part);
        }
        if (controller.signal.aborted) return false;
        if (`sha256:${hash.digest("hex")}` !== digest) {
          verified.delete(key);
          return false;
        }
        verified.set(key, true);
        if (verified.size > VERIFIED_LIMIT) verified.delete(verified.keys().next().value!);
        return true;
      })().finally(() => { if (verifying.get(key) === created) verifying.delete(key); });
      verifying.set(key, created);
      flight = created;
    }
    flight.users++;
    try {
      const result = await untilAborted(flight.promise, signal);
      return result !== ABORTED && result;
    } finally {
      flight.users--;
      if (flight.users === 0 && verifying.get(key) === flight) flight.controller.abort();
    }
  }
  return false;
}

export function createStudioMediaStore(input: {
  readonly db: StateDatabase;
  readonly bucket: string;
  readonly driver: GcsStorageDriver;
  readonly cacheDir: string;
  readonly probe: StudioMediaProbe;
  readonly cache?: { readonly maxBytes: number; readonly requireScope: boolean };
  readonly privateCacheRoot?: true;
}): StudioMediaStore {
  const { db, bucket, driver } = input;
  const base = new GcsArtifactStore({
    bucket, storageDriver: driver, localCacheDir: input.cacheDir, prefix: STUDIO_MEDIA_PREFIX, immutableWrites: true,
    ...(input.cache === undefined ? {} : { cache: input.cache }), ...(input.privateCacheRoot === undefined ? {} : { privateCacheRoot: input.privateCacheRoot })
  });
  const heldFiles = new Map<string, string>();
  let disposed = false, active = 0;
  let drained: (() => void) | null = null, disposing: Promise<void> | null = null;
  const tracked = async <T>(run: () => Promise<T>): Promise<T> => {
    if (disposed) throw new StudioMediaRefused("storage_unavailable");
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
    async remove(name, generation) {
      const parsed = parseStudioReviewStagingName(name);
      if (!parsed || !Number.isSafeInteger(generation) || generation < 1) throw new StateConflict("invalid review staging removal");
      const allowed = await db.transaction(async (tx) => {
        const path = `${hostedProductionPath(parsed.accountId, parsed.productionId)}/reviewMedia/${parsed.recordId}/claim/current`;
        const raw = await tx.get<unknown>(path);
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
        const claim = raw as Record<string, unknown>;
        if (claim.schemaVersion !== 1 || !Number.isSafeInteger(claim.generation) || (claim.generation as number) < 1) return false;
        if ((claim.generation as number) > parsed.generation) return true;
        if (claim.generation !== parsed.generation || claim.committed !== undefined ||
          typeof claim.reclaimed !== "object" || claim.reclaimed === null || Array.isArray(claim.reclaimed)) return false;
        const fence = claim.reclaimed as Record<string, unknown>;
        return fence.generation === parsed.generation && Number.isSafeInteger(fence.atMs) && (fence.atMs as number) >= 0;
      });
      if (!allowed) throw new StateConflict("review staging removal is not fenced");
      const deleted = await driver.delete(bucket, name, { precondition: { ifGenerationMatch: generation } });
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
    async promote(owner, digest, source, recovery, prepared) {
      const file: StudioStagedReviewFile = { digest, bytes: source.bytes, mediaType: source.mediaType };
      if (input.cache !== undefined || !validStagedFile(file) || !Number.isSafeInteger(source.generation) || source.generation < 1) return null;
      const name = studioReviewStagingObjectName(owner, digest);
      const authorized = await db.transaction(async (tx) => {
        const path = `${hostedProductionPath(owner.accountId, owner.productionId)}/reviewMedia/${owner.staging!.recordId}/claim/current`;
        const raw = await tx.get<unknown>(path);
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
          if (!parsed.success) return false;
          return parsed.data.some((entry) => entry.digest === digest && entry.generation === source.generation && entry.bytes === source.bytes && entry.mediaType === source.mediaType);
        }
        if (prepared !== null || typeof committed.sources !== "object" || committed.sources === null || Array.isArray(committed.sources)) return false;
        const saved = (committed.sources as Record<string, unknown>)[digest];
        if (typeof saved !== "object" || saved === null || Array.isArray(saved)) return false;
        const entry = saved as Record<string, unknown>;
        return entry.generation === source.generation && entry.bytes === source.bytes && entry.mediaType === source.mediaType;
      });
      if (!authorized) return null;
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
            const artifact = await base.put(local!, source.mediaType);
            if (artifact.digest !== digest || artifact.bytes !== source.bytes || artifact.mediaType !== source.mediaType) return null;
            available = await staging.stored(file);
          }
        }
        if (!available) return null;
        const metadata = await driver.stat(bucket, objectPath(digest));
        if (!storedMetadataMatches(metadata, file) ||
          !(await verifyNamedGeneration(driver, bucket, objectPath(digest), file, metadata!.generation))) return null;
        return { storeGeneration: metadata!.generation, bytes: source.bytes, mediaType: source.mediaType, verifiedAtMs: Date.now() };
      } catch {
        return null;
      } finally {
        if (temporary !== null) await rm(temporary, { force: true });
      }
    },
  };
  const exposedStaging: StudioReviewStagingStore = {
    ...(staging.list === undefined ? {} : { list: (after: string | null, limit: number) => tracked(() => staging.list!(after, limit)) }),
    remove: (name, generation) => tracked(() => staging.remove(name, generation)),
    stored: (file) => tracked(() => staging.stored(file)),
    storedMetadata: (digest) => tracked(() => staging.storedMetadata(digest)),
    source: (owner, file) => tracked(() => staging.source(owner, file)),
    promote: (owner, digest, source, recovery, prepared) => tracked(() => staging.promote(owner, digest, source, recovery, prepared)),
  };

  function stagedArtifactStore(owner: StudioMediaOwner, guard: StudioMediaWriteGuard): ArtifactStore {
    const checked: ArtifactStore = {
      async put(source, mediaType) {
        if (driver.list === undefined || input.cache !== undefined) throw new StudioMediaRefused("storage_unavailable");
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
            try { durationSeconds = (await input.probe({ path: local }, mediaType)).durationSeconds; }
            catch { throw new StudioMediaRefused(); }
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
            try {
              await driver.uploadFile(bucket, name, held, {
                contentType: mediaType, metadata: { digest: file.digest, mediaType, bytes: String(file.bytes) },
                precondition: { ifGenerationMatch: 0 },
              });
            } catch (error) {
              if (!(error instanceof GcsPreconditionError) && await driver.stat(bucket, name) === null) throw error;
            }
            const metadata = await driver.stat(bucket, name);
            if (!storedMetadataMatches(metadata, file) || !(await verifyNamedGeneration(driver, bucket, name, file, metadata!.generation))) {
              throw new StudioMediaRefused("storage_unavailable");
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
            artifact = await storageCall(persist);
          } finally {
            if (scratch !== null) await rm(scratch, { force: true });
          }
        } else {
          artifact = await storageCall(persist);
        }
        if (artifact.bytes !== size || artifact.bytes > STUDIO_MEDIA_MAX_BYTES) throw new StudioMediaInputError("Media size changed during storage");
        if (!(await storageCall(() => base.verify(artifact.digest)))) throw new StudioMediaRefused("storage_unavailable");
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

  function artifactStore(owner: StudioMediaOwner, guard?: StudioMediaWriteGuard, options?: { readonly files?: "cache" | "publish" }): ArtifactStore {
    if (owner.staging !== undefined) {
      if (guard === undefined) throw new StateConflict("review staging requires a claim guard");
      return stagedArtifactStore(owner, guard);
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
    if (!DIGEST.test(digest) || !studioLayerSchema.safeParse(layer).success) return null;
    return storageCall(() => db.transaction(async (tx) => {
      const record = await tx.get<OwnedMedia>(hostedArtifactPath(accountId, digest));
      if (!validOwnedMedia(record, digest) || record.productionId !== undefined ||
        !await hasArtifactLayerGrant(tx, accountId, digest, layer)) return null;
      const projects = await readStudioProjects(tx, accountId);
      try { studioProjectChain(projects, layer.projectId); } catch { return null; }
      return { digest, bytes: record.bytes, mediaType: record.mediaType, durationSeconds: record.durationSeconds ?? null };
    }));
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
    if (!media) throw new StudioMediaRefused("storage_unavailable");
    return media;
  }

  async function readAuthorizedRange(read: () => Promise<StudioStoredMedia | null>, digest: string,
    range: { readonly start: number; readonly end: number }, signal?: AbortSignal): Promise<Uint8Array | null> {
    if (signal?.aborted || !Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) || range.start < 0 || range.end < range.start) return null;
    const record = await untilAborted(read(), signal);
    if (record === ABORTED || !record || range.start >= record.bytes) return null;
    const path = objectPath(digest);
    const object = await untilAborted(storageCall(() => driver.stat(bucket, path)), signal);
    if (object === ABORTED) return null;
    if (!object || object.size !== record.bytes || !Number.isSafeInteger(object.generation) || object.generation < 1) {
      forgetVerifiedObject(driver, bucket, digest);
      return null;
    }
    const key = verificationKey(driver, bucket, digest, object.generation);
    if (!await storageCall(() => verifyGeneration(driver, bucket, digest, record.bytes, object.generation, signal)) || signal?.aborted) return null;
    const end = Math.min(range.end, record.bytes - 1);
    const bytes = await untilAborted(storageCall(() => driver.downloadRange(bucket, path, { start: range.start, end }, object.generation, signal)), signal);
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
      if (disposed) throw new StudioMediaRefused("storage_unavailable");
      const inner = artifactStore(owner, guard, options);
      return {
        put: (source, mediaType) => tracked(() => inner.put(source, mediaType)),
        get: (digest) => tracked(() => inner.get(digest)),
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
    put: (owner, bytes, mediaType, guard) => tracked(async () => {
      const stored = await artifactStore(owner, guard).put(bytes, mediaType);
      const media = await stat(owner, stored.digest);
      if (!media) throw new StudioMediaRefused("storage_unavailable");
      return media;
    }),
    putLayer: (owner, bytes, mediaType) => tracked(() => putLayer(owner, bytes, mediaType)),
    statLayer: (accountId, layer, digest) => tracked(() => statLayer(accountId, layer, digest)),
    readRangeLayer: (accountId, layer, digest, range, signal) => tracked(() =>
      readAuthorizedRange(() => statLayer(accountId, layer, digest), digest, range, signal)),
    stat: (address, digest) => tracked(() => stat(address, digest)),
    readRange: (address, digest, range, signal) => tracked(() =>
      readAuthorizedRange(() => stat(address, digest), digest, range, signal)),
  };
}

export function studioMediaUrl(productionId: string, stageId: StageId, digest: string): string {
  if (!DIGEST.test(digest)) throw new Error("Invalid media digest");
  return `/api/studio/productions/${encodeURIComponent(productionId)}/stages/${encodeURIComponent(stageId)}/media/${digest.slice(7)}`;
}

export function studioMediaRef(input: { readonly productionId: string; readonly stageId: StageId; readonly artifactId: string; readonly revision: number; readonly digest: string; readonly kind: StudioMediaRef["kind"] }): StudioMediaRef {
  return { artifactId: input.artifactId, revision: input.revision, digest: input.digest, kind: input.kind, url: studioMediaUrl(input.productionId, input.stageId, input.digest) };
}
