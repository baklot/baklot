import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Writable } from "node:stream";
import type { Storage } from "@google-cloud/storage";
import { CloudGcsStorageDriver, FileSystemGcsStorageDriver, MemoryGcsStorageDriver } from "../src/gcs-driver.ts";
import { GcsArtifactStore } from "../src/gcs-store.ts";
import { createArtifactStore, FileSystemArtifactStore } from "../src/store.ts";
import type { ArtifactDigest } from "../src/domain.ts";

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
    expect(await fs.promises.readdir(path.join(tempDir, ".tmp"))).toEqual([]);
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
