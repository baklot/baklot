import { expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMaster } from "../src/inspection/master.ts";
import { MASTER_MP3_SAMPLE_ALLOWANCE, type MasterRequest } from "../src/inspection/master-contract.ts";
import { FileSystemArtifactStore } from "../../core/src/store.ts";
import { IsolatedMediaClient } from "../src/isolated-media.ts";
import { localInspectionRunner } from "../src/local-inspection.ts";
import { buildToolCommand, runToolCommand } from "../src/tool-command.ts";
import { loadStudioToolRegistry, validateStudioCommandSafety } from "../../pipeline/src/hosted/studio/tools.ts";

it("pins each master command and rejects modified declarations", () => {
 const registry = loadStudioToolRegistry();
 for (const id of ["ffmpeg/master-picture", "ffmpeg/master-picture-video-copy", "ffmpeg/master-picture-copy", "ffmpeg/master-sound-aac", "ffmpeg/master-sound-mp3", "ffmpeg/master-sound-wav", "ffmpeg/loudness", "ffmpeg/loudness-range", "ffprobe/master-facts"]) {
  const command = registry.commandsById[id]!;
  expect(command).toBeDefined();
  expect(() => validateStudioCommandSafety(command)).not.toThrow();
  expect(() => validateStudioCommandSafety({ ...command, argv: [...command.argv, "-evil"] })).toThrow();
 }
});
it("refuses a master command removed from the registry", async () => {
 const registry = loadStudioToolRegistry();
 const commandsById = { ...registry.commandsById };
 delete commandsById["ffmpeg/master-picture"];
 await expect(buildToolCommand({ ...registry, commandsById }, "ffmpeg", "master-picture", {}, { directory: tmpdir(), resolveInput: async () => null })).rejects.toThrow("unknown tool command");
});

it("registers the commands used by the master worker", async () => {
 const source = await readFile(new URL("../src/inspection/master.ts", import.meta.url), "utf8");
 const declared = new Set(loadStudioToolRegistry().commands.map(command => `${command.tool}/${command.id}`));
 const fixed = [...source.matchAll(/run\("(ffmpeg|ffprobe)",\s*"([^"]+)"/g)].map(match => `${match[1]}/${match[2]}`);
 const encoders = [...source.matchAll(/"(master-(?:picture(?:-video-copy|-copy)?|sound-(?:aac|mp3|wav)))"/g)].map(match => `ffmpeg/${match[1]}`);
 const calls = [...new Set([...fixed, ...encoders])];
 expect(calls.length).toBe(10);
 expect(calls.filter(id => !declared.has(id))).toEqual([]);
 declared.delete("ffmpeg/master-picture");
 expect(calls.filter(id => !declared.has(id))).toEqual(["ffmpeg/master-picture"]);
});

it("refuses a probe with no container", async () => {
 const dir = await mkdtemp(join(tmpdir(), "master-container-"));
 try {
  const source = join(dir, "source.m4a");
  await writeFile(source, "audio");
  const req: MasterRequest = { sourceDigest: `sha256:${"0".repeat(64)}`, master: { kind: "sound", container: "m4a", codec: "aac", width: null, height: null, fps: null, sampleRate: 48000, channels: 2, programFrames: 90, loudness: { targetLufs: -20, toleranceLu: 0.5, maxLoudnessRangeLu: null, maxTruePeakDbfs: 0 } } };
  const calls: string[] = [];
  await expect(runMaster(source, req, async (_registry, tool, id) => {
   calls.push(`${tool}/${id}`);
   if (id !== "master-facts" && id !== "loudness" && id !== "loudness-range") throw new Error(`unexpected command ${id}`);
   return {
    tool: { id: tool, version: "test" }, argv: [id], exitCode: 0, outputs: {},
    stdout: Buffer.from(JSON.stringify({ streams: [{ codec_type: "audio", codec_name: "aac", sample_rate: "48000", channels: 2 }], format: { format_name: "" } })),
    stderr: Buffer.from("[Parsed_ebur128_0 @ 0x1] t: 3.0  TARGET:-23 LUFS    M: -20.0 S: -20.0     I: -20.0 LUFS       LRA:   0.0 LU  FTPK: -2.0 dBFS  TPK: -2.0 dBFS\nSummary:\n I: -20 LUFS\n LRA: 1 LU\n Peak: -2 dBFS")
   };
  })).rejects.toMatchObject({ code: "source_unreadable", detail: "Program container is unavailable" });
  expect(calls).toEqual(["ffprobe/master-facts", "ffmpeg/loudness", "ffmpeg/loudness-range"]);
 } finally { await rm(dir, { recursive: true, force: true }); }
});


it("masters a lavfi picture and rejects enlargement", async () => {
 const dir = await mkdtemp(join(tmpdir(), "master-test-"));
 try {
  const source = join(dir, "source.mp4");
  const ffmpeg = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=black:s=1920x1080:r=30:d=3,format=yuv420p,geq=lum='16+mod(N\\,64)':cb=128:cr=128", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-af", "volume=1.23", "-ar", "48000", "-ac", "2", "-shortest", source]);
  if (ffmpeg.status !== 0) throw new Error(ffmpeg.stderr.toString());
  const bytes = await readFile(source);
  const req: MasterRequest = { sourceDigest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, master: { kind: "picture", container: "mp4", codec: "h264", width: 1920, height: 1080, fps: 30, sampleRate: 48000, channels: 2, programFrames: 90, loudness: { targetLufs: -22.5, toleranceLu: 0.5, maxLoudnessRangeLu: null, maxTruePeakDbfs: 0 } } };
  const result = await runMaster(source, req);
  expect(result.output.facts.frames).toBe(90);
  expect(result.probe.integratedLufs).toBeCloseTo(-20, 0);
  expect(result.gainDb).toBeCloseTo(-2.5, 0);
  expect(result.output.facts.fps).toBe(30);
  expect(Math.abs(result.output.loudness.integratedLufs + 22.5)).toBeLessThan(0.5);
  const store = new FileSystemArtifactStore(join(dir, "store"));
  const input = await store.put(source, "video/mp4");
  const client = new IsolatedMediaClient(store, { localRunner: localInspectionRunner() });
  const isolated = await client.master({ ...req, sourceDigest: input.digest, master: { ...req.master, width: 1280, height: 720 } }, store);
  const copied = await client.master({ ...req, sourceDigest: input.digest, master: { ...req.master, loudness: { ...req.master.loudness, targetLufs: result.probe.integratedLufs } } }, store);
  expect(copied.gainDb).toBe(0);
  expect(copied.commands.encode).toContain("-c copy");
  expect(isolated.output.facts.width).toBe(1280);
  expect(isolated.output.facts.height).toBe(720);
  expect(await store.verify(isolated.output.digest)).toBe(true);
  const malformed = new IsolatedMediaClient(store, {
   localRunner: async () => {
    const json = Buffer.from(JSON.stringify(isolated));
    const header = Buffer.alloc(4); header.writeUInt32BE(json.length);
    const name = Buffer.from(isolated.output.digest), frame = Buffer.alloc(4 + name.length + 8);
    frame.writeUInt32BE(name.length); name.copy(frame, 4); frame.writeBigUInt64BE(BigInt(isolated.output.bytes), 4 + name.length);
    return Buffer.concat([header, json, frame, Buffer.alloc(isolated.output.bytes)]);
   }
  });
  await expect(malformed.master({ ...req, sourceDigest: input.digest }, store)).rejects.toThrow();
  await expect(client.master({ ...req, sourceDigest: input.digest, master: { ...req.master, loudness: { ...req.master.loudness, maxTruePeakDbfs: -100 } } }, store)).rejects.toMatchObject({ code: "true_peak" });
  await expect(runMaster(source, { ...req, master: { ...req.master, width: 3840, height: 2160 } })).rejects.toMatchObject({ code: "cannot_upscale" });
  await expect(client.master({ ...req, sourceDigest: input.digest, master: { ...req.master, fps: 25 } }, store)).rejects.toMatchObject({ code: "rate_differs" });
  await expect(client.master({ ...req, sourceDigest: input.digest, master: { ...req.master, width: 1280, height: 700 } }, store)).rejects.toMatchObject({ code: "aspect_differs" });
  const mix = join(dir, "mix.m4a");
  const makeMix = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3", "-c:a", "aac", "-ac", "1", mix]);
  if (makeMix.status !== 0) throw new Error(makeMix.stderr.toString());
  const mixInput = await store.put(mix, "audio/mp4");
  const sound = await client.master({ ...req, sourceDigest: mixInput.digest, master: { ...req.master, kind: "sound", container: "wav", codec: "pcm_s24le", width: null, height: null, fps: null, sampleRate: 44100, channels: 1 } }, store);
  expect(sound.output.facts.sampleRate).toBe(44100);
  expect(sound.output.facts.channels).toBe(1);
  // AAC priming and padding differ between ffmpeg builds, so the program length is bounded by one AAC frame and the master is checked against the decoded source, not a literal.
  expect(Math.abs(sound.probe.sampleCount! - 144000)).toBeLessThanOrEqual(1152);
  const expectedMasterSamples = (sourceSamples: number) => Math.round(sourceSamples * 44100 / 48000);
  expect(Math.abs(sound.output.facts.sampleCount! - expectedMasterSamples(sound.probe.sampleCount!))).toBeLessThanOrEqual(1);
  for (const [container, codec] of [["m4a", "aac"], ["mp3", "mp3"]] as const) {
   const encoded = await client.master({ ...req, sourceDigest: mixInput.digest, master: { ...req.master, kind: "sound", container, codec, width: null, height: null, fps: null, sampleRate: 44100, channels: 1 } }, store);
   expect(encoded.output.facts.audioCodec).toBe(codec);
   expect(encoded.output.facts.sampleCount).not.toBeNull();
   // The source's playable samples are decoded (a 3 s, 48 kHz program), and the master's are checked against them in the worker.
   expect(Math.abs(encoded.probe.sampleCount! - 144000)).toBeLessThanOrEqual(1152);
   const expectedSamples = expectedMasterSamples(encoded.probe.sampleCount!);
   if (container === "mp3") expect(Math.abs(encoded.output.facts.sampleCount! - expectedSamples)).toBeLessThanOrEqual(MASTER_MP3_SAMPLE_ALLOWANCE);
   else expect(Math.abs(encoded.output.facts.sampleCount! - expectedSamples)).toBeLessThanOrEqual(1);
  }
  const silentPicture = join(dir, "silent.mp4");
  const makeSilent = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=black:s=320x180:r=30:d=1", "-an", "-c:v", "libx264", silentPicture]);
  if (makeSilent.status !== 0) throw new Error(makeSilent.stderr.toString());
  const silent = await store.put(silentPicture, "video/mp4");
  await expect(client.master({ ...req, sourceDigest: silent.digest }, store)).rejects.toMatchObject({ code: "source_unreadable" });
 } finally { await rm(dir, { recursive: true, force: true }); }
}, 120000);

it("refuses an MP3 master whose playable sound is cut short, though its stream metadata still claims the full length", async () => {
 const dir = await mkdtemp(join(tmpdir(), "master-mp3-cut-"));
 try {
  const source = join(dir, "mix.m4a");
  const makeMix = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3", "-c:a", "aac", "-ac", "1", source]);
  if (makeMix.status !== 0) throw new Error(makeMix.stderr.toString());
  const req: MasterRequest = { sourceDigest: `sha256:${createHash("sha256").update(await readFile(source)).digest("hex")}`, master: { kind: "sound", container: "mp3", codec: "mp3", width: null, height: null, fps: null, sampleRate: 44100, channels: 1, programFrames: 90, loudness: { targetLufs: -22.5, toleranceLu: 50, maxLoudnessRangeLu: null, maxTruePeakDbfs: 0 } } };
  const kept = await runMaster(source, req);
  expect(Math.abs(kept.output.facts.sampleCount! - 132300)).toBeLessThanOrEqual(MASTER_MP3_SAMPLE_ALLOWANCE);
  // The master tool never overwrites: each run starts from a directory without the first run's output.
  await rm(join(dir, "master-output.mp3"));
  let claimed = "";
  const truncating: typeof runToolCommand = async (registry, tool, id, params, workspace) => {
   const result = await runToolCommand(registry, tool, id, params, workspace);
   if (id === "master-sound-mp3") {
    const file = join(workspace.directory, String(params.output));
    const bytes = await readFile(file);
    await writeFile(file, bytes.subarray(0, Math.floor(bytes.length / 2)));
    claimed = spawnSync("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=duration", "-of", "csv=p=0", file]).stdout.toString().trim();
   }
   return result;
  };
  await expect(runMaster(source, req, truncating)).rejects.toMatchObject({ code: "frames_differ" });
  // The stream's own duration still says 3 seconds: it is the decoded sound that catches the cut.
  expect(Number(claimed)).toBeGreaterThan(2.9);
 } finally { await rm(dir, { recursive: true, force: true }); }
}, 120000);
