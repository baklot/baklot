import { fixedAgentReadiness } from "./fixtures/readiness-port.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { programOf, readTimeline } from "../../../../apps/studio/web/player/otio.ts";
import type { ReviewMediaOutcome } from "../../../bridge/src/inspection/review-media.ts";
import { REVIEW_PROFILE_ID } from "../../../bridge/src/review-profile.ts";
import { MemoryGcsStorageDriver } from "../../../core/src/gcs-driver.ts";
import { reviewMediaItemsSchema, reviewMediaStagedFilesSchema, validateReviewSource, type StudioReviewSource } from "../../../core/src/studio/review-media.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath, hostedArtifactSourceGrantPath } from "../../src/hosted/artifact-grants.ts";
import { encodeFirestoreDocument } from "../../src/hosted/firestore-codec.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath, type Json, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { canonicalStateJson, loadJsonValue, publishJsonValue, STATE_MUTATION_MAX_DOCUMENTS, type JsonValueRef } from "../../src/hosted/state-values.ts";
import { prepareJsonValues } from "../../src/hosted/state-prepared-values.ts";
import { createStudioMediaStore, studioReviewSourceFencePath, studioReviewSourcePath } from "../../src/hosted/studio/media-store.ts";
import type { StudioMediaOwner, StudioMediaStore, StudioReviewMediaTool } from "../../src/hosted/studio/media-ports.ts";
import { readStudioReviewWorkIndex, STUDIO_REVIEW_WORK_MAX, StudioReviewWorkFullError, writeStudioReviewWorkIndex } from "../../src/hosted/studio/review-media-index.ts";
import { abandonStudioStaleReviewWork, inspectStudioReviewArchive, loadStudioReviewItems, readStudioReviewSound, reclaimStudioReviewStaging, recoverStudioReviewWork, requestStudioReviewMedia, runStudioReviewMedia, studioPlayerMade, studioReviewCopyHandoff, studioReviewMediaFor, studioReviewRecordFiles, studioViewMediaDigests, studioViewingDigests, StudioReviewMediaRefused, type StudioReviewJobRuntime, type StudioReviewMediaState, type StudioReviewRequestAuthorization, type StudioReviewRuntime } from "../../src/hosted/studio/review-media.ts";
import { studioArchivedPath } from "../../src/hosted/studio/production-listing.ts";
import { studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import { armStudioSendPermit } from "../../src/hosted/studio/send-permit.ts";
import type { StudioMadeBy, StudioStageView } from "../../src/hosted/studio/stage-view.ts";

const ADDRESS = { accountId: "acct_review", productionId: "studio-example" };
const PERSON = { kind: "person" as const, accountId: ADDRESS.accountId };
const OWNER: StudioMediaOwner = { ...ADDRESS, unitId: "fixture", operation: "fixture" };
const MADE_BY: StudioMadeBy = { maker: { kind: "system", label: "Studio" }, at: "2026-11-15T12:00:00.000Z" };
const INITIAL_TIME = Date.UTC(2026, 10, 15, 12);
const indexId = (n: number) => `rm_${n.toString(16).padStart(40, "0")}`;
const sourceDigestOf = (source: StudioReviewSource) => `sha256:${createHash("sha256").update(canonicalStateJson(source)).digest("hex")}`;
const storePath = (digest: string) => `store-v2/sha256/${digest.slice(7, 9)}/${digest.slice(7)}`;
const authorizeOwner: StudioReviewRequestAuthorization = async (tx) => {
  if (PERSON.accountId !== ADDRESS.accountId || await tx.get(hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)) === null) throw new StudioReviewMediaRefused("not_found", "Production not found");
};
const fixture = (): StudioReviewSource => {
  const value: unknown = JSON.parse(readFileSync(new URL("../../../../contracts/studio/review-media/valid-source-cut.json", import.meta.url), "utf8"));
  const checked = validateReviewSource(value);
  if (!checked.valid) throw new Error("Review fixture is invalid");
  return checked.value;
};

describe("studio review media engine", () => {
  const dirs: string[] = [];
  afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

  async function world() {
    const dir = await mkdtemp(join(tmpdir(), "studio-review-"));
    dirs.push(dir);
    const db = new MemoryStateDatabase();
    const production: Production = { id: ADDRESS.productionId, revision: 1, status: "active", state: { hostedAdmission: "studio-v1" }, updatedAtMs: INITIAL_TIME };
    await db.transaction(async (tx) => { tx.create(hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId), production); });
    const driver = new MemoryGcsStorageDriver();
    let now = INITIAL_TIME;
    const store = createStudioMediaStore({
      db, bucket: "review-test", driver, cacheDir: dir, probe: async (_source, _type, boundary) => {
        if (boundary) { await boundary.authorize(); boundary.signal().throwIfAborted(); await boundary.complete?.(); }
        return { durationSeconds: 6 };
      }, clock: () => now
    });
    const program = await store.put(OWNER, Buffer.from("original program"), "video/mp4");
    const starts: string[] = [];
    const calls: Parameters<StudioReviewMediaTool["derive"]>[0][] = [];
    let hook: ((input: Parameters<StudioReviewMediaTool["derive"]>[0], call: number) => Promise<void>) | null = null;
    const tool: StudioReviewMediaTool = {
      async derive(input): Promise<ReviewMediaOutcome> {
        calls.push(input);
        const call = calls.length;
        await input.send.authorize();
        input.send.signal().throwIfAborted();
        if (hook !== null) await hook(input, call);
        await input.send.complete?.();
        const picture = input.program.mediaType === "video/mp4";
        const rate = input.rate ?? 30;
        const frames = 180;
        const copy = await store.put(input.owner, Buffer.from(`copy-${input.program.digest}-${call}`), picture ? "video/mp4" : "audio/mp4", input.guard, input.send);
        const windows = [];
        for (const [index, item] of input.windows.entries()) {
          const file = await store.put(input.owner, Buffer.from(`window-${input.program.digest}-${call}-${index}`), picture ? "video/mp4" : "audio/mp4", input.guard, input.send);
          windows.push({ digest: file.digest, bytes: file.bytes, start: item.start, duration: Math.min(item.duration, frames - item.start) });
        }
        const preview = picture ? await store.put(input.owner, Buffer.from(`preview-${input.program.digest}-${call}`), "image/jpeg", input.guard) : null;
        const strip = picture ? await store.put(input.owner, Buffer.from(`strip-${input.program.digest}-${call}`), "image/jpeg", input.guard) : null;
        return {
          kind: "review-media", sourceDigest: input.program.digest,
          probe: { frames, rate, width: picture ? 320 : null, height: picture ? 180 : null, audio: false, durationSeconds: 6 },
          sound: null,
          copy: { digest: copy.digest, bytes: copy.bytes, mediaType: picture ? "video/mp4" : "audio/mp4", frames, keyframeInterval: picture ? Math.max(1, Math.round(rate / 2)) : null, bFrames: 0, moovFirst: true },
          windows,
          preview: preview === null ? null : { digest: preview.digest, bytes: preview.bytes, mediaType: "image/jpeg", width: 320, height: 180 },
          strip: strip === null ? null : { digest: strip.digest, bytes: strip.bytes, mediaType: "image/jpeg", width: 320, height: 180, frames: [0, 60, 120] },
          tool: { name: "ffmpeg", version: "fixture" },
        };
      },
      async transcribe() { throw new Error("No audio to transcribe"); },
    };
    const rt: StudioReviewRuntime = {
      db, clock: () => now, leaseMs: 30_000, maxClockSkewMs: 1000, isProven: () => false, agentReadiness: fixedAgentReadiness(), interpreter: null,
      media: { store, tool, jobs: { async start(target) { starts.push(target.id); return true; } }, async notify() { } },
    };
    const source = { ...fixture(), programs: [{ key: "DEFAULT_MEDIA" as const, digest: program.digest, mediaType: "video/mp4" }] };
    return { db, driver, store, program, starts, calls, rt, source, setTime(value: number) { now = value; }, setHook(value: typeof hook) { hook = value; } };
  }

  async function expireReviewLease(w: { readonly db: MemoryStateDatabase; readonly setTime: (value: number) => void }, id: string): Promise<void> {
    const path = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${id}/state/current`;
    const state = await w.db.get<StudioReviewMediaState>(path);
    const lease = state?.leaseUntil;
    if (lease === null || lease === undefined) throw new Error("Review claim has no current lease");
    const expiry = Date.parse(lease);
    if (!Number.isFinite(expiry)) throw new Error("Review claim has no current lease");
    w.setTime(expiry + 1);
  }

  async function persistedRunning(w: { readonly db: MemoryStateDatabase; readonly rt: StudioReviewRuntime; readonly source: StudioReviewSource }, leaseUntil: string | null) {
    const queued = await requestStudioReviewMedia(w.rt, ADDRESS, w.source, null);
    const root = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${queued.id}`;
    const state: StudioReviewMediaState = { ...queued.state, state: "running", attempt: 1, runner: "previous", leaseUntil };
    await w.db.transaction(async (tx) => {
      tx.set(`${root}/state/current`, state);
      tx.set(`${root}/claim/current`, { schemaVersion: 1, generation: 1 });
    });
    return { id: queued.id, state, claimDoc: `${root}/claim/current` };
  }

  function watchWrites(db: MemoryStateDatabase) {
    const writes: string[] = [];
    const watched: StateDatabase = {
      get: db.get.bind(db), listActions: db.listActions.bind(db),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body({
        get: <V>(path: string) => tx.get<V>(path),
        create: (path, value) => { writes.push(path); tx.create(path, value); },
        set: (path, value) => { writes.push(path); tx.set(path, value); },
        delete: (path) => { writes.push(path); tx.delete(path); },
      })),
    };
    return { db: watched, writes };
  }

  async function seedObsoleteReviews(db: MemoryStateDatabase, count: number, additional: readonly string[] = []): Promise<string[]> {
    const root = hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId);
    const state: StudioReviewMediaState = {
      schemaVersion: 1, state: "queued", attempt: 0, runner: null, leaseUntil: null,
      updatedAt: new Date(INITIAL_TIME).toISOString(), outputs: null, failure: null,
    };
    const entries = Array.from({ length: count }, (_, i) => {
      const sourceDigest = `sha256:${createHash("sha256").update(`obsolete review source ${i}`).digest("hex")}`;
      const id = `rm_${createHash("sha256").update(`review-h264-v1\n${sourceDigest}`).digest("hex").slice(0, 40)}`;
      const record = {
        schemaVersion: 1, id, productionId: ADDRESS.productionId, stageId: "animatic", version: i + 1,
        sourceDigest, profile: "review-h264-v1", requestedAt: state.updatedAt, requestedBy: null,
      };
      return { id, record };
    });
    const batch = Math.floor(STATE_MUTATION_MAX_DOCUMENTS / 3);
    for (let i = 0; i < entries.length; i += batch) {
      await db.transaction(async (tx) => {
        for (const { id, record } of entries.slice(i, i + batch)) {
          tx.set(`${root}/reviewMedia/${id}`, record);
          tx.set(`${root}/reviewMedia/${id}/state/current`, state);
          tx.set(`${root}/reviewMedia/${id}/sourceAttempt/current`, { format: "studio-review-source-attempt-v1", token: id, phase: "uploading" });
        }
      });
    }
    const ids = entries.map((entry) => entry.id);
    await db.transaction(async (tx) => { writeStudioReviewWorkIndex(tx, ADDRESS, [...ids, ...additional]); });
    return ids;
  }

  test("maximum Unicode item pages, compact windows and 256-file proof chunks fit the Firestore codec", async () => {
    const w = await world();
    const digest = (n: number) => `sha256:${n.toString(16).padStart(64, "0")}`;
    const longName = "😀".repeat(490);
    const entries = Array.from({ length: 240 }, (_, i) => ({
      track: longName, id: `${longName}${i}`, source: { artifactId: `take/SH1/${i + 1}`, revision: Number.MAX_SAFE_INTEGER, digest: digest(i + 1) },
      digest: digest(i + 300), bytes: 2 * 1024 * 1024 * 1024, mediaType: "video/mp4" as const, frames: 216_000, rate: 120,
      preview: { digest: digest(i + 600), bytes: 1000, mediaType: "image/jpeg" as const, width: 1536, height: 1536 },
      strip: { digest: digest(i + 900), bytes: 1000, mediaType: "image/jpeg" as const, width: 1536, height: 1536, frames: Array.from({ length: 24 }, (_, j) => j * 9_000) },
    }));
    reviewMediaItemsSchema.parse(entries);
    const scope = { kind: "production" as const, accountId: ADDRESS.accountId, productionId: ADDRESS.productionId };
    const itemRef = await publishJsonValue(w.db, scope, "review-media-items", entries);
    expect(await loadJsonValue(w.db, scope, itemRef)).toEqual(entries);
    const files = Array.from({ length: 926 }, (_, i) => ({ digest: digest(i + 2000), generation: Number.MAX_SAFE_INTEGER, bytes: 2 * 1024 * 1024 * 1024, mediaType: "video/mp4" }));
    reviewMediaStagedFilesSchema.parse(files);
    const fileRef = await publishJsonValue(w.db, scope, "review-media-files", files);
    const windows = Array.from({ length: 200 }, (_, at) => ({ at, start: at, duration: 1, digest: digest(at + 4000), bytes: 2_000_000_000 }));
    const outputs = { rate: 120, frames: 216_000, timeline: { digest: digest(5000), bytes: 1000 }, proxies: [{ key: "DEFAULT_MEDIA", digest: digest(5001), bytes: 1000, mediaType: "video/mp4", frames: 216_000, width: 1536, height: 1536, audio: true, keyframeInterval: 60, bFrames: 0, moovFirst: true }], windows, tool: { name: "ffmpeg", version: longName }, preview: null, strip: null, items: itemRef, sound: { digest: digest(5002), bytes: 1000 } };
    const outputsRef = await publishJsonValue(w.db, scope, "review-media-outputs", outputs as unknown as Json);
    expect(() => encodeFirestoreDocument({ schemaVersion: 1, state: "finished", attempt: 1, runner: longName, leaseUntil: null, updatedAt: new Date(INITIAL_TIME).toISOString(), outputs, failure: null })).not.toThrow();
    expect(() => encodeFirestoreDocument({ schemaVersion: 1, generation: 1, committed: { format: "studio-review-commit-v2", outputs: outputsRef, files: fileRef } })).not.toThrow();
    for (let chunk = 0; chunk < 4; chunk++) {
      const digests = Object.fromEntries(files.slice(chunk * 256, (chunk + 1) * 256).map((file) => [file.digest, { storeGeneration: 1, bytes: file.bytes, mediaType: file.mediaType, verifiedAtMs: INITIAL_TIME }]));
      expect(() => encodeFirestoreDocument({ format: "studio-review-promotion-v2", recordId: `rm_${"a".repeat(40)}`, generation: 1, files: fileRef.digest, chunk, digests })).not.toThrow();
    }
  });

  test("whole original item copies are retained privately and reused by the next version", async () => {
    const w = await world();
    const original = await w.store.put(OWNER, Buffer.from("whole original with handles"), "video/mp4");
    const tracks = w.source.tracks.map((track, index) => index !== 0 ? track : {
      ...track, items: track.items.map((item, n) => n !== 0 ? item : {
        ...item, source: { artifactId: "take/SH1/1", revision: 1, digest: original.digest, start: 2, duration: 60 },
      }),
    });
    const source: StudioReviewSource = { ...w.source, itemClips: true, tracks };
    const first = await requestStudioReviewMedia(w.rt, ADDRESS, source, null);
    expect((await runStudioReviewMedia(w.rt, ADDRESS, first.id, { runner: "first" })).state).toBe("finished");
    const read = (await studioReviewMediaFor(w.db, ADDRESS, source.stageId, source.version))!;
    const items = await loadStudioReviewItems(w.db, ADDRESS, read.state.outputs!);
    expect(items?.entries).toHaveLength(1);
    expect(items!.entries[0]!.source.digest).toBe(original.digest);
    expect(items!.entries[0]!.frames).toBe(180);
    expect(w.calls.filter((call) => call.program.digest === original.digest)).toHaveLength(1);
    const sound = await readStudioReviewSound(w.store, ADDRESS, read, items);
    expect(sound?.entries[1]).toMatchObject({ audio: false, source: { digest: original.digest } });
    expect(studioViewingDigests(read)).not.toContain(items!.entries[0]!.digest);
    const nextSource = { ...source, version: 3, label: "Version 3" };
    const next = await requestStudioReviewMedia(w.rt, ADDRESS, nextSource, null);
    expect((await runStudioReviewMedia(w.rt, ADDRESS, next.id, { runner: "next" })).state).toBe("finished");
    expect(w.calls.filter((call) => call.program.digest === original.digest)).toHaveLength(1);
    const reread = (await studioReviewMediaFor(w.db, ADDRESS, source.stageId, 3))!;
    expect((await loadStudioReviewItems(w.db, ADDRESS, reread.state.outputs!))?.entries).toEqual(items!.entries);
  });

  test("raw unvoiced recognizer words survive privately without being relabelled as silence", async () => {
    const w = await world();
    const original = w.rt.media.tool!;
    const tool: StudioReviewMediaTool = {
      async derive(input) {
        const result = await original.derive(input);
        return { ...result, probe: { ...result.probe, audio: true }, sound: { durationUs: 6_000_000, loudness: null } };
      },
      async transcribe({ source, send }) {
        await send.authorize();
        send.signal().throwIfAborted();
        await send.complete?.();
        const words = [{ text: "hello", startMs: 10, endMs: 500, probability: 0.9, voiced: false }];
        return { outcome: { kind: "transcription", sourceDigest: source.digest, durationMs: 6000, transcript: { digest: `sha256:${"e".repeat(64)}`, bytes: 24, mediaType: "application/json" }, tool: { name: "whisper.cpp", version: "fixture" } }, transcription: { text: "hello", words } };
      },
    };
    const rt: StudioReviewRuntime = { ...w.rt, media: { ...w.rt.media, tool } };
    const requested = await requestStudioReviewMedia(rt, ADDRESS, w.source, null);
    expect((await runStudioReviewMedia(rt, ADDRESS, requested.id, { runner: "job" })).state).toBe("finished");
    const read = (await studioReviewMediaFor(w.db, ADDRESS, "animatic", 2))!;
    const sound = await readStudioReviewSound(w.store, ADDRESS, read, null);
    expect(sound?.entries[0]).toMatchObject({ audio: true, speech: { state: "measured", text: "hello", words: [{ text: "hello", voiced: false }] } });
    expect(studioViewingDigests(read)).not.toContain(read.state.outputs!.sound!.digest);
  });

  test("a crash after immutable pages but before commit is fenced and retried", async () => {
    const w = await world();
    const requested = await requestStudioReviewMedia(w.rt, ADDRESS, w.source, null);
    const root = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${requested.id}`;
    const transaction = w.db.transaction.bind(w.db);
    let crash = true;
    w.db.transaction = async (body) => transaction(async (tx) => body({
      get: (path) => tx.get(path), create: (path, value) => tx.create(path, value), delete: (path) => tx.delete(path),
      set(path, value) {
        if (crash && path === `${root}/claim/current` && value && typeof value === "object" && "committed" in value) {
          crash = false;
          throw new Error("interrupted after pages");
        }
        tx.set(path, value);
      },
    }));
    expect((await runStudioReviewMedia(w.rt, ADDRESS, requested.id, { runner: "first" })).state).toBe("failed");
    expect((await w.db.get<{ committed?: unknown }>(`${root}/claim/current`))?.committed).toBeUndefined();
    w.setTime(INITIAL_TIME + 11 * 60_000);
    const sweep = await reclaimStudioReviewStaging(w.rt, { untilMs: INITIAL_TIME + 12 * 60_000 });
    expect(sweep.deleted).toBeGreaterThan(0);
    await requestStudioReviewMedia(w.rt, ADDRESS, w.source, null);
    const finished = await runStudioReviewMedia(w.rt, ADDRESS, requested.id, { runner: "second" });
    expect(finished.state).toBe("finished");
    expect((await w.db.get<{ generation: number }>(`${root}/claim/current`))?.generation).toBe(2);
  });

  test("legacy inline commits recover through the legacy promotion document", async () => {
    const w = await world(), staging = w.store.staging!;
    let blocked = true;
    const store: StudioMediaStore = { ...w.store, staging: { ...staging, async promote(...args) { return blocked ? null : staging.promote(...args); } } };
    const rt: StudioReviewRuntime = { ...w.rt, media: { ...w.rt.media, store } };
    const requested = await requestStudioReviewMedia(rt, ADDRESS, w.source, null);
    expect((await runStudioReviewMedia(rt, ADDRESS, requested.id, { runner: "first" })).state).toBe("running");
    const root = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${requested.id}`;
    const claim = (await w.db.get<{ generation: number; committed: { outputs: JsonValueRef; files: JsonValueRef } }>(`${root}/claim/current`))!;
    const scope = { kind: "production" as const, accountId: ADDRESS.accountId, productionId: ADDRESS.productionId };
    const outputs = await loadJsonValue(w.db, scope, claim.committed.outputs);
    const files = await loadJsonValue(w.db, scope, claim.committed.files) as { digest: string; generation: number; bytes: number; mediaType: string }[];
    const sources = Object.fromEntries(files.map(({ digest, ...source }) => [digest, digest === sourceDigestOf(w.source) ? { ...source, slot: "source" } : source]));
    await w.db.transaction(async (tx) => tx.set(`${root}/claim/current`, { schemaVersion: 1, generation: claim.generation, committed: { outputs, sources } }));
    blocked = false;
    const calls = w.calls.length;
    await expireReviewLease(w, requested.id);
    expect((await runStudioReviewMedia(rt, ADDRESS, requested.id, { runner: "recovery" })).state).toBe("finished");
    expect(await w.db.get(`${root}/promotion/${String(claim.generation).padStart(20, "0")}`)).not.toBeNull();
    expect(w.calls).toHaveLength(calls);
    expect((await w.db.get<{ generation: number }>(`${root}/claim/current`))?.generation).toBe(claim.generation);
  });

  test("invalid source is permanent while worker failures may be retried", async () => {
    const w = await world();
    const original = w.rt.media.tool!;
    let badSource = true;
    const tool: StudioReviewMediaTool = {
      ...original,
      async derive(input) {
        if (!badSource) {
          await input.send.authorize();
          input.send.signal().throwIfAborted();
          await input.send.complete?.();
          throw new Error("worker unavailable");
        }
        const result = await original.derive(input);
        return { ...result, sourceDigest: `sha256:${"f".repeat(64)}` };
      },
    };
    const rt: StudioReviewRuntime = { ...w.rt, media: { ...w.rt.media, tool } };
    const first = await requestStudioReviewMedia(rt, ADDRESS, w.source, null);
    const failed = await runStudioReviewMedia(rt, ADDRESS, first.id, { runner: "first" });
    expect(failed.failure?.code).toBe("invalid_source");
    const replay = await requestStudioReviewMedia(rt, ADDRESS, w.source, null);
    expect(replay.state).toEqual(failed);
    expect(replay.started).toBe(false);
    badSource = false;
    const other = await requestStudioReviewMedia(rt, ADDRESS, { ...w.source, version: 3 }, null);
    expect((await runStudioReviewMedia(rt, ADDRESS, other.id, { runner: "second" })).failure?.code).toBe("worker_unavailable");
    expect((await requestStudioReviewMedia(rt, ADDRESS, { ...w.source, version: 3 }, null)).state.state).toBe("queued");
  });

  test("reports whether this request actually started the job", async () => {
    const w = await world();
    const first = await requestStudioReviewMedia(w.rt, ADDRESS, w.source, null);
    const replay = await requestStudioReviewMedia(w.rt, ADDRESS, w.source, null);
    expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual([first.id]);
    expect(first.started).toBe(true);
    expect(replay.started).toBe(false);
    expect(w.starts).toEqual([first.id]);
    const digest = sourceDigestOf(w.source);
    expect(await w.db.get(studioReviewSourcePath(ADDRESS, first.id))).toMatchObject({ digest, state: "staged" });
    expect(await w.db.get(hostedArtifactPath(ADDRESS.accountId, digest))).not.toBeNull();
    expect(await w.db.get(hostedArtifactProductionGrantPath(ADDRESS.accountId, digest, ADDRESS.productionId))).not.toBeNull();
    expect(await w.db.get(hostedArtifactSourceGrantPath(ADDRESS.accountId, digest, {
      productionId: ADDRESS.productionId, unitId: "review-media/animatic", operation: first.id,
    }))).not.toBeNull();
    expect(await w.driver.stat("review-test", storePath(digest))).toBeNull();
    w.setHook(async () => { expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual([first.id]); });
    await runStudioReviewMedia(w.rt, ADDRESS, first.id, { runner: "job" });
    expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual([]);
    await w.db.transaction(async (tx) => { writeStudioReviewWorkIndex(tx, ADDRESS, [first.id]); });
    expect((await requestStudioReviewMedia(w.rt, ADDRESS, w.source, null)).started).toBe(false);
    expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual([]);
  });

  test("refuses a distinct request at capacity before any write, source upload or launch", async () => {
    const w = await world();
    const full = Array.from({ length: STUDIO_REVIEW_WORK_MAX }, (_, i) => indexId(i + 1));
    await w.db.transaction(async (tx) => { writeStudioReviewWorkIndex(tx, ADDRESS, full); });
    const watched = watchWrites(w.db);
    let uploads = 0;
    const staging = w.store.staging!;
    const store: StudioMediaStore = { ...w.store, staging: { ...staging, async stageSource(...args) { uploads++; return staging.stageSource!(...args); } } };
    const rt: StudioReviewRuntime = { ...w.rt, db: watched.db, media: { ...w.rt.media, store } };
    const digest = `sha256:${createHash("sha256").update(canonicalStateJson(w.source)).digest("hex")}`;
    const id = `rm_${createHash("sha256").update(`${REVIEW_PROFILE_ID}\n${digest}`).digest("hex").slice(0, 40)}`;
    const root = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${id}`;
    await expect(requestStudioReviewMedia(rt, ADDRESS, w.source, null)).rejects.toBeInstanceOf(StudioReviewWorkFullError);
    expect(watched.writes).toEqual([]);
    expect(uploads).toBe(0);
    expect(w.starts).toEqual([]);
    expect(await w.db.get(root)).toBeNull();
    expect(await w.db.get(`${root}/state/current`)).toBeNull();
    expect(await studioReviewMediaFor(w.db, ADDRESS, w.source.stageId, w.source.version)).toBeNull();
    expect(await w.db.get(hostedArtifactPath(ADDRESS.accountId, digest))).toBeNull();
    expect(await w.store.stat(ADDRESS, digest)).toBeNull();
    expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual(full);
  });

  test("an authorized request recovers a full index of obsolete queued versions in a bounded transaction", async () => {
    const w = await world();
    const old = await seedObsoleteReviews(w.db, STUDIO_REVIEW_WORK_MAX);
    const source = { ...w.source, version: 400 };
    w.setTime(INITIAL_TIME + 62_000);
    const atThreshold = watchWrites(w.db);
    await expect(requestStudioReviewMedia({ ...w.rt, db: atThreshold.db }, ADDRESS, source, PERSON, authorizeOwner)).rejects.toBeInstanceOf(StudioReviewWorkFullError);
    expect(atThreshold.writes).toEqual([]);
    w.setTime(INITIAL_TIME + 62_001);
    const denied = watchWrites(w.db);
    await expect(requestStudioReviewMedia({ ...w.rt, db: denied.db }, ADDRESS, source, PERSON, async () => {
      throw new StudioReviewMediaRefused("not_found", "Production not found");
    })).rejects.toMatchObject({ code: "not_found" });
    expect(denied.writes).toEqual([]);
    expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual([...old].sort());
    const batches: number[] = [];
    const db: StateDatabase = {
      get: w.db.get.bind(w.db), listActions: w.db.listActions.bind(w.db),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => w.db.transaction(async (tx) => {
        let writes = 0;
        const value = await body({
          get: <V>(path: string) => tx.get<V>(path),
          create: (path, data) => { writes++; tx.create(path, data); },
          set: (path, data) => { writes++; tx.set(path, data); },
          delete: (path) => { writes++; tx.delete(path); },
        });
        if (writes) batches.push(writes);
        return value;
      }),
    };
    const requested = await requestStudioReviewMedia({ ...w.rt, db }, ADDRESS, source, PERSON, authorizeOwner);
    expect(requested.started).toBe(true);
    expect(w.starts).toEqual([requested.id]);
    const active = await readStudioReviewWorkIndex(w.db, ADDRESS);
    expect(active).toContain(requested.id);
    expect(active).toHaveLength(STUDIO_REVIEW_WORK_MAX - (STATE_MUTATION_MAX_DOCUMENTS - 1) + 1);
    expect(batches).toContain(STATE_MUTATION_MAX_DOCUMENTS);
    expect(batches.every((size) => size <= STATE_MUTATION_MAX_DOCUMENTS)).toBe(true);
    const root = hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId);
    const states = await Promise.all(old.map((id) => w.db.get<StudioReviewMediaState>(`${root}/reviewMedia/${id}/state/current`)));
    expect(states.filter((state) => state?.state === "failed")).toHaveLength(STATE_MUTATION_MAX_DOCUMENTS - 1);
    expect(states.filter((state) => state?.state === "queued")).toHaveLength(STUDIO_REVIEW_WORK_MAX - (STATE_MUTATION_MAX_DOCUMENTS - 1));
  });

  for (const live of ["queued", "running", "committed"] as const) {
    test(`capacity cleanup preserves ${live} review work beside obsolete queued jobs`, async () => {
      const w = await world();
      await seedObsoleteReviews(w.db, STUDIO_REVIEW_WORK_MAX - 1);
      w.setTime(INITIAL_TIME + 62_001);
      const active = await requestStudioReviewMedia(w.rt, ADDRESS, { ...w.source, version: 400 }, null);
      const root = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${active.id}`;
      const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      let worker: Promise<StudioReviewMediaState> | null = null;
      try {
        if (live === "running") {
          w.setHook(async () => { entered.resolve(); await release.promise; });
          worker = runStudioReviewMedia(w.rt, ADDRESS, active.id, { runner: "live" });
          await entered.promise;
        } else if (live === "committed") {
          const staging = w.store.staging!;
          const store: StudioMediaStore = { ...w.store, staging: { ...staging, async promote() { return null; } } };
          const pending = await runStudioReviewMedia({ ...w.rt, media: { ...w.rt.media, store } }, ADDRESS, active.id, { runner: "committed" });
          expect(pending.state).toBe("running");
          await w.db.transaction(async (tx) => {
            tx.set(`${root}/state/current`, { ...active.state, updatedAt: new Date(INITIAL_TIME).toISOString() });
          });
        }
        const before = await w.db.get(`${root}/state/current`);
        const claim = await w.db.get<{ readonly committed?: unknown }>(`${root}/claim/current`);
        if (live === "committed") expect(claim?.committed).toBeDefined();
        expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toHaveLength(STUDIO_REVIEW_WORK_MAX);
        const requested = await requestStudioReviewMedia(w.rt, ADDRESS, { ...w.source, version: 401 }, null);
        expect(requested.started).toBe(true);
        expect(await w.db.get(`${root}/state/current`)).toEqual(before);
        expect(await w.db.get(`${root}/claim/current`)).toEqual(claim);
        const remaining = await readStudioReviewWorkIndex(w.db, ADDRESS);
        expect(remaining).toContain(active.id);
        expect(remaining).toContain(requested.id);
        expect(remaining).toHaveLength(STUDIO_REVIEW_WORK_MAX - (STATE_MUTATION_MAX_DOCUMENTS - 1) + 1);
      } finally {
        release.resolve();
        if (worker !== null) await worker;
      }
    });
  }
  test("source admission stays indexed when send capacity is full and recovers after expiry", async () => {
    const w = await world();
    for (let i = 0; i < 32; i++) await armStudioSendPermit(w.rt, ADDRESS, { kind: "gcs", subject: { i }, expectedEpoch: null, ttlMs: 4_000 });
    await expect(requestStudioReviewMedia(w.rt, ADDRESS, w.source, null)).rejects.toThrow("send permits full");
    expect(w.starts).toEqual([]);
    const pending = await readStudioReviewWorkIndex(w.db, ADDRESS);
    expect(pending).toHaveLength(1);
    expect((await studioReviewMediaFor(w.db, ADDRESS, w.source.stageId, w.source.version))?.state.state).toBe("queued");
    w.setTime(INITIAL_TIME + 62_001);
    const resumed = await requestStudioReviewMedia(w.rt, ADDRESS, w.source, null);
    expect(resumed.started).toBe(true);
    expect(w.starts).toEqual([pending[0]!]);
  });

  test("a full send index defers a claimed review without consuming its attempt", async () => {
    const w = await world(), requested = await requestStudioReviewMedia(w.rt, ADDRESS, w.source, null);
    for (let i = 0; i < 32; i++) await armStudioSendPermit(w.rt, ADDRESS, { kind: "decoder", subject: { i }, expectedEpoch: null, ttlMs: 4_000 });
    const deferred = await runStudioReviewMedia(w.rt, ADDRESS, requested.id, { runner: "first" });
    expect([deferred.state, deferred.attempt]).toEqual(["queued", 0]);
    expect(w.calls).toHaveLength(0);
    expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toContain(requested.id);
    w.setTime(INITIAL_TIME + 62_001);
    const finished = await runStudioReviewMedia(w.rt, ADDRESS, requested.id, { runner: "retry" });
    expect(finished.state).toBe("finished");
    expect(w.calls).toHaveLength(1);
  });

  test("finished copy handoff requires the exact committed output", async () => {
    const w = await world(), requested = await requestStudioReviewMedia(w.rt, ADDRESS, w.source, null);
    const finished = await runStudioReviewMedia(w.rt, ADDRESS, requested.id, { runner: "worker" });
    expect(finished.state).toBe("finished");
    expect(await w.db.transaction((tx) => studioReviewCopyHandoff(tx, ADDRESS, w.source, requested.id))).toBe(true);
    const path = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${requested.id}/state/current`;
    await w.db.transaction(async (tx) => { tx.set(path, { ...finished, outputs: { ...finished.outputs!, tool: { name: "ffmpeg", version: "other" } } }); });
    expect(await w.db.transaction((tx) => studioReviewCopyHandoff(tx, ADDRESS, w.source, requested.id))).toBe(false);
    expect(w.starts).toEqual([requested.id]);
  });

  test("a source prepared before a hold cannot adopt the later epoch", async () => {
    const w = await world(), watched = watchWrites(w.db);
    const holdId = "00000000-0000-4000-8000-000000000031";
    await w.db.transaction(async (tx) => {
      tx.set(studioResumeHoldPath(ADDRESS), {
        format: "studio-resume-hold-v1", holdId, archivedAt: new Date(INITIAL_TIME).toISOString(), archivedBy: PERSON,
        source: { kind: "legacy_archive_entry" }, state: "released",
        release: { previewDigest: `sha256:${"0".repeat(64)}`, at: new Date(INITIAL_TIME).toISOString(), by: PERSON }, wake: "pending",
      });
    });
    await expect(requestStudioReviewMedia({ ...w.rt, db: watched.db }, ADDRESS, w.source, null, undefined, null)).rejects.toThrow("work_epoch_changed");
    expect(watched.writes).toEqual([]);
    expect(w.starts).toEqual([]);
    const fresh = await requestStudioReviewMedia(w.rt, ADDRESS, w.source, null, undefined, holdId);
    expect(fresh.started).toBe(true);
    expect(await w.db.transaction((tx) => studioReviewCopyHandoff(tx, ADDRESS, w.source, fresh.id))).toBe(true);
    await w.db.transaction(async (tx) => { tx.delete(studioReviewSourcePath(ADDRESS, fresh.id)); });
    expect(await w.db.transaction((tx) => studioReviewCopyHandoff(tx, ADDRESS, w.source, fresh.id))).toBe(false);
  });

  test("capacity cleanup retry retains the original epoch across a hold cycle", async () => {
    const w = await world(), watched = watchWrites(w.db);
    await seedObsoleteReviews(w.db, STUDIO_REVIEW_WORK_MAX);
    w.setTime(INITIAL_TIME + 62_001);
    let cleanupWrites = -1, uploads = 0;
    const db: StateDatabase = {
      get: watched.db.get.bind(watched.db), listActions: watched.db.listActions.bind(watched.db),
      async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
        const result = await watched.db.transaction(body);
        if (cleanupWrites < 0 && typeof result === "object" && result !== null && "kind" in result && result.kind === "retry") {
          cleanupWrites = watched.writes.length;
          await w.db.transaction(async (tx) => {
            tx.set(studioResumeHoldPath(ADDRESS), {
              format: "studio-resume-hold-v1", holdId: "00000000-0000-4000-8000-000000000032", archivedAt: new Date(INITIAL_TIME).toISOString(), archivedBy: PERSON,
              source: { kind: "legacy_archive_entry" }, state: "released",
              release: { previewDigest: `sha256:${"0".repeat(64)}`, at: new Date(INITIAL_TIME).toISOString(), by: PERSON }, wake: "pending",
            });
          });
        }
        return result;
      },
    };
    const staging = w.store.staging!;
    const store: StudioMediaStore = { ...w.store, staging: { ...staging, async stageSource(...args) { uploads++; return staging.stageSource!(...args); } } };
    await expect(requestStudioReviewMedia({ ...w.rt, db, media: { ...w.rt.media, store } }, ADDRESS, w.source, null, undefined, null)).rejects.toThrow("work_epoch_changed");
    expect(cleanupWrites).toBeGreaterThan(0);
    expect(watched.writes).toHaveLength(cleanupWrites);
    expect(uploads).toBe(0);
    expect(w.starts).toEqual([]);
    expect(await studioReviewMediaFor(w.db, ADDRESS, w.source.stageId, w.source.version)).toBeNull();
  });


  test("capacity cleanup fences an abandoned source producer while preserving fresh jobs", async () => {
    const w = await world();
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const staging = w.store.staging!;
    const store: StudioMediaStore = {
      ...w.store, staging: {
        ...staging, async stageSource(owner, bytes, mediaType, guard, attemptToken) {
          entered.resolve();
          await release.promise;
          return staging.stageSource!(owner, bytes, mediaType, guard, attemptToken);
        }
      },
    };
    const old = requestStudioReviewMedia({ ...w.rt, media: { ...w.rt.media, store } }, ADDRESS, w.source, null);
    try {
      await entered.promise;
      const [oldId] = await readStudioReviewWorkIndex(w.db, ADDRESS);
      expect(oldId).toBeDefined();
      const fresh = await seedObsoleteReviews(w.db, STUDIO_REVIEW_WORK_MAX - 1, [oldId!]);
      const root = hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId);
      const oldState = await w.db.get<StudioReviewMediaState>(`${root}/reviewMedia/${oldId!}/state/current`);
      const freshState = { ...oldState!, updatedAt: new Date(INITIAL_TIME + 62_001).toISOString() };
      for (let i = 0; i < fresh.length; i += STATE_MUTATION_MAX_DOCUMENTS) {
        await w.db.transaction(async (tx) => {
          for (const id of fresh.slice(i, i + STATE_MUTATION_MAX_DOCUMENTS)) tx.set(`${root}/reviewMedia/${id}/state/current`, freshState);
        });
      }
      w.setTime(INITIAL_TIME + 62_001);
      const requested = await requestStudioReviewMedia(w.rt, ADDRESS, { ...w.source, version: 401 }, null);
      expect(requested.started).toBe(true);
      expect(await w.db.get(`${root}/reviewMedia/${oldId!}/state/current`)).toMatchObject({ state: "failed" });
      release.resolve();
      await expect(old).rejects.toThrow();
      expect(w.starts).toEqual([requested.id]);
      expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toHaveLength(STUDIO_REVIEW_WORK_MAX);
      const oldDigest = `sha256:${createHash("sha256").update(canonicalStateJson(w.source)).digest("hex")}`;
      expect(await w.db.get(hostedArtifactPath(ADDRESS.accountId, oldDigest))).toBeNull();
      expect(await w.db.get(hostedArtifactProductionGrantPath(ADDRESS.accountId, oldDigest, ADDRESS.productionId))).toBeNull();
      expect(await w.driver.stat("review-test", `store-v2/sha256/${oldDigest.slice(7, 9)}/${oldDigest.slice(7)}`)).toBeNull();
    } finally {
      release.resolve();
      await old.catch(() => undefined);
    }
  });

  test("a launch accepted hours ago remains queued at full capacity until its late worker runs", async () => {
    const w = await world();
    const queued = await requestStudioReviewMedia(w.rt, ADDRESS, w.source, null);
    const root = hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId);
    const others = await seedObsoleteReviews(w.db, STUDIO_REVIEW_WORK_MAX - 1, [queued.id]);
    for (let i = 0; i < others.length; i += STATE_MUTATION_MAX_DOCUMENTS) {
      await w.db.transaction(async (tx) => {
        for (const id of others.slice(i, i + STATE_MUTATION_MAX_DOCUMENTS)) {
          tx.set(`${root}/reviewMedia/${id}/sourceAttempt/current`, { format: "studio-review-source-attempt-v1", token: id });
        }
      });
    }
    w.setTime(INITIAL_TIME + 4 * 60 * 60_000);
    await expect(requestStudioReviewMedia(w.rt, ADDRESS, { ...w.source, version: 400 }, null)).rejects.toBeInstanceOf(StudioReviewWorkFullError);
    const inspection = await w.db.transaction((tx) => inspectStudioReviewArchive(tx, ADDRESS, INITIAL_TIME + 4 * 60 * 60_000, 1000));
    expect(inspection.state).toBe("busy");
    expect(inspection.stale).toEqual([]);
    expect((await studioReviewMediaFor(w.db, ADDRESS, "animatic", 2))?.state.state).toBe("queued");
    expect(await w.driver.stat("review-test", storePath(sourceDigestOf(w.source)))).toBeNull();
    expect((await runStudioReviewMedia(w.rt, ADDRESS, queued.id, { runner: "late-worker" })).state).toBe("finished");
    expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).not.toContain(queued.id);
  });

  test("capacity cleanup abandons only never-launched jobs: a launched copy as old as they are stays queued for its late worker", async () => {
    const w = await world();
    const launched = await requestStudioReviewMedia(w.rt, ADDRESS, w.source, null);
    expect(w.starts).toEqual([launched.id]);
    const root = hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId);
    const seeded = await seedObsoleteReviews(w.db, STUDIO_REVIEW_WORK_MAX - 1, [launched.id]);
    // Three of them never launched (their source attempt says so); the rest may have been dispatched by an older server.
    const never = seeded.slice(0, 3), legacy = seeded.slice(3);
    for (let i = 0; i < legacy.length; i += STATE_MUTATION_MAX_DOCUMENTS) {
      await w.db.transaction(async (tx) => {
        for (const id of legacy.slice(i, i + STATE_MUTATION_MAX_DOCUMENTS)) {
          tx.set(`${root}/reviewMedia/${id}/sourceAttempt/current`, { format: "studio-review-source-attempt-v1", token: id });
        }
      });
    }
    // Every job is past the cutoff: only the launch marker tells the accepted execution from the jobs that never started.
    w.setTime(INITIAL_TIME + 4 * 60 * 60_000);
    const requested = await requestStudioReviewMedia(w.rt, ADDRESS, { ...w.source, version: 400 }, null);
    expect(requested.started).toBe(true);
    const stateOf = async (id: string) => (await w.db.get<StudioReviewMediaState>(`${root}/reviewMedia/${id}/state/current`))?.state;
    expect(await Promise.all(never.map(stateOf))).toEqual(["failed", "failed", "failed"]);
    expect(new Set(await Promise.all(legacy.map(stateOf)))).toEqual(new Set(["queued"]));
    expect(await stateOf(launched.id)).toBe("queued");
    expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual([...legacy, launched.id, requested.id].sort());
    expect((await runStudioReviewMedia(w.rt, ADDRESS, launched.id, { runner: "late-worker" })).state).toBe("finished");
  });

  test("a stalled unknown launch is redelivered with backoff and duplicate workers share one claim", async () => {
    const w = await world();
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const launched: string[] = [];
    const rt: StudioReviewRuntime = {
      ...w.rt, media: {
        ...w.rt.media, jobs: {
          async start(target) {
            launched.push(target.id);
            const marker = await w.db.get<{ attempts: number }>(`${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${target.id}/launch/current`);
            expect(marker?.attempts).toBe(launched.length);
            if (launched.length === 1) { entered.resolve(); await release.promise; return false; }
            return true;
          },
        }
      }
    };
    const first = requestStudioReviewMedia(rt, ADDRESS, w.source, null);
    try {
      await entered.promise;
      const id = launched[0]!;
      w.setTime(INITIAL_TIME + 62_001);
      await reclaimStudioReviewStaging(rt, { untilMs: INITIAL_TIME + 63_000 });
      expect(launched).toEqual([id, id]);
      await reclaimStudioReviewStaging(rt, { untilMs: INITIAL_TIME + 63_000 });
      expect(launched).toEqual([id, id]);
      w.setTime(INITIAL_TIME + 182_002);
      await reclaimStudioReviewStaging(rt, { untilMs: INITIAL_TIME + 183_000 });
      expect(launched).toEqual([id, id, id]);
      const working = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
      w.setHook(async () => { working.resolve(); await finish.promise; });
      const winner = runStudioReviewMedia(rt, ADDRESS, id, { runner: "delivery-one" });
      await working.promise;
      const duplicate = await runStudioReviewMedia(rt, ADDRESS, id, { runner: "delivery-two" });
      expect(duplicate.state).toBe("running");
      expect(w.calls).toHaveLength(1);
      finish.resolve();
      expect((await winner).state).toBe("finished");
      expect((await runStudioReviewMedia(rt, ADDRESS, id, { runner: "delivery-three" })).state).toBe("finished");
      expect(w.calls).toHaveLength(1);
    } finally {
      release.resolve();
      await first.catch(() => undefined);
    }
  });

  test("a crash after recording a launch but before jobs.start is recovered from the source slot", async () => {
    const w = await world();
    let crash = true;
    const db: StateDatabase = {
      get: w.db.get.bind(w.db), listActions: w.db.listActions.bind(w.db),
      transaction: async <T>(body: (tx: StateTransaction) => Promise<T>) => {
        let wroteLaunch = false;
        const value = await w.db.transaction((tx) => body({
          get: <V>(path: string) => tx.get<V>(path),
          create: (path, data) => tx.create(path, data),
          set: (path, data) => { if (path.endsWith("/launch/current")) wroteLaunch = true; tx.set(path, data); },
          delete: (path) => tx.delete(path),
        }));
        if (crash && wroteLaunch) { crash = false; throw new Error("process died before launch"); }
        return value;
      },
    };
    await expect(requestStudioReviewMedia({ ...w.rt, db }, ADDRESS, w.source, null)).rejects.toThrow("process died before launch");
    const [id] = await readStudioReviewWorkIndex(w.db, ADDRESS);
    expect(id).toBeDefined();
    expect(w.starts).toEqual([]);
    const marker = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${id!}/launch/current`;
    expect(await w.db.get(marker)).toMatchObject({ format: "studio-review-launch-v2", attempts: 1 });
    w.setTime(INITIAL_TIME + 62_001);
    await reclaimStudioReviewStaging(w.rt, { untilMs: INITIAL_TIME + 63_000 });
    expect(w.starts).toEqual([id!]);
    expect((await runStudioReviewMedia(w.rt, ADDRESS, id!, { runner: "recovered" })).state).toBe("finished");
  });

  test("a producer stopped by archive cannot stage or grant its source", async () => {
    const w = await world(), staging = w.store.staging!;
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const store: StudioMediaStore = {
      ...w.store, staging: {
        ...staging, async stageSource(owner, bytes, mediaType, guard, attemptToken) {
          entered.resolve();
          await release.promise;
          return staging.stageSource!(owner, bytes, mediaType, guard, attemptToken);
        }
      }
    };
    const request = requestStudioReviewMedia({ ...w.rt, media: { ...w.rt.media, store } }, ADDRESS, w.source, null);
    try {
      await entered.promise;
      const [id] = await readStudioReviewWorkIndex(w.db, ADDRESS);
      w.setTime(INITIAL_TIME + 62_001);
      await w.db.transaction(async (tx) => {
        const inspection = await inspectStudioReviewArchive(tx, ADDRESS, INITIAL_TIME + 62_001, 1000);
        expect(inspection.state).toBe("clear");
        expect(abandonStudioStaleReviewWork(tx, ADDRESS, inspection, INITIAL_TIME + 62_001, 63)).toBe(1);
        tx.set(studioArchivedPath(ADDRESS.accountId), {
          format: "studio-archived-v1", productions: [
            { productionId: ADDRESS.productionId, archivedAt: new Date(INITIAL_TIME + 62_001).toISOString(), archivedBy: PERSON },
          ]
        });
      });
      release.resolve();
      await expect(request).rejects.toThrow();
      const digest = sourceDigestOf(w.source);
      expect(await w.db.get(studioReviewSourcePath(ADDRESS, id!))).toBeNull();
      expect(await w.db.get(hostedArtifactPath(ADDRESS.accountId, digest))).toBeNull();
      expect(await w.db.get(hostedArtifactProductionGrantPath(ADDRESS.accountId, digest, ADDRESS.productionId))).toBeNull();
      expect(await w.driver.stat("review-test", storePath(digest))).toBeNull();
      expect((await w.driver.list("review-test", { prefix: "review-staging/", limit: 100 })).length).toBe(0);
      expect((await reclaimStudioReviewStaging(w.rt, { untilMs: INITIAL_TIME + 63_000 })).deleted).toBe(0);
      expect(await w.driver.stat("review-test", storePath(digest))).toBeNull();
    } finally {
      release.resolve();
      await request.catch(() => undefined);
    }
  });

  test("a dead producer's uncommitted slot is fenced before removal and cannot overtake a new generation", async () => {
    const w = await world(), staging = w.store.staging!;
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let commits = 0, firstGeneration = 0;
    const store: StudioMediaStore = {
      ...w.store, staging: {
        ...staging, async commitSource(owner, slot, guard) {
          if (++commits === 1) {
            firstGeneration = slot.generation;
            entered.resolve();
            await release.promise;
          }
          return staging.commitSource!(owner, slot, guard);
        }
      }
    };
    const rt: StudioReviewRuntime = { ...w.rt, media: { ...w.rt.media, store } };
    const old = requestStudioReviewMedia(rt, ADDRESS, w.source, null);
    try {
      await entered.promise;
      const [id] = await readStudioReviewWorkIndex(w.db, ADDRESS);
      expect(await w.db.get(studioReviewSourcePath(ADDRESS, id!))).toBeNull();
      expect(await w.driver.stat("review-test", storePath(sourceDigestOf(w.source)))).toBeNull();
      w.setTime(INITIAL_TIME + 62_001);
      const reclaimed = await reclaimStudioReviewStaging(rt, { untilMs: INITIAL_TIME + 63_000 });
      expect(reclaimed.deleted).toBe(1);
      expect(await w.db.get(studioReviewSourceFencePath(ADDRESS, id!, firstGeneration))).toMatchObject({ generation: firstGeneration });
      expect(await w.db.get(studioReviewSourcePath(ADDRESS, id!))).toMatchObject({ state: "reclaimed", reclaimed: { generation: firstGeneration } });
      const retry = await requestStudioReviewMedia(rt, ADDRESS, w.source, null);
      expect(retry.id).toBe(id!);
      expect(retry.started).toBe(true);
      const staged = await w.db.get<{ state: string; staged: number }>(studioReviewSourcePath(ADDRESS, id!));
      expect(staged?.state).toBe("staged");
      expect(staged!.staged).not.toBe(firstGeneration);
      release.resolve();
      await expect(old).rejects.toThrow();
      expect(await w.db.get(studioReviewSourcePath(ADDRESS, id!))).toEqual(staged);
      expect(await w.db.get(studioReviewSourceFencePath(ADDRESS, id!, firstGeneration))).not.toBeNull();
      expect((await runStudioReviewMedia(rt, ADDRESS, id!, { runner: "replacement" })).state).toBe("finished");
    } finally {
      release.resolve();
      await old.catch(() => undefined);
    }
  });

  test("indexed legacy queued jobs with permanent sources recover without a staging object", async () => {
    const w = await world();
    const bytes = Buffer.from(canonicalStateJson(w.source), "utf8");
    const source = await w.store.put(OWNER, bytes, "application/json");
    const id = `rm_${createHash("sha256").update(`review-h264-v1\n${source.digest}`).digest("hex").slice(0, 40)}`;
    const root = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${id}`;
    await w.db.transaction(async (tx) => {
      tx.set(root, { schemaVersion: 1, id, productionId: ADDRESS.productionId, stageId: w.source.stageId, version: w.source.version, sourceDigest: source.digest, profile: "review-h264-v1", requestedAt: new Date(INITIAL_TIME).toISOString(), requestedBy: null });
      tx.set(`${root}/state/current`, { schemaVersion: 1, state: "queued", attempt: 0, runner: null, leaseUntil: null, updatedAt: new Date(INITIAL_TIME).toISOString(), outputs: null, failure: null });
      tx.set(`${root}/sourceAttempt/current`, { format: "studio-review-source-attempt-v1", token: "legacy" });
      writeStudioReviewWorkIndex(tx, ADDRESS, [id]);
    });
    w.setTime(INITIAL_TIME + 62_001);
    expect((await w.db.transaction((tx) => inspectStudioReviewArchive(tx, ADDRESS, INITIAL_TIME + 62_001, 1000))).state).toBe("busy");
    expect(await recoverStudioReviewWork(w.rt, ADDRESS)).toBe(1);
    expect(w.starts).toEqual([id]);
    expect(await recoverStudioReviewWork(w.rt, ADDRESS)).toBe(0);
    expect((await runStudioReviewMedia(w.rt, ADDRESS, id, { runner: "legacy-recovery" })).state).toBe("finished");
    // A producer can resume and upload after the legacy worker has already finished.
    const slot = await w.store.staging!.stageSource!({ ...ADDRESS, unitId: "review-media/animatic", operation: id }, bytes, "application/json", async () => { }, "fixture-attempt");
    expect(await w.db.get(studioReviewSourcePath(ADDRESS, id))).toBeNull();
    expect((await reclaimStudioReviewStaging(w.rt, { untilMs: INITIAL_TIME + 63_000 })).deleted).toBe(1);
    expect(await w.db.get(studioReviewSourceFencePath(ADDRESS, id, slot.generation))).not.toBeNull();
  });

  test("retrying a legacy unknown launch cannot reclassify it as never launched", async () => {
    const w = await world(), staging = w.store.staging!;
    const bytes = Buffer.from(canonicalStateJson(w.source), "utf8");
    const source = await w.store.put(OWNER, bytes, "application/json");
    const id = `rm_${createHash("sha256").update(`${REVIEW_PROFILE_ID}\n${source.digest}`).digest("hex").slice(0, 40)}`;
    const root = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${id}`;
    await w.db.transaction(async (tx) => {
      tx.set(root, { schemaVersion: 1, id, productionId: ADDRESS.productionId, stageId: w.source.stageId, version: w.source.version, sourceDigest: source.digest, profile: REVIEW_PROFILE_ID, requestedAt: new Date(INITIAL_TIME).toISOString(), requestedBy: null });
      tx.set(`${root}/state/current`, { schemaVersion: 1, state: "queued", attempt: 0, runner: null, leaseUntil: null, updatedAt: new Date(INITIAL_TIME).toISOString(), outputs: null, failure: null });
      tx.set(`${root}/sourceAttempt/current`, { format: "studio-review-source-attempt-v1", token: "legacy" });
      writeStudioReviewWorkIndex(tx, ADDRESS, [id]);
    });
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const store: StudioMediaStore = {
      ...w.store, staging: {
        ...staging, async stageSource(owner, data, mediaType, guard, attemptToken) {
          entered.resolve();
          await release.promise;
          return staging.stageSource!(owner, data, mediaType, guard, attemptToken);
        }
      }
    };
    w.setTime(INITIAL_TIME + 62_001);
    const retry = requestStudioReviewMedia({ ...w.rt, media: { ...w.rt.media, store } }, ADDRESS, w.source, null);
    try {
      await entered.promise;
      expect(await w.db.get(`${root}/launch/current`)).toMatchObject({ format: "studio-review-launch-v1", attempts: 1 });
      w.setTime(INITIAL_TIME + 4 * 60 * 60_000);
      expect((await w.db.transaction((tx) => inspectStudioReviewArchive(tx, ADDRESS, INITIAL_TIME + 4 * 60 * 60_000, 1000))).state).toBe("busy");
    } finally {
      release.resolve();
      await retry.catch(() => undefined);
    }
  });

  test("one staging sweep redelivers at most sixteen distinct reviews", async () => {
    const w = await world();
    const ids: string[] = [];
    for (let version = 1; version <= 17; version++) {
      ids.push((await requestStudioReviewMedia(w.rt, ADDRESS, { ...w.source, version }, null)).id);
    }
    w.starts.splice(0);
    w.setTime(INITIAL_TIME + 62_001);
    await reclaimStudioReviewStaging(w.rt, { untilMs: INITIAL_TIME + 63_000 });
    expect(w.starts).toHaveLength(16);
    expect(new Set(w.starts).size).toBe(16);
    expect(w.starts.every((id) => ids.includes(id))).toBe(true);
  });

  test("capacity recovery refuses an unverifiable indexed record without changing any jobs", async () => {
    const w = await world();
    const old = await seedObsoleteReviews(w.db, STUDIO_REVIEW_WORK_MAX);
    const root = hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId);
    await w.db.transaction(async (tx) => { tx.delete(`${root}/reviewMedia/${old[0]!}`); });
    w.setTime(INITIAL_TIME + 62_001);
    const watched = watchWrites(w.db);
    await expect(requestStudioReviewMedia({ ...w.rt, db: watched.db }, ADDRESS, { ...w.source, version: 400 }, null)).rejects.toBeInstanceOf(StudioReviewWorkFullError);
    expect(watched.writes).toEqual([]);
    expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual([...old].sort());
    expect(w.starts).toEqual([]);
  });

  test("a full index permits a repeat already in the index and repairs unindexed repeats when space opens", async () => {
    const w = await world();
    const first = await requestStudioReviewMedia(w.rt, ADDRESS, w.source, null);
    const others = Array.from({ length: STUDIO_REVIEW_WORK_MAX - 1 }, (_, i) => indexId(i + 1));
    await w.db.transaction(async (tx) => { writeStudioReviewWorkIndex(tx, ADDRESS, [...others, first.id]); });
    expect((await requestStudioReviewMedia(w.rt, ADDRESS, w.source, null)).started).toBe(false);
    expect(w.starts).toEqual([first.id]);
    expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual([...others, first.id].sort());
    await w.db.transaction(async (tx) => { writeStudioReviewWorkIndex(tx, ADDRESS, others); });
    expect((await requestStudioReviewMedia(w.rt, ADDRESS, w.source, null)).started).toBe(false);
    expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual([...others, first.id].sort());
  });

  for (const previous of ["queued", "stale-queued", "live-running", "stale-running", "failed"] as const) {
    test(`a full index refuses an unindexed ${previous} request without changing it or launching`, async () => {
      const w = await world();
      const requested = await requestStudioReviewMedia(w.rt, ADDRESS, w.source, null);
      const path = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${requested.id}/state/current`;
      const previousState: StudioReviewMediaState = previous === "stale-running" || previous === "live-running"
        ? { ...requested.state, state: "running", attempt: 1, runner: "old", leaseUntil: new Date(INITIAL_TIME + (previous === "live-running" ? 60_000 : 0)).toISOString() }
        : previous === "failed"
          ? { ...requested.state, state: "failed", failure: { code: "worker_unavailable", detail: "prior failure" } }
          : requested.state;
      const full = Array.from({ length: STUDIO_REVIEW_WORK_MAX }, (_, i) => indexId(i + 1));
      await w.db.transaction(async (tx) => { tx.set(path, previousState); writeStudioReviewWorkIndex(tx, ADDRESS, full); });
      if (previous === "stale-queued") w.setTime(INITIAL_TIME + 61_000);
      const starts = [...w.starts];
      const watched = watchWrites(w.db);
      let uploads = 0;
      const staging = w.store.staging!;
      const store: StudioMediaStore = { ...w.store, staging: { ...staging, async stageSource(...args) { uploads++; return staging.stageSource!(...args); } } };
      const rt: StudioReviewRuntime = { ...w.rt, db: watched.db, media: { ...w.rt.media, store } };
      await expect(requestStudioReviewMedia(rt, ADDRESS, w.source, null)).rejects.toBeInstanceOf(StudioReviewWorkFullError);
      expect(watched.writes).toEqual([]);
      expect(await w.db.get(path)).toEqual(previousState);
      expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual(full);
      expect(w.starts).toEqual(starts);
      expect(uploads).toBe(0);
    });
  }

  test("an unindexed queued worker cannot claim at capacity and is indexed when recovery can proceed", async () => {
    const w = await world();
    const queued = await requestStudioReviewMedia(w.rt, ADDRESS, w.source, null);
    const root = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${queued.id}`;
    const full = Array.from({ length: STUDIO_REVIEW_WORK_MAX }, (_, i) => indexId(i + 1));
    await w.db.transaction(async (tx) => { writeStudioReviewWorkIndex(tx, ADDRESS, full); });
    const watched = watchWrites(w.db);
    const rt: StudioReviewRuntime = { ...w.rt, db: watched.db };
    await expect(runStudioReviewMedia(rt, ADDRESS, queued.id, { runner: "recovery" })).rejects.toBeInstanceOf(StudioReviewWorkFullError);
    expect(watched.writes).toEqual([]);
    expect(w.starts).toEqual([queued.id]);
    expect(await w.db.get(`${root}/state/current`)).toEqual(queued.state);
    expect(await w.db.get(`${root}/claim/current`)).toBeNull();
    expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual(full);
    expect(w.calls).toEqual([]);
    const available = full.slice(1);
    await w.db.transaction(async (tx) => { writeStudioReviewWorkIndex(tx, ADDRESS, available); });
    w.setHook(async () => { expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual([...available, queued.id].sort()); });
    expect((await runStudioReviewMedia(w.rt, ADDRESS, queued.id, { runner: "recovery" })).state).toBe("finished");
    expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual(available);
  });

  test("a live unindexed worker is admitted on recovery before another caller sees it busy", async () => {
    const w = await world();
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    w.setHook(async () => { entered.resolve(); await release.promise; });
    const queued = await requestStudioReviewMedia(w.rt, ADDRESS, w.source, null);
    const worker = runStudioReviewMedia(w.rt, ADDRESS, queued.id, { runner: "first" });
    try {
      await entered.promise;
      const full = Array.from({ length: STUDIO_REVIEW_WORK_MAX }, (_, i) => indexId(i + 1));
      await w.db.transaction(async (tx) => { writeStudioReviewWorkIndex(tx, ADDRESS, full); });
      await expect(runStudioReviewMedia(w.rt, ADDRESS, queued.id, { runner: "observer" })).rejects.toBeInstanceOf(StudioReviewWorkFullError);
      expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual(full);
      const available = full.slice(1);
      await w.db.transaction(async (tx) => { writeStudioReviewWorkIndex(tx, ADDRESS, available); });
      expect((await runStudioReviewMedia(w.rt, ADDRESS, queued.id, { runner: "observer" })).state).toBe("running");
      expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual([...available, queued.id].sort());
    } finally {
      release.resolve();
      await worker;
    }
  });

  for (const lease of ["live", "expired"] as const) {
    test(`committed ${lease} recovery enforces capacity and repairs missing membership`, async () => {
      const w = await world(), staging = w.store.staging!;
      let blocked = true, promotions = 0;
      const store: StudioMediaStore = {
        ...w.store, staging: { ...staging, async promote(...args) { promotions++; return blocked ? null : staging.promote(...args); } },
      };
      const rt: StudioReviewRuntime = { ...w.rt, media: { ...w.rt.media, store } };
      const queued = await requestStudioReviewMedia(rt, ADDRESS, w.source, null);
      const first = await runStudioReviewMedia(rt, ADDRESS, queued.id, { runner: "first" });
      expect(first.state).toBe("running");
      const root = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${queued.id}`;
      const claim = await w.db.get(`${root}/claim/current`);
      const full = Array.from({ length: STUDIO_REVIEW_WORK_MAX }, (_, i) => indexId(i + 1));
      await w.db.transaction(async (tx) => { writeStudioReviewWorkIndex(tx, ADDRESS, full); });
      if (lease === "expired") await expireReviewLease(w, queued.id);
      const calls = w.calls.length;
      const previousPromotions = promotions;
      const watched = watchWrites(w.db);
      const recovery: StudioReviewRuntime = { ...rt, db: watched.db };
      await expect(runStudioReviewMedia(recovery, ADDRESS, queued.id, { runner: "recover" })).rejects.toBeInstanceOf(StudioReviewWorkFullError);
      expect(watched.writes).toEqual([]);
      expect(w.starts).toEqual([queued.id]);
      expect(await w.db.get(`${root}/state/current`)).toEqual(first);
      expect(await w.db.get(`${root}/claim/current`)).toEqual(claim);
      expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual(full);
      expect(promotions).toBe(previousPromotions);
      expect(w.calls).toHaveLength(calls);
      const available = full.slice(1);
      await w.db.transaction(async (tx) => { writeStudioReviewWorkIndex(tx, ADDRESS, available); });
      expect((await runStudioReviewMedia(rt, ADDRESS, queued.id, { runner: "recover" })).state).toBe("running");
      expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual([...available, queued.id].sort());
      if (lease === "live") {
        expect(await w.db.get(`${root}/state/current`)).toEqual(first);
        expect(promotions).toBe(previousPromotions);
      }
      blocked = false;
      await expireReviewLease(w, queued.id);
      expect((await runStudioReviewMedia(rt, ADDRESS, queued.id, { runner: "recover" })).state).toBe("finished");
      expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual(available);
      expect(await w.db.get(`${root}/claim/current`)).toEqual(claim);
      expect(w.calls).toHaveLength(calls);
    });
  }

  test("a system request checks its current-source fence before creating or starting a copy", async () => {
    const w = await world();
    const marker = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/fixture/current`;
    await w.db.transaction(async (tx) => { tx.set(marker, { revision: 2 }); });
    const sourceDigest = `sha256:${createHash("sha256").update(canonicalStateJson(w.source)).digest("hex")}`;
    const id = `rm_${createHash("sha256").update(`${REVIEW_PROFILE_ID}\n${sourceDigest}`).digest("hex").slice(0, 40)}`;
    await expect(requestStudioReviewMedia(w.rt, ADDRESS, w.source, null, async (tx) => {
      const current = await tx.get<{ revision: number }>(marker);
      if (current?.revision !== 1) throw new Error("source moved");
    })).rejects.toThrow("source moved");
    expect(await studioReviewMediaFor(w.db, ADDRESS, w.source.stageId, w.source.version)).toBeNull();
    expect(await w.db.get(`${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${id}`)).toBeNull();
    expect(w.starts).toEqual([]);
  });

  test("a committed attempt survives promotion failure and resumes the same generation", async () => {
    const w = await world();
    const staging = w.store.staging!;
    let blocked = true;
    const store: StudioMediaStore = {
      ...w.store, staging: {
        ...staging, async promote(...args) {
          return blocked ? null : staging.promote(...args);
        }
      }
    };
    const rt: StudioReviewRuntime = { ...w.rt, media: { ...w.rt.media, store } };
    const requested = await requestStudioReviewMedia(rt, ADDRESS, w.source, null);
    const dispositions: string[] = [];
    const first = await runStudioReviewMedia(rt, ADDRESS, requested.id, { runner: "first", onDisposition: (value) => dispositions.push(value) });
    expect(first.state).toBe("running");
    expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual([requested.id]);
    expect(dispositions).toContain("promotion_blocked");
    const root = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${requested.id}`;
    const claim = await w.db.get<{ generation: number; committed: { outputs: JsonValueRef; files: JsonValueRef } }>(`${root}/claim/current`);
    const files = await loadJsonValue(w.db, { kind: "production", accountId: ADDRESS.accountId, productionId: ADDRESS.productionId }, claim!.committed.files) as { digest: string; generation: number; bytes: number; mediaType: string }[];
    expect(claim?.generation).toBe(1);
    expect(files.length).toBeGreaterThan(0);
    const sourceFile = files.find((file) => file.digest === sourceDigestOf(w.source));
    expect(sourceFile).toBeDefined();
    const owner: StudioMediaOwner = { ...ADDRESS, unitId: "review-media/animatic", operation: requested.id, staging: { recordId: requested.id, generation: claim!.generation } };
    const sourceSlot = await staging.sourceSlot!(owner, sourceFile!);
    expect(sourceSlot).toMatchObject({ slot: "source", generation: sourceFile!.generation });
    const prepared = await prepareJsonValues(w.db, { kind: "production", accountId: ADDRESS.accountId, productionId: ADDRESS.productionId }, { outputs: claim!.committed.outputs, files: claim!.committed.files });
    expect(await staging.promote(owner, sourceFile!.digest, sourceSlot!, true)).toBeNull();
    expect(await staging.promote(owner, sourceFile!.digest, { ...sourceSlot!, generation: sourceFile!.generation + 1 }, true, prepared)).toBeNull();
    const { slot: _slot, ...wrongSlot } = sourceSlot!;
    expect(await staging.promote(owner, sourceFile!.digest, wrongSlot, true, prepared)).toBeNull();
    const fence = studioReviewSourceFencePath(ADDRESS, requested.id, sourceFile!.generation);
    await w.db.transaction(async (tx) => tx.set(fence, { generation: sourceFile!.generation, atMs: INITIAL_TIME }));
    expect(await staging.promote(owner, sourceFile!.digest, sourceSlot!, true, prepared)).toBeNull();
    await w.db.transaction(async (tx) => tx.delete(fence));
    const archived = studioArchivedPath(ADDRESS.accountId);
    await w.db.transaction(async (tx) => tx.set(archived, { format: "studio-archived-v1", productions: [{ productionId: ADDRESS.productionId, archivedAt: new Date(INITIAL_TIME).toISOString(), archivedBy: PERSON }] }));
    expect(await staging.promote(owner, sourceFile!.digest, sourceSlot!, true, prepared)).toBeNull();
    await w.db.transaction(async (tx) => tx.delete(archived));
    expect(await w.driver.stat("review-test", storePath(sourceDigestOf(w.source)))).toBeNull();
    for (const { digest } of files) {
      expect(await w.driver.stat("review-test", `store-v2/sha256/${digest.slice(7, 9)}/${digest.slice(7)}`)).toBeNull();
    }
    const objects = await w.driver.list("review-test", { prefix: "review-staging/", limit: 100 });
    const sourceObject = objects.find((object) => object.name.includes("/source/"));
    expect(sourceObject).toBeDefined();
    const sourcePath = studioReviewSourcePath(ADDRESS, requested.id);
    const sourceRecord = await w.db.get(sourcePath);
    expect(sourceRecord).not.toBeNull();
    await w.db.transaction(async (tx) => tx.delete(sourcePath));
    try {
      expect((await reclaimStudioReviewStaging(rt, { untilMs: INITIAL_TIME + 60_000 })).deleted).toBe(0);
      expect((await w.driver.stat("review-test", sourceObject!.name))?.generation).toBe(sourceObject!.generation);
      expect(await w.db.get(fence)).toBeNull();
    } finally {
      await w.db.transaction(async (tx) => tx.set(sourcePath, sourceRecord));
    }
    const filesRef = claim!.committed.files;
    const manifestPath = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/stateValues/${filesRef.kind}-${filesRef.digest.slice(7)}`;
    const manifest = await w.db.get(manifestPath);
    expect(manifest).not.toBeNull();
    await w.db.transaction(async (tx) => tx.delete(manifestPath));
    try {
      const sweep = await reclaimStudioReviewStaging(rt, { untilMs: INITIAL_TIME + 60_000 });
      expect([sweep.deleted, sweep.kept]).toEqual([0, objects.length]);
      expect((await w.driver.stat("review-test", sourceObject!.name))?.generation).toBe(sourceObject!.generation);
    } finally {
      await w.db.transaction(async (tx) => tx.set(manifestPath, manifest));
    }
    const internal = w.driver as unknown as { store: Map<string, { metadata: { contentType?: string; metadata?: Record<string, string>; generation: number } }> };
    for (const object of objects) {
      const entry = internal.store.get(`review-test/${object.name}`)!;
      entry.metadata.contentType = "application/octet-stream";
      entry.metadata.metadata = { corrupted: "after-commit" };
      expect(entry.metadata.generation).toBe(object.generation);
    }
    blocked = false;
    const calls = w.calls.length;
    await expireReviewLease(w, requested.id);
    const resumed: string[] = [];
    const finished = await runStudioReviewMedia(rt, ADDRESS, requested.id, { runner: "recovery", onDisposition: (value) => resumed.push(value) });
    expect(resumed).toContain("committed");
    expect(finished.state).toBe("finished");
    expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual([]);
    expect((await w.db.get<{ generation: number }>(`${root}/claim/current`))?.generation).toBe(1);
    expect(w.calls).toHaveLength(calls);
    expect(await w.db.get(`${root}/promotion/${String(1).padStart(20, "0")}/chunks/000000`)).not.toBeNull();
    for (const { digest, ...source } of files) {
      const stored = await w.driver.stat("review-test", `store-v2/sha256/${digest.slice(7, 9)}/${digest.slice(7)}`);
      expect(stored?.contentType).toBe(source.mediaType);
      expect(stored?.metadata).toEqual({ digest, bytes: String(source.bytes), mediaType: source.mediaType });
    }
  });

  test("concurrent recoveries keep one immutable commit and one set of proofs", async () => {
    const w = await world(), staging = w.store.staging!;
    let blocked = true;
    const store: StudioMediaStore = {
      ...w.store, staging: {
        ...staging, async promote(...args) {
          return blocked ? null : staging.promote(...args);
        }
      }
    };
    const rt: StudioReviewRuntime = { ...w.rt, media: { ...w.rt.media, store } };
    const requested = await requestStudioReviewMedia(rt, ADDRESS, w.source, null);
    expect((await runStudioReviewMedia(rt, ADDRESS, requested.id, { runner: "first" })).state).toBe("running");
    const root = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${requested.id}`;
    const before = await w.db.get(`${root}/claim/current`);
    blocked = false;
    const calls = w.calls.length;
    await expireReviewLease(w, requested.id);
    const [left, right] = await Promise.all([
      runStudioReviewMedia(rt, ADDRESS, requested.id, { runner: "recovery-a" }),
      runStudioReviewMedia(rt, ADDRESS, requested.id, { runner: "recovery-b" }),
    ]);
    expect([left.state, right.state]).toContain("finished");
    expect([left.state, right.state].every((state) => state === "running" || state === "finished")).toBe(true);
    expect((await runStudioReviewMedia(rt, ADDRESS, requested.id, { runner: "final-read" })).state).toBe("finished");
    expect(await w.db.get(`${root}/claim/current`)).toEqual(before);
    expect(await w.db.get(`${root}/promotion/${String(1).padStart(20, "0")}/chunks/000000`)).not.toBeNull();
    expect(w.calls).toHaveLength(calls);
  });

  test("a crash after shared upload and before its marker resumes the committed attempt", async () => {
    const w = await world();
    const requested = await requestStudioReviewMedia(w.rt, ADDRESS, w.source, null);
    const upload = w.driver.upload.bind(w.driver);
    let failMarker = true;
    w.driver.upload = async (bucket, path, data, options) => {
      if (failMarker && path.startsWith("store-v2/") && path.endsWith(".meta.json")) {
        failMarker = false;
        throw new Error("marker interrupted");
      }
      return upload(bucket, path, data, options);
    };
    const dispositions: string[] = [];
    expect((await runStudioReviewMedia(w.rt, ADDRESS, requested.id, { runner: "first", onDisposition: (value) => dispositions.push(value) })).state).toBe("running");
    expect(dispositions).toContain("promotion_blocked");
    const root = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${requested.id}`;
    const claim = await w.db.get<{ generation: number; committed: { files: JsonValueRef } }>(`${root}/claim/current`);
    const files = await loadJsonValue(w.db, { kind: "production", accountId: ADDRESS.accountId, productionId: ADDRESS.productionId }, claim!.committed.files) as { digest: string }[];
    expect(claim?.generation).toBe(1);
    let incomplete = "";
    for (const { digest } of files) {
      const path = `store-v2/sha256/${digest.slice(7, 9)}/${digest.slice(7)}`;
      if (await w.driver.stat("review-test", path) && !(await w.driver.stat("review-test", `${path}.meta.json`))) incomplete = path;
    }
    expect(incomplete).not.toBe("");
    const calls = w.calls.length;
    await expireReviewLease(w, requested.id);
    expect((await runStudioReviewMedia(w.rt, ADDRESS, requested.id, { runner: "recovery" })).state).toBe("finished");
    expect(await w.driver.stat("review-test", `${incomplete}.meta.json`)).not.toBeNull();
    expect((await w.db.get<{ generation: number }>(`${root}/claim/current`))?.generation).toBe(1);
    expect(w.calls).toHaveLength(calls);
  });

  test("a proof survives a crash before finish and recovery does not reread promoted sources", async () => {
    const w = await world();
    const requested = await requestStudioReviewMedia(w.rt, ADDRESS, w.source, null);
    const root = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${requested.id}`;
    const transaction = w.db.transaction.bind(w.db);
    let interrupt = true;
    w.db.transaction = async (body) => transaction(async (tx) => {
      const wrapped: StateTransaction = {
        get: (path) => tx.get(path), create: (path, value) => tx.create(path, value), delete: (path) => tx.delete(path),
        set(path, value) {
          if (interrupt && path === `${root}/state/current` && typeof value === "object" && value !== null &&
            "state" in value && value.state === "finished") {
            interrupt = false;
            throw new Error("finish interrupted");
          }
          tx.set(path, value);
        },
      };
      return body(wrapped);
    });
    expect((await runStudioReviewMedia(w.rt, ADDRESS, requested.id, { runner: "first" })).state).toBe("running");
    const claim = await w.db.get<{ committed: { files: JsonValueRef } }>(`${root}/claim/current`);
    const files = await loadJsonValue(w.db, { kind: "production", accountId: ADDRESS.accountId, productionId: ADDRESS.productionId }, claim!.committed.files) as { digest: string }[];
    expect(await w.db.get(`${root}/promotion/${String(1).padStart(20, "0")}/chunks/000000`)).not.toBeNull();
    expect((await reclaimStudioReviewStaging(w.rt, { untilMs: INITIAL_TIME + 60_000 })).kept).toBeGreaterThan(0);
    const sourcePaths = new Set(files.map(({ digest }) => `store-v2/sha256/${digest.slice(7, 9)}/${digest.slice(7)}`));
    const download = w.driver.downloadRange.bind(w.driver);
    let protectedReads = 0;
    w.driver.downloadRange = async (bucket, path, range, generation, signal) => {
      if (path.startsWith("review-staging/") || sourcePaths.has(path)) protectedReads++;
      return download(bucket, path, range, generation, signal);
    };
    const calls = w.calls.length;
    await expireReviewLease(w, requested.id);
    expect((await runStudioReviewMedia(w.rt, ADDRESS, requested.id, { runner: "recovery" })).state).toBe("finished");
    expect(protectedReads).toBe(0);
    expect(w.calls).toHaveLength(calls);
  });

  test("finished committed staging survives both job completion and the global sweep", async () => {
    const w = await world(), staging = w.store.staging!;
    const store: StudioMediaStore = { ...w.store, staging: { ...staging, async remove() { throw new Error("committed cleanup attempted"); } } };
    const rt: StudioReviewRuntime = { ...w.rt, media: { ...w.rt.media, store } };
    const requested = await requestStudioReviewMedia(rt, ADDRESS, w.source, null);
    expect((await runStudioReviewMedia(rt, ADDRESS, requested.id, { runner: "job" })).state).toBe("finished");
    const before = await w.driver.list("review-test", { prefix: "review-staging/", limit: 100 });
    expect(before.length).toBeGreaterThan(0);
    const sweep = await reclaimStudioReviewStaging(w.rt, { untilMs: INITIAL_TIME + 60_000 });
    expect(sweep.deleted).toBe(0);
    expect(sweep.kept).toBe(before.length);
    expect((await studioReviewMediaFor(w.db, ADDRESS, "animatic", 2))?.state.state).toBe("finished");
    expect(await w.driver.list("review-test", { prefix: "review-staging/", limit: 100 })).toEqual(before);
  });

  test("a reclaim fence wins against a worker paused before its commit", async () => {
    const w = await world(), staging = w.store.staging!;
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let paused = false;
    const store: StudioMediaStore = {
      ...w.store, staging: {
        ...staging, async source(...args) {
          const result = await staging.source(...args);
          if (result !== null && !paused) { paused = true; entered.resolve(); await release.promise; }
          return result;
        }
      }
    };
    const rt: StudioReviewRuntime = { ...w.rt, media: { ...w.rt.media, store } };
    const requested = await requestStudioReviewMedia(rt, ADDRESS, w.source, null);
    const working = runStudioReviewMedia(rt, ADDRESS, requested.id, { runner: "slow" });
    try {
      await entered.promise;
      w.setTime(INITIAL_TIME + 11 * 60_000);
      const sweep = await reclaimStudioReviewStaging(rt, { untilMs: INITIAL_TIME + 12 * 60_000 });
      expect(sweep.deleted).toBeGreaterThan(0);
      const root = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${requested.id}`;
      const fenced = await w.db.get<{ reclaimed?: { generation: number }; committed?: unknown }>(`${root}/claim/current`);
      expect(fenced?.reclaimed?.generation).toBe(1);
      expect(fenced?.committed).toBeUndefined();
      release.resolve();
      const stopped = await working;
      expect(stopped.state).toBe("running");
      expect((await w.db.get<{ committed?: unknown }>(`${root}/claim/current`))?.committed).toBeUndefined();
      expect((await runStudioReviewMedia(rt, ADDRESS, requested.id, { runner: "next" })).state).toBe("finished");
      expect((await w.db.get<{ generation: number }>(`${root}/claim/current`))?.generation).toBe(2);
    } finally {
      release.resolve();
      await working.catch(() => undefined);
    }
  });

  test("record files include paged private items and sound without exposing them to viewers", async () => {
    const w = await world();
    await requestStudioReviewMedia(w.rt, ADDRESS, w.source, null);
    const pending = (await studioReviewMediaFor(w.db, ADDRESS, "animatic", 2))!;
    expect(await studioReviewRecordFiles(w.db, ADDRESS, pending)).toEqual([pending.record.sourceDigest]);
    await runStudioReviewMedia(w.rt, ADDRESS, pending.record.id, { runner: "job" });
    const finished = (await studioReviewMediaFor(w.db, ADDRESS, "animatic", 2))!;
    const outputs = finished.state.outputs!;
    const clip = `sha256:${"a".repeat(64)}`, source = `sha256:${"b".repeat(64)}`;
    const itemPreview = `sha256:${"c".repeat(64)}`, itemStrip = `sha256:${"d".repeat(64)}`;
    const items = [{
      track: "V1", id: "item", source: { artifactId: "take/SH1/1", revision: 1, digest: source }, digest: clip, bytes: 10, mediaType: "video/mp4", frames: 3, rate: 30,
      preview: { digest: itemPreview, bytes: 10, mediaType: "image/jpeg", width: 10, height: 10 },
      strip: { digest: itemStrip, bytes: 10, mediaType: "image/jpeg", width: 10, height: 10, frames: [0, 1, 2] }
    }];
    const ref = await publishJsonValue(w.db, { kind: "production", accountId: ADDRESS.accountId, productionId: ADDRESS.productionId }, "review-media-items", items);
    const withItems = { ...finished, state: { ...finished.state, outputs: { ...outputs, items: ref as NonNullable<typeof outputs.items> } } };
    const files = await studioReviewRecordFiles(w.db, ADDRESS, withItems);
    for (const digest of [clip, source, itemPreview, itemStrip, outputs.sound!.digest]) {
      expect(files).toContain(digest);
      expect(studioViewingDigests(withItems)).not.toContain(digest);
    }
    expect(files).toContain(finished.record.sourceDigest);
    expect(studioViewingDigests(withItems)).not.toContain(outputs.preview!.digest);
    expect(studioViewingDigests(withItems)).not.toContain(outputs.strip!.digest);
  });

  test("a failed start and each replay report only that call's launch", async () => {
    const w = await world();
    let starts = 0;
    const rt: StudioReviewRuntime = { ...w.rt, media: { ...w.rt.media, jobs: { async start() { starts++; return starts > 1; } } } };
    const first = await requestStudioReviewMedia(rt, ADDRESS, w.source, null);
    const replay = await requestStudioReviewMedia(rt, ADDRESS, w.source, null);
    expect(first.started).toBe(false);
    expect(first.state.state).toBe("queued");
    expect(replay.started).toBe(false);
    expect(starts).toBe(1);
    w.setTime(INITIAL_TIME + 61_000);
    expect((await requestStudioReviewMedia(rt, ADDRESS, w.source, null)).started).toBe(true);
    expect(starts).toBe(2);
    expect((await requestStudioReviewMedia(rt, ADDRESS, w.source, null)).started).toBe(false);
    expect(starts).toBe(2);
  });

  test("caller authorization precedes pause disclosure and both refusals write nothing", async () => {
    const w = await world(), watched = watchWrites(w.db), epoch = "00000000-0000-4000-8000-000000000061";
    const hold = {
      format: "studio-resume-hold-v1", holdId: epoch, archivedAt: new Date(INITIAL_TIME).toISOString(), archivedBy: PERSON,
      source: { kind: "legacy_archive_entry" }, state: "held"
    };
    await w.db.transaction(async (tx) => { tx.set(studioResumeHoldPath(ADDRESS), hold); });
    const rt = { ...w.rt, db: watched.db }, stranger = { kind: "person" as const, accountId: "acct_stranger" };
    let unauthorizedChecks = 0, authorizedChecks = 0;
    await expect(requestStudioReviewMedia(rt, ADDRESS, w.source, stranger, async () => {
      unauthorizedChecks++;
      throw new StudioReviewMediaRefused("not_found", "Production not found");
    }, null)).rejects.toMatchObject({ code: "not_found" });
    await expect(requestStudioReviewMedia(rt, ADDRESS, w.source, PERSON, async () => { authorizedChecks++; }, null))
      .rejects.toThrow("production_paused");
    await expect(requestStudioReviewMedia(rt, ADDRESS, w.source, PERSON, async (tx) => {
      tx.set("testMemberships/forbidden-preflight-write", { active: true });
    }, null)).rejects.toThrow("review authorization must be read-only");
    expect(unauthorizedChecks).toBe(1);
    expect(authorizedChecks).toBe(1);
    expect(watched.writes).toEqual([]);
    expect(w.starts).toEqual([]);
    expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual([]);
    await w.db.transaction(async (tx) => {
      tx.set(studioResumeHoldPath(ADDRESS), {
        ...hold, state: "released", release: { previewDigest: `sha256:${"0".repeat(64)}`, at: new Date(INITIAL_TIME).toISOString(), by: PERSON }, wake: "pending",
      });
    });
    const fresh = await requestStudioReviewMedia(w.rt, ADDRESS, w.source, PERSON, authorizeOwner, epoch);
    expect(fresh.started).toBe(true);
    expect(w.starts).toEqual([fresh.id]);
  });

  test("acceptance rechecks authorization after a successful read-only epoch capture", async () => {
    const w = await world(), watched = watchWrites(w.db), marker = "testMemberships/epoch-race";
    await w.db.transaction(async (tx) => { tx.set(marker, { active: true }); });
    const authorize = async (tx: StateTransaction) => {
      if (!(await tx.get<{ active: boolean }>(marker))?.active) throw new StudioReviewMediaRefused("not_found", "Production not found");
    };
    let preflight = true, checks = 0;
    const db: StateDatabase = {
      get: watched.db.get.bind(watched.db), listActions: watched.db.listActions.bind(watched.db),
      async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
        const result = await watched.db.transaction(body);
        if (preflight) {
          preflight = false;
          await w.db.transaction(async (tx) => { tx.set(marker, { active: false }); });
        }
        return result;
      },
    };
    await expect(requestStudioReviewMedia({ ...w.rt, db }, ADDRESS, w.source, PERSON, async (tx) => {
      checks++; await authorize(tx);
    }, null)).rejects.toMatchObject({ code: "not_found" });
    expect(checks).toBe(2);
    expect(watched.writes).toEqual([]);
    expect(w.starts).toEqual([]);
    expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual([]);
    await w.db.transaction(async (tx) => { tx.set(marker, { active: true }); });
    expect((await requestStudioReviewMedia(w.rt, ADDRESS, w.source, PERSON, authorize, null)).started).toBe(true);
    expect(w.starts).toHaveLength(1);
  });

  test("request authorization is checked in the accepting transaction before any writes", async () => {
    const w = await world();
    const member = { kind: "person" as const, accountId: "acct_member" };
    const path = "testMemberships/reviewer";
    await w.db.transaction(async (tx) => { tx.set(path, { accountId: member.accountId, active: true }); });
    const authorize: StudioReviewRequestAuthorization = async (tx) => {
      const grant = await tx.get<{ accountId: string; active: boolean }>(path);
      if (!grant?.active || grant.accountId !== member.accountId) throw new StudioReviewMediaRefused("not_found", "Production not found");
    };
    await w.db.transaction(authorize);
    const accepted = await requestStudioReviewMedia(w.rt, ADDRESS, { ...w.source, version: 1 }, member, authorize);
    expect(accepted.started).toBe(true);
    expect((await studioReviewMediaFor(w.db, ADDRESS, "animatic", 1))?.record.requestedBy).toEqual(member);
    const startsBefore = w.starts.length;
    let uploads = 0;
    const staging = w.store.staging!;
    const store: StudioMediaStore = { ...w.store, staging: { ...staging, async stageSource(...args) { uploads++; return staging.stageSource!(...args); } } };
    const rt: StudioReviewRuntime = { ...w.rt, media: { ...w.rt.media, store } };
    await w.db.transaction(async (tx) => { tx.set(path, { accountId: member.accountId, active: false }); });
    await expect(requestStudioReviewMedia(rt, ADDRESS, w.source, member, authorize)).rejects.toMatchObject({ code: "not_found" });
    expect(uploads).toBe(0);
    expect(w.starts).toHaveLength(startsBefore);
    expect(await studioReviewMediaFor(w.db, ADDRESS, "animatic", 2)).toBeNull();
    const digest = `sha256:${createHash("sha256").update(canonicalStateJson(w.source), "utf8").digest("hex")}`;
    expect(await w.db.get(hostedArtifactPath(ADDRESS.accountId, digest))).toBeNull();
  });

  test("the authorization port reads in the same transaction that creates the review record", async () => {
    const w = await world();
    const authorized = new WeakSet<StateTransaction>();
    let checkedWrite = false;
    const db: StateDatabase = {
      get: w.db.get.bind(w.db),
      listActions: w.db.listActions.bind(w.db),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => w.db.transaction(async (tx) => {
        const wrapped = {
          get: <V>(path: string) => tx.get<V>(path),
          create: <V>(path: string, value: V) => {
            if (path.includes("/reviewMedia/")) {
              if (!authorized.has(wrapped)) throw new Error("review write lacks transactional authorization");
              checkedWrite = true;
            }
            tx.create(path, value);
          },
          set: <V>(path: string, value: V) => { tx.set(path, value); },
          delete: (_path: string) => { throw new Error("Unexpected delete"); },
        };
        return body(wrapped);
      }),
    };
    const authorize: StudioReviewRequestAuthorization = async (tx) => {
      if (await tx.get(hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)) === null) throw new StudioReviewMediaRefused("not_found", "Production not found");
      authorized.add(tx);
    };
    const rt: StudioReviewRuntime = { ...w.rt, db };
    const requested = await requestStudioReviewMedia(rt, ADDRESS, w.source, PERSON, authorize);
    expect(requested.started).toBe(true);
    expect(checkedWrite).toBe(true);
  });

  test("a source upload failure releases the work and allows an immediate retry", async () => {
    const w = await world(), staging = w.store.staging!;
    let fail = true;
    const store: StudioMediaStore = {
      ...w.store, staging: {
        ...staging, async stageSource(owner, bytes, mediaType, guard, attemptToken) {
          if (fail) { fail = false; throw new Error("source storage interrupted"); }
          return staging.stageSource!(owner, bytes, mediaType, guard, attemptToken);
        }
      }
    };
    const rt: StudioReviewRuntime = { ...w.rt, media: { ...w.rt.media, store } };
    await expect(requestStudioReviewMedia(rt, ADDRESS, w.source, null)).rejects.toThrow("source storage interrupted");
    expect(w.starts).toEqual([]);
    const failed = await studioReviewMediaFor(w.db, ADDRESS, "animatic", 2);
    const sourceDigest = sourceDigestOf(w.source);
    expect(await w.db.get(studioReviewSourcePath(ADDRESS, failed!.record.id))).toBeNull();
    expect(await w.db.get(hostedArtifactPath(ADDRESS.accountId, sourceDigest))).toBeNull();
    expect(await w.driver.stat("review-test", storePath(sourceDigest))).toBeNull();
    expect((await studioReviewMediaFor(w.db, ADDRESS, "animatic", 2))?.state.state).toBe("failed");
    expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual([]);
    const view = await studioPlayerMade(rt, ADDRESS, { stageId: "animatic", madeBy: MADE_BY, title: "The cut", focus: "review", versions: [2] });
    expect(view.player.state).toBe("failed");
    const replay = await requestStudioReviewMedia(rt, ADDRESS, w.source, null);
    expect(replay.started).toBe(true);
    expect(w.starts).toEqual([replay.id]);
    expect((await runStudioReviewMedia(w.rt, ADDRESS, replay.id, { runner: "recovery" })).state).toBe("finished");
  });

  test("missing source staging fails closed instead of falling back to permanent upload", async () => {
    const w = await world();
    let permanentPuts = 0;
    const { staging: _staging, ...withoutStaging } = w.store;
    const store: StudioMediaStore = {
      ...withoutStaging, async put(...args) {
        permanentPuts++;
        return w.store.put(...args);
      }
    };
    await expect(requestStudioReviewMedia({ ...w.rt, media: { ...w.rt.media, store } }, ADDRESS, w.source, null))
      .rejects.toThrow("review source staging unavailable");
    expect(permanentPuts).toBe(0);
    expect(w.starts).toEqual([]);
    expect(await w.driver.stat("review-test", storePath(sourceDigestOf(w.source)))).toBeNull();
  });

  for (const replacement of ["queued", "running"] as const) {
    test(`an old upload failure cannot fail a replacement ${replacement} attempt`, async () => {
      const w = await world(), staging = w.store.staging!;
      const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      const workerEntered = Promise.withResolvers<void>(), workerRelease = Promise.withResolvers<void>();
      let uploads = 0;
      const store: StudioMediaStore = {
        ...w.store, staging: {
          ...staging, async stageSource(owner, bytes, mediaType, guard, attemptToken) {
            if (uploads++ === 0) {
              entered.resolve();
              await release.promise;
              throw new Error("late source failure");
            }
            return staging.stageSource!(owner, bytes, mediaType, guard, attemptToken);
          }
        },
      };
      const rt: StudioReviewRuntime = { ...w.rt, media: { ...w.rt.media, store } };
      const old = requestStudioReviewMedia(rt, ADDRESS, w.source, null);
      let worker: Promise<StudioReviewMediaState> | null = null;
      try {
        await entered.promise;
        w.setTime(INITIAL_TIME + 61_000);
        const next = await requestStudioReviewMedia(rt, ADDRESS, w.source, null);
        if (replacement === "running") {
          w.setHook(async () => { workerEntered.resolve(); await workerRelease.promise; });
          worker = runStudioReviewMedia(w.rt, ADDRESS, next.id, { runner: "replacement" });
          await workerEntered.promise;
        }
        const before = (await studioReviewMediaFor(w.db, ADDRESS, "animatic", 2))!.state;
        expect(before.state).toBe(replacement);
        release.resolve();
        await expect(old).rejects.toThrow("late source failure");
        expect((await studioReviewMediaFor(w.db, ADDRESS, "animatic", 2))!.state).toEqual(before);
        expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual([next.id]);
      } finally {
        release.resolve();
        workerRelease.resolve();
        await old.catch(() => undefined);
        if (worker !== null) await worker;
      }
    });
  }

  test("deduplicates requests, claims once, then shows two finished versions and their actual viewing digests", async () => {
    const w = await world();
    const current = w.source, earlier = { ...current, version: 1, label: "Version 1" };
    const none = await studioPlayerMade(w.rt, ADDRESS, { stageId: "animatic", madeBy: MADE_BY, title: "The cut", focus: "review", versions: [1, 2] });
    expect(none.blocks).toEqual([]);
    expect(none.player.state).toBe("missing");
    expect(none.player.line).toBe("Preparing this for review.");
    const [v1, v2, replay] = await Promise.all([
      requestStudioReviewMedia(w.rt, ADDRESS, earlier, PERSON, authorizeOwner), requestStudioReviewMedia(w.rt, ADDRESS, current, PERSON, authorizeOwner), requestStudioReviewMedia(w.rt, ADDRESS, current, PERSON, authorizeOwner),
    ]);
    expect(v2.id).toBe(replay.id);
    expect(w.starts.filter((id) => id === v2.id)).toHaveLength(1);
    expect((await studioReviewMediaFor(w.db, ADDRESS, "animatic", 2))?.state.state).toBe("queued");
    expect((await studioPlayerMade(w.rt, ADDRESS, { stageId: "animatic", madeBy: MADE_BY, title: "The cut", focus: "review", versions: [1, 2] })).player.state).toBe("preparing");
    w.setHook(async (_input, call) => {
      const seen = await studioReviewMediaFor(w.db, ADDRESS, "animatic", call === 1 ? 1 : 2);
      expect(seen?.state.state).toBe("running");
      expect(seen?.state.attempt).toBe(1);
    });
    const first = await runStudioReviewMedia(w.rt, ADDRESS, v1.id, { runner: "runner-one" });
    const second = await runStudioReviewMedia(w.rt, ADDRESS, v2.id, { runner: "runner-two" });
    expect(first.state).toBe("finished");
    expect(second.state).toBe("finished");
    expect(w.calls[1]!.windows).toEqual([{ start: 0, duration: 120 }]);
    const read = await studioReviewMediaFor(w.db, ADDRESS, "animatic", 2);
    if (!read || !read.state.outputs) throw new Error("Finished record has no outputs");
    const outputs = read.state.outputs;
    expect(studioViewingDigests(read)).toEqual([outputs.timeline.digest, outputs.proxies[0]!.digest, outputs.windows[0]!.digest].sort());
    expect(studioViewingDigests(read)).not.toContain(outputs.preview!.digest);
    const timelineBytes = await w.store.readRange(ADDRESS, outputs.timeline.digest, { start: 0, end: outputs.timeline.bytes - 1 });
    if (!timelineBytes) throw new Error("Timeline is missing");
    const timeline = readTimeline(JSON.parse(Buffer.from(timelineBytes).toString("utf8")));
    expect(timeline.tracks.map((track) => track.id)).toEqual(["V1", "A1", "A2", "A3"]);
    expect(timeline.windows.map((item) => [item.at, item.start, item.duration])).toEqual([[60, 0, 120]]);
    const made = await studioPlayerMade(w.rt, ADDRESS, { stageId: "animatic", madeBy: MADE_BY, title: "The cut", focus: "review", versions: [1, 2] });
    expect(made.player.state).toBe("ready");
    expect(made.player.line).toBe("");
    expect(made.player.timelines.map((item) => [item.version, item.label])).toEqual([[1, "Version 1"], [2, "Version 2"]]);
    const shown = studioViewMediaDigests({ made } as unknown as StudioStageView);
    expect(shown.has(outputs.timeline.digest)).toBe(true);
    expect(shown.has(outputs.proxies[0]!.digest)).toBe(true);
    expect(shown.has(outputs.windows[0]!.digest)).toBe(true);
    expect(shown.has(w.program.digest)).toBe(false);
    expect(shown.has(outputs.preview!.digest)).toBe(false);
    const callCount = w.calls.length;
    expect((await runStudioReviewMedia(w.rt, ADDRESS, v2.id, { runner: "another" })).state).toBe("finished");
    expect(w.calls).toHaveLength(callCount);
  });

  test("a media job needs only its database, clock, store and tool", async () => {
    const w = await world();
    const queued = await requestStudioReviewMedia(w.rt, ADDRESS, w.source, null);
    const job: StudioReviewJobRuntime = { db: w.db, clock: () => INITIAL_TIME, media: { store: w.store, tool: w.rt.media.tool } };
    const result = await runStudioReviewMedia(job, ADDRESS, queued.id, { runner: "job" });
    expect(result.state).toBe("finished");
    expect(result.outputs?.frames).toBe(180);
  });

  test("a player keeps its source stage when embedded on another stage", async () => {
    const w = await world();
    const queued = await requestStudioReviewMedia(w.rt, ADDRESS, w.source, null);
    await runStudioReviewMedia(w.rt, ADDRESS, queued.id, { runner: "animatic" });
    const made = await studioPlayerMade(w.rt, ADDRESS, { stageId: "animatic", madeBy: MADE_BY, title: "The animatic", focus: "screening", versions: [2] });
    expect(made.player.stageId).toBe("animatic");
    const screeningView = { stage: { id: "screening" }, made };
    expect(screeningView.stage.id).toBe("screening");
    expect(screeningView.made.player.stageId).toBe("animatic");
    expect(Object.values(screeningView.made.player.timelines[0]!.media).every((ref) => ref.url.includes("/stages/animatic/media/"))).toBe(true);
  });

  test("a request relaunches an expired running claim and the launched worker finishes it", async () => {
    const w = await world();
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const relaunched = Promise.withResolvers<StudioReviewMediaState>();
    w.setHook(async (_input, call) => { if (call === 1) { entered.resolve(); await release.promise; } });
    let rt: StudioReviewRuntime;
    rt = {
      ...w.rt, media: {
        ...w.rt.media, jobs: {
          async start(target) {
            await w.rt.media.jobs.start(target);
            if (w.starts.length === 2) void runStudioReviewMedia(rt, ADDRESS, target.id, { runner: "relaunched", epoch: target.epoch, launchAttempt: target.attemptId }).then(relaunched.resolve, relaunched.reject);
            return true;
          }
        }
      },
    };
    const queued = await requestStudioReviewMedia(rt, ADDRESS, w.source, null);
    const claimDoc = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${queued.id}/claim/current`;
    expect(await w.db.get(claimDoc)).toBeNull();
    expect((await studioReviewMediaFor(w.db, ADDRESS, "animatic", 2))?.state.state).toBe("queued");
    const abandoned = runStudioReviewMedia(rt, ADDRESS, queued.id, { runner: "abandoned" });
    await entered.promise;
    await requestStudioReviewMedia(rt, ADDRESS, w.source, null);
    expect(w.starts).toEqual([queued.id]);
    w.setTime(INITIAL_TIME + 10 * 60_000);
    let winner: StudioReviewMediaState | null = null;
    try {
      await requestStudioReviewMedia(rt, ADDRESS, w.source, null);
      if (w.starts.length === 2) winner = await relaunched.promise;
    } finally {
      release.resolve();
      await abandoned;
    }
    expect(w.starts).toEqual([queued.id, queued.id]);
    expect(winner?.state).toBe("finished");
    expect(winner?.attempt).toBe(2);
    expect(await w.db.get(claimDoc)).toMatchObject({ schemaVersion: 1, generation: 2 });
  });

  test("recovers an expired lease and fences a late worker's output", async () => {
    const w = await world();
    const queued = await requestStudioReviewMedia(w.rt, ADDRESS, w.source, null);
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    w.setHook(async (_input, call) => { if (call === 1) { entered.resolve(); await release.promise; } });
    const dispositions: string[] = [];
    const old = runStudioReviewMedia(w.rt, ADDRESS, queued.id, { runner: "old", onDisposition: (status) => { dispositions.push(status); } });
    await entered.promise;
    const leased = await runStudioReviewMedia(w.rt, ADDRESS, queued.id, { runner: "blocked" });
    expect(leased.state).toBe("running");
    expect(leased.runner).toBe("old");
    expect(w.calls).toHaveLength(1);
    w.setTime(INITIAL_TIME + 11 * 60_000);
    const winner = await runStudioReviewMedia(w.rt, ADDRESS, queued.id, { runner: "new" });
    expect(winner.state).toBe("finished");
    expect(winner.attempt).toBe(2);
    release.resolve();
    const late = await old;
    expect(late).toEqual(winner);
    expect((await studioReviewMediaFor(w.db, ADDRESS, "animatic", 2))?.state).toEqual(winner);
    expect(dispositions).toEqual(["claimed", "lost"]);
    const staleDigest = `sha256:${createHash("sha256").update(`copy-${w.program.digest}-1`).digest("hex")}`;
    const source = { productionId: ADDRESS.productionId, unitId: "review-media/animatic", operation: queued.id };
    expect(await w.db.get(hostedArtifactPath(ADDRESS.accountId, staleDigest))).toBeNull();
    expect(await w.db.get(hostedArtifactProductionGrantPath(ADDRESS.accountId, staleDigest, ADDRESS.productionId))).toBeNull();
    expect(await w.db.get(hostedArtifactSourceGrantPath(ADDRESS.accountId, staleDigest, source))).toBeNull();
    expect(await w.store.stat(ADDRESS, staleDigest)).toBeNull();
    expect(await w.store.stat(ADDRESS, winner.outputs!.proxies[0]!.digest)).not.toBeNull();
  });

  for (const staleOutcome of ["output", "failure"] as const) {
    test(`a retry with a reused runner rejects the old claim's ${staleOutcome}`, async () => {
      const w = await world();
      const queued = await requestStudioReviewMedia(w.rt, ADDRESS, w.source, null);
      const claimDoc = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${queued.id}/claim/current`;
      const oldEntered = Promise.withResolvers<void>(), oldRelease = Promise.withResolvers<void>();
      const newEntered = Promise.withResolvers<void>(), newRelease = Promise.withResolvers<void>();
      w.setHook(async (_input, call) => {
        if (call === 1) {
          oldEntered.resolve();
          await oldRelease.promise;
          if (staleOutcome === "failure") throw new Error("Late worker failed");
        } else if (call === 2) {
          throw new Error("Takeover failed");
        } else if (call === 3) {
          newEntered.resolve();
          await newRelease.promise;
        }
      });
      const old = runStudioReviewMedia(w.rt, ADDRESS, queued.id, { runner: "runner-R" });
      let fresh: Promise<StudioReviewMediaState> | null = null;
      try {
        await oldEntered.promise;
        const firstGeneration = await w.db.get(claimDoc);
        w.setTime(INITIAL_TIME + 11 * 60_000);
        const failed = await runStudioReviewMedia(w.rt, ADDRESS, queued.id, { runner: "takeover" });
        expect(failed.state).toBe("failed");
        expect(failed.attempt).toBe(2);
        const takeoverGeneration = await w.db.get(claimDoc);
        const retry = await requestStudioReviewMedia(w.rt, ADDRESS, w.source, null);
        expect(retry.state.state).toBe("queued");
        expect(retry.state.attempt).toBe(0);
        const queuedGeneration = await w.db.get(claimDoc);
        fresh = runStudioReviewMedia(w.rt, ADDRESS, queued.id, { runner: "runner-R" });
        await newEntered.promise;
        const freshGeneration = await w.db.get(claimDoc);
        const before = (await studioReviewMediaFor(w.db, ADDRESS, "animatic", 2))!.state;
        expect([before.state, before.runner, before.attempt]).toEqual(["running", "runner-R", 1]);
        w.setTime(INITIAL_TIME + 11 * 60_000 + 1000);
        oldRelease.resolve();
        const stale = await old;
        const after = (await studioReviewMediaFor(w.db, ADDRESS, "animatic", 2))!.state;
        newRelease.resolve();
        const winner = await fresh;
        expect(stale).toEqual(before);
        expect(after).toEqual(before);
        expect(after.leaseUntil).toBe(before.leaseUntil);
        expect(after.outputs).toBeNull();
        expect(after.failure).toBeNull();
        expect(winner.state).toBe("finished");
        const newCopy = `sha256:${createHash("sha256").update(`copy-${w.program.digest}-3`).digest("hex")}`;
        expect(winner.outputs?.proxies[0]?.digest).toBe(newCopy);
        expect((await studioReviewMediaFor(w.db, ADDRESS, "animatic", 2))?.state).toEqual(winner);
        expect([firstGeneration, takeoverGeneration, queuedGeneration, freshGeneration]).toEqual([
          { schemaVersion: 1, generation: 1 }, { schemaVersion: 1, generation: 2 },
          { schemaVersion: 1, generation: 2 }, { schemaVersion: 1, generation: 3 },
        ]);
      } finally {
        oldRelease.resolve();
        newRelease.resolve();
        await old.catch(() => undefined);
        if (fresh !== null) await fresh.catch(() => undefined);
      }
    });
  }

  test("a stale output commit cannot finish a retry that reused the runner", async () => {
    const w = await world();
    const timelineEntered = Promise.withResolvers<void>(), timelineRelease = Promise.withResolvers<void>();
    const newEntered = Promise.withResolvers<void>(), newRelease = Promise.withResolvers<void>();
    let timelinePaused = false;
    const store: StudioMediaStore = {
      ...w.store,
      async put(owner, bytes, mediaType, guard) {
        if (!timelinePaused && mediaType === "application/json" && Buffer.from(bytes).toString("utf8").includes('"OTIO_SCHEMA": "Timeline.1"')) {
          timelinePaused = true;
          timelineEntered.resolve();
          await timelineRelease.promise;
        }
        return w.store.put(owner, bytes, mediaType, guard);
      },
    };
    const rt: StudioReviewRuntime = { ...w.rt, media: { ...w.rt.media, store } };
    w.setHook(async (_input, call) => {
      if (call === 2) throw new Error("Takeover failed");
      if (call === 3) { newEntered.resolve(); await newRelease.promise; }
    });
    const queued = await requestStudioReviewMedia(rt, ADDRESS, w.source, null);
    const old = runStudioReviewMedia(rt, ADDRESS, queued.id, { runner: "runner-R" });
    let fresh: Promise<StudioReviewMediaState> | null = null;
    try {
      await timelineEntered.promise;
      w.setTime(INITIAL_TIME + 11 * 60_000);
      const failed = await runStudioReviewMedia(rt, ADDRESS, queued.id, { runner: "takeover" });
      expect([failed.state, failed.attempt]).toEqual(["failed", 2]);
      const retry = await requestStudioReviewMedia(rt, ADDRESS, w.source, null);
      expect([retry.state.state, retry.state.attempt]).toEqual(["queued", 0]);
      fresh = runStudioReviewMedia(rt, ADDRESS, queued.id, { runner: "runner-R" });
      await newEntered.promise;
      const before = (await studioReviewMediaFor(w.db, ADDRESS, "animatic", 2))!.state;
      expect([before.state, before.runner, before.attempt]).toEqual(["running", "runner-R", 1]);
      timelineRelease.resolve();
      const stale = await old;
      const after = (await studioReviewMediaFor(w.db, ADDRESS, "animatic", 2))!.state;
      newRelease.resolve();
      const winner = await fresh;
      expect(stale).toEqual(before);
      expect(after).toEqual(before);
      expect(after.outputs).toBeNull();
      expect(winner.state).toBe("finished");
      const newCopy = `sha256:${createHash("sha256").update(`copy-${w.program.digest}-3`).digest("hex")}`;
      expect(winner.outputs?.proxies[0]?.digest).toBe(newCopy);
    } finally {
      timelineRelease.resolve();
      newRelease.resolve();
      await old.catch(() => undefined);
      if (fresh !== null) await fresh.catch(() => undefined);
    }
  });

  test("uses the decoder's measured length for a legacy source without a stored duration", async () => {
    const w = await world();
    const path = hostedArtifactPath(ADDRESS.accountId, w.program.digest);
    await w.db.transaction(async (tx) => {
      const record = await tx.get<Record<string, unknown>>(path);
      if (record === null) throw new Error("Missing media record");
      const { durationSeconds: _duration, ...legacy } = record;
      tx.set(path, legacy);
    });
    const item = w.source.tracks[0]!.items[0]!;
    const source = { ...w.source, frames: null, rate: null, markers: [], joins: null, tracks: [{ ...w.source.tracks[0]!, items: [{ ...item, duration: 1 }] }] };
    const queued = await requestStudioReviewMedia(w.rt, ADDRESS, source, null);
    const finished = await runStudioReviewMedia(w.rt, ADDRESS, queued.id, { runner: "measure" });
    expect(w.calls[0]!.program.durationSeconds).toBeNull();
    expect(finished.state).toBe("finished");
    expect(finished.outputs?.frames).toBe(180);
    expect(finished.outputs?.rate).toBe(30);
    const timeline = finished.outputs!.timeline;
    const bytes = await w.store.readRange(ADDRESS, timeline.digest, { start: 0, end: timeline.bytes - 1 });
    if (!bytes) throw new Error("Timeline is missing");
    expect(readTimeline(JSON.parse(Buffer.from(bytes).toString("utf8"))).tracks[0]!.items[0]!.end).toBe(180);
    expect((await w.db.get<Record<string, unknown>>(path))?.durationSeconds).toBeUndefined();
  });

  test("restarts stale queued work and a person's retry can recover a failed copy", async () => {
    const w = await world();
    const withoutTool: StudioReviewRuntime = { ...w.rt, media: { ...w.rt.media, tool: null } };
    const queued = await requestStudioReviewMedia(withoutTool, ADDRESS, w.source, PERSON, authorizeOwner);
    expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual([queued.id]);
    w.setTime(INITIAL_TIME + 61_000);
    expect((await requestStudioReviewMedia(withoutTool, ADDRESS, w.source, PERSON, authorizeOwner)).id).toBe(queued.id);
    expect(w.starts).toEqual([queued.id, queued.id]);
    const launchPath = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${queued.id}/launch/current`;
    const send = await w.db.get<{ deadlineMs: number; nextAttemptAtMs: number; attemptId: string; wireNonce: string }>(launchPath);
    if (!send) throw new Error("retry launch is missing");
    const failed = await runStudioReviewMedia(withoutTool, ADDRESS, queued.id, { runner: "unavailable" });
    expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual([]);
    expect(failed.failure?.code).toBe("worker_unavailable");
    const failedPage = await studioPlayerMade(withoutTool, ADDRESS, { stageId: "animatic", madeBy: MADE_BY, title: "The cut", focus: "review", versions: [2] });
    expect(failedPage.player.line).toBe("The review copy could not be made. The studio's media tool did not answer.");
    const retry = await requestStudioReviewMedia(w.rt, ADDRESS, w.source, PERSON, authorizeOwner);
    expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual([queued.id]);
    expect(retry.state.state).toBe("queued");
    expect(retry.state.attempt).toBe(0);
    expect(w.starts).toHaveLength(2);
    expect((await w.db.get<{ wireNonce: string }>(launchPath))?.wireNonce).toBe(send.wireNonce);
    w.setTime(Math.max(send.deadlineMs + w.rt.maxClockSkewMs + 1, send.nextAttemptAtMs + 1, Date.parse(retry.state.updatedAt) + 60_001));
    expect(await recoverStudioReviewWork(w.rt, ADDRESS)).toBe(1);
    expect(w.starts).toHaveLength(3);
    expect((await w.db.get<{ attemptId: string }>(launchPath))?.attemptId).toBe(send.attemptId);
    expect((await runStudioReviewMedia(w.rt, ADDRESS, queued.id, { runner: "available" })).state).toBe("finished");
    expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual([]);
  });

  test("refuses exhausted claims, missing programs and imported productions without exposing media", async () => {
    const w = await world();
    const queued = await requestStudioReviewMedia(w.rt, ADDRESS, w.source, null);
    const path = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${queued.id}/state/current`;
    await w.db.transaction(async (tx) => {
      const state = await tx.get<Record<string, unknown>>(path);
      tx.set(path, { ...state, state: "queued", attempt: 3 });
    });
    const exhausted = await runStudioReviewMedia(w.rt, ADDRESS, queued.id, { runner: "fourth" });
    expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual([]);
    expect(exhausted.failure?.code).toBe("worker_unavailable");
    expect(w.calls).toHaveLength(0);
    const missing = { ...w.source, version: 3, programs: [{ key: "DEFAULT_MEDIA" as const, digest: `sha256:${"f".repeat(64)}`, mediaType: "video/mp4" }] };
    const missingRequest = await requestStudioReviewMedia(w.rt, ADDRESS, missing, null);
    expect((await runStudioReviewMedia(w.rt, ADDRESS, missingRequest.id, { runner: "missing" })).failure?.code).toBe("source_missing");
    expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual([]);
    expect(w.calls).toHaveLength(0);
    await w.db.transaction(async (tx) => {
      const path = hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId);
      const production = await tx.get<Production>(path);
      if (!production) throw new Error("Missing production");
      tx.set(path, { ...production, status: "completed", state: { hostedAdmission: "imported-v1", stateFormat: "imported-state-v1" } });
    });
    await expect(requestStudioReviewMedia(w.rt, ADDRESS, { ...w.source, version: 4 }, PERSON, authorizeOwner)).rejects.toMatchObject({ code: "read_only" });
    expect(await studioReviewMediaFor(w.db, ADDRESS, "animatic", 4)).toBeNull();
  });

  test("derives the graded program first and takes every join window from that copy", async () => {
    const w = await world();
    const graded = await w.store.put(OWNER, Buffer.from("graded program"), "video/mp4");
    const source = {
      ...w.source, stageId: "picture" as const, version: 3, label: "Version 3",
      programs: [
        { key: "AS_CUT" as const, digest: w.program.digest, mediaType: "video/mp4" },
        { key: "GRADED" as const, digest: graded.digest, mediaType: "video/mp4" },
      ],
    };
    const requested = await requestStudioReviewMedia(w.rt, ADDRESS, source, null);
    const state = await runStudioReviewMedia(w.rt, ADDRESS, requested.id, { runner: "grade" });
    expect(state.state).toBe("finished");
    expect(w.calls.map((call) => call.program.digest)).toEqual([graded.digest, w.program.digest]);
    expect(w.calls.map((call) => call.windows)).toEqual([[{ start: 0, duration: 120 }], []]);
    expect(state.outputs!.proxies.map((proxy) => proxy.key)).toEqual(["GRADED", "AS_CUT"]);
    const timeline = state.outputs!.timeline;
    const bytes = await w.store.readRange(ADDRESS, timeline.digest, { start: 0, end: timeline.bytes - 1 });
    if (!bytes) throw new Error("Timeline is missing");
    const selected = programOf(readTimeline(JSON.parse(Buffer.from(bytes).toString("utf8"))), null);
    expect(selected?.key).toBe("GRADED");
    expect(selected?.ref.facts?.digest).toBe(state.outputs!.proxies[0]!.digest);
  });

  test("prepares an audio-only program without picture windows or invented preview images", async () => {
    const w = await world();
    const sound = await w.store.put(OWNER, Buffer.from("sound program"), "audio/mpeg");
    const track = w.source.tracks[1]!;
    const source = {
      ...w.source, stageId: "voice" as const, version: 1, label: "Version 1", title: "The recording",
      frames: null, rate: null, markers: [], joins: null,
      programs: [{ key: "DEFAULT_MEDIA" as const, digest: sound.digest, mediaType: "audio/mpeg" }],
      tracks: [{ ...track, items: [{ ...track.items[0]!, duration: 1 }] }],
    };
    const requested = await requestStudioReviewMedia(w.rt, ADDRESS, source, null);
    const state = await runStudioReviewMedia(w.rt, ADDRESS, requested.id, { runner: "sound" });
    expect(state.state).toBe("finished");
    expect(state.outputs!.proxies[0]!.mediaType).toBe("audio/mp4");
    expect(state.outputs!.windows).toEqual([]);
    expect(state.outputs!.preview).toBeNull();
    expect(state.outputs!.strip).toBeNull();
    const timeline = state.outputs!.timeline;
    const bytes = await w.store.readRange(ADDRESS, timeline.digest, { start: 0, end: timeline.bytes - 1 });
    if (!bytes) throw new Error("Timeline is missing");
    expect(programOf(readTimeline(JSON.parse(Buffer.from(bytes).toString("utf8"))), null)?.audioOnly).toBe(true);
    const player = await studioPlayerMade(w.rt, ADDRESS, { stageId: "voice", madeBy: MADE_BY, title: "The recording", focus: "sound", versions: [1] });
    expect(Object.values(player.player.timelines[0]!.media).map((ref) => ref.kind)).toEqual(["audio"]);
  });

  test("derives ordered sound parts and publishes sound windows", async () => {
    const w = await world();
    const one = await w.store.put(OWNER, Buffer.from("first recording"), "audio/wav");
    const two = await w.store.put(OWNER, Buffer.from("second recording"), "audio/mpeg");
    const track = w.source.tracks[1]!;
    const source = {
      ...w.source, stageId: "voice" as const, version: 1, label: "Version 1", title: "The recordings",
      frames: null, rate: 25, markers: [], joins: [{ at: 50, before: "R1", after: "R2", label: "R1 to R2" }],
      programs: [{ key: "DEFAULT_MEDIA" as const, mediaType: "audio/mp4" as const, parts: [
        { digest: one.digest, mediaType: "audio/wav" as const }, { digest: two.digest, mediaType: "audio/mpeg" as const },
      ] }],
      tracks: [{ ...track, items: [{ ...track.items[0]!, duration: 1 }] }],
    };
    const requested = await requestStudioReviewMedia(w.rt, ADDRESS, source, null);
    const state = await runStudioReviewMedia(w.rt, ADDRESS, requested.id, { runner: "sound-parts" });
    expect(state.state).toBe("finished");
    expect(w.calls[0]?.parts?.map((part) => part.digest)).toEqual([one.digest, two.digest]);
    expect(state.outputs!.windows).toHaveLength(1);
    const window = state.outputs!.windows[0]!;
    expect((await w.store.stat(ADDRESS, window.digest))?.mediaType).toBe("audio/mp4");
    const player = await studioPlayerMade(w.rt, ADDRESS, { stageId: "voice", madeBy: MADE_BY, title: "The recordings", focus: "sound", versions: [1] });
    expect(Object.values(player.player.timelines[0]!.media).every((ref) => ref.kind === "audio")).toBe(true);
  });

  test("missing sound parts fail before the decoder is called", async () => {
    const w = await world();
    const one = await w.store.put(OWNER, Buffer.from("first recording"), "audio/wav");
    const track = w.source.tracks[1]!;
    const source = {
      ...w.source, stageId: "voice" as const, version: 1, frames: null, rate: null, markers: [], joins: null,
      programs: [{ key: "DEFAULT_MEDIA" as const, mediaType: "audio/mp4" as const, parts: [
        { digest: one.digest, mediaType: "audio/wav" as const }, { digest: `sha256:${"f".repeat(64)}`, mediaType: "audio/wav" as const },
      ] }],
      tracks: [{ ...track, items: [{ ...track.items[0]!, duration: 1 }] }],
    };
    const requested = await requestStudioReviewMedia(w.rt, ADDRESS, source, null);
    const state = await runStudioReviewMedia(w.rt, ADDRESS, requested.id, { runner: "missing-part" });
    expect(state.failure?.code).toBe("source_missing");
    expect(w.calls).toHaveLength(0);
    expect(state.outputs).toBeNull();
  });

  test("an ambiguous false launch remains queued even without a local tool", async () => {
    const w = await world();
    const atLaunch: (readonly string[])[] = [];
    const unavailable: StudioReviewRuntime = { ...w.rt, media: { ...w.rt.media, tool: null, jobs: { async start() { atLaunch.push(await readStudioReviewWorkIndex(w.db, ADDRESS)); return false; } } } };
    const requested = await requestStudioReviewMedia(unavailable, ADDRESS, w.source, null);
    expect(atLaunch).toEqual([[requested.id]]);
    expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual([requested.id]);
    expect(requested.state.state).toBe("queued");
    expect(requested.started).toBe(false);
    expect(w.calls).toHaveLength(0);
  });

  for (const lease of ["expired", "missing"] as const) {
    test(`an ambiguous launch preserves running work with ${lease === "expired" ? "an expired lease" : "a missing lease"}`, async () => {
      const w = await world();
      const previous = await persistedRunning(w, lease === "expired" ? new Date(INITIAL_TIME).toISOString() : null);
      w.setTime(INITIAL_TIME + 61_000);
      let starts = 0;
      const unavailable: StudioReviewRuntime = { ...w.rt, media: { ...w.rt.media, tool: null, jobs: { async start() { starts++; return false; } } } };
      const requested = await requestStudioReviewMedia(unavailable, ADDRESS, w.source, null);
      expect(starts).toBe(1);
      expect(requested.state).toEqual(previous.state);
      expect(await readStudioReviewWorkIndex(w.db, ADDRESS)).toEqual([previous.id]);
      expect(await w.db.get(previous.claimDoc)).toEqual({ schemaVersion: 1, generation: 1 });
      expect((await runStudioReviewMedia(w.rt, ADDRESS, previous.id, { runner: "retry" })).state).toBe("finished");
    });
  }

  test("an unavailable worker leaves an existing live claim untouched", async () => {
    const w = await world();
    const previous = await persistedRunning(w, new Date(INITIAL_TIME + 60_000).toISOString());
    let starts = 0;
    const unavailable: StudioReviewRuntime = { ...w.rt, media: { ...w.rt.media, tool: null, jobs: { async start() { starts++; return false; } } } };
    const requested = await requestStudioReviewMedia(unavailable, ADDRESS, w.source, null);
    expect(starts).toBe(0);
    expect(requested.state).toEqual(previous.state);
    expect((await studioReviewMediaFor(w.db, ADDRESS, "animatic", 2))?.state).toEqual(previous.state);
    expect(await w.db.get(previous.claimDoc)).toEqual({ schemaVersion: 1, generation: 1 });
  });

  test("an unavailable launch cannot overwrite a replacement worker's live claim", async () => {
    const w = await world();
    const previous = await persistedRunning(w, new Date(INITIAL_TIME).toISOString());
    w.setTime(INITIAL_TIME + 61_000);
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const completed = Promise.withResolvers<StudioReviewMediaState>();
    let started = false;
    w.setHook(async () => { entered.resolve(); await release.promise; });
    const unavailable: StudioReviewRuntime = {
      ...w.rt, media: {
        ...w.rt.media, tool: null, jobs: {
          async start() {
            started = true;
            void runStudioReviewMedia(w.rt, ADDRESS, previous.id, { runner: "replacement" }).then(completed.resolve, completed.reject);
            await entered.promise;
            return false;
          }
        }
      },
    };
    try {
      const requested = await requestStudioReviewMedia(unavailable, ADDRESS, w.source, null);
      const current = (await studioReviewMediaFor(w.db, ADDRESS, "animatic", 2))!.state;
      const generation = await w.db.get(previous.claimDoc);
      release.resolve();
      const finished = await completed.promise;
      expect(started).toBe(true);
      expect([current.state, current.runner, current.attempt]).toEqual(["running", "replacement", 2]);
      expect(requested.state).toEqual(current);
      expect(generation).toEqual({ schemaVersion: 1, generation: 2 });
      expect(finished.state).toBe("finished");
    } finally {
      release.resolve();
      if (started) await completed.promise.catch(() => undefined);
    }
  });

  test("rejects an unknown-length marker beyond the measured program and keeps enough join sound handle", async () => {
    const w = await world();
    const item = w.source.tracks[0]!.items[0]!;
    const invalid = { ...w.source, frames: null, rate: null, tracks: [{ ...w.source.tracks[0]!, items: [{ ...item, duration: 1 }] }], markers: [{ ...w.source.markers[0]!, start: 180, duration: 1 }] };
    const queued = await requestStudioReviewMedia(w.rt, ADDRESS, invalid, null);
    expect((await runStudioReviewMedia(w.rt, ADDRESS, queued.id, { runner: "invalid" })).failure?.code).toBe("invalid_source");
    const highRate = { ...w.source, version: 3, rate: 120, joins: [{ at: 61, before: "First", after: "Second", label: "First to Second" }] };
    const high = await requestStudioReviewMedia(w.rt, ADDRESS, highRate, null);
    expect((await runStudioReviewMedia(w.rt, ADDRESS, high.id, { runner: "high-rate" })).state).toBe("finished");
    const window = w.calls[w.calls.length - 1]!.windows[0]!;
    expect(window.start).toBe(1);
    expect(61 - window.start).toBeGreaterThanOrEqual(Math.ceil(120 * 1024 / 48000));
  });
});
