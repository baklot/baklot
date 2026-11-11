import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Storage, type StorageOptions } from "@google-cloud/storage";
import { DispatchLedgerStoreError, GcsDispatchLedgerStore } from "../src/dispatch-ledger-store.ts";
import { ExclusiveFileDispatchLedgerStore, MemoryDispatchLedgerStore } from "./dispatch-ledger-stores.ts";

const BYTES = new TextEncoder().encode('{"claim":"first"}');
const OTHER = new TextEncoder().encode('{"claim":"second"}');

function md5Of(bytes: Uint8Array): string {
  return createHash("md5").update(bytes).digest("base64");
}

async function failureOf(promise: Promise<unknown>): Promise<DispatchLedgerStoreError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof DispatchLedgerStoreError) return error;
    throw error;
  }
  throw new Error("expected the store to reject");
}

/** An error shaped like an SDK ApiError: the HTTP status sits in `code`. */
function sdkError(code?: number | string): Error {
  return Object.assign(new Error(`sdk error ${code ?? "without code"}`), code === undefined ? {} : { code });
}

type FailureKey = "getFiles:versions" | "getFiles:softDeleted" | "download" | "save";
type FakeState = "live" | "noncurrent" | "soft-deleted";

interface FakeRecord {
  readonly op: "getFiles" | "file" | "download" | "save" | "delete";
  readonly bucket: string;
  readonly options: unknown;
}

interface FakeObject {
  readonly bucket: string;
  readonly name: string;
  /** The generation the fake assigns. Reads address the object by it. */
  readonly id: number;
  readonly bytes: Uint8Array;
  /** The generation metadata reports. Tests replace it to seed malformed values. */
  reportedGeneration: unknown;
  /** The md5 metadata reports. Tests replace it to seed malformed values. */
  md5Hash: unknown;
  state: FakeState;
}

interface FakeMetadata {
  generation?: unknown;
  md5Hash?: unknown;
  timeDeleted?: string;
}

/**
 * Fake of the Storage client. It records the options each call receives and answers from seeded objects, so the
 * tests check the exact requests the store sends and how it maps each reply. Its retention follows GCS: a deleted
 * live object in a versioned bucket becomes noncurrent, a head deleted without versioning becomes soft-deleted,
 * and a soft-deleted generation is listed but cannot be downloaded (404).
 */
class FakeStorage {
  readonly records: FakeRecord[] = [];
  /** Maps the generation a save is answered with. Returning undefined leaves the reply without one. */
  saveGenerationReply: (generation: number) => unknown = (generation) => generation;
  private readonly objects: FakeObject[] = [];
  private readonly failures = new Map<FailureKey, unknown>();
  private generation = 1000;

  bucket(name: string): FakeBucket {
    return new FakeBucket(this, name);
  }

  /** The next call under this key throws error, once. */
  failOnce(key: FailureKey, error: unknown): void {
    this.failures.set(key, error);
  }

  seed(bucket: string, name: string, bytes: Uint8Array, state: FakeState, md5Hash: unknown = md5Of(bytes)): number {
    return this.add(bucket, name, bytes, state, md5Hash).id;
  }

  /** Seeds an object whose listing metadata is given as is, to test that malformed values fail closed. */
  seedRaw(
    bucket: string,
    name: string,
    bytes: Uint8Array,
    state: FakeState,
    metadata: { generation: unknown; md5Hash: unknown },
  ): number {
    const object = this.add(bucket, name, bytes, state, metadata.md5Hash);
    object.reportedGeneration = metadata.generation;
    return object.id;
  }

  optionsOf(op: FakeRecord["op"]): unknown[] {
    return this.records.filter((record) => record.op === op).map((record) => record.options);
  }

  liveGeneration(bucket: string, name: string): number | undefined {
    return this.objects.find((object) => object.bucket === bucket && object.name === name && object.state === "live")
      ?.id;
  }

  liveBytes(bucket: string, name: string): Uint8Array | undefined {
    return this.objects.find((object) => object.bucket === bucket && object.name === name && object.state === "live")
      ?.bytes;
  }

  /**
   * A delete with no generation. In a versioned bucket the live object becomes noncurrent, as GCS keeps it. Without
   * versioning it becomes soft-deleted.
   */
  deleteLive(bucket: string, name: string, versioned: boolean): void {
    const live = this.objects.find((object) => object.bucket === bucket && object.name === name && object.state === "live");
    if (!live) throw new Error(`deleteLive: no live object ${name}`);
    live.state = versioned ? "noncurrent" : "soft-deleted";
  }

  /** A delete of one noncurrent generation. Soft delete keeps it soft-deleted. */
  softDeleteGeneration(bucket: string, name: string, id: number): void {
    const version = this.objects.find((object) => object.bucket === bucket && object.name === name && object.id === id);
    if (!version || version.state !== "noncurrent") throw new Error(`softDeleteGeneration: no noncurrent ${id}`);
    version.state = "soft-deleted";
  }

  // Used by the fake's bucket and file objects.

  record(record: FakeRecord): void {
    this.records.push({ ...record, options: structuredClone(record.options) });
  }

  takeFailure(key: FailureKey): void {
    if (!this.failures.has(key)) return;
    const error = this.failures.get(key);
    this.failures.delete(key);
    throw error;
  }

  listFor(bucket: string, options: { prefix: string; versions?: boolean; softDeleted?: boolean }): FakeFile[] {
    return this.objects
      .filter((object) => object.bucket === bucket && object.name.startsWith(options.prefix))
      .filter((object) => {
        if (options.softDeleted) return object.state === "soft-deleted";
        if (object.state === "soft-deleted") return false;
        return options.versions === true || object.state === "live";
      })
      .map((object) => new FakeFile(this, bucket, object.name, undefined, {
        generation: object.reportedGeneration,
        md5Hash: object.md5Hash,
        ...(object.state === "noncurrent" ? { timeDeleted: "2026-11-01T00:00:00Z" } : {}),
      }));
  }

  /** A download of a soft-deleted generation finds nothing, as GCS answers 404. */
  findDownloadable(bucket: string, name: string, generation: string | undefined): FakeObject | undefined {
    return this.objects.find((object) => {
      if (object.bucket !== bucket || object.name !== name || object.state === "soft-deleted") return false;
      return generation === undefined ? object.state === "live" : String(object.id) === generation;
    });
  }

  /** Mirrors a simple upload. With ifGenerationMatch 0 it refuses when a live object exists. */
  insert(bucket: string, name: string, bytes: Uint8Array, createOnly: boolean): FakeObject {
    if (createOnly && this.liveGeneration(bucket, name) !== undefined) throw sdkError(412);
    return this.add(bucket, name, bytes, "live", md5Of(bytes));
  }

  private add(bucket: string, name: string, bytes: Uint8Array, state: FakeState, md5Hash: unknown): FakeObject {
    this.generation += 1;
    const object: FakeObject = {
      bucket,
      name,
      id: this.generation,
      bytes: new Uint8Array(bytes),
      reportedGeneration: this.generation,
      md5Hash,
      state,
    };
    this.objects.push(object);
    return object;
  }
}

class FakeBucket {
  constructor(
    private readonly storage: FakeStorage,
    readonly name: string,
  ) { }

  async getFiles(options: {
    prefix: string;
    versions?: boolean;
    softDeleted?: boolean;
    autoPaginate: boolean;
  }): Promise<[FakeFile[]]> {
    this.storage.record({ op: "getFiles", bucket: this.name, options });
    this.storage.takeFailure(options.softDeleted ? "getFiles:softDeleted" : "getFiles:versions");
    return [this.storage.listFor(this.name, options)];
  }

  file(name: string, options?: { generation?: string }): FakeFile {
    this.storage.record({ op: "file", bucket: this.name, options });
    return new FakeFile(this.storage, this.name, name, options?.generation);
  }
}

class FakeFile {
  metadata: FakeMetadata;

  constructor(
    private readonly storage: FakeStorage,
    private readonly bucket: string,
    readonly name: string,
    private readonly generation?: string,
    metadata: FakeMetadata = {},
  ) {
    this.metadata = metadata;
  }

  async download(): Promise<[Buffer]> {
    this.storage.record({ op: "download", bucket: this.bucket, options: this.generation });
    this.storage.takeFailure("download");
    const object = this.storage.findDownloadable(this.bucket, this.name, this.generation);
    if (!object) throw sdkError(404);
    return [Buffer.from(object.bytes)];
  }

  async save(data: Uint8Array, options: { preconditionOpts?: { ifGenerationMatch?: number }; validation?: unknown }): Promise<void> {
    this.storage.record({ op: "save", bucket: this.bucket, options });
    this.storage.takeFailure("save");
    const object = this.storage.insert(this.bucket, this.name, data, options.preconditionOpts?.ifGenerationMatch === 0);
    this.metadata = { generation: this.storage.saveGenerationReply(object.id) };
    // Mirrors the SDK's post-upload check. With validation on (the default), a reply without crc32c makes the SDK
    // delete the object it just wrote, with no generation, and fail. validation false skips both.
    if (options.validation !== false) {
      this.storage.record({ op: "delete", bucket: this.bucket, options: this.name });
      this.storage.deleteLive(this.bucket, this.name, true);
      throw Object.assign(new Error("FILE_NO_UPLOAD"), { code: "FILE_NO_UPLOAD" });
    }
  }
}

function setup(): { fake: FakeStorage; store: GcsDispatchLedgerStore } {
  const fake = new FakeStorage();
  return { fake, store: new GcsDispatchLedgerStore(fake as unknown as Storage) };
}

/** Generations the SDK cannot address exactly, or at all. None may reach a generation-specific request. */
const UNSAFE_GENERATIONS: readonly unknown[] = [
  "",
  "abc",
  "0",
  "-1",
  "01",
  "1.5",
  "9007199254740993",
  undefined,
  null,
  12.5,
  Number.NaN,
];

/** md5 metadata that is not canonical base64 of 16 bytes. */
const UNSAFE_MD5S: readonly unknown[] = [
  "",
  "not base64!!",
  "AAAA",
  "AAAAAAAAAAAAAAAAAAAAAAAA",
  "AAAAAAAAAAAAAAAAAAAAAB==",
  `${"A".repeat(40)}==`,
  null,
  undefined,
  12,
];

describe("GcsDispatchLedgerStore over a fake SDK", () => {
  describe("create", () => {
    it("calls save with exactly the create-only options and returns the generation as a string (S-a)", async () => {
      const { fake, store } = setup();
      const result = await store.create("ledger", "claims/1.json", BYTES);
      expect(fake.optionsOf("save")).toStrictEqual([
        { resumable: false, contentType: "application/json", validation: false, preconditionOpts: { ifGenerationMatch: 0 } },
      ]);
      expect(fake.optionsOf("delete")).toStrictEqual([]);
      const generation = fake.liveGeneration("ledger", "claims/1.json");
      expect(generation).toBeDefined();
      expect(result).toStrictEqual({ generation: String(generation) });
      expect(fake.liveBytes("ledger", "claims/1.json")).toStrictEqual(BYTES);
    });

    it("refuses while a live object exists, leaving that object's generation in place (S-d 412)", async () => {
      const { fake, store } = setup();
      const existing = fake.seed("ledger", "claims/1.json", OTHER, "live");
      const error = await failureOf(store.create("ledger", "claims/1.json", BYTES));
      expect(error.failure).toBe("precondition-failed");
      expect(fake.liveGeneration("ledger", "claims/1.json")).toBe(existing);
    });

    it("maps a 412 reply to precondition-failed (S-d)", async () => {
      const { fake, store } = setup();
      fake.failOnce("save", sdkError(412));
      expect((await failureOf(store.create("ledger", "claims/1.json", BYTES))).failure).toBe("precondition-failed");
    });

    it("maps a 404 reply to bucket-missing (S-d)", async () => {
      const { fake, store } = setup();
      fake.failOnce("save", sdkError(404));
      expect((await failureOf(store.create("ledger", "claims/1.json", BYTES))).failure).toBe("bucket-missing");
    });

    it("keeps any other SDK error as unavailable, with the cause (S-d)", async () => {
      const { fake, store } = setup();
      const cause = sdkError(500);
      fake.failOnce("save", cause);
      const error = await failureOf(store.create("ledger", "claims/1.json", BYTES));
      expect(error.failure).toBe("unavailable");
      expect(error.cause).toBe(cause);
    });

    it("fails closed to unavailable when the error carries no status, never precondition-failed", async () => {
      const { fake, store } = setup();
      fake.failOnce("save", sdkError());
      expect((await failureOf(store.create("ledger", "claims/1.json", BYTES))).failure).toBe("unavailable");
    });

    it("fails closed to unavailable on a non-numeric error code", async () => {
      const { fake, store } = setup();
      fake.failOnce("save", sdkError("ECONNRESET"));
      expect((await failureOf(store.create("ledger", "claims/1.json", BYTES))).failure).toBe("unavailable");
    });

    it("fails closed to unavailable when the write returns no generation", async () => {
      const { fake, store } = setup();
      fake.saveGenerationReply = () => undefined;
      expect((await failureOf(store.create("ledger", "claims/1.json", BYTES))).failure).toBe("unavailable");
    });

    it("models the SDK's unconditioned delete when validation is left on (control)", async () => {
      const { fake } = setup();
      const file = fake.bucket("ledger").file("claims/1.json");
      await expect(file.save(BYTES, { preconditionOpts: { ifGenerationMatch: 0 } })).rejects.toThrow("FILE_NO_UPLOAD");
      expect(fake.records.filter((record) => record.op === "delete")).toHaveLength(1);
      expect(fake.liveGeneration("ledger", "claims/1.json")).toBeUndefined();
    });

    for (const generation of UNSAFE_GENERATIONS) {
      it(`fails closed to unavailable when the write returns generation ${String(generation)} (S-d)`, async () => {
        const { fake, store } = setup();
        fake.saveGenerationReply = () => generation;
        expect((await failureOf(store.create("ledger", "claims/1.json", BYTES))).failure).toBe("unavailable");
      });
    }
  });

  describe("list", () => {
    it("lists versions, then soft-deleted objects, with exactly those options (S-b)", async () => {
      const { fake, store } = setup();
      const live = fake.seed("ledger", "claims/live.json", BYTES, "live");
      const noncurrent = fake.seed("ledger", "claims/old.json", OTHER, "noncurrent");
      const deleted = fake.seed("ledger", "claims/gone.json", BYTES, "soft-deleted");
      fake.seed("ledger", "other/outside.json", BYTES, "live");

      const listing = await store.list("ledger", "claims/");

      expect(fake.optionsOf("getFiles")).toStrictEqual([
        { prefix: "claims/", versions: true, autoPaginate: true },
        { prefix: "claims/", softDeleted: true, autoPaginate: true },
      ]);
      expect(listing).toStrictEqual({
        objects: [
          { name: "claims/live.json", generation: String(live), md5Hash: md5Of(BYTES), state: "live" },
          { name: "claims/old.json", generation: String(noncurrent), md5Hash: md5Of(OTHER), state: "noncurrent" },
          { name: "claims/gone.json", generation: String(deleted), md5Hash: md5Of(BYTES), state: "soft-deleted" },
        ],
        retainsDeleted: true,
      });
    });

    it("lists a deleted versioned live object as noncurrent, readable by generation, with no live object", async () => {
      const { fake, store } = setup();
      const generation = fake.seed("ledger", "claims/1.json", BYTES, "live");
      fake.deleteLive("ledger", "claims/1.json", true);

      expect(await store.list("ledger", "claims/")).toStrictEqual({
        objects: [{ name: "claims/1.json", generation: String(generation), md5Hash: md5Of(BYTES), state: "noncurrent" }],
        retainsDeleted: true,
      });
      expect(await store.readLive("ledger", "claims/1.json")).toBeNull();
      expect(await store.read("ledger", "claims/1.json", String(generation))).toStrictEqual(BYTES);
    });

    it("lists a head deleted without versioning as soft-deleted, and never downloads it (S-b)", async () => {
      const { fake, store } = setup();
      const generation = fake.seed("ledger", "claims/1.json", BYTES, "live");
      fake.deleteLive("ledger", "claims/1.json", false);

      expect(await store.list("ledger", "claims/")).toStrictEqual({
        objects: [{ name: "claims/1.json", generation: String(generation), md5Hash: md5Of(BYTES), state: "soft-deleted" }],
        retainsDeleted: true,
      });
      expect(await store.read("ledger", "claims/1.json", String(generation))).toBeNull();
      expect(await store.readLive("ledger", "claims/1.json")).toBeNull();
    });

    it("passes md5Hash through when it is canonical base64 of 16 bytes (S-b)", async () => {
      const { fake, store } = setup();
      const generation = fake.seed("ledger", "claims/live.json", BYTES, "live", md5Of(BYTES));
      const listing = await store.list("ledger", "claims/");
      expect(listing.objects).toStrictEqual([
        { name: "claims/live.json", generation: String(generation), md5Hash: md5Of(BYTES), state: "live" },
      ]);
    });

    for (const md5Hash of UNSAFE_MD5S) {
      it(`fails the whole listing as unavailable when an object's md5 is ${JSON.stringify(md5Hash)} (S-b)`, async () => {
        const { fake, store } = setup();
        fake.seed("ledger", "claims/good.json", BYTES, "live");
        fake.seedRaw("ledger", "claims/bad.json", OTHER, "live", { generation: "2000", md5Hash });
        const error = await failureOf(store.list("ledger", "claims/"));
        expect(error.failure).toBe("unavailable");
      });
    }

    it("fails the listing as unavailable when a soft-deleted object's md5 is missing (S-b)", async () => {
      const { fake, store } = setup();
      fake.seed("ledger", "claims/gone.json", BYTES, "soft-deleted", null);
      expect((await failureOf(store.list("ledger", "claims/"))).failure).toBe("unavailable");
    });

    for (const generation of UNSAFE_GENERATIONS) {
      it(`fails the listing as unavailable when an object's generation is ${String(generation)} (S-b)`, async () => {
        const { fake, store } = setup();
        fake.seedRaw("ledger", "claims/bad.json", BYTES, "live", { generation, md5Hash: md5Of(BYTES) });
        expect((await failureOf(store.list("ledger", "claims/"))).failure).toBe("unavailable");
      });
    }

    it("reports retainsDeleted false and adds no soft-deleted objects when the soft-delete query answers 400 (S-c)", async () => {
      const { fake, store } = setup();
      fake.seed("ledger", "claims/live.json", BYTES, "live");
      fake.seed("ledger", "claims/gone.json", BYTES, "soft-deleted");
      fake.failOnce("getFiles:softDeleted", sdkError(400));

      const listing = await store.list("ledger", "claims/");

      expect(listing.retainsDeleted).toBe(false);
      expect(listing.objects.map((object) => object.name)).toStrictEqual(["claims/live.json"]);
      expect(listing.objects.some((object) => object.state === "soft-deleted")).toBe(false);
    });

    it("maps a 404 from the versions listing to bucket-missing (S-d)", async () => {
      const { fake, store } = setup();
      fake.failOnce("getFiles:versions", sdkError(404));
      expect((await failureOf(store.list("ledger", "claims/"))).failure).toBe("bucket-missing");
    });

    it("maps a 404 from the soft-delete listing to bucket-missing (S-d)", async () => {
      const { fake, store } = setup();
      fake.failOnce("getFiles:softDeleted", sdkError(404));
      expect((await failureOf(store.list("ledger", "claims/"))).failure).toBe("bucket-missing");
    });

    it("keeps a versions-listing error as unavailable, with the cause (S-d)", async () => {
      const { fake, store } = setup();
      const cause = sdkError(500);
      fake.failOnce("getFiles:versions", cause);
      const error = await failureOf(store.list("ledger", "claims/"));
      expect(error.failure).toBe("unavailable");
      expect(error.cause).toBe(cause);
    });

    it("keeps a soft-delete listing error other than 400 as unavailable, never as retainsDeleted false", async () => {
      const { fake, store } = setup();
      const cause = sdkError(503);
      fake.failOnce("getFiles:softDeleted", cause);
      const error = await failureOf(store.list("ledger", "claims/"));
      expect(error.failure).toBe("unavailable");
      expect(error.cause).toBe(cause);
    });
  });

  describe("read", () => {
    it("reads the named generation and returns its bytes (S-e)", async () => {
      const { fake, store } = setup();
      const generation = fake.seed("ledger", "claims/1.json", BYTES, "live");
      expect(await store.read("ledger", "claims/1.json", String(generation))).toStrictEqual(BYTES);
      expect(fake.optionsOf("file")).toStrictEqual([{ generation: String(generation) }]);
    });

    it("returns null when that generation no longer exists (S-e 404)", async () => {
      const { fake, store } = setup();
      fake.seed("ledger", "claims/1.json", BYTES, "live");
      expect(await store.read("ledger", "claims/1.json", "999999")).toBeNull();
    });

    it("reads a noncurrent generation by number", async () => {
      const { fake, store } = setup();
      const generation = fake.seed("ledger", "claims/1.json", OTHER, "noncurrent");
      expect(await store.read("ledger", "claims/1.json", String(generation))).toStrictEqual(OTHER);
    });

    it("returns null for a soft-deleted generation, which GCS does not serve (S-e)", async () => {
      const { fake, store } = setup();
      const generation = fake.seed("ledger", "claims/1.json", BYTES, "noncurrent");
      fake.softDeleteGeneration("ledger", "claims/1.json", generation);
      expect(await store.read("ledger", "claims/1.json", String(generation))).toBeNull();
    });

    it("returns null when the head is soft-deleted between a listing and its read (S-e)", async () => {
      const { fake, store } = setup();
      const generation = fake.seed("ledger", "claims/1.json", BYTES, "live");
      expect((await store.list("ledger", "claims/")).objects[0]?.state).toBe("live");
      fake.deleteLive("ledger", "claims/1.json", false);
      expect(await store.read("ledger", "claims/1.json", String(generation))).toBeNull();
    });

    for (const generation of UNSAFE_GENERATIONS) {
      it(`rejects generation ${String(generation)} as unavailable before any SDK request (S-e)`, async () => {
        const { fake, store } = setup();
        fake.seed("ledger", "claims/1.json", BYTES, "live");
        const error = await failureOf(store.read("ledger", "claims/1.json", generation as string));
        expect(error.failure).toBe("unavailable");
        expect(fake.optionsOf("file")).toStrictEqual([]);
        expect(fake.optionsOf("download")).toStrictEqual([]);
      });
    }

    it("keeps any other read error as unavailable, with the cause (S-e)", async () => {
      const { fake, store } = setup();
      const generation = fake.seed("ledger", "claims/1.json", BYTES, "live");
      const cause = sdkError(500);
      fake.failOnce("download", cause);
      const error = await failureOf(store.read("ledger", "claims/1.json", String(generation)));
      expect(error.failure).toBe("unavailable");
      expect(error.cause).toBe(cause);
    });
  });

  describe("readLive", () => {
    it("reads the live object with no generation option (S-e)", async () => {
      const { fake, store } = setup();
      fake.seed("ledger", "claims/1.json", BYTES, "live");
      expect(await store.readLive("ledger", "claims/1.json")).toStrictEqual(BYTES);
      expect(fake.optionsOf("file")).toStrictEqual([undefined]);
    });

    it("returns null when no live object exists, even if a noncurrent one does (S-e 404)", async () => {
      const { fake, store } = setup();
      fake.seed("ledger", "claims/1.json", BYTES, "noncurrent");
      expect(await store.readLive("ledger", "claims/1.json")).toBeNull();
    });

    it("keeps any other read error as unavailable, with the cause (S-e)", async () => {
      const { fake, store } = setup();
      fake.seed("ledger", "claims/1.json", BYTES, "live");
      const cause = sdkError(500);
      fake.failOnce("download", cause);
      const error = await failureOf(store.readLive("ledger", "claims/1.json"));
      expect(error.failure).toBe("unavailable");
      expect(error.cause).toBe(cause);
    });
  });
});

describe("MemoryDispatchLedgerStore (test double)", () => {
  it("create is create-only, and generations are distinct", async () => {
    const store = new MemoryDispatchLedgerStore({ versioning: false, softDelete: false });
    const first = await store.create("ledger", "claims/1.json", BYTES);
    expect((await failureOf(store.create("ledger", "claims/1.json", OTHER))).failure).toBe("precondition-failed");
    const second = await store.create("ledger", "claims/2.json", OTHER);
    expect(second.generation).not.toBe(first.generation);
    expect(await store.readLive("ledger", "claims/1.json")).toStrictEqual(BYTES);
  });

  it("soft delete keeps a deleted object listed, but not downloadable", async () => {
    const store = new MemoryDispatchLedgerStore({ versioning: false, softDelete: true });
    const { generation } = await store.create("ledger", "claims/1.json", BYTES);
    store.deleteLive("ledger", "claims/1.json");
    expect(await store.readLive("ledger", "claims/1.json")).toBeNull();
    expect(await store.list("ledger", "claims/")).toStrictEqual({
      objects: [{ name: "claims/1.json", generation, md5Hash: md5Of(BYTES), state: "soft-deleted" }],
      retainsDeleted: true,
    });
    expect(await store.read("ledger", "claims/1.json", generation)).toBeNull();
  });

  it("a versioned delete under soft delete leaves the object noncurrent and readable, and a later generation delete soft-deletes it", async () => {
    const store = new MemoryDispatchLedgerStore({ versioning: true, softDelete: true });
    const { generation } = await store.create("ledger", "claims/1.json", BYTES);
    store.deleteLive("ledger", "claims/1.json");
    expect(await store.readLive("ledger", "claims/1.json")).toBeNull();
    expect(await store.list("ledger", "claims/")).toStrictEqual({
      objects: [{ name: "claims/1.json", generation, md5Hash: md5Of(BYTES), state: "noncurrent" }],
      retainsDeleted: true,
    });
    expect(await store.read("ledger", "claims/1.json", generation)).toStrictEqual(BYTES);

    store.deleteNoncurrent("ledger", "claims/1.json", generation);
    expect((await store.list("ledger", "claims/")).objects[0]?.state).toBe("soft-deleted");
    expect(await store.read("ledger", "claims/1.json", generation)).toBeNull();
  });

  it("without soft delete or versioning, a deleted object is gone", async () => {
    const store = new MemoryDispatchLedgerStore({ versioning: false, softDelete: false });
    const { generation } = await store.create("ledger", "claims/1.json", BYTES);
    store.deleteLive("ledger", "claims/1.json");
    expect(await store.list("ledger", "claims/")).toStrictEqual({ objects: [], retainsDeleted: false });
    expect(await store.read("ledger", "claims/1.json", generation)).toBeNull();
  });

  it("deleting a noncurrent generation under versioning alone drops it", async () => {
    const store = new MemoryDispatchLedgerStore({ versioning: true, softDelete: false });
    const { generation } = await store.create("ledger", "claims/1.json", BYTES);
    store.deleteLive("ledger", "claims/1.json");
    store.deleteNoncurrent("ledger", "claims/1.json", generation);
    expect(await store.list("ledger", "claims/")).toStrictEqual({ objects: [], retainsDeleted: false });
  });

  it("versioning keeps an overwritten generation as noncurrent and readable", async () => {
    const store = new MemoryDispatchLedgerStore({ versioning: true, softDelete: false });
    const first = (await store.create("ledger", "claims/1.json", BYTES)).generation;
    const second = store.overwrite("ledger", "claims/1.json", OTHER);
    expect(await store.list("ledger", "claims/")).toStrictEqual({
      objects: [
        { name: "claims/1.json", generation: first, md5Hash: md5Of(BYTES), state: "noncurrent" },
        { name: "claims/1.json", generation: second, md5Hash: md5Of(OTHER), state: "live" },
      ],
      retainsDeleted: false,
    });
    expect(await store.read("ledger", "claims/1.json", first)).toStrictEqual(BYTES);
  });

  it("reports retainsDeleted as configured, including a deliberately wrong report", async () => {
    const lying = new MemoryDispatchLedgerStore({ versioning: false, softDelete: false, reportRetainsDeleted: true });
    expect((await lying.list("ledger", "")).retainsDeleted).toBe(true);
  });

  it("throw-before-write leaves nothing behind, and the fault fires once", async () => {
    const store = new MemoryDispatchLedgerStore({ versioning: false, softDelete: false });
    store.failNextCreate("throw-before-write");
    expect((await failureOf(store.create("ledger", "claims/1.json", BYTES))).failure).toBe("unavailable");
    expect(await store.readLive("ledger", "claims/1.json")).toBeNull();
    await store.create("ledger", "claims/1.json", BYTES);
    expect(await store.readLive("ledger", "claims/1.json")).toStrictEqual(BYTES);
  });

  it("write-then-throw lands the write and still reports unavailable", async () => {
    const store = new MemoryDispatchLedgerStore({ versioning: false, softDelete: false });
    store.failNextCreate("write-then-throw");
    expect((await failureOf(store.create("ledger", "claims/1.json", BYTES))).failure).toBe("unavailable");
    expect(await store.readLive("ledger", "claims/1.json")).toStrictEqual(BYTES);
  });

  it("write-then-precondition lands the write and still reports precondition-failed", async () => {
    const store = new MemoryDispatchLedgerStore({ versioning: false, softDelete: false });
    store.failNextCreate("write-then-precondition");
    expect((await failureOf(store.create("ledger", "claims/1.json", BYTES))).failure).toBe("precondition-failed");
    expect(await store.readLive("ledger", "claims/1.json")).toStrictEqual(BYTES);
  });

  it("throw-then-readLive-fails fails the create and the next readLive, then recovers", async () => {
    const store = new MemoryDispatchLedgerStore({ versioning: false, softDelete: false });
    store.failNextCreate("throw-then-readLive-fails");
    expect((await failureOf(store.create("ledger", "claims/1.json", BYTES))).failure).toBe("unavailable");
    expect((await failureOf(store.readLive("ledger", "claims/1.json"))).failure).toBe("unavailable");
    expect(await store.readLive("ledger", "claims/1.json")).toBeNull();
  });

  it("list faults fire once", async () => {
    const store = new MemoryDispatchLedgerStore({ versioning: false, softDelete: false });
    store.failNextList("bucket-missing");
    expect((await failureOf(store.list("ledger", ""))).failure).toBe("bucket-missing");
    store.failNextList("unavailable");
    expect((await failureOf(store.list("ledger", ""))).failure).toBe("unavailable");
    expect(await store.list("ledger", "")).toStrictEqual({ objects: [], retainsDeleted: false });
  });

  it("nullReadOf returns null for a generation that exists", async () => {
    const store = new MemoryDispatchLedgerStore({ versioning: false, softDelete: false });
    const { generation } = await store.create("ledger", "claims/1.json", BYTES);
    store.nullReadOf("ledger", "claims/1.json", generation);
    expect(await store.read("ledger", "claims/1.json", generation)).toBeNull();
    expect(await store.readLive("ledger", "claims/1.json")).toStrictEqual(BYTES);
  });

  it("putForeign makes a later create fail with precondition-failed", async () => {
    const store = new MemoryDispatchLedgerStore({ versioning: false, softDelete: false });
    store.putForeign("ledger", "claims/1.json", OTHER);
    expect((await failureOf(store.create("ledger", "claims/1.json", BYTES))).failure).toBe("precondition-failed");
    expect(await store.readLive("ledger", "claims/1.json")).toStrictEqual(OTHER);
  });

  it("counts port calls only, not test mutators", async () => {
    const store = new MemoryDispatchLedgerStore({ versioning: true, softDelete: false });
    store.putForeign("ledger", "claims/1.json", BYTES);
    store.overwrite("ledger", "claims/1.json", OTHER);
    expect(store.calls).toStrictEqual({ list: 0, read: 0, readLive: 0, create: 0 });
    await store.create("ledger", "claims/2.json", BYTES);
    expect(store.calls.create).toBe(1);
  });
});

describe("ExclusiveFileDispatchLedgerStore (test double)", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-ledger-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("create is create-only, and readLive returns the bytes that won", async () => {
    const store = new ExclusiveFileDispatchLedgerStore(dir);
    await store.create("ledger", "claims/1.json", BYTES);
    expect((await failureOf(store.create("ledger", "claims/1.json", OTHER))).failure).toBe("precondition-failed");
    expect(await store.readLive("ledger", "claims/1.json")).toStrictEqual(BYTES);
    expect(fs.readdirSync(path.join(dir, ".staging"))).toStrictEqual([]);
  });

  it("list reports live objects with inode generations, md5 and retainsDeleted true", async () => {
    const store = new ExclusiveFileDispatchLedgerStore(dir);
    const first = await store.create("ledger", "claims/a.json", BYTES);
    const nested = await store.create("ledger", "claims/nested/b.json", OTHER);
    await store.create("ledger", "other/c.json", BYTES);

    const listing = await store.list("ledger", "claims/");
    const objects = [...listing.objects].sort((left, right) => left.name.localeCompare(right.name));

    expect(listing.retainsDeleted).toBe(true);
    expect(objects).toStrictEqual([
      { name: "claims/a.json", generation: first.generation, md5Hash: md5Of(BYTES), state: "live" },
      { name: "claims/nested/b.json", generation: nested.generation, md5Hash: md5Of(OTHER), state: "live" },
    ]);
  });

  it("read returns the bytes for the matching generation, and null otherwise", async () => {
    const store = new ExclusiveFileDispatchLedgerStore(dir);
    const { generation } = await store.create("ledger", "claims/1.json", BYTES);
    expect(await store.read("ledger", "claims/1.json", generation)).toStrictEqual(BYTES);
    expect(await store.read("ledger", "claims/1.json", "0")).toBeNull();
    expect(await store.read("ledger", "claims/missing.json", generation)).toBeNull();
  });

  it("rejects object names and bucket names that escape the store directory", async () => {
    const store = new ExclusiveFileDispatchLedgerStore(dir);
    await expect(store.create("ledger", "../escape.json", BYTES)).rejects.toThrow("escapes");
    await expect(store.create("ledger", "claims/../../escape.json", BYTES)).rejects.toThrow("escapes");
    await expect(store.list("Bad/Bucket", "")).rejects.toThrow("Invalid bucket");
  });

  it("lets exactly one of several processes create a contended object", async () => {
    const storesPath = fileURLToPath(new URL("./dispatch-ledger-stores.ts", import.meta.url));
    const script = `(async () => {
      const { ExclusiveFileDispatchLedgerStore } = await import(${JSON.stringify(storesPath)});
      const store = new ExclusiveFileDispatchLedgerStore(${JSON.stringify(dir)});
      try {
        await store.create("ledger", "claims/contended.json", new TextEncoder().encode("writer"));
        console.log("created");
      } catch (error) {
        console.log(error.failure ?? "other");
      }
    })();`;

    const outcomes = await Promise.all(
      Array.from({ length: 6 }, async () => {
        const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
        const [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        if (code !== 0) throw new Error(`child exited ${code}: ${stderr}`);
        return stdout.trim();
      }),
    );

    expect(outcomes.filter((outcome) => outcome === "created")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome === "precondition-failed")).toHaveLength(5);
    const listing = await new ExclusiveFileDispatchLedgerStore(dir).list("ledger", "claims/");
    expect(listing.objects.map((object) => object.name)).toStrictEqual(["claims/contended.json"]);
  }, 30_000);
});

/** Variables that would send the SDK's requests somewhere other than the loopback server. */
const TRAFFIC_ENV = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "STORAGE_EMULATOR_HOST",
] as const;

interface LoopbackRequest {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
}

interface LoopbackGcs {
  readonly endpoint: string;
  readonly requests: LoopbackRequest[];
  close(): Promise<void>;
}

/**
 * A GCS stand-in bound to 127.0.0.1 and nothing else. A simple upload is answered with object metadata that omits
 * crc32c and md5Hash, the reply shape that makes the SDK delete what it just wrote. Every other request gets 404.
 */
async function startLoopbackGcs(): Promise<LoopbackGcs> {
  const requests: LoopbackRequest[] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    requests.push({ method: req.method ?? "", path: url.pathname, query: url.searchParams });
    req.resume();
    req.on("end", () => {
      if (req.method === "POST" && url.pathname.startsWith("/upload/storage/v1/b/")) {
        const bucket = url.pathname.split("/")[5] ?? "";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          kind: "storage#object",
          bucket,
          name: url.searchParams.get("name") ?? "",
          generation: "7001",
          size: String(BYTES.length),
        }));
        return;
      }
      if (req.method === "DELETE" && url.pathname.startsWith("/storage/v1/b/")) {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", () => listening.resolve());
  await listening.promise;
  const { port } = server.address() as AddressInfo;
  return {
    endpoint: `http://127.0.0.1:${port}`,
    requests,
    close: () => {
      if (!server.listening) return Promise.resolve();
      const closed = Promise.withResolvers<void>();
      server.close((error) => (error ? closed.reject(error) : closed.resolve()));
      return closed.promise;
    },
  };
}

/**
 * The installed SDK pinned to the loopback endpoint. Auth is refused outright, so a credential lookup (which would
 * reach a metadata server) fails the test instead of leaving the machine.
 */
function loopbackStorage(endpoint: string): Storage {
  const refuse = (): never => {
    throw new Error("loopback test: the SDK attempted authentication");
  };
  const options: StorageOptions = {
    apiEndpoint: endpoint,
    projectId: "loopback-test",
    useAuthWithCustomEndpoint: false,
    authClient: { getRequestHeaders: refuse, authorizeRequest: refuse, request: refuse } as unknown as NonNullable<StorageOptions["authClient"]>,
    retryOptions: { autoRetry: false },
  };
  return new Storage(options);
}

describe("GcsDispatchLedgerStore over the installed SDK on loopback", () => {
  let saved: Array<[string, string | undefined]> = [];

  beforeEach(() => {
    saved = TRAFFIC_ENV.map((key): [string, string | undefined] => [key, process.env[key]]);
    for (const key of TRAFFIC_ENV) delete process.env[key];
  });

  afterEach(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("sends one upload and no DELETE with validation off, though the reply omits integrity metadata", async () => {
    const gcs = await startLoopbackGcs();
    try {
      expect(new URL(gcs.endpoint).hostname).toBe("127.0.0.1");
      const store = new GcsDispatchLedgerStore(loopbackStorage(gcs.endpoint));
      expect(await store.create("ledger", "claims/1.json", BYTES)).toStrictEqual({ generation: "7001" });
      expect(gcs.requests.map((request) => request.method)).toStrictEqual(["POST"]);
      const upload = gcs.requests[0]!;
      expect(upload.path).toBe("/upload/storage/v1/b/ledger/o");
      expect(upload.query.get("name")).toBe("claims/1.json");
      expect(upload.query.get("ifGenerationMatch")).toBe("0");
    } finally {
      await gcs.close();
    }
  });

  it("control: the old options send an unconditioned DELETE and fail when the reply omits integrity metadata", async () => {
    const gcs = await startLoopbackGcs();
    try {
      const file = loopbackStorage(gcs.endpoint).bucket("ledger").file("claims/1.json");
      const error: unknown = await file
        .save(Buffer.from(BYTES), {
          resumable: false,
          contentType: "application/json",
          preconditionOpts: { ifGenerationMatch: 0 },
        })
        .then(
          () => undefined,
          (caught: unknown) => caught,
        );
      expect((error as { code?: unknown } | undefined)?.code).toBe("FILE_NO_UPLOAD");
      expect(gcs.requests.map((request) => request.method)).toStrictEqual(["POST", "DELETE"]);
      const deletion = gcs.requests[1]!;
      expect(deletion.path.startsWith("/storage/v1/b/ledger/o/")).toBe(true);
      expect(deletion.query.has("generation")).toBe(false);
    } finally {
      await gcs.close();
    }
  });
});
