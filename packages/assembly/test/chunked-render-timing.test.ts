import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ShotId } from "../../core/src/domain.ts";
import { RemotionAssembler, assertStrictTiming, renderTimelineBundle } from "../src/assemble.ts";
import { bestAlignment, decodeMonoFloat32, runFfmpeg } from "./ffmpeg-fixtures.ts";
import { TestArtifactStore } from "./test-store.ts";

const FPS = 24;
const WIDTH = 160;
const HEIGHT = 120;
const TOTAL_FRAMES = 80;
const SAMPLE_RATE = 48000;
const CHUNK_FRAMES = 30;
/** Expected decoded length: the cut's 80 frames at 24 fps, plus up to 1,072 samples of codec tail. */
const EXPECTED_SAMPLES = (TOTAL_FRAMES * SAMPLE_RATE) / FPS;
const MAX_LAG_SAMPLES = 48;
const MIN_SCORE = 0.5;
/** One window inside each chunk of the 30-frame plan and of the even plan. */
const WINDOWS_SECONDS: ReadonlyArray<readonly [number, number]> = [
  [0.3, 0.55],
  [1.4, 1.65],
  [2.6, 2.85],
];

describe("chunked render timing (real Remotion)", () => {
  let tmpDir: string;
  let narrationPath: string;
  let storedPath: string;
  let replayPath: string;

  beforeAll(async () => {
    tmpDir = path.join(process.cwd(), "node_modules", `.tmp-chunked-timing-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    const rawDir = path.join(tmpDir, "raw");
    await fs.mkdir(rawDir, { recursive: true });
    const clipPath = path.join(rawDir, "clip.mp4");
    narrationPath = path.join(rawDir, "narration.wav");
    await runFfmpeg([
      "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=24:duration=4",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", clipPath,
    ]);
    await runFfmpeg([
      "-f", "lavfi", "-i", "anoisesrc=d=3.2:c=white:r=48000:a=0.2:seed=7",
      "-ac", "2", "-c:a", "pcm_s16le", narrationPath,
    ]);

    const store = new TestArtifactStore(path.join(tmpDir, "store"));
    const clip = await store.put(clipPath, "video/mp4");
    const narration = await store.put(narrationPath, "audio/wav");
    const assembler = new RemotionAssembler(store, {
      maxFramesPerChunk: CHUNK_FRAMES,
      workDir: path.join(tmpDir, "scratch"),
      bundleRoot: path.join(tmpDir, "timelines"),
    });
    const outcome = await assembler.assemble({
      productionId: "chunked-timing",
      shots: [{ shotId: "shot-01" as ShotId, digest: clip.digest, inFrame: 0, outFrame: TOTAL_FRAMES }],
      narration: [{ cueId: "noise", startFrame: 0, text: "noise", digest: narration.digest }],
      music: null,
      captionsDigest: null,
      fps: FPS,
      width: WIDTH,
      height: HEIGHT,
    });
    if (outcome.kind !== "rendered" || !outcome.timelineBundle) {
      throw new Error(`assembly did not render: ${outcome.kind}`);
    }
    const stored = await store.get(outcome.digest);
    if (!stored) throw new Error("assembler output is missing from the store");
    storedPath = stored.path;

    replayPath = path.join(tmpDir, "replay.mp4");
    await renderTimelineBundle({
      input: outcome.timelineBundle.directory,
      outputPath: replayPath,
      workDir: path.join(tmpDir, "scratch-replay"),
      maxFramesPerChunk: CHUNK_FRAMES,
    });
  }, 180000);

  afterAll(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  it("video is strictly constant frame rate", async () => {
    await assertStrictTiming(storedPath, FPS, TOTAL_FRAMES);
    await assertStrictTiming(replayPath, FPS, TOTAL_FRAMES);
  });

  it("audio stays on the timeline in every chunk", async () => {
    const reference = await decodeMonoFloat32(narrationPath);
    const failures: string[] = [];
    for (const [label, file] of [
      ["stored output", storedPath],
      ["replay", replayPath],
    ] as const) {
      const decoded = await decodeMonoFloat32(file);
      if (decoded.length < EXPECTED_SAMPLES || decoded.length > EXPECTED_SAMPLES + 1072) {
        failures.push(`${label}: decoded ${decoded.length} audio samples, expected ${EXPECTED_SAMPLES}..+1072`);
      }
      for (const [startSeconds, endSeconds] of WINDOWS_SECONDS) {
        const { lag, score } = bestAlignment(
          decoded,
          reference,
          Math.round(startSeconds * SAMPLE_RATE),
          Math.round(endSeconds * SAMPLE_RATE),
          8000,
        );
        if (Math.abs(lag) > MAX_LAG_SAMPLES || score < MIN_SCORE) {
          failures.push(
            `${label}: window ${startSeconds}-${endSeconds} s is ${lag} samples off with score ${score.toFixed(3)}`,
          );
        }
      }
    }
    expect(failures).toEqual([]);
  });
});
