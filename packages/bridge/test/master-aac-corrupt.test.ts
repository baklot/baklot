import { expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileSystemArtifactStore } from "../../core/src/store.ts";
import { readAacPresentation } from "../src/inspection/container.ts";
import { runMaster } from "../src/inspection/master.ts";
import type { MasterRequest } from "../src/inspection/master-contract.ts";
import { IsolatedMediaClient } from "../src/isolated-media.ts";
import { localInspectionRunner } from "../src/local-inspection.ts";
import { runToolCommand, type StudioCommandResult } from "../src/tool-command.ts";

function command(executable: string, args: readonly string[]): Buffer {
 const result = spawnSync(executable, args, { maxBuffer: 4 * 1024 * 1024 });
 if (result.error) throw result.error;
 if (result.status !== 0) throw new Error(`${executable} failed: ${result.stderr.toString()}`);
 return result.stdout;
}

function boxes(bytes: Buffer): Array<{ type: string; start: number; end: number }> {
 const result = [];
 for (let start = 0; start < bytes.length;) {
  if (start + 8 > bytes.length) throw new Error("truncated fixture box header");
  const size = bytes.readUInt32BE(start);
  if (size < 8 || start + size > bytes.length) throw new Error("invalid fixture box extent");
  result.push({ type: bytes.toString("ascii", start + 4, start + 8), start, end: start + size });
  start += size;
 }
 return result;
}

it("refuses a damaged AAC packet at strict loudness decoding without publishing a master", async () => {
 const directory = await mkdtemp(join(tmpdir(), "master-aac-corrupt-"));
 try {
  const validPath = join(directory, "valid.m4a");
  command("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3", "-af", "apad=whole_len=144000,atrim=end_sample=144000", "-c:a", "aac", "-ac", "1", "-movie_timescale", "48000", "-movflags", "+faststart", validPath]);
  const original = await readFile(validPath);
  const packetData = JSON.parse(command("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_packets", "-show_entries", "packet=pos,size", "-of", "json", validPath]).toString()) as { packets: Array<{ pos: string; size: string }> };
  const packet = packetData.packets[30];
  if (!packet) throw new Error("fixture has too few AAC packets");
  const start = Number(packet.pos), size = Number(packet.size), changed = start + 2;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(size) || size < 3) throw new Error("invalid fixture packet extent");
  const data = boxes(original).find((box) => box.type === "mdat");
  if (!data || start < data.start + 8 || start + size > data.end) throw new Error("fixture packet lies outside mdat");
  if (original[changed] === 0) throw new Error("fixture's damaged byte is already zero");
  const damaged = Buffer.from(original);
  damaged[changed] = 0;
  const damagedPath = join(directory, "damaged.m4a");
  await writeFile(damagedPath, damaged);
  expect(damaged.length).toBe(original.length);
  expect(boxes(damaged)).toEqual(boxes(original));
  expect(damaged.subarray(0, changed)).toEqual(original.subarray(0, changed));
  expect(damaged.subarray(changed + 1)).toEqual(original.subarray(changed + 1));

  const inputs = new FileSystemArtifactStore(join(directory, "inputs"));
  const validInput = await inputs.put(validPath, "audio/mp4");
  const request: MasterRequest & { readonly sourceDigest: typeof validInput.digest } = {
   sourceDigest: validInput.digest,
   master: {
    kind: "sound", container: "wav", codec: "pcm_s24le", width: null, height: null, fps: null,
    sampleRate: 44100, channels: 1, programFrames: 90,
    loudness: { targetLufs: -22.5, toleranceLu: 50, maxLoudnessRangeLu: null, maxTruePeakDbfs: 0 },
   },
  };
  const client = new IsolatedMediaClient(inputs, { localRunner: localInspectionRunner() });
  const validOutputs = new FileSystemArtifactStore(join(directory, "valid-outputs"));
  const valid = await client.master(request, validOutputs);
  expect(valid.probe.sampleCount).toBe(144000);
  expect(await validOutputs.verify(valid.output.digest)).toBe(true);

  const digest = `sha256:${createHash("sha256").update(damaged).digest("hex")}` as const;
  const damagedRequest = { ...request, sourceDigest: digest };
  const observed: Array<{ command: string; result: StudioCommandResult }> = [];
  const trace: typeof runToolCommand = async (registry, tool, id, params, workspace, options) => {
   const result = await runToolCommand(registry, tool, id, params, workspace, options);
   observed.push({ command: `${tool}/${id}`, result });
   return result;
  };
  await expect(runMaster(damagedPath, damagedRequest, trace)).rejects.toMatchObject({ code: "source_unreadable" });
  expect(observed.map((entry) => entry.command)).toEqual(["ffprobe/master-facts", "ffmpeg/loudness"]);
  const probe = observed[0]!.result, loudness = observed[1]!.result;
  expect(probe.exitCode).toBe(0);
  const facts = JSON.parse(probe.stdout.toString()) as { streams: Array<{ codec_type: string; codec_name: string; id: string; nb_read_frames: string }> };
  const audio = facts.streams.find((stream) => stream.codec_type === "audio");
  expect(audio?.codec_name).toBe("aac");
  const validTiming = await readAacPresentation(validPath, original.length, Number(audio!.id), 48000);
  const damagedTiming = await readAacPresentation(damagedPath, damaged.length, Number(audio!.id), 48000);
  expect(damagedTiming).toEqual(validTiming);
  expect(Number(audio!.nb_read_frames)).toBe(damagedTiming.decodedFrames);
  expect(loudness.argv).toContain("-xerror");
  expect(loudness.exitCode).not.toBe(0);

  // Reproduce the previous permissive command using the same reviewed graph and input.
  const withoutStrict = loudness.argv.filter((part) => part !== "-xerror");
  const permissive = spawnSync(withoutStrict[0]!, withoutStrict.slice(1), { cwd: directory, maxBuffer: 4 * 1024 * 1024 });
  if (permissive.error) throw permissive.error;
  expect(permissive.status).toBe(0);
  expect(permissive.stderr.toString()).toMatch(/Number of samples:\s*144000\b/);

  const damagedInput = await inputs.put(damagedPath, "audio/mp4");
  expect(String(damagedInput.digest)).toBe(digest);
  const outputDirectory = join(directory, "damaged-outputs");
  await mkdir(outputDirectory);
  const outputs = new FileSystemArtifactStore(outputDirectory);
  await expect(client.master({ ...request, sourceDigest: damagedInput.digest }, outputs)).rejects.toMatchObject({ code: "source_unreadable" });
  expect(await readdir(outputDirectory)).toEqual([]);
 } finally {
  await rm(directory, { recursive: true, force: true });
 }
}, 120000);
