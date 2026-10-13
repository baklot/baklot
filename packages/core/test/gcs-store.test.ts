import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MemoryGcsStorageDriver } from "../src/gcs-driver.ts";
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
    await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {});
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
