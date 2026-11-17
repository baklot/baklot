import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Writable } from "node:stream";
import type { Storage } from "@google-cloud/storage";
import { digestBytes } from "../src/fingerprint.ts";
import { CloudGcsStorageDriver, FileSystemGcsStorageDriver, MemoryGcsStorageDriver } from "../src/gcs-driver.ts";
import { ArtifactCacheCapacityError, ArtifactCacheRootActive, ArtifactCacheRootClosing, ArtifactCacheRootExists, ArtifactCacheRootShared, ArtifactCacheRootUnknown, ArtifactScopeRequired, ArtifactStoreDisposed, GcsArtifactStore, artifactCacheRoots, destroyPrivateArtifactCacheRoot, holdArtifactScope, withArtifactScope } from "../src/gcs-store.ts";
import { createArtifactStore, FileSystemArtifactStore } from "../src/store.ts";
import type { ArtifactDigest } from "../src/domain.ts";

// These controls exercise Date.now-backed deadlines against the platform clock.
async function expectCapacityRefusalWithin500ms(reservation: Promise<unknown>): Promise<void> {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(new Error("Capacity refusal did not settle promptly")), 500);
  try {
    await expect(Promise.race([reservation, timeout.promise])).rejects.toBeInstanceOf(ArtifactCacheCapacityError);
  } finally {
    clearTimeout(timer);
  }
}

describe("GcsArtifactStore", () => {
  let driver: MemoryGcsStorageDriver;
  let tempDir: string;
  const BUCKET = "test-artifact-bucket";

  beforeEach(async () => {
    driver = new MemoryGcsStorageDriver();
    tempDir = path.join(os.tmpdir(), `backlot-gcs-store-${crypto.randomUUID()}`);
    await fs.promises.mkdir(tempDir, { recursive: true });
  });

  afterEach(async () => {
    driver.clear();
    await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => { });
  });

  it("puts bytes into local cache and GCS, then gets and verifies them", async () => {
    const store = new GcsArtifactStore({
      bucket: BUCKET,
      storageDriver: driver,
      localCacheDir: tempDir,
    });

    const payload = "Sample video constituent frame data";
    const artifact = await store.put(payload, "text/plain");

    expect(artifact.digest.startsWith("sha256:")).toBe(true);
    expect(artifact.mediaType).toBe("text/plain");
    expect(artifact.bytes).toBe(Buffer.byteLength(payload));
    expect(fs.existsSync(artifact.path)).toBe(true);

    // Verify stored object in GCS driver
    const colonIndex = artifact.digest.indexOf(":");
    const algo = artifact.digest.slice(0, colonIndex);
    const hex = artifact.digest.slice(colonIndex + 1);
    const first2 = hex.slice(0, 2);
    const gcsPath = `store/${algo}/${first2}/${hex}`;

    const gcsObject = await driver.download(BUCKET, gcsPath);
    expect(gcsObject).not.toBeNull();
    expect(Buffer.from(gcsObject!.bytes).toString("utf8")).toBe(payload);

    // Verify through store API
    const isVerified = await store.verify(artifact.digest);
    expect(isVerified).toBe(true);

    // Get artifact
    const retrieved = await store.get(artifact.digest);
    expect(retrieved).not.toBeNull();
    expect(retrieved?.digest).toBe(artifact.digest);
    expect(retrieved?.bytes).toBe(artifact.bytes);
  });

  it("re-populates local cache from GCS on local cache miss", async () => {
    const store1 = new GcsArtifactStore({
      bucket: BUCKET,
      storageDriver: driver,
      localCacheDir: path.join(tempDir, "client1"),
    });

    const store2 = new GcsArtifactStore({
      bucket: BUCKET,
      storageDriver: driver,
      localCacheDir: path.join(tempDir, "client2"),
    });

    const data = "Shared video cut bytes";
    const putResult = await store1.put(data, "video/mp4");

    // store2 starts with completely empty local cache
    const fetched = await store2.get(putResult.digest);
    expect(fetched).not.toBeNull();
    expect(fetched?.digest).toBe(putResult.digest);
    expect(fetched?.mediaType).toBe("video/mp4");
    expect(fs.existsSync(fetched!.path)).toBe(true);

    const verified = await store2.verify(putResult.digest);
    expect(verified).toBe(true);
  });

  it("createArtifactStore stays local for developer runs and routes to GCS when configured", () => {
    // Local developer run: no bucket passed, no env set
    const originalEnv = process.env.BACKLOT_STORAGE_BUCKET;
    delete process.env.BACKLOT_STORAGE_BUCKET;
    delete process.env.GCS_BUCKET;

    const localStore = createArtifactStore(tempDir);
    expect(localStore instanceof FileSystemArtifactStore).toBe(true);

    // Hosted account run: bucket passed via options
    const hostedStore = createArtifactStore({
      bucket: "hosted-account-bucket",
      baseDir: tempDir,
      storageDriver: driver,
    });
    expect(hostedStore instanceof GcsArtifactStore).toBe(true);

    // Hosted account run via environment
    process.env.BACKLOT_STORAGE_BUCKET = "env-bucket";
    const envStore = createArtifactStore(tempDir);
    expect(envStore instanceof GcsArtifactStore).toBe(true);

    if (originalEnv) {
      process.env.BACKLOT_STORAGE_BUCKET = originalEnv;
    } else {
      delete process.env.BACKLOT_STORAGE_BUCKET;
    }
  });

  it("passes metadata and generation preconditions to the cloud file stream", async () => {
    let streamOptions: Record<string, unknown> | undefined;
    const chunks: Buffer[] = [];
    const file = {
      createWriteStream(options: Record<string, unknown>) {
        streamOptions = options;
        return new Writable({
          write(chunk, _encoding, callback) {
            chunks.push(Buffer.from(chunk));
            callback();
          },
        });
      },
      async getMetadata() { return [{ generation: "42" }]; },
    };
    const sdk = { bucket: () => ({ file: () => file }) } as unknown as Storage;
    const cloud = new CloudGcsStorageDriver(sdk);
    const source = path.join(tempDir, "cloud-source");
    await fs.promises.writeFile(source, "streamed content");
    expect(await cloud.uploadFile(BUCKET, "object", source, {
      contentType: "video/mp4",
      metadata: { digest: "sha256:example" },
      precondition: { ifGenerationMatch: 0 },
    })).toEqual({ generation: 42 });
    expect(Buffer.concat(chunks).toString()).toBe("streamed content");
    expect(streamOptions).toEqual({
      metadata: { contentType: "video/mp4", metadata: { digest: "sha256:example" } },
      preconditionOpts: { ifGenerationMatch: 0 },
    });
  });

  it("streams a local file through the filesystem driver and restores it after cache eviction", async () => {
    const storage = new FileSystemGcsStorageDriver(path.join(tempDir, "remote"));
    const store = new GcsArtifactStore({ bucket: BUCKET, storageDriver: storage, localCacheDir: path.join(tempDir, "cache") });
    const source = path.join(tempDir, "large.bin");
    const handle = await fs.promises.open(source, "w");
    try {
      const chunk = Buffer.alloc(1024 * 1024, 0xa7);
      for (let i = 0; i < 12; i++) await handle.write(chunk);
    } finally {
      await handle.close();
    }
    const artifact = await store.put(source, "video/mp4");
    await fs.promises.rm(path.join(tempDir, "cache"), { recursive: true, force: true });
    const restored = await store.get(artifact.digest);
    expect(restored?.bytes).toBe(12 * 1024 * 1024);
    expect(restored?.mediaType).toBe("video/mp4");
    expect(await fs.promises.readFile(restored!.path)).toEqual(await fs.promises.readFile(source));
  });

  it("does not return corrupted cache bytes and repairs them from GCS", async () => {
    const store = new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: tempDir });
    const artifact = await store.put("original", "text/plain");
    await fs.promises.writeFile(artifact.path, "corrupted");
    const restored = await store.get(artifact.digest);
    expect(await fs.promises.readFile(restored!.path, "utf8")).toBe("original");
  });

  it("rejects corrupted remote bytes rather than publishing them to the cache", async () => {
    const store = new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: tempDir });
    const artifact = await store.put("original", "text/plain");
    const hex = artifact.digest.slice(7);
    await driver.upload(BUCKET, `store/sha256/${hex.slice(0, 2)}/${hex}`, "corrupted");
    await fs.promises.rm(artifact.path);
    await expect(store.get(artifact.digest)).rejects.toThrow("failed verification");
    expect(await store.verify(artifact.digest)).toBe(false);
    expect(fs.existsSync(artifact.path)).toBe(false);
  });

  it("does not publish an upload that fails remote verification", async () => {
    class CorruptingDriver extends MemoryGcsStorageDriver {
      override async uploadFile(bucket: string, objectPath: string, localFilePath: string) {
        await super.uploadFile(bucket, objectPath, localFilePath);
        return super.upload(bucket, objectPath, "corrupted");
      }
    }
    const remote = new CorruptingDriver();
    const store = new GcsArtifactStore({ bucket: BUCKET, storageDriver: remote, localCacheDir: tempDir });
    await expect(store.put("original", "text/plain")).rejects.toThrow("failed verification");
    const hex = new Bun.CryptoHasher("sha256").update("original").digest("hex");
    expect(await store.get(`sha256:${hex}` as ArtifactDigest)).toBeNull();
    expect(await fs.promises.readdir(path.join(store.localCacheDir, ".tmp"))).toEqual([]);
  });

  it("filesystem driver honors create-only preconditions for bytes and files", async () => {
    const storage = new FileSystemGcsStorageDriver(path.join(tempDir, "remote"));
    const source = path.join(tempDir, "source");
    await fs.promises.writeFile(source, "second");
    await storage.upload(BUCKET, "first", "original", { precondition: { ifGenerationMatch: 0 } });
    await expect(storage.uploadFile(BUCKET, "first", source, { precondition: { ifGenerationMatch: 0 } })).rejects.toThrow("already exists");
    expect(Buffer.from((await storage.download(BUCKET, "first"))!.bytes).toString()).toBe("original");
    await storage.uploadFile(BUCKET, "second", source, { precondition: { ifGenerationMatch: 0 } });
    await expect(storage.upload(BUCKET, "second", "replacement", { precondition: { ifGenerationMatch: 0 } })).rejects.toThrow("already exists");
    expect(Buffer.from((await storage.download(BUCKET, "second"))!.bytes).toString()).toBe("second");
  });

  it("uses create-only writes and reuses verified content and marker concurrently", async () => {
    class CreatorOnlyDriver extends MemoryGcsStorageDriver {
      creates = 0;
      override async upload(bucket: string, objectPath: string, data: Uint8Array | string, options?: Parameters<MemoryGcsStorageDriver["upload"]>[3]) {
        if (options?.precondition?.ifGenerationMatch !== 0) throw new Error("create-only permission required");
        this.creates++;
        return super.upload(bucket, objectPath, data, options);
      }
      override async delete(): Promise<boolean> { throw new Error("delete forbidden"); }
    }
    const remote = new CreatorOnlyDriver();
    const make = (name: string) => new GcsArtifactStore({ bucket: BUCKET, storageDriver: remote, localCacheDir: path.join(tempDir, name), prefix: "store-v2", immutableWrites: true });
    const [first, second] = await Promise.all([make("a").put("same bytes", "application/octet-stream"), make("b").put("same bytes", "application/octet-stream")]);
    expect(first.digest).toBe(second.digest);
    const hex = first.digest.slice(7), objectPath = `store-v2/sha256/${hex.slice(0, 2)}/${hex}`;
    const content = await remote.stat(BUCKET, objectPath), marker = await remote.stat(BUCKET, `${objectPath}.meta.json`);
    expect(content).not.toBeNull();
    expect(marker).not.toBeNull();
    await make("c").put("same bytes", "application/octet-stream");
    expect((await remote.stat(BUCKET, objectPath))?.generation).toBe(content?.generation);
    expect((await remote.stat(BUCKET, `${objectPath}.meta.json`))?.generation).toBe(marker?.generation);
    expect(remote.creates).toBeGreaterThanOrEqual(2);
    expect(await remote.stat(BUCKET, `store/sha256/${hex.slice(0, 2)}/${hex}`)).toBeNull();
  });

  it("refuses conflicting bytes, content metadata and markers without rewriting", async () => {
    const make = (name: string) => new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: path.join(tempDir, name), prefix: "store-v2", immutableWrites: true });
    const payload = "source bytes", hex = new Bun.CryptoHasher("sha256").update(payload).digest("hex");
    const objectPath = `store-v2/sha256/${hex.slice(0, 2)}/${hex}`;
    const metadata = { digest: `sha256:${hex}`, mediaType: "text/plain", bytes: String(payload.length) };
    await driver.upload(BUCKET, objectPath, "wrong bytes", { contentType: "text/plain", metadata });
    const generation = (await driver.stat(BUCKET, objectPath))!.generation;
    await expect(make("bytes").put(payload, "text/plain")).rejects.toThrow("failed verification");
    expect((await driver.stat(BUCKET, objectPath))?.generation).toBe(generation);
    await driver.upload(BUCKET, objectPath, payload, { contentType: "text/html", metadata });
    await expect(make("metadata").put(payload, "text/plain")).rejects.toThrow("metadata mismatch");
    await driver.upload(BUCKET, objectPath, payload, { contentType: "text/plain", metadata: { ...metadata, bytes: "0" } });
    await expect(make("custom-metadata").put(payload, "text/plain")).rejects.toThrow("metadata mismatch");
    await driver.upload(BUCKET, objectPath, payload, { contentType: "text/plain", metadata });
    await driver.upload(BUCKET, `${objectPath}.meta.json`, "forged", { contentType: "application/json" });
    const markerGeneration = (await driver.stat(BUCKET, `${objectPath}.meta.json`))!.generation;
    await expect(make("marker").put(payload, "text/plain")).rejects.toThrow("marker mismatch");
    expect((await driver.stat(BUCKET, `${objectPath}.meta.json`))?.generation).toBe(markerGeneration);
  });

  it("does not trust a cached immutable object after remote metadata changes", async () => {
    const store = new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: tempDir, prefix: "store-v2", immutableWrites: true });
    const item = await store.put("stable bytes", "text/plain");
    const hex = item.digest.slice(7), objectPath = `store-v2/sha256/${hex.slice(0, 2)}/${hex}`;
    await driver.upload(BUCKET, objectPath, "stable bytes", { contentType: "text/html", metadata: { digest: item.digest, mediaType: "text/plain", bytes: String(item.bytes) } });
    await expect(store.get(item.digest)).rejects.toThrow("metadata mismatch");
    expect(await store.verify(item.digest)).toBe(false);
  });

  it("adopts and verifies a generation-pinned immutable object without local files", async () => {
    const store = new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: tempDir, prefix: "store-v2", immutableWrites: true });
    const bytes = Buffer.from("review media");
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}` as ArtifactDigest;
    const hex = digest.slice(7);
    const object = `store-v2/sha256/${hex.slice(0, 2)}/${hex}`;
    await driver.upload(BUCKET, object, bytes, {
      contentType: "image/png",
      metadata: { digest, mediaType: "image/png", bytes: String(bytes.length) },
      precondition: { ifGenerationMatch: 0 },
    });
    const metadata = await driver.stat(BUCKET, object);

    expect(await store.adoptExisting(digest, "image/png")).toBe(true);
    const marker = await driver.download(BUCKET, `${object}.meta.json`);
    expect(marker?.metadata.contentType).toBe("application/json");
    expect(JSON.parse(Buffer.from(marker!.bytes).toString("utf8"))).toEqual({
      digest, bytes: bytes.length, mediaType: "image/png", createdAt: metadata!.updated,
    });
    expect(await store.verify(digest)).toBe(true);
    expect(await fs.promises.readdir(tempDir)).toEqual([]);
  });

  it("does not adopt missing, inconsistent, or replaced objects", async () => {
    const store = new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: tempDir, prefix: "store-v2", immutableWrites: true });
    const bytes = Buffer.from("expected");
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}` as ArtifactDigest;
    const hex = digest.slice(7);
    const object = `store-v2/sha256/${hex.slice(0, 2)}/${hex}`;
    expect(await store.adoptExisting(digest, "image/png")).toBe(false);
    const candidates: Array<{ data: Buffer; contentType: string; metadata: Record<string, string> }> = [
      { data: bytes, contentType: "image/jpeg", metadata: { digest, mediaType: "image/png", bytes: String(bytes.length) } },
      { data: bytes, contentType: "image/png", metadata: { digest, mediaType: "image/png", bytes: String(bytes.length), extra: "not allowed" } },
      { data: bytes, contentType: "image/png", metadata: { digest, mediaType: "image/png", bytes: "1" } },
      { data: Buffer.from("not-the-expected-content"), contentType: "image/png", metadata: { digest, mediaType: "image/png", bytes: "24" } },
    ];
    for (const candidate of candidates) {
      await driver.upload(BUCKET, object, candidate.data, { contentType: candidate.contentType, metadata: candidate.metadata });
      const refused = await store.adoptExisting(digest, "image/png").then(value => !value, () => true);
      expect(refused).toBe(true);
      expect(await driver.download(BUCKET, `${object}.meta.json`)).toBeNull();
    }
    expect(await fs.promises.readdir(tempDir)).toEqual([]);
  });

  it("refuses an immutable marker that does not match its object's metadata", async () => {
    const store = new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: tempDir, prefix: "store-v2", immutableWrites: true });
    const bytes = Buffer.from("content");
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}` as ArtifactDigest;
    const hex = digest.slice(7);
    const object = `store-v2/sha256/${hex.slice(0, 2)}/${hex}`;
    await driver.upload(BUCKET, object, bytes, { contentType: "image/png", metadata: { digest, mediaType: "image/png", bytes: String(bytes.length) } });
    await driver.upload(BUCKET, `${object}.meta.json`, "{}", { contentType: "application/json" });
    const refused = await store.adoptExisting(digest, "image/png").then(value => !value, () => true);
    expect(refused).toBe(true);
    expect(await store.verify(digest)).toBe(false);
    expect(await fs.promises.readdir(tempDir)).toEqual([]);
  });

  it("does not adopt an object replaced while its generation is being verified", async () => {
    const bytes = Buffer.from("content");
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}` as ArtifactDigest;
    const hex = digest.slice(7);
    const object = `store-v2/sha256/${hex.slice(0, 2)}/${hex}`;
    const replacement = new class extends MemoryGcsStorageDriver {
      override async downloadRange(bucket: string, objectPath: string, range: { readonly start: number; readonly end: number }, generation: number, signal?: AbortSignal) {
        await this.upload(bucket, objectPath, Buffer.from("changed"), { contentType: "image/png", metadata: { digest, mediaType: "image/png", bytes: String(bytes.length) } });
        return super.downloadRange(bucket, objectPath, range, generation, signal);
      }
    }();
    await replacement.upload(BUCKET, object, bytes, { contentType: "image/png", metadata: { digest, mediaType: "image/png", bytes: String(bytes.length) } });
    const store = new GcsArtifactStore({ bucket: BUCKET, storageDriver: replacement, localCacheDir: tempDir, prefix: "store-v2", immutableWrites: true });
    const refused = await store.adoptExisting(digest, "image/png").then(value => !value, () => true);
    expect(refused).toBe(true);
    expect(await replacement.download(BUCKET, `${object}.meta.json`)).toBeNull();
    expect(await fs.promises.readdir(tempDir)).toEqual([]);
  });

  it("keeps a returned path pinned past its deadline until an explicit consumer hold settles", async () => {
    const store = new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: tempDir, prefix: "store-v2", immutableWrites: true, cache: { maxBytes: 8, requireScope: true } });
    const consumer = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<string>();
    const first = withArtifactScope({ untilMs: 0 }, async () => {
      const item = await store.put("abcdefgh", "text/plain");
      holdArtifactScope(consumer.promise);
      ready.resolve(item.path);
    });
    const firstPath = await ready.promise;
    await expect(withArtifactScope({ untilMs: Date.now() + 30 }, async () => store.put("12345678", "text/plain"))).rejects.toBeInstanceOf(ArtifactCacheCapacityError);
    expect(fs.existsSync(firstPath)).toBe(true);
    expect(await fs.promises.readFile(firstPath, "utf8")).toBe("abcdefgh");
    consumer.resolve();
    await first;
    await withArtifactScope({ untilMs: 0 }, async () => {
      const next = await store.put("12345678", "text/plain");
      expect(await fs.promises.readFile(next.path, "utf8")).toBe("12345678");
      expect(fs.existsSync(firstPath)).toBe(false);
    });
  });

  it("pins a cached get until its scope's deferred consumer finishes", async () => {
    const store = new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: tempDir, prefix: "store-v2", immutableWrites: true, cache: { maxBytes: 8, requireScope: true } });
    const seed = await withArtifactScope({ untilMs: 0 }, async () => store.put("abcdefgh", "text/plain"));
    const consumer = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<string>();
    const reader = withArtifactScope({ untilMs: 0 }, async () => {
      const item = await store.get(seed.digest);
      if (!item) throw new Error("seed is missing");
      holdArtifactScope(consumer.promise);
      ready.resolve(item.path);
    });
    const file = await ready.promise;
    await expect(withArtifactScope({ untilMs: Date.now() + 30 }, async () => store.put("12345678", "text/plain"))).rejects.toBeInstanceOf(ArtifactCacheCapacityError);
    expect(await fs.promises.readFile(file, "utf8")).toBe("abcdefgh");
    consumer.resolve();
    await reader;
    await withArtifactScope({ untilMs: 0 }, async () => store.put("12345678", "text/plain"));
    expect(fs.existsSync(file)).toBe(false);
  });

  it("keeps a live handler's pins after its response hold has already settled", async () => {
    const store = new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: tempDir, prefix: "store-v2", immutableWrites: true, cache: { maxBytes: 8, requireScope: true } });
    const handler = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<string>();
    const first = withArtifactScope({ untilMs: 0 }, async () => {
      const item = await store.put("abcdefgh", "text/plain");
      holdArtifactScope(Promise.resolve());
      ready.resolve(item.path);
      await handler.promise;
    });
    const firstPath = await ready.promise;
    await expect(withArtifactScope({ untilMs: Date.now() + 30 }, async () => store.put("12345678", "text/plain"))).rejects.toBeInstanceOf(ArtifactCacheCapacityError);
    expect(fs.existsSync(firstPath)).toBe(true);
    handler.resolve();
    await first;
    await withArtifactScope({ untilMs: 0 }, async () => store.put("12345678", "text/plain"));
    expect(fs.existsSync(firstPath)).toBe(false);
  });

  it("keeps an already-open file readable after its unpinned path is evicted", async () => {
    const store = new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: tempDir, prefix: "store-v2", immutableWrites: true, cache: { maxBytes: 8, requireScope: true } });
    const { item, handle } = await withArtifactScope({ untilMs: 0 }, async () => {
      const item = await store.put("abcdefgh", "text/plain");
      return { item, handle: await fs.promises.open(item.path, "r") };
    });
    try {
      await withArtifactScope({ untilMs: 0 }, async () => store.put("12345678", "text/plain"));
      expect(fs.existsSync(item.path)).toBe(false);
      const bytes = Buffer.alloc(8);
      expect((await handle.read(bytes, 0, bytes.length, 0)).bytesRead).toBe(8);
      expect(bytes.toString()).toBe("abcdefgh");
    } finally {
      await handle.close();
    }
  });

  it("fails self-deadlocking nested requests immediately and rejects unscoped use", async () => {
    const store = new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: tempDir, prefix: "store-v2", immutableWrites: true, cache: { maxBytes: 8, requireScope: true } });
    await expect(store.put("x", "text/plain")).rejects.toBeInstanceOf(ArtifactScopeRequired);
    await expect(store.get(`sha256:${"0".repeat(64)}` as ArtifactDigest)).rejects.toBeInstanceOf(ArtifactScopeRequired);
    expect(() => holdArtifactScope(Promise.resolve())).toThrow(ArtifactScopeRequired);
    await withArtifactScope({ untilMs: Date.now() + 60_000 }, async () => {
      const item = await store.put("abcdefgh", "text/plain");
      const before = Date.now();
      await expect(withArtifactScope({ untilMs: Date.now() + 60_000 }, async () => store.put("x", "text/plain"))).rejects.toBeInstanceOf(ArtifactCacheCapacityError);
      expect(Date.now() - before).toBeLessThan(1000);
      expect(await fs.promises.readFile(item.path, "utf8")).toBe("abcdefgh");
    });
  });

  it("refuses a nested reservation held by its own adopted credit immediately", async () => {
    const store = new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: tempDir, prefix: "store-v2", immutableWrites: true, cache: { maxBytes: 8, requireScope: true } });
    const capacity = await store.reserveCapacity(8, 0);
    await withArtifactScope({ untilMs: 0, capacity }, async () => {
      await expectCapacityRefusalWithin500ms(store.reserveCapacity(1, Date.now() + 10_000));
    });
  });

  it("counts a partially converted credit and its pinned entry exactly once each", async () => {
    const store = new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: tempDir, prefix: "store-v2", immutableWrites: true, cache: { maxBytes: 8, requireScope: true } });
    const capacity = await store.reserveCapacity(6, 0);
    await withArtifactScope({ untilMs: 0, capacity }, async () => {
      await store.put("abcd", "text/plain");
      await expectCapacityRefusalWithin500ms(store.reserveCapacity(3, Date.now() + 10_000));
      const boundary = await store.reserveCapacity(2, 0);
      expect(boundary.bytes).toBe(2);
      boundary.release();
    });
  });

  it("counts adopted credits across ancestor scopes without rejecting the exact boundary", async () => {
    const store = new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: tempDir, prefix: "store-v2", immutableWrites: true, cache: { maxBytes: 8, requireScope: true } });
    const parent = await store.reserveCapacity(3, 0);
    await withArtifactScope({ untilMs: 0, capacity: parent }, async () => {
      const child = await store.reserveCapacity(3, 0);
      await withArtifactScope({ untilMs: 0, capacity: child }, async () => {
        await withArtifactScope({ untilMs: 0 }, async () => {
          await expectCapacityRefusalWithin500ms(store.reserveCapacity(3, Date.now() + 10_000));
          const boundary = await store.reserveCapacity(2, 0);
          expect(boundary.bytes).toBe(2);
          boundary.release();
        });
      });
    });
  });

  it("waits for a foreign scope's credit and only times out at its own deadline", async () => {
    const store = new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: tempDir, prefix: "store-v2", immutableWrites: true, cache: { maxBytes: 8, requireScope: true } });
    for (const releaseBeforeDeadline of [true, false]) {
      const capacity = await store.reserveCapacity(8, 0);
      const release = Promise.withResolvers<void>();
      const ready = Promise.withResolvers<void>();
      const owner = withArtifactScope({ untilMs: 0, capacity }, async () => {
        ready.resolve();
        await release.promise;
      });
      await ready.promise;
      try {
        const deadline = Date.now() + 2000;
        const pending = withArtifactScope({ untilMs: deadline }, async () => store.reserveCapacity(1, deadline));
        let settled = false;
        void pending.then((value) => { settled = true; value.release(); }, () => { settled = true; });
        // This observation distinguishes a genuine wait from immediate self-refusal.
        await Bun.sleep(50);
        expect(settled).toBe(false);
        if (releaseBeforeDeadline) {
          release.resolve();
          await owner;
          expect((await pending).bytes).toBe(1);
        } else {
          await expect(pending).rejects.toBeInstanceOf(ArtifactCacheCapacityError);
          expect(Date.now()).toBeGreaterThanOrEqual(deadline);
        }
      } finally {
        release.resolve();
        await owner;
      }
    }
  });

  it("ignores another ledger's credit and an already released credit", async () => {
    const options = { bucket: BUCKET, storageDriver: driver, prefix: "store-v2", immutableWrites: true, cache: { maxBytes: 8, requireScope: true } } as const;
    const first = new GcsArtifactStore({ ...options, localCacheDir: path.join(tempDir, "first") });
    const second = new GcsArtifactStore({ ...options, localCacheDir: path.join(tempDir, "second") });
    const capacity = await first.reserveCapacity(8, 0);
    await withArtifactScope({ untilMs: 0, capacity }, async () => {
      const otherLedger = await second.reserveCapacity(8, 0);
      expect(otherLedger.bytes).toBe(8);
      otherLedger.release();
      capacity.release();
      const released = await first.reserveCapacity(8, 0);
      expect(released.bytes).toBe(8);
      released.release();
    });
  });

  it("converts reserved credit once, and cache hits do not consume the remaining credit", async () => {
    const options = { maxBytes: 8, requireScope: true };
    const store = new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: tempDir, prefix: "store-v2", immutableWrites: true, cache: options });
    const second = new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: tempDir, prefix: "store-v2", immutableWrites: true, cache: options });
    expect(second.localCacheDir).toBe(store.localCacheDir);
    const alias = path.join(tempDir, "alias");
    await fs.promises.symlink(tempDir, alias, "dir");
    const throughAlias = new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: alias, prefix: "store-v2", immutableWrites: true, cache: options });
    expect(throughAlias.localCacheDir).toBe(store.localCacheDir);
    expect(() => new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: tempDir, prefix: "store-v2", immutableWrites: true, cache: { maxBytes: 9, requireScope: true } })).toThrow("Conflicting");
    const capacity = await store.reserveCapacity(8, Date.now() + 1000);
    await withArtifactScope({ untilMs: 0, capacity }, async () => {
      const first = await store.put("abcd", "text/plain");
      const hit = await second.get(first.digest);
      expect(hit?.path).toBe(first.path);
      const other = await second.put("efgh", "text/plain");
      expect(await fs.promises.readFile(other.path, "utf8")).toBe("efgh");
      await expect(store.put("x", "text/plain")).rejects.toBeInstanceOf(ArtifactCacheCapacityError);
    });
    capacity.release();
    await withArtifactScope({ untilMs: 0 }, async () => {
      const item = await store.put("12345678", "text/plain");
      expect(await fs.promises.readFile(item.path, "utf8")).toBe("12345678");
    });
  });

  it("bounds a competing capacity wait and returns released credits exactly once", async () => {
    const store = new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: tempDir, prefix: "store-v2", immutableWrites: true, cache: { maxBytes: 8, requireScope: true } });
    const first = await store.reserveCapacity(8, Date.now() + 1000);
    await expect(store.reserveCapacity(1, Date.now() + 30)).rejects.toBeInstanceOf(ArtifactCacheCapacityError);
    first.release();
    first.release();
    const next = await store.reserveCapacity(8, 0);
    next.release();
  });

  it("restores reserved credit when a cache publication fails", async () => {
    class FailingDriver extends MemoryGcsStorageDriver {
      override async uploadFile(): Promise<{ generation: number }> { throw new Error("upload unavailable"); }
    }
    const options = { maxBytes: 8, requireScope: true };
    const broken = new GcsArtifactStore({ bucket: BUCKET, storageDriver: new FailingDriver(), localCacheDir: tempDir, prefix: "store-v2", immutableWrites: true, cache: options });
    const good = new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: tempDir, prefix: "store-v2", immutableWrites: true, cache: options });
    const capacity = await good.reserveCapacity(8, Date.now() + 1000);
    await withArtifactScope({ untilMs: 0, capacity }, async () => {
      await expect(broken.put("abcdefgh", "text/plain")).rejects.toThrow("upload unavailable");
      const item = await good.put("abcdefgh", "text/plain");
      expect(await fs.promises.readFile(item.path, "utf8")).toBe("abcdefgh");
    });
  });

  it("hard-links an in-cap file source and verifies it without a check file", async () => {
    const store = new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: path.join(tempDir, "cache"), prefix: "store-v2", immutableWrites: true, cache: { maxBytes: 64, requireScope: true } });
    const source = path.join(tempDir, "source");
    await fs.promises.writeFile(source, "file source");
    await withArtifactScope({ untilMs: 0 }, async () => {
      const item = await store.put(source, "text/plain");
      expect((await fs.promises.stat(item.path)).ino).toBe((await fs.promises.stat(source)).ino);
      expect(await store.verify(item.digest)).toBe(true);
      expect(fs.existsSync(path.join(store.localCacheDir, ".tmp"))).toBe(false);
    });
  });

  it("publishes files below, at, and above a full pinned cache without changing its ledger", async () => {
    class RecordingDriver extends MemoryGcsStorageDriver {
      readonly uploads: { file: string; precondition: number | undefined }[] = [];
      override async uploadFile(bucket: string, objectPath: string, localFilePath: string, options?: Parameters<MemoryGcsStorageDriver["uploadFile"]>[3]) {
        this.uploads.push({ file: localFilePath, precondition: options?.precondition?.ifGenerationMatch });
        return super.uploadFile(bucket, objectPath, localFilePath, options);
      }
    }
    const remote = new RecordingDriver();
    const store = new GcsArtifactStore({ bucket: BUCKET, storageDriver: remote, localCacheDir: path.join(tempDir, "cache"), prefix: "store-v2", immutableWrites: true, cache: { maxBytes: 64, requireScope: true } });
    const ledger = Reflect.get(store, "ledger") as { readonly used: number };
    const capacity = await store.reserveCapacity(64, 0);
    const sources: string[] = [];
    await withArtifactScope({ untilMs: 0, capacity }, async () => {
      await store.put(Buffer.alloc(64, 0xff), "application/octet-stream");
      expect(ledger.used).toBe(64);
      await expectCapacityRefusalWithin500ms(store.reserveCapacity(1, Date.now() + 10_000));
      for (const [index, size] of [63, 64, 65].entries()) {
        const source = path.join(tempDir, `spool-${size}`);
        const bytes = Buffer.alloc(size, index + 1);
        await fs.promises.writeFile(source, bytes);
        sources.push(source);
        const timeout = Promise.withResolvers<never>();
        // Real-clock control verifies that a full cache does not make publication wait.
        const timer = setTimeout(() => timeout.reject(new Error("File publication waited for cache capacity")), 500);
        try {
          const item = await Promise.race([store.publishFile(source, "audio/mpeg"), timeout.promise]);
          const digest = digestBytes(bytes);
          expect(item).toEqual({ digest, bytes: size, mediaType: "audio/mpeg", path: source });
          expect(await fs.promises.readFile(source)).toEqual(bytes);
          const hex = digest.slice(7);
          const object = `store-v2/sha256/${hex.slice(0, 2)}/${hex}`;
          const info = await remote.stat(BUCKET, object);
          expect(info?.size).toBe(size);
          expect(info?.contentType).toBe("audio/mpeg");
          expect(info?.metadata).toEqual({ digest, mediaType: "audio/mpeg", bytes: String(size) });
          const marker = await remote.download(BUCKET, `${object}.meta.json`);
          expect(marker?.metadata.contentType).toBe("application/json");
          expect(JSON.parse(Buffer.from(marker!.bytes).toString("utf8"))).toEqual({
            digest, bytes: size, mediaType: "audio/mpeg", createdAt: info!.updated,
          });
          expect(fs.existsSync(path.join(store.localCacheDir, object))).toBe(false);
          expect(ledger.used).toBe(64);
        } finally {
          clearTimeout(timer);
        }
      }
      expect(remote.uploads.slice(1)).toEqual(sources.map((file) => ({ file, precondition: 0 })));
      await expectCapacityRefusalWithin500ms(store.reserveCapacity(1, Date.now() + 10_000));
      expect(ledger.used).toBe(64);
    });
    const recovered = await store.reserveCapacity(64, 0);
    expect(recovered.bytes).toBe(64);
    recovered.release();
  });

  it("publishes without a scope but rejects symlinks, non-immutable stores, and disposed stores", async () => {
    const source = path.join(tempDir, "regular-source");
    const link = path.join(tempDir, "source-link");
    await fs.promises.writeFile(source, "source");
    await fs.promises.symlink(source, link);
    const store = new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: path.join(tempDir, "cache"), prefix: "store-v2", immutableWrites: true, cache: { maxBytes: 8, requireScope: true } });
    const digest = digestBytes("source");
    const hex = digest.slice(7);
    await expect(store.publishFile(link, "text/plain")).rejects.toThrow("regular file");
    await expect(store.publishFile(tempDir, "text/plain")).rejects.toThrow("regular file");
    expect(await driver.stat(BUCKET, `store-v2/sha256/${hex.slice(0, 2)}/${hex}`)).toBeNull();
    const item = await store.publishFile(source, "text/plain");
    expect(item).toEqual({ digest, bytes: 6, mediaType: "text/plain", path: source });
    expect(fs.existsSync(store.localCacheDir)).toBe(false);
    const mutable = new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: path.join(tempDir, "mutable") });
    await expect(mutable.publishFile(source, "text/plain")).rejects.toThrow("Only immutable");
    await store.dispose();
    await expect(store.publishFile(source, "text/plain")).rejects.toBeInstanceOf(ArtifactStoreDisposed);
  });

  it("rejects a file changed after its create-only remote upload", async () => {
    class MutatingDriver extends MemoryGcsStorageDriver {
      override async uploadFile(bucket: string, objectPath: string, localFilePath: string, options?: Parameters<MemoryGcsStorageDriver["uploadFile"]>[3]) {
        const uploaded = await super.uploadFile(bucket, objectPath, localFilePath, options);
        await fs.promises.writeFile(localFilePath, "modified");
        return uploaded;
      }
    }
    const source = path.join(tempDir, "changing-source");
    await fs.promises.writeFile(source, "original");
    const store = new GcsArtifactStore({ bucket: BUCKET, storageDriver: new MutatingDriver(), localCacheDir: path.join(tempDir, "cache"), prefix: "store-v2", immutableWrites: true, cache: { maxBytes: 8, requireScope: true } });
    let failure: unknown;
    try { await store.publishFile(source, "text/plain"); }
    catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(Error);
    if (!(failure instanceof Error)) throw new Error("Publication did not refuse the changed source");
    expect(failure.constructor.name).toBe("ArtifactIntegrityError");
    expect(failure.message).toContain("Source changed during upload");
    expect(fs.existsSync(store.localCacheDir)).toBe(false);
  });

  it("does not download an oversized get or upload oversized bytes, but uploads an oversized file without caching it", async () => {
    class CountingDriver extends MemoryGcsStorageDriver {
      downloads = 0;
      uploads = 0;
      override async download(bucket: string, objectPath: string) {
        this.downloads++;
        return super.download(bucket, objectPath);
      }
      override async downloadRange(bucket: string, objectPath: string, range: { readonly start: number; readonly end: number }, generation: number, signal?: AbortSignal) {
        this.downloads++;
        return super.downloadRange(bucket, objectPath, range, generation, signal);
      }
      override async downloadToFile(bucket: string, objectPath: string, localPath: string) {
        this.downloads++;
        return super.downloadToFile(bucket, objectPath, localPath);
      }
      override async uploadFile(bucket: string, objectPath: string, localFilePath: string, options?: Parameters<MemoryGcsStorageDriver["uploadFile"]>[3]) {
        this.uploads++;
        return super.uploadFile(bucket, objectPath, localFilePath, options);
      }
    }
    const remote = new CountingDriver();
    const store = new GcsArtifactStore({ bucket: BUCKET, storageDriver: remote, localCacheDir: path.join(tempDir, "cache"), prefix: "store-v2", immutableWrites: true, cache: { maxBytes: 8, requireScope: true } });
    const bytes = Buffer.from("123456789");
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}` as ArtifactDigest;
    const hex = digest.slice(7);
    await remote.upload(BUCKET, `store-v2/sha256/${hex.slice(0, 2)}/${hex}`, bytes, { contentType: "text/plain", metadata: { digest, mediaType: "text/plain", bytes: String(bytes.length) } });
    await withArtifactScope({ untilMs: 0 }, async () => {
      await expect(store.get(digest)).rejects.toBeInstanceOf(ArtifactCacheCapacityError);
      expect(remote.downloads).toBe(0);
      await expect(store.put(bytes, "text/plain")).rejects.toBeInstanceOf(ArtifactCacheCapacityError);
      expect(remote.uploads).toBe(0);
      const source = path.join(tempDir, "large-source");
      await fs.promises.writeFile(source, "abcdefghi");
      const item = await store.put(source, "text/plain");
      expect(item.path).toBe(source);
      expect(item.bytes).toBe(9);
      expect(await store.verify(item.digest)).toBe(true);
      expect(remote.uploads).toBe(1);
      expect(fs.existsSync(store.localCacheDir)).toBe(false);
    });
    const uncapped = new GcsArtifactStore({ bucket: BUCKET, storageDriver: new MemoryGcsStorageDriver(), localCacheDir: path.join(tempDir, "uncapped"), prefix: "store-v2", immutableWrites: true });
    const item = await uncapped.put(bytes, "text/plain");
    expect(await fs.promises.readFile(item.path)).toEqual(bytes);
  });

  it("disposes one shared store without invalidating another or deleting shared files", async () => {
    const root = path.join(tempDir, "shared");
    const options = { bucket: BUCKET, storageDriver: driver, localCacheDir: root, prefix: "store-v2", immutableWrites: true } as const;
    const first = new GcsArtifactStore(options);
    const second = new GcsArtifactStore(options);
    expect(() => new GcsArtifactStore({ ...options, privateCacheRoot: true })).toThrow("Conflicting");
    const item = await first.put("shared", "text/plain");
    const canonical = await fs.promises.realpath(root);
    const disposal = first.dispose();
    expect(first.dispose()).toBe(disposal);
    await disposal;
    await expect(first.get(item.digest)).rejects.toBeInstanceOf(ArtifactStoreDisposed);
    await expect(first.put("other", "text/plain")).rejects.toBeInstanceOf(ArtifactStoreDisposed);
    await expect(first.verify(item.digest)).rejects.toBeInstanceOf(ArtifactStoreDisposed);
    await expect(first.adoptExisting(item.digest, "text/plain")).rejects.toBeInstanceOf(ArtifactStoreDisposed);
    await expect(first.reserveCapacity(1, 0)).rejects.toBeInstanceOf(ArtifactStoreDisposed);
    expect(await fs.promises.readFile(item.path, "utf8")).toBe("shared");
    expect((await second.get(item.digest))?.digest).toBe(item.digest);
    expect(artifactCacheRoots()).toContain(canonical);
    await second.dispose();
    await expect(destroyPrivateArtifactCacheRoot(root)).rejects.toBeInstanceOf(ArtifactCacheRootShared);
    expect(artifactCacheRoots()).toContain(canonical);
    expect(fs.existsSync(item.path)).toBe(true);
  });

  it("refuses private ownership of existing or unregistered roots and refuses active-root destruction", async () => {
    const existing = path.join(tempDir, "existing");
    await fs.promises.mkdir(existing);
    const untouched = path.join(existing, "untouched");
    await fs.promises.writeFile(untouched, "keep");
    expect(() => new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: existing, privateCacheRoot: true })).toThrow(ArtifactCacheRootExists);
    await expect(destroyPrivateArtifactCacheRoot(existing)).rejects.toBeInstanceOf(ArtifactCacheRootUnknown);
    expect(await fs.promises.readFile(untouched, "utf8")).toBe("keep");

    const root = path.join(tempDir, "private-active");
    const store = new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: root, prefix: "store-v2", immutableWrites: true, privateCacheRoot: true });
    const item = await store.put("active", "text/plain");
    const canonical = await fs.promises.realpath(root);
    await expect(destroyPrivateArtifactCacheRoot(root)).rejects.toBeInstanceOf(ArtifactCacheRootActive);
    expect(fs.existsSync(item.path)).toBe(true);
    expect(artifactCacheRoots()).toContain(canonical);
    await store.dispose();
    await destroyPrivateArtifactCacheRoot(root);
  });

  it("drains an in-flight operation before releasing its private store reference", async () => {
    class BlockingDriver extends MemoryGcsStorageDriver {
      readonly entered = Promise.withResolvers<void>();
      readonly resume = Promise.withResolvers<void>();
      override async uploadFile(bucket: string, objectPath: string, localFilePath: string, options?: Parameters<MemoryGcsStorageDriver["uploadFile"]>[3]) {
        this.entered.resolve();
        await this.resume.promise;
        return super.uploadFile(bucket, objectPath, localFilePath, options);
      }
    }
    const remote = new BlockingDriver();
    const root = path.join(tempDir, "private-inflight");
    const store = new GcsArtifactStore({ bucket: BUCKET, storageDriver: remote, localCacheDir: root, prefix: "store-v2", immutableWrites: true, privateCacheRoot: true });
    const operation = store.put("inflight", "text/plain");
    await remote.entered.promise;
    const disposal = store.dispose();
    expect(store.dispose()).toBe(disposal);
    await expect(store.put("new", "text/plain")).rejects.toBeInstanceOf(ArtifactStoreDisposed);
    await expect(destroyPrivateArtifactCacheRoot(root)).rejects.toBeInstanceOf(ArtifactCacheRootActive);
    let finished = false;
    void disposal.then(() => { finished = true; });
    await Promise.resolve();
    expect(finished).toBe(false);
    remote.resume.resolve();
    const item = await operation;
    await disposal;
    expect(fs.existsSync(item.path)).toBe(true);
    await destroyPrivateArtifactCacheRoot(root);
  });

  it("refuses destruction from a scope pinning its private ledger", async () => {
    const root = path.join(tempDir, "private-self");
    const store = new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: root, prefix: "store-v2", immutableWrites: true, cache: { maxBytes: 8, requireScope: true }, privateCacheRoot: true });
    await withArtifactScope({ untilMs: 0 }, async () => {
      const item = await store.put("data", "text/plain");
      await store.dispose();
      await expect(destroyPrivateArtifactCacheRoot(root)).rejects.toThrow("active scope");
      expect(fs.existsSync(item.path)).toBe(true);
    });
    await destroyPrivateArtifactCacheRoot(root);
    expect(fs.existsSync(root)).toBe(false);
    const creditRoot = path.join(tempDir, "private-self-credit");
    const creditStore = new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: creditRoot, prefix: "store-v2", immutableWrites: true, cache: { maxBytes: 8, requireScope: true }, privateCacheRoot: true });
    const capacity = await creditStore.reserveCapacity(4, 0);
    await withArtifactScope({ untilMs: 0, capacity }, async () => {
      await creditStore.dispose();
      await expect(destroyPrivateArtifactCacheRoot(creditRoot)).rejects.toThrow("active scope");
    });
    await destroyPrivateArtifactCacheRoot(creditRoot);
  });

  it("waits for scoped holders and credits, blocks reopening, and shares concurrent destroy calls", async () => {
    const root = path.join(tempDir, "private-holds");
    const options = { bucket: BUCKET, storageDriver: driver, localCacheDir: root, prefix: "store-v2", immutableWrites: true, cache: { maxBytes: 8, requireScope: true }, privateCacheRoot: true } as const;
    const store = new GcsArtifactStore(options);
    const hold = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<string>();
    const scope = withArtifactScope({ untilMs: 0 }, async () => {
      const item = await store.put("data", "text/plain");
      holdArtifactScope(hold.promise);
      ready.resolve(item.path);
    });
    const file = await ready.promise;
    const capacity = await store.reserveCapacity(4, 0);
    const canonical = await fs.promises.realpath(root);
    await store.dispose();
    const destroying = destroyPrivateArtifactCacheRoot(root);
    expect(destroyPrivateArtifactCacheRoot(root)).toBe(destroying);
    expect(() => new GcsArtifactStore(options)).toThrow(ArtifactCacheRootClosing);
    let finished = false;
    void destroying.then(() => { finished = true; });
    await Promise.resolve();
    expect(finished).toBe(false);
    expect(fs.existsSync(file)).toBe(true);
    hold.resolve();
    await scope;
    await Promise.resolve();
    expect(finished).toBe(false);
    capacity.release();
    await destroying;
    expect(fs.existsSync(root)).toBe(false);
    expect(artifactCacheRoots()).not.toContain(canonical);
    await destroyPrivateArtifactCacheRoot(root);
    const fresh = new GcsArtifactStore(options);
    await fresh.dispose();
    await destroyPrivateArtifactCacheRoot(root);
  });

  it("forgets repeated private job roots without disturbing a live shared store", async () => {
    const sharedRoot = path.join(tempDir, "live-shared");
    const shared = new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: sharedRoot, prefix: "store-v2", immutableWrites: true });
    const item = await shared.put("shared", "text/plain");
    const sharedCanonical = await fs.promises.realpath(sharedRoot);
    for (let index = 0; index < 8; index++) {
      const root = path.join(tempDir, `private-job-${index}`);
      const store = new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: root, prefix: "store-v2", immutableWrites: true, privateCacheRoot: true });
      await store.put(`job-${index}`, "text/plain");
      const canonical = await fs.promises.realpath(root);
      await store.dispose();
      await destroyPrivateArtifactCacheRoot(root);
      expect(fs.existsSync(root)).toBe(false);
      expect(artifactCacheRoots()).not.toContain(canonical);
      expect(artifactCacheRoots()).toContain(sharedCanonical);
      expect(await fs.promises.readFile(item.path, "utf8")).toBe("shared");
    }
    expect((await shared.get(item.digest))?.digest).toBe(item.digest);
    await shared.dispose();
  });

  it("keeps a failed private-root removal closed and registered, then allows retry", async () => {
    const root = path.join(tempDir, "private-rm-failure");
    const options = { bucket: BUCKET, storageDriver: driver, localCacheDir: root, prefix: "store-v2", immutableWrites: true, privateCacheRoot: true } as const;
    const store = new GcsArtifactStore(options);
    const item = await store.put("private", "text/plain");
    const canonical = await fs.promises.realpath(root);
    await store.dispose();
    const realRm = fs.promises.rm.bind(fs.promises);
    const rm = spyOn(fs.promises, "rm").mockImplementation(async (target, options) => {
      if (target === canonical) throw new Error("private root removal failed");
      await realRm(target, options);
    });
    try {
      await expect(destroyPrivateArtifactCacheRoot(root)).rejects.toThrow("private root removal failed");
      expect(artifactCacheRoots()).toContain(canonical);
      expect(fs.existsSync(item.path)).toBe(true);
      expect(() => new GcsArtifactStore(options)).toThrow(ArtifactCacheRootClosing);
    } finally {
      rm.mockRestore();
    }
    await destroyPrivateArtifactCacheRoot(root);
    expect(fs.existsSync(root)).toBe(false);
    expect(artifactCacheRoots()).not.toContain(canonical);
  });
  it("requires an explicitly separate namespace for immutable writes", () => {
    expect(() => new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, immutableWrites: true })).toThrow("separate explicit prefix");
    expect(() => new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, prefix: "store", immutableWrites: true })).toThrow("separate explicit prefix");
  });

  it("verify returns false for corrupted or missing artifacts", async () => {
    const store = new GcsArtifactStore({
      bucket: BUCKET,
      storageDriver: driver,
      localCacheDir: tempDir,
    });

    const missing = await store.verify("sha256:0000000000000000000000000000000000000000000000000000000000000000" as ArtifactDigest);
    expect(missing).toBe(false);
  });
});
