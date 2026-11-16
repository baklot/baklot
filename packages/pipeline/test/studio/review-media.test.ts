import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { programOf, readTimeline } from "../../../../apps/studio/web/player/otio.ts";
import type { ReviewMediaOutcome } from "../../../bridge/src/inspection/review-media.ts";
import { MemoryGcsStorageDriver } from "../../../core/src/gcs-driver.ts";
import { validateReviewSource, type StudioReviewSource } from "../../../core/src/studio/review-media.ts";
import { hostedArtifactPath } from "../../src/hosted/artifact-grants.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath, type Production } from "../../src/hosted/production-state.ts";
import { createStudioMediaStore, type StudioMediaOwner } from "../../src/hosted/studio/media-store.ts";
import { requestStudioReviewMedia, runStudioReviewMedia, studioPlayerMade, studioReviewMediaFor, studioViewMediaDigests, studioViewingDigests, type StudioReviewMediaTool, type StudioReviewRuntime } from "../../src/hosted/studio/review-media.ts";
import type { StudioMadeBy, StudioStageView } from "../../src/hosted/studio/stage-view.ts";

const ADDRESS = { accountId: "acct_review", productionId: "studio-example" };
const PERSON = { kind: "person" as const, accountId: ADDRESS.accountId };
const OWNER: StudioMediaOwner = { ...ADDRESS, unitId: "fixture", operation: "fixture" };
const MADE_BY: StudioMadeBy = { maker: { kind: "system", label: "Studio" }, at: "2026-11-15T12:00:00.000Z" };
const INITIAL_TIME = Date.UTC(2026, 10, 15, 12);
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
    const store = createStudioMediaStore({ db, bucket: "review-test", driver: new MemoryGcsStorageDriver(), cacheDir: dir, probe: async () => ({ durationSeconds: 6 }) });
    const program = await store.put(OWNER, Buffer.from("original program"), "video/mp4");
    const starts: string[] = [];
    let now = INITIAL_TIME;
    const calls: Parameters<StudioReviewMediaTool["derive"]>[0][] = [];
    let hook: ((input: Parameters<StudioReviewMediaTool["derive"]>[0], call: number) => Promise<void>) | null = null;
    const tool: StudioReviewMediaTool = {
      async derive(input): Promise<ReviewMediaOutcome> {
        calls.push(input);
        const call = calls.length;
        if (hook !== null) await hook(input, call);
        const picture = input.program.mediaType === "video/mp4";
        const rate = input.rate ?? 30;
        const frames = 180;
        const copy = await store.put(input.owner, Buffer.from(`copy-${input.program.digest}-${call}`), picture ? "video/mp4" : "audio/mp4");
        const windows = [];
        for (const [index, item] of input.windows.entries()) {
          const file = await store.put(input.owner, Buffer.from(`window-${input.program.digest}-${call}-${index}`), "video/mp4");
          windows.push({ digest: file.digest, bytes: file.bytes, start: item.start, duration: Math.min(item.duration, frames - item.start) });
        }
        const preview = picture ? await store.put(input.owner, Buffer.from(`preview-${input.program.digest}-${call}`), "image/jpeg") : null;
        const strip = picture ? await store.put(input.owner, Buffer.from(`strip-${input.program.digest}-${call}`), "image/jpeg") : null;
        return {
          kind: "review-media", sourceDigest: input.program.digest,
          probe: { frames, rate, width: picture ? 320 : null, height: picture ? 180 : null, audio: true, durationSeconds: 6 },
          copy: { digest: copy.digest, bytes: copy.bytes, mediaType: picture ? "video/mp4" : "audio/mp4", frames, keyframeInterval: picture ? Math.max(1, Math.round(rate / 2)) : null, bFrames: 0, moovFirst: true },
          windows,
          preview: preview === null ? null : { digest: preview.digest, bytes: preview.bytes, mediaType: "image/jpeg", width: 320, height: 180 },
          strip: strip === null ? null : { digest: strip.digest, bytes: strip.bytes, mediaType: "image/jpeg", width: 320, height: 180, frames: [0, 60, 120] },
          tool: { name: "ffmpeg", version: "fixture" },
        };
      },
    };
    const rt: StudioReviewRuntime = {
      db, clock: () => now, leaseMs: 30_000, maxClockSkewMs: 1000, isProven: () => false, interpreter: null,
      media: { store, tool, jobs: { async start(target) { starts.push(target.id); return true; } }, signer: { async sign() { throw new Error("No provider request in this test"); } }, async notify() {} },
    };
    const source = { ...fixture(), programs: [{ key: "DEFAULT_MEDIA" as const, digest: program.digest, mediaType: "video/mp4" }] };
    return { db, store, program, starts, calls, rt, source, setTime(value: number) { now = value; }, setHook(value: typeof hook) { hook = value; } };
  }

  test("deduplicates requests, claims once, then shows two finished versions and their actual viewing digests", async () => {
    const w = await world();
    const current = w.source, earlier = { ...current, version: 1, label: "Version 1" };
    const none = await studioPlayerMade(w.rt, ADDRESS, { stageId: "animatic", madeBy: MADE_BY, title: "The cut", focus: "review", versions: [1, 2] });
    expect(none.player.state).toBe("missing");
    expect(none.player.line).toBe("Preparing this for review.");
    const [v1, v2, replay] = await Promise.all([
      requestStudioReviewMedia(w.rt, ADDRESS, earlier, PERSON), requestStudioReviewMedia(w.rt, ADDRESS, current, PERSON), requestStudioReviewMedia(w.rt, ADDRESS, current, PERSON),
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

  test("recovers an expired lease and fences a late worker's output", async () => {
    const w = await world();
    const queued = await requestStudioReviewMedia(w.rt, ADDRESS, w.source, null);
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    w.setHook(async (_input, call) => { if (call === 1) { entered.resolve(); await release.promise; } });
    const old = runStudioReviewMedia(w.rt, ADDRESS, queued.id, { runner: "old" });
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
    const queued = await requestStudioReviewMedia(withoutTool, ADDRESS, w.source, PERSON);
    w.setTime(INITIAL_TIME + 61_000);
    expect((await requestStudioReviewMedia(withoutTool, ADDRESS, w.source, PERSON)).id).toBe(queued.id);
    expect(w.starts).toEqual([queued.id, queued.id]);
    const failed = await runStudioReviewMedia(withoutTool, ADDRESS, queued.id, { runner: "unavailable" });
    expect(failed.failure?.code).toBe("worker_unavailable");
    const failedPage = await studioPlayerMade(withoutTool, ADDRESS, { stageId: "animatic", madeBy: MADE_BY, title: "The cut", focus: "review", versions: [2] });
    expect(failedPage.player.line).toBe("The review copy could not be made. The studio's media tool did not answer.");
    const retry = await requestStudioReviewMedia(w.rt, ADDRESS, w.source, PERSON);
    expect(retry.state.state).toBe("queued");
    expect(retry.state.attempt).toBe(0);
    expect(w.starts).toHaveLength(3);
    expect((await runStudioReviewMedia(w.rt, ADDRESS, queued.id, { runner: "available" })).state).toBe("finished");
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
    expect(exhausted.failure?.code).toBe("worker_unavailable");
    expect(w.calls).toHaveLength(0);
    const missing = { ...w.source, version: 3, programs: [{ key: "DEFAULT_MEDIA" as const, digest: `sha256:${"f".repeat(64)}`, mediaType: "video/mp4" }] };
    const missingRequest = await requestStudioReviewMedia(w.rt, ADDRESS, missing, null);
    expect((await runStudioReviewMedia(w.rt, ADDRESS, missingRequest.id, { runner: "missing" })).failure?.code).toBe("source_missing");
    expect(w.calls).toHaveLength(0);
    await w.db.transaction(async (tx) => {
      const path = hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId);
      const production = await tx.get<Production>(path);
      if (!production) throw new Error("Missing production");
      tx.set(path, { ...production, status: "completed", state: { hostedAdmission: "imported-v1", stateFormat: "imported-state-v1" } });
    });
    await expect(requestStudioReviewMedia(w.rt, ADDRESS, { ...w.source, version: 4 }, PERSON)).rejects.toMatchObject({ code: "read_only" });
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

  test("a process without a tool or job reports failure rather than waiting forever", async () => {
    const w = await world();
    const unavailable: StudioReviewRuntime = { ...w.rt, media: { ...w.rt.media, tool: null, jobs: { async start() { return false; } } } };
    const requested = await requestStudioReviewMedia(unavailable, ADDRESS, w.source, null);
    expect(requested.state.state).toBe("failed");
    expect(requested.state.failure?.code).toBe("worker_unavailable");
    const made = await studioPlayerMade(unavailable, ADDRESS, { stageId: "animatic", madeBy: MADE_BY, title: "The cut", focus: "review", versions: [2] });
    expect(made.player.line).toBe("The review copy could not be made. The studio's media tool did not answer.");
    expect(w.calls).toHaveLength(0);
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
