import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ArtifactDigest } from "./domain.ts";
import type { ArtifactStore, StoredArtifact } from "./ports.ts";
import { type GcsObjectMetadata, type GcsStorageDriver, CloudGcsStorageDriver } from "./gcs-driver.ts";

export interface GcsArtifactStoreOptions {
  readonly bucket: string;
  readonly storageDriver?: GcsStorageDriver | undefined;
  readonly localCacheDir?: string | undefined;
  readonly prefix?: string | undefined;
  /** Separate immutable namespace; never enable against legacy mutable objects. */
  readonly immutableWrites?: boolean | undefined;
  readonly cache?: ArtifactCacheOptions | undefined;
  readonly privateCacheRoot?: true | undefined;
}

interface StoredMetadata {
  readonly digest: ArtifactDigest;
  readonly bytes: number;
  readonly mediaType: string;
  readonly createdAt: string;
}

export interface ArtifactCacheOptions {
  readonly maxBytes: number;
  readonly requireScope: boolean;
}

export class ArtifactCacheCapacityError extends Error {
  readonly code = "artifact_cache_capacity";
  constructor(readonly requestedBytes: number, readonly maxBytes: number) {
    super(`Artifact cache cannot accommodate ${requestedBytes} bytes within its ${maxBytes}-byte limit`);
    this.name = "ArtifactCacheCapacityError";
  }
}

export class ArtifactScopeRequired extends Error {
  readonly code = "artifact_scope_required";
  constructor() {
    super("An active artifact scope is required");
    this.name = "ArtifactScopeRequired";
  }
}

export class ArtifactStoreDisposed extends Error {
  readonly code = "artifact_store_disposed";
  constructor() {
    super("Artifact store is disposed");
    this.name = "ArtifactStoreDisposed";
  }
}

export class ArtifactCacheRootExists extends Error {
  readonly code = "artifact_cache_root_exists";
  constructor(root: string) { super(`Private artifact cache root already exists: ${root}`); this.name = "ArtifactCacheRootExists"; }
}

export class ArtifactCacheRootUnknown extends Error {
  readonly code = "artifact_cache_root_unknown";
  constructor(root: string) { super(`Artifact cache root is not owned by this process: ${root}`); this.name = "ArtifactCacheRootUnknown"; }
}

export class ArtifactCacheRootShared extends Error {
  readonly code = "artifact_cache_root_shared";
  constructor(root: string) { super(`Artifact cache root is shared: ${root}`); this.name = "ArtifactCacheRootShared"; }
}

export class ArtifactCacheRootActive extends Error {
  readonly code = "artifact_cache_root_active";
  constructor(root: string) { super(`Artifact cache root still has live stores: ${root}`); this.name = "ArtifactCacheRootActive"; }
}

export class ArtifactCacheRootClosing extends Error {
  readonly code = "artifact_cache_root_closing";
  constructor(root: string) { super(`Artifact cache root is closing: ${root}`); this.name = "ArtifactCacheRootClosing"; }
}

export interface ArtifactCapacity {
  readonly bytes: number;
  release(): void;
}

interface ArtifactScope {
  readonly untilMs: number;
  readonly parent: ArtifactScope | undefined;
  readonly pins: Map<ArtifactCacheLedger, Set<string>>;
  readonly holds: Set<Promise<void>>;
  readonly capacity: ReservedArtifactCapacity | undefined;
  active: boolean;
}

interface CacheEntry {
  readonly path: string;
  readonly bytes: number;
  readonly pins: Set<ArtifactScope>;
  permanent: boolean;
  touched: number;
}

interface CacheTicket {
  readonly path: string;
  readonly bytes: number;
  readonly extra: number;
  readonly credits: readonly { capacity: ReservedArtifactCapacity; bytes: number }[];
}

interface CacheWaiter {
  readonly promise: Promise<void>;
  readonly cancel: () => void;
}

const artifactScopes = new AsyncLocalStorage<ArtifactScope>();
const cacheLedgers = new Map<string, ArtifactCacheLedger>();
const REMOTE_HASH_CHUNK_BYTES = 4 * 1024 * 1024;

/** Active cache roots, exposed for lifecycle diagnostics. */
export function artifactCacheRoots(): readonly string[] {
  return [...cacheLedgers.keys()].sort();
}

class ReservedArtifactCapacity implements ArtifactCapacity {
  remaining: number;
  adopted = false;
  released = false;
  constructor(readonly ledger: ArtifactCacheLedger, readonly bytes: number) {
    this.remaining = bytes;
    this.ledger.capacities++;
  }
  release(): void {
    if (this.released) return;
    this.released = true;
    this.ledger.used -= this.remaining;
    this.remaining = 0;
    this.ledger.capacities--;
    this.ledger.notify();
  }
}

/** Pins remain until the callback and all of its explicit consumer holds settle. */
export async function withArtifactScope<T>(
  options: { readonly untilMs: number; readonly capacity?: ArtifactCapacity },
  fn: () => Promise<T>,
): Promise<T> {
  if (!Number.isSafeInteger(options.untilMs) || options.untilMs < 0) throw new RangeError("Invalid artifact scope deadline");
  const parent = artifactScopes.getStore();
  if (parent && !parent.active) throw new ArtifactScopeRequired();
  let capacity: ReservedArtifactCapacity | undefined;
  if (options.capacity !== undefined) {
    if (!(options.capacity instanceof ReservedArtifactCapacity) || options.capacity.released || options.capacity.adopted) {
      throw new Error("Invalid artifact capacity");
    }
    capacity = options.capacity;
    capacity.adopted = true;
  }
  const scope: ArtifactScope = { untilMs: options.untilMs, parent, pins: new Map(), holds: new Set(), capacity, active: true };
  return artifactScopes.run(scope, async () => {
    try {
      return await fn();
    } finally {
      while (scope.holds.size > 0) await Promise.all([...scope.holds]);
      scope.active = false;
      for (const [ledger, paths] of scope.pins) {
        for (const file of paths) ledger.entries.get(file)?.pins.delete(scope);
        ledger.notify();
      }
      capacity?.release();
    }
  });
}

/** Runs `fn` outside any artifact scope: work a scope started but that outlives it (a job handed off from inside another job's scope) must take its own scope, not inherit one that has ended. */
export function outsideArtifactScope<T>(fn: () => T): T {
  return artifactScopes.exit(fn);
}

/** Extend the current scope until a response or another deferred consumer settles. */
export function holdArtifactScope(until: Promise<unknown>): void {
  const scope = artifactScopes.getStore();
  if (!scope?.active) throw new ArtifactScopeRequired();
  const hold = Promise.resolve(until).then(() => { }, () => { });
  scope.holds.add(hold);
  void hold.then(() => { scope.holds.delete(hold); });
}

class ArtifactCacheLedger {
  readonly entries = new Map<string, CacheEntry>();
  readonly writing = new Set<string>();
  readonly waiters = new Set<() => void>();
  readonly maxBytes: number;
  readonly requireScope: boolean;
  readonly capped: boolean;
  references = 0;
  capacities = 0;
  readonly token = randomUUID();
  closing = false;
  destroying: Promise<void> | null = null;
  used = 0;
  private sequence = 0;
  private tail: Promise<void> = Promise.resolve();

  constructor(readonly root: string, options: ArtifactCacheOptions | undefined, readonly privateRoot: boolean) {
    this.capped = options !== undefined;
    this.maxBytes = options?.maxBytes ?? Infinity;
    this.requireScope = options?.requireScope ?? false;
  }

  releaseStore(): void {
    if (this.references < 1) throw new Error("Artifact cache reference underflow");
    this.references--;
    this.notify();
  }

  private async locked<T>(fn: () => T | Promise<T>): Promise<T> {
    const previous = this.tail;
    const gate = Promise.withResolvers<void>();
    this.tail = gate.promise;
    await previous;
    try { return await fn(); }
    finally { gate.resolve(); }
  }

  notify(): void {
    for (const wake of this.waiters) wake();
    this.waiters.clear();
  }

  private waiting(): CacheWaiter {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.waiters.add(resolve);
    return { promise, cancel: () => { this.waiters.delete(resolve); } };
  }

  async waitForPrivateIdle(): Promise<void> {
    for (; ;) {
      const waiter = await this.locked<CacheWaiter | null>(() => {
        if (this.capacities > 0 || this.writing.size > 0) return this.waiting();
        for (const entry of this.entries.values()) {
          if (entry.pins.size > 0) return this.waiting();
        }
        return null;
      });
      if (waiter === null) return;
      await waiter.promise;
    }
  }

  private async wait(waiter: CacheWaiter, untilMs: number, bytes: number): Promise<void> {
    const remaining = untilMs - Date.now();
    if (remaining <= 0) {
      waiter.cancel();
      throw new ArtifactCacheCapacityError(bytes, this.maxBytes);
    }
    const timeout = Promise.withResolvers<void>();
    const timer = setTimeout(timeout.resolve, Math.min(remaining, 2_147_483_647));
    try {
      await Promise.race([waiter.promise, timeout.promise]);
    } finally {
      clearTimeout(timer);
      waiter.cancel();
    }
    if (Date.now() >= untilMs) throw new ArtifactCacheCapacityError(bytes, this.maxBytes);
  }

  private async evict(required: number): Promise<void> {
    const candidates = [...this.entries.values()].filter((entry) => !entry.permanent && entry.pins.size === 0)
      .sort((left, right) => left.touched - right.touched);
    for (const entry of candidates) {
      if (this.used + required <= this.maxBytes) break;
      await fs.promises.rm(entry.path, { force: true });
      this.entries.delete(entry.path);
      this.used -= entry.bytes;
    }
  }

  private pinnedBy(scope: ArtifactScope | undefined): number {
    const ancestors = new Set<ArtifactScope>();
    for (let current = scope; current; current = current.parent) ancestors.add(current);
    let bytes = 0;
    for (const entry of this.entries.values()) {
      for (const pin of entry.pins) {
        if (ancestors.has(pin)) { bytes += entry.bytes; break; }
      }
    }
    return bytes;
  }

  private creditsOf(scope: ArtifactScope | undefined, bytes: number): { capacity: ReservedArtifactCapacity; bytes: number }[] {
    const credits: { capacity: ReservedArtifactCapacity; bytes: number }[] = [];
    let need = bytes;
    for (let current = scope; current && need > 0; current = current.parent) {
      const capacity = current.capacity;
      if (!capacity || capacity.ledger !== this || capacity.released) continue;
      const part = Math.min(need, capacity.remaining);
      if (part > 0) credits.push({ capacity, bytes: part });
      need -= part;
    }
    return credits;
  }

  private pin(entry: CacheEntry, scope: ArtifactScope | undefined): void {
    entry.touched = ++this.sequence;
    if (scope === undefined) {
      entry.permanent = true;
      return;
    }
    if (!scope.active) throw new ArtifactScopeRequired();
    entry.pins.add(scope);
    let paths = scope.pins.get(this);
    if (!paths) { paths = new Set(); scope.pins.set(this, paths); }
    paths.add(entry.path);
  }

  async reserveCapacity(bytes: number, untilMs: number): Promise<ArtifactCapacity> {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || !Number.isSafeInteger(untilMs) || untilMs < 0) throw new RangeError("Invalid artifact capacity request");
    if (bytes > this.maxBytes) throw new ArtifactCacheCapacityError(bytes, this.maxBytes);
    const scope = artifactScopes.getStore();
    for (; ;) {
      const result = await this.locked<{ capacity: ReservedArtifactCapacity } | { waiter: CacheWaiter }>(async () => {
        if (scope && !scope.active) throw new ArtifactScopeRequired();
        // Only an adopted credit is held by this scope chain; converted bytes are already pinned entries.
        let held = this.pinnedBy(scope);
        for (let current = scope; current; current = current.parent) {
          const capacity = current.capacity;
          if (capacity && capacity.ledger === this && !capacity.released) held += capacity.remaining;
        }
        if (bytes + held > this.maxBytes) throw new ArtifactCacheCapacityError(bytes, this.maxBytes);
        await this.evict(bytes);
        if (this.used + bytes <= this.maxBytes) {
          this.used += bytes;
          return { capacity: new ReservedArtifactCapacity(this, bytes) };
        }
        return { waiter: this.waiting() };
      });
      if ("capacity" in result) return result.capacity;
      await this.wait(result.waiter, untilMs, bytes);
    }
  }

  async acquire(file: string, bytes: number, scope: ArtifactScope | undefined): Promise<{ entry: CacheEntry } | { ticket: CacheTicket }> {
    if (bytes > this.maxBytes) throw new ArtifactCacheCapacityError(bytes, this.maxBytes);
    for (; ;) {
      const result = await this.locked<{ entry: CacheEntry } | { ticket: CacheTicket } | { waiter: CacheWaiter }>(async () => {
        if (scope && !scope.active) throw new ArtifactScopeRequired();
        const entry = this.entries.get(file);
        if (entry) {
          if (entry.bytes !== bytes) throw new ArtifactIntegrityError("Cached artifact size mismatch");
          this.pin(entry, scope);
          return { entry };
        }
        if (this.writing.has(file)) return { waiter: this.waiting() };
        if (bytes + this.pinnedBy(scope) > this.maxBytes) throw new ArtifactCacheCapacityError(bytes, this.maxBytes);
        const credits = this.creditsOf(scope, bytes);
        const credited = credits.reduce((sum, credit) => sum + credit.bytes, 0);
        const extra = bytes - credited;
        await this.evict(extra);
        if (this.used + extra <= this.maxBytes) {
          for (const credit of credits) credit.capacity.remaining -= credit.bytes;
          this.used += extra;
          this.writing.add(file);
          return { ticket: { path: file, bytes, extra, credits } };
        }
        return { waiter: this.waiting() };
      });
      if ("entry" in result) return { entry: result.entry };
      if ("ticket" in result) return { ticket: result.ticket };
      if (!scope && !this.capped) {
        await result.waiter.promise;
        continue;
      }
      if (!scope) {
        result.waiter.cancel();
        throw new ArtifactCacheCapacityError(bytes, this.maxBytes);
      }
      await this.wait(result.waiter, scope.untilMs, bytes);
    }
  }

  async publish(ticket: CacheTicket, scope: ArtifactScope | undefined): Promise<void> {
    await this.locked(() => {
      if (scope && !scope.active) throw new ArtifactScopeRequired();
      const entry: CacheEntry = { path: ticket.path, bytes: ticket.bytes, pins: new Set(), permanent: false, touched: 0 };
      this.entries.set(ticket.path, entry);
      this.writing.delete(ticket.path);
      this.pin(entry, scope);
      this.notify();
    });
  }

  async abandon(ticket: CacheTicket): Promise<void> {
    await this.locked(() => {
      this.writing.delete(ticket.path);
      this.used -= ticket.extra;
      for (const credit of ticket.credits) {
        if (credit.capacity.released) this.used -= credit.bytes;
        else credit.capacity.remaining += credit.bytes;
      }
      this.notify();
    });
  }
}

class ArtifactIntegrityError extends Error { }

async function hashFile(filePath: string): Promise<{ digest: ArtifactDigest; bytes: number }> {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of fs.createReadStream(filePath)) {
    const buffer = chunk as Buffer;
    bytes += buffer.length;
    hash.update(buffer);
  }
  return { digest: `sha256:${hash.digest("hex")}` as ArtifactDigest, bytes };
}

function parseMetadata(raw: string, digest: ArtifactDigest): StoredMetadata {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new ArtifactIntegrityError(`Invalid metadata for ${digest}`);
  }
  if (!value || typeof value !== "object") throw new ArtifactIntegrityError(`Invalid metadata for ${digest}`);
  const meta = value as Partial<StoredMetadata>;
  if (meta.digest !== digest || !Number.isSafeInteger(meta.bytes) || (meta.bytes as number) < 0 ||
    typeof meta.mediaType !== "string" || typeof meta.createdAt !== "string") {
    throw new ArtifactIntegrityError(`Invalid metadata for ${digest}`);
  }
  return meta as StoredMetadata;
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function resolveCacheRoot(value: string): string {
  let directory = path.resolve(value);
  const missing: string[] = [];
  for (; ;) {
    try { return path.join(fs.realpathSync(directory), ...missing); }
    catch (error) {
      if (!isMissing(error)) throw error;
      const parent = path.dirname(directory);
      if (parent === directory) throw error;
      missing.unshift(path.basename(directory));
      directory = parent;
    }
  }
}

/** Delete only a private root registered by this process after its users settle. */
export function destroyPrivateArtifactCacheRoot(localCacheDir: string): Promise<void> {
  let root: string;
  try { root = resolveCacheRoot(localCacheDir); }
  catch (error) { return Promise.reject(error); }
  const ledger = cacheLedgers.get(root);
  if (!ledger) {
    return fs.existsSync(root) ? Promise.reject(new ArtifactCacheRootUnknown(root)) : Promise.resolve();
  }
  if (!ledger.privateRoot) return Promise.reject(new ArtifactCacheRootShared(root));
  if (ledger.destroying) return ledger.destroying;
  if (ledger.references > 0) return Promise.reject(new ArtifactCacheRootActive(root));
  for (let scope = artifactScopes.getStore(); scope; scope = scope.parent) {
    if ((scope.pins.get(ledger)?.size ?? 0) > 0 || scope.capacity?.ledger === ledger) {
      return Promise.reject(new Error("Cannot destroy an artifact cache from its active scope"));
    }
  }
  ledger.closing = true;
  const pending = (async () => {
    await ledger.waitForPrivateIdle();
    await fs.promises.rm(root, { recursive: true, force: true });
    if (cacheLedgers.get(root) === ledger) cacheLedgers.delete(root);
  })().catch((error: unknown) => {
    ledger.destroying = null;
    throw error;
  });
  ledger.destroying = pending;
  return pending;
}

function sameObjectGeneration(expected: GcsObjectMetadata, actual: GcsObjectMetadata | null): boolean {
  if (!actual || actual.generation !== expected.generation || actual.size !== expected.size ||
    actual.updated !== expected.updated || actual.contentType !== expected.contentType) return false;
  const before = expected.metadata ?? {};
  const after = actual.metadata ?? {};
  return Object.keys(before).length === Object.keys(after).length &&
    Object.entries(before).every(([key, value]) => after[key] === value);
}

/** GCS-backed content-addressed store with verified local materialization. */
export class GcsArtifactStore implements ArtifactStore {
  readonly bucket: string;
  readonly localCacheDir: string;
  readonly prefix: string;
  private readonly immutableWrites: boolean;
  private readonly driver: GcsStorageDriver;
  private readonly ledger: ArtifactCacheLedger;
  private disposed = false;
  private activeOperations = 0;
  private disposal: Promise<void> | undefined;
  private readonly idleWaiters = new Set<() => void>();

  constructor(options: GcsArtifactStoreOptions) {
    this.bucket = options.bucket;
    this.driver = options.storageDriver ?? new CloudGcsStorageDriver();
    this.prefix = options.prefix ?? "store";
    this.immutableWrites = options.immutableWrites === true;
    if (this.immutableWrites && options.prefix !== "store-v2") {
      throw new Error("Immutable artifact writes require the separate explicit prefix store-v2");
    }
    const root = resolveCacheRoot(options.localCacheDir ?? path.join(process.cwd(), "store"));
    if (options.cache !== undefined && (!Number.isSafeInteger(options.cache.maxBytes) || options.cache.maxBytes < 1 || typeof options.cache.requireScope !== "boolean")) {
      throw new RangeError("Invalid artifact cache options");
    }
    const existing = cacheLedgers.get(root);
    if (existing?.closing) throw new ArtifactCacheRootClosing(root);
    if (existing && (existing.privateRoot !== (options.privateCacheRoot === true) ||
      existing.capped !== (options.cache !== undefined) ||
      existing.maxBytes !== (options.cache?.maxBytes ?? Infinity) || existing.requireScope !== (options.cache?.requireScope ?? false))) {
      throw new Error("Conflicting artifact cache options for one root");
    }
    if (!existing && options.privateCacheRoot === true) {
      try { fs.mkdirSync(root, { mode: 0o700 }); }
      catch (error) {
        if (typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST") throw new ArtifactCacheRootExists(root);
        throw error;
      }
    }
    this.ledger = existing ?? new ArtifactCacheLedger(root, options.cache, options.privateCacheRoot === true);
    if (!existing) cacheLedgers.set(root, this.ledger);
    this.ledger.references++;
    this.localCacheDir = path.join(root, `p-${this.ledger.token}`);
  }

  private resolveObjectPath(digest: ArtifactDigest): { gcsPath: string; gcsMetaPath: string; localPath: string; localMetaPath: string } | null {
    if (!/^sha256:[0-9a-f]{64}$/.test(digest)) return null;
    const hex = digest.slice(7);
    const relPath = path.join(this.prefix, "sha256", hex.slice(0, 2), hex);
    return {
      gcsPath: relPath,
      gcsMetaPath: `${relPath}.meta.json`,
      localPath: path.join(this.localCacheDir, relPath),
      localMetaPath: path.join(this.localCacheDir, `${relPath}.meta.json`),
    };
  }


  private signalIdle(): void {
    for (const wake of this.idleWaiters) wake();
    this.idleWaiters.clear();
  }

  private async perform<T>(operation: () => Promise<T>): Promise<T> {
    if (this.disposed) throw new ArtifactStoreDisposed();
    this.activeOperations++;
    try { return await operation(); }
    finally {
      this.activeOperations--;
      this.signalIdle();
    }
  }

  private async finishDisposal(): Promise<void> {
    while (this.activeOperations > 0) {
      const { promise, resolve } = Promise.withResolvers<void>();
      this.idleWaiters.add(resolve);
      await promise;
    }
    this.ledger.releaseStore();
  }

  /** Stop new operations and release only this instance's ledger reference. */
  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    this.disposed = true;
    this.disposal = this.finishDisposal();
    return this.disposal;
  }
  private currentScope(): ArtifactScope | undefined {
    const scope = artifactScopes.getStore();
    if ((this.ledger.requireScope && !scope) || (scope && !scope.active)) throw new ArtifactScopeRequired();
    return scope;
  }

  async reserveCapacity(bytes: number, untilMs: number): Promise<ArtifactCapacity> {
    return this.perform(() => this.ledger.reserveCapacity(bytes, untilMs));
  }

  private async remoteHash(object: string, info: GcsObjectMetadata, digest: ArtifactDigest): Promise<boolean> {
    const hash = createHash("sha256");
    for (let start = 0; start < info.size; start += REMOTE_HASH_CHUNK_BYTES) {
      const end = Math.min(info.size, start + REMOTE_HASH_CHUNK_BYTES) - 1;
      const part = await this.driver.downloadRange(this.bucket, object, { start, end }, info.generation);
      if (!part || part.byteLength !== end - start + 1) return false;
      hash.update(part);
    }
    const current = await this.driver.stat(this.bucket, object);
    return sameObjectGeneration(info, current) && `sha256:${hash.digest("hex")}` === digest;
  }

  private async markerContent(object: string, strict = true): Promise<string | null> {
    const info = await this.driver.stat(this.bucket, object);
    if (!info) return null;
    if (!Number.isSafeInteger(info.size) || info.size < 1 || info.size > 4096 ||
      !Number.isSafeInteger(info.generation) || info.generation < 1 ||
      (strict && (info.contentType !== "application/json" || Object.keys(info.metadata ?? {}).length !== 0))) {
      throw new ArtifactIntegrityError("Artifact marker mismatch");
    }
    const bytes = await this.driver.downloadRange(this.bucket, object, { start: 0, end: info.size - 1 }, info.generation);
    if (!bytes || bytes.byteLength !== info.size) throw new ArtifactIntegrityError("Artifact marker mismatch");
    return Buffer.from(bytes).toString("utf8");
  }

  private async immutableObject(digest: ArtifactDigest, mediaType: string | undefined, createMarker: boolean, verifyBytes = true): Promise<{ info: GcsObjectMetadata; mediaType: string } | null> {
    const paths = this.resolveObjectPath(digest);
    if (!paths) return null;
    const info = await this.driver.stat(this.bucket, paths.gcsPath);
    if (!info) return null;
    const type = mediaType ?? info.metadata?.mediaType;
    const expected = { digest, mediaType: type, bytes: String(info.size) };
    if (typeof type !== "string" || !type || !Number.isSafeInteger(info.size) || info.size < 0 ||
      !Number.isSafeInteger(info.generation) || info.generation < 1 || typeof info.updated !== "string" ||
      info.contentType !== type || !info.metadata || Object.keys(info.metadata).length !== 3 ||
      Object.entries(expected).some(([key, value]) => info.metadata?.[key] !== value)) {
      throw new ArtifactIntegrityError(`Object metadata mismatch for ${digest}`);
    }
    if (verifyBytes && !await this.remoteHash(paths.gcsPath, info, digest)) throw new ArtifactIntegrityError(`Object failed verification for ${digest}`);
    const marker = JSON.stringify({ digest, bytes: info.size, mediaType: type, createdAt: info.updated });
    let actual = await this.markerContent(paths.gcsMetaPath);
    if (actual === null && createMarker) {
      try {
        await this.driver.upload(this.bucket, paths.gcsMetaPath, marker, { contentType: "application/json", precondition: { ifGenerationMatch: 0 } });
      } catch (error) {
        actual = await this.markerContent(paths.gcsMetaPath);
        if (actual === null) throw error;
      }
      actual ??= await this.markerContent(paths.gcsMetaPath);
    }
    if (actual === null) return null;
    if (actual !== marker) throw new ArtifactIntegrityError(`Artifact marker mismatch for ${digest}`);
    if (!sameObjectGeneration(info, await this.driver.stat(this.bucket, paths.gcsPath))) {
      throw new ArtifactIntegrityError(`Object changed while reading ${digest}`);
    }
    return { info, mediaType: type };
  }

  adoptExisting(digest: ArtifactDigest, mediaType: string): Promise<boolean> {
    return this.perform(() => this.adoptExistingInternal(digest, mediaType));
  }

  private async adoptExistingInternal(digest: ArtifactDigest, mediaType: string): Promise<boolean> {
    if (!this.immutableWrites) throw new Error("Only immutable artifacts can be adopted");
    try { return (await this.immutableObject(digest, mediaType, true)) !== null; }
    catch (error) {
      if (error instanceof ArtifactIntegrityError) return false;
      throw error;
    }
  }

  /** Publish a caller-owned file without creating or pinning a cache entry. */
  publishFile(file: string, mediaType: string): Promise<StoredArtifact> {
    return this.perform(async () => {
      if (!this.immutableWrites) throw new Error("Only immutable artifacts can be published from a file");
      const source = await fs.promises.lstat(file, { bigint: true });
      if (!source.isFile()) throw new ArtifactIntegrityError("Artifact source must be a regular file");
      const assertSourceUnchanged = async () => {
        let current: fs.BigIntStats;
        try { current = await fs.promises.lstat(file, { bigint: true }); }
        catch (error) {
          if (isMissing(error)) throw new ArtifactIntegrityError("Source changed during upload");
          throw error;
        }
        if (!current.isFile() || current.dev !== source.dev || current.ino !== source.ino ||
          current.size !== source.size || current.mtimeNs !== source.mtimeNs || current.ctimeNs !== source.ctimeNs) {
          throw new ArtifactIntegrityError("Source changed during upload");
        }
      };
      const before = await hashFile(file);
      if (BigInt(before.bytes) !== source.size) throw new ArtifactIntegrityError("Source changed during upload");
      await assertSourceUnchanged();
      await this.persistRemote(before.digest, before.bytes, mediaType, file, true);
      let after: { digest: ArtifactDigest; bytes: number };
      try { after = await hashFile(file); }
      catch (error) {
        if (isMissing(error)) throw new ArtifactIntegrityError("Source changed during upload");
        throw error;
      }
      await assertSourceUnchanged();
      if (after.digest !== before.digest || after.bytes !== before.bytes) throw new ArtifactIntegrityError("Source changed during upload");
      return { digest: before.digest, bytes: before.bytes, mediaType, path: file };
    });
  }

  private async persistRemote(digest: ArtifactDigest, bytes: number, mediaType: string, file: string, createOnly: boolean): Promise<void> {
    const paths = this.resolveObjectPath(digest)!;
    const objectMetadata = { digest, mediaType, bytes: String(bytes) };
    if (this.immutableWrites) {
      if (!await this.driver.stat(this.bucket, paths.gcsPath)) {
        try {
          await this.driver.uploadFile(this.bucket, paths.gcsPath, file, {
            contentType: mediaType, metadata: objectMetadata, precondition: { ifGenerationMatch: 0 },
          });
        } catch (error) {
          if (!await this.driver.stat(this.bucket, paths.gcsPath)) throw error;
        }
      }
      const stored = await this.driver.stat(this.bucket, paths.gcsPath);
      if (!stored || stored.size !== bytes) throw new ArtifactIntegrityError(`Uploaded object failed verification for ${digest}`);
      if (!await this.immutableObject(digest, mediaType, true)) throw new ArtifactIntegrityError(`Uploaded object missing for ${digest}`);
      return;
    }
    await this.driver.uploadFile(this.bucket, paths.gcsPath, file, {
      contentType: mediaType, metadata: objectMetadata,
      ...(createOnly ? { precondition: { ifGenerationMatch: 0 } } : {}),
    });
    const info = await this.driver.stat(this.bucket, paths.gcsPath);
    if (!info || info.size !== bytes || !await this.remoteHash(paths.gcsPath, info, digest)) {
      throw new ArtifactIntegrityError(`Uploaded object failed verification for ${digest}`);
    }
    await this.driver.upload(this.bucket, paths.gcsMetaPath, JSON.stringify({ digest, bytes, mediaType, createdAt: new Date().toISOString() }), { contentType: "application/json" });
  }

  private async optimizedPut(source: Uint8Array | string, mediaType: string): Promise<StoredArtifact> {
    const scope = this.currentScope();
    const isFile = typeof source === "string" && fs.existsSync(source);
    const file = isFile ? source as string : undefined;
    const size = file ? (await fs.promises.stat(file)).size : typeof source === "string" ? Buffer.byteLength(source) : source.byteLength;
    if (!Number.isSafeInteger(size) || size < 0) throw new RangeError("Invalid artifact size");
    if (!file && size > this.ledger.maxBytes) throw new ArtifactCacheCapacityError(size, this.ledger.maxBytes);
    const measured = file ? await hashFile(file) : {
      digest: `sha256:${createHash("sha256").update(source).digest("hex")}` as ArtifactDigest,
      bytes: size,
    };
    if (measured.bytes !== size) throw new ArtifactIntegrityError("Source changed during hashing");
    const { digest, bytes } = measured;
    const paths = this.resolveObjectPath(digest)!;
    if (file && bytes > this.ledger.maxBytes) {
      await this.persistRemote(digest, bytes, mediaType, file, true);
      const after = await hashFile(file);
      if (after.digest !== digest || after.bytes !== bytes) throw new ArtifactIntegrityError("Source changed during upload");
      return { digest, bytes, mediaType, path: file };
    }
    const allocation = await this.ledger.acquire(paths.localPath, bytes, scope);
    let temp: string | undefined;
    let published = false;
    try {
      if ("entry" in allocation) {
        const existing = await hashFile(allocation.entry.path);
        if (existing.digest !== digest || existing.bytes !== bytes) throw new ArtifactIntegrityError(`Cached object failed verification for ${digest}`);
        await this.persistRemote(digest, bytes, mediaType, file ?? allocation.entry.path, false);
        return { digest, bytes, mediaType, path: allocation.entry.path };
      }
      if (!file) {
        temp = await this.tempPath();
        await fs.promises.writeFile(temp, source, { flag: "wx" });
        const written = await hashFile(temp);
        if (written.digest !== digest || written.bytes !== bytes) throw new ArtifactIntegrityError("Source changed during staging");
      }
      await this.persistRemote(digest, bytes, mediaType, file ?? temp!, false);
      await fs.promises.mkdir(path.dirname(paths.localPath), { recursive: true });
      if (file) {
        try { await fs.promises.link(file, paths.localPath); }
        catch (error) {
          if (!(typeof error === "object" && error !== null && "code" in error && error.code === "EXDEV")) throw error;
          await fs.promises.copyFile(file, paths.localPath, fs.constants.COPYFILE_EXCL);
        }
      } else {
        await fs.promises.rename(temp!, paths.localPath);
        temp = undefined;
      }
      const cached = await hashFile(paths.localPath);
      if (cached.digest !== digest || cached.bytes !== bytes) throw new ArtifactIntegrityError("Source changed during upload");
      await this.ledger.publish(allocation.ticket, scope);
      published = true;
      return { digest, bytes, mediaType, path: paths.localPath };
    } finally {
      if (temp) await fs.promises.rm(temp, { force: true });
      if ("ticket" in allocation && !published) {
        await fs.promises.rm(paths.localPath, { force: true });
        await this.ledger.abandon(allocation.ticket);
      }
    }
  }

  private async optimizedGet(digest: ArtifactDigest): Promise<StoredArtifact | null> {
    const scope = this.currentScope();
    const paths = this.resolveObjectPath(digest);
    if (!paths) return null;
    const info = await this.driver.stat(this.bucket, paths.gcsPath);
    if (!info) return null;
    if (!Number.isSafeInteger(info.size) || info.size < 0 || !Number.isSafeInteger(info.generation) || info.generation < 1) {
      throw new ArtifactIntegrityError(`Invalid object metadata for ${digest}`);
    }
    if (info.size > this.ledger.maxBytes) throw new ArtifactCacheCapacityError(info.size, this.ledger.maxBytes);
    let mediaType: string;
    if (this.immutableWrites) {
      const checked = await this.immutableObject(digest, undefined, false, false);
      if (!checked) return null;
      if (checked.info.generation !== info.generation) throw new ArtifactIntegrityError(`Object changed while reading ${digest}`);
      mediaType = checked.mediaType;
    } else {
      const raw = await this.markerContent(paths.gcsMetaPath, false);
      if (raw === null) return null;
      const metadata = parseMetadata(raw, digest);
      if (metadata.bytes !== info.size) throw new ArtifactIntegrityError(`Object metadata mismatch for ${digest}`);
      mediaType = metadata.mediaType;
    }
    const allocation = await this.ledger.acquire(paths.localPath, info.size, scope);
    if ("entry" in allocation) {
      const actual = await hashFile(allocation.entry.path);
      if (actual.digest !== digest || actual.bytes !== info.size) throw new ArtifactIntegrityError(`Cached object failed verification for ${digest}`);
      if (!sameObjectGeneration(info, await this.driver.stat(this.bucket, paths.gcsPath))) {
        throw new ArtifactIntegrityError(`Object changed while reading ${digest}`);
      }
      return { digest, bytes: info.size, mediaType, path: allocation.entry.path };
    }
    let temp: string | undefined;
    let published = false;
    try {
      temp = await this.tempPath();
      const handle = await fs.promises.open(temp, "wx");
      const hash = createHash("sha256");
      try {
        for (let start = 0; start < info.size; start += REMOTE_HASH_CHUNK_BYTES) {
          const end = Math.min(info.size, start + REMOTE_HASH_CHUNK_BYTES) - 1;
          const part = await this.driver.downloadRange(this.bucket, paths.gcsPath, { start, end }, info.generation);
          if (!part || part.byteLength !== end - start + 1) throw new ArtifactIntegrityError(`Object failed verification for ${digest}`);
          hash.update(part);
          let offset = 0;
          while (offset < part.byteLength) {
            const written = await handle.write(part, offset, part.byteLength - offset);
            if (written.bytesWritten < 1) throw new Error("Artifact cache write stopped");
            offset += written.bytesWritten;
          }
        }
      } finally { await handle.close(); }
      const current = await this.driver.stat(this.bucket, paths.gcsPath);
      if (!sameObjectGeneration(info, current) || `sha256:${hash.digest("hex")}` !== digest) {
        throw new ArtifactIntegrityError(`Object failed verification for ${digest}`);
      }
      await fs.promises.mkdir(path.dirname(paths.localPath), { recursive: true });
      await fs.promises.rename(temp, paths.localPath);
      temp = undefined;
      await this.ledger.publish(allocation.ticket, scope);
      published = true;
      return { digest, bytes: info.size, mediaType, path: paths.localPath };
    } finally {
      if (temp) await fs.promises.rm(temp, { force: true });
      if (!published) {
        await fs.promises.rm(paths.localPath, { force: true });
        await this.ledger.abandon(allocation.ticket);
      }
    }
  }

  private async tempPath(): Promise<string> {
    const dir = path.join(this.localCacheDir, ".tmp");
    await fs.promises.mkdir(dir, { recursive: true });
    return path.join(dir, `${randomUUID()}.tmp`);
  }

  put(source: Uint8Array | string, mediaType: string): Promise<StoredArtifact> {
    return this.perform(() => this.putInternal(source, mediaType));
  }

  private async putInternal(source: Uint8Array | string, mediaType: string): Promise<StoredArtifact> {
    if (this.immutableWrites || this.ledger.capped) return this.optimizedPut(source, mediaType);
    const temp = await this.tempPath();
    const check = await this.tempPath();
    try {
      if (typeof source === "string" && fs.existsSync(source)) await fs.promises.copyFile(source, temp);
      else await fs.promises.writeFile(temp, source);
      const { digest, bytes } = await hashFile(temp);
      const paths = this.resolveObjectPath(digest)!;
      const objectMetadata = { digest, mediaType, bytes: String(bytes) };
      await this.driver.uploadFile(this.bucket, paths.gcsPath, temp, { contentType: mediaType, metadata: objectMetadata });
      const downloaded = await this.driver.downloadToFile(this.bucket, paths.gcsPath, check);
      if (!downloaded) throw new ArtifactIntegrityError(`Uploaded object missing for ${digest}`);
      const remote = await hashFile(check);
      if (remote.digest !== digest || remote.bytes !== bytes) throw new ArtifactIntegrityError(`Uploaded object failed verification for ${digest}`);
      const meta: StoredMetadata = { digest, bytes, mediaType, createdAt: new Date().toISOString() };
      const metaJson = JSON.stringify(meta);
      await this.driver.upload(this.bucket, paths.gcsMetaPath, metaJson, { contentType: "application/json" });
      await fs.promises.mkdir(path.dirname(paths.localPath), { recursive: true });
      await fs.promises.rename(temp, paths.localPath);
      await fs.promises.writeFile(paths.localMetaPath, metaJson, "utf8");
      return { digest, bytes, mediaType, path: paths.localPath };
    } finally {
      await fs.promises.rm(temp, { force: true });
      await fs.promises.rm(check, { force: true });
    }
  }

  get(digest: ArtifactDigest): Promise<StoredArtifact | null> {
    return this.perform(() => this.getInternal(digest));
  }

  private async getInternal(digest: ArtifactDigest): Promise<StoredArtifact | null> {
    if (this.immutableWrites || this.ledger.capped) return this.optimizedGet(digest);
    const paths = this.resolveObjectPath(digest);
    if (!paths) return null;
    try {
      const meta = parseMetadata(await fs.promises.readFile(paths.localMetaPath, "utf8"), digest);
      const actual = await hashFile(paths.localPath);
      if (actual.digest === digest && actual.bytes === meta.bytes) {
        return { digest, bytes: actual.bytes, mediaType: meta.mediaType, path: paths.localPath };
      }
    } catch (error) {
      if (!isMissing(error) && !(error instanceof ArtifactIntegrityError)) throw error;
    }

    const remoteMeta = await this.driver.download(this.bucket, paths.gcsMetaPath);
    if (!remoteMeta) return null;
    const meta = parseMetadata(Buffer.from(remoteMeta.bytes).toString("utf8"), digest);
    const temp = await this.tempPath();
    try {
      const result = await this.driver.downloadToFile(this.bucket, paths.gcsPath, temp);
      if (!result) throw new ArtifactIntegrityError(`Published object missing for ${digest}`);
      const actual = await hashFile(temp);
      if (actual.digest !== digest || actual.bytes !== meta.bytes) throw new ArtifactIntegrityError(`Object failed verification for ${digest}`);
      await fs.promises.mkdir(path.dirname(paths.localPath), { recursive: true });
      await fs.promises.rename(temp, paths.localPath);
      await fs.promises.writeFile(paths.localMetaPath, JSON.stringify(meta), "utf8");
      return { digest, bytes: actual.bytes, mediaType: meta.mediaType, path: paths.localPath };
    } finally {
      await fs.promises.rm(temp, { force: true });
    }
  }

  verify(digest: ArtifactDigest): Promise<boolean> {
    return this.perform(() => this.verifyInternal(digest));
  }

  private async verifyInternal(digest: ArtifactDigest): Promise<boolean> {
    if (this.immutableWrites) {
      try { return (await this.immutableObject(digest, undefined, false)) !== null; }
      catch (error) {
        if (error instanceof ArtifactIntegrityError) return false;
        throw error;
      }
    }
    try {
      const paths = this.resolveObjectPath(digest);
      if (!paths) return false;
      const info = await this.driver.stat(this.bucket, paths.gcsPath);
      const marker = await this.markerContent(paths.gcsMetaPath, false);
      if (!info || marker === null) return false;
      const metadata = parseMetadata(marker, digest);
      return metadata.bytes === info.size && await this.remoteHash(paths.gcsPath, info, digest);
    } catch (error) {
      if (error instanceof ArtifactIntegrityError) return false;
      throw error;
    }
  }
}
