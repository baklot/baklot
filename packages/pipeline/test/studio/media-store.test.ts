import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { TEST_READINESS } from "../../../../apps/studio/proof/archive-readiness-fixture.ts";
import { digestBytes } from "../../../core/src/fingerprint.ts";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { ArtifactDigest } from "../../../core/src/domain.ts";
import { CloudGcsStorageDriver, GcsPreconditionError, MemoryGcsStorageDriver } from "../../../core/src/gcs-driver.ts";
import { GcsArtifactStore, withArtifactScope } from "../../../core/src/gcs-store.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath, hostedArtifactSourceGrantPath } from "../../src/hosted/artifact-grants.ts";
import { createOwnedArtifactStore } from "../../src/hosted/artifact-registry-v2.ts";
import { productionBudgetPath } from "../../src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath, StateConflict, type StateTransaction } from "../../src/hosted/production-state.ts";
import { studioChangeSendReadinessPath } from "../../src/hosted/studio/change-send-index.ts";
import { createStudioMediaStore, parseStudioReviewSourceStagingName, readStudioReviewSourceRecord, STUDIO_MEDIA_PREFIX, STUDIO_MEDIA_TYPES, StudioMediaRefused, studioMediaRef, studioMediaUrl, studioReviewSourceFencePath, studioReviewSourcePath, studioReviewSourceStagingObjectName, type StudioMediaProbe } from "../../src/hosted/studio/media-store.ts";
import type { StudioMediaOwner, StudioReviewSourceSlot } from "../../src/hosted/studio/media-ports.ts";
import { archiveStudioProduction } from "../../src/hosted/studio/production-archive.ts";
import { STUDIO_PRODUCTION_INDEX_FORMAT, studioIndexPath } from "../../src/hosted/studio/production-index.ts";
import { studioArchivedPath } from "../../src/hosted/studio/production-listing.ts";
import { studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import { studioSendPermitsPath } from "../../src/hosted/studio/send-permit.ts";
import { withSimulatedHoldWriterCutover } from "./fixtures/hold-cutover-simulation.ts";
import { runtimeWithFixedReadiness } from "./fixtures/readiness-port.ts";

const BUCKET = "media-test";
const OWNER: StudioMediaOwner = { accountId: "account", productionId: "production", unitId: "unit", operation: "operation" };
const OTHER = { accountId: OWNER.accountId, productionId: "other" };
const digestOf = (value: Uint8Array | string) => digestBytes(value);
const objectOf = (digest: string) => `${STUDIO_MEDIA_PREFIX}/sha256/${digest.slice(7, 9)}/${digest.slice(7)}`;
const text = (value: Uint8Array | null) => value === null ? null : Buffer.from(value).toString("utf8");

async function expectStorageFailure(promise: Promise<unknown>, hidden: readonly string[] = []): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(StudioMediaRefused);
  expect((caught as StudioMediaRefused).code).toBe("storage_unavailable");
  expect((caught as StudioMediaRefused).message).toBe("storage_unavailable");
  expect((caught as Error & { cause?: unknown }).cause).toBeUndefined();
  for (const value of hidden) {
    expect((caught as Error).message).not.toContain(value);
    expect(JSON.stringify(caught)).not.toContain(value);
  }
}

class ObservedDriver extends MemoryGcsStorageDriver {
  readonly ranges: { start: number; end: number; generation: number }[] = [];
  uploads = 0;
  replaceOnNextRead: string | null = null;
  sizeOverride: number | null = null;
  generationOverride: number | null = null;
  shortNextRange = false;
  failStat = false;
  failUpload = false;
  failReadAt: number | null = null;
  holdNextRange = false;
  ignoreRangeAbort = false;
  readonly entered = Promise.withResolvers<void>();
  readonly release = Promise.withResolvers<void>();
  readonly twoStats = Promise.withResolvers<void>();
  watchedStats = 0;
  watchStats = false;
  abortedRanges = 0;
  failedReads = 0;

  /** Begin a new segment of read, failure and cancellation observations. */
  beginSegment(): { start: number; end: number; generation: number }[] {
    const previous = this.ranges.splice(0);
    this.failedReads = 0;
    this.abortedRanges = 0;
    return previous;
  }

  override async upload(bucket: string, objectPath: string, bytes: Uint8Array | string, options?: Parameters<MemoryGcsStorageDriver["upload"]>[3]) {
    if (this.failUpload) throw new Error(`upload failed for ${bucket}/${objectPath}`);
    this.uploads++;
    return super.upload(bucket, objectPath, bytes, options);
  }

  override async guardedUpload(bucket: string, objectPath: string, bytes: Uint8Array | string, options: Parameters<MemoryGcsStorageDriver["guardedUpload"]>[3], boundary: Parameters<MemoryGcsStorageDriver["guardedUpload"]>[4]) {
    if (this.failUpload) throw new Error(`upload failed for ${bucket}/${objectPath}`);
    this.uploads++;
    return super.guardedUpload(bucket, objectPath, bytes, options, boundary);
  }

  override async stat(bucket: string, objectPath: string) {
    if (this.watchStats && ++this.watchedStats === 2) this.twoStats.resolve();
    if (this.failStat) throw new Error(`stat failed for ${bucket}/${objectPath}`);
    const object = await super.stat(bucket, objectPath);
    return object && (this.sizeOverride !== null || this.generationOverride !== null)
      ? { ...object, size: this.sizeOverride ?? object.size, generation: this.generationOverride ?? object.generation }
      : object;
  }

  override async downloadRange(bucket: string, objectPath: string, range: { readonly start: number; readonly end: number }, generation: number, signal?: AbortSignal) {
    this.ranges.push({ ...range, generation });
    if (this.holdNextRange) {
      this.holdNextRange = false;
      this.entered.resolve();
      if (this.ignoreRangeAbort) {
        await this.release.promise;
      } else {
        const aborted = Promise.withResolvers<void>();
        const onAbort = () => { this.abortedRanges++; aborted.resolve(); };
        signal?.addEventListener("abort", onAbort, { once: true });
        try {
          if (signal?.aborted) onAbort();
          await Promise.race([this.release.promise, aborted.promise]);
          signal?.throwIfAborted();
        } finally {
          signal?.removeEventListener("abort", onAbort);
        }
      }
    }
    if (this.ranges.length === this.failReadAt) {
      this.failReadAt = null;
      this.failedReads++;
      throw new Error(`read failed for ${bucket}/${objectPath}`);
    }
    if (this.replaceOnNextRead !== null) {
      const replacement = this.replaceOnNextRead;
      this.replaceOnNextRead = null;
      await super.upload(bucket, objectPath, replacement);
    }
    const result = await super.downloadRange(bucket, objectPath, range, generation);
    if (result !== null && this.shortNextRange) {
      this.shortNextRange = false;
      return result.subarray(0, Math.max(0, result.byteLength - 1));
    }
    return result;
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

  const recordId = `rm_${"a".repeat(40)}`;
  const sourceOwner: StudioMediaOwner = { ...OWNER, unitId: "review-media/animatic", operation: recordId };
  const workerOwner = (generation: number): StudioMediaOwner => ({
    ...sourceOwner, staging: { recordId, generation },
  });
  const claimPath = `${hostedProductionPath(sourceOwner.accountId, sourceOwner.productionId)}/reviewMedia/${recordId}/claim/current`;
  const guard = async () => { };

  async function fenceSource(db: MemoryStateDatabase, slot: StudioReviewSourceSlot) {
    await db.transaction(async (tx) => {
      tx.set(studioReviewSourcePath(sourceOwner, recordId), {
        format: "studio-review-source-v1", digest: slot.digest, bytes: slot.bytes, mediaType: slot.mediaType,
        state: "reclaimed", staged: slot.generation, reclaimed: { generation: slot.generation, atMs: 123 },
      });
      tx.set(studioReviewSourceFencePath(sourceOwner, recordId, slot.generation), { generation: slot.generation, atMs: 123 });
    });
  }

  async function commitClaim(db: MemoryStateDatabase, generation: number, slot: StudioReviewSourceSlot) {
    await db.transaction(async (tx) => {
      tx.set(claimPath, {
        schemaVersion: 1, generation,
        committed: { sources: { [slot.digest]: { generation: slot.generation, bytes: slot.bytes, mediaType: slot.mediaType, slot: "source" } } },
      });
      tx.set(`${hostedProductionPath(sourceOwner.accountId, sourceOwner.productionId)}/reviewMedia/${recordId}/state/current`,
        { schemaVersion: 1, state: "running", runner: "worker", attempt: 1 });
    });
  }

  test("source slots stage without permanent bytes and commit metadata and both grants together", async () => {
    const { db, driver, store } = await setup();
    const staging = store.staging!, bytes = Buffer.from('{"review":"source"}');
    const slot = await staging.stageSource!(sourceOwner, bytes, "application/json", guard, "fixture-attempt");
    const name = studioReviewSourceStagingObjectName(sourceOwner, slot.digest);
    expect(slot).toEqual({ digest: digestOf(bytes), bytes: bytes.length, mediaType: "application/json", generation: expect.any(Number) });
    expect(parseStudioReviewSourceStagingName(name)).toEqual({
      accountId: sourceOwner.accountId, productionId: sourceOwner.productionId, recordId, digest: slot.digest,
    });
    expect(parseStudioReviewSourceStagingName(name.replace("/source/", "/1/"))).toBeNull();
    expect(parseStudioReviewSourceStagingName(`${name}/extra`)).toBeNull();
    expect(await staging.sourceMetadata!(name)).toMatchObject({ generation: slot.generation, size: bytes.length, contentType: "application/json" });
    expect(await staging.readSource!(sourceOwner, slot)).toBeNull();
    expect(await driver.list(BUCKET, { prefix: `${STUDIO_MEDIA_PREFIX}/`, limit: 100 })).toEqual([]);
    expect(await readStudioReviewSourceRecord(db, sourceOwner, recordId)).toBeNull();
    expect(await db.get(hostedArtifactPath(sourceOwner.accountId, slot.digest))).toBeNull();
    expect(await db.get(hostedArtifactProductionGrantPath(sourceOwner.accountId, slot.digest, sourceOwner.productionId))).toBeNull();
    expect(await db.get(hostedArtifactSourceGrantPath(sourceOwner.accountId, slot.digest, sourceOwner))).toBeNull();

    await staging.commitSource!(sourceOwner, slot, guard);
    expect(await readStudioReviewSourceRecord(db, sourceOwner, recordId)).toEqual({
      format: "studio-review-source-v1", digest: slot.digest, bytes: slot.bytes, mediaType: slot.mediaType,
      state: "staged", staged: slot.generation,
    });
    expect(await db.get(hostedArtifactPath(sourceOwner.accountId, slot.digest))).toMatchObject({
      digest: slot.digest, bytes: slot.bytes, mediaType: slot.mediaType, durationSeconds: null,
    });
    expect(await db.get(hostedArtifactProductionGrantPath(sourceOwner.accountId, slot.digest, sourceOwner.productionId)))
      .toEqual({ digest: slot.digest, productionId: sourceOwner.productionId });
    expect(await db.get(hostedArtifactSourceGrantPath(sourceOwner.accountId, slot.digest, sourceOwner)))
      .toEqual({ digest: slot.digest, productionId: sourceOwner.productionId, unitId: sourceOwner.unitId, operation: recordId });
    expect(Buffer.from((await staging.readSource!(sourceOwner, slot))!)).toEqual(bytes);
    expect(await staging.sourceSlot!(workerOwner(3), slot)).toEqual({
      generation: slot.generation, bytes: slot.bytes, mediaType: slot.mediaType, slot: "source",
    });
    expect(await staging.sourceSlot!({ ...sourceOwner, productionId: "other" }, slot)).toBeNull();
    expect(await staging.stageSource!(sourceOwner, bytes, "application/json", guard, "fixture-attempt")).toEqual(slot);
    await staging.commitSource!(sourceOwner, slot, guard);
    expect(await driver.list(BUCKET, { prefix: `${STUDIO_MEDIA_PREFIX}/`, limit: 100 })).toEqual([]);
  });

  for (const outcome of ["precondition", "lost-response"] as const) {
    test(`review source ${outcome} replay retains its permit and blocks Archive`, async () => {
      dir = await mkdtemp(join(tmpdir(), "studio-media-replay-"));
      const db = new MemoryStateDatabase(), now = Date.UTC(2026, 10, 18, 12);
      const clock = () => now, skew = 1_000;
      const owner = { kind: "person" as const, accountId: sourceOwner.accountId };
      await db.transaction(async (tx) => {
        tx.create(hostedProductionPath(sourceOwner.accountId, sourceOwner.productionId), {
          id: sourceOwner.productionId, revision: 1, status: "active", state: { format: "fixture" }, updatedAtMs: now,
        });
        tx.create(studioIndexPath(sourceOwner.accountId), {
          format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [{ productionId: sourceOwner.productionId, createdAt: new Date(now).toISOString() }],
        });
        tx.create(productionBudgetPath(sourceOwner.accountId, sourceOwner.productionId), {
          limitMicros: 1_000_000, spentMicros: 0, reservedMicros: 0, breached: false, revision: 1,
        });
        tx.create(studioChangeSendReadinessPath(sourceOwner), TEST_READINESS);
      });
      const runtime = withSimulatedHoldWriterCutover(runtimeWithFixedReadiness({
        db, clock, leaseMs: 60_000, maxClockSkewMs: skew, isProven: () => false, interpreter: null,
      }));
      const bytes = Buffer.from('{"review":"existing source"}'), digest = digestOf(bytes);
      const name = studioReviewSourceStagingObjectName(sourceOwner, digest);
      const existing = new MemoryGcsStorageDriver(), generations: number[] = [];
      const { generation } = await existing.upload(BUCKET, name, bytes, {
        contentType: "application/json", metadata: { digest, mediaType: "application/json", bytes: String(bytes.length) },
      });
      const requests: { method: string; match: string | null }[] = [];
      let stopped = false;
      const server = Bun.serve({
        hostname: "127.0.0.1", port: 0,
        async fetch(request, current) {
          const url = new URL(request.url);
          requests.push({ method: request.method, match: url.searchParams.get("ifGenerationMatch") });
          await request.arrayBuffer();
          if (outcome === "precondition") return new Response("object already exists", { status: 412 });
          stopped = true;
          current.stop(true);
          return new Response("connection closed");
        },
      });
      const fetchLoopback = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.origin !== server.url.origin) throw new Error("test fetch requires this loopback server");
        return Bun.fetch(url, { ...init, redirect: "error", proxy: false });
      };
      class ReplayDriver extends CloudGcsStorageDriver {
        override stat(bucket: string, path: string) { return existing.stat(bucket, path); }
        override list(bucket: string, options: Parameters<MemoryGcsStorageDriver["list"]>[1]) { return existing.list(bucket, options); }
        override downloadRange(bucket: string, path: string, range: { readonly start: number; readonly end: number }, version: number, signal?: AbortSignal) {
          generations.push(version);
          return existing.downloadRange(bucket, path, range, version, signal);
        }
      }
      const driver = new ReplayDriver(undefined, { origin: server.url.origin, fetch: fetchLoopback, getAccessToken: async () => "fixture" });
      const store = createStudioMediaStore({ db, bucket: BUCKET, driver, cacheDir: dir, clock, maxClockSkewMs: skew, probe: async () => { throw new Error("unexpected probe"); } });
      try {
        const slot = await store.staging!.stageSource!(sourceOwner, bytes, "application/json", guard, "fixture-attempt");
        expect(slot).toEqual({ digest, bytes: bytes.length, mediaType: "application/json", generation });
        expect(generations).toEqual([generation]);
        await store.staging!.commitSource!(sourceOwner, slot, guard);
        expect((await readStudioReviewSourceRecord(db, sourceOwner, recordId))?.staged).toBe(generation);
        expect(requests).toEqual([{ method: "POST", match: "0" }]);
        const index = await db.get<{ entries: Record<string, unknown> }>(studioSendPermitsPath(sourceOwner));
        expect(Object.keys(index!.entries)).toHaveLength(1);
        expect(Object.values(index!.entries)[0]).toMatchObject({ kind: "gcs", epoch: null });
        await expect(archiveStudioProduction(runtime, sourceOwner, owner)).rejects.toMatchObject({ code: "busy" });
        expect(await db.get(studioArchivedPath(sourceOwner.accountId))).toBeNull();
      } finally {
        await store.dispose!();
        if (!stopped) server.stop(true);
      }
    });
  }

  test("source staging rejects invalid identities, empty content, media types, and oversized JSON before upload", async () => {
    const { db, driver, store } = await setup();
    const staging = store.staging!;
    await expect(staging.stageSource!(sourceOwner, new Uint8Array(), "application/json", guard, "fixture-attempt")).rejects.toThrow("Invalid review source");
    await expect(staging.stageSource!(sourceOwner, Buffer.from("{}"), "image/png", guard, "fixture-attempt")).rejects.toThrow("Invalid review source");
    await expect(staging.stageSource!(sourceOwner, new Uint8Array(64 * 1024 * 1024 + 1), "application/json", guard, "fixture-attempt"))
      .rejects.toThrow("Invalid review source");
    await expect(staging.stageSource!({ ...sourceOwner, operation: "bad/id" }, Buffer.from("{}"), "application/json", guard, "fixture-attempt"))
      .rejects.toThrow("invalid review source identity");
    expect(await driver.list(BUCKET, { prefix: "", limit: 100 })).toEqual([]);
    expect(await readStudioReviewSourceRecord(db, sourceOwner, recordId)).toBeNull();
  });

  test("source commit guard and conflicting grants refuse every metadata write", async () => {
    const { db, driver, store } = await setup();
    const staging = store.staging!, bytes = Buffer.from('{"guarded":true}');
    const slot = await staging.stageSource!(sourceOwner, bytes, "application/json", guard, "fixture-attempt");
    await expect(staging.commitSource!(sourceOwner, slot, async () => { throw new StateConflict("source lease lost"); }))
      .rejects.toThrow("source lease lost");
    expect(await readStudioReviewSourceRecord(db, sourceOwner, recordId)).toBeNull();
    expect(await db.get(hostedArtifactPath(sourceOwner.accountId, slot.digest))).toBeNull();
    expect(await db.get(hostedArtifactProductionGrantPath(sourceOwner.accountId, slot.digest, sourceOwner.productionId))).toBeNull();
    expect(await db.get(hostedArtifactSourceGrantPath(sourceOwner.accountId, slot.digest, sourceOwner))).toBeNull();
    expect(await driver.stat(BUCKET, objectOf(slot.digest))).toBeNull();

    const productionGrant = hostedArtifactProductionGrantPath(sourceOwner.accountId, slot.digest, sourceOwner.productionId);
    await db.transaction(async (tx) => { tx.create(productionGrant, { digest: slot.digest, productionId: "another" }); });
    await expect(staging.commitSource!(sourceOwner, slot, guard)).rejects.toThrow("artifact production grant conflict");
    expect(await readStudioReviewSourceRecord(db, sourceOwner, recordId)).toBeNull();
    expect(await db.get(hostedArtifactPath(sourceOwner.accountId, slot.digest))).toBeNull();
    expect(await db.get(hostedArtifactSourceGrantPath(sourceOwner.accountId, slot.digest, sourceOwner))).toBeNull();
    expect(await driver.list(BUCKET, { prefix: `${STUDIO_MEDIA_PREFIX}/`, limit: 100 })).toEqual([]);
  });

  test("source reads refuse a replaced generation, altered bytes, or mismatched file facts", async () => {
    const { driver, store } = await setup();
    const staging = store.staging!, bytes = Buffer.from('{"valid":true}');
    const slot = await staging.stageSource!(sourceOwner, bytes, "application/json", guard, "fixture-attempt");
    await staging.commitSource!(sourceOwner, slot, guard);
    expect(await staging.readSource!(sourceOwner, { ...slot, generation: slot.generation + 1 })).toBeNull();
    expect(await staging.readSource!(sourceOwner, { ...slot, bytes: slot.bytes + 1 })).toBeNull();
    expect(await staging.sourceSlot!(sourceOwner, { ...slot, mediaType: "image/png" })).toBeNull();
    const name = studioReviewSourceStagingObjectName(sourceOwner, slot.digest);
    const download = driver.downloadRange.bind(driver);
    const corrupt = spyOn(driver, "downloadRange").mockImplementation(async (bucket, path, range, generation, signal) => {
      const chunk = await download(bucket, path, range, generation, signal);
      if (path === name && chunk !== null && chunk.length > 0) chunk[0] = chunk[0]! ^ 1;
      return chunk;
    });
    try {
      expect(await staging.readSource!(sourceOwner, slot)).toBeNull();
      expect(await staging.sourceSlot!(sourceOwner, slot)).toBeNull();
      await expect(staging.commitSource!(sourceOwner, slot, guard)).rejects.toThrow("review source generation changed");
    } finally {
      corrupt.mockRestore();
    }
    driver.replaceOnNextRead = '{"other":true}';
    expect(await staging.readSource!(sourceOwner, slot)).toBeNull();
    expect(await staging.sourceSlot!(sourceOwner, slot)).toBeNull();
    expect(await driver.stat(BUCKET, objectOf(slot.digest))).toBeNull();
  });

  test("source promotion requires the matching committed worker claim and immutable proof", async () => {
    const { db, driver, store } = await setup();
    const staging = store.staging!, bytes = Buffer.from('{"promote":"source"}');
    const slot = await staging.stageSource!(sourceOwner, bytes, "application/json", guard, "fixture-attempt");
    await staging.commitSource!(sourceOwner, slot, guard);
    const worker = workerOwner(4);
    const source = { generation: slot.generation, bytes: slot.bytes, mediaType: slot.mediaType, slot: "source" as const };
    expect(await staging.promote(worker, slot.digest, source, true)).toBeNull();
    await commitClaim(db, 3, slot);
    expect(await staging.promote(worker, slot.digest, source, true)).toBeNull();
    await commitClaim(db, 4, slot);
    expect(await staging.promote(worker, slot.digest, { ...source, generation: source.generation + 1 }, true)).toBeNull();
    const statePath = `${hostedProductionPath(sourceOwner.accountId, sourceOwner.productionId)}/reviewMedia/${recordId}/state/current`;
    await db.transaction(async (tx) => { tx.set(statePath, { schemaVersion: 1, state: "finished", runner: "worker", attempt: 1 }); });
    expect(await staging.promote(worker, slot.digest, source, true)).toBeNull();
    await commitClaim(db, 4, slot);
    const archivedPath = studioArchivedPath(sourceOwner.accountId);
    await db.transaction(async (tx) => {
      tx.set(archivedPath, {
        format: "studio-archived-v1", productions: [{
          productionId: sourceOwner.productionId, archivedAt: "2026-01-01T00:00:00.000Z",
          archivedBy: { kind: "person", accountId: sourceOwner.accountId },
        }],
      });
    });
    expect(await staging.promote(worker, slot.digest, source, true)).toBeNull();
    await db.transaction(async (tx) => { tx.delete(archivedPath); });
    expect(await driver.stat(BUCKET, objectOf(slot.digest))).toBeNull();
    const proof = await staging.promote(worker, slot.digest, source, true);
    expect(proof).not.toBeNull();
    expect(proof!.bytes).toBe(slot.bytes);
    expect(proof!.mediaType).toBe(slot.mediaType);
    expect(Number.isSafeInteger(proof!.storeGeneration)).toBe(true);
    expect(Number.isSafeInteger(proof!.verifiedAtMs)).toBe(true);
    const storeGeneration = proof!.storeGeneration;
    expect((await driver.stat(BUCKET, objectOf(slot.digest)))?.generation).toBe(storeGeneration);
    expect(Buffer.from((await store.readRange(sourceOwner, slot.digest, { start: 0, end: bytes.length - 1 }))!)).toEqual(bytes);
    expect((await staging.promote(worker, slot.digest, source, true))?.storeGeneration).toBe(storeGeneration);
  });

  test("source promotion requires the captured active epoch, including the initial null epoch", async () => {
    const { db, driver, store } = await setup();
    const staging = store.staging!, bytes = Buffer.from('{"promote":"held"}');
    const slot = await staging.stageSource!(sourceOwner, bytes, "application/json", guard, "fixture-attempt");
    await staging.commitSource!(sourceOwner, slot, guard);
    await commitClaim(db, 1, slot);
    const epoch = "00000000-0000-4000-8000-000000000001";
    const person = { kind: "person", accountId: sourceOwner.accountId };
    const held = { format: "studio-resume-hold-v1", holdId: epoch, archivedAt: "2026-01-01T00:00:00.000Z", archivedBy: person, source: { kind: "legacy_archive_entry" }, state: "held" };
    const source = { generation: slot.generation, bytes: slot.bytes, mediaType: slot.mediaType, slot: "source" as const };
    await db.transaction(async (tx) => { tx.set(studioResumeHoldPath(sourceOwner), held); });
    await expect(staging.stageSource!(sourceOwner, bytes, "application/json", guard, "fixture-attempt")).rejects.toThrow("production_paused");
    expect(await staging.promote(workerOwner(1), slot.digest, source, true)).toBeNull();
    await db.transaction(async (tx) => {
      tx.set(studioResumeHoldPath(sourceOwner), { ...held, state: "released", release: { previewDigest: `sha256:${"0".repeat(64)}`, at: held.archivedAt, by: person }, wake: "pending" });
    });
    expect(await staging.promote(workerOwner(1), slot.digest, source, true)).toBeNull();
    expect(await driver.stat(BUCKET, objectOf(slot.digest))).toBeNull();
    expect(await staging.promote({ ...workerOwner(1), workEpoch: epoch }, slot.digest, source, true)).not.toBeNull();
  });

  test("source reclaim cannot delete an object using an epoch from before Resume", async () => {
    const { db, driver, store } = await setup();
    const staging = store.staging!, bytes = Buffer.from('{"reclaim":"held"}');
    const slot = await staging.stageSource!(sourceOwner, bytes, "application/json", guard, "fixture-attempt");
    const name = studioReviewSourceStagingObjectName(sourceOwner, slot.digest);
    await fenceSource(db, slot);
    const epoch = "00000000-0000-4000-8000-000000000001";
    const person = { kind: "person", accountId: sourceOwner.accountId };
    await db.transaction(async (tx) => {
      tx.set(studioResumeHoldPath(sourceOwner), {
        format: "studio-resume-hold-v1", holdId: epoch, archivedAt: "2026-01-01T00:00:00.000Z", archivedBy: person,
        source: { kind: "legacy_archive_entry" }, state: "released", wake: "pending",
        release: { previewDigest: `sha256:${"0".repeat(64)}`, at: "2026-01-01T00:00:00.000Z", by: person },
      });
    });
    await expect(staging.remove(name, slot.generation, null)).rejects.toThrow("work_epoch_changed");
    expect((await driver.stat(BUCKET, name))?.generation).toBe(slot.generation);
    expect(await staging.remove(name, slot.generation, epoch)).toBe("deleted");
  });

  test("source slots and promotion work with a scoped artifact cache without a cache scope", async () => {
    const { db, driver, dir } = await setup();
    const store = createStudioMediaStore({
      db, driver, bucket: BUCKET, cacheDir: join(dir, "source-cache"), probe: async () => ({ durationSeconds: 1 }),
      cache: { maxBytes: 1024 * 1024, requireScope: true },
    });
    const staging = store.staging!, bytes = Buffer.from('{"scoped":"source"}');
    const slot = await staging.stageSource!(sourceOwner, bytes, "application/json", guard, "fixture-attempt");
    await staging.commitSource!(sourceOwner, slot, guard);
    expect(await driver.stat(BUCKET, objectOf(slot.digest))).toBeNull();
    await commitClaim(db, 1, slot);
    const proof = await staging.promote(workerOwner(1), slot.digest, {
      generation: slot.generation, bytes: slot.bytes, mediaType: slot.mediaType, slot: "source",
    }, true);
    expect(proof).not.toBeNull();
    expect(Buffer.from((await store.readRange(sourceOwner, slot.digest, { start: 0, end: bytes.length - 1 }))!)).toEqual(bytes);
    await store.dispose!();
  });

  test("source removal requires a durable reclaim fence and preserves replacement generations", async () => {
    const { db, driver, store } = await setup();
    const staging = store.staging!, bytes = Buffer.from('{"reclaim":true}');
    const slot = await staging.stageSource!(sourceOwner, bytes, "application/json", guard, "fixture-attempt");
    const name = studioReviewSourceStagingObjectName(sourceOwner, slot.digest);
    await expect(staging.remove(name, slot.generation)).rejects.toThrow("review source removal is not fenced");
    await fenceSource(db, slot);
    await expect(staging.commitSource!(sourceOwner, slot, guard)).rejects.toThrow("review source generation reclaimed");
    expect(await staging.readSource!(sourceOwner, slot)).toBeNull();
    const replacement = await driver.upload(BUCKET, name, bytes, {
      contentType: slot.mediaType, metadata: { digest: slot.digest, mediaType: slot.mediaType, bytes: String(slot.bytes) },
    });
    await expect(staging.remove(name, slot.generation)).rejects.toBeInstanceOf(GcsPreconditionError);
    expect((await driver.stat(BUCKET, name))?.generation).toBe(replacement.generation);
    expect(await driver.stat(BUCKET, objectOf(slot.digest))).toBeNull();
  });

  test("an old verified source cannot commit after two later generations are fenced", async () => {
    const { db, driver, store } = await setup();
    const staging = store.staging!, bytes = Buffer.from('{"delayed":"source"}');
    const first = await staging.stageSource!(sourceOwner, bytes, "application/json", guard, "fixture-attempt");
    const name = studioReviewSourceStagingObjectName(sourceOwner, first.digest);
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const stat = driver.stat.bind(driver);
    let reads = 0;
    const gate = spyOn(driver, "stat").mockImplementation(async (bucket, path) => {
      const snapshot = await stat(bucket, path);
      // commitSource stats once, then verifyNamedGeneration stats before and after hashing.
      if (path === name && ++reads === 3) {
        entered.resolve();
        await release.promise;
      }
      return snapshot;
    });
    const oldCommit = staging.commitSource!(sourceOwner, first, guard);
    const oldResult = oldCommit.then(() => null, (error: unknown) => error);
    try {
      const reached = await Promise.race([entered.promise.then(() => true), oldResult.then(() => false)]);
      expect(reached).toBe(true);
      await fenceSource(db, first);
      expect(await staging.remove(name, first.generation)).toBe("deleted");
      const second = await staging.stageSource!(sourceOwner, bytes, "application/json", guard, "fixture-attempt");
      await fenceSource(db, second);
      expect(await staging.remove(name, second.generation)).toBe("deleted");
      const third = await staging.stageSource!(sourceOwner, bytes, "application/json", guard, "fixture-attempt");
      await staging.commitSource!(sourceOwner, third, guard);
      release.resolve();
      const error = await oldResult;
      expect(error).toBeInstanceOf(StateConflict);
      expect((error as Error).message).toBe("review source generation reclaimed");
      expect(await readStudioReviewSourceRecord(db, sourceOwner, recordId)).toMatchObject({ state: "staged", staged: third.generation });
      expect(await driver.stat(BUCKET, objectOf(first.digest))).toBeNull();
    } finally {
      release.resolve();
      gate.mockRestore();
      await oldResult;
    }
  });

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

  test("GLB is untimed in storage but is not yet admitted by the browser media route", async () => {
    const { db, store } = await setup();
    const bytes = Buffer.from("glTF verified by the broker");
    expect(STUDIO_MEDIA_TYPES as readonly string[]).not.toContain("model/gltf-binary");
    const media = await store.put(OWNER, bytes, "model/gltf-binary");
    expect(media).toEqual({ digest: digestOf(bytes), bytes: bytes.length, mediaType: "model/gltf-binary", durationSeconds: null });
    expect(await db.get(hostedArtifactProductionGrantPath(OWNER.accountId, media.digest, OWNER.productionId))).not.toBeNull();
    expect(await store.stat(OWNER, media.digest)).toEqual(media);
    expect(Buffer.from((await store.readRange(OWNER, media.digest, { start: 0, end: bytes.length - 1 }))!)).toEqual(bytes);
  });

  test("forwards a configured cache scope requirement while the default store stays unscoped", async () => {
    const { db, driver, dir, store: defaultStore } = await setup();
    const configured = createStudioMediaStore({
      db, driver, bucket: BUCKET, cacheDir: join(dir, "scoped"), probe: async () => ({ durationSeconds: 1 }),
      cache: { maxBytes: 1024 * 1024, requireScope: true },
    });
    const bytes = Buffer.from("scoped image");
    await expect(configured.put(OWNER, bytes, "image/png")).rejects.toMatchObject({ code: "storage_unavailable", phase: "persist" });
    expect(await db.get(hostedArtifactPath(OWNER.accountId, digestOf(bytes)))).toBeNull();
    const recordId = `rm_${"a".repeat(40)}`;
    const stagedOwner: StudioMediaOwner = { ...OWNER, unitId: "review-media/animatic", operation: recordId, staging: { recordId, generation: 1 } };
    // A cached store does not stage review media: its own step, not the one for a driver that has no list.
    await expect(configured.put(stagedOwner, bytes, "image/png", async () => { })).rejects.toMatchObject({ code: "storage_unavailable", phase: "cached_store_staging" });
    const untilMs = Date.now() + 60_000;
    const capacity = await configured.reserveCapacity!(bytes.length, untilMs);
    expect(capacity.bytes).toBe(bytes.length);
    const media = await withArtifactScope({ untilMs, capacity }, () => configured.put(OWNER, bytes, "image/png"));
    expect(media.digest).toBe(digestOf(bytes));
    expect((await defaultStore.put(OWNER, Buffer.from("unscoped image"), "image/png")).durationSeconds).toBeNull();
  });

  test("disposal drains in-flight puts and refuses new store and staging operations", async () => {
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const { store } = await setup(async () => { entered.resolve(); await release.promise; return { durationSeconds: 1 }; });
    const prior = store.artifactStore(OWNER);
    const pending = store.put(OWNER, Buffer.from("timed media"), "audio/wav");
    await entered.promise;
    const disposal = store.dispose!();
    let settled = false;
    void disposal.then(() => { settled = true; });
    expect(store.dispose!()).toBe(disposal);
    await Promise.resolve();
    expect(settled).toBe(false);
    await expect(store.put(OWNER, Buffer.from("later"), "image/png")).rejects.toMatchObject({ code: "storage_unavailable" });
    await expect(store.readRange(OWNER, digestOf("timed media"), { start: 0, end: 0 })).rejects.toMatchObject({ code: "storage_unavailable" });
    await expect(store.reserveCapacity!(1, Date.now() + 60_000)).rejects.toMatchObject({ code: "storage_unavailable" });
    await expect(store.stat(OWNER, digestOf("timed media"))).rejects.toMatchObject({ code: "storage_unavailable" });
    await expect(store.checkIntegrity!(OWNER, digestOf("timed media"))).rejects.toMatchObject({ code: "storage_unavailable" });
    expect(() => store.artifactStore(OWNER)).toThrow(StudioMediaRefused);
    await expect(prior.put(Buffer.from("later"), "image/png")).rejects.toMatchObject({ code: "storage_unavailable" });
    await expect(store.staging!.stored({ digest: digestOf("later"), bytes: 5, mediaType: "image/png" })).rejects.toMatchObject({ code: "storage_unavailable" });
    release.resolve();
    expect((await pending).durationSeconds).toBe(1);
    await disposal;
    expect(settled).toBe(true);
  });

  test("a lost lease refuses owned metadata and grants even when bytes were stored", async () => {
    const { db, driver, store } = await setup();
    const bytes = Buffer.from("guarded pixels");
    const digest = digestOf(bytes);
    const guard = async () => { throw new StateConflict("lease lost"); };
    await expect(store.put(OWNER, bytes, "image/png", guard)).rejects.toThrow("lease lost");
    expect(await driver.stat(BUCKET, objectOf(digest))).not.toBeNull();
    expect(await db.get(hostedArtifactPath(OWNER.accountId, digest))).toBeNull();
    expect(await db.get(hostedArtifactProductionGrantPath(OWNER.accountId, digest, OWNER.productionId))).toBeNull();
    expect(await db.get(hostedArtifactSourceGrantPath(OWNER.accountId, digest, OWNER))).toBeNull();
    expect(await store.stat(OWNER, digest)).toBeNull();
    expect(await store.readRange(OWNER, digest, { start: 0, end: bytes.length - 1 })).toBeNull();
  });

  test("the grant transaction also checks the lease when it changes after metadata", async () => {
    const { db, store } = await setup();
    const path = "leases/current";
    await db.transaction(async (tx) => { tx.create(path, { held: true }); });
    const transact = db.transaction.bind(db);
    let first = true;
    db.transaction = async (body) => {
      const result = await transact(body);
      if (first) {
        first = false;
        await transact(async (tx) => { tx.set(path, { held: false }); });
      }
      return result;
    };
    const guard = async (tx: StateTransaction) => {
      if (!(await tx.get<{ held: boolean }>(path))?.held) throw new StateConflict("lease lost");
    };
    const bytes = Buffer.from("lost between writes");
    const digest = digestOf(bytes);
    await expect(store.put(OWNER, bytes, "image/png", guard)).rejects.toThrow("lease lost");
    expect(await db.get(hostedArtifactPath(OWNER.accountId, digest))).not.toBeNull();
    expect(await db.get(hostedArtifactProductionGrantPath(OWNER.accountId, digest, OWNER.productionId))).toBeNull();
    expect(await db.get(hostedArtifactSourceGrantPath(OWNER.accountId, digest, OWNER))).toBeNull();
    expect(await store.stat(OWNER, digest)).toBeNull();
    expect(await store.readRange(OWNER, digest, { start: 0, end: bytes.length - 1 })).toBeNull();
  });

  test("the owned artifact registry applies its guard to the grant transaction", async () => {
    const { db, driver, dir } = await setup();
    const raw = new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: dir, prefix: STUDIO_MEDIA_PREFIX, immutableWrites: true });
    const guarded = createOwnedArtifactStore({ accountId: OWNER.accountId, source: OWNER, state: db, store: raw, guard: async () => { throw new StateConflict("lease lost"); } });
    const bytes = Buffer.from("registry guarded bytes");
    const digest = digestOf(bytes);
    await expect(guarded.put(bytes, "image/png")).rejects.toThrow("lease lost");
    expect(await driver.stat(BUCKET, objectOf(digest))).not.toBeNull();
    expect(await db.get(hostedArtifactPath(OWNER.accountId, digest))).toBeNull();
    expect(await db.get(hostedArtifactProductionGrantPath(OWNER.accountId, digest, OWNER.productionId))).toBeNull();
    expect(await db.get(hostedArtifactSourceGrantPath(OWNER.accountId, digest, OWNER))).toBeNull();
    expect(await guarded.get(digest as ArtifactDigest)).toBeNull();
  });

  test("an active lease permits both metadata and grant writes", async () => {
    const { db, store } = await setup();
    const path = "leases/current";
    await db.transaction(async (tx) => { tx.create(path, { held: true }); });
    let checks = 0;
    const guard = async (tx: StateTransaction) => {
      checks++;
      if (!(await tx.get<{ held: boolean }>(path))?.held) throw new StateConflict("lease lost");
    };
    const media = await store.put(OWNER, Buffer.from("active lease"), "image/png", guard);
    expect(checks).toBe(2);
    expect(await store.stat(OWNER, media.digest)).toEqual(media);
    expect(await db.get(hostedArtifactProductionGrantPath(OWNER.accountId, media.digest, OWNER.productionId))).not.toBeNull();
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

  test("legacy granted media remains readable without a duration and reads do not rewrite its record", async () => {
    const { db, driver, store, dir } = await setup(async () => ({ durationSeconds: 1.25 }));
    const rawStore = new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: dir, prefix: STUDIO_MEDIA_PREFIX, immutableWrites: true });
    const legacy = createOwnedArtifactStore({ accountId: OWNER.accountId, source: { productionId: OWNER.productionId, unitId: OWNER.unitId, operation: OWNER.operation }, state: db, store: rawStore });
    for (const mediaType of ["video/mp4", "image/png"]) {
      const bytes = Buffer.from(`legacy ${mediaType}`);
      const item = await legacy.put(bytes, mediaType);
      const recordPath = hostedArtifactPath(OWNER.accountId, item.digest);
      const before = await db.get<Record<string, unknown>>(recordPath);
      expect(before?.durationSeconds).toBeUndefined();
      expect(await store.stat(OWNER, item.digest)).toEqual({ digest: item.digest, bytes: bytes.length, mediaType, durationSeconds: null });
      expect(text(await store.readRange(OWNER, item.digest, { start: 0, end: bytes.length - 1 }))).toBe(bytes.toString());
      expect(await db.get(recordPath)).toEqual(before);
    }
  });

  test("driver stat failures are typed and hide object identifiers", async () => {
    const { driver, store } = await setup();
    const artifact = await store.artifactStore(OWNER).put(Buffer.from("stat source"), "image/png");
    driver.failStat = true;
    await expectStorageFailure(store.readRange(OWNER, artifact.digest, { start: 0, end: 1 }));
    await expectStorageFailure(store.artifactStore(OWNER).get(artifact.digest));
    await expectStorageFailure(store.artifactStore(OWNER).verify(artifact.digest));
  });

  test("generation verification failures are typed and hide object identifiers", async () => {
    const { driver, store } = await setup();
    const bytes = Buffer.from("verify source");
    const media = await store.put(OWNER, bytes, "image/png");
    const generation = (await driver.stat(BUCKET, objectOf(media.digest)))!.generation;
    driver.beginSegment();
    driver.failReadAt = 1;
    await expectStorageFailure(store.readRange(OWNER, media.digest, { start: 0, end: 1 }), [BUCKET, objectOf(media.digest), media.digest.slice(7)]);
    expect(driver.failedReads).toBe(1);
    expect(driver.ranges).toEqual([{ start: 0, end: bytes.length - 1, generation }]);
    driver.beginSegment();
    expect(text(await store.readRange(OWNER, media.digest, { start: 0, end: 1 }))).toBe("ve");
    expect(driver.ranges).toEqual([
      { start: 0, end: bytes.length - 1, generation },
      { start: 0, end: 1, generation },
    ]);
  });

  test("range download failures are typed and hide object identifiers", async () => {
    const { driver, store } = await setup();
    const bytes = Buffer.from("range source");
    const media = await store.put(OWNER, bytes, "image/png");
    const generation = (await driver.stat(BUCKET, objectOf(media.digest)))!.generation;
    driver.beginSegment();
    driver.failReadAt = 2;
    await expectStorageFailure(store.readRange(OWNER, media.digest, { start: 0, end: 1 }), [BUCKET, objectOf(media.digest), media.digest.slice(7)]);
    expect(driver.failedReads).toBe(1);
    expect(driver.ranges).toEqual([
      { start: 0, end: bytes.length - 1, generation },
      { start: 0, end: 1, generation },
    ]);
  });

  test("both write paths type storage failures without publishing grants", async () => {
    const { db, driver, store } = await setup();
    const source = Buffer.from("failed source");
    driver.failUpload = true;
    await expectStorageFailure(store.put(OWNER, source, "image/png"));
    await expectStorageFailure(store.artifactStore(OWNER).put(source, "image/png"));
    expect(await db.get(hostedArtifactPath(OWNER.accountId, digestOf(source)))).toBeNull();
    expect(await db.get(hostedArtifactProductionGrantPath(OWNER.accountId, digestOf(source), OWNER.productionId))).toBeNull();
  });

  test("a storage refusal names its step and what was thrown there, and nothing else of it", async () => {
    const { driver, store } = await setup();
    const failing = async () => { throw Object.assign(new Error("no space left on /var/secret/path"), { code: "ENOSPC" }); };
    Object.assign(driver, { guardedUpload: failing, upload: failing });
    let caught: unknown;
    try { await store.put(OWNER, Buffer.from("full disk source"), "image/png"); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(StudioMediaRefused);
    const refused = caught as StudioMediaRefused;
    expect(refused.message).toBe("storage_unavailable");
    expect(refused.phase).toBe("persist");
    expect(refused.thrown).toEqual({ name: "Error", code: "ENOSPC" });
    expect(JSON.stringify(refused)).not.toContain("secret");
    expect((refused as Error & { cause?: unknown }).cause).toBeUndefined();
  });

  test("an error class or a code that is not on the lists is reported as other, however identifier-shaped it is", async () => {
    const { driver, store } = await setup();
    class VendorQuotaError extends Error { override name = "VendorQuotaError"; }
    const failing = async () => { throw Object.assign(new VendorQuotaError("quota for project acme-secret"), { code: "ACME_SECRET_QUOTA" }); };
    Object.assign(driver, { guardedUpload: failing, upload: failing });
    let caught: unknown;
    try { await store.put(OWNER, Buffer.from("quota source"), "image/png"); } catch (error) { caught = error; }
    const refused = caught as StudioMediaRefused;
    expect(refused.phase).toBe("persist");
    expect(refused.thrown).toEqual({ name: "other", code: "other" });
    expect(JSON.stringify(refused)).not.toContain("ACME");
    expect(JSON.stringify(refused)).not.toContain("Vendor");
  });

  test("a disposed store refuses with its own step, apart from a failed storage call", async () => {
    const { store } = await setup();
    await store.dispose!();
    let caught: unknown;
    try { await store.put(OWNER, Buffer.from("late"), "image/png"); } catch (error) { caught = error; }
    expect((caught as StudioMediaRefused).phase).toBe("store_disposed");
    expect((caught as StudioMediaRefused).thrown).toBeNull();
  });

  test("integrity checks the production grant before storage and shares verified generations with range reads", async () => {
    const { db, driver, store } = await setup();
    const bytes = Buffer.from("integrity source");
    const media = await store.put(OWNER, bytes, "image/png");
    const generation = (await driver.stat(BUCKET, objectOf(media.digest)))!.generation;
    const matched = { kind: "matched", bytes: bytes.length, mediaType: "image/png" } as const;
    driver.beginSegment();

    expect(await store.checkIntegrity!(OWNER, media.digest)).toEqual(matched);
    expect(await store.checkIntegrity!(OWNER, media.digest)).toEqual(matched);
    expect(driver.ranges).toEqual([{ start: 0, end: bytes.length - 1, generation }]);
    expect(text(await store.readRange(OWNER, media.digest, { start: 0, end: 2 }))).toBe("int");
    expect(driver.ranges).toHaveLength(2);

    await db.transaction(async (tx) => { tx.delete(hostedArtifactProductionGrantPath(OWNER.accountId, media.digest, OWNER.productionId)); });
    driver.failStat = true;
    expect(await store.checkIntegrity!(OWNER, media.digest)).toEqual({ kind: "unavailable", reason: "not_granted" });
    expect(await store.checkIntegrity!(OTHER, media.digest)).toEqual({ kind: "unavailable", reason: "not_granted" });
    expect(await store.checkIntegrity!(OWNER, "sha256:invalid")).toEqual({ kind: "unavailable", reason: "not_granted" });
    expect(await store.readRange(OWNER, media.digest, { start: 0, end: 2 })).toBeNull();
    expect(driver.ranges).toHaveLength(2);
  });

  test("integrity reports same-size corruption without caching or serving it, then verifies repaired bytes", async () => {
    const { driver, store } = await setup();
    const bytes = Buffer.from("0123456789");
    const media = await store.put(OWNER, bytes, "image/png");
    const matched = { kind: "matched", bytes: bytes.length, mediaType: "image/png" } as const;
    const mismatch = { kind: "mismatch", bytes: bytes.length, mediaType: "image/png" } as const;
    expect(await store.checkIntegrity!(OWNER, media.digest)).toEqual(matched);

    const oldGeneration = (await driver.stat(BUCKET, objectOf(media.digest)))!.generation;
    const replacement = await driver.upload(BUCKET, objectOf(media.digest), "abcdefghij");
    expect(replacement.generation).not.toBe(oldGeneration);
    driver.beginSegment();
    expect(await store.checkIntegrity!(OWNER, media.digest)).toEqual(mismatch);
    expect(await store.checkIntegrity!(OWNER, media.digest)).toEqual(mismatch);
    expect(await store.readRange(OWNER, media.digest, { start: 0, end: bytes.length - 1 })).toBeNull();
    expect(driver.ranges).toEqual([
      { start: 0, end: bytes.length - 1, generation: replacement.generation },
      { start: 0, end: bytes.length - 1, generation: replacement.generation },
      { start: 0, end: bytes.length - 1, generation: replacement.generation },
    ]);

    const repaired = await driver.upload(BUCKET, objectOf(media.digest), bytes);
    driver.beginSegment();
    expect(await store.checkIntegrity!(OWNER, media.digest)).toEqual(matched);
    expect(await store.checkIntegrity!(OWNER, media.digest)).toEqual(matched);
    expect(Buffer.from((await store.readRange(OWNER, media.digest, { start: 0, end: bytes.length - 1 }))!)).toEqual(bytes);
    expect(driver.ranges).toEqual([
      { start: 0, end: bytes.length - 1, generation: repaired.generation },
      { start: 0, end: bytes.length - 1, generation: repaired.generation },
    ]);
  });

  test("missing objects and invalid metadata clear earlier matching verifications", async () => {
    const { driver, store } = await setup();
    const bytes = Buffer.from("metadata source");
    const media = await store.put(OWNER, bytes, "image/png");
    const matched = { kind: "matched", bytes: bytes.length, mediaType: "image/png" } as const;
    const missing = { kind: "unavailable", reason: "object_missing" } as const;
    expect(await store.checkIntegrity!(OWNER, media.digest)).toEqual(matched);

    driver.sizeOverride = bytes.length - 1;
    expect(await store.checkIntegrity!(OWNER, media.digest)).toEqual(missing);
    expect(await store.readRange(OWNER, media.digest, { start: 0, end: 1 })).toBeNull();
    driver.sizeOverride = null;
    driver.beginSegment();
    expect(await store.checkIntegrity!(OWNER, media.digest)).toEqual(matched);
    expect(driver.ranges).toHaveLength(1);

    driver.generationOverride = 0;
    expect(await store.checkIntegrity!(OWNER, media.digest)).toEqual(missing);
    expect(await store.readRange(OWNER, media.digest, { start: 0, end: 1 })).toBeNull();
    driver.generationOverride = null;
    driver.beginSegment();
    expect(await store.checkIntegrity!(OWNER, media.digest)).toEqual(matched);
    expect(driver.ranges).toHaveLength(1);

    await driver.delete(BUCKET, objectOf(media.digest));
    expect(await store.checkIntegrity!(OWNER, media.digest)).toEqual(missing);
    expect(await store.readRange(OWNER, media.digest, { start: 0, end: 1 })).toBeNull();
    await driver.upload(BUCKET, objectOf(media.digest), bytes);
    driver.beginSegment();
    expect(await store.checkIntegrity!(OWNER, media.digest)).toEqual(matched);
    expect(driver.ranges).toHaveLength(1);
  });

  test("short and generation-raced reads are unavailable, never mismatches or served bytes", async () => {
    const { driver, store } = await setup();
    const bytes = Buffer.from("original");
    const media = await store.put(OWNER, bytes, "image/png");
    const unreadable = { kind: "unavailable", reason: "unreadable" } as const;
    const matched = { kind: "matched", bytes: bytes.length, mediaType: "image/png" } as const;
    driver.beginSegment();
    driver.shortNextRange = true;
    expect(await store.checkIntegrity!(OWNER, media.digest)).toEqual(unreadable);
    expect(await store.checkIntegrity!(OWNER, media.digest)).toEqual(matched);
    expect(driver.ranges).toHaveLength(2);

    await driver.upload(BUCKET, objectOf(media.digest), bytes);
    driver.shortNextRange = true;
    expect(await store.readRange(OWNER, media.digest, { start: 0, end: bytes.length - 1 })).toBeNull();
    expect(await store.checkIntegrity!(OWNER, media.digest)).toEqual(matched);

    await driver.upload(BUCKET, objectOf(media.digest), bytes);
    driver.replaceOnNextRead = "replaced";
    expect(await store.checkIntegrity!(OWNER, media.digest)).toEqual(unreadable);
    expect(await store.checkIntegrity!(OWNER, media.digest)).toEqual({ kind: "mismatch", bytes: bytes.length, mediaType: "image/png" });
    expect(await store.readRange(OWNER, media.digest, { start: 0, end: bytes.length - 1 })).toBeNull();
    await driver.upload(BUCKET, objectOf(media.digest), bytes);
    expect(await store.checkIntegrity!(OWNER, media.digest)).toEqual(matched);
  });

  test("integrity driver failures propagate as storage errors instead of unavailable results", async () => {
    const { driver, store } = await setup();
    const media = await store.put(OWNER, Buffer.from("failure source"), "image/png");
    driver.failStat = true;
    await expectStorageFailure(store.checkIntegrity!(OWNER, media.digest));
    driver.failStat = false;
    driver.beginSegment();
    driver.failReadAt = 1;
    await expectStorageFailure(store.checkIntegrity!(OWNER, media.digest));
    expect(driver.failedReads).toBe(1);
    expect(await store.checkIntegrity!(OWNER, media.digest)).toEqual({ kind: "matched", bytes: media.bytes, mediaType: media.mediaType });
  });

  test("canceling an integrity check leaves a concurrent range verification running", async () => {
    const { driver, store } = await setup();
    const bytes = Buffer.from("concurrent integrity");
    const media = await store.put(OWNER, bytes, "image/png");
    const generation = (await driver.stat(BUCKET, objectOf(media.digest)))!.generation;
    driver.beginSegment();
    driver.holdNextRange = true;
    driver.watchStats = true;
    const controller = new AbortController();
    const first = store.checkIntegrity!(OWNER, media.digest, controller.signal);
    await driver.entered.promise;
    const second = store.readRange(OWNER, media.digest, { start: 0, end: 2 });
    await driver.twoStats.promise;
    const subscribed = Promise.withResolvers<void>();
    setImmediate(() => subscribed.resolve());
    await subscribed.promise;
    controller.abort();
    try {
      expect(await first).toEqual({ kind: "unavailable", reason: "unreadable" });
      expect(driver.abortedRanges).toBe(0);
    } finally {
      driver.release.resolve();
    }
    expect(text(await second)).toBe("con");
    expect(await store.checkIntegrity!(OWNER, media.digest)).toEqual({ kind: "matched", bytes: bytes.length, mediaType: "image/png" });
    expect(driver.ranges).toEqual([
      { start: 0, end: bytes.length - 1, generation },
      { start: 0, end: 2, generation },
    ]);
  });

  test("an aborted integrity check cannot cache a partial verification", async () => {
    const { driver, store } = await setup();
    const bytes = Buffer.from("abort integrity");
    const media = await store.put(OWNER, bytes, "image/png");
    const aborted = new AbortController();
    aborted.abort();
    driver.beginSegment();
    expect(await store.checkIntegrity!(OWNER, media.digest, aborted.signal)).toEqual({ kind: "unavailable", reason: "unreadable" });
    expect(driver.ranges).toHaveLength(0);

    driver.holdNextRange = true;
    const controller = new AbortController();
    const pending = store.checkIntegrity!(OWNER, media.digest, controller.signal);
    await driver.entered.promise;
    controller.abort();
    try {
      expect(await pending).toEqual({ kind: "unavailable", reason: "unreadable" });
      expect(driver.abortedRanges).toBe(1);
    } finally {
      driver.release.resolve();
    }
    expect(await store.checkIntegrity!(OWNER, media.digest)).toEqual({ kind: "matched", bytes: bytes.length, mediaType: "image/png" });
    expect(driver.ranges).toHaveLength(2);
  });

  test("verifies each generation once, clamps in the store, and refuses tampered bytes", async () => {
    const { driver, store } = await setup();
    const media = await store.put(OWNER, Buffer.from("0123456789"), "image/png");
    const generation = (await driver.stat(BUCKET, objectOf(media.digest)))!.generation;
    driver.beginSegment();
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
    driver.beginSegment();
    expect(await store.readRange(OWNER, media.digest, { start: 3, end: 4 })).toEqual(new Uint8Array([65, 65]));
    expect(driver.ranges).toEqual([
      { start: 0, end: 1024 * 1024 - 1, generation },
      { start: 1024 * 1024, end: 1024 * 1024 + 7, generation },
      { start: 3, end: 4, generation },
    ]);
  });

  test("a canceled verification stops its waiter and never caches its partial generation", async () => {
    const { driver, store } = await setup();
    const media = await store.put(OWNER, Buffer.alloc(2 * 1024 * 1024 + 4, 67), "image/png");
    driver.beginSegment();
    driver.holdNextRange = true;
    const controller = new AbortController();
    const pending = store.readRange(OWNER, media.digest, { start: 0, end: 3 }, controller.signal);
    await driver.entered.promise;
    controller.abort();
    const nextTurn = Promise.withResolvers<"still-waiting">();
    setImmediate(() => nextTurn.resolve("still-waiting"));
    try {
      expect(await Promise.race([pending, nextTurn.promise])).toBeNull();
      expect(driver.abortedRanges).toBe(1);
      expect(driver.ranges).toHaveLength(1);
    } finally {
      driver.release.resolve();
      await pending;
    }
    const before = driver.ranges.length;
    expect(await store.readRange(OWNER, media.digest, { start: 0, end: 3 })).toEqual(new Uint8Array([67, 67, 67, 67]));
    expect(driver.ranges.length - before).toBe(4);
    expect(driver.ranges.slice(before, before + 3).map((range) => range.start)).toEqual([0, 1024 * 1024, 2 * 1024 * 1024]);
  });

  test("concurrent cold ranges share a generation verification and warm reads skip it", async () => {
    const { driver, store } = await setup();
    const media = await store.put(OWNER, Buffer.alloc(2 * 1024 * 1024 + 4, 68), "image/png");
    driver.beginSegment();
    driver.holdNextRange = true;
    driver.watchStats = true;
    const first = store.readRange(OWNER, media.digest, { start: 0, end: 1 });
    await driver.entered.promise;
    const second = store.readRange(OWNER, media.digest, { start: 2, end: 3 });
    await driver.twoStats.promise;
    const subscribed = Promise.withResolvers<void>();
    setImmediate(() => subscribed.resolve());
    await subscribed.promise;
    driver.release.resolve();
    expect(await first).toEqual(new Uint8Array([68, 68]));
    expect(await second).toEqual(new Uint8Array([68, 68]));
    expect(driver.ranges.filter((range) => range.end - range.start > 2).map((range) => range.start))
      .toEqual([0, 1024 * 1024, 2 * 1024 * 1024]);
    const before = driver.ranges.length;
    expect(await store.readRange(OWNER, media.digest, { start: 4, end: 5 })).toEqual(new Uint8Array([68, 68]));
    expect(driver.ranges.length - before).toBe(1);
  });

  test("one canceled waiter leaves the shared verification running for its peer", async () => {
    const { driver, store } = await setup();
    const media = await store.put(OWNER, Buffer.alloc(2 * 1024 * 1024 + 4, 69), "image/png");
    driver.beginSegment();
    driver.holdNextRange = true;
    driver.watchStats = true;
    const controller = new AbortController();
    const first = store.readRange(OWNER, media.digest, { start: 0, end: 1 }, controller.signal);
    await driver.entered.promise;
    const second = store.readRange(OWNER, media.digest, { start: 2, end: 3 });
    await driver.twoStats.promise;
    const subscribed = Promise.withResolvers<void>();
    setImmediate(() => subscribed.resolve());
    await subscribed.promise;
    controller.abort();
    const nextTurn = Promise.withResolvers<"still-waiting">();
    setImmediate(() => nextTurn.resolve("still-waiting"));
    try {
      expect(await Promise.race([first, nextTurn.promise])).toBeNull();
      expect(driver.abortedRanges).toBe(0);
    } finally {
      driver.release.resolve();
    }
    expect(await second).toEqual(new Uint8Array([69, 69]));
    expect(driver.ranges.filter((range) => range.end - range.start > 2).map((range) => range.start))
      .toEqual([0, 1024 * 1024, 2 * 1024 * 1024]);
  });

  test("canceling a warm object's final range cancels only that download", async () => {
    const { driver, store } = await setup();
    const media = await store.put(OWNER, Buffer.from("warm range"), "image/png");
    expect(text(await store.readRange(OWNER, media.digest, { start: 0, end: 0 }))).toBe("w");
    driver.holdNextRange = true;
    const controller = new AbortController();
    const pending = store.readRange(OWNER, media.digest, { start: 1, end: 3 }, controller.signal);
    await driver.entered.promise;
    controller.abort();
    expect(await pending).toBeNull();
    expect(driver.abortedRanges).toBe(1);
    const before = driver.ranges.length;
    expect(text(await store.readRange(OWNER, media.digest, { start: 1, end: 3 }))).toBe("arm");
    expect(driver.ranges.length - before).toBe(1);
  });

  test("a new waiter does not overlap an uninterruptible canceled chunk", async () => {
    const { driver, store } = await setup();
    const media = await store.put(OWNER, Buffer.alloc(1024 * 1024 + 4, 72), "image/png");
    driver.beginSegment();
    driver.holdNextRange = true;
    driver.ignoreRangeAbort = true;
    driver.watchStats = true;
    const controller = new AbortController();
    const first = store.readRange(OWNER, media.digest, { start: 0, end: 1 }, controller.signal);
    await driver.entered.promise;
    controller.abort();
    expect(await first).toBeNull();
    const second = store.readRange(OWNER, media.digest, { start: 2, end: 3 });
    await driver.twoStats.promise;
    const turn = Promise.withResolvers<void>();
    setImmediate(() => turn.resolve());
    await turn.promise;
    expect(driver.ranges).toHaveLength(1);
    driver.release.resolve();
    expect(await second).toEqual(new Uint8Array([72, 72]));
    expect(driver.ranges.map((range) => range.start)).toEqual([0, 0, 1024 * 1024, 2]);
  });

  test("the cloud driver destroys its in-flight bounded stream on cancellation", async () => {
    const stream = new PassThrough();
    const calls: unknown[] = [];
    const storage = {
      bucket(name: string) {
        return {
          file(path: string, options: unknown) {
            calls.push({ name, path, options });
            return { createReadStream(range: unknown) { calls.push(range); return stream; } };
          }
        };
      },
    };
    const driver = new CloudGcsStorageDriver(storage as never);
    const controller = new AbortController();
    const pending = driver.downloadRange(BUCKET, "/object", { start: 2, end: 7 }, 19, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(stream.destroyed).toBe(true);
    expect(calls).toEqual([
      { name: BUCKET, path: "object", options: { generation: 19 } },
      { start: 2, end: 7 },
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

  test("a file-backed timed probe uses the source inode without a second local copy", async () => {
    let source = "", root = "", expectedInode = 0;
    const fixture = await setup(async ({ path }) => {
      expect((await stat(path)).ino).toBe(expectedInode);
      const matching: string[] = [];
      const visit = async (directory: string): Promise<void> => {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
          const name = join(directory, entry.name);
          if (entry.isDirectory()) await visit(name);
          else if (entry.isFile() && (await stat(name)).size === 19) matching.push(name);
        }
      };
      await visit(root);
      expect(matching).toEqual([source]);
      return { durationSeconds: 1 };
    });
    root = fixture.dir;
    source = join(root, "source.wav");
    await writeFile(source, "audio source bytes!");
    expectedInode = (await stat(source)).ino;
    const stored = await fixture.store.artifactStore(OWNER).put(source, "audio/wav");
    expect(stored.bytes).toBe(19);
  });

  for (const mediaType of ["audio/wav", "image/png"] as const) {
    test(`publish mode sends a ${mediaType} file directly and preserves ownership`, async () => {
      let source = "", inode = 0, probes = 0;
      const { db, driver, store, dir: root } = await setup(async ({ path }, actualType) => {
        probes++;
        expect(path).toBe(source);
        expect((await stat(path)).ino).toBe(inode);
        expect(actualType).toBe(mediaType);
        return { durationSeconds: 3.5 };
      });
      source = join(root, "provider-result");
      const bytes = Buffer.from(`file result ${mediaType}`);
      await writeFile(source, bytes);
      inode = (await stat(source)).ino;
      const publish = spyOn(GcsArtifactStore.prototype, "publishFile");
      const put = spyOn(GcsArtifactStore.prototype, "put");
      const verify = spyOn(GcsArtifactStore.prototype, "verify");
      try {
        const artifact = await store.artifactStore(OWNER, undefined, { files: "publish" }).put(source, mediaType);
        expect(artifact).toMatchObject({ digest: digestOf(bytes), bytes: bytes.length, mediaType, path: source });
        expect(publish).toHaveBeenCalledTimes(1);
        expect(publish).toHaveBeenCalledWith(source, mediaType);
        expect(put).not.toHaveBeenCalled();
        expect(verify).toHaveBeenCalledWith(artifact.digest);
        expect(probes).toBe(mediaType === "audio/wav" ? 1 : 0);
        const durationSeconds = mediaType === "audio/wav" ? 3.5 : null;
        expect(await db.get(hostedArtifactPath(OWNER.accountId, artifact.digest))).toMatchObject({
          digest: artifact.digest, bytes: bytes.length, mediaType, durationSeconds,
        });
        expect(await db.get(hostedArtifactProductionGrantPath(OWNER.accountId, artifact.digest, OWNER.productionId))).not.toBeNull();
        expect(await db.get(hostedArtifactSourceGrantPath(OWNER.accountId, artifact.digest, OWNER))).not.toBeNull();
        expect(await store.stat(OWNER, artifact.digest)).toMatchObject({ durationSeconds });
        expect(await driver.stat(BUCKET, objectOf(artifact.digest))).not.toBeNull();
        expect(await readFile(source)).toEqual(bytes);
      } finally {
        verify.mockRestore(); put.mockRestore(); publish.mockRestore();
      }
    });
  }

  test("publish mode leaves bytes on put and the default and cache modes leave files on put", async () => {
    const { store, dir: root } = await setup(async () => ({ durationSeconds: 2 }));
    const file = join(root, "default-file");
    await writeFile(file, "default file bytes");
    const publish = spyOn(GcsArtifactStore.prototype, "publishFile");
    const put = spyOn(GcsArtifactStore.prototype, "put");
    try {
      await store.artifactStore(OWNER, undefined, { files: "publish" }).put(Buffer.from("byte source"), "audio/wav");
      await store.artifactStore(OWNER, undefined, { files: "publish" }).put("literal content, not a path", "image/png");
      await store.artifactStore(OWNER).put(file, "image/png");
      await store.artifactStore(OWNER, undefined, { files: "cache" }).put(file, "image/png");
      expect(put).toHaveBeenCalledTimes(4);
      expect(publish).not.toHaveBeenCalled();
    } finally {
      put.mockRestore(); publish.mockRestore();
    }
  });

  test("publish mode leaves review staging in its existing namespace", async () => {
    const { store, driver, dir: root } = await setup();
    const recordId = `rm_${"a".repeat(40)}`;
    const owner: StudioMediaOwner = { ...OWNER, unitId: "review-media/animatic", operation: recordId, staging: { recordId, generation: 1 } };
    const bytes = Buffer.from("staged image file");
    const file = join(root, "staged-file");
    await writeFile(file, bytes);
    const publish = spyOn(GcsArtifactStore.prototype, "publishFile");
    const put = spyOn(GcsArtifactStore.prototype, "put");
    try {
      const stored = await store.artifactStore(owner, async () => { }, { files: "publish" }).put(file, "image/png");
      expect(stored.digest).toBe(digestOf(bytes));
      expect(await store.staging!.source(owner, { digest: stored.digest, bytes: bytes.length, mediaType: "image/png" })).not.toBeNull();
      expect(await driver.stat(BUCKET, objectOf(stored.digest))).toBeNull();
      expect(publish).not.toHaveBeenCalled();
      expect(put).not.toHaveBeenCalled();
    } finally {
      put.mockRestore(); publish.mockRestore();
    }
  });

  test("publish mode does not require cache scope or capacity for a file", async () => {
    const { db, driver, dir: root } = await setup();
    const store = createStudioMediaStore({
      db, driver, bucket: BUCKET, cacheDir: join(root, "limited"), probe: async () => ({ durationSeconds: 1 }),
      cache: { maxBytes: 64, requireScope: true },
    });
    const file = join(root, "uncached-audio");
    await writeFile(file, "uncached audio");
    const result = await store.artifactStore(OWNER, undefined, { files: "publish" }).put(file, "audio/wav");
    expect(result.digest).toBe(digestOf("uncached audio"));
    expect((await store.stat(OWNER, result.digest))?.durationSeconds).toBe(1);
    await expect(store.artifactStore(OWNER).put(file, "audio/wav")).rejects.toMatchObject({ code: "storage_unavailable" });
  });

  test("a full pinned cache times out default and cache files while publish finishes", async () => {
    const { db, driver, dir: root } = await setup();
    const store = createStudioMediaStore({
      db, driver, bucket: BUCKET, cacheDir: join(root, "full-cache"),
      probe: async () => ({ durationSeconds: 1 }), cache: { maxBytes: 8, requireScope: true },
    });
    const file = join(root, "result");
    await writeFile(file, "12345678");
    const ready = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const holder = withArtifactScope({ untilMs: 0 }, async () => {
      await store.artifactStore(OWNER).put(Buffer.from("abcdefgh"), "image/png");
      ready.resolve();
      await release.promise;
    });
    const pending: Promise<unknown>[] = [];
    try {
      await Promise.race([ready.promise, holder.then(() => { throw new Error("cache holder ended before pinning"); })]);
      const deadline = Date.now() + 2000;
      let settled = 0;
      const attempt = (options?: { readonly files?: "cache" }) => {
        const operation = withArtifactScope({ untilMs: deadline }, () => store.artifactStore(OWNER, undefined, options).put(file, "image/png"));
        pending.push(operation);
        return operation.then(
          () => { settled++; return { kind: "cache-succeeded" as const }; },
          (error: unknown) => { settled++; return { kind: "cache-rejected" as const, error }; },
        );
      };
      const implicit = attempt(), explicit = attempt({ files: "cache" });
      // The cache ledger uses Date.now and native deadline timers; this exercises actual waiting and expiry.
      await Bun.sleep(30);
      expect(settled).toBe(0);
      const publishing = store.artifactStore(OWNER, undefined, { files: "publish" }).put(file, "image/png");
      pending.push(publishing);
      const first = await Promise.race([
        implicit, explicit, publishing.then((value) => ({ kind: "published" as const, value })),
      ]);
      expect(first.kind).toBe("published");
      if (first.kind !== "published") throw new Error("cache attempt settled before uncached publication");
      expect(first.value).toMatchObject({ digest: digestOf("12345678"), bytes: 8, path: file });
      expect(settled).toBe(0);
      expect(await driver.stat(BUCKET, objectOf(first.value.digest))).not.toBeNull();
      const outcomes = await Promise.all([implicit, explicit]);
      for (const outcome of outcomes) {
        expect(outcome.kind).toBe("cache-rejected");
        if (outcome.kind !== "cache-rejected") throw new Error("cache put succeeded while all capacity was pinned");
        expect(outcome.error).toMatchObject({ code: "storage_unavailable" });
      }
      expect(Date.now()).toBeGreaterThanOrEqual(deadline);
    } finally {
      release.resolve();
      await Promise.allSettled([holder, ...pending]);
    }
  });

  test("publish mode still refuses an empty file or failed timed probe before publishing", async () => {
    const { db, driver, store, dir: root } = await setup(async () => { throw new Error("probe failed"); });
    const empty = join(root, "empty"), audio = join(root, "unprobeable");
    await writeFile(empty, "");
    await writeFile(audio, "bad audio");
    const publish = spyOn(GcsArtifactStore.prototype, "publishFile");
    try {
      await expect(store.artifactStore(OWNER, undefined, { files: "publish" }).put(empty, "image/png")).rejects.toThrow();
      await expect(store.artifactStore(OWNER, undefined, { files: "publish" }).put(audio, "audio/wav")).rejects.toMatchObject({ code: "duration_unavailable" });
      expect(publish).not.toHaveBeenCalled();
      expect(await driver.stat(BUCKET, objectOf(digestOf("bad audio")))).toBeNull();
      expect(await db.get(hostedArtifactPath(OWNER.accountId, digestOf("bad audio")))).toBeNull();
    } finally {
      publish.mockRestore();
    }
  });

  test("a failed claim guard grants no ownership to a published file", async () => {
    const { db, driver, store, dir: root } = await setup();
    const bytes = Buffer.from("guarded published file"), digest = digestOf(bytes);
    const file = join(root, "guarded");
    await writeFile(file, bytes);
    await expect(store.artifactStore(OWNER, async () => { throw new StateConflict("lease lost"); }, { files: "publish" })
      .put(file, "image/png")).rejects.toThrow("lease lost");
    expect(await driver.stat(BUCKET, objectOf(digest))).not.toBeNull();
    expect(await db.get(hostedArtifactPath(OWNER.accountId, digest))).toBeNull();
    expect(await db.get(hostedArtifactProductionGrantPath(OWNER.accountId, digest, OWNER.productionId))).toBeNull();
    expect(await db.get(hostedArtifactSourceGrantPath(OWNER.accountId, digest, OWNER))).toBeNull();
  });

  test("missing, failed, zero, and non-finite duration measurements publish nothing", async () => {
    const regularFiles = async (directory: string): Promise<string[]> => {
      const files: string[] = [];
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) files.push(...await regularFiles(path));
        else if (entry.isFile()) files.push(path);
      }
      return files;
    };
    for (const result of ["throws", "missing", 0, -1, NaN, Infinity] as const) {
      const probed: string[] = [];
      const { db, driver, store, dir: currentDir } = await setup(async ({ path }) => {
        probed.push(path);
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
      expect(probed).toHaveLength(2);
      expect(probed[0]).not.toBe(probed[1]);
      for (const path of probed) {
        expect(path).not.toBe(source.toString("utf8"));
        expect(path.startsWith(join(tmpdir(), "studio-probe-"))).toBe(true);
        expect(existsSync(path)).toBe(false);
      }
      expect(await regularFiles(currentDir)).toEqual([]);
      await rm(currentDir, { recursive: true, force: true });
    }
  });
});
