import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import type { FileHandle } from "node:fs/promises";
import * as path from "node:path";
import {
  DispatchLedgerStoreError,
  type DispatchLedgerListing,
  type DispatchLedgerObject,
  type DispatchLedgerObjectState,
  type DispatchLedgerStore,
} from "../src/dispatch-ledger-store.ts";

// Test-only doubles. Nothing here is exported from src, and nothing here touches a live system.

function md5Base64(bytes: Uint8Array): string {
  return createHash("md5").update(bytes).digest("base64");
}

function isCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

export interface MemoryDispatchLedgerStoreOptions {
  /**
   * Versioned bucket: deleting or overwriting a live object leaves it as a noncurrent version, which is still
   * readable by generation. A versioned delete is not a soft delete.
   */
  readonly versioning: boolean;
  /**
   * Soft-delete policy: a version that is deleted without versioning, or a noncurrent version that is deleted, is
   * kept as soft-deleted. Soft-deleted generations are listed but are not downloadable.
   */
  readonly softDelete: boolean;
  /** The retainsDeleted flag that list reports. Defaults to softDelete. Set it to lie on purpose. */
  readonly reportRetainsDeleted?: boolean;
}

/** Create faults fire once, on the next create. */
export type MemoryCreateFault =
  | "throw-before-write"
  | "write-then-throw"
  | "write-then-precondition"
  | "throw-then-readLive-fails";

/** List faults fire once, on the next list. */
export type MemoryListFault = "unavailable" | "bucket-missing";

interface MemoryVersion {
  readonly generation: string;
  readonly bytes: Uint8Array;
  readonly md5Hash: string;
  state: DispatchLedgerObjectState;
}

/**
 * In-memory ledger store with a version history per name. Test-only: it lets ledger tests script the store's
 * behaviour (faults, retained versions, lying flags) without a bucket.
 */
export class MemoryDispatchLedgerStore implements DispatchLedgerStore {
  /** Calls made through the store port. Test mutators and putForeign are not counted. */
  readonly calls = { list: 0, read: 0, readLive: 0, create: 0 };

  private readonly options: MemoryDispatchLedgerStoreOptions;
  private readonly buckets = new Map<string, Map<string, MemoryVersion[]>>();
  private readonly nullReads = new Set<string>();
  private generationCounter = 0;
  private createFault: MemoryCreateFault | undefined;
  private listFault: MemoryListFault | undefined;
  private pendingReadLiveFailures = 0;

  constructor(options: MemoryDispatchLedgerStoreOptions) {
    this.options = options;
  }

  // Fault injection.

  failNextCreate(fault: MemoryCreateFault): void {
    this.createFault = fault;
  }

  failNextList(fault: MemoryListFault): void {
    this.listFault = fault;
  }

  /** From now on, read(bucket, name, generation) returns null for this generation even though it exists. */
  nullReadOf(bucket: string, name: string, generation: string): void {
    this.nullReads.add(`${bucket}\n${name}\n${generation}`);
  }

  // Test-only mutators. The port cannot reach these.

  /** A delete with no generation, as a client sends it: the live object is retired per the bucket policy. */
  deleteLive(bucket: string, name: string): void {
    const versions = this.existing(bucket, name);
    const live = this.liveVersion(versions);
    if (!live) throw new Error(`deleteLive: no live object ${name}`);
    this.retire(versions, live);
  }

  /** A delete of one noncurrent generation. Soft delete keeps it soft-deleted; otherwise it is gone. */
  deleteNoncurrent(bucket: string, name: string, generation: string): void {
    const versions = this.existing(bucket, name);
    const target = versions.find((version) => version.generation === generation && version.state === "noncurrent");
    if (!target) throw new Error(`deleteNoncurrent: no noncurrent generation ${generation} of ${name}`);
    if (this.options.softDelete) target.state = "soft-deleted";
    else versions.splice(versions.indexOf(target), 1);
  }

  overwrite(bucket: string, name: string, bytes: Uint8Array): string {
    const versions = this.ensure(bucket, name);
    const live = this.liveVersion(versions);
    if (live) this.retire(versions, live);
    return this.appendLive(versions, bytes).generation;
  }

  restore(bucket: string, name: string, generation: string): void {
    const versions = this.existing(bucket, name);
    const target = versions.find((version) => version.generation === generation && version.state !== "live");
    if (!target) throw new Error(`restore: no retained generation ${generation} of ${name}`);
    const live = this.liveVersion(versions);
    if (live) this.retire(versions, live);
    target.state = "live";
  }

  /** Inserts a live object as another writer would. It fails when a live object exists, like a competitor's create. */
  putForeign(bucket: string, name: string, bytes: Uint8Array): string {
    const versions = this.ensure(bucket, name);
    if (this.liveVersion(versions)) throw new Error(`putForeign: live object exists: ${name}`);
    return this.appendLive(versions, bytes).generation;
  }

  // Port.

  async list(bucket: string, prefix: string): Promise<DispatchLedgerListing> {
    this.calls.list += 1;
    const fault = this.listFault;
    this.listFault = undefined;
    if (fault === "unavailable") throw new DispatchLedgerStoreError("unavailable", "injected list unavailable");
    if (fault === "bucket-missing") throw new DispatchLedgerStoreError("bucket-missing", "injected bucket missing");
    const objects: DispatchLedgerObject[] = [];
    for (const [name, versions] of this.buckets.get(bucket) ?? new Map<string, MemoryVersion[]>()) {
      if (!name.startsWith(prefix)) continue;
      for (const version of versions) {
        objects.push({ name, generation: version.generation, md5Hash: version.md5Hash, state: version.state });
      }
    }
    return { objects, retainsDeleted: this.options.reportRetainsDeleted ?? this.options.softDelete };
  }

  /** A soft-deleted generation is not downloadable, so it reads as null, as GCS answers 404. */
  async read(bucket: string, name: string, generation: string): Promise<Uint8Array | null> {
    this.calls.read += 1;
    if (this.nullReads.has(`${bucket}\n${name}\n${generation}`)) return null;
    const version = this.existing(bucket, name).find((candidate) => candidate.generation === generation);
    return version && version.state !== "soft-deleted" ? new Uint8Array(version.bytes) : null;
  }

  async readLive(bucket: string, name: string): Promise<Uint8Array | null> {
    this.calls.readLive += 1;
    if (this.pendingReadLiveFailures > 0) {
      this.pendingReadLiveFailures -= 1;
      throw new DispatchLedgerStoreError("unavailable", "injected readLive failure");
    }
    const live = this.liveVersion(this.existing(bucket, name));
    return live ? new Uint8Array(live.bytes) : null;
  }

  async create(bucket: string, name: string, bytes: Uint8Array): Promise<{ readonly generation: string }> {
    this.calls.create += 1;
    const fault = this.createFault;
    this.createFault = undefined;
    if (fault === "throw-before-write" || fault === "throw-then-readLive-fails") {
      if (fault === "throw-then-readLive-fails") this.pendingReadLiveFailures += 1;
      throw new DispatchLedgerStoreError("unavailable", `injected create fault: ${fault}`);
    }
    const versions = this.ensure(bucket, name);
    if (this.liveVersion(versions)) {
      throw new DispatchLedgerStoreError("precondition-failed", `Live object exists: ${name}`);
    }
    const version = this.appendLive(versions, bytes);
    if (fault === "write-then-throw") {
      throw new DispatchLedgerStoreError("unavailable", "injected create fault: write landed, response lost");
    }
    if (fault === "write-then-precondition") {
      throw new DispatchLedgerStoreError("precondition-failed", "injected create fault: write landed, answered 412");
    }
    return { generation: version.generation };
  }

  // Internals.

  private existing(bucket: string, name: string): MemoryVersion[] {
    return this.buckets.get(bucket)?.get(name) ?? [];
  }

  private ensure(bucket: string, name: string): MemoryVersion[] {
    let objects = this.buckets.get(bucket);
    if (!objects) {
      objects = new Map();
      this.buckets.set(bucket, objects);
    }
    let versions = objects.get(name);
    if (!versions) {
      versions = [];
      objects.set(name, versions);
    }
    return versions;
  }

  private liveVersion(versions: readonly MemoryVersion[]): MemoryVersion | undefined {
    return versions.find((version) => version.state === "live");
  }

  private appendLive(versions: MemoryVersion[], bytes: Uint8Array): MemoryVersion {
    this.generationCounter += 1;
    const version: MemoryVersion = {
      generation: String(this.generationCounter),
      bytes: new Uint8Array(bytes),
      md5Hash: md5Base64(bytes),
      state: "live",
    };
    versions.push(version);
    return version;
  }

  /**
   * A live object leaves the live slot by the bucket policy. A versioned bucket keeps it noncurrent, even when soft
   * delete is also on, because the deletion is a versioned delete. Otherwise soft delete keeps it soft-deleted, and
   * with neither it is dropped.
   */
  private retire(versions: MemoryVersion[], live: MemoryVersion): void {
    if (this.options.versioning) live.state = "noncurrent";
    else if (this.options.softDelete) live.state = "soft-deleted";
    else versions.splice(versions.indexOf(live), 1);
  }
}

async function walkNames(root: string, relativeDir = ""): Promise<string[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(path.join(root, relativeDir), { withFileTypes: true });
  } catch (error) {
    if (isCode(error, "ENOENT")) return [];
    throw error;
  }
  const names: string[] = [];
  for (const entry of entries) {
    const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) names.push(...(await walkNames(root, relative)));
    else if (entry.isFile()) names.push(relative);
  }
  return names;
}

/**
 * Test-only double over a directory, shared across processes. A create writes the bytes to a staging file, then
 * hard-links it to the object path. link(2) fails with EEXIST when the object exists, so exactly one writer wins
 * and no reader sees a partial file. The generation is the inode number.
 *
 * Only live objects exist here, because this double has no delete and nothing can retire an object. A list
 * therefore reports retainsDeleted: true with no deleted objects, which says nothing about deletion. Object names
 * must stay inside their bucket directory.
 */
export class ExclusiveFileDispatchLedgerStore implements DispatchLedgerStore {
  readonly baseDir: string;

  constructor(baseDir: string) {
    this.baseDir = path.resolve(baseDir);
  }

  async list(bucket: string, prefix: string): Promise<DispatchLedgerListing> {
    const root = this.bucketDir(bucket);
    try {
      const objects: DispatchLedgerObject[] = [];
      for (const name of await walkNames(root)) {
        if (!name.startsWith(prefix)) continue;
        const target = this.objectPath(bucket, name);
        const bytes = await fs.promises.readFile(target);
        const { ino } = await fs.promises.stat(target);
        objects.push({ name, generation: String(ino), md5Hash: md5Base64(bytes), state: "live" });
      }
      return { objects, retainsDeleted: true };
    } catch (error) {
      if (error instanceof DispatchLedgerStoreError) throw error;
      throw new DispatchLedgerStoreError("unavailable", `List of bucket ${bucket} failed`, error);
    }
  }

  read(bucket: string, name: string, generation: string): Promise<Uint8Array | null> {
    return this.readTarget(bucket, name, generation);
  }

  readLive(bucket: string, name: string): Promise<Uint8Array | null> {
    return this.readTarget(bucket, name);
  }

  async create(bucket: string, name: string, bytes: Uint8Array): Promise<{ readonly generation: string }> {
    const target = this.objectPath(bucket, name);
    // Staging sits outside every bucket directory, so listings never see temp files.
    const temp = path.join(this.baseDir, ".staging", `${randomBytes(16).toString("hex")}.tmp`);
    try {
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      await fs.promises.mkdir(path.dirname(temp), { recursive: true });
      await fs.promises.writeFile(temp, bytes, { flag: "wx" });
      // A hard link shares the inode, so the temp file's inode is the object's generation after the link.
      const { ino } = await fs.promises.stat(temp);
      await fs.promises.link(temp, target);
      return { generation: String(ino) };
    } catch (error) {
      if (isCode(error, "EEXIST")) {
        throw new DispatchLedgerStoreError("precondition-failed", `Object already exists: ${name}`, error);
      }
      throw new DispatchLedgerStoreError("unavailable", `Create of ${name} failed`, error);
    } finally {
      await fs.promises.rm(temp, { force: true });
    }
  }

  private async readTarget(bucket: string, name: string, generation?: string): Promise<Uint8Array | null> {
    const target = this.objectPath(bucket, name);
    let handle: FileHandle;
    try {
      handle = await fs.promises.open(target, "r");
    } catch (error) {
      if (isCode(error, "ENOENT")) return null;
      throw new DispatchLedgerStoreError("unavailable", `Read of ${name} failed`, error);
    }
    try {
      if (generation !== undefined && String((await handle.stat()).ino) !== generation) return null;
      return new Uint8Array(await handle.readFile());
    } catch (error) {
      throw new DispatchLedgerStoreError("unavailable", `Read of ${name} failed`, error);
    } finally {
      await handle.close();
    }
  }

  private bucketDir(bucket: string): string {
    // The leading character must be alphanumeric, so no bucket can collide with the dot-prefixed staging directory.
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(bucket)) throw new Error(`Invalid bucket name: ${bucket}`);
    return path.join(this.baseDir, bucket);
  }

  private objectPath(bucket: string, name: string): string {
    const root = this.bucketDir(bucket);
    const target = path.resolve(root, name);
    if (!target.startsWith(`${root}${path.sep}`)) throw new Error(`Object name escapes its bucket: ${name}`);
    return target;
  }
}
