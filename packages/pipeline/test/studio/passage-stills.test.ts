import { describe, expect, test } from "bun:test";
import { StateConflict } from "../../src/hosted/production-state.ts";
import type { StudioRenderJob, StudioRenderOutcome, StudioToolPort } from "../../src/hosted/studio/agent-ports.ts";
import { readStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { extractStudioPassageStill, STUDIO_PASSAGE_STILL_WAITS, type StudioPassageStillMade } from "../../src/hosted/studio/joins/passage-stills.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { advanceStudioProduction } from "../../src/hosted/studio/production-work.ts";
import { PASSAGE_CLIP } from "../../../bridge/test/fixtures/passage-clip.ts";
import { BRIDGE_ID, driveJoinsToPassage, joinsWorld } from "./fixtures/joins-world.ts";
import { ADDRESS } from "./fixtures/produce-flow.ts";
import { studioArtifactPointerPath } from "../../src/hosted/studio/contract.ts";
import { acceptStage, DEPS, makeAll, WORK, type World } from "./fixtures/l-prod-world.ts";

/**
 * L-IJ 3.3, the stitched still: segment k starts on the last frame of segment k-1's accepted take. The worker's declared command cuts it
 * (real ffmpeg, over a lavfi clip, through the worker's own executor); these tests drive what the studio does around that cut and attack
 * each thing it must refuse: a shot that is no later segment, a take not accepted yet, a tool that is absent, a still of another size,
 * a cut that comes back empty, and a production that moves while the frame is cut.
 */
/** The driver runs to SH03's accepted take, and the cut of SH04's still is the one thing left undone. */
async function buildHeldWorld(): Promise<World> {
  const world = await joinsWorld();
  await driveJoinsToPassage(world, undefined, async () => { throw new StateConflict("the cut is left for the test"); });
  return world;
}

/** The tests that refuse share one such world, which they leave as they found it. The test that cuts builds its own. */
let shared: Promise<World> | undefined;
const HELD_AT_SH04 = (): Promise<World> => (shared ??= buildHeldWorld());

interface Spy { readonly rt: StudioRuntime; readonly jobs: StudioRenderJob[] }

/** The world's runtime with its tool port watched, and answers a test may replace (a replacement returns the outcome for the job, or null to let the worker run). */
function spied(world: World, replace: (job: StudioRenderJob, real: () => Promise<StudioRenderOutcome>) => Promise<StudioRenderOutcome | null> = async () => null): Spy {
  const inner = world.rt.tools!;
  const jobs: StudioRenderJob[] = [];
  const tools: StudioToolPort = {
    async run(address, job, owner, epoch, guard) {
      jobs.push(job);
      const real = () => inner.run(address, job, owner, epoch, guard);
      return (await replace(job, real)) ?? real();
    },
  };
  return { rt: { ...world.rt, tools }, jobs };
}

const artifactIds = async (world: World, shotId: string): Promise<string[]> => {
  const found: string[] = [];
  for (let n = 1; n < 8; n++) {
    if (await readStudioArtifact(world.db, { ...ADDRESS, artifactId: `shot-still/${shotId}/${n}` }) !== null) found.push(`shot-still/${shotId}/${n}`);
  }
  return found;
};

describe("cutting the still of a stitched segment from the previous accepted take", () => {
  test("probes the take, cuts its last frame, probes the still, and writes the studio's own revision; cutting again writes nothing", async () => {
    const world = await buildHeldWorld();
    expect(await artifactIds(world, "SH04")).toEqual([]);
    const spy = spied(world);
    const made = await extractStudioPassageStill(spy.rt, ADDRESS, "SH04");
    if (made.kind !== "made") throw new Error(`the still was ${made.kind}`);
    expect(made.artifactId).toBe("shot-still/SH04/1");
    expect(spy.jobs.map((job) => job.command)).toEqual(["ffprobe/review-count", "ffmpeg/passage-still", "ffprobe/streams"]);
    expect(spy.jobs[1]!.params).toEqual({ input: "take.mp4", frame: `select=eq(n\\,${PASSAGE_CLIP.frames - 1})`, output: "passage-still.png" });
    expect(spy.jobs.every((job) => job.inputs.length === 1 && job.deadlineMs === 600000)).toBe(true);
    const stored = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: made.artifactId });
    expect(stored?.revision).toMatchObject({ type: "shot-still", origin: "transform", author: { kind: "system", component: "studio.passage-still" }, digest: made.digest });
    expect(stored?.revision.inputs).toEqual([made.take]);
    const again = await extractStudioPassageStill(spy.rt, ADDRESS, "SH04");
    expect(again).toEqual({ kind: "current", artifactId: made.artifactId, take: made.take });
    expect(spy.jobs).toHaveLength(3);
    expect(await artifactIds(world, "SH04")).toEqual([made.artifactId]);
  });

  test("refuses a shot that is no later segment of a stitched passage, and writes nothing", async () => {
    const world = await HELD_AT_SH04();
    const spy = spied(world);
    for (const shotId of ["SH01", "SH02", "SH03", "SH99"]) {
      await expect(extractStudioPassageStill(spy.rt, ADDRESS, shotId)).rejects.toThrow(`${shotId} is not a later segment of a stitched passage.`);
    }
    expect(spy.jobs).toEqual([]);
    expect((await artifactIds(world, "SH03")).length).toBeGreaterThan(0);
    expect(await artifactIds(world, "SH04")).toEqual([]);
  });

  test("waits, with the line, while the segment before it has no accepted take", async () => {
    const world = await joinsWorld();
    const spy = spied(world);
    await expect(extractStudioPassageStill(spy.rt, ADDRESS, "SH04")).rejects.toThrow(STUDIO_PASSAGE_STILL_WAITS);
    expect(spy.jobs).toEqual([]);
    // The driver says the same line and makes nothing for SH04: it neither cuts nor generates a still before SH03's take is accepted.
    await acceptStage(world.db, "references");
    await acceptStage(world.db, "shot-plan");
    await makeAll(world, DEPS);
    const stepped = await advanceStudioProduction(spy.rt, ADDRESS, WORK, DEPS);
    expect(stepped.held).toContainEqual({ unit: "shot/SH04", reason: "not_started", detail: STUDIO_PASSAGE_STILL_WAITS });
    expect(spy.jobs).toEqual([]);
    expect(await artifactIds(world, "SH04")).toEqual([]);
    expect(JSON.stringify([...world.runtime.routed.stills.fal.requests, ...world.runtime.routed.stills.atlas.requests])).not.toContain("SH04");
  });

  test("is unavailable without the tool port or the media store, and the driver then neither cuts nor generates the still", async () => {
    const world = await HELD_AT_SH04();
    const { tools: _tools, ...withoutTools } = world.rt;
    const { media: _media, ...withoutMedia } = world.rt;
    for (const rt of [withoutTools, withoutMedia]) {
      await expect(extractStudioPassageStill(rt, ADDRESS, "SH04")).rejects.toThrow("The passage still tool is unavailable.");
      const stepped = await advanceStudioProduction(rt, ADDRESS, WORK, DEPS);
      expect(stepped.held).toContainEqual({ unit: "shot/SH04", reason: "not_started", detail: "The passage still tool is unavailable." });
      expect(stepped.enqueued).toEqual([]);
    }
    expect(await artifactIds(world, "SH04")).toEqual([]);
  });

  test("refuses a still of another size than the take, a cut that made nothing, and one that made another kind of file", async () => {
    const world = await HELD_AT_SH04();
    const small = spied(world, async (job, real) => {
      if (job.command !== "ffprobe/streams" || job.inputs[0]!.mediaType !== "image/png") return null;
      return { ...(await real()), values: { streams: [{ codec_type: "video", width: 1, height: 1 }] } };
    });
    await expect(extractStudioPassageStill(small.rt, ADDRESS, "SH04")).rejects.toThrow("The still the tool made is not the take's size.");
    const nothing = spied(world, async (job, real) => job.command === "ffmpeg/passage-still" ? { ...(await real()), outputs: [] } : null);
    await expect(extractStudioPassageStill(nothing.rt, ADDRESS, "SH04")).rejects.toThrow();
    const video = spied(world, async (job, real) => {
      if (job.command !== "ffmpeg/passage-still") return null;
      const outcome = await real();
      return { ...outcome, outputs: outcome.outputs.map((output) => ({ ...output, mediaType: "video/mp4" })) };
    });
    await expect(extractStudioPassageStill(video.rt, ADDRESS, "SH04")).rejects.toThrow();
    expect(await artifactIds(world, "SH04")).toEqual([]);
  });

  test("refuses a take with no measurable picture", async () => {
    const world = await HELD_AT_SH04();
    const blind = spied(world, async (job, real) => job.command === "ffprobe/review-count" ? { ...(await real()), values: { streams: [] } } : null);
    await expect(extractStudioPassageStill(blind.rt, ADDRESS, "SH04")).rejects.toThrow("has no measurable picture");
    expect(blind.jobs.map((job) => job.command)).toEqual(["ffprobe/review-count"]);
    expect(await artifactIds(world, "SH04")).toEqual([]);
  });

  test("the driver holds a still it already cut from this take, asks nothing of the tool, and writes nothing", async () => {
    const world = await HELD_AT_SH04();
    const stepped = await advanceStudioProduction(world.rt, ADDRESS, WORK, {
      ...DEPS, passageStill: async (_rt, _address, shotId) => ({ kind: "current", artifactId: `shot-still/${shotId}/1`, take: { artifactId: "take/SH03/1", revision: 1, digest: `sha256:${"a".repeat(64)}` } }),
    });
    expect(stepped.opened.some((item) => item.startsWith("passage-still:"))).toBe(false);
    expect(stepped.held).toContainEqual({ unit: "shot/SH04", reason: "decision_required", detail: "SH04 starts on the last frame of the accepted take of SH03. Change that take to change this still." });
    expect(stepped.enqueued).toEqual([]);
  });

  // Last of the tests that share the held world: it is the one that leaves a still in it.
  test("writes nothing when the production moves while the frame is cut, and the still that landed first stands", async () => {
    const world = await HELD_AT_SH04();
    let landed: StudioPassageStillMade | null = null;
    const moved = spied(world, async (job, real) => {
      if (job.command !== "ffmpeg/passage-still") return null;
      const outcome = await real();
      // Another call cuts the same still between this one's cut and its write: the fence the still was read under has moved.
      landed = await extractStudioPassageStill(world.rt, ADDRESS, "SH04");
      return outcome;
    });
    await expect(extractStudioPassageStill(moved.rt, ADDRESS, "SH04")).rejects.toThrow("The take moved while the still was cut.");
    expect(landed).toMatchObject({ kind: "made", artifactId: "shot-still/SH04/1" });
    expect(await artifactIds(world, "SH04")).toEqual(["shot-still/SH04/1"]);
  });

  test("cuts the last decoded frame when the container names no frame count, and ignores a container count that is wrong", async () => {
    const world = await buildHeldWorld();
    const probed = (rewrite: (video: Record<string, unknown>) => Record<string, unknown>) => spied(world, async (job, real) => {
      if (job.command !== "ffprobe/review-count") return null;
      const outcome = await real();
      const streams = (outcome.values.streams as Record<string, unknown>[]).map((stream) => stream.codec_type === "video" ? rewrite(stream) : stream);
      return { ...outcome, values: { ...outcome.values, streams } as StudioRenderOutcome["values"] };
    });
    const frameOf = (spy: Spy): unknown => spy.jobs.find((job) => job.command === "ffmpeg/passage-still")?.params.frame;
    // A container count that disagrees with the decoded frames never picks the frame.
    const lying = probed((video) => ({ ...video, nb_frames: String(PASSAGE_CLIP.frames + 40) }));
    await expect(extractStudioPassageStill(lying.rt, ADDRESS, "SH04")).resolves.toMatchObject({ kind: "made" });
    expect(frameOf(lying)).toBe(`select=eq(n\\,${PASSAGE_CLIP.frames - 1})`);
    // An MP4 whose container reports no nb_frames at all: the counted frames are all there is.
    const other = await buildHeldWorld();
    const bare = spied(other, async (job, real) => {
      if (job.command !== "ffprobe/review-count") return null;
      const outcome = await real();
      const streams = (outcome.values.streams as Record<string, unknown>[]).map((stream) => { const { nb_frames: _count, ...rest } = stream; return rest; });
      return { ...outcome, values: { ...outcome.values, streams } as StudioRenderOutcome["values"] };
    });
    await expect(extractStudioPassageStill(bare.rt, ADDRESS, "SH04")).resolves.toMatchObject({ kind: "made" });
    expect(frameOf(bare)).toBe(`select=eq(n\\,${PASSAGE_CLIP.frames - 1})`);
  });

  test("a take replaced after the probe gets no still: the worker's grant is refused in its own transaction, before anything is stored", async () => {
    const world = await buildHeldWorld();
    let granted = false;
    const replaced = spied(world, async (job, real) => {
      if (job.command !== "ffmpeg/passage-still") return null;
      // The race, made deterministic: the accepted take is replaced after the probe and the first check, and before the worker grants the PNG.
      await world.db.transaction(async (tx) => { tx.set(studioArtifactPointerPath(ADDRESS.accountId, ADDRESS.productionId, "take/SH03/1"), { revision: 9, digest: `sha256:${"9".repeat(64)}` }); });
      const outcome = await real();
      granted = true;
      return outcome;
    });
    await expect(extractStudioPassageStill(replaced.rt, ADDRESS, "SH04")).rejects.toThrow("The take moved while the still was cut.");
    expect(granted).toBe(false);
    expect(await artifactIds(world, "SH04")).toEqual([]);
  });

  test("a bridge is never cut or generated: the take of the shots either side is all the driver ever sends", async () => {
    const world = await joinsWorld();
    const made = await driveJoinsToPassage(world);
    expect(made.filter((entry) => entry.includes("bridge") || entry.includes(BRIDGE_ID))).toEqual([]);
    expect(world.runtime.routed.takes.sent.every((request) => request.endFrame === undefined)).toBe(true);
  });
});
