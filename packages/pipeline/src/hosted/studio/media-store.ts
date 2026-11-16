import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { copyFile, mkdir, rm, stat as statFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ArtifactDigest } from "../../../../core/src/domain.ts";
import type { GcsStorageDriver } from "../../../../core/src/gcs-driver.ts";
import { GcsArtifactStore } from "../../../../core/src/gcs-store.ts";
import type { ArtifactStore, StoredArtifact } from "../../../../core/src/ports.ts";
import { hasArtifactProductionGrant, hostedArtifactPath } from "../artifact-grants.ts";
import { createOwnedArtifactStore, type ArtifactWriteGuard, type OwnedArtifact } from "../artifact-registry-v2.ts";
import { StateConflict, type StateDatabase } from "../production-state.ts";
import type { StudioAddress } from "./controller-core.ts";
import type { StageId, StudioMediaRef } from "./stage-view.ts";

export const STUDIO_MEDIA_PREFIX = "store-v2";
export const STUDIO_MEDIA_TYPES = ["video/mp4", "audio/mp4", "audio/mpeg", "audio/wav", "image/png", "image/jpeg", "image/webp", "application/json"] as const;
export const STUDIO_MEDIA_MAX_BYTES = 2 * 1024 * 1024 * 1024;

export interface StudioMediaOwner {
  readonly accountId: string;
  readonly productionId: string;
  readonly unitId: string;
  readonly operation: string;
}
export interface StudioStoredMedia {
  readonly digest: string;
  readonly bytes: number;
  readonly mediaType: string;
  /** Null for untimed media or a timed record made before duration measurement.
   * The review media engine measures a legacy timed record when it makes the review copy. */
  readonly durationSeconds: number | null;
}
/** An optional transactional fence for each record or grant written by a media put. */
export type StudioMediaWriteGuard = ArtifactWriteGuard;
export interface StudioMediaStore {
  put(owner: StudioMediaOwner, bytes: Uint8Array, mediaType: string, guard?: StudioMediaWriteGuard): Promise<StudioStoredMedia>;
  stat(address: StudioAddress, digest: string): Promise<StudioStoredMedia | null>;
  readRange(address: StudioAddress, digest: string, range: { readonly start: number; readonly end: number }, signal?: AbortSignal): Promise<Uint8Array | null>;
  artifactStore(owner: StudioMediaOwner, guard?: StudioMediaWriteGuard): ArtifactStore;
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

class StudioMediaInputError extends Error {}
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
}): StudioMediaStore {
  const { db, bucket, driver } = input;
  const base = new GcsArtifactStore({ bucket, storageDriver: driver, localCacheDir: input.cacheDir, prefix: STUDIO_MEDIA_PREFIX, immutableWrites: true });

  function artifactStore(owner: StudioMediaOwner, guard?: StudioMediaWriteGuard): ArtifactStore {
    const checked: ArtifactStore = {
      async put(source, mediaType) {
        const timed = /^(audio|video)\//i.test(mediaType);
        const sourceIsFile = typeof source === "string" && existsSync(source);
        const size = sourceIsFile ? (await statFile(source as string)).size
          : typeof source === "string" ? Buffer.byteLength(source) : source.byteLength;
        if (size < 1 || size > STUDIO_MEDIA_MAX_BYTES) throw new StudioMediaInputError("Media size is outside the allowed bounds");
        let durationSeconds: number | null = null;
        let artifact: StoredArtifact;
        if (timed) {
          const directory = join(base.localCacheDir, ".tmp");
          await mkdir(directory, { recursive: true });
          const staged = join(directory, `${randomUUID()}.media`);
          try {
            if (sourceIsFile) await copyFile(source as string, staged, constants.COPYFILE_EXCL);
            else await writeFile(staged, source, { flag: "wx" });
            if ((await statFile(staged)).size !== size) throw new StudioMediaInputError("Media size changed during staging");
            try {
              durationSeconds = (await input.probe({ path: staged }, mediaType)).durationSeconds;
            } catch {
              throw new StudioMediaRefused();
            }
            if (typeof durationSeconds !== "number" || !Number.isFinite(durationSeconds) || durationSeconds <= 0) throw new StudioMediaRefused();
            artifact = await storageCall(() => base.put(staged, mediaType));
          } finally {
            await rm(staged, { force: true });
          }
        } else {
          artifact = await storageCall(() => base.put(source, mediaType));
        }
        if (artifact.bytes !== size || artifact.bytes > STUDIO_MEDIA_MAX_BYTES) throw new StudioMediaInputError("Media size changed during storage");
        if (!(await storageCall(() => base.verify(artifact.digest)))) throw new StudioMediaRefused("storage_unavailable");
        const recordPath = hostedArtifactPath(owner.accountId, artifact.digest);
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
    const owned = createOwnedArtifactStore({ accountId: owner.accountId, source: { productionId: owner.productionId, unitId: owner.unitId, operation: owner.operation }, state: db, store: checked, ...(guard ? { guard } : {}) });
    return {
      put: (source, mediaType) => ownedCall(() => owned.put(source, mediaType)),
      get: (digest) => ownedCall(() => owned.get(digest)),
      verify: (digest) => ownedCall(() => owned.verify(digest)),
    };
  }

  async function stat(address: StudioAddress, digest: string): Promise<StudioStoredMedia | null> {
    if (!DIGEST.test(digest)) return null;
    const path = hostedArtifactPath(address.accountId, digest);
    return storageCall(() => db.transaction(async (tx) => {
      const record = await tx.get<OwnedMedia>(path);
      const granted = await hasArtifactProductionGrant(tx, address.accountId, digest, address.productionId);
      if (!validOwnedMedia(record, digest) || (record.productionId !== undefined && record.productionId !== address.productionId) || !granted) return null;
      return { digest, bytes: record.bytes, mediaType: record.mediaType, durationSeconds: record.durationSeconds ?? null };
    }));
  }

  return {
    artifactStore,
    async put(owner, bytes, mediaType, guard) {
      const stored = await artifactStore(owner, guard).put(bytes, mediaType);
      const media = await stat(owner, stored.digest);
      if (!media) throw new StudioMediaRefused("storage_unavailable");
      return media;
    },
    stat,
    async readRange(address, digest, range, signal) {
      if (signal?.aborted || !Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) || range.start < 0 || range.end < range.start) return null;
      const record = await untilAborted(stat(address, digest), signal);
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
      return bytes;
    },
  };
}

export function studioMediaUrl(productionId: string, stageId: StageId, digest: string): string {
  if (!DIGEST.test(digest)) throw new Error("Invalid media digest");
  return `/api/studio/productions/${encodeURIComponent(productionId)}/stages/${encodeURIComponent(stageId)}/media/${digest.slice(7)}`;
}

export function studioMediaRef(input: { readonly productionId: string; readonly stageId: StageId; readonly artifactId: string; readonly revision: number; readonly digest: string; readonly kind: StudioMediaRef["kind"] }): StudioMediaRef {
  return { artifactId: input.artifactId, revision: input.revision, digest: input.digest, kind: input.kind, url: studioMediaUrl(input.productionId, input.stageId, input.digest) };
}
