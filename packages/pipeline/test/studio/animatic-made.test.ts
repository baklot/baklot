import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flatTake, toneWav } from "../../../assembly/test/program-fixtures.ts";
import { localProgramRunner } from "../../../bridge/src/program-client.ts";
import { MemoryGcsStorageDriver } from "../../../core/src/gcs-driver.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { buildStudioAnimatic, studioAnimaticReviewSource, type StudioAnimaticFile, type StudioAnimaticSources } from "../../src/hosted/studio/animatic.ts";
import { recordStudioAnimatic, type StudioAnimaticMakeRuntime } from "../../src/hosted/studio/animatic-make.ts";
import { readStudioAgentReviewSource } from "../../src/hosted/studio/agent-review-source.ts";
import { loadStudioArtifacts, readStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { studioDigest, type StudioEditorialRuntime } from "../../src/hosted/studio/contract.ts";
import { loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import { editorialRenderFor, requestEditorialRender } from "../../src/hosted/studio/editorial/renders.ts";
import { finishEditorialRender } from "./fixtures/finish-render.ts";
import { STUDIO_INSTRUMENTS } from "../../src/hosted/studio/instruments/index.ts";
import type { StudioMediaRuntime } from "../../src/hosted/studio/media-ports.ts";
import { createStudioMediaStore } from "../../src/hosted/studio/media-store.ts";
import { studioProductionVoiceLines } from "../../src/hosted/studio/production-audio.ts";
import { studioReviewMediaFor } from "../../src/hosted/studio/review-media.ts";
import { hostedProductionPath } from "../../src/hosted/production-state.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { STUDIO_STAGE_MODULES } from "../../src/hosted/studio/stages/index.ts";
import type { StudioStageContext } from "../../src/hosted/studio/stages/generic.ts";
import { F3_ACCOUNT_ID, F3_PRODUCTION_ID, seedF3 } from "./fixtures/produce-production.ts";
import { fixedAgentReadiness } from "./fixtures/readiness-port.ts";

const ADDRESS = { accountId: F3_ACCOUNT_ID, productionId: F3_PRODUCTION_ID };
const NOW = Date.UTC(2026, 10, 25, 9, 0, 0);
const clock = () => NOW;
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface World {
  readonly db: MemoryStateDatabase;
  readonly rt: StudioAnimaticMakeRuntime;
  readonly editorial: StudioEditorialRuntime;
  readonly reviewStarts: string[];
}

/** F3 with a real media store, the real local renderer and a review service that records what it is asked to make. */
async function world(): Promise<World> {
  const db = new MemoryStateDatabase();
  const { release } = await seedF3(db, { clock });
  const cacheDir = mkdtempSync(join(tmpdir(), "animatic-made-store-"));
  dirs.push(cacheDir);
  const store = createStudioMediaStore({ db, bucket: "animatic-made-test", driver: new MemoryGcsStorageDriver(), cacheDir, probe: async () => ({ durationSeconds: 1 }) });
  const reviewStarts: string[] = [];
  const media: StudioMediaRuntime = {
    store, tool: null,
    jobs: { async start(target) { reviewStarts.push(target.id); return true; } },
    async notify() {},
  };
  const editorial: StudioEditorialRuntime = { worker: localProgramRunner(), jobs: { async start() { return true; } } };
  const rt: StudioAnimaticMakeRuntime = {
    db, clock, release, leaseMs: 60000, maxClockSkewMs: 1000, isProven: () => false, agentReadiness: fixedAgentReadiness(), interpreter: null, media, editorial,
  };
  return { db, rt, editorial, reviewStarts };
}

const OWNER = { ...ADDRESS, unitId: "animatic-fixture", operation: "fixture" };

async function stored(w: World, path: string, mediaType: string): Promise<StudioAnimaticFile> {
  const media = await w.rt.media.store.put(OWNER, readFileSync(path), mediaType);
  return { digest: media.digest, bytes: media.bytes, mediaType: media.mediaType };
}

/** The animatic's sources, read from the production's own plan: a clip for each of its shots, audio for each of its lines. */
async function sourcesOf(w: World): Promise<{ readonly sources: StudioAnimaticSources; readonly plan: { readonly revision: number; readonly digest: string; readonly fps: number } }> {
  const state = await loadStudioBindingState(w.db, ADDRESS, w.rt.release!);
  if (!state.plan.ok) throw new Error("F3 has no plan");
  const plan = state.plan.plan;
  const revision = state.artifacts.get("production-plan")!.revision;
  const dir = mkdtempSync(join(tmpdir(), "animatic-made-media-"));
  dirs.push(dir);
  const frames = plan.shots.reduce((sum, shot) => sum + shot.targetFrames, 0);
  const shots = [];
  for (const [index, shot] of plan.shots.entries()) {
    const path = join(dir, `${shot.id}.mp4`);
    flatTake(path, Math.ceil(shot.targetFrames / plan.fps) + 1, 40 + index * 40);
    shots.push({ shotId: shot.id, frames: shot.targetFrames, clip: await stored(w, path, "video/mp4") });
  }
  const lines = [];
  for (const line of studioProductionVoiceLines(plan)) {
    const path = join(dir, `${line.id}.wav`);
    toneWav(path, 2, 440, -20);
    lines.push({ lineId: line.id, startFrame: line.startFrame ?? 0, frames: Math.min(60, frames), audio: await stored(w, path, "audio/wav"), speakerId: line.speakerId, text: line.text });
  }
  const scorePath = join(dir, "score.wav");
  toneWav(scorePath, Math.ceil(frames / plan.fps) + 1, 220, -20);
  return {
    plan: { revision, digest: state.plan.digest, fps: plan.fps },
    sources: { productionId: ADDRESS.productionId, plan: { revision, digest: state.plan.digest, fps: plan.fps, width: 320, height: 180 }, shots, lines, score: await stored(w, scorePath, "audio/wav") },
  };
}

async function rendered(w: World, sources: StudioAnimaticSources, version: number) {
  const build = buildStudioAnimatic(sources);
  const requested = await requestEditorialRender({ db: w.db, clock, media: w.rt.media, editorial: w.editorial }, ADDRESS, {
    kind: "cut", subject: { stageId: "animatic", version, candidateId: null }, plan: build.program, inputs: [], writes: null, timeline: null,
  });
  const run = await finishEditorialRender({ db: w.db, clock, media: w.rt.media, editorial: { worker: localProgramRunner() } }, ADDRESS, requested.renderId, "animatic-made-test");
  return { build, requested, run };
}

describe("a recorded animatic", () => {
  test("is the render's timeline and measurement as a revision, read by the gate from the production's own state", async () => {
    const w = await world();
    const { sources, plan } = await sourcesOf(w);
    const before = await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "animatic" });
    const version = (before?.pointer.revision ?? 0) + 1;
    const { build, requested, run } = await rendered(w, sources, version);
    expect(run.disposition).toBe("finished");
    expect(run.record?.outcome?.detail).toBe("");
    expect((await editorialRenderFor(w.db, ADDRESS, "animatic", version))?.renderId).toBe(requested.renderId);

    const planRef = { artifactId: "production-plan", revision: plan.revision, digest: plan.digest };
    const recorded = await recordStudioAnimatic(w.rt, ADDRESS, { build, plan, renderId: requested.renderId, inputs: [planRef] });
    if (recorded.kind !== "recorded") throw new Error("the animatic was not recorded");
    expect(recorded.revision).toMatchObject({ artifactId: "animatic", type: "animatic", revision: version, digest: build.timeline.digest, author: { kind: "system", component: "studio.animatic" } });
    expect(recorded.review.started).toBe(true);
    expect(w.reviewStarts).toHaveLength(1);
    expect((await studioReviewMediaFor(w.db, ADDRESS, "animatic", version))?.record).toMatchObject({ stageId: "animatic", version });

    const snapshot = (await loadStudioArtifacts(w.db, ADDRESS)).find((item) => item.artifactId === "animatic");
    expect(snapshot?.animatic?.measurement).toMatchObject({ bundleDigest: build.timeline.digest, frames: build.frames, endGapFrames: 0 });
    expect(snapshot?.animatic?.render.renderId).toBe(requested.renderId);

    const state = await loadStudioBindingState(w.db, ADDRESS, w.rt.release!);
    for (const id of ["animatic-render-otio", "animatic-currency"] as const) {
      const entry = STUDIO_INSTRUMENTS()[id]!;
      if (entry.kind === "media") throw new Error(`${id} is a document instrument`);
      const verdict = entry.run(state, { isProven: () => false });
      expect([id, verdict.result, verdict.checks.filter((item) => item.result !== "pass").map((item) => item.check)]).toEqual([id, "pass", []]);
    }
  }, 240_000);

  test("is refused when the render is of another plan, and is not written when the production plan has moved", async () => {
    const w = await world();
    const { sources, plan } = await sourcesOf(w);
    const version = ((await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "animatic" }))?.pointer.revision ?? 0) + 1;
    const { build, requested } = await rendered(w, sources, version);
    const other = buildStudioAnimatic({ ...sources, lines: [] });
    await expect(recordStudioAnimatic(w.rt, ADDRESS, { build: other, plan, renderId: requested.renderId, inputs: [] })).rejects.toMatchObject({ code: "invalid_sources" });
    const moved = await recordStudioAnimatic(w.rt, ADDRESS, { build, plan: { ...plan, digest: studioDigest("a plan that moved") }, renderId: requested.renderId, inputs: [] });
    expect(moved).toEqual({ kind: "stale" });
    expect((await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "animatic" }))?.pointer.revision).toBe(version - 1);
    expect(w.reviewStarts).toEqual([]);
  }, 240_000);

  test("is refused as stale, writing nothing, when an input the render ran on is no longer the current revision, and when the item it belongs to does not stand", async () => {
    const w = await world();
    const { sources, plan } = await sourcesOf(w);
    const version = ((await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "animatic" }))?.pointer.revision ?? 0) + 1;
    const { build, requested } = await rendered(w, sources, version);
    const planRef = { artifactId: "production-plan", revision: plan.revision, digest: plan.digest };
    // The render ran on an earlier revision of an input: the production names another now.
    expect(await recordStudioAnimatic(w.rt, ADDRESS, { build, plan, renderId: requested.renderId, inputs: [{ ...planRef, digest: studioDigest("an earlier plan") }] })).toEqual({ kind: "stale" });
    expect(await recordStudioAnimatic(w.rt, ADDRESS, { build, plan, renderId: requested.renderId, inputs: [{ ...planRef, revision: plan.revision + 1 }] })).toEqual({ kind: "stale" });
    // The input digest the sources were read under has moved.
    expect(await recordStudioAnimatic(w.rt, ADDRESS, { build, plan, renderId: requested.renderId, inputs: [planRef], inputDigest: studioDigest("sources that moved") })).toEqual({ kind: "stale" });
    // No item stands under that id: the render was recorded, or dropped, by another.
    expect(await recordStudioAnimatic(w.rt, ADDRESS, { build, plan, renderId: requested.renderId, inputs: [planRef], work: { workId: "0".repeat(32) } })).toEqual({ kind: "settled" });
    expect((await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "animatic" }))?.pointer.revision ?? 0).toBe(version - 1);
    expect(w.reviewStarts).toEqual([]);
    // With the inputs the render ran on, and no item to settle, it records.
    expect(await recordStudioAnimatic(w.rt, ADDRESS, { build, plan, renderId: requested.renderId, inputs: [planRef] })).toMatchObject({ kind: "recorded" });
  }, 240_000);

  test("the animatic and screening stages show its player, and its copy was asked for the source its evidence names", async () => {
    const w = await world();
    const { sources, plan } = await sourcesOf(w);
    const version = ((await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "animatic" }))?.pointer.revision ?? 0) + 1;
    const { build, requested } = await rendered(w, sources, version);
    const recorded = await recordStudioAnimatic(w.rt, ADDRESS, { build, plan, renderId: requested.renderId, inputs: [] });
    if (recorded.kind !== "recorded") throw new Error("the animatic was not recorded");

    const animatic = STUDIO_STAGE_MODULES.animatic;
    const read = await studioReviewMediaFor(w.db, ADDRESS, "animatic", version);
    const evidence = (await loadStudioArtifacts(w.db, ADDRESS)).find((item) => item.artifactId === "animatic")!.animatic!;
    expect(studioDigest(studioAnimaticReviewSource(evidence, { productionId: ADDRESS.productionId, version }))).toBe(read!.record.sourceDigest);

    // The stage's own hook builds that same source from state alone (a pinned note, the stage view and the state-only agent read all use it).
    const touched: string[] = [];
    const noMedia = { ...w.rt, media: { ...w.rt.media, store: new Proxy(w.rt.media.store, { get(target, property, receiver) { touched.push(String(property)); return Reflect.get(target, property, receiver); } }) } };
    const hooked = await animatic.reviewSource!(noMedia, ADDRESS, version, "animatic");
    expect(hooked === null ? null : studioDigest(hooked)).toBe(read!.record.sourceDigest);
    expect(await animatic.reviewSource!(noMedia, ADDRESS, version + 1, "animatic")).toBeNull();
    expect(await animatic.reviewSource!(noMedia, ADDRESS, version, "brief")).toBeNull();
    const primaryRevision = (await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "animatic" }))!.revision;
    expect(await readStudioAgentReviewSource(noMedia, ADDRESS, {
      stageId: "animatic", subject: { kind: "revision", artifactId: "animatic", revision: version, digest: primaryRevision.digest }, version: null,
    }, "state")).toEqual({ kind: "waiting" });
    expect(touched).toEqual([]);

    const state = await loadStudioBindingState(w.db, ADDRESS, w.rt.release!);
    const primary = (await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "animatic" }))!;
    const context = (definition: StudioStageContext["definition"]): StudioStageContext => ({
      rt: w.rt, address: ADDRESS, person: { kind: "person", accountId: F3_ACCOUNT_ID }, reads: { release: w.rt.release!, agentGrants: [] },
      timeZone: "UTC",
      definition, artifacts: [primary], primary, binding: state, placement: null, effective: null,
      madeBy: { maker: { kind: "system", label: "studio.animatic" }, at: primary.revision.createdAt },
    });
    const registry = loadStudioStageRegistry().byId;
    expect(await animatic.made(context(registry.animatic))).toMatchObject({ kind: "player", player: { stageId: "animatic", focus: "picture", current: version, state: "preparing" } });

    const statePath = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${read!.record.id}/state/current`;
    await w.db.transaction(async (tx) => {
      tx.set(statePath, {
        schemaVersion: 1, state: "finished", attempt: 1, runner: null, leaseUntil: null, updatedAt: new Date(NOW).toISOString(), failure: null,
        outputs: {
          rate: 30, frames: build.frames, timeline: { digest: studioDigest("review timeline"), bytes: 100 },
          proxies: [{ key: "DEFAULT_MEDIA", digest: studioDigest("review copy"), mediaType: "video/mp4", bytes: 100, frames: build.frames, width: 320, height: 180, audio: true, keyframeInterval: 15, bFrames: 0, moovFirst: true }],
          windows: [], tool: { name: "ffmpeg", version: "fixture" }, preview: null, strip: null,
        },
      });
    });
    expect(await animatic.made(context(registry.animatic))).toMatchObject({ kind: "player", player: { focus: "picture", current: version, state: "ready" } });
    expect(await STUDIO_STAGE_MODULES.screening.made(context(registry.screening))).toMatchObject({ kind: "player", player: { stageId: "animatic", focus: "screening", current: version, state: "ready" } });
  }, 240_000);
});
