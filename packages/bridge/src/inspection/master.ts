import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { loadStudioToolRegistry } from "../../../pipeline/src/hosted/studio/tools.ts";
import { runToolCommand, type StudioCommandInput } from "../tool-command.ts";
import type { ArtifactDigest } from "../../../core/src/domain.ts";

import { readAacPresentation } from "./container.ts";
import { loudnessRangeOf, shortTermLoudnessOf } from "./loudness-range.ts";
import { masterSoundLengthDifference, type MasterFacts, type MasterFailureCode, type MasterLoudness, type MasterOutcome, type MasterRequest } from "./master-contract.ts";
export class MasterError extends Error {
 readonly detail?: string;
 constructor(readonly code: MasterFailureCode, message: string, detail?: string) {
  const publicMessage = code === "source_unreadable" ? "The finished program could not be read." : code === "worker_unavailable" ? "The studio's media tool did not answer." : code === "too_long" ? "It is longer than the studio can master yet." : message;
  super(publicMessage);
  const internalDetail = detail ?? (message === publicMessage ? undefined : message);
  if (internalDetail !== undefined) this.detail = internalDetail;
  this.name = "MasterError";
 }
}

export function masterOutputPath(source: string, request: MasterRequest): string {
 const ext = request.master.kind === "picture" ? "mp4" : request.master.container === "m4a" ? "m4a" : request.master.container === "mp3" ? "mp3" : "wav";
 return join(dirname(source), `master-output.${ext}`);
}

/** Runs inside the decoder after the source digest has been verified. */
export async function runMaster(path: string, request: MasterRequest, runCommand: typeof runToolCommand = runToolCommand): Promise<MasterOutcome> {
 const m = request?.master;
 if (!m || !/^sha256:[0-9a-f]{64}$/.test(request.sourceDigest) || !Number.isSafeInteger(m.programFrames) || m.programFrames < 1 || !m.loudness || !Number.isFinite(m.loudness.targetLufs) || !Number.isFinite(m.loudness.toleranceLu) || m.loudness.toleranceLu < 0 || !Number.isFinite(m.loudness.maxTruePeakDbfs) || (m.loudness.maxLoudnessRangeLu !== null && (!Number.isFinite(m.loudness.maxLoudnessRangeLu) || m.loudness.maxLoudnessRangeLu < 0)) || !Number.isSafeInteger(m.sampleRate) || m.sampleRate < 1 || !Number.isSafeInteger(m.channels) || m.channels < 1 || (m.kind === "picture" && m.channels > 2) || !["picture", "sound"].includes(m.kind)) throw new MasterError("source_unreadable", "Invalid master request");
 if (m.programFrames > 216000) throw new MasterError("too_long", "Program exceeds frame limit");
 const info = await stat(path).catch(() => null);
 if (!info?.isFile() || info.size < 1) throw new MasterError("source_unreadable", "Program is missing");
 if (info.size > 2 * 1024 ** 3) throw new MasterError("too_long", "Program exceeds media limit");
 const inputFile = await open(path, "r");
 const header = Buffer.alloc(12);
 try { await inputFile.read(header, 0, header.length, 0); } finally { await inputFile.close(); }
 const mediaType = header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "WAVE" ? "audio/wav" :
  header.toString("ascii", 0, 3) === "ID3" || (header[0] === 0xff && (header[1]! & 0xe0) === 0xe0) ? "audio/mpeg" :
   m.kind === "picture" ? "video/mp4" : "audio/mp4";
 const inputs = new Map<string, StudioCommandInput>([[basename(path), { path, digest: request.sourceDigest, mediaType }]]);
 const workspace = { directory: dirname(path), resolveInput: async (name: string) => inputs.get(name) ?? null, deadlineMs: 1800000 };
 const registry = loadStudioToolRegistry();
 const run = async (tool: "ffmpeg" | "ffprobe", id: string, params: Record<string, string | number>) => {
  try {
   const result = await runCommand(registry, tool, id, params, workspace);
   if (result.exitCode !== 0) throw new MasterError("source_unreadable", `${tool} failed`, result.stderr.toString("utf8").slice(-1000));
   return result;
  } catch (error) {
   if (error instanceof MasterError) throw error;
   const detail = error instanceof Error ? error.message : String(error);
   throw new MasterError(/timed out/i.test(detail) ? "too_long" : /ENOENT|spawn/i.test(detail) ? "worker_unavailable" : "source_unreadable", detail);
  }
 };
 const measure = async (file: string): Promise<{ facts: MasterFacts; loudness: MasterLoudness; probeCommand: string; loudnessCommand: string; trim: number | null; fullTailTiming: boolean; relativeStart: { numerator: bigint; denominator: bigint } | null }> => {
  const probe = await run("ffprobe", "master-facts", { input: basename(file) });
  type Stream = { id?: string; profile?: string; time_base?: string; start_pts?: number; duration_ts?: number; codec_type?: string; codec_name?: string; avg_frame_rate?: string; nb_read_frames?: string; width?: number; height?: number; sample_rate?: string; channels?: number };
  let parsed: unknown;
  try { parsed = JSON.parse(probe.stdout.toString("utf8")); } catch { throw new MasterError("source_unreadable", "Invalid probe output"); }
  if (!parsed || typeof parsed !== "object" || !("streams" in parsed) || !Array.isArray(parsed.streams) || !parsed.streams.every(stream => stream && typeof stream === "object")) throw new MasterError("source_unreadable", "Invalid probe streams");
  // ffprobe's JSON fields are checked at each use below.
  const data = parsed as { streams: Stream[]; format?: { format_name?: string } };
  const video = data.streams.find(s => s.codec_type === "video");
  const audio = data.streams.find(s => s.codec_type === "audio");
  if (!audio || !audio.codec_name || !Number(audio.sample_rate) || !Number(audio.channels)) throw new MasterError("source_unreadable", "Program has no readable audio");
  const streamStart = (stream: Stream): { numerator: bigint; denominator: bigint } => {
   const clock = /^(\d+)\/(\d+)$/.exec(stream.time_base ?? "");
   if (!clock || BigInt(clock[1]!) === 0n || BigInt(clock[2]!) === 0n || !Number.isSafeInteger(stream.start_pts)) throw new MasterError("source_unreadable", "Stream presentation start is unavailable");
   return { numerator: BigInt(stream.start_pts!) * BigInt(clock[1]!), denominator: BigInt(clock[2]!) };
  };
  const format = String(data.format?.format_name ?? "");
  const container = format.includes("mp4") || format.includes("mov") ? (video ? "mp4" : "m4a") : format.split(",")[0];
  if (!container) throw new MasterError("source_unreadable", "Program container is unavailable");
  let presentation: Awaited<ReturnType<typeof readAacPresentation>> | null = null;
  if (audio.codec_name === "aac") {
   const trackId = Number(audio.id);
   const rate = Number(audio.sample_rate);
   if (audio.profile !== "LC" || !Number.isSafeInteger(trackId) || trackId < 1 || !Number.isSafeInteger(rate) || rate < 1 || !Number.isSafeInteger(audio.duration_ts) || audio.duration_ts! < 1) throw new MasterError("source_unreadable", "AAC timing is unavailable");
   const clock = /^(\d+)\/(\d+)$/.exec(audio.time_base ?? "");
   if (!clock || BigInt(clock[1]!) === 0n || BigInt(clock[2]!) === 0n) throw new MasterError("source_unreadable", "AAC time base is invalid");
   try { presentation = await readAacPresentation(file, (await stat(file)).size, trackId, rate); }
   catch (error) { throw new MasterError("source_unreadable", "AAC presentation timing is invalid", error instanceof Error ? error.message : String(error)); }
   if (Number(audio.nb_read_frames) !== presentation.decodedFrames) throw new MasterError("source_unreadable", "AAC decoding did not account for every frame");
   if (!Number.isSafeInteger(audio.start_pts)) throw new MasterError("source_unreadable", "AAC presentation start is unavailable");
   const numerator = BigInt(clock[1]!) * presentation.mediaTimescale;
   const denominator = BigInt(clock[2]!);
   if (BigInt(audio.duration_ts!) * numerator !== presentation.probeDurationTicks * denominator ||
       BigInt(audio.start_pts!) * numerator !== presentation.probeStartTicks * denominator) throw new MasterError("source_unreadable", "AAC presentation clocks disagree");
  }
  let relativeStart: { numerator: bigint; denominator: bigint } | null = null;
  if (video && m.kind === "picture") {
   const a = presentation?.presentationStart ?? streamStart(audio), v = streamStart(video);
   relativeStart = { numerator: a.numerator * v.denominator - v.numerator * a.denominator, denominator: a.denominator * v.denominator };
  }
  const trim = presentation === null ? "" : `atrim=end_sample=${presentation.playableSamples},`;
  const graph = `[0:a:0]asplit=2[count_in][loud_in];[count_in]astats=measure_perchannel=none:measure_overall=Number_of_samples[count];[loud_in]${trim}ebur128=peak=true[loud]`;
  const loud = await run("ffmpeg", "loudness", { input: basename(file), graph });
  const summary = loud.stderr.toString("utf8").split("Summary:").at(-1) ?? "";
  const value = (pattern: RegExp): number => { const n = Number(pattern.exec(summary)?.[1]); if (!Number.isFinite(n)) throw new MasterError("source_unreadable", "Loudness summary is unavailable"); return n; };
  // EBU Tech 3342 section 5: a file-based range is measured on the signal followed by 1.5 s of silence (the latency of the loudness analysis window),
  // or the last 1.5 s of the program never reach a full window. Only the range is measured that way; the integrated loudness, peak and sample count read the actual samples above.
  const ranged = await run("ffmpeg", "loudness-range", { input: basename(file), graph: `[0:a:0]${trim}apad=pad_dur=1.5,ebur128` });
  const shortTerm = shortTermLoudnessOf(ranged.stderr.toString("utf8"));
  if (shortTerm.length === 0) throw new MasterError("source_unreadable", "Loudness range is unavailable");
  const loudness = { integratedLufs: value(/\bI:\s*(-?\d+(?:\.\d+)?)\s+LUFS/), loudnessRangeLu: loudnessRangeOf(shortTerm), truePeakDbfs: value(/\bPeak:\s*(-?\d+(?:\.\d+)?)\s+dBFS/) };
  const [num, den] = String(video?.avg_frame_rate ?? "0/1").split("/").map(Number);
  const frames = video ? Number(video.nb_read_frames) : null;
  if (video && (!Number.isSafeInteger(frames) || !frames || !den || !num)) throw new MasterError("source_unreadable", "Picture facts unavailable");
  if (frames !== null && frames > 216000) throw new MasterError("too_long", "Program exceeds frame limit");
  // The sound that plays: the samples the decoder produced, counted in the loudness pass. A stream's own duration counts an MP3's encoder delay and padding.
  const counted = /Number of samples:\s*(\d+)/.exec(loud.stderr.toString("utf8"))?.[1];
  const decoded = counted === undefined ? null : Number(counted);
  if (presentation !== null && decoded !== presentation.playableSamples && decoded !== presentation.decodedCapacity) throw new MasterError("source_unreadable", "AAC decoding did not cover the presentation");
  const sampleCount = presentation?.playableSamples ?? decoded;
  return { facts: { container, videoCodec: video?.codec_name ?? null, audioCodec: audio.codec_name, width: video?.width ?? null, height: video?.height ?? null, fps: video ? num! / den! : null, frames, sampleRate: Number(audio.sample_rate), channels: Number(audio.channels), sampleCount: sampleCount !== null && Number.isSafeInteger(sampleCount) && sampleCount > 0 ? sampleCount : null, ...loudness }, loudness, probeCommand: probe.argv.join(" "), loudnessCommand: loud.argv.join(" "), trim: presentation !== null && decoded !== presentation.playableSamples ? presentation.playableSamples : null, fullTailTiming: presentation?.fullTailTiming ?? false, relativeStart };
 };
 const words = (value: number) => new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 }).format(value);
 const source = await measure(path);
 const difference = m.loudness.targetLufs - source.loudness.integratedLufs;
 const gainDb = Math.abs(difference) <= 0.05 ? 0 : Math.round(difference * 100) / 100;
 if (source.loudness.truePeakDbfs + gainDb > m.loudness.maxTruePeakDbfs) throw new MasterError("true_peak", `Its loudest peak is ${words(source.loudness.truePeakDbfs + gainDb)} dB; the format allows ${words(m.loudness.maxTruePeakDbfs)} dB.`);
 if (m.loudness.maxLoudnessRangeLu !== null && source.loudness.loudnessRangeLu > m.loudness.maxLoudnessRangeLu) throw new MasterError("loudness_range", `Its loudness range is ${words(source.loudness.loudnessRangeLu)} LU; the format allows ${words(m.loudness.maxLoudnessRangeLu)}.`);
 if (m.kind === "picture") {
  if (!m.width || !m.height || !m.fps || !source.facts.width || !source.facts.height || !source.facts.fps) throw new MasterError("source_unreadable", "Picture facts unavailable");
  if (m.width > source.facts.width || m.height > source.facts.height) throw new MasterError("cannot_upscale", `It asks for ${m.width} by ${m.height}; the finished program is ${source.facts.width} by ${source.facts.height}, and the studio never enlarges a picture.`);
  if (m.width * source.facts.height !== m.height * source.facts.width) throw new MasterError("aspect_differs", "Its shape differs from the deliverable's. Change the deliverable instead.");
  if (m.fps !== source.facts.fps) throw new MasterError("rate_differs", `It asks for ${words(m.fps)} frames a second; the finished program runs at ${words(source.facts.fps)}.`);
 }
 const samePicture = m.kind === "picture" && m.width === source.facts.width && m.height === source.facts.height && source.facts.videoCodec === "h264";
 const sameAudio = source.facts.audioCodec === "aac" && source.facts.sampleRate === m.sampleRate && source.facts.channels === m.channels;
 const id = m.kind === "picture" ? samePicture ? sameAudio && gainDb === 0 && !(source.trim !== null && source.fullTailTiming) ? "master-picture-copy" : "master-picture-video-copy" : "master-picture" : `master-sound-${m.container === "m4a" ? "aac" : m.container}`;
 if (!["master-picture", "master-picture-copy", "master-picture-video-copy", "master-sound-aac", "master-sound-mp3", "master-sound-wav"].includes(id)) throw new MasterError("format_differs", "Unsupported master format");
 const output = masterOutputPath(path, request);
 const params: Record<string, string | number> = { input: basename(path), output: basename(output) };
 if (id !== "master-picture-copy") params["gain-filter"] = `${source.trim === null ? "" : `atrim=end_sample=${source.trim},`}volume=${gainDb}dB`;
 if (id === "master-picture") params["picture-filter"] = `scale=${m.width}:${m.height}:flags=lanczos,format=yuv420p`;
 if (m.kind === "sound") params["sample-rate"] = m.sampleRate;
 if (id !== "master-picture-copy") params.channels = m.channels;
 const encoded = await run("ffmpeg", id, params);
 const outInfo = await stat(output);
 if (!outInfo.isFile() || outInfo.size < 1 || outInfo.size > 2 * 1024 ** 3) throw new MasterError("too_long", "Invalid master output size");
 const hash = createHash("sha256"); for await (const chunk of createReadStream(output)) hash.update(chunk as Buffer);
 const digest = `sha256:${hash.digest("hex")}` as ArtifactDigest;
 const outputMediaType = m.kind === "picture" ? "video/mp4" : m.container === "m4a" ? "audio/mp4" : m.container === "mp3" ? "audio/mpeg" : "audio/wav";
 inputs.set(basename(output), { path: output, digest, mediaType: outputMediaType });
 const measured = await measure(output);
 if (m.kind === "picture" && (source.relativeStart === null || measured.relativeStart === null || source.relativeStart.numerator * measured.relativeStart.denominator !== measured.relativeStart.numerator * source.relativeStart.denominator)) throw new MasterError("format_differs", "The master changed the relative audio and picture start.");
 if (m.kind === "picture" && measured.facts.frames !== m.programFrames) throw new MasterError("frames_differ", `It runs ${words(measured.facts.frames ?? 0)} frames; the cut runs ${words(m.programFrames)}.`);
 const length = masterSoundLengthDifference(source.facts, measured.facts);
 if (length === null) throw new MasterError("source_unreadable", "The playable length of the sound could not be measured.");
 if (Math.abs(length.actual - length.expected) > length.allowed) throw new MasterError("frames_differ", `Its sound plays ${(length.actual / measured.facts.sampleRate).toFixed(2)} seconds; the finished program plays ${(length.expected / measured.facts.sampleRate).toFixed(2)}.`);
 if (measured.facts.container !== m.container || measured.facts.audioCodec !== (m.kind === "picture" ? "aac" : m.codec) || measured.facts.sampleRate !== m.sampleRate || measured.facts.channels !== m.channels || (m.kind === "picture" && (measured.facts.videoCodec !== "h264" || measured.facts.width !== m.width || measured.facts.height !== m.height || measured.facts.fps !== m.fps))) throw new MasterError("format_differs", `It came out as ${measured.facts.container.toUpperCase()}, not ${m.container.toUpperCase()}.`);
 if (Math.abs(measured.loudness.integratedLufs - m.loudness.targetLufs) > m.loudness.toleranceLu) throw new MasterError("loudness", `It plays at ${words(measured.loudness.integratedLufs)} LUFS; the format asks for ${words(m.loudness.targetLufs)}, plus or minus ${words(m.loudness.toleranceLu)}.`);
 if (measured.loudness.truePeakDbfs > m.loudness.maxTruePeakDbfs) throw new MasterError("true_peak", `Its loudest peak is ${words(measured.loudness.truePeakDbfs)} dB; the format allows ${words(m.loudness.maxTruePeakDbfs)} dB.`);
 if (m.loudness.maxLoudnessRangeLu !== null && measured.loudness.loudnessRangeLu > m.loudness.maxLoudnessRangeLu) throw new MasterError("loudness_range", `Its loudness range is ${words(measured.loudness.loudnessRangeLu)} LU; the format allows ${words(m.loudness.maxLoudnessRangeLu)}.`);
 const version = await run("ffmpeg", "review-version", {});
 return { kind: "master", gainDb, probe: source.facts, loudness: source.loudness, output: { digest, bytes: outInfo.size, facts: measured.facts, loudness: measured.loudness }, commands: { encode: encoded.argv.join(" "), probe: measured.probeCommand, loudness: measured.loudnessCommand }, tool: { name: "ffmpeg", version: version.stdout.toString("utf8").split("\n")[0]!.slice(0, 200) } };
}
