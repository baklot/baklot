import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryGcsStorageDriver } from "../../../core/src/gcs-driver.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath, hostedArtifactSourceGrantPath } from "../../src/hosted/artifact-grants.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { createStudioMediaStore, STUDIO_MEDIA_PREFIX, StudioMediaRefused, studioMediaRef, studioMediaUrl, type StudioMediaOwner, type StudioMediaProbe } from "../../src/hosted/studio/media-store.ts";

const BUCKET = "media-test";
const OWNER: StudioMediaOwner = { accountId: "account", productionId: "production", unitId: "unit", operation: "operation" };
const OTHER = { accountId: OWNER.accountId, productionId: "other" };
const digestOf = (value: Uint8Array | string) => `sha256:${createHash("sha256").update(value).digest("hex")}`;
const objectOf = (digest: string) => `${STUDIO_MEDIA_PREFIX}/sha256/${digest.slice(7, 9)}/${digest.slice(7)}`;
const text = (value: Uint8Array | null) => value === null ? null : Buffer.from(value).toString("utf8");

class ObservedDriver extends MemoryGcsStorageDriver {
  readonly ranges: { start: number; end: number; generation: number }[] = [];
  uploads = 0;
  replaceOnNextRead: string | null = null;
  sizeOverride: number | null = null;

  override async upload(bucket: string, objectPath: string, bytes: Uint8Array | string, options?: Parameters<MemoryGcsStorageDriver["upload"]>[3]) {
    this.uploads++;
    return super.upload(bucket, objectPath, bytes, options);
  }

  override async stat(bucket: string, objectPath: string) {
    const object = await super.stat(bucket, objectPath);
    return object && this.sizeOverride !== null ? { ...object, size: this.sizeOverride } : object;
  }

  override async downloadRange(bucket: string, objectPath: string, range: { readonly start: number; readonly end: number }, generation: number) {
    this.ranges.push({ ...range, generation });
    if (this.replaceOnNextRead !== null) {
      const replacement = this.replaceOnNextRead;
      this.replaceOnNextRead = null;
      await super.upload(bucket, objectPath, replacement);
    }
    return super.downloadRange(bucket, objectPath, range, generation);
  }
}

describe("studio media store", () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  async function setup(probe: StudioMediaProbe = async () => { throw new Error("still must not be probed"); }) {
    dir = await mkdtemp(join(tmpdir(), "studio-media-"));
    const db = new MemoryStateDatabase();
    const driver = new ObservedDriver();
    const store = createStudioMediaStore({ db, bucket: BUCKET, driver, cacheDir: dir, probe });
    return { db, driver, store, dir };
  }

  test("stores immutable media with its owned record and source and production grants", async () => {
    const { db, driver, store } = await setup();
    const bytes = Buffer.from("still pixels");
    const media = await store.put(OWNER, bytes, "image/png");
    expect(media).toEqual({ digest: digestOf(bytes), bytes: bytes.length, mediaType: "image/png", durationSeconds: null });
    expect(await db.get(hostedArtifactPath(OWNER.accountId, media.digest))).toMatchObject({
      digest: media.digest, bytes: bytes.length, mediaType: "image/png", durationSeconds: null,
    });
    expect(await db.get(hostedArtifactProductionGrantPath(OWNER.accountId, media.digest, OWNER.productionId))).toEqual({ digest: media.digest, productionId: OWNER.productionId });
    expect(await db.get(hostedArtifactSourceGrantPath(OWNER.accountId, media.digest, OWNER))).toEqual({
      digest: media.digest, productionId: OWNER.productionId, unitId: OWNER.unitId, operation: OWNER.operation,
    });
    const generation = (await driver.stat(BUCKET, objectOf(media.digest)))?.generation;
    expect(generation).toBeDefined();
    expect(await store.put(OWNER, bytes, "image/png")).toEqual(media);
    expect((await driver.stat(BUCKET, objectOf(media.digest)))?.generation).toBe(generation);
    expect(await store.stat(OWNER, media.digest)).toEqual(media);
    expect(await store.stat(OTHER, media.digest)).toBeNull();
    expect(await store.stat({ accountId: "another-account", productionId: OWNER.productionId }, media.digest)).toBeNull();
    expect(await store.readRange(OTHER, media.digest, { start: 0, end: 2 })).toBeNull();
    expect(await store.stat(OWNER, "sha256:not-a-digest")).toBeNull();

    const url = `/api/studio/productions/production/stages/pages/media/${media.digest.slice(7)}`;
    expect(studioMediaUrl("production", "pages", media.digest)).toBe(url);
    expect(studioMediaRef({ productionId: "production", stageId: "pages", artifactId: "still", revision: 2, digest: media.digest, kind: "image" })).toEqual({
      artifactId: "still", revision: 2, digest: media.digest, kind: "image", url,
    });
  });

  test("a record naming another production is not exposed even with a grant", async () => {
    const { db, store } = await setup();
    const media = await store.put(OWNER, Buffer.from("still"), "image/png");
    const path = hostedArtifactPath(OWNER.accountId, media.digest);
    await db.transaction(async (tx) => {
      const record = await tx.get<Record<string, unknown>>(path);
      tx.set(path, { ...record, productionId: "other" });
    });
    expect(await store.stat(OWNER, media.digest)).toBeNull();
    expect(await store.readRange(OWNER, media.digest, { start: 0, end: 1 })).toBeNull();
  });

  test("verifies each generation once, clamps in the store, and refuses tampered bytes", async () => {
    const { driver, store } = await setup();
    const media = await store.put(OWNER, Buffer.from("0123456789"), "image/png");
    const generation = (await driver.stat(BUCKET, objectOf(media.digest)))!.generation;
    expect(text(await store.readRange(OWNER, media.digest, { start: 2, end: 5 }))).toBe("2345");
    expect(driver.ranges).toEqual([
      { start: 0, end: 9, generation },
      { start: 2, end: 5, generation },
    ]);
    expect(text(await store.readRange(OWNER, media.digest, { start: 7, end: 100 }))).toBe("789");
    expect(driver.ranges.at(-1)).toEqual({ start: 7, end: 9, generation });
    expect(driver.ranges).toHaveLength(3);
    expect(await store.readRange(OWNER, media.digest, { start: 10, end: 12 })).toBeNull();
    expect(await store.readRange(OWNER, media.digest, { start: 4, end: 3 })).toBeNull();
    await driver.upload(BUCKET, objectOf(media.digest), "abcdefghij");
    expect(await store.readRange(OWNER, media.digest, { start: 0, end: 1 })).toBeNull();
    await driver.delete(BUCKET, objectOf(media.digest));
    expect(await store.readRange(OWNER, media.digest, { start: 0, end: 1 })).toBeNull();
  });

  test("a size mismatch clears the cached verification", async () => {
    const { driver, store } = await setup();
    const media = await store.put(OWNER, Buffer.from("valid data"), "image/png");
    expect(text(await store.readRange(OWNER, media.digest, { start: 0, end: 0 }))).toBe("v");
    const before = driver.ranges.length;
    driver.sizeOverride = media.bytes - 1;
    expect(await store.readRange(OWNER, media.digest, { start: 0, end: 0 })).toBeNull();
    driver.sizeOverride = null;
    expect(text(await store.readRange(OWNER, media.digest, { start: 0, end: 0 }))).toBe("v");
    expect(driver.ranges.length - before).toBe(2);
  });

  test("replacement between stat and verification never serves a different generation", async () => {
    const { driver, store } = await setup();
    const media = await store.put(OWNER, Buffer.from("original"), "image/png");
    driver.replaceOnNextRead = "replaced";
    expect(await store.readRange(OWNER, media.digest, { start: 0, end: 3 })).toBeNull();
  });

  test("verification reads large objects in bounded chunks", async () => {
    const { driver, store } = await setup();
    const bytes = Buffer.alloc(1024 * 1024 + 8, 65);
    const media = await store.put(OWNER, bytes, "image/png");
    const generation = (await driver.stat(BUCKET, objectOf(media.digest)))!.generation;
    expect(await store.readRange(OWNER, media.digest, { start: 3, end: 4 })).toEqual(new Uint8Array([65, 65]));
    expect(driver.ranges).toEqual([
      { start: 0, end: 1024 * 1024 - 1, generation },
      { start: 1024 * 1024, end: 1024 * 1024 + 7, generation },
      { start: 3, end: 4, generation },
    ]);
  });

  test("evicts the least recently used verified generation after 64 entries", async () => {
    const { driver, store } = await setup();
    const first = await store.put(OWNER, Buffer.from("first still"), "image/png");
    await store.readRange(OWNER, first.digest, { start: 0, end: 0 });
    for (let index = 0; index < 64; index++) {
      const media = await store.put(OWNER, Buffer.from(`still ${index}`), "image/png");
      await store.readRange(OWNER, media.digest, { start: 0, end: 0 });
    }
    const before = driver.ranges.length;
    expect(text(await store.readRange(OWNER, first.digest, { start: 0, end: 0 }))).toBe("f");
    expect(driver.ranges.length - before).toBe(2);
  });

  test("both put paths probe timed bytes before publishing and persist their durations", async () => {
    const seen: { bytes: string; mediaType: string }[] = [];
    let db!: MemoryStateDatabase;
    let driver!: ObservedDriver;
    const fixture = await setup(async ({ path }, mediaType) => {
      const bytes = (await readFile(path)).toString("utf8");
      const digest = digestOf(bytes);
      expect(await driver.stat(BUCKET, objectOf(digest))).toBeNull();
      expect(await db.get(hostedArtifactPath(OWNER.accountId, digest))).toBeNull();
      expect(await db.get(hostedArtifactProductionGrantPath(OWNER.accountId, digest, OWNER.productionId))).toBeNull();
      seen.push({ bytes, mediaType });
      return { durationSeconds: mediaType === "video/mp4" ? 2.75 : 4.5 };
    });
    ({ db, driver } = fixture);
    const { store, dir } = fixture;
    const video = await store.put(OWNER, Buffer.from("video bytes"), "video/mp4");
    const source = join(dir, "source.wav");
    await writeFile(source, "audio bytes");
    const audio = await store.artifactStore(OWNER).put(source, "audio/wav");
    const timeline = await store.put(OWNER, Buffer.from("{}"), "application/json");
    expect(video.durationSeconds).toBe(2.75);
    expect((await store.stat(OWNER, audio.digest))?.durationSeconds).toBe(4.5);
    expect(timeline.durationSeconds).toBeNull();
    expect(seen).toEqual([
      { bytes: "video bytes", mediaType: "video/mp4" },
      { bytes: "audio bytes", mediaType: "audio/wav" },
    ]);
    expect(await db.get(hostedArtifactPath(OWNER.accountId, video.digest))).toMatchObject({ durationSeconds: 2.75 });
    expect(await db.get(hostedArtifactPath(OWNER.accountId, audio.digest))).toMatchObject({ durationSeconds: 4.5 });
  });

  test("missing, failed, zero, and non-finite duration measurements publish nothing", async () => {
    for (const result of ["throws", "missing", 0, -1, NaN, Infinity] as const) {
      const { db, driver, store, dir: currentDir } = await setup(async () => {
        if (result === "throws") throw new Error("decoder unavailable");
        if (result === "missing") return {} as { durationSeconds: number };
        return { durationSeconds: result };
      });
      const source = Buffer.from(`video ${String(result)}`);
      await expect(store.put(OWNER, source, "video/mp4")).rejects.toMatchObject({ code: "duration_unavailable" });
      await expect(store.artifactStore(OWNER).put(source, "video/mp4")).rejects.toBeInstanceOf(StudioMediaRefused);
      expect(driver.uploads).toBe(0);
      expect(await db.get(hostedArtifactPath(OWNER.accountId, digestOf(source)))).toBeNull();
      expect(await db.get(hostedArtifactProductionGrantPath(OWNER.accountId, digestOf(source), OWNER.productionId))).toBeNull();
      expect(await db.get(hostedArtifactSourceGrantPath(OWNER.accountId, digestOf(source), OWNER))).toBeNull();
      expect(await readdir(join(currentDir, ".tmp"))).toEqual([]);
      await rm(currentDir, { recursive: true, force: true });
    }
  });
});
