import * as fs from "node:fs";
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

export interface GcsStorageDriver {
 download(bucket: string, objectPath: string): Promise<{ bytes: Uint8Array; metadata: GcsObjectMetadata } | null>;
 downloadToFile(bucket: string, objectPath: string, localPath: string): Promise<GcsObjectMetadata | null>;
 upload(bucket: string, objectPath: string, data: Uint8Array | string, options?: GcsUploadOptions): Promise<{ generation: number }>;
 uploadFile(bucket: string, objectPath: string, localFilePath: string, options?: GcsUploadOptions): Promise<{ generation: number }>;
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

 async stat(bucket: string, objectPath: string): Promise<GcsObjectMetadata | null> {
  const cleanPath = objectPath.replace(/^\/+/, "");
  const entry = this.store.get(`${bucket}/${cleanPath}`);
  return entry ? { ...entry.metadata } : null;
 }

 async delete(bucket: string, objectPath: string, options?: GcsDeleteOptions): Promise<boolean> {
  const cleanPath = objectPath.replace(/^\/+/, "");
  const k = `${bucket}/${cleanPath}`;
  const existing = this.store.get(k);

  if (options?.precondition?.ifGenerationMatch !== undefined) {
   const expected = options.precondition.ifGenerationMatch;
   if (!existing || existing.metadata.generation !== expected) {
    const actual = existing ? existing.metadata.generation : 0;
    throw new GcsPreconditionError(`Precondition failed on delete: object ${k} expected generation ${expected} but found ${actual}`);
   }
  }

  if (!existing) {
   return false;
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
 private generationCounter = 1;

 constructor(baseDir: string) {
  this.baseDir = path.resolve(baseDir);
 }
 async download(bucket: string, objectPath: string): Promise<{ bytes: Uint8Array; metadata: GcsObjectMetadata } | null> {
  const localPath = path.join(this.baseDir, bucket, objectPath.replace(/^\/+/, ""));
  try {
   const bytes = await fs.promises.readFile(localPath);
   const st = await fs.promises.stat(localPath);
   return {
    bytes: new Uint8Array(bytes),
    metadata: {
     size: st.size,
     generation: this.generationCounter,
     updated: st.mtime.toISOString(),
    },
   };
  } catch {
   return null;
  }
 }

 async downloadToFile(bucket: string, objectPath: string, localPath: string): Promise<GcsObjectMetadata | null> {
  const source = path.join(this.baseDir, bucket, objectPath.replace(/^\/+/, ""));
  try {
   const st = await fs.promises.stat(source);
   await fs.promises.mkdir(path.dirname(localPath), { recursive: true });
   await fs.promises.copyFile(source, localPath);
   return { size: st.size, generation: this.generationCounter, updated: st.mtime.toISOString() };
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
  return { generation: ++this.generationCounter };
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
  return { generation: ++this.generationCounter };
 }

 async stat(bucket: string, objectPath: string): Promise<GcsObjectMetadata | null> {
  const localPath = path.join(this.baseDir, bucket, objectPath.replace(/^\/+/, ""));
  try {
   const st = await fs.promises.stat(localPath);
   return {
    size: st.size,
    generation: this.generationCounter,
    updated: st.mtime.toISOString(),
   };
  } catch {
   return null;
  }
 }

 async delete(bucket: string, objectPath: string): Promise<boolean> {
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
   deleteOpts.ifGenerationMatch = options.precondition.ifGenerationMatch;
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
