import { expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadStudioToolRegistry, validateStudioCommandSafety } from "../../pipeline/src/hosted/studio/tools.ts";
import { runMaster } from "../src/inspection/master.ts";
import type { MasterRequest } from "../src/inspection/master-contract.ts";

const SAMPLES = 144016;

function command(executable: string, args: string[]): Buffer {
 const result = spawnSync(executable, args, { maxBuffer: 4 * 1024 * 1024 });
 if (result.error) throw result.error;
 if (result.status !== 0) throw new Error(`${executable} failed: ${result.stderr.toString()}`);
 return result.stdout;
}

function presentationSamples(path: string): number {
 const probe = JSON.parse(command("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=sample_rate,time_base,duration_ts", "-of", "json", path]).toString()) as { streams: Array<{ sample_rate: string; time_base: string; duration_ts: number }> };
 const stream = probe.streams[0];
 if (!stream) throw new Error("missing audio stream");
 const clock = /^(\d+)\/(\d+)$/.exec(stream.time_base);
 if (!clock) throw new Error("missing audio clock");
 return stream.duration_ts * Number(clock[1]) * Number(stream.sample_rate) / Number(clock[2]);
}

async function digest(path: string): Promise<string> {
 return `sha256:${createHash("sha256").update(await readFile(path)).digest("hex")}`;
}

const loudness = { targetLufs: -22.5, toleranceLu: 0.5, maxLoudnessRangeLu: null, maxTruePeakDbfs: 0 };

it("preserves every sample when mastering a non-millisecond WAV to AAC", async () => {
 const directory = await mkdtemp(join(tmpdir(), "master-aac-clock-"));
 try {
  const source = join(directory, "source.wav");
  command("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4", "-af", `atrim=end_sample=${SAMPLES}`, "-c:a", "pcm_s16le", source]);
  for (const [sampleRate, expected] of [[48000, SAMPLES], [44100, 132315]] as const) {
   const request: MasterRequest = { sourceDigest: await digest(source), master: { kind: "sound", container: "m4a", codec: "aac", width: null, height: null, fps: null, sampleRate, channels: 1, programFrames: 90, loudness } };
   const result = await runMaster(source, request);
   expect(result.probe.sampleCount).toBe(SAMPLES);
   expect(result.output.facts.sampleRate).toBe(sampleRate);
   expect(result.commands.encode).toContain(`-movie_timescale ${sampleRate}`);
   expect(await movieTimescale(join(directory, "master-output.m4a"))).toBe(sampleRate);
   expect(result.output.facts.sampleCount).toBe(expected);
   expect(presentationSamples(join(directory, "master-output.m4a"))).toBe(expected);
   await rm(join(directory, "master-output.m4a"));
  }
 } finally { await rm(directory, { recursive: true, force: true }); }
}, 120000);

it("keeps the AAC movie clock aligned for picture encoding and video copy", async () => {
 const directory = await mkdtemp(join(tmpdir(), "master-picture-aac-clock-"));
 try {
  const source = join(directory, "source.mp4");
  command("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=black:s=320x180:r=30:d=3", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4", "-map", "0:v:0", "-map", "1:a:0", "-af", `atrim=end_sample=${SAMPLES}`, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000", "-ac", "2", "-movie_timescale", "48000", "-movflags", "+faststart", source]);
  expect(presentationSamples(source)).toBe(SAMPLES);
  const request: MasterRequest = { sourceDigest: await digest(source), master: { kind: "picture", container: "mp4", codec: "h264", width: 320, height: 180, fps: 30, sampleRate: 48000, channels: 2, programFrames: 90, loudness } };
  for (const [width, height, videoEncoder] of [[320, 180, "copy"], [160, 90, "libx264"]] as const) {
   const result = await runMaster(source, { ...request, master: { ...request.master, width, height } });
   expect(result.commands.encode).toContain("-movie_timescale 48000");
   expect(await movieTimescale(join(directory, "master-output.mp4"))).toBe(48000);
   expect(result.probe.sampleCount).toBe(SAMPLES);
   expect(result.output.facts.sampleCount).toBe(SAMPLES);
   expect(result.output.facts.frames).toBe(90);
   expect(presentationSamples(join(directory, "master-output.mp4"))).toBe(SAMPLES);
   expect(result.commands.encode).toContain(`-c:v ${videoEncoder}`);
   expect(result.commands.encode).toContain("-c:a aac");
   await rm(join(directory, "master-output.mp4"));
  }
 } finally { await rm(directory, { recursive: true, force: true }); }
}, 120000);

it("rejects an unreviewed master movie clock", () => {
 const registry = loadStudioToolRegistry();
 for (const id of ["ffmpeg/master-sound-aac", "ffmpeg/master-picture", "ffmpeg/master-picture-video-copy"]) {
  const declared = registry.commandsById[id]!;
  expect(() => validateStudioCommandSafety(declared)).not.toThrow();
  const clock = declared.argv.indexOf("-movie_timescale");
  expect(clock).toBeGreaterThan(0);
  expect(declared.argv[clock + 1]).toEqual(id === "ffmpeg/master-sound-aac" ? { param: "sample-rate" } : "48000");
  const altered = [...declared.argv];
  altered[clock + 1] = "1000";
  expect(() => validateStudioCommandSafety({ ...declared, argv: altered })).toThrow("master command differs from reviewed declaration");
 }
 for (const id of ["ffmpeg/master-picture-copy", "ffmpeg/master-sound-mp3", "ffmpeg/master-sound-wav"]) {
  expect(registry.commandsById[id]!.argv).not.toContain("-movie_timescale");
 }
});

async function movieTimescale(path: string): Promise<number> {
 const data = await readFile(path);
 function child(start: number, end: number, name: string): { start: number; end: number } {
  for (let offset = start; offset + 8 <= end;) {
   const size = data.readUInt32BE(offset);
   if (size < 8 || offset + size > end) throw new Error("invalid fixture box");
   if (data.toString("ascii", offset + 4, offset + 8) === name) return { start: offset + 8, end: offset + size };
   offset += size;
  }
  throw new Error(`fixture has no ${name} box`);
 }
 const movie = child(0, data.length, "moov");
 const header = child(movie.start, movie.end, "mvhd");
 const version = data.readUInt8(header.start);
 const clock = header.start + (version === 1 ? 20 : 12);
 if (version > 1 || clock + 4 > header.end) throw new Error("invalid fixture movie header");
 return data.readUInt32BE(clock);
}
