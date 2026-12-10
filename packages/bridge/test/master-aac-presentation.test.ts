import { expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, realpathSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, isAbsolute, join } from "node:path";
import { FileSystemArtifactStore } from "../../core/src/store.ts";
import { IsolatedMediaClient } from "../src/isolated-media.ts";
import { localInspectionRunner } from "../src/local-inspection.ts";
import { readAacPresentation } from "../src/inspection/container.ts";
import { runMaster } from "../src/inspection/master.ts";
import type { MasterRequest } from "../src/inspection/master-contract.ts";
import { loadStudioToolRegistry } from "../../pipeline/src/hosted/studio/tools.ts";
import { buildToolCommand, runToolCommand } from "../src/tool-command.ts";

type ProbeStream = {
 index: number;
 id?: string;
 start_pts?: number;
 codec_type: string;
 codec_name: string;
 sample_rate?: string;
 duration_ts?: number;
 time_base?: string;
 start_time?: string;
};
type Probe = { streams: ProbeStream[] };

function command(executable: string, args: string[]): Buffer {
 const result = spawnSync(executable, args, { maxBuffer: 4 * 1024 * 1024 });
 if (result.error) throw result.error;
 if (result.status !== 0) throw new Error(`${executable} failed: ${result.stderr.toString()}`);
 return result.stdout;
}

function probe(path: string): Probe {
 return JSON.parse(command("ffprobe", ["-v", "error", "-show_streams", "-of", "json", path]).toString()) as Probe;
}

function audioStream(path: string): ProbeStream {
 const stream = probe(path).streams.find(item => item.codec_type === "audio");
 if (!stream) throw new Error("fixture has no audio stream");
 return stream;
}

function presentationSamples(stream: ProbeStream): number {
 const match = /^(\d+)\/(\d+)$/.exec(stream.time_base ?? "");
 if (!match || !stream.duration_ts || !stream.sample_rate) throw new Error("fixture has no audio timing");
 return stream.duration_ts * Number(match[1]) * Number(stream.sample_rate) / Number(match[2]);
}

function makeAac(path: string, sampleRate: number, samples: number): void {
 command("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=${sampleRate}:duration=3`, "-af", `apad=whole_len=${samples},atrim=end_sample=${samples}`, "-c:a", "aac", "-ac", "1", "-movie_timescale", String(sampleRate), "-movflags", "+faststart", path]);
 expect(presentationSamples(audioStream(path))).toBe(samples);
}

async function requestFor(source: string, container: "m4a" | "wav", sampleRate = 44100): Promise<MasterRequest> {
 return {
  sourceDigest: `sha256:${createHash("sha256").update(await readFile(source)).digest("hex")}`,
  master: {
   kind: "sound", container, codec: container === "m4a" ? "aac" : "pcm_s24le",
   width: null, height: null, fps: null, sampleRate, channels: 1, programFrames: 90,
   loudness: { targetLufs: -22.5, toleranceLu: 50, maxLoudnessRangeLu: null, maxTruePeakDbfs: 0 }
  }
 };
}

async function inWorkspace(test: (directory: string) => Promise<void>): Promise<void> {
 const directory = await mkdtemp(join(tmpdir(), "master-aac-presentation-"));
 try { await test(directory); }
 finally { await rm(directory, { recursive: true, force: true }); }
}

async function cutLastPacket(path: string): Promise<void> {
 const data = JSON.parse(command("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_packets", "-show_entries", "packet=pos,size", "-of", "json", path]).toString()) as { packets: Array<{ pos: string; size: string }> };
 const packet = data.packets.at(-1);
 if (!packet) throw new Error("fixture has no AAC packets");
 const start = Number(packet.pos), size = Number(packet.size);
 const bytes = await readFile(path);
 const cut = start + size - 1;
 if (!Number.isSafeInteger(start) || !Number.isSafeInteger(size) || size < 2 || cut >= bytes.length || cut <= start) throw new Error("fixture's final AAC packet cannot be truncated");
 await writeFile(path, bytes.subarray(0, cut));
}

function boxAt(bytes: Buffer, ...path: string[]): number {
 let start = 0, end = bytes.length;
 for (const type of path) {
  let found = -1;
  for (let offset = start; offset + 8 <= end;) {
   const size = bytes.readUInt32BE(offset);
   if (size < 8 || offset + size > end) throw new Error("invalid synthetic MP4 box");
   if (bytes.toString("ascii", offset + 4, offset + 8) === type) { found = offset; break; }
   offset += size;
  }
  if (found < 0) throw new Error(`fixture is missing ${type}`);
  const size = bytes.readUInt32BE(found);
  start = found + 8;
  end = found + size;
 }
 return start - 8;
}

it("measures the entire decode when loudness is trimmed", async () => {
 await inWorkspace(async directory => {
  const source = join(directory, "full.wav");
  command("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3", "-c:a", "pcm_s24le", source]);
  const digest = `sha256:${createHash("sha256").update(await readFile(source)).digest("hex")}`;
  const graph = "[0:a:0]asplit=2[count_in][loud_in];[count_in]astats=measure_perchannel=none:measure_overall=Number_of_samples[count];[loud_in]atrim=end_sample=48000,ebur128=peak=true[loud]";
  const result = await runToolCommand(loadStudioToolRegistry(), "ffmpeg", "loudness", { input: "full.wav", graph }, {
   directory, resolveInput: async () => ({ path: source, digest, mediaType: "audio/wav" })
  });
  expect(result.exitCode).toBe(0);
  expect(result.argv).toContain("-xerror");
  expect(result.stderr.toString()).toMatch(/Number of samples:\s*144000\b/);
 });
}, 120000);

it("masters 144000 presented AAC samples to exactly 132300 AAC and WAV samples", async () => {
 await inWorkspace(async directory => {
  const source = join(directory, "source.m4a");
  makeAac(source, 48000, 144000);
  const original = await readFile(source);
  for (const container of ["m4a", "wav"] as const) {
   const result = await runMaster(source, await requestFor(source, container));
   expect(result.probe.sampleRate).toBe(48000);
   expect(result.probe.sampleCount).toBe(144000);
   expect(result.output.facts.sampleRate).toBe(44100);
   expect(result.output.facts.sampleCount).toBe(132300);
  }
  expect(await readFile(source)).toEqual(original);
  expect(presentationSamples(audioStream(source))).toBe(144000);
 });
}, 120000);

it("preserves the exact sample count across AAC frame boundaries and resampling", async () => {
 await inWorkspace(async directory => {
  const source = join(directory, "source.wav");
  const aac = join(directory, "master-output.m4a");
  const wav = join(directory, "master-output.wav");
  for (const samples of [134143, 134144, 134145]) {
   command("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-af", `atrim=end_sample=${samples}`, "-c:a", "pcm_s16le", source]);
   const encoded = await runMaster(source, await requestFor(source, "m4a", 48000));
   expect(encoded.probe.sampleCount).toBe(samples);
   expect(encoded.output.facts.sampleCount).toBe(samples);
   const converted = await runMaster(aac, await requestFor(aac, "wav", 44100));
   expect(converted.output.facts.sampleCount).toBe(Math.round(samples * 44100 / 48000));
   await rm(aac);
   await rm(wav);
  }
 });
}, 120000);

it("uses the first audio stream when a second AAC stream has a different length", async () => {
 await inWorkspace(async directory => {
  const source = join(directory, "two-tracks.m4a");
  command("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3", "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=48000:duration=4", "-map", "0:a:0", "-map", "1:a:0", "-c:a", "aac", "-ac", "1", "-movie_timescale", "48000", "-movflags", "+faststart", source]);
  const streams = probe(source).streams.filter(item => item.codec_type === "audio");
  expect(streams.map(presentationSamples)).toEqual([144000, 192000]);
  const result = await runMaster(source, await requestFor(source, "wav"));
  expect(result.probe.sampleCount).toBe(144000);
  expect(result.output.facts.sampleCount).toBe(132300);
 });
}, 120000);

it("rejects a source cut inside its last AAC packet even when its original duration is still reported", async () => {
 await inWorkspace(async directory => {
  const source = join(directory, "source.m4a");
  makeAac(source, 48000, 144000);
  const before = audioStream(source);
  await cutLastPacket(source);
  const after = audioStream(source);
  expect(after.duration_ts).toBe(before.duration_ts);
  expect(after.time_base).toBe(before.time_base);
  expect(presentationSamples(after)).toBe(144000);
  await expect(runMaster(source, await requestFor(source, "wav"))).rejects.toMatchObject({ code: expect.stringMatching(/^(source_unreadable|frames_differ)$/) });
 });
}, 120000);

it("rejects an AAC master cut inside its last packet even when its original duration is still reported", async () => {
 await inWorkspace(async directory => {
  const source = join(directory, "source.m4a");
  makeAac(source, 48000, 144000);
  const sourceBefore = await readFile(source);
  let corrupted = false;
  const truncateOutput: typeof runToolCommand = async (registry, tool, id, params, workspace) => {
   const result = await runToolCommand(registry, tool, id, params, workspace);
   if (id === "master-sound-aac" && result.exitCode === 0) {
    const output = join(workspace.directory, String(params.output));
    const before = audioStream(output);
    await cutLastPacket(output);
    const after = audioStream(output);
    expect(after.duration_ts).toBe(before.duration_ts);
    expect(after.time_base).toBe(before.time_base);
    expect(presentationSamples(after)).toBe(132300);
    corrupted = true;
   }
   return result;
  };
  await expect(runMaster(source, await requestFor(source, "m4a"), truncateOutput)).rejects.toMatchObject({ code: expect.stringMatching(/^(source_unreadable|frames_differ)$/) });
  expect(corrupted).toBe(true);
  expect(await readFile(source)).toEqual(sourceBefore);
  expect(presentationSamples(audioStream(source))).toBe(144000);
 });
}, 120000);

for (const samples of [132296, 132437]) {
 it(`rejects a clean ${samples}-sample AAC master in place of 132300 samples`, async () => {
  await inWorkspace(async directory => {
   const source = join(directory, "source.m4a");
   const replacement = join(directory, "replacement.m4a");
   makeAac(source, 48000, 144000);
   // The longer input pads the 3-second tone with real silence before AAC encoding.
   makeAac(replacement, 44100, samples);
   let substituted = false;
   const substituteOutput: typeof runToolCommand = async (registry, tool, id, params, workspace) => {
    const result = await runToolCommand(registry, tool, id, params, workspace);
    if (id === "master-sound-aac" && result.exitCode === 0) {
     await writeFile(join(workspace.directory, String(params.output)), await readFile(replacement));
     substituted = true;
    }
    return result;
   };
   await expect(runMaster(source, await requestFor(source, "m4a"), substituteOutput)).rejects.toMatchObject({ code: "frames_differ" });
   expect(substituted).toBe(true);
  });
 }, 120000);
}

it("retains the silent tail of a 132437-sample AAC source", async () => {
 await inWorkspace(async directory => {
  const source = join(directory, "source.m4a");
  makeAac(source, 44100, 132437);
  const result = await runMaster(source, await requestFor(source, "wav"));
  expect(result.probe.sampleCount).toBe(132437);
  expect(result.output.facts.sampleCount).toBe(132437);
  const pcm = command("ffmpeg", ["-v", "error", "-i", join(directory, "master-output.wav"), "-map", "0:a:0", "-f", "f32le", "-acodec", "pcm_f32le", "-"]);
  expect(pcm.length).toBe(132437 * 4);
  const rms = (from: number, to: number): number => {
   let sum = 0;
   for (let i = from; i < to; i++) sum += pcm.readFloatLE(i * 4) ** 2;
   return Math.sqrt(sum / (to - from));
  };
  const tone = rms(44100, 88200);
  expect(tone).toBeGreaterThan(0.001);
  expect(rms(132373, 132437)).toBeLessThan(tone * 0.25);
 });
}, 120000);

it("rejects missing, invalid, and forged source AAC probe timing", async () => {
 await inWorkspace(async directory => {
  const source = join(directory, "source.m4a");
  makeAac(source, 48000, 144000);
  const request = await requestFor(source, "wav");
  const changes: Array<(stream: ProbeStream) => void> = [
   stream => { delete stream.duration_ts; },
   stream => { stream.duration_ts = 0; },
   stream => { stream.duration_ts = -1; },
   stream => { stream.duration_ts = 1.5; },
   stream => { stream.duration_ts = 143999; },
   stream => { delete stream.time_base; },
   stream => { stream.time_base = "0/48000"; },
   stream => { stream.time_base = "1/0"; },
   stream => { stream.time_base = "1/48000junk"; },
   stream => { stream.time_base = "1/44100"; }
  ];
  for (const change of changes) {
   let modified = false;
   const forgeProbe: typeof runToolCommand = async (registry, tool, id, params, workspace) => {
    const result = await runToolCommand(registry, tool, id, params, workspace);
    if (id === "master-facts" && params.input === basename(source)) {
     const data = JSON.parse(result.stdout.toString()) as Probe;
     const audio = data.streams.find(item => item.codec_type === "audio");
     if (!audio) throw new Error("source probe has no AAC stream");
     change(audio);
     modified = true;
     return { ...result, stdout: Buffer.from(JSON.stringify(data)) };
    }
    return result;
   };
   await expect(runMaster(source, request, forgeProbe)).rejects.toMatchObject({ code: "source_unreadable" });
   expect(modified).toBe(true);
  }
 });
}, 120000);

it("rejects forged timing on the AAC output probe", async () => {
 await inWorkspace(async directory => {
  const source = join(directory, "source.m4a");
  makeAac(source, 48000, 144000);
  const request = await requestFor(source, "m4a");
  const changes: Array<(stream: ProbeStream) => void> = [
   stream => { stream.duration_ts = (stream.duration_ts ?? 0) - 1; },
   stream => { stream.time_base = "0/1"; },
   stream => { stream.start_pts = (stream.start_pts ?? 0) + 1; }
  ];
  for (const change of changes) {
   await rm(join(directory, "master-output.m4a"), { force: true });
   let modified = false;
   const forgeProbe: typeof runToolCommand = async (registry, tool, id, params, workspace) => {
    const result = await runToolCommand(registry, tool, id, params, workspace);
    if (id === "master-facts" && params.input === "master-output.m4a") {
     const data = JSON.parse(result.stdout.toString()) as Probe;
     const audio = data.streams.find(item => item.codec_type === "audio");
     if (!audio) throw new Error("output probe has no AAC stream");
     change(audio);
     modified = true;
     return { ...result, stdout: Buffer.from(JSON.stringify(data)) };
    }
    return result;
   };
   await expect(runMaster(source, request, forgeProbe)).rejects.toMatchObject({ code: "source_unreadable" });
   expect(modified).toBe(true);
  }
 });
}, 120000);

for (const kind of ["zero-sample-delta", "invalid-edit-rate"] as const) {
 it(`rejects AAC with ${kind} container timing`, async () => {
  await inWorkspace(async directory => {
   const source = join(directory, "source.m4a");
   makeAac(source, 48000, 144000);
   const bytes = await readFile(source);
   if (kind === "zero-sample-delta") {
    const stts = boxAt(bytes, "moov", "trak", "mdia", "minf", "stbl", "stts");
    if (bytes.readUInt32BE(stts + 12) < 1) throw new Error("fixture has no timing entries");
    bytes.writeUInt32BE(0, stts + 20);
   } else {
    const elst = boxAt(bytes, "moov", "trak", "edts", "elst");
    if (bytes.readUInt32BE(elst + 12) < 1) throw new Error("fixture has no edit entries");
    const version = bytes[elst + 8];
    if (version !== 0 && version !== 1) throw new Error("unexpected edit-list version");
    bytes.writeInt16BE(0, elst + (version === 0 ? 24 : 32));
   }
   await writeFile(source, bytes);
   await expect(runMaster(source, await requestFor(source, "wav"))).rejects.toMatchObject({ code: "source_unreadable" });
  });
 }, 120000);
}

for (const leading of [64, 500, 10976]) {
 it(`checks the independent demux clocks for a ${leading}-sample empty edit`, async () => {
  await inWorkspace(async directory => {
   const source = join(directory, "offset-control.mp4");
   const offset = ((leading + 1024) / 48000).toFixed(9);
   command("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=black:s=320x180:r=30:d=3", "-itsoffset", offset, "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3", "-map", "0:v:0", "-map", "1:a:0", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ac", "1", "-movie_timescale", "48000", "-movflags", "+faststart", source]);
   const audio = audioStream(source);
   const presentation = await readAacPresentation(source, (await stat(source)).size, Number(audio.id), 48000);
   expect(audio.start_pts).toBe(leading);
   expect(presentation.probeStartTicks).toBe(BigInt(leading));
   expect(audio.duration_ts).toBe(Number(presentation.probeDurationTicks));
   expect(presentation.playableSamples).toBe(145024);
   const request0 = await requestFor(source, "m4a", 48000);
   const request: MasterRequest = { ...request0, master: { ...request0.master, kind: "picture", container: "mp4", codec: "h264", width: 320, height: 180, fps: 30 } };
   for (const field of ["start_pts", "duration_ts"] as const) {
    let forged = false;
    const alter: typeof runToolCommand = async (registry, tool, id, params, workspace) => {
     const result = await runToolCommand(registry, tool, id, params, workspace);
     if (id === "master-facts" && params.input === basename(source)) {
      const data = JSON.parse(result.stdout.toString()) as Probe;
      const selected = data.streams.find(item => item.codec_type === "audio")!;
      selected[field] = (selected[field] ?? 0) + 1;
      forged = true;
      return { ...result, stdout: Buffer.from(JSON.stringify(data)) };
     }
     return result;
    };
    await expect(runMaster(source, request, alter)).rejects.toMatchObject({ code: "source_unreadable", detail: "AAC presentation clocks disagree" });
    expect(forged).toBe(true);
   }
   let reachedEncode = false;
   const stopBeforeEncode: typeof runToolCommand = async (registry, tool, id, params, workspace) => {
    if (id.startsWith("master-picture")) { reachedEncode = true; throw new Error("stopped after source verification"); }
    return runToolCommand(registry, tool, id, params, workspace);
   };
   const workerFfmpeg = ["/opt/homebrew/opt/ffmpeg-full/bin", "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].map(path => join(path, "ffmpeg")).find(path => { try { accessSync(path, constants.X_OK); return true; } catch { return false; } });
   if (!workerFfmpeg) throw new Error("worker ffmpeg unavailable");
   const pcm = command(realpathSync(workerFfmpeg), ["-nostdin", "-v", "error", "-xerror", "-i", source, "-map", "0:a:0", "-c:a", "pcm_s16le", "-f", "s16le", "pipe:1"]);
   expect(pcm.length).toBeGreaterThan(0); expect(pcm.length % 2).toBe(0);
   const decoded = pcm.length / 2;
   const eligible = decoded === presentation.playableSamples || decoded === presentation.decodedCapacity;
   const failure = await runMaster(source, request, stopBeforeEncode).catch(error => error);
   expect(failure).toMatchObject({ code: "source_unreadable", detail: eligible ? "stopped after source verification" : "AAC decoding did not cover the presentation" });
   expect(reachedEncode).toBe(eligible);
   if (leading === 64) {
    const badCount = presentation.playableSamples + 1;
    expect(badCount).toBeLessThan(presentation.decodedCapacity);
    let injected = false, reached = false;
    const alterCount: typeof runToolCommand = async (registry, tool, id, params, workspace) => {
     if (id.startsWith("master-picture")) { reached = true; throw new Error("unexpected encode"); }
     const result = await runToolCommand(registry, tool, id, params, workspace);
     if (id === "loudness" && result.exitCode === 0) {
      const text = result.stderr.toString();
      if (!/Number of samples:\s*\d+/.test(text)) throw new Error("missing sample count");
      injected = true;
      return { ...result, stderr: Buffer.from(text.replace(/Number of samples:\s*\d+/, `Number of samples: ${badCount}`)) };
     }
     return result;
    };
    await expect(runMaster(source, request, alterCount)).rejects.toMatchObject({ code: "source_unreadable", detail: "AAC decoding did not cover the presentation" });
    expect(injected).toBe(true); expect(reached).toBe(false);
   }
  });
 }, 120000);
}

it("rejects a shorter media edit even when the demux duration is unchanged", async () => {
 await inWorkspace(async directory => {
  const source = join(directory, "source.wav"), replacement = join(directory, "replacement.m4a");
  command("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3", "-af", "apad=whole_len=145024,atrim=end_sample=145024", "-c:a", "pcm_s24le", source]);
  command("ffmpeg", ["-v", "error", "-y", "-itsoffset", "0.25", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3", "-c:a", "aac", "-ac", "1", "-movie_timescale", "48000", "-movflags", "+faststart", replacement]);
  const before = audioStream(replacement);
  const bytes = await readFile(replacement);
  const edit = boxAt(bytes, "moov", "trak", "edts", "elst");
  expect(bytes[edit + 8]).toBe(0);
  expect(bytes.readUInt32BE(edit + 12)).toBe(2);
  const secondDuration = edit + 28;
  bytes.writeUInt32BE(bytes.readUInt32BE(secondDuration) - 1, secondDuration);
  const tkhd = boxAt(bytes, "moov", "trak", "tkhd");
  expect(bytes[tkhd + 8]).toBe(0);
  bytes.writeUInt32BE(bytes.readUInt32BE(tkhd + 28) - 1, tkhd + 28);
  await writeFile(replacement, bytes);
  const after = audioStream(replacement);
  expect(after.duration_ts).toBe(before.duration_ts);
  const presentation = await readAacPresentation(replacement, bytes.length, Number(after.id), 48000);
  expect(presentation.playableSamples).toBe(145023);
  let substituted = false;
  const substitute: typeof runToolCommand = async (registry, tool, id, params, workspace) => {
   const result = await runToolCommand(registry, tool, id, params, workspace);
   if (id === "master-sound-aac" && result.exitCode === 0) {
    await writeFile(join(workspace.directory, String(params.output)), bytes);
    substituted = true;
   }
   return result;
  };
  await expect(runMaster(source, await requestFor(source, "m4a", 48000), substitute)).rejects.toMatchObject({ code: "frames_differ" });
  expect(substituted).toBe(true);
 });
}, 120000);

it("refuses an offset picture when the encoder shifts its audio", async () => {
 await inWorkspace(async directory => {
  const source = join(directory, "offset.mp4");
  command("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=black:s=320x180:r=30:d=3", "-itsoffset", "0.25", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3", "-map", "0:v:0", "-map", "1:a:0", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ac", "1", "-movie_timescale", "48000", "-movflags", "+faststart", source]);
  const offset = (path: string): number => {
   const streams = probe(path).streams;
   const audio = streams.find(item => item.codec_type === "audio");
   const video = streams.find(item => item.codec_type === "video");
   if (!audio?.start_time || !video?.start_time) throw new Error("fixture is missing stream start times");
   return Number(audio.start_time) - Number(video.start_time);
  };
  const originalOffset = offset(source);
  expect(originalOffset).toBeGreaterThan(0.1);
  const soundRequest = await requestFor(source, "m4a", 48000);
  const request: MasterRequest = { ...soundRequest, master: { ...soundRequest.master, kind: "picture", container: "mp4", codec: "h264", width: 320, height: 180, fps: 30 } };
  await expect(runMaster(source, request)).rejects.toMatchObject({ code: "format_differs", message: "The master changed the relative audio and picture start." });
  expect(offset(join(directory, "master-output.mp4"))).not.toBe(originalOffset);
 });
}, 120000);

it("refuses a changed picture start independently of AAC presentation length", async () => {
 await inWorkspace(async directory => {
  const source = join(directory, "picture.mp4");
  command("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=black:s=320x180:r=30:d=3", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3", "-map", "0:v:0", "-map", "1:a:0", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ac", "2", "-movie_timescale", "48000", "-movflags", "+faststart", source]);
  const request0 = await requestFor(source, "m4a", 48000);
  const request: MasterRequest = { ...request0, master: { ...request0.master, kind: "picture", container: "mp4", codec: "h264", width: 320, height: 180, fps: 30, channels: 2 } };
  let forged = false;
  const alter: typeof runToolCommand = async (registry, tool, id, params, workspace) => {
   const result = await runToolCommand(registry, tool, id, params, workspace);
   if (id === "master-facts" && params.input === "master-output.mp4") {
    const data = JSON.parse(result.stdout.toString()) as Probe;
    const video = data.streams.find(item => item.codec_type === "video")!;
    video.start_pts = (video.start_pts ?? 0) + 1;
    forged = true;
    return { ...result, stdout: Buffer.from(JSON.stringify(data)) };
   }
   return result;
  };
  await expect(runMaster(source, request, alter)).rejects.toMatchObject({ code: "format_differs", message: "The master changed the relative audio and picture start." });
  expect(forged).toBe(true);
 });
}, 120000);

it("rejects truncated AAC through the isolated client without publishing an artifact", async () => {
 await inWorkspace(async directory => {
  const source = join(directory, "source.m4a");
  makeAac(source, 48000, 144000);
  const inputStore = new FileSystemArtifactStore(join(directory, "inputs"));
  const validOutputs = new FileSystemArtifactStore(join(directory, "valid-outputs"));
  const client = new IsolatedMediaClient(inputStore, { localRunner: localInspectionRunner() });
  const validInput = await inputStore.put(source, "audio/mp4");
  const request = { ...await requestFor(source, "wav"), sourceDigest: validInput.digest };
  const valid = await client.master(request, validOutputs);
  expect(valid.probe.sampleCount).toBe(144000);
  expect(valid.output.facts.sampleCount).toBe(132300);
  expect(await validOutputs.verify(valid.output.digest)).toBe(true);

  await cutLastPacket(source);
  expect(presentationSamples(audioStream(source))).toBe(144000);
  const truncatedInput = await inputStore.put(source, "audio/mp4");
  expect(await inputStore.verify(truncatedInput.digest)).toBe(true);
  const outputDirectory = join(directory, "truncated-outputs");
  await mkdir(outputDirectory);
  const outputs = new FileSystemArtifactStore(outputDirectory);
  await expect(client.master({ ...request, sourceDigest: truncatedInput.digest }, outputs)).rejects.toMatchObject({ code: expect.stringMatching(/^(source_unreadable|frames_differ)$/) });
  expect(await readdir(outputDirectory)).toEqual([]);
 });
}, 120000);

it("does not publish an isolated result when the encoded AAC output is truncated", async () => {
 await inWorkspace(async directory => {
  const source = join(directory, "source.m4a");
  makeAac(source, 48000, 144000);
  const inputs = new FileSystemArtifactStore(join(directory, "inputs"));
  const input = await inputs.put(source, "audio/mp4");
  const outputDirectory = join(directory, "outputs");
  await mkdir(outputDirectory);
  const outputStore = new FileSystemArtifactStore(outputDirectory);
  let truncated = false;
  const client = new IsolatedMediaClient(inputs, { localRunner: async (_operation, metadata, bytes) => {
   const worker = join(directory, "worker");
   await mkdir(worker, { mode: 0o700 });
   const workerSource = join(worker, "source.m4a");
   await writeFile(workerSource, bytes);
   const corrupt: typeof runToolCommand = async (registry, tool, id, params, workspace) => {
    const result = await runToolCommand(registry, tool, id, params, workspace);
    if (id === "master-sound-aac" && result.exitCode === 0) {
     await cutLastPacket(join(workspace.directory, String(params.output)));
     truncated = true;
    }
    return result;
   };
   await runMaster(workerSource, metadata as MasterRequest, corrupt);
   throw new Error("truncated master was unexpectedly accepted");
  } });
  const request = { ...await requestFor(source, "m4a"), sourceDigest: input.digest };
  const error = await client.master(request, outputStore).catch((caught) => caught);
  expect(truncated, `${error?.message}: ${error?.detail}`).toBe(true);
  expect(error).toMatchObject({ code: expect.stringMatching(/^(source_unreadable|frames_differ)$/) });
  expect(await readdir(outputDirectory)).toEqual([]);
 });
}, 120000);

it.skipIf(!process.env.TEST_MASTER_FFMPEG_DIR)("masters and rejects truncated AAC with the selected ffmpeg binaries", async () => {
 const binaryDirectory = process.env.TEST_MASTER_FFMPEG_DIR;
 if (!binaryDirectory || !isAbsolute(binaryDirectory)) throw new Error("TEST_MASTER_FFMPEG_DIR must be an absolute directory");
 for (const binary of ["ffmpeg", "ffprobe"]) await access(join(binaryDirectory, binary), constants.X_OK);
 const ffmpegVersion = command(join(binaryDirectory, "ffmpeg"), ["-version"]).toString().split("\n")[0]!;
 const ffprobeVersion = command(join(binaryDirectory, "ffprobe"), ["-version"]).toString().split("\n")[0]!;
 expect(ffmpegVersion).toMatch(/^ffmpeg version /);
 expect(ffprobeVersion).toMatch(/^ffprobe version /);
 await inWorkspace(async directory => {
  const source = join(directory, "source.m4a");
  makeAac(source, 48000, 144000);
  const invoked = new Set<string>();
  const versionedRunner: typeof runToolCommand = async (registry, tool, id, params, workspace) => {
   const built = await buildToolCommand(registry, tool, id, params, workspace);
   const process = spawnSync(built.argv[0]!, built.argv.slice(1), {
    cwd: workspace.directory, shell: false,
    env: { PATH: [binaryDirectory, "/usr/bin", "/bin"].join(delimiter), HOME: workspace.directory, TMPDIR: workspace.directory, LANG: "C" },
    timeout: Math.min(workspace.deadlineMs ?? built.command.timeoutMs, built.command.timeoutMs),
    maxBuffer: 4 * 1024 * 1024
   });
   if (process.error) throw process.error;
   if (process.status === null) throw new Error(`versioned ${tool} did not exit`);
   invoked.add(`${tool}/${id}`);
   return { tool: { id: tool, version: registry.byId[tool]!.version }, argv: built.argv, stdout: process.stdout, stderr: process.stderr, exitCode: process.status, outputs: built.outputs };
  };
  for (const container of ["m4a", "wav"] as const) {
   const result = await runMaster(source, await requestFor(source, container), versionedRunner);
   expect(result.probe.sampleCount).toBe(144000);
   expect(result.output.facts.sampleCount).toBe(132300);
   expect(result.tool.version).toBe(ffmpegVersion);
  }
  expect(invoked.has("ffprobe/master-facts")).toBe(true);
  expect(invoked.has("ffmpeg/master-sound-aac")).toBe(true);
  expect(invoked.has("ffmpeg/master-sound-wav")).toBe(true);
  await rm(join(directory, "master-output.m4a"));
  await rm(join(directory, "master-output.wav"));

  const damagedSource = join(directory, "damaged.m4a");
  makeAac(damagedSource, 48000, 144000);
  const sourceBytes = (await readFile(damagedSource)).length;
  await cutLastPacket(damagedSource);
  expect((await readFile(damagedSource)).length).toBe(sourceBytes - 1);
  expect(presentationSamples(audioStream(damagedSource))).toBe(144000);
  await expect(runMaster(damagedSource, await requestFor(damagedSource, "wav"), versionedRunner)).rejects.toMatchObject({ code: expect.stringMatching(/^(source_unreadable|frames_differ)$/) });

  for (const samples of [132296, 132437]) {
   const replacement = join(directory, `replacement-${samples}.m4a`);
   makeAac(replacement, 44100, samples);
   let replaced = false;
   const substitute: typeof runToolCommand = async (registry, tool, id, params, workspace) => {
    const result = await versionedRunner(registry, tool, id, params, workspace);
    if (id === "master-sound-aac" && result.exitCode === 0) {
     await writeFile(join(workspace.directory, String(params.output)), await readFile(replacement));
     replaced = true;
    }
    return result;
   };
   await expect(runMaster(source, await requestFor(source, "m4a"), substitute)).rejects.toMatchObject({ code: "frames_differ" });
   expect(replaced).toBe(true);
   await rm(join(directory, "master-output.m4a"));
  }

  let truncatedOutput = false;
  const truncateOutput: typeof runToolCommand = async (registry, tool, id, params, workspace) => {
   const result = await versionedRunner(registry, tool, id, params, workspace);
   if (id === "master-sound-aac" && result.exitCode === 0) {
    const output = join(workspace.directory, String(params.output));
    const size = (await readFile(output)).length;
    await cutLastPacket(output);
    if ((await readFile(output)).length !== size - 1) throw new Error("fixture did not truncate one output byte");
    if (presentationSamples(audioStream(output)) !== 132300) throw new Error("truncated output lost its original duration");
    truncatedOutput = true;
   }
   return result;
  };
  await expect(runMaster(source, await requestFor(source, "m4a"), truncateOutput)).rejects.toMatchObject({ code: expect.stringMatching(/^(source_unreadable|frames_differ)$/) });
  expect(truncatedOutput).toBe(true);
 });
}, 120000);
