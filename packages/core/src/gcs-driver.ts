import * as fs from "node:fs";
import { createHash } from "node:crypto";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";
import { Storage } from "@google-cloud/storage";

export interface GcsObjectMetadata {
 readonly size: number;
 readonly contentType?: string | undefined;
 readonly metadata?: Record<string, string> | undefined;
 readonly generation: number;
 readonly updated: string;
}

export interface GcsUploadOptions {
 readonly contentType?: string | undefined;
 readonly metadata?: Record<string, string> | undefined;
 readonly precondition?: {
  readonly ifGenerationMatch?: number | undefined;
 } | undefined;
}

export interface GcsDeleteOptions {
 readonly precondition?: {
  readonly ifGenerationMatch?: number | undefined;
 } | undefined;
}

export interface GcsListOptions {
 readonly prefix: string;
 readonly startAfter?: string;
 readonly limit: number;
}
export interface GcsListedObject {
 readonly name: string;
 readonly generation: number;
}

export interface GcsStorageDriver {
 download(bucket: string, objectPath: string): Promise<{ bytes: Uint8Array; metadata: GcsObjectMetadata } | null>;
 /** Reads an inclusive range from one object generation, or null if it is absent. */
 downloadRange(bucket: string, objectPath: string, range: { readonly start: number; readonly end: number }, generation: number, signal?: AbortSignal): Promise<Uint8Array | null>;
 downloadToFile(bucket: string, objectPath: string, localPath: string): Promise<GcsObjectMetadata | null>;
 upload(bucket: string, objectPath: string, data: Uint8Array | string, options?: GcsUploadOptions): Promise<{ generation: number }>;
 uploadFile(bucket: string, objectPath: string, localFilePath: string, options?: GcsUploadOptions): Promise<{ generation: number }>;
 list?(bucket: string, options: GcsListOptions): Promise<readonly GcsListedObject[]>;
 stat(bucket: string, objectPath: string): Promise<GcsObjectMetadata | null>;
 delete(bucket: string, objectPath: string, options?: GcsDeleteOptions): Promise<boolean>;
}

export class GcsPreconditionError extends Error {
 readonly code = 412;
 constructor(message: string) {
  super(message);
  this.name = "GcsPreconditionError";
 }
}

interface ErrorWithCode {
 readonly code?: number | string | undefined;
 readonly message?: string | undefined;
}

function isErrorWithCode(err: unknown): err is ErrorWithCode {
 return typeof err === "object" && err !== null && ("code" in err || "message" in err);
}

function assertRange(range: { readonly start: number; readonly end: number }): void {
 if (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) || range.start < 0 || range.end < range.start) {
  throw new RangeError("Invalid object range");
 }
}

function assertListOptions(options: GcsListOptions): void {
 if (typeof options.prefix !== "string" || (options.startAfter !== undefined && typeof options.startAfter !== "string") ||
  !Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 1000) throw new RangeError("Invalid object listing");
}

function compareObjectNames(left: string, right: string): number {
 return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

function fileMetadata(stat: fs.BigIntStats): GcsObjectMetadata {
 const identity = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
 const generation = createHash("sha256").update(identity).digest().readUIntBE(0, 6);
 return { size: Number(stat.size), generation, updated: new Date(Number(stat.mtimeMs)).toISOString() };
}

/**
 * In-memory storage driver for deterministic tests and offline fixtures.
 * Faithfully implements GCS preconditions (ifGenerationMatch) and versioning.
 */
export class MemoryGcsStorageDriver implements GcsStorageDriver {
 private readonly store = new Map<string, { bytes: Uint8Array; metadata: GcsObjectMetadata }>();
 private generationCounter = 1;

 async download(bucket: string, objectPath: string): Promise<{ bytes: Uint8Array; metadata: GcsObjectMetadata } | null> {
  const cleanPath = objectPath.replace(/^\/+/, "");
  const entry = this.store.get(`${bucket}/${cleanPath}`);
  if (!entry) {
   return null;
  }
  return {
   bytes: new Uint8Array(entry.bytes),
   metadata: { ...entry.metadata },
  };
 }

 async downloadRange(bucket: string, objectPath: string, range: { readonly start: number; readonly end: number }, generation: number, signal?: AbortSignal): Promise<Uint8Array | null> {
  assertRange(range);
  signal?.throwIfAborted();
  const cleanPath = objectPath.replace(/^\/+/, "");
  const entry = this.store.get(`${bucket}/${cleanPath}`);
  if (!entry || entry.metadata.generation !== generation) return null;
  if (range.end >= entry.bytes.byteLength) throw new RangeError("Object range exceeds its size");
  return new Uint8Array(entry.bytes.subarray(range.start, range.end + 1));
 }

 async downloadToFile(bucket: string, objectPath: string, localPath: string): Promise<GcsObjectMetadata | null> {
  const result = await this.download(bucket, objectPath);
  if (!result) {
   return null;
  }
  await fs.promises.mkdir(path.dirname(localPath), { recursive: true });
  await fs.promises.writeFile(localPath, result.bytes);
  return result.metadata;
 }

 async upload(bucket: string, objectPath: string, data: Uint8Array | string, options?: GcsUploadOptions): Promise<{ generation: number }> {
  const cleanPath = objectPath.replace(/^\/+/, "");
  const k = `${bucket}/${cleanPath}`;
  const existing = this.store.get(k);

  if (options?.precondition?.ifGenerationMatch !== undefined) {
   const expected = options.precondition.ifGenerationMatch;
   if (expected === 0) {
    if (existing) {
     throw new GcsPreconditionError(`Precondition failed: object ${k} already exists with generation ${existing.metadata.generation}`);
    }
   } else if (!existing || existing.metadata.generation !== expected) {
    const actual = existing ? existing.metadata.generation : 0;
    throw new GcsPreconditionError(`Precondition failed: object ${k} expected generation ${expected} but found ${actual}`);
   }
  }

  const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : new Uint8Array(data);
  const generation = this.generationCounter++;
  const metadata: GcsObjectMetadata = {
   size: bytes.byteLength,
   contentType: options?.contentType ?? "application/octet-stream",
   metadata: options?.metadata ? { ...options.metadata } : undefined,
   generation,
   updated: new Date().toISOString(),
  };

  this.store.set(k, { bytes, metadata });
  return { generation };
 }

 async uploadFile(bucket: string, objectPath: string, localFilePath: string, options?: GcsUploadOptions): Promise<{ generation: number }> {
  const bytes = await fs.promises.readFile(localFilePath);
  return this.upload(bucket, objectPath, bytes, options);
 }

 async list(bucket: string, options: GcsListOptions): Promise<readonly GcsListedObject[]> {
  assertListOptions(options);
  const root = `${bucket}/`, prefix = options.prefix.replace(/^\/+/, "");
  const after = options.startAfter?.replace(/^\/+/, "");
  const entries: GcsListedObject[] = [];
  for (const [key, value] of this.store) {
   if (!key.startsWith(root)) continue;
   const name = key.slice(root.length);
   if (!name.startsWith(prefix) || (after !== undefined && compareObjectNames(name, after) <= 0)) continue;
   let low = 0, high = entries.length;
   while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (compareObjectNames(entries[middle]!.name, name) < 0) low = middle + 1; else high = middle;
   }
   if (low >= options.limit) continue;
   entries.splice(low, 0, { name, generation: value.metadata.generation });
   if (entries.length > options.limit) entries.pop();
  }
  return entries;
 }

 async stat(bucket: string, objectPath: string): Promise<GcsObjectMetadata | null> {
  const cleanPath = objectPath.replace(/^\/+/, "");
  const entry = this.store.get(`${bucket}/${cleanPath}`);
  return entry ? { ...entry.metadata } : null;
 }

 async delete(bucket: string, objectPath: string, options?: GcsDeleteOptions): Promise<boolean> {
  const cleanPath = objectPath.replace(/^\/+/, "");
  const k = `${bucket}/${cleanPath}`;
  const existing = this.store.get(k);

  if (!existing) {
   return false;
  }
  if (options?.precondition?.ifGenerationMatch !== undefined) {
   const expected = options.precondition.ifGenerationMatch;
   if (existing.metadata.generation !== expected) {
    throw new GcsPreconditionError(`Precondition failed on delete: object ${k} expected generation ${expected} but found ${existing.metadata.generation}`);
   }
  }
  this.store.delete(k);
  return true;
 }

 clear(): void {
  this.store.clear();
 }
}

/**
 * Local filesystem-backed storage driver for offline execution and CLI dry runs.
 */
export class FileSystemGcsStorageDriver implements GcsStorageDriver {
 readonly baseDir: string;

 constructor(baseDir: string) {
  this.baseDir = path.resolve(baseDir);
 }
 async download(bucket: string, objectPath: string): Promise<{ bytes: Uint8Array; metadata: GcsObjectMetadata } | null> {
  const localPath = path.join(this.baseDir, bucket, objectPath.replace(/^\/+/, ""));
  try {
   const bytes = await fs.promises.readFile(localPath);
   const st = await fs.promises.stat(localPath, { bigint: true });
   return { bytes: new Uint8Array(bytes), metadata: fileMetadata(st) };
  } catch {
   return null;
  }
 }

 async downloadRange(bucket: string, objectPath: string, range: { readonly start: number; readonly end: number }, generation: number, signal?: AbortSignal): Promise<Uint8Array | null> {
  assertRange(range);
  signal?.throwIfAborted();
  const source = path.join(this.baseDir, bucket, objectPath.replace(/^\/+/, ""));
  let file: fs.promises.FileHandle | undefined;
  try {
   file = await fs.promises.open(source, "r");
   signal?.throwIfAborted();
   const before = fileMetadata(await file.stat({ bigint: true }));
   if (before.generation !== generation) return null;
   if (range.end >= before.size) throw new RangeError("Object range exceeds its size");
   const bytes = new Uint8Array(range.end - range.start + 1);
   let offset = 0;
   while (offset < bytes.byteLength) {
    signal?.throwIfAborted();
    const read = await file.read(bytes, offset, bytes.byteLength - offset, range.start + offset);
    signal?.throwIfAborted();
    if (read.bytesRead === 0) return null;
    offset += read.bytesRead;
   }
   const after = fileMetadata(await file.stat({ bigint: true }));
   const current = fileMetadata(await fs.promises.stat(source, { bigint: true }));
   signal?.throwIfAborted();
   return after.generation === generation && current.generation === generation ? bytes : null;
  } catch (err) {
   if (isErrorWithCode(err) && err.code === "ENOENT") return null;
   throw err;
  } finally {
   await file?.close();
  }
 }

 async downloadToFile(bucket: string, objectPath: string, localPath: string): Promise<GcsObjectMetadata | null> {
  const source = path.join(this.baseDir, bucket, objectPath.replace(/^\/+/, ""));
  try {
   const st = await fs.promises.stat(source, { bigint: true });
   await fs.promises.mkdir(path.dirname(localPath), { recursive: true });
   await fs.promises.copyFile(source, localPath);
   return fileMetadata(st);
  } catch (err) {
   if (isErrorWithCode(err) && err.code === "ENOENT") return null;
   throw err;
  }
 }

 async upload(bucket: string, objectPath: string, data: Uint8Array | string, options?: GcsUploadOptions): Promise<{ generation: number }> {
  const localPath = path.join(this.baseDir, bucket, objectPath.replace(/^\/+/, ""));
  await fs.promises.mkdir(path.dirname(localPath), { recursive: true });
  const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
  try {
   await fs.promises.writeFile(localPath, bytes, options?.precondition?.ifGenerationMatch === 0 ? { flag: "wx" } : undefined);
  } catch (error) {
   if (options?.precondition?.ifGenerationMatch === 0 && isErrorWithCode(error) && error.code === "EEXIST") throw new GcsPreconditionError(`Object already exists: ${objectPath}`);
   throw error;
  }
  return { generation: fileMetadata(await fs.promises.stat(localPath, { bigint: true })).generation };
 }

 async uploadFile(bucket: string, objectPath: string, localFilePath: string, options?: GcsUploadOptions): Promise<{ generation: number }> {
  const destination = path.join(this.baseDir, bucket, objectPath.replace(/^\/+/, ""));
  await fs.promises.mkdir(path.dirname(destination), { recursive: true });
  try {
   await fs.promises.copyFile(localFilePath, destination, options?.precondition?.ifGenerationMatch === 0 ? fs.constants.COPYFILE_EXCL : 0);
  } catch (error) {
   if (options?.precondition?.ifGenerationMatch === 0 && isErrorWithCode(error) && error.code === "EEXIST") throw new GcsPreconditionError(`Object already exists: ${objectPath}`);
   throw error;
  }
  return { generation: fileMetadata(await fs.promises.stat(destination, { bigint: true })).generation };
 }

 async stat(bucket: string, objectPath: string): Promise<GcsObjectMetadata | null> {
  const localPath = path.join(this.baseDir, bucket, objectPath.replace(/^\/+/, ""));
  try {
   return fileMetadata(await fs.promises.stat(localPath, { bigint: true }));
  } catch {
   return null;
  }
 }

 async delete(bucket: string, objectPath: string, options?: GcsDeleteOptions): Promise<boolean> {
  if (options?.precondition?.ifGenerationMatch !== undefined) {
   throw new GcsPreconditionError("Filesystem delete cannot enforce a generation precondition");
  }
  const localPath = path.join(this.baseDir, bucket, objectPath.replace(/^\/+/, ""));
  try {
   await fs.promises.unlink(localPath);
   return true;
  } catch {
   return false;
  }
 }
}

/**
 * Production GCS driver backed by @google-cloud/storage.
 */
export class CloudGcsStorageDriver implements GcsStorageDriver {
 private readonly storage: Storage;

 constructor(storage?: Storage) {
  this.storage = storage ?? new Storage();
 }

 async download(bucket: string, objectPath: string): Promise<{ bytes: Uint8Array; metadata: GcsObjectMetadata } | null> {
  const file = this.storage.bucket(bucket).file(objectPath.replace(/^\/+/, ""));
  try {
   const [contents] = await file.download();
   const [meta] = await file.getMetadata();
   const metaContentType = typeof meta.contentType === "string" ? meta.contentType : undefined;
   const metaCustom = typeof meta.metadata === "object" && meta.metadata !== null ? (meta.metadata as Record<string, string>) : undefined;
   return {
    bytes: new Uint8Array(contents),
    metadata: {
     size: Number(meta.size ?? contents.byteLength),
     contentType: metaContentType,
     metadata: metaCustom,
     generation: Number(meta.generation ?? 0),
     updated: typeof meta.updated === "string" ? meta.updated : new Date().toISOString(),
    },
   };
  } catch (err: unknown) {
   if (isErrorWithCode(err) && (err.code === 404 || err.code === "404")) {
    return null;
   }
   throw err;
  }
 }

 async downloadRange(bucket: string, objectPath: string, range: { readonly start: number; readonly end: number }, generation: number, signal?: AbortSignal): Promise<Uint8Array | null> {
  assertRange(range);
  signal?.throwIfAborted();
  const file = this.storage.bucket(bucket).file(objectPath.replace(/^\/+/, ""), { generation });
  if (signal === undefined) {
   try {
    const [bytes] = await file.download({ start: range.start, end: range.end });
    return bytes;
   } catch (err: unknown) {
    if (isErrorWithCode(err) && (err.code === 404 || err.code === "404" || err.code === 412 || err.code === "412")) return null;
    throw err;
   }
  }
  const stream = file.createReadStream({ start: range.start, end: range.end });
  const abort = () => stream.destroy(signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"));
  signal.addEventListener("abort", abort, { once: true });
  try {
   const chunks: Buffer[] = [];
   for await (const chunk of stream) {
    signal.throwIfAborted();
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
   }
   signal.throwIfAborted();
   return Buffer.concat(chunks);
  } catch (err: unknown) {
   if (signal.aborted) signal.throwIfAborted();
   if (isErrorWithCode(err) && (err.code === 404 || err.code === "404" || err.code === 412 || err.code === "412")) return null;
   throw err;
  } finally {
   signal.removeEventListener("abort", abort);
   stream.destroy();
  }
 }

 async downloadToFile(bucket: string, objectPath: string, localPath: string): Promise<GcsObjectMetadata | null> {
  const file = this.storage.bucket(bucket).file(objectPath.replace(/^\/+/, ""));
  try {
   await fs.promises.mkdir(path.dirname(localPath), { recursive: true });
   await file.download({ destination: localPath });
   const [meta] = await file.getMetadata();
   const metaContentType = typeof meta.contentType === "string" ? meta.contentType : undefined;
   const metaCustom = typeof meta.metadata === "object" && meta.metadata !== null ? (meta.metadata as Record<string, string>) : undefined;
   return {
    size: Number(meta.size ?? 0),
    contentType: metaContentType,
    metadata: metaCustom,
    generation: Number(meta.generation ?? 0),
    updated: typeof meta.updated === "string" ? meta.updated : new Date().toISOString(),
   };
  } catch (err: unknown) {
   if (isErrorWithCode(err) && (err.code === 404 || err.code === "404")) {
    return null;
   }
   throw err;
  }
 }

 async upload(bucket: string, objectPath: string, data: Uint8Array | string, options?: GcsUploadOptions): Promise<{ generation: number }> {
  const file = this.storage.bucket(bucket).file(objectPath.replace(/^\/+/, ""));
  const saveOpts: {
   contentType?: string;
   metadata?: Record<string, unknown>;
   preconditionOpts?: { ifGenerationMatch?: number };
  } = {};

  if (options?.contentType) {
   saveOpts.contentType = options.contentType;
  }
  if (options?.metadata) {
   saveOpts.metadata = { metadata: options.metadata };
  }
  if (options?.precondition?.ifGenerationMatch !== undefined) {
   saveOpts.preconditionOpts = {
    ifGenerationMatch: options.precondition.ifGenerationMatch,
   };
  }

  const buffer = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
  try {
   await file.save(buffer, saveOpts);
   const [meta] = await file.getMetadata();
   return { generation: Number(meta.generation ?? 0) };
  } catch (err: unknown) {
   if (isErrorWithCode(err) && (err.code === 412 || err.code === "412")) {
    throw new GcsPreconditionError(err.message ?? "Precondition failed on GCS upload");
   }
   throw err;
  }
 }

 async uploadFile(bucket: string, objectPath: string, localFilePath: string, options?: GcsUploadOptions): Promise<{ generation: number }> {
  const file = this.storage.bucket(bucket).file(objectPath.replace(/^\/+/, ""));
  try {
   await pipeline(fs.createReadStream(localFilePath), file.createWriteStream({
    metadata: {
     ...(options?.contentType ? { contentType: options.contentType } : {}),
     ...(options?.metadata ? { metadata: options.metadata } : {}),
    },
    ...(options?.precondition?.ifGenerationMatch !== undefined
     ? { preconditionOpts: { ifGenerationMatch: options.precondition.ifGenerationMatch } }
     : {}),
   }));
   const [meta] = await file.getMetadata();
   return { generation: Number(meta.generation ?? 0) };
  } catch (err: unknown) {
   if (isErrorWithCode(err) && (err.code === 412 || err.code === "412")) {
    throw new GcsPreconditionError(err.message ?? "Precondition failed on GCS upload");
   }
   throw err;
  }
 }

 async list(bucket: string, options: GcsListOptions): Promise<readonly GcsListedObject[]> {
  assertListOptions(options);
  const prefix = options.prefix.replace(/^\/+/, ""), after = options.startAfter?.replace(/^\/+/, "");
  const result: GcsListedObject[] = [];
  const remote = this.storage.bucket(bucket);
  let pageToken: string | undefined;
  for (let pages = 0; pages < 4; pages++) {
   const [files, next] = await remote.getFiles({
    prefix, autoPaginate: false, maxResults: Math.min(options.limit + (after === undefined ? 0 : 1), 1000),
    ...(after === undefined ? {} : { startOffset: after }),
    ...(pageToken === undefined ? {} : { pageToken }),
   });
   for (const file of files) {
    if (!file.name.startsWith(prefix) || (after !== undefined && compareObjectNames(file.name, after) <= 0)) continue;
    const generation = Number(file.metadata.generation ?? 0);
    if (!Number.isSafeInteger(generation) || generation < 1) throw new GcsPreconditionError("Object listing returned an inexact generation");
    result.push({ name: file.name, generation });
    if (result.length === options.limit) return result;
   }
   const nextToken = next?.pageToken;
   if (!nextToken) return result;
   if (nextToken === pageToken) throw new Error("Object listing did not advance");
   pageToken = nextToken;
  }
  throw new Error("Object listing could not complete a bounded page");
 }

 async stat(bucket: string, objectPath: string): Promise<GcsObjectMetadata | null> {
  const file = this.storage.bucket(bucket).file(objectPath.replace(/^\/+/, ""));
  try {
   const [meta] = await file.getMetadata();
   const metaContentType = typeof meta.contentType === "string" ? meta.contentType : undefined;
   const metaCustom = typeof meta.metadata === "object" && meta.metadata !== null ? (meta.metadata as Record<string, string>) : undefined;
   return {
    size: Number(meta.size ?? 0),
    contentType: metaContentType,
    metadata: metaCustom,
    generation: Number(meta.generation ?? 0),
    updated: typeof meta.updated === "string" ? meta.updated : new Date().toISOString(),
   };
  } catch (err: unknown) {
   if (isErrorWithCode(err) && (err.code === 404 || err.code === "404")) {
    return null;
   }
   throw err;
  }
 }

 async delete(bucket: string, objectPath: string, options?: GcsDeleteOptions): Promise<boolean> {
  const file = this.storage.bucket(bucket).file(objectPath.replace(/^\/+/, ""));
  const deleteOpts: { ifGenerationMatch?: number } = {};
  if (options?.precondition?.ifGenerationMatch !== undefined) {
   const generation = options.precondition.ifGenerationMatch;
   if (!Number.isSafeInteger(generation) || generation < 0) throw new GcsPreconditionError("Invalid GCS delete generation");
   deleteOpts.ifGenerationMatch = generation;
  }
  try {
   await file.delete(deleteOpts);
   return true;
  } catch (err: unknown) {
   if (isErrorWithCode(err) && (err.code === 404 || err.code === "404")) {
    return false;
   }
   if (isErrorWithCode(err) && (err.code === 412 || err.code === "412")) {
    throw new GcsPreconditionError(err.message ?? "Precondition failed on GCS delete");
   }
   throw err;
  }
 }
}
