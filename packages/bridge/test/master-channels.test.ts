import { expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { FileSystemArtifactStore } from "../../core/src/store.ts";
import { loadStudioToolRegistry } from "../../pipeline/src/hosted/studio/tools.ts";
import { runMaster } from "../src/inspection/master.ts";
import { IsolatedMediaClient } from "../src/isolated-media.ts";
import { localInspectionRunner } from "../src/local-inspection.ts";
import type { MasterRequest } from "../src/inspection/master-contract.ts";
import { buildToolCommand } from "../src/tool-command.ts";

function command(executable: string, args: string[]): Buffer {
 const result = spawnSync(executable, args, { maxBuffer: 4 * 1024 * 1024 });
 if (result.error) throw result.error;
 if (result.status !== 0) throw new Error(`${executable} failed: ${result.stderr.toString()}`);
 return result.stdout;
}

async function source(directory: string, channels: 1 | 2): Promise<{ path: string; digest: string }> {
 const path = join(directory, `source-${channels}.mp4`);
 command("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=black:s=320x180:r=30:d=3", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-af", "volume=1.23", "-ar", "48000", "-ac", String(channels), "-shortest", path]);
 return { path, digest: `sha256:${createHash("sha256").update(await readFile(path)).digest("hex")}` };
}

function request(digest: string, channels: number): MasterRequest {
 return { sourceDigest: digest, master: { kind: "picture", container: "mp4", codec: "h264", width: 320, height: 180, fps: 30, sampleRate: 48000, channels, programFrames: 90, loudness: { targetLufs: -12, toleranceLu: 0.5, maxLoudnessRangeLu: null, maxTruePeakDbfs: 0 } } };
}

it("masters mono and stereo, including channel conversion, through picture copy and encode paths", async () => {
 const directory = await mkdtemp(join(tmpdir(), "master-channels-"));
 const output = join(directory, "master-output.mp4");
 try {
  for (const inputChannels of [1, 2] as const) {
   const input = await source(directory, inputChannels);
   const base = request(input.digest, inputChannels);
   const baseline = await runMaster(input.path, base);
   expect(baseline.gainDb).not.toBe(0);
   expect(baseline.commands.encode).toContain("-c:v copy -c:a aac");
   expect(baseline.output.facts.channels).toBe(inputChannels);
   expect(baseline.output.facts.sampleCount).toBe(baseline.probe.sampleCount);
   const measuredLufs = baseline.probe.integratedLufs;
   await rm(output);
   const otherChannels = inputChannels === 1 ? 2 : 1;
   for (const scenario of [
    { channels: inputChannels, width: 320, height: 180, gain: 0, encoding: "-c copy" },
    { channels: otherChannels, width: 320, height: 180, gain: 0, encoding: "-c:v copy -c:a aac" },
    { channels: inputChannels, width: 160, height: 90, gain: 1, encoding: "-c:v libx264" },
    { channels: otherChannels, width: 160, height: 90, gain: 1, encoding: "-c:v libx264" },
   ] as const) {
    const master = { ...base.master, channels: scenario.channels, width: scenario.width, height: scenario.height, loudness: { ...base.master.loudness, targetLufs: measuredLufs + scenario.gain } };
    const result = await runMaster(input.path, { ...base, master });
    expect(result.commands.encode).toContain(scenario.encoding);
    expect(result.probe.channels).toBe(inputChannels);
    expect(result.output.facts).toMatchObject({ channels: scenario.channels, audioCodec: "aac", sampleRate: 48000, videoCodec: "h264", width: scenario.width, height: scenario.height, fps: 30, frames: 90, sampleCount: result.probe.sampleCount });
    const probe = JSON.parse(command("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,codec_name,channels,sample_rate,width,height", "-of", "json", output]).toString()) as { streams: Array<Record<string, unknown>> };
    expect(probe.streams.find(stream => stream.codec_type === "audio")).toMatchObject({ codec_name: "aac", channels: scenario.channels, sample_rate: "48000" });
    expect(probe.streams.find(stream => stream.codec_type === "video")).toMatchObject({ codec_name: "h264", width: scenario.width, height: scenario.height });
    await rm(output);
   }
  }
 } finally { await rm(directory, { recursive: true, force: true }); }
}, 120000);

it("refuses invalid picture channel counts at the worker and registered command boundaries", async () => {
 const directory = await mkdtemp(join(tmpdir(), "master-invalid-channels-"));
 try {
  const input = await source(directory, 1);
  const registry = loadStudioToolRegistry();
  const workspace = { directory, resolveInput: async (name: string) => name === basename(input.path) ? { path: input.path, digest: input.digest, mediaType: "video/mp4" } : null };
  for (const channels of [0, 3, 1.5, NaN]) {
   await expect(runMaster(input.path, request(input.digest, channels))).rejects.toMatchObject({ code: "source_unreadable", detail: "Invalid master request" });
   for (const id of ["master-picture", "master-picture-video-copy"]) {
    const params = { input: basename(input.path), output: "invalid.mp4", channels, "gain-filter": "volume=0dB", ...(id === "master-picture" ? { "picture-filter": "scale=160:90:flags=lanczos,format=yuv420p" } : {}) };
    await expect(buildToolCommand(registry, "ffmpeg", id, params, workspace)).rejects.toThrow(/invalid number: channels|parameter does not match its pattern: channels/);
   }
  }
 } finally { await rm(directory, { recursive: true, force: true }); }
});

it("returns the requested picture channels through the isolated media client", async () => {
 const directory = await mkdtemp(join(tmpdir(), "isolated-master-channels-"));
 try {
  const input = await source(directory, 1);
  const store = new FileSystemArtifactStore(join(directory, "store"));
  const storedInput = await store.put(input.path, "video/mp4");
  const client = new IsolatedMediaClient(store, { localRunner: localInspectionRunner() });
  for (const channels of [1, 2] as const) {
   const result = await client.master({ ...request(storedInput.digest, channels), sourceDigest: storedInput.digest }, store);
   const storedOutput = await store.get(result.output.digest);
   expect(storedOutput).not.toBeNull();
   if (!storedOutput) throw new Error("master was not stored");
   expect(await store.verify(result.output.digest)).toBe(true);
   expect(result.output.facts.channels).toBe(channels);
   const probe = JSON.parse(command("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=channels", "-of", "json", storedOutput.path]).toString()) as { streams: Array<{ channels: number }> };
   expect(probe.streams[0]?.channels).toBe(channels);
  }
 } finally { await rm(directory, { recursive: true, force: true }); }
}, 120000);
