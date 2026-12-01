import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryGcsStorageDriver, type GcsDeleteOptions, type GcsSendBoundary, type GcsUploadOptions } from "../../../core/src/gcs-driver.ts";
import type { ReviewMediaRecord, ReviewMediaState } from "../../../core/src/studio/review-media.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath, type StateTransaction } from "../../src/hosted/production-state.ts";
import { createStudioMediaStore, parseStudioReviewStagingName, studioReviewSourceFencePath, studioReviewSourcePath, studioReviewSourceStagingObjectName, studioReviewStagingObjectName, STUDIO_MEDIA_PREFIX } from "../../src/hosted/studio/media-store.ts";
import type { StudioMediaOwner } from "../../src/hosted/studio/media-ports.ts";
import { reclaimStudioReviewStaging, studioReviewMediaFor, studioReviewRecordFiles, type StudioReviewReclaimRuntime } from "../../src/hosted/studio/review-media.ts";
import { studioSendPermitsBlockArchive } from "../../src/hosted/studio/send-permit.ts";
import { studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";

const BUCKET = "orphan-test";
const NOW = Date.UTC(2026, 10, 15, 12);
const ADDRESS = { accountId: "orphan-owner", productionId: "orphan-production" };
const digestOf = (value: Uint8Array | string) => `sha256:${createHash("sha256").update(value).digest("hex")}`;
const sourceDigest = digestOf("source");
const id = `rm_${createHash("sha256").update(`review-h264-v1\n${sourceDigest}`).digest("hex").slice(0, 40)}`;
const root = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${id}`;
const claimPath = `${root}/claim/current`, statePath = `${root}/state/current`;
const objectOf = (digest: string) => `${STUDIO_MEDIA_PREFIX}/sha256/${digest.slice(7, 9)}/${digest.slice(7)}`;
const resumed = (holdId: string) => {
  const person = { kind: "person" as const, accountId: ADDRESS.accountId };
  return {
    format: "studio-resume-hold-v1", holdId, archivedAt: new Date(NOW).toISOString(), archivedBy: person,
    source: { kind: "legacy_archive_entry" }, state: "released",
    release: { previewDigest: `sha256:${"0".repeat(64)}`, at: new Date(NOW).toISOString(), by: person }, wake: "pending"
  };
};

class CountingDriver extends MemoryGcsStorageDriver {
  dataReads = 0;
  readonly deletes: Array<{ readonly name: string; readonly generation: number | null }> = [];
  beforeDelete: ((name: string) => Promise<void>) | null = null;
  readonly uploads: string[] = [];
  beforeUpload: ((name: string) => Promise<void>) | null = null;
  override async guardedUpload(bucket: string, name: string, data: Uint8Array | string, options: GcsUploadOptions, boundary: GcsSendBoundary) {
    if (this.beforeUpload) await this.beforeUpload(name);
    const result = await super.guardedUpload(bucket, name, data, options, boundary);
    this.uploads.push(name);
    return result;
  }
  override async guardedUploadFile(bucket: string, name: string, path: string, options: GcsUploadOptions, boundary: GcsSendBoundary) {
    if (this.beforeUpload) await this.beforeUpload(name);
    const bytes = await readFile(path);
    const result = await super.guardedUpload(bucket, name, bytes, options, boundary);
    this.uploads.push(name);
    return result;
  }
  override async guardedDelete(bucket: string, name: string, options: GcsDeleteOptions, boundary: GcsSendBoundary): Promise<boolean> {
    if (this.beforeDelete) await this.beforeDelete(name);
    await boundary.authorize();
    boundary.signal().throwIfAborted();
    this.deletes.push({ name, generation: options.precondition?.ifGenerationMatch ?? null });
    const deleted = await MemoryGcsStorageDriver.prototype.delete.call(this, bucket, name, options);
    await boundary.complete?.();
    return deleted;
  }
  override async downloadRange(bucket: string, path: string, range: { readonly start: number; readonly end: number }, generation: number, signal?: AbortSignal) {
    this.dataReads++;
    return super.downloadRange(bucket, path, range, generation, signal);
  }
}

describe("review staging and metadata-only reclamation", () => {
  const dirs: string[] = [];
  afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

  async function world(generation = 1) {
    const dir = await mkdtemp(join(tmpdir(), "review-stage-")); dirs.push(dir);
    const db = new MemoryStateDatabase(), driver = new CountingDriver();
    const store = createStudioMediaStore({ db, driver, bucket: BUCKET, cacheDir: dir, probe: async () => ({ durationSeconds: 1 }), clock: () => NOW });
    const owner: StudioMediaOwner = { ...ADDRESS, unitId: "review-media/animatic", operation: id, staging: { recordId: id, generation } };
    const starts: string[] = [], logs: string[] = [];
    const rt: StudioReviewReclaimRuntime = { db, clock: () => NOW, media: { store, jobs: { async start(target) { starts.push(target.id); return true; } } }, log: (line) => logs.push(line) };
    const record = { schemaVersion: 1, id, productionId: ADDRESS.productionId, stageId: "animatic", version: 1, sourceDigest, profile: "review-h264-v1", requestedAt: new Date(NOW).toISOString(), requestedBy: null };
    const state = { schemaVersion: 1, state: "running", attempt: 1, runner: "worker", leaseUntil: new Date(NOW + 60_000).toISOString(), updatedAt: new Date(NOW).toISOString(), outputs: null, failure: null };
    await db.transaction(async (tx) => { tx.create(root, record); tx.create(statePath, state); tx.create(claimPath, { schemaVersion: 1, generation }); });
    const bytes = Buffer.from(`derived-${generation}`), digest = digestOf(bytes), name = studioReviewStagingObjectName(owner, digest);
    const stage = async () => { await store.put(owner, bytes, "image/png", async (_tx: StateTransaction) => { }); return (await driver.stat(BUCKET, name))!; };
    return { db, driver, store, owner, rt, starts, logs, record, state, bytes, digest, name, stage };
  }

  test("canonical names reject shared paths, malformed identities and unsafe generations", () => {
    const owner: StudioMediaOwner = { ...ADDRESS, unitId: "review-media/animatic", operation: id, staging: { recordId: id, generation: 3 } };
    const digest = digestOf("file"), name = studioReviewStagingObjectName(owner, digest);
    expect(parseStudioReviewStagingName(name)).toEqual({ ...ADDRESS, recordId: id, generation: 3, digest });
    expect(parseStudioReviewStagingName(objectOf(digest))).toBeNull();
    expect(parseStudioReviewStagingName(name.replace("/3/", "/03/"))).toBeNull();
    expect(parseStudioReviewStagingName(name.replace("/3/", "/9007199254740992/"))).toBeNull();
    expect(parseStudioReviewStagingName(`${name}/extra`)).toBeNull();
  });

  for (const kind of ["source", "output"] as const) {
    test(`${kind} orphan delete remains archive-visible until its actual send`, async () => {
      const w = await world();
      let name: string, generation: number;
      if (kind === "source") {
        const bytes = Buffer.from('{"source":"orphan"}'), digest = digestOf(bytes);
        name = studioReviewSourceStagingObjectName(w.owner, digest);
        generation = (await w.driver.upload(BUCKET, name, bytes, { contentType: "application/json" })).generation;
        await w.db.transaction(async (tx) => {
          tx.set(studioReviewSourcePath(ADDRESS, id), { format: "studio-review-source-v1", digest, bytes: bytes.length, mediaType: "application/json", staged: generation, state: "reclaimed", reclaimed: { generation, atMs: NOW } });
          tx.set(studioReviewSourceFencePath(ADDRESS, id, generation), { generation, atMs: NOW });
        });
      } else {
        name = w.name; generation = (await w.stage()).generation;
        await w.db.transaction(async (tx) => { tx.set(claimPath, { schemaVersion: 1, generation: 2 }); });
      }
      const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      w.driver.beforeDelete = async () => { entered.resolve(); await release.promise; };
      const removal = w.store.staging!.remove(name, generation, null);
      try {
        await entered.promise;
        expect(await w.db.transaction((tx) => studioSendPermitsBlockArchive(tx, ADDRESS, NOW, 1000))).toBe(true);
        const holdId = "00000000-0000-4000-8000-000000000041";
        const person = { kind: "person" as const, accountId: ADDRESS.accountId };
        await w.db.transaction(async (tx) => {
          tx.set(studioResumeHoldPath(ADDRESS), {
            format: "studio-resume-hold-v1", holdId, archivedAt: new Date(NOW).toISOString(), archivedBy: person,
            source: { kind: "legacy_archive_entry" }, state: "released",
            release: { previewDigest: `sha256:${"0".repeat(64)}`, at: new Date(NOW).toISOString(), by: person }, wake: "pending",
          });
        });
        release.resolve();
        await expect(removal).rejects.toThrow();
        expect(w.driver.deletes).toHaveLength(0);
        expect((await w.driver.stat(BUCKET, name))?.generation).toBe(generation);
        w.driver.beforeDelete = null;
        expect(await w.store.staging!.remove(name, generation, holdId)).toBe("deleted");
        expect(w.driver.deletes).toHaveLength(1);
      } finally { release.resolve(); await removal.catch(() => undefined); }
    });
  }

  test("a source upload losing its epoch at the adapter writes no object", async () => {
    const w = await world(), staging = w.store.staging!, bytes = Buffer.from('{"source":"new"}'), token = "attempt-one";
    await w.db.transaction(async (tx) => { tx.set(`${root}/sourceAttempt/current`, { token }); });
    const guard = async (tx: StateTransaction) => {
      if ((await tx.get<{ token: string }>(`${root}/sourceAttempt/current`))?.token !== token) throw new Error("attempt lost");
    };
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    w.driver.beforeUpload = async () => { entered.resolve(); await release.promise; };
    const pending = staging.stageSource!(w.owner, bytes, "application/json", guard, token);
    try {
      await entered.promise;
      expect(await w.db.transaction((tx) => studioSendPermitsBlockArchive(tx, ADDRESS, NOW, 1000))).toBe(true);
      const next = "00000000-0000-4000-8000-000000000042";
      await w.db.transaction(async (tx) => { tx.set(studioResumeHoldPath(ADDRESS), resumed(next)); });
      release.resolve();
      await expect(pending).rejects.toThrow();
      expect(w.driver.uploads).toHaveLength(0);
      expect(await w.driver.stat(BUCKET, studioReviewSourceStagingObjectName(w.owner, digestOf(bytes)))).toBeNull();
      w.driver.beforeUpload = null;
      const fresh = await staging.stageSource!({ ...w.owner, workEpoch: next }, bytes, "application/json", guard, token);
      expect(fresh.digest).toBe(digestOf(bytes));
      expect(w.driver.uploads).toHaveLength(1);
    } finally { release.resolve(); await pending.catch(() => undefined); }
  });

  test("staged output is not uploaded after its claim crosses an epoch", async () => {
    const w = await world(), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    w.driver.beforeUpload = async () => { entered.resolve(); await release.promise; };
    const pending = w.stage();
    try {
      await entered.promise;
      expect(await w.db.transaction((tx) => studioSendPermitsBlockArchive(tx, ADDRESS, NOW, 1000))).toBe(true);
      const next = "00000000-0000-4000-8000-000000000043";
      await w.db.transaction(async (tx) => { tx.set(studioResumeHoldPath(ADDRESS), resumed(next)); });
      release.resolve();
      await expect(pending).rejects.toThrow();
      expect(w.driver.uploads).toHaveLength(0);
      expect(await w.driver.stat(BUCKET, w.name)).toBeNull();
      w.driver.beforeUpload = null;
      await w.store.put({ ...w.owner, workEpoch: next }, w.bytes, "image/png", async () => { });
      expect(w.driver.uploads).toEqual([w.name]);
    } finally { release.resolve(); await pending.catch(() => undefined); }
  });

  test("promotion rechecks the committed generation at the upload edge", async () => {
    const w = await world(), object = await w.stage();
    const source = { generation: object.generation, bytes: w.bytes.length, mediaType: "image/png" };
    const outputs = { rate: 30, frames: 1, timeline: { digest: w.digest, bytes: w.bytes.length }, proxies: [], windows: [], tool: { name: "ffmpeg", version: "test" }, preview: null, strip: null };
    await w.db.transaction(async (tx) => { tx.set(claimPath, { schemaVersion: 1, generation: 1, committed: { outputs, sources: { [w.digest]: source } } }); });
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), before = w.driver.uploads.length;
    w.driver.beforeUpload = async () => { entered.resolve(); await release.promise; };
    const pending = w.store.staging!.promote(w.owner, w.digest, source, false, null);
    try {
      await entered.promise;
      expect(await w.db.transaction((tx) => studioSendPermitsBlockArchive(tx, ADDRESS, NOW, 1000))).toBe(true);
      const next = "00000000-0000-4000-8000-000000000044";
      await w.db.transaction(async (tx) => { tx.set(studioResumeHoldPath(ADDRESS), resumed(next)); });
      release.resolve();
      expect(await pending).toBeNull();
      expect(w.driver.uploads).toHaveLength(before);
      expect(await w.driver.stat(BUCKET, objectOf(w.digest))).toBeNull();
      w.driver.beforeUpload = null;
      expect(await w.store.staging!.promote({ ...w.owner, workEpoch: next }, w.digest, source, false, null)).not.toBeNull();
      expect(w.driver.uploads).toHaveLength(before + 1);
    } finally { release.resolve(); await pending.catch(() => undefined); }
  });

  test("an adapter without bounded writes leaves staging intact and sends nothing", async () => {
    const w = await world(), object = await w.stage(), dir = await mkdtemp(join(tmpdir(), "review-unbounded-"));
    dirs.push(dir);
    let writes = 0;
    const driver = {
      download: w.driver.download.bind(w.driver), downloadRange: w.driver.downloadRange.bind(w.driver),
      downloadToFile: w.driver.downloadToFile.bind(w.driver), stat: w.driver.stat.bind(w.driver), list: w.driver.list.bind(w.driver),
      async upload(...args: Parameters<typeof w.driver.upload>) { writes++; return w.driver.upload(...args); },
      async uploadFile(...args: Parameters<typeof w.driver.uploadFile>) { writes++; return w.driver.uploadFile(...args); },
      async delete(...args: Parameters<typeof w.driver.delete>) { writes++; return w.driver.delete(...args); },
    };
    const store = createStudioMediaStore({ db: w.db, bucket: BUCKET, driver, cacheDir: dir, clock: () => NOW, probe: async () => ({ durationSeconds: 1 }) });
    await expect(store.staging!.stageSource!(w.owner, Buffer.from("{}"), "application/json", async () => { }, "attempt")).rejects.toMatchObject({ code: "storage_unavailable" });
    await w.db.transaction(async (tx) => { tx.set(claimPath, { schemaVersion: 1, generation: 2 }); });
    await expect(store.staging!.remove(w.name, object.generation, null)).rejects.toMatchObject({ code: "storage_unavailable" });
    const source = { generation: object.generation, bytes: w.bytes.length, mediaType: "image/png" };
    await w.db.transaction(async (tx) => { tx.set(claimPath, { schemaVersion: 1, generation: 1, committed: { outputs: {}, sources: { [w.digest]: source } } }); });
    expect(await store.staging!.promote(w.owner, w.digest, source, true, null)).toBeNull();
    expect(writes).toBe(0);
    expect((await w.driver.stat(BUCKET, w.name))?.generation).toBe(object.generation);
  });

  test("guarded derivatives stay outside store-v2 before commit; a live lease protects staging", async () => {
    const w = await world(); const object = await w.stage();
    expect(await w.driver.stat(BUCKET, objectOf(w.digest))).toBeNull();
    expect(await w.store.staging!.promote(w.owner, w.digest, { generation: object.generation, bytes: w.bytes.length, mediaType: "image/png" }, false, null)).toBeNull();
    expect(await w.driver.stat(BUCKET, objectOf(w.digest))).toBeNull();
    await expect(w.store.staging!.remove(w.name, object.generation)).rejects.toThrow("review staging removal is not fenced");
    expect(w.driver.deletes).toEqual([]);
    expect(await w.store.readRange(ADDRESS, w.digest, { start: 0, end: w.bytes.length - 1 })).toBeNull();
    w.driver.dataReads = 0;
    const result = await reclaimStudioReviewStaging(w.rt, { untilMs: NOW + 60_000 });
    expect(result).toEqual({ state: "available", deleted: 0, promoted: 0, finished: 0, kept: 1, skipped: 0, complete: true });
    expect((await w.driver.stat(BUCKET, w.name))?.generation).toBe(object.generation);
    expect(w.driver.dataReads).toBe(0);
  });

  test("a later record cannot take a digest solely from another attempt's staging namespace", async () => {
    const w = await world();
    await w.stage();
    const otherId = `rm_${"b".repeat(40)}`;
    const other: StudioMediaOwner = { ...ADDRESS, unitId: "review-media/animatic", operation: otherId, staging: { recordId: otherId, generation: 1 } };
    const file = { digest: w.digest, bytes: w.bytes.length, mediaType: "image/png" };
    expect(await w.store.staging!.stored(file)).toBe(false);
    expect(await w.store.staging!.source(other, file)).toBeNull();
    await w.store.put(other, w.bytes, "image/png", async () => { });
    expect(await w.store.staging!.source(other, file)).not.toBeNull();
    expect(await w.driver.stat(BUCKET, objectOf(w.digest))).toBeNull();
  });

  test("two finished records retain every shared digest while an abandoned attempt is reclaimed with generation fencing", async () => {
    const w = await world();
    const seed: StudioMediaOwner = { ...ADDRESS, unitId: "fixture", operation: "seed" };
    const sourceA = await w.store.put(seed, Buffer.from('{"source":"A"}'), "application/json");
    const sourceB = await w.store.put(seed, Buffer.from('{"source":"B"}'), "application/json");
    const timelineA = await w.store.put(seed, Buffer.from('{"timeline":"A"}'), "application/json");
    const timelineB = await w.store.put(seed, Buffer.from('{"timeline":"B"}'), "application/json");
    const sharedBytes = Buffer.from("shared review video");
    const sharedDigest = digestOf(sharedBytes);
    const records = [{ source: sourceA, timeline: timelineA }, { source: sourceB, timeline: timelineB }].map(({ source, timeline }, index) => {
      const recordId = `rm_${createHash("sha256").update(`review-h264-v1\n${source.digest}`).digest("hex").slice(0, 40)}`;
      const record: ReviewMediaRecord = {
        schemaVersion: 1, id: recordId, productionId: ADDRESS.productionId, stageId: "animatic", version: index + 1,
        sourceDigest: source.digest, profile: "review-h264-v1", requestedAt: new Date(NOW).toISOString(), requestedBy: null
      };
      const state: ReviewMediaState = {
        schemaVersion: 1, state: "finished", attempt: 1, runner: "worker", leaseUntil: null,
        updatedAt: new Date(NOW).toISOString(), failure: null, outputs: {
          rate: 30, frames: 1, timeline: { digest: timeline.digest, bytes: timeline.bytes },
          proxies: [{
            key: "DEFAULT_MEDIA", digest: sharedDigest, bytes: sharedBytes.length, mediaType: "video/mp4", frames: 1,
            width: 1, height: 1, audio: false, keyframeInterval: 1, bFrames: 0, moovFirst: true
          }],
          windows: [], tool: { name: "ffmpeg", version: "test" }, preview: null, strip: null,
        }
      };
      return { record, state, path: `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${recordId}` };
    });
    const first = records[0]!, second = records[1]!;
    expect(first.record.id).not.toBe(second.record.id);
    const firstOwner: StudioMediaOwner = { ...ADDRESS, unitId: "review-media/animatic", operation: first.record.id, staging: { recordId: first.record.id, generation: 1 } };
    const secondOwner: StudioMediaOwner = { ...ADDRESS, unitId: "review-media/animatic", operation: second.record.id, staging: { recordId: second.record.id, generation: 1 } };
    const firstStage = studioReviewStagingObjectName(firstOwner, sharedDigest), secondStage = studioReviewStagingObjectName(secondOwner, sharedDigest);
    const extraBytes = Buffer.from("abandoned-only"), extraDigest = digestOf(extraBytes);
    const extraStage = studioReviewStagingObjectName(firstOwner, extraDigest);
    const mediaMetadata = { digest: sharedDigest, bytes: String(sharedBytes.length), mediaType: "video/mp4" };
    const firstObject = await w.driver.upload(BUCKET, firstStage, sharedBytes, { contentType: "video/mp4", metadata: mediaMetadata });
    const secondObject = await w.driver.upload(BUCKET, secondStage, sharedBytes, { contentType: "video/mp4", metadata: mediaMetadata });
    const extraObject = await w.driver.upload(BUCKET, extraStage, extraBytes, { contentType: "image/png", metadata: { digest: extraDigest, bytes: String(extraBytes.length), mediaType: "image/png" } });
    const shared = await w.store.put(seed, sharedBytes, "video/mp4");
    const sharedGeneration = (await w.driver.stat(BUCKET, objectOf(shared.digest)))!.generation;
    await w.db.transaction(async (tx) => {
      tx.create(first.path, first.record); tx.create(`${first.path}/state/current`, first.state);
      tx.create(`${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMediaIndex/animatic/versions/${String(first.record.version).padStart(20, "0")}`, { schemaVersion: 1, id: first.record.id });
      tx.create(`${first.path}/claim/current`, { schemaVersion: 1, generation: 2, committed: { outputs: first.state.outputs, sources: {} } });
      tx.create(second.path, second.record); tx.create(`${second.path}/state/current`, second.state);
      tx.create(`${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMediaIndex/animatic/versions/${String(second.record.version).padStart(20, "0")}`, { schemaVersion: 1, id: second.record.id });
      tx.create(`${second.path}/claim/current`, {
        schemaVersion: 1, generation: 1, committed: {
          outputs: second.state.outputs, sources: { [sharedDigest]: { generation: secondObject.generation, bytes: sharedBytes.length, mediaType: "video/mp4" } },
        }
      });
      tx.create(`${second.path}/promotion/${String(1).padStart(20, "0")}`, {
        format: "studio-review-promotion-v1", recordId: second.record.id, generation: 1,
        digests: { [sharedDigest]: { storeGeneration: sharedGeneration, bytes: sharedBytes.length, mediaType: "video/mp4", verifiedAtMs: NOW } }
      });
    });
    let replacementGeneration = 0;
    w.driver.beforeDelete = async (name) => {
      if (name !== firstStage) return;
      w.driver.beforeDelete = null;
      replacementGeneration = (await w.driver.upload(BUCKET, firstStage, sharedBytes, { contentType: "video/mp4", metadata: mediaMetadata })).generation;
    };
    w.driver.dataReads = 0;
    const result = await reclaimStudioReviewStaging(w.rt, { untilMs: NOW + 60_000 });
    expect([result.deleted, result.skipped, result.kept]).toEqual([1, 1, 1]);
    expect(w.driver.deletes).toContainEqual({ name: firstStage, generation: firstObject.generation });
    expect(w.driver.deletes).toContainEqual({ name: extraStage, generation: extraObject.generation });
    expect(w.driver.deletes.some(({ name }) => name.startsWith("store-v2/") || name === secondStage)).toBe(false);
    expect(await w.driver.stat(BUCKET, extraStage)).toBeNull();
    expect((await w.driver.stat(BUCKET, firstStage))?.generation).toBe(replacementGeneration);
    expect((await w.driver.stat(BUCKET, secondStage))?.generation).toBe(secondObject.generation);
    expect(w.driver.dataReads).toBe(0);
    for (const expected of records) {
      const read = await studioReviewMediaFor(w.db, ADDRESS, "animatic", expected.record.version);
      expect(read?.record.id).toBe(expected.record.id);
      const digests = await studioReviewRecordFiles(w.db, ADDRESS, read!);
      expect(digests).toContain(sharedDigest);
      for (const digest of digests) {
        const metadata = await w.store.stat(ADDRESS, digest);
        expect(metadata).not.toBeNull();
        const bytes = await w.store.readRange(ADDRESS, digest, { start: 0, end: metadata!.bytes - 1 });
        expect(bytes).not.toBeNull();
        expect(digestOf(bytes!)).toBe(digest);
      }
    }
  });

  test("a changed held file falls back to the verified staging generation", async () => {
    const w = await world();
    const artifact = await w.store.artifactStore(w.owner, async () => { }).put(w.bytes, "image/png");
    const object = (await w.driver.stat(BUCKET, w.name))!;
    const source = { generation: object.generation, bytes: w.bytes.length, mediaType: "image/png" };
    const output = { rate: 30, frames: 1, timeline: { digest: w.digest, bytes: w.bytes.length }, proxies: [{ key: "DEFAULT_MEDIA", digest: w.digest, mediaType: "video/mp4", bytes: w.bytes.length, frames: 1, width: 1, height: 1, audio: false, keyframeInterval: 1, bFrames: 0, moovFirst: true }], windows: [], tool: { name: "ffmpeg", version: "test" }, preview: null, strip: null };
    await w.db.transaction(async (tx) => { tx.set(claimPath, { schemaVersion: 1, generation: 1, committed: { outputs: output, sources: { [w.digest]: source } } }); });
    await writeFile(artifact.path, "changed");
    expect(await w.store.staging!.promote(w.owner, w.digest, source, false, null)).not.toBeNull();
    const stored = await w.driver.download(BUCKET, objectOf(w.digest));
    expect(Buffer.from(stored!.bytes)).toEqual(w.bytes);
    expect(stored!.metadata.metadata).toEqual({ digest: w.digest, bytes: String(w.bytes.length), mediaType: "image/png" });
  });

  test("a poisoned shared object is never overwritten and a replaced staging generation cannot promote", async () => {
    for (const failure of ["poisoned", "replaced"] as const) {
      const w = await world(); const object = await w.stage();
      const source = { generation: object.generation, bytes: w.bytes.length, mediaType: "image/png" };
      const output = { rate: 30, frames: 1, timeline: { digest: w.digest, bytes: w.bytes.length }, proxies: [{ key: "DEFAULT_MEDIA", digest: w.digest, mediaType: "video/mp4", bytes: w.bytes.length, frames: 1, width: 1, height: 1, audio: false, keyframeInterval: 1, bFrames: 0, moovFirst: true }], windows: [], tool: { name: "ffmpeg", version: "test" }, preview: null, strip: null };
      await w.db.transaction(async (tx) => { tx.set(claimPath, { schemaVersion: 1, generation: 1, committed: { outputs: output, sources: { [w.digest]: source } } }); });
      if (failure === "poisoned") await w.driver.upload(BUCKET, objectOf(w.digest), "not-the-digest");
      else await w.driver.upload(BUCKET, w.name, "replacement");
      expect(await w.store.staging!.promote(w.owner, w.digest, source, true, null)).toBeNull();
      if (failure === "poisoned") expect(Buffer.from((await w.driver.download(BUCKET, objectOf(w.digest)))!.bytes).toString()).toBe("not-the-digest");
      else expect(await w.driver.stat(BUCKET, objectOf(w.digest))).toBeNull();
    }
  });

  test("an expired uncommitted claim is fenced transactionally before its generation is deleted", async () => {
    const w = await world(); await w.stage();
    await w.db.transaction(async (tx) => { tx.set(statePath, { ...w.state, leaseUntil: new Date(NOW - 2_000).toISOString() }); });
    w.driver.dataReads = 0;
    const result = await reclaimStudioReviewStaging(w.rt, { untilMs: NOW + 60_000 });
    expect(result.deleted).toBe(1);
    expect(await w.db.get(claimPath)).toEqual({ schemaVersion: 1, generation: 1, reclaimed: { generation: 1, atMs: NOW } });
    expect(await w.driver.stat(BUCKET, w.name)).toBeNull();
    expect(await w.driver.stat(BUCKET, objectOf(w.digest))).toBeNull();
    expect(w.driver.dataReads).toBe(0);
  });

  test("missing or older claims are kept with an alarm; a strictly newer claim permits deletion", async () => {
    const w = await world(2); await w.stage();
    await w.db.transaction(async (tx) => { tx.set(claimPath, { schemaVersion: 1, generation: 1 }); });
    expect((await reclaimStudioReviewStaging(w.rt, { untilMs: NOW + 60_000 })).kept).toBe(1);
    expect(w.logs).toContain("Review staging claim is missing or older than its object.");
    await w.db.transaction(async (tx) => { tx.delete(claimPath); });
    expect((await reclaimStudioReviewStaging(w.rt, { untilMs: NOW + 60_000 })).kept).toBe(1);
    await w.db.transaction(async (tx) => { tx.create(claimPath, { schemaVersion: 1, generation: 3 }); });
    expect((await reclaimStudioReviewStaging(w.rt, { untilMs: NOW + 60_000 })).deleted).toBe(1);
    expect(await w.driver.stat(BUCKET, w.name)).toBeNull();
  });

  test("a committed source without a proof stays staged and starts one recovery job", async () => {
    const w = await world(); const object = await w.stage();
    const output = { rate: 30, frames: 1, timeline: { digest: w.digest, bytes: w.bytes.length }, proxies: [{ key: "DEFAULT_MEDIA", digest: w.digest, mediaType: "video/mp4", bytes: w.bytes.length, frames: 1, width: 1, height: 1, audio: false, keyframeInterval: 1, bFrames: 0, moovFirst: true }], windows: [], tool: { name: "ffmpeg", version: "test" }, preview: null, strip: null };
    await w.db.transaction(async (tx) => {
      tx.set(statePath, { ...w.state, leaseUntil: new Date(NOW - 2_000).toISOString() });
      tx.set(claimPath, { schemaVersion: 1, generation: 1, committed: { outputs: output, sources: { [w.digest]: { generation: object.generation, bytes: w.bytes.length, mediaType: "image/png" } } } });
    });
    w.driver.dataReads = 0;
    expect((await reclaimStudioReviewStaging(w.rt, { untilMs: NOW + 60_000 })).kept).toBe(1);
    expect(w.starts).toEqual([id]);
    expect(await w.driver.stat(BUCKET, w.name)).not.toBeNull();
    expect(w.driver.dataReads).toBe(0);
    await w.db.transaction(async (tx) => {
      tx.create(`${root}/promotion/${String(1).padStart(20, "0")}`, { format: "wrong", recordId: id, generation: 1, digests: {} });
    });
    expect((await reclaimStudioReviewStaging(w.rt, { untilMs: NOW + 60_000 })).kept).toBe(1);
    expect(w.logs).toContain("Review staging record or promotion proof is invalid.");
    expect(await w.driver.stat(BUCKET, w.name)).not.toBeNull();
  });

  test("a full proof and current metadata match still preserve committed staging without data reads", async () => {
    const w = await world(); const object = await w.stage();
    const output = { rate: 30, frames: 1, timeline: { digest: w.digest, bytes: w.bytes.length }, proxies: [{ key: "DEFAULT_MEDIA", digest: w.digest, mediaType: "video/mp4", bytes: w.bytes.length, frames: 1, width: 1, height: 1, audio: false, keyframeInterval: 1, bFrames: 0, moovFirst: true }], windows: [], tool: { name: "ffmpeg", version: "test" }, preview: null, strip: null };
    const shared = await w.driver.upload(BUCKET, objectOf(w.digest), w.bytes, { contentType: "image/png", metadata: { digest: w.digest, bytes: String(w.bytes.length), mediaType: "image/png" } });
    await w.db.transaction(async (tx) => {
      tx.set(claimPath, { schemaVersion: 1, generation: 1, committed: { outputs: output, sources: { [w.digest]: { generation: object.generation, bytes: w.bytes.length, mediaType: "image/png" } } } });
      tx.create(`${root}/promotion/${String(1).padStart(20, "0")}`, { format: "studio-review-promotion-v1", recordId: id, generation: 1, digests: { [w.digest]: { storeGeneration: shared.generation, bytes: w.bytes.length, mediaType: "image/png", verifiedAtMs: NOW } } });
    });
    await expect(w.store.staging!.remove(w.name, object.generation)).rejects.toThrow("review staging removal is not fenced");
    expect(w.driver.deletes).toEqual([]);
    w.driver.dataReads = 0;
    const result = await reclaimStudioReviewStaging(w.rt, { untilMs: NOW + 60_000 });
    expect([result.deleted, result.kept]).toEqual([0, 1]);
    expect((await w.driver.stat(BUCKET, w.name))?.generation).toBe(object.generation);
    expect((await w.driver.stat(BUCKET, objectOf(w.digest)))?.generation).toBe(shared.generation);
    expect(w.driver.dataReads).toBe(0);
  });

  test("a replaced shared generation leaves its committed staging copy intact", async () => {
    const w = await world(); const object = await w.stage();
    const output = { rate: 30, frames: 1, timeline: { digest: w.digest, bytes: w.bytes.length }, proxies: [{ key: "DEFAULT_MEDIA", digest: w.digest, mediaType: "video/mp4", bytes: w.bytes.length, frames: 1, width: 1, height: 1, audio: false, keyframeInterval: 1, bFrames: 0, moovFirst: true }], windows: [], tool: { name: "ffmpeg", version: "test" }, preview: null, strip: null };
    const shared = await w.driver.upload(BUCKET, objectOf(w.digest), w.bytes, { contentType: "image/png", metadata: { digest: w.digest, bytes: String(w.bytes.length), mediaType: "image/png" } });
    const proof = { storeGeneration: shared.generation, bytes: w.bytes.length, mediaType: "image/png", verifiedAtMs: NOW };
    await w.db.transaction(async (tx) => {
      tx.set(claimPath, { schemaVersion: 1, generation: 1, committed: { outputs: output, sources: { [w.digest]: { generation: object.generation, bytes: w.bytes.length, mediaType: "image/png" } } } });
      tx.create(`${root}/promotion/${String(1).padStart(20, "0")}`, { format: "studio-review-promotion-v1", recordId: id, generation: 1, digests: { [w.digest]: proof } });
    });
    await w.driver.upload(BUCKET, objectOf(w.digest), "replacement");
    w.driver.dataReads = 0;
    expect((await reclaimStudioReviewStaging(w.rt, { untilMs: NOW + 60_000 })).kept).toBe(1);
    expect(w.logs).toContain("Review promotion generation or metadata changed.");
    expect(w.driver.dataReads).toBe(0);
    expect(await w.driver.stat(BUCKET, w.name)).not.toBeNull();
  });

  test("a same-generation metadata mutation invalidates the proof and preserves staging", async () => {
    const w = await world(), object = await w.stage();
    const output = { rate: 30, frames: 1, timeline: { digest: w.digest, bytes: w.bytes.length }, proxies: [{ key: "DEFAULT_MEDIA", digest: w.digest, mediaType: "video/mp4", bytes: w.bytes.length, frames: 1, width: 1, height: 1, audio: false, keyframeInterval: 1, bFrames: 0, moovFirst: true }], windows: [], tool: { name: "ffmpeg", version: "test" }, preview: null, strip: null };
    const shared = await w.driver.upload(BUCKET, objectOf(w.digest), w.bytes, { contentType: "image/png", metadata: { digest: w.digest, bytes: String(w.bytes.length), mediaType: "image/png" } });
    await w.db.transaction(async (tx) => {
      tx.set(claimPath, { schemaVersion: 1, generation: 1, committed: { outputs: output, sources: { [w.digest]: { generation: object.generation, bytes: w.bytes.length, mediaType: "image/png" } } } });
      tx.create(`${root}/promotion/${String(1).padStart(20, "0")}`, { format: "studio-review-promotion-v1", recordId: id, generation: 1, digests: { [w.digest]: { storeGeneration: shared.generation, bytes: w.bytes.length, mediaType: "image/png", verifiedAtMs: NOW } } });
    });
    const internal = w.driver as unknown as { store: Map<string, { metadata: { contentType?: string; generation: number } }> };
    const sharedObject = internal.store.get(`${BUCKET}/${objectOf(w.digest)}`)!;
    sharedObject.metadata.contentType = "application/octet-stream";
    expect(sharedObject.metadata.generation).toBe(shared.generation);
    w.driver.dataReads = 0;
    expect((await reclaimStudioReviewStaging(w.rt, { untilMs: NOW + 60_000 })).kept).toBe(1);
    expect(await w.driver.stat(BUCKET, w.name)).not.toBeNull();
    expect(w.driver.dataReads).toBe(0);
  });

  test("each immutable proof and canonical-object mismatch alarms without deleting committed staging", async () => {
    const cases = ["proof-generation", "proof-bytes", "proof-type", "object-generation", "object-size", "object-missing",
      "content-type", "metadata-digest", "metadata-bytes", "metadata-type", "metadata-extra", "metadata-missing"] as const;
    for (const mismatch of cases) {
      const w = await world(), object = await w.stage();
      const output = { rate: 30, frames: 1, timeline: { digest: w.digest, bytes: w.bytes.length }, proxies: [{ key: "DEFAULT_MEDIA", digest: w.digest, mediaType: "video/mp4", bytes: w.bytes.length, frames: 1, width: 1, height: 1, audio: false, keyframeInterval: 1, bFrames: 0, moovFirst: true }], windows: [], tool: { name: "ffmpeg", version: "test" }, preview: null, strip: null };
      const shared = await w.driver.upload(BUCKET, objectOf(w.digest), w.bytes, { contentType: "image/png", metadata: { digest: w.digest, bytes: String(w.bytes.length), mediaType: "image/png" } });
      const proof = { storeGeneration: shared.generation, bytes: w.bytes.length, mediaType: "image/png", verifiedAtMs: NOW };
      if (mismatch === "proof-generation") proof.storeGeneration++;
      if (mismatch === "proof-bytes") proof.bytes++;
      if (mismatch === "proof-type") proof.mediaType = "video/mp4";
      await w.db.transaction(async (tx) => {
        tx.set(claimPath, { schemaVersion: 1, generation: 1, committed: { outputs: output, sources: { [w.digest]: { generation: object.generation, bytes: w.bytes.length, mediaType: "image/png" } } } });
        tx.create(`${root}/promotion/${String(1).padStart(20, "0")}`, { format: "studio-review-promotion-v1", recordId: id, generation: 1, digests: { [w.digest]: proof } });
      });
      const internal = w.driver as unknown as { store: Map<string, { metadata: { size: number; generation: number; contentType: string; metadata: Record<string, string> } }> };
      const current = internal.store.get(`${BUCKET}/${objectOf(w.digest)}`)!.metadata;
      if (mismatch === "object-generation") current.generation++;
      if (mismatch === "object-size") current.size++;
      if (mismatch === "content-type") current.contentType = "application/octet-stream";
      if (mismatch === "metadata-digest") current.metadata.digest = digestOf("wrong");
      if (mismatch === "metadata-bytes") current.metadata.bytes = "999";
      if (mismatch === "metadata-type") current.metadata.mediaType = "video/mp4";
      if (mismatch === "metadata-extra") current.metadata.extra = "unexpected";
      if (mismatch === "metadata-missing") Reflect.deleteProperty(current.metadata, "mediaType");
      if (mismatch === "object-missing") internal.store.delete(`${BUCKET}/${objectOf(w.digest)}`);
      w.driver.dataReads = 0;
      const result = await reclaimStudioReviewStaging(w.rt, { untilMs: NOW + 60_000 });
      expect([result.deleted, result.kept]).toEqual([0, 1]);
      expect(await w.driver.stat(BUCKET, w.name)).not.toBeNull();
      expect(w.driver.dataReads).toBe(0);
      expect(w.logs).toContain(mismatch === "proof-bytes" || mismatch === "proof-type"
        ? "Review promotion proof conflicts with its commit."
        : "Review promotion generation or metadata changed.");
    }
  });

  test("an idle staging sweep leaves an unchanged cursor untouched but writes a changed cursor", async () => {
    const w = await world();
    const path = "studioReviewStaging/cursor";
    await w.db.transaction(async (tx) => { tx.set(path, { format: "studio-review-staging-cursor-v1", after: null }); });
    let cursorWrites = 0;
    const db: StudioReviewReclaimRuntime["db"] = {
      get: w.db.get.bind(w.db), listActions: w.db.listActions.bind(w.db),
      transaction: (body) => w.db.transaction((tx) => body({
        get: tx.get, create: tx.create, delete: tx.delete,
        set(key, value) { if (key === path) cursorWrites++; tx.set(key, value); },
      })),
    };
    const rt = { ...w.rt, db };
    expect((await reclaimStudioReviewStaging(rt, { untilMs: NOW + 60_000 })).complete).toBe(true);
    expect(cursorWrites).toBe(0);
    await w.db.transaction(async (tx) => { tx.set(path, { format: "studio-review-staging-cursor-v1", after: "past-end" }); });
    expect((await reclaimStudioReviewStaging(rt, { untilMs: NOW + 60_000 })).complete).toBe(true);
    expect(cursorWrites).toBe(1);
    expect(await w.db.get(path)).toEqual({ format: "studio-review-staging-cursor-v1", after: null });
  });

  test("a store with no list capability reports unavailable without touching state", async () => {
    const w = await world();
    const { put, stat, readRange, putLayer, statLayer, readRangeLayer, artifactStore } = w.store;
    const rt: StudioReviewReclaimRuntime = { ...w.rt, media: { ...w.rt.media, store: { put, stat, readRange, putLayer, statLayer, readRangeLayer, artifactStore } } };
    expect(await reclaimStudioReviewStaging(rt, { untilMs: NOW + 60_000 })).toEqual({ state: "unavailable", deleted: 0, promoted: 0, finished: 0, kept: 0, skipped: 0, complete: false });
    expect(await w.db.get("studioReviewStaging/cursor")).toBeNull();
  });
});
