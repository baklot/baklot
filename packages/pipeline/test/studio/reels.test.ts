import { createHash, randomUUID } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { validateReviewSource } from "../../../core/src/studio/review-media.ts";
import type { ArtifactType } from "../../../core/src/studio/common.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../src/hosted/artifact-grants.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import type { Json } from "../../src/hosted/production-state.ts";
import type { StudioRenderJob, StudioToolOutputOwner } from "../../src/hosted/studio/agent-ports.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { loadStudioBindingState, recompileStudioPlan } from "../../src/hosted/studio/controller.ts";
import { studioArtifactPointerPath, studioDigest, studioPolicyPath, studioReviewHeadPath, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { studioArtifactInputDigest } from "../../src/hosted/studio/graph.ts";
import { studioAudioJoinGraph, studioAudioSegmentGraph, studioPictureJoinGraph, studioPictureSegmentGraph, studioReelSampleOf } from "../../src/hosted/studio/l-prod-graphs.ts";
import type { StudioMediaStore, StudioStoredMedia } from "../../src/hosted/studio/media-ports.ts";
import { studioReviewMediaFor } from "../../src/hosted/studio/review-media.ts";
import { buildStudioReviewTimeline } from "../../src/hosted/studio/review-timeline.ts";
import { renderStudioReel, renderStudioReelSegments, requestStudioReelReviewMedia, studioReelPlan, studioReelReviewSource, studioReelSegments, type StudioReelItem, type StudioReelPlan } from "../../src/hosted/studio/reels.ts";
import { loadStudioToolRegistry, studioToolArgvTemplate } from "../../src/hosted/studio/tools.ts";
import { StudioWorkStopped, studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import { f3Policy, interposed, seedF3 } from "./fixtures/produce-production.ts";
import { fixedAgentReadiness } from "./fixtures/readiness-port.ts";

const ADDRESS = { accountId: "reel-account", productionId: "reel-production" };
const digest = (hex: string) => `sha256:${hex.repeat(64)}`;
const PLAN = { artifactId: "production-plan", revision: 1, digest: digest("a") };
const TAKE = { artifactId: "take/SH01/1", revision: 1, digest: digest("b") };
const source = { ...TAKE, bytes: 100, mediaType: "video/mp4" as const, start: 3, duration: 10 };
const item = (id: string, start: number, present: boolean): StudioReelItem => ({
  id, label: id, description: "The room", start, duration: 10, source: present ? { ...source, artifactId: `take/${id}/1` } : null,
});

function plan(): StudioReelPlan {
  const items = [item("SH01", 0, true), item("SH02", 10, false), item("SH03", 20, true)];
  return {
    stage: "takes", title: "A room", fps: 24, frames: 30, width: 320, height: 180, plan: PLAN,
    inputs: [PLAN, TAKE], inputDigest: digest("c"), items, unplaced: [], segments: studioReelSegments(items, 30),
    markers: [{ kind: "line", id: "line1", label: "Line 1", text: "A room.", start: 1, duration: 1 }],
  };
}

function inertStore(): StudioMediaStore {
  return {
    async stat() { throw new Error("unexpected media read"); },
    async readRange() { throw new Error("unexpected media read"); },
    async put() { throw new Error("unexpected media write"); },
    async putLayer() { throw new Error("unexpected media write"); },
    async statLayer() { throw new Error("unexpected media read"); },
    async readRangeLayer() { throw new Error("unexpected media read"); },
    artifactStore() { throw new Error("unexpected media write"); },
  };
}

async function f3Runtime(): Promise<{ rt: StudioRuntime; address: { accountId: string; productionId: string } }> {
  const db = new MemoryStateDatabase();
  const now = () => Date.UTC(2026, 10, 19);
  const seeded = await seedF3(db, { clock: now });
  return {
    address: seeded.address,
    rt: {
      db, clock: now, leaseMs: 30000, maxClockSkewMs: 1000, interpreter: null, isProven: () => false,
      agentReadiness: fixedAgentReadiness(), release: seeded.release,
      media: { store: inertStore(), tool: null, jobs: { async start() { throw new Error("unexpected job"); } }, async notify() { throw new Error("unexpected notification"); } }
    },
  };
}

async function reelWorld(count: number) {
  const db = new MemoryStateDatabase();
  const clock = () => Date.UTC(2026, 10, 19);
  const seeded = await seedF3(db, { clock });
  const address = seeded.address;
  const document = async (artifactId: string, type: ArtifactType, content: Json) => {
    const previous = await readStudioArtifact(db, { ...address, artifactId });
    await writeStudioArtifact(db, {
      ...address, artifactId, type, baseRevision: previous?.revision.revision ?? null, content,
      author: { kind: "person", accountId: "f3-owner" }, origin: "human_edit", summary: `Fixture ${artifactId}`,
    }, { clock });
  };
  const beats = Array.from({ length: Math.max(count, 4) }, (_, index) => ({
    id: `b${index + 1}`, order: index + 1, purpose: `Beat ${index + 1}`,
  }));
  await document("beats", "beats", { schemaVersion: 1, beats });
  await document("script", "script", {
    schemaVersion: 1,
    scenes: [
      { id: "s1", heading: "Scene one", argumentPurpose: "Set the room.", beatIds: ["b1", "b2"] },
      { id: "s2", heading: "Scene two", argumentPurpose: "Move the light.", beatIds: beats.slice(2).map((beat) => beat.id) },
    ],
    lines: Array.from({ length: count }, (_, index) => ({ id: `l${index + 1}`, beatId: `b${index + 1}`, text: `Line ${index + 1}.` })),
  });
  await document("voice-direction", "voice-direction", {
    schemaVersion: 1, lines: Array.from({ length: count }, (_, index) => ({ lineId: `l${index + 1}`, speakerId: "narrator", delivery: "Calm." })),
  });
  await document("cast", "cast", {
    schemaVersion: 1, members: [
      { role: "narrator", id: "narrator", name: "Narrator", voiceId: "narrator-voice-1" },
      { role: "character", id: "speaker", name: "Speaker", visualIdentity: "A person in the room." },
    ]
  });
  const template = (await readStudioArtifact(db, { ...address, artifactId: "shot-contract/SH03" }))?.content;
  if (!template || typeof template !== "object" || Array.isArray(template)) throw new Error("the F3 shot template is missing");
  for (let number = 1; number <= Math.max(count, 4); number++) {
    const id = `SH${String(number).padStart(2, "0")}`;
    const shot: Record<string, Json> = {
      ...template, id, sceneId: number <= 2 ? "s1" : "s2", ordinal: number <= 2 ? number : number - 2,
    };
    if (number <= count) shot.narration = { start: { beatId: `b${number}`, anchor: "start", offsetMs: number === 1 ? 400 : 0 }, end: "programEnd" };
    if (number === 4) shot.performance = {
      source: { kind: "generated" }, characters: { kind: "present", ids: ["speaker"] },
      audio: { mode: "native_joint", sceneIntent: "A person speaks.", dialogue: [{ id: "d1", speakerId: "speaker", text: "Hello.", language: "en" }] },
    };
    await document(`shot-contract/${id}`, "shot-contract", shot);
  }
  const compiled = await recompileStudioPlan(db, address, { clock });
  if (compiled.failures.length) throw new Error(`fixture plan did not compile: ${JSON.stringify(compiled.failures)}`);
  const files = new Map<string, StudioStoredMedia>();
  const payloads = new Map<string, Uint8Array>();
  const own = async (digest: string, mediaType: string, bytes: number) => {
    await db.transaction(async (tx) => {
      const owned = hostedArtifactPath(address.accountId, digest);
      const grant = hostedArtifactProductionGrantPath(address.accountId, digest, address.productionId);
      const [existingOwned, existingGrant] = await Promise.all([tx.get(owned), tx.get(grant)]);
      if (existingOwned === null) tx.create(owned, { digest, mediaType, bytes, verifiedAtMs: clock() });
      if (existingGrant === null) tx.create(grant, { digest, productionId: address.productionId });
    });
  };
  const state = await loadStudioBindingState(db, address, seeded.release);
  for (const id of [...Array.from({ length: count }, (_, index) => `l${index + 1}`), "d1"]) {
    const artifactId = `voice-take/${id}/1`;
    const input = studioArtifactInputDigest(state, artifactId);
    if (!input.ok) throw new Error(`${artifactId}: ${input.reasons.join("; ")}`);
    const mediaType = id === "l2" ? "audio/mpeg" : "audio/wav";
    const fileDigest = studioDigest({ voiceFixture: id });
    const current = await readStudioArtifact(db, { ...address, artifactId });
    await own(fileDigest, mediaType, 4096);
    files.set(fileDigest, { digest: fileDigest, bytes: 4096, mediaType, durationSeconds: 0.5 });
    await writeStudioArtifact(db, {
      ...address, artifactId, type: "voice-take", baseRevision: current?.revision.revision ?? null, content: null,
      digest: fileDigest, inputDigest: input.digest, inputs: [], author: { kind: "system", component: "fixture" },
      origin: "transform", summary: `Voice ${id}`,
    }, { clock });
  }
  const store: StudioMediaStore = {
    async stat(_address, digest) { return files.get(digest) ?? null; },
    async readRange(_address, digest, range) { return payloads.get(digest)?.slice(range.start, range.end + 1) ?? null; },
    async put(_owner, bytes, mediaType) {
      const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
      const stored = { digest, bytes: bytes.byteLength, mediaType, durationSeconds: null };
      files.set(digest, stored);
      payloads.set(digest, bytes);
      return stored;
    },
    async putLayer() { throw new Error("unexpected layer media write"); },
    async statLayer() { throw new Error("unexpected layer media read"); },
    async readRangeLayer() { throw new Error("unexpected layer media read"); },
    staging: {
      async stageSource(_owner, bytes, mediaType) {
        const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
        payloads.set(digest, bytes);
        return { digest, bytes: bytes.byteLength, mediaType, generation: 1 };
      },
      async commitSource() { },
      async remove() { throw new Error("unexpected review staging remove"); },
      async stored() { throw new Error("unexpected review staging read"); },
      async storedMetadata() { throw new Error("unexpected review staging read"); },
      async source() { throw new Error("unexpected review staging read"); },
      async promote() { throw new Error("unexpected review promotion"); },
    },
    artifactStore() { throw new Error("unexpected artifact store"); },
  };
  const jobs: { job: StudioRenderJob; owner: StudioToolOutputOwner }[] = [];
  let onRun: (() => Promise<void>) | null = null;
  const rt: StudioRuntime = {
    db, clock, leaseMs: 30000, maxClockSkewMs: 1000, interpreter: null, isProven: () => false,
    agentReadiness: fixedAgentReadiness(), release: seeded.release,
    media: { store, tool: null, jobs: { async start() { return true; } }, async notify() { } },
    tools: {
      async run(_address, job, owner) {
        jobs.push({ job, owner });
        const registry = loadStudioToolRegistry();
        const command = registry.commandsById[job.command];
        if (!command) throw new Error(`missing command ${job.command}`);
        const template = studioToolArgvTemplate(command, job.inputs.map((input) => input.mediaType));
        const argv = template.map((part) => {
          if (typeof part === "string") return part;
          if (part.param === "input") return `/tmp/reel/${job.inputs[part.file ?? 0]!.name}`;
          if (part.param === "output") return `/tmp/reel/${String(job.params.output)}`;
          return String(job.params[part.param]);
        });
        const output = String(job.params.output);
        const mediaType = output.endsWith(".mp4") ? "video/mp4" : "audio/mp4";
        const fileDigest = studioDigest({ reelFixture: job.jobId });
        await own(fileDigest, mediaType, 128);
        files.set(fileDigest, { digest: fileDigest, bytes: 128, mediaType, durationSeconds: 60 });
        if (onRun) await onRun();
        return {
          schemaVersion: 1, jobId: job.jobId, status: "ok", reason: null,
          outputs: [{ name: output, digest: fileDigest, bytes: 128, mediaType }], values: {},
          tool: { id: command.tool, version: registry.byId[command.tool]!.version! }, argv, wallMs: 1,
        };
      },
    },
  };
  return { db, rt, address, files, payloads, jobs, document, setRunHook: (hook: (() => Promise<void>) | null) => { onRun = hook; } };
}

describe("production reel planning", () => {
  test("puts missing takes in plan-order gaps", async () => {
    const { rt, address } = await f3Runtime();
    const result = await studioReelPlan(rt, address, "takes");
    expect(result.items.map((entry) => entry.id)).toEqual(["SH01", "SH02", "SH03", "SH04"]);
    expect(result.items.every((entry) => entry.source === null)).toBe(true);
    expect(result.items.map((entry) => entry.start)).toEqual([0, 48, 96, 144]);
  });

  test("uses two bounded levels above fifteen clips and retains missing intervals", () => {
    const items = Array.from({ length: 17 }, (_, index) => item(`SH${index + 1}`, index * 10, index !== 1));
    const segments = studioReelSegments(items, 170);
    expect(segments).toHaveLength(2);
    expect(segments.map((segment) => segment.items.filter((entry) => entry.source !== null).length)).toEqual([15, 1]);
    expect(segments[0]?.items[1]?.source).toBeNull();
    expect(segments.map((segment) => segment.duration).reduce((sum, value) => sum + value, 0)).toBe(170);
    expect(studioReelSegments(Array.from({ length: 240 }, (_, index) => item(`SH${index + 1}`, index * 10, true)), 2400)).toHaveLength(16);
    expect(() => studioReelSegments(Array.from({ length: 241 }, (_, index) => item(`SH${index + 1}`, index * 10, true)), 2410)).toThrow("240 media items");
  });

  test("refuses a score whose authored hold breaks lack measured animatic timing", async () => {
    const { rt, address } = await f3Runtime();
    const policy = f3Policy();
    await rt.db.transaction(async (tx) => {
      tx.set(studioPolicyPath(address.accountId, address.productionId, policy.version), {
        ...policy, animaticSound: { ...policy.animaticSound, music: { cueBreaks: ["hold-1"] } },
      });
    });
    await expect(studioReelPlan(rt, address, "score", { animatic: null })).rejects.toThrow("waits for the animatic's timing");
    await expect(studioReelPlan(rt, address, "score", {
      animatic: { animatic: { artifactId: "animatic", revision: 1, digest: digest("a") }, framesByHoldId: {} },
    })).rejects.toThrow("waits for the animatic's timing");
  });

  test("review source validates, carries exact revisions, and generates an OTIO gap", () => {
    const reelPlan = plan();
    const reel = { revision: 2, digest: digest("d"), mediaType: "video/mp4", inputs: reelPlan.inputs, inputDigest: reelPlan.inputDigest };
    const review = studioReelReviewSource(reelPlan, reel, ADDRESS, "shot-review");
    expect(validateReviewSource(review).valid).toBe(true);
    expect(review.itemClips).toBe(true);
    expect(review.tracks[0]?.items.map((entry) => entry.label)).toEqual(["SH01", "SH03"]);
    expect(review.tracks[0]?.items[0]?.source?.revision).toBe(1);
    const timeline = buildStudioReviewTimeline({
      source: review, sourceDigest: digest("e"), frames: 30, rate: 24,
      proxies: [{ key: "DEFAULT_MEDIA", digest: reel.digest, mediaType: "video/mp4", bytes: 100, frames: 30, keyframeInterval: 12 }], windows: []
    });
    expect(timeline.tracks.children[0]?.children.map((entry) => entry.OTIO_SCHEMA)).toEqual(["Clip.2", "Gap.1", "Clip.2"]);
    expect(() => studioReelReviewSource(reelPlan, { ...reel, inputs: [PLAN, { ...TAKE, revision: 2 }] }, ADDRESS, "takes")).toThrow("current media revisions");
    expect(() => studioReelReviewSource(reelPlan, { ...reel, inputDigest: digest("f") }, ADDRESS, "takes")).toThrow("current media revisions");
  });
});

describe("production reel publication", () => {
  test("renders 17 takes in 15 and 2 input jobs, preserving gaps through the picture join", async () => {
    const w = await reelWorld(2);
    const items = Array.from({ length: 17 }, (_, index) => item(`SH${index + 1}`, index * 12 + 3, true));
    const reelPlan: StudioReelPlan = { ...plan(), frames: 208, items, segments: studioReelSegments(items, 208), markers: [] };
    const result = await renderStudioReelSegments(w.rt, w.address, reelPlan, null);
    expect(result.mediaType).toBe("video/mp4");
    expect(w.jobs.map(({ job }) => [job.command, job.inputs.length])).toEqual([
      ["ffmpeg/reel-picture-segment", 15], ["ffmpeg/reel-picture-segment", 2], ["ffmpeg/reel-picture-join", 2],
    ]);
    expect(w.jobs[0]!.job.params.graph).toBe(studioPictureSegmentGraph({
      width: 320, height: 180, fps: 24,
      clips: Array.from({ length: 15 }, (_, index) => ({ start: 3, frames: 10, before: index === 0 ? 3 : 0, after: 2 })),
    }));
    expect(w.jobs[1]!.job.params.graph).toBe(studioPictureSegmentGraph({
      width: 320, height: 180, fps: 24,
      clips: [{ start: 3, frames: 10, before: 0, after: 2 }, { start: 3, frames: 10, before: 0, after: 3 }],
    }));
    expect(w.jobs[2]!.job.params.graph).toBe(studioPictureJoinGraph([183, 25]));
    expect(w.jobs[0]!.job.inputs.map((input) => input.name)).toEqual(Array.from({ length: 15 }, (_, index) => `take-${index}.mp4`));
    expect(w.jobs[1]!.job.inputs.map((input) => input.name)).toEqual(["take-0.mp4", "take-1.mp4"]);
    expect(w.jobs[2]!.job.inputs.map((input) => input.name)).toEqual(["segment-0.mp4", "segment-1.mp4"]);
  });

  test("renders 17 sourced clips in two segments and joins them, then returns the current revision", async () => {
    const w = await reelWorld(17);
    const plan = await studioReelPlan(w.rt, w.address, "voice");
    const made = await renderStudioReel(w.rt, w.address, "voice", null);
    expect(made.kind).toBe("made");
    expect(made.unplaced).toEqual([{ id: "d1", reason: "dialogue has no authored timing" }]);
    expect(w.jobs.map(({ job }) => [job.command, job.inputs.length])).toEqual([
      ["ffmpeg/reel-audio-segment", 15], ["ffmpeg/reel-audio-segment", 2], ["ffmpeg/reel-audio-join", 2],
    ]);
    expect(w.jobs.every(({ owner }) => owner.unitId === "reel/voice" && /^reel_[a-f0-9]{32}$/.test(owner.operation))).toBe(true);
    expect(new Set(w.jobs.map(({ owner }) => owner.operation)).size).toBe(1);
    expect(w.jobs[0]!.job.inputs.slice(0, 2).map((input) => input.mediaType)).toEqual(["audio/wav", "audio/mpeg"]);
    expect(w.jobs[0]!.job.params.graph).toBe(studioAudioSegmentGraph({
      samples: 1_440_000,
      clips: Array.from({ length: 15 }, (_, index) => ({
        startSample: 0, endSample: 24_000, delaySamples: index === 0 ? 20_000 : index * 96_000,
      })),
    }));
    expect(w.jobs[1]!.job.params.graph).toBe(studioAudioSegmentGraph({
      samples: 192_000,
      clips: [{ startSample: 0, endSample: 24_000, delaySamples: 0 }, { startSample: 0, endSample: 24_000, delaySamples: 96_000 }],
    }));
    expect(w.jobs[2]!.job.params.graph).toBe(studioAudioJoinGraph([1_440_000, 192_000]));
    expect(w.jobs[2]!.job.inputs.map((input) => input.name)).toEqual(["segment-0.m4a", "segment-1.m4a"]);
    const written = await readStudioArtifact(w.db, { ...w.address, artifactId: "reel/voice" });
    expect(written?.revision).toMatchObject({
      revision: 1, digest: made.digest, inputs: plan.inputs, inputDigest: plan.inputDigest, origin: "transform",
      author: { kind: "system", component: "studio-reel" },
    });
    expect(plan.inputs).toHaveLength(18);
    expect(plan.inputs.some((input) => input.artifactId === "voice-take/d1/1")).toBe(false);
    const again = await renderStudioReel(w.rt, w.address, "voice", null);
    expect(again).toEqual({ ...made, kind: "current" });
    expect(w.jobs).toHaveLength(3);

    const requested = await requestStudioReelReviewMedia(w.rt, w.address, "voice", null);
    const review = await studioReviewMediaFor(w.db, w.address, "voice", made.revision);
    expect(review?.record).toMatchObject({ id: requested.id, stageId: "voice", version: made.revision });
    const bytes = w.payloads.get(review!.record.sourceDigest);
    expect(bytes).toBeDefined();
    const reviewSource = JSON.parse(Buffer.from(bytes!).toString("utf8"));
    expect(reviewSource.itemClips).toBe(true);
    expect(reviewSource.tracks[0].items).toHaveLength(17);
    expect(reviewSource.tracks[0].items.map((entry: { source: { artifactId: string; revision: number; digest: string } }) =>
      ({ artifactId: entry.source.artifactId, revision: entry.source.revision, digest: entry.source.digest })))
      .toEqual(plan.items.filter((entry) => entry.source !== null).map((entry) => ({
        artifactId: entry.source!.artifactId, revision: entry.source!.revision, digest: entry.source!.digest,
      })));
  });

  test("preserves mixed audio types and exposes untimed dialogue without placing it", async () => {
    const w = await reelWorld(2);
    const plan = await studioReelPlan(w.rt, w.address, "voice");
    expect(plan.unplaced).toEqual([{ id: "d1", reason: "dialogue has no authored timing" }]);
    expect(plan.items.some((entry) => entry.id === "d1")).toBe(false);
    const made = await renderStudioReel(w.rt, w.address, "voice", null);
    expect(made.unplaced).toEqual(plan.unplaced);
    expect(w.jobs).toHaveLength(1);
    expect(w.jobs[0]!.job.inputs.map((input) => input.mediaType)).toEqual(["audio/wav", "audio/mpeg"]);
    expect(w.jobs[0]!.job.params.graph).toBe(studioAudioSegmentGraph({
      samples: studioReelSampleOf(192, 24),
      clips: [{ startSample: 0, endSample: 24_000, delaySamples: 20_000 }, { startSample: 0, endSample: 24_000, delaySamples: 96_000 }],
    }));
  });

  test("a same-digest source revision still changes reel lineage", async () => {
    const w = await reelWorld(2);
    const original = await renderStudioReel(w.rt, w.address, "voice", null);
    const oldPlan = await studioReelPlan(w.rt, w.address, "voice");
    const source = await readStudioArtifact(w.db, { ...w.address, artifactId: "voice-take/l1/1" });
    if (!source?.revision.inputDigest) throw new Error("fixture voice source is missing");
    await writeStudioArtifact(w.db, {
      ...w.address, artifactId: source.revision.artifactId, type: "voice-take", baseRevision: source.revision.revision,
      content: null, digest: source.revision.digest, inputs: [], inputDigest: source.revision.inputDigest,
      author: { kind: "system", component: "fixture" }, origin: "transform", summary: "Same bytes, new source revision",
    }, { clock: w.rt.clock! });
    const nextPlan = await studioReelPlan(w.rt, w.address, "voice");
    expect(nextPlan.inputDigest).toBe(oldPlan.inputDigest);
    expect(nextPlan.inputs.find((input) => input.artifactId === source.revision.artifactId)?.revision).toBe(source.revision.revision + 1);
    const next = await renderStudioReel(w.rt, w.address, "voice", null);
    expect(next.kind).toBe("made");
    expect(next.revision).toBe(original.revision + 1);
    expect(w.jobs).toHaveLength(2);
  });

  test("refuses an empty reel before sending a render job", async () => {
    const { rt, address } = await f3Runtime();
    await expect(renderStudioReel(rt, address, "takes", null)).rejects.toThrow("the stage has nothing to show yet");
    expect(await readStudioArtifact(rt.db, { ...address, artifactId: "reel/takes" })).toBeNull();
  });

  test("does not publish if an artifact changes during rendering", async () => {
    const w = await reelWorld(2);
    w.setRunHook(async () => {
      w.setRunHook(null);
      const beats = await readStudioArtifact(w.db, { ...w.address, artifactId: "beats" });
      if (!beats?.content) throw new Error("fixture beats are missing");
      await w.document("beats", "beats", beats.content);
    });
    await expect(renderStudioReel(w.rt, w.address, "voice", null)).rejects.toThrow("artifacts or reviews moved");
    expect(await readStudioArtifact(w.db, { ...w.address, artifactId: "reel/voice" })).toBeNull();
  });

  test("does not publish if the review head changes during rendering", async () => {
    const w = await reelWorld(2);
    w.setRunHook(async () => {
      w.setRunHook(null);
      await w.db.transaction(async (tx) => {
        const path = studioReviewHeadPath(w.address.accountId, w.address.productionId);
        const previous = await tx.get<{ sequence: number }>(path);
        tx.set(path, { ...(previous ?? {}), sequence: (previous?.sequence ?? 0) + 1 });
      });
    });
    await expect(renderStudioReel(w.rt, w.address, "voice", null)).rejects.toThrow("artifacts or reviews moved");
    expect(await readStudioArtifact(w.db, { ...w.address, artifactId: "reel/voice" })).toBeNull();
  });

  test("does not queue review media when the review fence moves inside its transaction", async () => {
    const w = await reelWorld(2);
    const made = await renderStudioReel(w.rt, w.address, "voice", null);
    const interpose = interposed(w.db);
    interpose.arm(async () => {
      await w.db.transaction(async (tx) => {
        const path = studioReviewHeadPath(w.address.accountId, w.address.productionId);
        const previous = await tx.get<{ sequence: number }>(path);
        tx.set(path, { ...(previous ?? {}), sequence: (previous?.sequence ?? 0) + 1 });
      });
    });
    await expect(requestStudioReelReviewMedia({ ...w.rt, db: interpose.db }, w.address, "voice", null)).rejects.toThrow("reel or its inputs moved");
    expect(await studioReviewMediaFor(w.db, w.address, "voice", made.revision)).toBeNull();
  });

  test("does not queue review media if the reel pointer moves without an index change", async () => {
    const w = await reelWorld(2);
    const made = await renderStudioReel(w.rt, w.address, "voice", null);
    const current = await readStudioArtifact(w.db, { ...w.address, artifactId: "reel/voice" });
    if (!current) throw new Error("fixture reel is missing");
    const interpose = interposed(w.db);
    interpose.arm(async () => {
      await w.db.transaction(async (tx) => {
        tx.set(studioArtifactPointerPath(w.address.accountId, w.address.productionId, "reel/voice"), {
          ...current.pointer, digest: studioDigest({ moved: true }),
        });
      });
    });
    await expect(requestStudioReelReviewMedia({ ...w.rt, db: interpose.db }, w.address, "voice", null)).rejects.toThrow("reel or its inputs moved");
    expect(await studioReviewMediaFor(w.db, w.address, "voice", made.revision)).toBeNull();
  });
});

describe("WS4 reel publication under a hold", () => {
  async function pause(db: MemoryStateDatabase, address: { accountId: string; productionId: string }): Promise<void> {
    await db.transaction(async (tx) => {
      tx.create(studioResumeHoldPath(address), {
        format: "studio-resume-hold-v1", holdId: randomUUID(), archivedAt: "2026-11-21T10:00:00.000Z",
        archivedBy: { kind: "person", accountId: address.accountId }, source: { kind: "pause_act", id: "1795176000000-pause-0123456789abcdef0123456789abcdef" }, state: "held",
      });
    });
  }

  test("a pause between the render and the publish publishes no reel", async () => {
    const w = await reelWorld(2);
    w.setRunHook(() => pause(w.db, w.address));
    await expect(renderStudioReel(w.rt, w.address, "voice", null)).rejects.toBeInstanceOf(StudioWorkStopped);
    expect(await readStudioArtifact(w.db, { ...w.address, artifactId: "reel/voice" })).toBeNull();
  });

  test("a paused production starts no reel render and queues no review copy", async () => {
    const w = await reelWorld(2);
    await pause(w.db, w.address);
    const payloads = w.payloads.size;
    await expect(renderStudioReel(w.rt, w.address, "voice", null)).rejects.toBeInstanceOf(StudioWorkStopped);
    await expect(requestStudioReelReviewMedia(w.rt, w.address, "voice", null)).rejects.toBeInstanceOf(StudioWorkStopped);
    expect(w.jobs).toHaveLength(0);
    expect(w.payloads.size).toBe(payloads);
    expect(await readStudioArtifact(w.db, { ...w.address, artifactId: "reel/voice" })).toBeNull();
  });
});
