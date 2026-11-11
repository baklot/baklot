import { Storage, type File } from "@google-cloud/storage";

/** A version as the ledger sees it: the one live object, retained overwrites, and retained deletions. */
export type DispatchLedgerObjectState = "live" | "noncurrent" | "soft-deleted";

export interface DispatchLedgerObject {
  readonly name: string;
  /** Decimal string of the object generation. */
  readonly generation: string;
  /**
   * Base64 md5 of the bytes. The GCS store never returns null: an object whose listing lacks a valid md5 fails the
   * whole listing as unavailable.
   */
  readonly md5Hash: string | null;
  readonly state: DispatchLedgerObjectState;
}

export interface DispatchLedgerListing {
  readonly objects: readonly DispatchLedgerObject[];
  /** true only when deleted and overwritten versions are retained (GCS: a soft-delete policy is in force) */
  readonly retainsDeleted: boolean;
}

export type DispatchLedgerStoreFailure = "precondition-failed" | "bucket-missing" | "unavailable";

export class DispatchLedgerStoreError extends Error {
  readonly failure: DispatchLedgerStoreFailure;
  override readonly cause: unknown;

  constructor(failure: DispatchLedgerStoreFailure, message: string, cause?: unknown) {
    super(message);
    this.name = "DispatchLedgerStoreError";
    this.failure = failure;
    this.cause = cause;
  }
}

export interface DispatchLedgerStore {
  /** Every version under prefix: live, noncurrent, and soft-deleted where the bucket retains them. */
  list(bucket: string, prefix: string): Promise<DispatchLedgerListing>;
  /**
   * The bytes of exactly that generation. Null when that generation no longer exists or is soft-deleted, because
   * GCS does not serve a soft-deleted generation. Rejects an absent or malformed generation without a request.
   */
  read(bucket: string, name: string, generation: string): Promise<Uint8Array | null>;
  /** The live object's bytes. Null when no live object exists. */
  readLive(bucket: string, name: string): Promise<Uint8Array | null>;
  /** Create-only write. Fails with precondition-failed when a live object already exists. */
  create(bucket: string, name: string, bytes: Uint8Array): Promise<{ readonly generation: string }>;
}

/**
 * HTTP status carried by an SDK error. Any error without a recognisable status returns undefined, so every
 * caller that maps statuses falls through to unavailable.
 */
function statusOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const { code } = error;
  if (typeof code === "number") return code;
  if (typeof code === "string" && /^\d+$/.test(code)) return Number(code);
  return undefined;
}

/** A canonical positive decimal integer, as GCS writes generations. */
const GENERATION = /^[1-9][0-9]*$/;
/** Base64 of 16 bytes: 22 symbols and "==" padding. */
const MD5_BASE64 = /^[A-Za-z0-9+/]{22}==$/;

/**
 * The generation as a string the SDK can address, or undefined. It must be a canonical positive decimal integer
 * that is exact as a JS number. A number is accepted only when its decimal form passes the same test.
 */
function generationOf(value: unknown): string | undefined {
  const text = typeof value === "number" ? String(value) : value;
  if (typeof text !== "string" || !GENERATION.test(text) || !Number.isSafeInteger(Number(text))) return undefined;
  return text;
}

/** The md5 as canonical base64 of exactly 16 bytes, or undefined. */
function md5Of(value: unknown): string | undefined {
  if (typeof value !== "string" || !MD5_BASE64.test(value)) return undefined;
  const bytes = Buffer.from(value, "base64");
  return bytes.length === 16 && bytes.toString("base64") === value ? value : undefined;
}

function unavailable(message: string, cause: unknown): DispatchLedgerStoreError {
  return new DispatchLedgerStoreError("unavailable", message, cause);
}

function listFailure(bucket: string, error: unknown): DispatchLedgerStoreError {
  if (statusOf(error) === 404) {
    return new DispatchLedgerStoreError("bucket-missing", `Bucket not found: ${bucket}`, error);
  }
  return unavailable(`List of bucket ${bucket} failed`, error);
}

function toObject(file: File, state: DispatchLedgerObjectState): DispatchLedgerObject {
  const { generation, md5Hash } = file.metadata;
  const pinned = generationOf(generation);
  const md5 = md5Of(md5Hash);
  // Fail closed: an object the ledger cannot pin or verify fails the listing rather than being dropped or guessed.
  if (pinned === undefined || md5 === undefined) {
    throw unavailable(`Listing of ${file.name} has no valid generation or md5Hash`, undefined);
  }
  return { name: file.name, generation: pinned, md5Hash: md5, state };
}

/** GCS-backed ledger store. All state lives in the bucket; nothing is read from or written to Git. */
export class GcsDispatchLedgerStore implements DispatchLedgerStore {
  private readonly storage: Storage;

  constructor(storage?: Storage) {
    this.storage = storage ?? new Storage();
  }

  async list(bucketName: string, prefix: string): Promise<DispatchLedgerListing> {
    const bucket = this.storage.bucket(bucketName);
    let versioned: File[];
    try {
      [versioned] = await bucket.getFiles({ prefix, versions: true, autoPaginate: true });
    } catch (error) {
      throw listFailure(bucketName, error);
    }
    const objects: DispatchLedgerObject[] = versioned.map((file) =>
      toObject(file, file.metadata.timeDeleted ? "noncurrent" : "live"));
    let softDeleted: File[] = [];
    let retainsDeleted = true;
    try {
      [softDeleted] = await bucket.getFiles({ prefix, softDeleted: true, autoPaginate: true });
    } catch (error) {
      // 400: the bucket has no soft-delete policy, so deleted versions are not retained and none are listed.
      if (statusOf(error) !== 400) throw listFailure(bucketName, error);
      retainsDeleted = false;
    }
    objects.push(...softDeleted.map((file) => toObject(file, "soft-deleted")));
    return { objects, retainsDeleted };
  }

  async read(bucketName: string, name: string, generation: string): Promise<Uint8Array | null> {
    // Refuse before any generation-specific request: an absent or malformed generation must never reach the SDK,
    // which would drop it and download the live object.
    const pinned = generationOf(generation);
    if (pinned === undefined) throw unavailable(`Read of ${name} refused: generation is not a safe integer`, undefined);
    try {
      const [bytes] = await this.storage.bucket(bucketName).file(name, { generation: pinned }).download();
      return new Uint8Array(bytes);
    } catch (error) {
      if (statusOf(error) === 404) return null;
      throw unavailable(`Read of ${name} generation ${pinned} failed`, error);
    }
  }

  async readLive(bucketName: string, name: string): Promise<Uint8Array | null> {
    try {
      const [bytes] = await this.storage.bucket(bucketName).file(name).download();
      return new Uint8Array(bytes);
    } catch (error) {
      if (statusOf(error) === 404) return null;
      throw unavailable(`Live read of ${name} failed`, error);
    }
  }

  async create(bucketName: string, name: string, bytes: Uint8Array): Promise<{ readonly generation: string }> {
    const file = this.storage.bucket(bucketName).file(name);
    try {
      // One request: resumable is off, and ifGenerationMatch 0 admits the write only when no live object exists.
      // validation false turns off the SDK's post-upload integrity check. With it on, a reply without crc32c makes the
      // SDK delete the object it just wrote, with no generation, and then fail. The ledger's post-write snapshot then
      // reads the bytes by generation and checks them against the listed md5 and the expected sha256.
      await file.save(Buffer.from(bytes), {
        resumable: false,
        contentType: "application/json",
        validation: false,
        preconditionOpts: { ifGenerationMatch: 0 },
      });
    } catch (error) {
      const status = statusOf(error);
      if (status === 412) throw new DispatchLedgerStoreError("precondition-failed", `Object already exists: ${name}`, error);
      if (status === 404) throw new DispatchLedgerStoreError("bucket-missing", `Bucket not found for ${name}`, error);
      throw unavailable(`Create of ${name} failed`, error);
    }
    // The simple upload fills file.metadata from its response. A write whose generation cannot be pinned is not a
    // success: it may have landed, so the caller must treat the outcome as unknown.
    const generation = generationOf(file.metadata.generation);
    if (generation === undefined) throw unavailable(`Create of ${name} returned no valid generation`, undefined);
    return { generation };
  }
}
