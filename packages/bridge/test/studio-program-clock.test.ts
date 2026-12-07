import { expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { renderProgram } from "../../assembly/src/program/index.ts";
import { ffmpeg, flatTake, FPS, H, jobDirectory, runner, stage, W } from "../../assembly/test/program-fixtures.ts";
import type { StudioProgramPlan } from "../../core/src/studio/program-render.ts";
import { loadStudioToolRegistry, validateStudioCommandSafety } from "../../pipeline/src/hosted/studio/tools.ts";
import { runMaster } from "../src/inspection/master.ts";
import type { MasterRequest } from "../src/inspection/master-contract.ts";

const FRAMES = 100;
const SAMPLES = 160000;
const RATE = 48000;
const fonts = {
  serif: fileURLToPath(new URL("../../identity/assets/fonts/source-serif-4-latin-opsz-normal.woff2", import.meta.url)),
  sans: fileURLToPath(new URL("../../identity/assets/fonts/atkinson-hyperlegible-next-latin-wght-normal.woff2", import.meta.url)),
};

function presentation(path: string): { start: number | undefined; samples: number } {
  const probe = spawnSync("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=sample_rate,time_base,start_pts,duration_ts", "-of", "json", path], { maxBuffer: 1024 * 1024 });
  if (probe.error) throw probe.error;
  if (probe.status !== 0) throw new Error(`ffprobe failed: ${probe.stderr.toString()}`);
  const parsed = z.object({ streams: z.array(z.object({
    sample_rate: z.literal("48000"), time_base: z.string(), start_pts: z.number().optional(), duration_ts: z.number(),
  })).length(1) }).parse(JSON.parse(probe.stdout.toString()));
  const stream = parsed.streams[0]!;
  const clock = /^(\d+)\/(\d+)$/.exec(stream.time_base);
  if (!clock) throw new Error("missing audio clock");
  const scale = Number(clock[1]) * Number(stream.sample_rate) / Number(clock[2]);
  return { start: stream.start_pts === undefined ? undefined : stream.start_pts * scale, samples: stream.duration_ts * scale };
}

async function movieTimescale(path: string): Promise<number> {
  const data = await readFile(path);
  function box(start: number, end: number, name: string): { start: number; end: number } {
    for (let offset = start; offset + 8 <= end;) {
      const size = data.readUInt32BE(offset);
      if (size < 8 || offset + size > end) throw new Error("invalid fixture box");
      if (data.toString("ascii", offset + 4, offset + 8) === name) return { start: offset + 8, end: offset + size };
      offset += size;
    }
    throw new Error(`fixture has no ${name} box`);
  }
  const movie = box(0, data.length, "moov");
  const header = box(movie.start, movie.end, "mvhd");
  const version = data.readUInt8(header.start);
  const offset = header.start + (version === 1 ? 20 : 12);
  if (version > 1 || offset + 4 > header.end) throw new Error("invalid fixture movie header");
  return data.readUInt32BE(offset);
}

it("keeps a 100-frame studio program sample-exact through the mux and master", async () => {
  const directory = jobDirectory();
  try {
    const picture = join(directory, "take.mp4");
    const sound = join(directory, "sound.wav");
    flatTake(picture, 4, 90);
    ffmpeg(["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4", "-af", `volume=-12dB,atrim=end_sample=${SAMPLES}`, "-ar", String(RATE), "-ac", "2", "-c:a", "pcm_s16le", sound]);
    expect(presentation(sound).samples).toBe(SAMPLES);
    const pictureInput = stage(directory, picture, "video/mp4");
    const soundInput = stage(directory, sound, "audio/wav");
    const plan: StudioProgramPlan = {
      schemaVersion: 1, kind: "finished", profile: "finished-v1", fps: FPS, width: W, height: H, frames: FRAMES,
      picture: { items: [{ id: "shot", input: pictureInput.digest, inFrame: 0, outFrame: FRAMES, grade: null }], joins: [], titles: [] },
      sound: { program: soundInput.digest }, textFree: false,
      measure: { frames: true, loudness: false, stems: false, levels: false, joins: false, spans: [], pauses: [], probe: [] },
      archive: null, inputs: [pictureInput, soundInput],
    };
    const muxCalls: string[][] = [];
    const result = await renderProgram(plan, {
      directory, fonts, ffmpegVersion: "test",
      run: async (tool, id, params, workspace) => {
        const output = await runner(tool, id, params, workspace);
        if (id === "l-edit-mux") muxCalls.push([...output.argv]);
        return output;
      },
    });
    if (result.outcome.status !== "ok") throw new Error(`render ${result.outcome.status}: ${result.outcome.reason}: ${result.outcome.detail}`);
    expect(result.outcome.facts).toMatchObject({ frames: FRAMES, fps: FPS, sampleRate: RATE, channels: 2 });
    expect(muxCalls).toHaveLength(1);
    const clock = muxCalls[0]!.indexOf("-movie_timescale");
    expect(clock).toBeGreaterThan(0);
    expect(muxCalls[0]![clock + 1]).toBe(String(RATE));
    const program = result.files.find((file) => file.name === "program");
    if (!program) throw new Error("missing rendered program");
    expect(await movieTimescale(program.path)).toBe(RATE);
    expect(presentation(program.path)).toEqual({ start: 0, samples: SAMPLES });

    const request: MasterRequest = {
      sourceDigest: program.digest,
      master: { kind: "picture", container: "mp4", codec: "h264", width: W, height: H, fps: FPS, sampleRate: RATE, channels: 2, programFrames: FRAMES,
        loudness: { targetLufs: -22.5, toleranceLu: 0.5, maxLoudnessRangeLu: null, maxTruePeakDbfs: 0 } },
    };
    const master = await runMaster(program.path, request);
    expect(master.probe).toMatchObject({ frames: FRAMES, fps: FPS, sampleRate: RATE, channels: 2, sampleCount: SAMPLES });
    expect(master.output.facts).toMatchObject({ frames: FRAMES, fps: FPS, sampleRate: RATE, channels: 2, sampleCount: SAMPLES });
    const mastered = join(directory, "master-output.mp4");
    expect(await movieTimescale(mastered)).toBe(RATE);
    expect(presentation(mastered)).toEqual({ start: 0, samples: SAMPLES });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 120000);

it("rejects mux clock or argument changes outside the reviewed grammar", () => {
  const command = loadStudioToolRegistry().commandsById["ffmpeg/l-edit-mux"]!;
  expect(() => validateStudioCommandSafety(command)).not.toThrow();
  const clock = command.argv.indexOf("-movie_timescale");
  expect(clock).toBeGreaterThan(0);
  expect(command.argv[clock + 1]).toBe("48000");
  for (const value of ["1000", "96000"]) {
    const argv = [...command.argv];
    argv[clock + 1] = value;
    expect(() => validateStudioCommandSafety({ ...command, argv })).toThrow("l-edit-mux: argv differs from its reviewed grammar");
  }
  const withoutClock = [...command.argv];
  withoutClock.splice(clock, 2);
  expect(() => validateStudioCommandSafety({ ...command, argv: withoutClock })).toThrow("l-edit-mux: argv differs from its reviewed grammar");
  expect(() => validateStudioCommandSafety({ ...command, argv: [...command.argv, "-shortest"] })).toThrow("l-edit-mux: argv differs from its reviewed grammar");
  expect(() => validateStudioCommandSafety({ ...command, params: { ...command.params, bitrate: { ...command.params.bitrate!, pattern: ".*" } } })).toThrow("l-edit-mux: parameter bitrate differs from its reviewed grammar");
});
