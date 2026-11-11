import { Storage, type File } from "@google-cloud/storage";

/** A version as the ledger sees it: the one live object, retained overwrites, and retained deletions. */
export type DispatchLedgerObjectState = "live" | "noncurrent" | "soft-deleted";

export interface DispatchLedgerObject {
  readonly name: string;
  /** Decimal string of the object generation. */
  readonly generation: string;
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
  /** The bytes of exactly that generation. Null only when that generation no longer exists. */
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
  return {
    name: file.name,
    generation: String(generation),
    md5Hash: typeof md5Hash === "string" ? md5Hash : null,
    state,
  };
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
    try {
      const [softDeleted] = await bucket.getFiles({ prefix, softDeleted: true, autoPaginate: true });
      objects.push(...softDeleted.map((file) => toObject(file, "soft-deleted")));
      return { objects, retainsDeleted: true };
    } catch (error) {
      // 400: the bucket has no soft-delete policy, so deleted versions are not retained and none are listed.
      if (statusOf(error) === 400) return { objects, retainsDeleted: false };
      throw listFailure(bucketName, error);
    }
  }

  async read(bucketName: string, name: string, generation: string): Promise<Uint8Array | null> {
    try {
      const [bytes] = await this.storage.bucket(bucketName).file(name, { generation }).download();
      return new Uint8Array(bytes);
    } catch (error) {
      if (statusOf(error) === 404) return null;
      throw unavailable(`Read of ${name} generation ${generation} failed`, error);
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
      await file.save(Buffer.from(bytes), {
        resumable: false,
        contentType: "application/json",
        preconditionOpts: { ifGenerationMatch: 0 },
      });
    } catch (error) {
      const status = statusOf(error);
      if (status === 412) throw new DispatchLedgerStoreError("precondition-failed", `Object already exists: ${name}`, error);
      if (status === 404) throw new DispatchLedgerStoreError("bucket-missing", `Bucket not found for ${name}`, error);
      throw unavailable(`Create of ${name} failed`, error);
    }
    // The simple upload fills file.metadata from its response. A write without a generation cannot be pinned, so it is not a success.
    const generation: unknown = file.metadata.generation;
    if (typeof generation !== "string" && typeof generation !== "number") {
      throw unavailable(`Create of ${name} returned no generation`, undefined);
    }
    return { generation: String(generation) };
  }
}
