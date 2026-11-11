import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Storage } from "@google-cloud/storage";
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
  readonly op: "getFiles" | "file" | "save";
  readonly bucket: string;
  readonly options: unknown;
}

interface FakeObject {
  readonly bucket: string;
  readonly name: string;
  readonly generation: number;
  readonly bytes: Uint8Array;
  readonly md5Hash: string | null;
  readonly state: FakeState;
}

interface FakeMetadata {
  generation?: unknown;
  md5Hash?: string | null;
  timeDeleted?: string;
}

/**
 * Fake of the Storage client. It records the options each call receives and answers from seeded objects, so the
 * tests check the exact requests the store sends and how it maps each reply.
 */
class FakeStorage {
  readonly records: FakeRecord[] = [];
  /** When set, save leaves metadata.generation unset, as a response without one would. */
  omitSaveGeneration = false;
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

  seed(bucket: string, name: string, bytes: Uint8Array, state: FakeState, md5Hash: string | null = md5Of(bytes)): number {
    return this.add(bucket, name, bytes, state, md5Hash);
  }

  optionsOf(op: FakeRecord["op"]): unknown[] {
    return this.records.filter((record) => record.op === op).map((record) => record.options);
  }

  liveGeneration(bucket: string, name: string): number | undefined {
    return this.objects.find((object) => object.bucket === bucket && object.name === name && object.state === "live")
      ?.generation;
  }

  liveBytes(bucket: string, name: string): Uint8Array | undefined {
    return this.objects.find((object) => object.bucket === bucket && object.name === name && object.state === "live")
      ?.bytes;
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
        generation: object.generation,
        md5Hash: object.md5Hash,
        ...(object.state === "noncurrent" ? { timeDeleted: "2026-11-01T00:00:00Z" } : {}),
      }));
  }

  findObject(bucket: string, name: string, generation: string | undefined): FakeObject | undefined {
    return this.objects.find((object) => {
      if (object.bucket !== bucket || object.name !== name) return false;
      return generation === undefined ? object.state === "live" : String(object.generation) === generation;
    });
  }

  /** Mirrors a simple upload. With ifGenerationMatch 0 it refuses when a live object exists. */
  insert(bucket: string, name: string, bytes: Uint8Array, createOnly: boolean): number {
    if (createOnly && this.liveGeneration(bucket, name) !== undefined) throw sdkError(412);
    return this.add(bucket, name, bytes, "live", md5Of(bytes));
  }

  private add(bucket: string, name: string, bytes: Uint8Array, state: FakeState, md5Hash: string | null): number {
    this.generation += 1;
    this.objects.push({ bucket, name, generation: this.generation, bytes: new Uint8Array(bytes), md5Hash, state });
    return this.generation;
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
    this.storage.takeFailure("download");
    const object = this.storage.findObject(this.bucket, this.name, this.generation);
    if (!object) throw sdkError(404);
    return [Buffer.from(object.bytes)];
  }

  async save(data: Uint8Array, options: { preconditionOpts?: { ifGenerationMatch?: number } }): Promise<void> {
    this.storage.record({ op: "save", bucket: this.bucket, options });
    this.storage.takeFailure("save");
    const generation = this.storage.insert(this.bucket, this.name, data, options.preconditionOpts?.ifGenerationMatch === 0);
    this.metadata = this.storage.omitSaveGeneration ? {} : { generation };
  }
}

function setup(): { fake: FakeStorage; store: GcsDispatchLedgerStore } {
  const fake = new FakeStorage();
  return { fake, store: new GcsDispatchLedgerStore(fake as unknown as Storage) };
}

describe("GcsDispatchLedgerStore over a fake SDK", () => {
  describe("create", () => {
    it("calls save with exactly the create-only options and returns the generation as a string (S-a)", async () => {
      const { fake, store } = setup();
      const result = await store.create("ledger", "claims/1.json", BYTES);
      expect(fake.optionsOf("save")).toStrictEqual([
        { resumable: false, contentType: "application/json", preconditionOpts: { ifGenerationMatch: 0 } },
      ]);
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
      fake.omitSaveGeneration = true;
      expect((await failureOf(store.create("ledger", "claims/1.json", BYTES))).failure).toBe("unavailable");
    });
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

    it("passes md5Hash through as null when the listing has none (S-b)", async () => {
      const { fake, store } = setup();
      const generation = fake.seed("ledger", "claims/live.json", BYTES, "live", null);
      const listing = await store.list("ledger", "claims/");
      expect(listing.objects).toStrictEqual([
        { name: "claims/live.json", generation: String(generation), md5Hash: null, state: "live" },
      ]);
    });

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

  it("soft delete keeps a deleted object for listing and generation reads", async () => {
    const store = new MemoryDispatchLedgerStore({ versioning: false, softDelete: true });
    const { generation } = await store.create("ledger", "claims/1.json", BYTES);
    store.deleteLive("ledger", "claims/1.json");
    expect(await store.readLive("ledger", "claims/1.json")).toBeNull();
    expect(await store.list("ledger", "claims/")).toStrictEqual({
      objects: [{ name: "claims/1.json", generation, md5Hash: md5Of(BYTES), state: "soft-deleted" }],
      retainsDeleted: true,
    });
    expect(await store.read("ledger", "claims/1.json", generation)).toStrictEqual(BYTES);
  });

  it("without soft delete or versioning, a deleted object is gone", async () => {
    const store = new MemoryDispatchLedgerStore({ versioning: false, softDelete: false });
    const { generation } = await store.create("ledger", "claims/1.json", BYTES);
    store.deleteLive("ledger", "claims/1.json");
    expect(await store.list("ledger", "claims/")).toStrictEqual({ objects: [], retainsDeleted: false });
    expect(await store.read("ledger", "claims/1.json", generation)).toBeNull();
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
