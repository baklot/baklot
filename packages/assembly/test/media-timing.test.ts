import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { assertStrictTiming, planRenderChunks, stitchChunkRenders, type RenderChunk } from "../src/assemble.ts";
import { compositionHasAudio } from "../src/remotion/project.ts";
import type { FilmCompositionProps, RemotionShotSpec } from "../src/remotion/types.ts";
import { bestAlignment, decodeMonoFloat32, runFfmpeg } from "./ffmpeg-fixtures.ts";

const SAMPLE_RATE = 48000;

describe("media timing checker (ffmpeg fixtures, no Remotion)", () => {
  let dir: string;

  beforeAll(async () => {
    dir = path.join(process.cwd(), "node_modules", `.tmp-media-timing-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await fs.mkdir(dir, { recursive: true });
  });

  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  it("rejects the old concat seam, where each chunk's AAC padding offsets the next chunk", async () => {
    const chunkPaths: string[] = [];
    for (const index of [0, 1]) {
      const videoPath = path.join(dir, `video_${index}.mp4`);
      const audioPath = path.join(dir, `audio_${index}.aac`);
      const chunkPath = path.join(dir, `chunk_${index}.mp4`);
      await runFfmpeg([
        "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=24", "-frames:v", "30",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", videoPath,
      ]);
      await runFfmpeg([
        "-f", "lavfi", "-i", `anoisesrc=d=1.25:c=white:r=48000:a=0.2:seed=${index + 1}`,
        "-c:a", "aac", "-b:a", "320k", "-f", "adts", audioPath,
      ]);
      await runFfmpeg([
        "-i", videoPath, "-i", audioPath, "-map", "0:v", "-map", "1:a",
        "-c:v", "copy", "-c:a", "copy", chunkPath,
      ]);
      chunkPaths.push(chunkPath);
    }
    const listPath = path.join(dir, "old_list.txt");
    await fs.writeFile(listPath, chunkPaths.map((file) => `file '${file}'`).join("\n") + "\n", "utf8");
    const oldSeamPath = path.join(dir, "old_seam.mp4");
    await runFfmpeg(["-f", "concat", "-safe", "0", "-i", listPath, "-c", "copy", oldSeamPath]);

    await expect(assertStrictTiming(oldSeamPath, 24, 60)).rejects.toThrow("after frame 29");
  });

  it("accepts the new stitch: even chunk plans keep the picture on the grid and the audio on the picture", async () => {
    const plans = [
      { fps: 24, totalFrames: 80, maxFramesPerChunk: 27 },
      { fps: 30, totalFrames: 31, maxFramesPerChunk: 16 },
    ];
    for (const plan of plans) {
      const planDir = path.join(dir, `plan-${plan.fps}fps-${plan.totalFrames}`);
      await fs.mkdir(planDir, { recursive: true });
      const chunks = planRenderChunks({
        totalFrames: plan.totalFrames,
        maxFramesPerChunk: plan.maxFramesPerChunk,
        outputDir: planDir,
        withAudio: true,
      });
      const samplesPerFrame = SAMPLE_RATE / plan.fps;
      const sourceVideo = path.join(planDir, "source.mp4");
      const sourceAudio = path.join(planDir, "source.wav");
      await runFfmpeg([
        "-f", "lavfi", "-i", `testsrc2=size=160x120:rate=${plan.fps}`, "-frames:v", String(plan.totalFrames),
        "-c:v", "libx264", "-pix_fmt", "yuv420p", sourceVideo,
      ]);
      await runFfmpeg([
        "-f", "lavfi", "-i", "anoisesrc=c=white:r=48000:a=0.2:seed=5",
        "-af", `atrim=end_sample=${plan.totalFrames * samplesPerFrame}`, "-ac", "2", "-c:a", "pcm_s16le", sourceAudio,
      ]);
      for (const chunk of chunks) {
        if (!chunk.audioOutputFilePath) throw new Error("the plan was built with audio");
        await runFfmpeg([
          "-i", sourceVideo,
          "-vf", `select=between(n\\,${chunk.startFrame}\\,${chunk.endFrame}),setpts=N/FRAME_RATE/TB`,
          "-frames:v", String(chunk.frameCount), "-c:v", "libx264", "-pix_fmt", "yuv420p", "-an", "-f", "mpegts",
          chunk.outputFilePath,
        ]);
        await runFfmpeg([
          "-i", sourceAudio,
          "-af",
          `atrim=start_sample=${chunk.startFrame * samplesPerFrame}:end_sample=${(chunk.endFrame + 1) * samplesPerFrame},asetpts=N/SR/TB`,
          "-c:a", "pcm_s16le", chunk.audioOutputFilePath,
        ]);
      }

      const outputPath = path.join(planDir, "stitched.mp4");
      const timing = await stitchChunkRenders({ chunks, fps: plan.fps, outputFilePath: outputPath });
      expect(timing.frames).toBe(plan.totalFrames);

      const reference = await decodeMonoFloat32(sourceAudio);
      const decoded = await decodeMonoFloat32(outputPath);
      const failures: string[] = [];
      for (const chunk of chunks) {
        const midSeconds = (chunk.startFrame + chunk.endFrame + 1) / 2 / plan.fps;
        const { lag, score } = bestAlignment(
          decoded,
          reference,
          Math.round((midSeconds - 0.05) * SAMPLE_RATE),
          Math.round((midSeconds + 0.05) * SAMPLE_RATE),
          8000,
        );
        if (Math.abs(lag) > 48 || score < 0.5) {
          failures.push(
            `${plan.fps} fps, chunk ${chunk.chunkIndex}: ${lag} samples off with score ${score.toFixed(3)}`,
          );
        }
      }
      expect(failures).toEqual([]);
    }
  });

  it("refuses a chunk whose frame count is short, naming the chunk and both counts", async () => {
    const shortDir = path.join(dir, "short-chunk");
    await fs.mkdir(shortDir, { recursive: true });
    const chunks = planRenderChunks({ totalFrames: 10, maxFramesPerChunk: 30, outputDir: shortDir, withAudio: false });
    await runFfmpeg([
      "-f", "lavfi", "-i", "color=c=black:size=160x120:rate=24", "-frames:v", "9",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-f", "mpegts", chunks[0]!.outputFilePath,
    ]);

    await expect(
      stitchChunkRenders({ chunks, fps: 24, outputFilePath: path.join(shortDir, "out.mp4") }),
    ).rejects.toThrow("chunk stitch: chunk 0 holds 9 frames, expected 10");
  });
});

describe("planRenderChunks", () => {
  const plan = (totalFrames: number, maxFramesPerChunk: number, withAudio = true): RenderChunk[] =>
    planRenderChunks({ totalFrames, maxFramesPerChunk, outputDir: "out", withAudio });

  it("splits as evenly as the limit allows", () => {
    expect(plan(80, 30).map((chunk) => chunk.frameCount)).toEqual([27, 27, 26]);
    expect(plan(61, 30).map((chunk) => chunk.frameCount)).toEqual([21, 20, 20]);
    expect(plan(601, 300).map((chunk) => chunk.frameCount)).toEqual([201, 200, 200]);
    expect(plan(719, 300).map((chunk) => chunk.frameCount)).toEqual([240, 240, 239]);
    expect(plan(30, 30).map((chunk) => chunk.frameCount)).toEqual([30]);
    expect(plan(1, 300).map((chunk) => chunk.frameCount)).toEqual([1]);
  });

  it("covers every frame exactly once, in order, within the limit and above half of it", () => {
    for (const [totalFrames, max] of [[80, 30], [61, 30], [601, 300], [719, 300], [30, 30], [1, 300]] as const) {
      const chunks = plan(totalFrames, max);
      let expectedStart = 0;
      for (const chunk of chunks) {
        expect(chunk.startFrame).toBe(expectedStart);
        expect(chunk.frameCount).toBe(chunk.endFrame - chunk.startFrame + 1);
        expect(chunk.frameCount).toBeLessThanOrEqual(max);
        if (totalFrames > max) expect(chunk.frameCount).toBeGreaterThanOrEqual(Math.floor(max / 2));
        expectedStart = chunk.endFrame + 1;
      }
      expect(expectedStart).toBe(totalFrames);
    }
  });

  it("names picture as .ts and audio as .wav, and has no audio file without audio", () => {
    const withAudio = plan(61, 30);
    expect(withAudio.every((chunk) => chunk.outputFilePath.endsWith(".ts"))).toBe(true);
    expect(withAudio.every((chunk) => chunk.audioOutputFilePath?.endsWith(".wav") === true)).toBe(true);
    const silent = plan(61, 30, false);
    expect(silent.every((chunk) => chunk.audioOutputFilePath === null)).toBe(true);
  });
});

describe("compositionHasAudio", () => {
  const plainShot: RemotionShotSpec = {
    shotId: "shot-01",
    mediaSrc: "shot.mp4",
    timelineStartFrame: 0,
    durationInFrames: 48,
    inFrame: 0,
    outFrame: 48,
    incomingDissolveFrames: 0,
    outgoingDissolveFrames: 0,
  };
  const props = (overrides: Partial<FilmCompositionProps> = {}): FilmCompositionProps => ({
    timelineTotalFrames: 48,
    fps: 24,
    width: 160,
    height: 120,
    shots: [plainShot],
    seed: "timing-test",
    ...overrides,
  });

  it("is false for silent shots, and for a music bed of zero length", () => {
    expect(compositionHasAudio(props())).toBe(false);
    expect(compositionHasAudio(props({ music: { audioSrc: "music.wav", durationInFrames: 0 } }))).toBe(false);
  });

  it("is true for each audio source alone", () => {
    expect(
      compositionHasAudio(
        props({ narration: [{ cueId: "cue", audioSrc: "cue.wav", startFrame: 0, durationInFrames: 12 }] }),
      ),
    ).toBe(true);
    expect(compositionHasAudio(props({ music: { audioSrc: "music.wav" } }))).toBe(true);
    expect(
      compositionHasAudio(
        props({ ambientBeds: [{ id: "bed", audioSrc: "bed.wav", startFrame: 0, durationInFrames: 48 }] }),
      ),
    ).toBe(true);
    expect(
      compositionHasAudio(props({ soundEffects: [{ id: "sfx", audioSrc: "sfx.wav", triggerFrame: 0 }] })),
    ).toBe(true);
    const speaking: RemotionShotSpec = {
      ...plainShot,
      nativeSpeech: { speakerId: "host", fromFrame: 0, toFrame: 24 },
    };
    expect(compositionHasAudio(props({ shots: [speaking] }))).toBe(true);
  });
});
