import * as crypto from "node:crypto";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { bundleInSubprocess } from "./bundle-subprocess.ts";
import { renderMedia, selectComposition } from "@remotion/renderer";
import type { ArtifactDigest, ShotId } from "../../core/src/domain.ts";
import {
  findSpeechConflicts,
  resolveNativeSpeechWindow,
  type NativeSpeech,
  type SpeechSpan,
} from "../../core/src/speech.ts";
import type {
  Assembler,
  AssemblyOutcome,
  AssemblyRequest,
  LoudnessExpectation,
  ArtifactStore,
  TimelineBundleReference,
} from "../../core/src/ports.ts";
import { applyFilmLook, type FilmLookOptions } from "./film-look.ts";
import {
  COMPOSITION_ID,
} from "./remotion/Root.tsx";
import { bedCadenceRegions } from "./remotion/cadence.ts";
import {
  buildCompositionProps,
  compositionHasAudio,
  getRemotionRootPath,
  pinSeed,
} from "./remotion/project.ts";
import type {
  AmbientBedSpec,
  FilmCompositionProps,
  RemotionCaptionSpec,
  SoundEffectSpec,
} from "./remotion/types.ts";
import { validateComposedShot } from "./remotion/compositions.tsx";
import type { Timeline, TimelineNarrationPlacement, TimelineShotPlacement } from "./timeline.ts";
import {
  createTimelineBundle,
  openTimelineBundle,
  resolveBundleDirectory,
  safeProductionId,
  verifyTimelineBundle,
} from "./otio/bundle.ts";
import { packTimelineArchive, unpackTimelineArchive, verifyTimelineArchive } from "./otio/archive.ts";
import { serializeOtio } from "./otio/convert.ts";
import type { ResolvedAssembly } from "./otio/schema.ts";


/**
 * Probe actual video frame count using ffprobe.
 * Fails if ffprobe exits non-zero or outputs invalid packet/frame counts.
 */
export async function probeFrameCount(filePath: string): Promise<number> {
  const proc = Bun.spawn(
    [
      "ffprobe",
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-count_packets",
      "-show_entries",
      "stream=nb_read_packets",
      "-of",
      "csv=p=0",
      filePath,
    ],
    {
      stdout: "pipe",
      stderr: "pipe",
    },
  );

  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  const exitCode = await proc.exited;

  if (exitCode !== 0) {
    throw new Error(`ffprobe failed with exit code ${exitCode}: ${stderr}`);
  }

  const frames = parseInt(stdout.trim(), 10);
  if (!Number.isFinite(frames) || frames < 0) {
    throw new Error(`Invalid ffprobe frame count output: "${stdout.trim()}"`);
  }
  return frames;
}

/**
 * Probe audio duration in seconds using ffprobe.
 */
export async function probeAudioDurationSeconds(filePath: string): Promise<number> {
  const proc = Bun.spawn(
    [
      "ffprobe",
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "csv=p=0",
      filePath,
    ],
    {
      stdout: "pipe",
      stderr: "pipe",
    },
  );

  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  const exitCode = await proc.exited;

  if (exitCode !== 0) {
    throw new Error(`ffprobe failed to probe audio duration: ${stderr}`);
  }

  const sec = parseFloat(stdout.trim());
  if (!Number.isFinite(sec) || sec < 0) {
    return 0;
  }
  return sec;
}

/**
 * Probe video duration in seconds using ffprobe.
 * Returns null when the file has no video stream or an invalid video duration.
 */
async function probeVideoDurationSeconds(filePath: string): Promise<number | null> {
  const proc = Bun.spawn(
    [
      "ffprobe",
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=duration,time_base,duration_ts",
      "-of",
      "json",
      filePath,
    ],
    {
      stdout: "pipe",
      stderr: "pipe",
    },
  );

  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  const exitCode = await proc.exited;

  if (exitCode !== 0) {
    throw new Error(`ffprobe failed to probe video duration: ${stderr}`);
  }

  try {
    const report = JSON.parse(stdout) as {
      streams?: Array<{
        duration?: string;
        time_base?: string;
        duration_ts?: number;
      }>;
    };
    const stream = report.streams?.[0];
    if (!stream) return null;
    const sec = parseFloat(stream.duration ?? "");
    if (Number.isFinite(sec) && sec > 0) return sec;
    if (stream.duration_ts && stream.time_base) {
      const [num, den] = stream.time_base.split("/").map(Number);
      if (num && den && num > 0 && den > 0) {
        const tsSec = (stream.duration_ts * num) / den;
        if (Number.isFinite(tsSec) && tsSec > 0) return tsSec;
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * What a delivered MP4 was proven to hold by `assertStrictTiming`.
 */
export interface StrictTiming {
  readonly frames: number;
  readonly timeBase: string;
  /** Ticks of the stream's time base in one frame. */
  readonly frameTicks: number;
  readonly avgFrameRate: string;
  readonly rFrameRate: string;
  readonly videoStartSeconds: number;
  readonly audioStartSeconds: number | null;
}

interface FfprobeStream {
  readonly index: number;
  readonly codec_type?: string;
  readonly codec_name?: string;
  readonly time_base?: string;
  readonly start_time?: string;
  readonly avg_frame_rate?: string;
  readonly r_frame_rate?: string;
  readonly duration_ts?: number;
  readonly sample_rate?: string;
  readonly channels?: number;
}

interface FfprobePacket {
  readonly stream_index: number;
  readonly pts?: number;
}

interface FfprobeReport {
  readonly streams?: readonly FfprobeStream[];
  readonly packets?: readonly FfprobePacket[];
}

const TIMING_ENTRIES =
  "stream=index,codec_type,time_base,start_time,avg_frame_rate,r_frame_rate,duration_ts:packet=stream_index,pts";

/** Reads ffprobe JSON for the named entries. Packets are read only when asked, since a film has many. */
async function ffprobeReport(filePath: string, entries: string, withPackets: boolean): Promise<FfprobeReport> {
  const proc = Bun.spawn(
    [
      "ffprobe",
      "-v",
      "error",
      "-show_streams",
      ...(withPackets ? ["-show_packets"] : []),
      "-show_entries",
      entries,
      "-of",
      "json",
      filePath,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    throw new Error(`ffprobe failed on ${filePath} with exit code ${exitCode}: ${stderr}`);
  }
  return JSON.parse(stdout) as FfprobeReport;
}

const TIMING_FAILURE = "Render output is not strictly constant frame rate";
const MAX_IRREGULAR_INTERVALS_SHOWN = 5;

/**
 * Proves a delivered MP4 holds `frames` frames on the `fps` grid, from ffprobe
 * JSON alone. Every video packet pts delta must be exactly one frame, the
 * stream must start at 0 and last `frames` frames, and its rates must read
 * `fps/1`. When audio is present it must start with the picture. Throws rather
 * than returning a verdict: a file that misses any of this is not delivered.
 */
export async function assertStrictTiming(filePath: string, fps: number, frames: number): Promise<StrictTiming> {
  if (!Number.isInteger(fps) || fps <= 0) {
    throw new Error(`strict timing needs a positive integer fps, got ${fps}`);
  }
  if (!Number.isInteger(frames) || frames <= 0) {
    throw new Error(`strict timing needs a positive frame count, got ${frames}`);
  }
  const report = await ffprobeReport(filePath, TIMING_ENTRIES, true);
  const streams = report.streams ?? [];
  const video = streams.find((stream) => stream.codec_type === "video");
  if (!video) {
    throw new Error(`${TIMING_FAILURE}: no video stream (${filePath})`);
  }
  const timeBase = video.time_base ?? "";
  const [tbNum = NaN, tbDen = NaN] = timeBase.split("/").map(Number);
  if (!(tbNum > 0 && tbDen > 0) || tbDen % (tbNum * fps) !== 0) {
    throw new Error(
      `${TIMING_FAILURE}: time base ${timeBase} does not hold a whole number of ticks per frame at ${fps} fps (${filePath})`,
    );
  }
  const frameTicks = tbDen / (tbNum * fps);

  const problems: string[] = [];
  const videoPts = (report.packets ?? [])
    .filter((packet) => packet.stream_index === video.index)
    .map((packet) => Number(packet.pts));
  if (videoPts.some((pts) => !Number.isFinite(pts))) {
    problems.push("a video packet has no pts");
  }
  const sorted = [...videoPts].sort((a, b) => a - b);
  if (sorted.length !== frames) {
    problems.push(`expected ${frames} frames, got ${sorted.length} video packets`);
  }
  const irregular: string[] = [];
  for (let i = 0; i + 1 < sorted.length; i++) {
    const delta = sorted[i + 1]! - sorted[i]!;
    if (delta !== frameTicks) {
      irregular.push(`after frame ${i}: ${delta} ticks (${((delta * tbNum) / tbDen).toFixed(6)} s)`);
    }
  }
  if (irregular.length > 0) {
    const shown = irregular.slice(0, MAX_IRREGULAR_INTERVALS_SHOWN).join(", ");
    const more =
      irregular.length > MAX_IRREGULAR_INTERVALS_SHOWN
        ? ` and ${irregular.length - MAX_IRREGULAR_INTERVALS_SHOWN} more`
        : "";
    problems.push(`irregular intervals at ${frameTicks} ticks per frame: ${shown}${more}`);
  }
  const videoStartSeconds = Number(video.start_time);
  if (!(Math.abs(videoStartSeconds) <= 1e-6)) {
    problems.push(`video starts at ${video.start_time} s, not 0`);
  }
  const expectedDuration = frames * frameTicks;
  if (video.duration_ts !== expectedDuration) {
    problems.push(`video stream lasts ${video.duration_ts ?? "unknown"} ticks, expected ${expectedDuration}`);
  }
  const expectedRate = `${fps}/1`;
  if (video.avg_frame_rate !== expectedRate) {
    problems.push(`avg_frame_rate is ${video.avg_frame_rate}, expected ${expectedRate}`);
  }
  if (video.r_frame_rate !== expectedRate) {
    problems.push(`r_frame_rate is ${video.r_frame_rate}, expected ${expectedRate}`);
  }
  if (problems.length > 0) {
    throw new Error(`${TIMING_FAILURE}: ${problems.join("; ")} (${filePath})`);
  }

  const audio = streams.find((stream) => stream.codec_type === "audio");
  let audioStartSeconds: number | null = null;
  if (audio) {
    audioStartSeconds = Number(audio.start_time);
    if (!(Math.abs(audioStartSeconds - videoStartSeconds) <= 0.001)) {
      throw new Error(
        `Render output audio does not start with the picture: audio starts at ${audio.start_time} s, video at ${videoStartSeconds} s (${filePath})`,
      );
    }
  }
  return {
    frames,
    timeBase,
    frameTicks,
    avgFrameRate: video.avg_frame_rate ?? "",
    rFrameRate: video.r_frame_rate ?? "",
    videoStartSeconds,
    audioStartSeconds,
  };
}

/**
 * One contiguous, inclusive frame range of a chunked render. Picture and audio
 * for the range are written separately, so the stitch can place each on the
 * timeline without decoding or retiming either.
 */
export interface RenderChunk {
  readonly chunkIndex: number;
  readonly totalChunks: number;
  readonly startFrame: number;
  /** Inclusive. */
  readonly endFrame: number;
  readonly frameCount: number;
  /** Video-only H.264 in MPEG-TS for [startFrame, endFrame]. */
  readonly outputFilePath: string;
  /** 48 kHz PCM WAV for exactly [startFrame, endFrame], or null when the cut has no audio. */
  readonly audioOutputFilePath: string | null;
}

export interface ChunkRenderContext {
  readonly serveUrl: string;
  readonly compositionId: string;
  readonly inputProps: FilmCompositionProps;
  readonly fps: number;
  readonly width: number;
  readonly height: number;
  readonly codec: "h264-ts";
}

export interface ChunkRenderer {
  renderChunk(chunk: RenderChunk, context: ChunkRenderContext): Promise<void>;
}

export interface PlanRenderChunksOptions {
  readonly totalFrames: number;
  readonly maxFramesPerChunk: number;
  readonly outputDir: string;
  readonly withAudio: boolean;
}

/**
 * Splits a render into contiguous chunks of at most `maxFramesPerChunk` frames.
 * The split is as even as it can be: the first `totalFrames mod chunkCount`
 * chunks get one extra frame, so a render longer than one chunk never has a
 * chunk shorter than half the maximum.
 */
export function planRenderChunks(options: PlanRenderChunksOptions): RenderChunk[] {
  const { totalFrames, maxFramesPerChunk, outputDir, withAudio } = options;
  if (!Number.isInteger(totalFrames) || totalFrames < 1) {
    throw new Error(`chunk plan needs a positive frame count, got ${totalFrames}`);
  }
  if (!Number.isInteger(maxFramesPerChunk) || maxFramesPerChunk < 1) {
    throw new Error(`chunk plan needs a positive frame limit per chunk, got ${maxFramesPerChunk}`);
  }
  const chunkCount = Math.ceil(totalFrames / maxFramesPerChunk);
  const baseFrames = Math.floor(totalFrames / chunkCount);
  const extraFrames = totalFrames % chunkCount;
  const chunks: RenderChunk[] = [];
  let startFrame = 0;
  for (let index = 0; index < chunkCount; index++) {
    const frameCount = baseFrames + (index < extraFrames ? 1 : 0);
    const endFrame = startFrame + frameCount - 1;
    const stem = path.join(outputDir, `chunk_${String(index).padStart(3, "0")}`);
    chunks.push({
      chunkIndex: index,
      totalChunks: chunkCount,
      startFrame,
      endFrame,
      frameCount,
      outputFilePath: `${stem}.ts`,
      audioOutputFilePath: withAudio ? `${stem}.wav` : null,
    });
    startFrame = endFrame + 1;
  }
  return chunks;
}

/**
 * Local Node/Bun chunk renderer using Remotion. A chunk is video-only H.264 in
 * MPEG-TS, with its own 48 kHz PCM when the cut has audio. The audio is PCM,
 * not Remotion's padded AAC, so the stitch encodes the mix once with no codec
 * priming inside the chunks.
 */
export class LocalRemotionChunkRenderer implements ChunkRenderer {
  async renderChunk(chunk: RenderChunk, context: ChunkRenderContext): Promise<void> {
  const browserExecutable = process.env.BACKLOT_BROWSER_EXECUTABLE;
  const browser = browserExecutable
   ? { browserExecutable, chromiumOptions: { gl: "swangle" as const } }
   : {};
    const comp = await selectComposition({
      serveUrl: context.serveUrl,
      id: context.compositionId,
      inputProps: context.inputProps as unknown as Record<string, unknown>,
      timeoutInMilliseconds: 120000,
   ...browser,
    });

    await renderMedia({
      composition: comp,
      serveUrl: context.serveUrl,
      codec: context.codec,
      outputLocation: chunk.outputFilePath,
      inputProps: context.inputProps as unknown as Record<string, unknown>,
      frameRange: [chunk.startFrame, chunk.endFrame],
      compositionStart: 0,
      timeoutInMilliseconds: 120000,
   ...browser,
      ...(chunk.audioOutputFilePath
        ? { audioCodec: "pcm-16" as const, separateAudioTo: chunk.audioOutputFilePath, enforceAudioTrack: true }
        : { muted: true }),
    });

    // Immediate check of this chunk's output
    const actualChunkFrames = await probeFrameCount(chunk.outputFilePath);
    if (actualChunkFrames !== chunk.frameCount) {
      throw new Error(
        `Chunk ${chunk.chunkIndex} short render: expected ${chunk.frameCount} frames, got ${actualChunkFrames} frames`,
      );
    }
  }
}

export interface StitchChunkRendersOptions {
  readonly chunks: readonly RenderChunk[];
  readonly fps: number;
  readonly outputFilePath: string;
}

interface WavFacts {
  readonly codecName: string;
  readonly sampleRate: number;
  readonly channels: number;
  readonly samples: number;
}

async function probeWavFacts(filePath: string): Promise<WavFacts> {
  const report = await ffprobeReport(
    filePath,
    "stream=codec_type,codec_name,sample_rate,channels,time_base,duration_ts",
    false,
  );
  const stream = (report.streams ?? []).find((item) => item.codec_type === "audio");
  const sampleRate = Number(stream?.sample_rate);
  if (!stream || !(sampleRate > 0) || stream.time_base !== `1/${sampleRate}` || typeof stream.duration_ts !== "number") {
    throw new Error(`chunk stitch: ${filePath} is not sample-addressed audio (time base ${stream?.time_base})`);
  }
  return {
    codecName: stream.codec_name ?? "",
    sampleRate,
    channels: stream.channels ?? 0,
    samples: stream.duration_ts,
  };
}

/**
 * Checks each chunk before ffmpeg runs: it holds the frames of its range, its
 * picture carries no audio, every chunk agrees on whether audio is present, and
 * with audio each WAV is PCM at the same rate and layout whose samples through
 * each chunk end land on that frame boundary.
 */
async function checkChunks(chunks: readonly RenderChunk[], fps: number, withAudio: boolean): Promise<void> {
  let expectedStartFrame = 0;
  let sampleRate: number | null = null;
  let channels: number | null = null;
  let cumulativeSamples = 0;
  for (const chunk of chunks) {
    const label = `chunk ${chunk.chunkIndex}`;
    if (chunk.startFrame !== expectedStartFrame || chunk.frameCount !== chunk.endFrame - chunk.startFrame + 1) {
      throw new Error(
        `chunk stitch: ${label} covers frames ${chunk.startFrame}-${chunk.endFrame}, expected a range starting at frame ${expectedStartFrame}`,
      );
    }
    expectedStartFrame = chunk.endFrame + 1;
    if (!existsSync(chunk.outputFilePath)) {
      throw new Error(`chunk stitch: ${label} video is missing: ${chunk.outputFilePath}`);
    }
    const frames = await probeFrameCount(chunk.outputFilePath);
    if (frames !== chunk.frameCount) {
      throw new Error(`chunk stitch: ${label} holds ${frames} frames, expected ${chunk.frameCount}`);
    }
    if (await hasAudioStream(chunk.outputFilePath)) {
      throw new Error(`chunk stitch: ${label} video carries an audio stream`);
    }
    if ((chunk.audioOutputFilePath !== null) !== withAudio) {
      throw new Error(`chunk stitch: ${label} ${withAudio ? "has no audio file" : "has an audio file"}, unlike chunk 0`);
    }
    if (chunk.audioOutputFilePath === null) continue;
    if (!existsSync(chunk.audioOutputFilePath)) {
      throw new Error(`chunk stitch: ${label} audio is missing: ${chunk.audioOutputFilePath}`);
    }
    const wav = await probeWavFacts(chunk.audioOutputFilePath);
    if (!wav.codecName.startsWith("pcm_")) {
      throw new Error(`chunk stitch: ${label} audio is ${wav.codecName}, not PCM`);
    }
    sampleRate ??= wav.sampleRate;
    channels ??= wav.channels;
    if (wav.sampleRate !== sampleRate || wav.channels !== channels) {
      throw new Error(
        `chunk stitch: ${label} audio is ${wav.sampleRate} Hz with ${wav.channels} channels, expected ${sampleRate} Hz with ${channels}`,
      );
    }
    cumulativeSamples += wav.samples;
    const expectedSamples = Math.round(((chunk.endFrame + 1) * sampleRate) / fps);
    const tolerance = Math.round(((chunk.chunkIndex + 1) * sampleRate) / 1000);
    if (Math.abs(cumulativeSamples - expectedSamples) > tolerance) {
      throw new Error(
        `chunk stitch: audio through ${label} totals ${cumulativeSamples} samples, expected ${expectedSamples} for frame ${chunk.endFrame + 1} at ${fps} fps`,
      );
    }
  }
}

/** One line of a concat list. Quotes are escaped, and a line break would split the entry, so it is refused. */
function concatListEntry(filePath: string): string {
  const absolute = path.resolve(filePath);
  if (/[\r\n]/.test(absolute)) {
    throw new Error(`chunk stitch refuses a path with a line break: ${JSON.stringify(absolute)}`);
  }
  return `file '${absolute.replace(/'/g, "'\\''")}'`;
}

/**
 * Joins the chunks of one render into `outputFilePath` with one ffmpeg call.
 * The picture is copied, never re-encoded or retimed: the concat demuxer gets
 * an explicit duration per chunk, so chunk k starts at startFrame/fps exactly.
 * The audio joins the chunks' PCM the same way and is encoded to AAC once, into
 * the MP4, so ffmpeg writes the encoder priming as an edit list. The result
 * must pass `assertStrictTiming`.
 */
export async function stitchChunkRenders(options: StitchChunkRendersOptions): Promise<StrictTiming> {
  const { chunks, fps, outputFilePath } = options;
  if (chunks.length === 0) {
    throw new Error("chunk stitch needs at least one chunk");
  }
  if (!Number.isInteger(fps) || fps <= 0) {
    throw new Error(`chunk stitch needs a positive integer fps, got ${fps}`);
  }
  const withAudio = chunks[0]!.audioOutputFilePath !== null;
  await checkChunks(chunks, fps, withAudio);

  const outputDir = path.dirname(outputFilePath);
  const videoListPath = path.join(outputDir, "video_list.txt");
  await fs.writeFile(
    videoListPath,
    chunks
      .map((chunk) => {
        const durationUs = Math.round(((chunk.endFrame + 1) * 1e6) / fps) - Math.round((chunk.startFrame * 1e6) / fps);
        return `${concatListEntry(chunk.outputFilePath)}\nduration ${durationUs}us\n`;
      })
      .join(""),
    "utf8",
  );
  const args = ["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", videoListPath];
  if (withAudio) {
    const audioListPath = path.join(outputDir, "audio_list.txt");
    const audioPaths = chunks.flatMap((chunk) => (chunk.audioOutputFilePath ? [chunk.audioOutputFilePath] : []));
    await fs.writeFile(audioListPath, audioPaths.map((file) => `${concatListEntry(file)}\n`).join(""), "utf8");
    args.push("-f", "concat", "-safe", "0", "-i", audioListPath, "-map", "0:v:0", "-map", "1:a:0");
  } else {
    args.push("-map", "0:v:0");
  }
  args.push("-c:v", "copy", "-r", String(fps));
  if (withAudio) {
    args.push("-c:a", "aac", "-b:a", "320k", "-cutoff", "18000");
  }
  args.push("-movflags", "+faststart", outputFilePath);

  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  const stderr = await new Response(proc.stderr).text();
  if ((await proc.exited) !== 0) {
    throw new Error(`chunk stitch failed: ${stderr}`);
  }
  const totalFrames = chunks[chunks.length - 1]!.endFrame + 1;
  return assertStrictTiming(outputFilePath, fps, totalFrames);
}

/**
 * The ffmpeg audio chain every delivered mix goes through. Exported so audio
 * calibration measures populations through exactly this chain.
 */
export function deliveryConformFilter(want: LoudnessExpectation): string {
  const peakCeiling = Math.min(want.maxTruePeakDbfs - 0.5, -3.5);
  return [
    "acompressor=threshold=-28dB:ratio=8:attack=5:release=100:makeup=4",
    `dynaudnorm=f=300:g=11:p=0.95:m=6`,
    `loudnorm=I=${want.targetLufs}:LRA=${want.maxLoudnessRangeLu}:TP=${peakCeiling}`,
  ].join(",");
}

/**
 * Deterministically conform a cut's mix to a delivery envelope.
 *
 * Trims excess audio to the actual picture endpoint so audio never outlives
 * the picture, while preserving the full video duration when audio is shorter.
 * Rejects explicitly if the picture cannot be preserved.
 *
 * Returns the original path unchanged when the cut carries no audio: a silent
 * cut has no mix to conform, and inventing one would hide the omission.
 * Throws when the conformed result still misses the envelope, because a
 * delivery that quietly ships off-target is exactly the defect this exists for.
 */
export async function conformDeliveryLoudness(
  inputPath: string,
  outputPath: string,
  want: LoudnessExpectation,
): Promise<string> {
  if (!(await hasAudioStream(inputPath))) return inputPath;

  const pictureDuration = await probeVideoDurationSeconds(inputPath);
  if (pictureDuration === null || pictureDuration <= 0) {
    throw new Error(`delivery mix conformance failed: cannot preserve picture: no video stream found in ${inputPath}`);
  }

  const conformFilter = deliveryConformFilter(want);
  const filter = `${conformFilter},atrim=end=${pictureDuration}`;

  const proc = Bun.spawn(
    ["ffmpeg", "-y", "-i", inputPath, "-c:v", "copy", "-af", filter, "-c:a", "aac", outputPath],
    { stdout: "pipe", stderr: "pipe" },
  );
  const stderr = await new Response(proc.stderr).text();
  if ((await proc.exited) !== 0) {
    throw new Error(`delivery mix conformance failed: ${stderr}`);
  }

  const measured = await measureIntegratedLoudness(outputPath);
  if (!measured) {
    throw new Error("delivery mix conformance failed: loudness unmeasurable after conform");
  }
  if (Math.abs(measured.integratedLufs - want.targetLufs) > want.toleranceLu) {
    throw new Error(
      `delivery mix conformance failed: ${measured.integratedLufs.toFixed(1)} LUFS is outside ${want.targetLufs} +/- ${want.toleranceLu} LU`,
    );
  }

  const conformedPictureDuration = await probeVideoDurationSeconds(outputPath);
  if (conformedPictureDuration === null || Math.abs(conformedPictureDuration - pictureDuration) > 0.05) {
    throw new Error(
      `delivery mix conformance failed: picture endpoint corrupted: expected ${pictureDuration.toFixed(3)}s, got ${conformedPictureDuration?.toFixed(3) ?? "none"}s`,
    );
  }

  return outputPath;
}

/**
 * Conform a cut's mix to a delivery loudness with one static gain and a
 * true-peak ceiling.
 *
 * The dynamic conform above compresses and re-levels the whole mix, which
 * undoes deliberate dynamics: a line that recedes, a bed ducked under a
 * whisper, a score that resolves to silence. This one moves everything by
 * the same amount, so the balance the composition mixed is the balance that
 * ships. Peaks over the ceiling are caught by a limiter running at four times
 * the delivery sample rate, which is what makes it a true-peak ceiling. A
 * static gain cannot change loudness range, so range is the composition's to
 * get right and is reported, not enforced, here.
 *
 * Throws when the result still misses the envelope after correcting the gain
 * and lowering the ceiling, rather than shipping off-target.
 */
export async function conformDeliveryLoudnessLinear(
  inputPath: string,
  outputPath: string,
  want: Pick<LoudnessExpectation, "targetLufs" | "toleranceLu" | "maxTruePeakDbfs">,
): Promise<string> {
  if (!(await hasAudioStream(inputPath))) return inputPath;

  const before = await measureIntegratedLoudness(inputPath);
  if (!before) {
    throw new Error("linear delivery conform failed: mix loudness unmeasurable");
  }

  let gainDb = want.targetLufs - before.integratedLufs;
  // AAC re-encoding overshoots a limited peak slightly, so the limiter sits
  // under the delivery ceiling and steps down if the encode still overshoots.
  let ceilingDb = want.maxTruePeakDbfs - 1;
  let last: { integratedLufs: number; truePeakDbfs: number } | null = null;

  for (let attempt = 0; attempt < 4; attempt++) {
    const ceiling = Math.pow(10, ceilingDb / 20);
    const filter = [
      `volume=${gainDb.toFixed(3)}dB`,
      "aresample=192000",
      `alimiter=limit=${ceiling.toFixed(6)}:attack=1:release=60:level=false:latency=true`,
      "aresample=48000",
    ].join(",");
    const proc = Bun.spawn(
      [
        "ffmpeg", "-y", "-v", "error", "-i", inputPath,
        "-map", "0:v?", "-map", "0:a",
        "-c:v", "copy", "-af", filter,
        "-c:a", "aac", "-b:a", "256k", "-ar", "48000", "-ac", "2",
        "-movflags", "+faststart", outputPath,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const stderr = await new Response(proc.stderr).text();
    if ((await proc.exited) !== 0) {
      throw new Error(`linear delivery conform failed: ${stderr}`);
    }
    const after = await measureIntegratedLoudness(outputPath);
    if (!after) {
      throw new Error("linear delivery conform failed: loudness unmeasurable after conform");
    }
    last = after;
    const loudOk = Math.abs(after.integratedLufs - want.targetLufs) <= want.toleranceLu;
    const peakOk = after.truePeakDbfs <= want.maxTruePeakDbfs;
    if (loudOk && peakOk) return outputPath;
    if (!peakOk) ceilingDb -= 0.5;
    if (!loudOk) gainDb += want.targetLufs - after.integratedLufs;
  }

  throw new Error(
    `linear delivery conform failed: ${last?.integratedLufs.toFixed(1)} LUFS, ${last?.truePeakDbfs.toFixed(1)} dBTP against ${want.targetLufs} +/- ${want.toleranceLu} LU, <= ${want.maxTruePeakDbfs} dBTP`,
  );
}

async function hasAudioStream(filePath: string): Promise<boolean> {
  const proc = Bun.spawn(
    ["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", filePath],
    { stdout: "pipe", stderr: "pipe" },
  );
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return out.trim().length > 0;
}

export async function measureIntegratedLoudness(
  filePath: string,
): Promise<{ integratedLufs: number; loudnessRangeLu: number; truePeakDbfs: number } | null> {
  const proc = Bun.spawn(
    ["ffmpeg", "-nostats", "-i", filePath, "-filter_complex", "ebur128=peak=true", "-f", "null", "-"],
    { stdout: "pipe", stderr: "pipe" },
  );
  const stderr = await new Response(proc.stderr).text();
  await proc.exited;
  const idx = stderr.lastIndexOf("Integrated loudness:");
  if (idx === -1) return null;
  const tail = stderr.slice(idx);
  const i = /I:\s*(-?[\d.]+)\s*LUFS/.exec(tail);
  const lra = /LRA:\s*(-?[\d.]+)\s*LU/.exec(tail);
  const tp = /Peak:\s*(-?[\d.]+)\s*dBFS/.exec(tail);
  if (!i?.[1] || !lra?.[1] || !tp?.[1]) return null;
  return {
    integratedLufs: Number(i[1]),
    loudnessRangeLu: Number(lra[1]),
    truePeakDbfs: Number(tp[1]),
  };
}

export interface RemotionAssemblerOptions {
  /** Maximum frames per render chunk. Default: 300 (10s at 30fps). */
  readonly maxFramesPerChunk?: number;
  /** Custom chunk renderer (e.g. for testing or future remote slot). */
  readonly chunkRenderer?: ChunkRenderer;
  /** Optional timeline if precomputed with transitions. */
  readonly timeline?: Timeline;
  /** Disposable directory for chunk output and concat. Not the timeline bundle. */
  readonly workDir?: string;
  /**
   * Persistent parent for `<content-digest>.otiod` bundles. Defaults to
   * `<cwd>/.backlot/timelines/<production-id>`, outside `workDir`.
   */
  readonly bundleRoot?: string | undefined;
  /**
   * Delivery loudness envelope. When set and the cut carries audio, the
   * assembler conforms the mix deterministically to this envelope and refuses
   * to emit a cut it cannot land inside it. Picture is stream-copied, so no
   * shot is regenerated to fix a mix.
   */
  readonly deliveryLoudness?: LoudnessExpectation | undefined;
  /**
   * Delivery loudness reached by one static gain under a true-peak ceiling
   * instead of compression, keeping the composition's balance, ducking and
   * fades exactly as mixed. Mutually exclusive with `deliveryLoudness`.
   */
  readonly linearDeliveryLoudness?:
    | Pick<LoudnessExpectation, "targetLufs" | "toleranceLu" | "maxTruePeakDbfs">
    | undefined;
  /**
   * Grain and gate weave laid over the whole cut once, after the shots are
   * cut together, so every shot carries the same grain.
   */
  readonly filmLook?: FilmLookOptions | undefined;
  /**
   * Keep the clean composite (before the film look and the conform) in the
   * store and return its digest, so a proof can measure what post changed.
   */
  readonly persistComposite?: boolean | undefined;
}

export class RemotionAssembler implements Assembler {
  readonly id = "remotion-assembler";

  constructor(
    private readonly store: ArtifactStore,
    private readonly options: RemotionAssemblerOptions = {},
  ) {}

  async assemble(req: AssemblyRequest): Promise<AssemblyOutcome> {
    // -------------------------------------------------------------------------
    // Step 1: Strict Constituent Digest Re-verification
    // -------------------------------------------------------------------------
    // The assembler MUST re-verify EVERY constituent digest against the store.
    // An assembler that accepts "the file exists" emits half-stale deliverables.
    const missing: ShotId[] = [];
    const stale: ShotId[] = [];

    for (const shot of req.shots) {
      if (shot.renderKind === "composed") continue;
      const stored = await this.store.get(shot.digest);
      if (!stored) {
        missing.push(shot.shotId);
        continue;
      }

      // Recompute the digest from actual bytes on disk
      const isFresh = await this.store.verify(shot.digest);
      if (!isFresh) {
        stale.push(shot.shotId);
      }
    }
    for (const shot of req.shots) {
      if (shot.renderKind === "composed") {
        validateComposedShot(shot.shotId, shot.compositionId, shot.props);
      }
    }

    // Refuse immediately naming offending shot IDs
    if (missing.length > 0 || stale.length > 0) {
      return {
        kind: "incomplete",
        missing,
        stale,
      };
    }

    // Also check narration, music, and captions for missing or stale files
    for (const n of req.narration) {
      const stored = await this.store.get(n.digest);
      if (!stored || !(await this.store.verify(n.digest))) {
        // If narration is missing/stale, refuse assembly
        return {
          kind: "incomplete",
          missing: [("narration:" + n.digest) as ShotId],
          stale: [],
        };
      }
    }

    if (req.music) {
      const stored = await this.store.get(req.music);
      if (!stored || !(await this.store.verify(req.music))) {
        return {
          kind: "incomplete",
          missing: [("music:" + req.music) as ShotId],
          stale: [],
        };
      }
    }

    if (req.captionsDigest) {
      const stored = await this.store.get(req.captionsDigest);
      if (!stored || !(await this.store.verify(req.captionsDigest))) {
        return {
          kind: "incomplete",
          missing: [("captions:" + req.captionsDigest) as ShotId],
          stale: [],
        };
      }
    }

    // Beds and effects are constituents too: a stale effect is as wrong as a
    // stale shot, so each is re-verified and named when it fails.
    const audioPlacements = [
      ...(req.ambientBeds ?? []).map((b) => ({ kind: "bed", id: b.id, digest: b.digest })),
      ...(req.soundEffects ?? []).map((e) => ({ kind: "effect", id: e.id, digest: e.digest })),
    ];
    for (const a of audioPlacements) {
      const stored = await this.store.get(a.digest);
      if (!stored || !(await this.store.verify(a.digest))) {
        return {
          kind: "incomplete",
          missing: [`${a.kind}:${a.id}:${a.digest}` as ShotId],
          stale: [],
        };
      }
    }

    // -------------------------------------------------------------------------
    // Step 1b: Validate nativeSpeech and Check Talk-Over Conflicts
    // -------------------------------------------------------------------------
    // Must run BEFORE staging, bundling, or rendering. Any conflict returns
    // talk_over immediately and renders nothing.
    // Every shot's placement as the composition will play it: the explicit
    // timeline when supplied, else back to back. Native windows are resolved
    // against that same trim, so the conflict check and playback cannot drift.
    const placements: {
      shotId: ShotId;
      timelineStartFrame: number;
      inFrame: number;
      outFrame: number;
      durationInFrames: number;
      native?: NativeSpeech | undefined;
    }[] = [];
    if (this.options.timeline) {
      for (const sp of this.options.timeline.shots) {
        const reqShot = req.shots.find((s) => s.shotId === sp.shotId);
        if (sp.renderKind === "composed") {
          placements.push({
            shotId: sp.shotId,
            timelineStartFrame: sp.timelineStartFrame,
            inFrame: 0,
            outFrame: sp.durationInFrames,
            durationInFrames: sp.durationInFrames,
          });
          continue;
        }
        placements.push({
          ...sp,
          durationInFrames: sp.durationInFrames,
          native: sp.nativeSpeech ?? (reqShot?.renderKind !== "composed" ? reqShot?.nativeSpeech : undefined),
        });
      }
    } else {
      let runningStart = 0;
      for (const shot of req.shots) {
        const durationInFrames = shot.renderKind === "composed"
          ? shot.durationInFrames
          : Math.max(1, shot.outFrame - shot.inFrame);
        placements.push({
          shotId: shot.shotId,
          timelineStartFrame: runningStart,
          inFrame: shot.renderKind === "composed" ? 0 : shot.inFrame,
          outFrame: shot.renderKind === "composed" ? durationInFrames : shot.outFrame,
          durationInFrames,
          native: shot.renderKind === "composed" ? undefined : shot.nativeSpeech,
        });
        runningStart += durationInFrames;
      }
    }

    const resolvedNative = new Map<
      ShotId,
      NativeSpeech & { readonly fromFrame: number; readonly toFrame: number; readonly volume: number }
    >();
    for (const p of placements) {
      if (!p.native) continue;
      const window = resolveNativeSpeechWindow(p.shotId, p.native, p.inFrame, p.inFrame + p.durationInFrames);
      resolvedNative.set(p.shotId, { speakerId: p.native.speakerId, text: p.native.text, ...window });
    }
    for (const shot of req.shots) {
      if (shot.renderKind !== "composed" && shot.nativeSpeech && !resolvedNative.has(shot.shotId)) {
        throw new Error(`nativeSpeech shot '${shot.shotId}' has no placement on the timeline`);
      }
    }

    interface ResolvedNarrationCue {
      readonly id: string;
      readonly digest: ArtifactDigest;
      readonly startFrame: number;
      readonly durationFrames: number;
      readonly endFrame: number;
      readonly speakerId?: string | undefined;
      readonly text?: string | undefined;
      readonly duckTo?: number | undefined;
    }
    const resolvedCues: ResolvedNarrationCue[] = [];
    const seenRequestCueIds = new Set<string>();

    if (this.options.timeline) {
      const seenTimelineCueIds = new Set<string>();
      for (const tc of this.options.timeline.narration) {
        if (seenTimelineCueIds.has(tc.cueId)) {
          throw new Error(`Duplicate narration cueId '${tc.cueId}' on timeline`);
        }
        seenTimelineCueIds.add(tc.cueId);
      }
    }

    for (let i = 0; i < req.narration.length; i++) {
      const n = req.narration[i]!;
      const cueId = n.cueId ?? `cue_${i}`;
      if (seenRequestCueIds.has(cueId)) {
        throw new Error(`Duplicate narration cueId '${cueId}'`);
      }
      seenRequestCueIds.add(cueId);

      const stored = await this.store.get(n.digest);
      if (!stored) {
        throw new Error(`Unexpected missing artifact for narration ${n.digest}`);
      }
      const sec = await probeAudioDurationSeconds(stored.path);
      const measuredFrames = Math.max(1, Math.round(sec * req.fps));

      let startFrame: number;
      let durationFrames: number;
      if (this.options.timeline) {
        const tlCue = this.options.timeline.narration.find((c) => c.cueId === cueId);
        if (!tlCue) {
          throw new Error(`narration cue '${cueId}' has no placement on the timeline`);
        }
        startFrame = tlCue.startFrame;
        durationFrames = tlCue.durationInFrames;
      } else {
        startFrame = n.startFrame;
        durationFrames = measuredFrames;
      }

      const endFrame = startFrame + durationFrames;
      resolvedCues.push({
        id: cueId,
        digest: n.digest,
        startFrame,
        durationFrames,
        endFrame,
        speakerId: n.speakerId,
        text: n.text,
        duckTo: n.duckTo,
      });

    }

    if (this.options.deliveryLoudness && this.options.linearDeliveryLoudness) {
      throw new Error("deliveryLoudness and linearDeliveryLoudness are mutually exclusive");
    }

    let timeline: Timeline;
    if (this.options.timeline) {
      timeline = {
        ...this.options.timeline,
        shots: this.options.timeline.shots.map((sp) => {
          if (sp.renderKind === "composed") return sp;
          const native = resolvedNative.get(sp.shotId);
          return native ? { ...sp, nativeSpeech: native } : sp;
        }),
      };
    } else {
      const shotPlacements: TimelineShotPlacement[] = [];
      let runningStart = 0;
      for (const shot of req.shots) {
        const duration = shot.renderKind === "composed"
          ? shot.durationInFrames
          : Math.max(1, shot.outFrame - shot.inFrame);
        if (shot.renderKind === "composed") {
          shotPlacements.push({
            renderKind: "composed",
            shotId: shot.shotId,
            compositionId: shot.compositionId,
            props: shot.props,
            timelineStartFrame: runningStart,
            timelineEndFrame: runningStart + duration,
            durationInFrames: duration,
            inFrame: 0,
            outFrame: duration,
            incomingDissolveFrames: 0,
            outgoingDissolveFrames: 0,
            ...(shot.digest ? { digest: shot.digest } : {}),
          });
        } else {
        shotPlacements.push({
          shotId: shot.shotId,
          digest: shot.digest,
          timelineStartFrame: runningStart,
          timelineEndFrame: runningStart + duration,
          durationInFrames: duration,
          inFrame: shot.inFrame,
          outFrame: shot.outFrame,
          incomingDissolveFrames: 0,
          outgoingDissolveFrames: 0,
          ...(resolvedNative.has(shot.shotId) ? { nativeSpeech: resolvedNative.get(shot.shotId) } : {}),
        });
        }
        runningStart += duration;
      }
      const narrationPlacements: TimelineNarrationPlacement[] = [];
      for (const cue of resolvedCues) {
        narrationPlacements.push({
          cueId: cue.id,
          digest: cue.digest,
          startFrame: cue.startFrame,
          durationInFrames: cue.durationFrames,
          endFrame: cue.endFrame,
          ...(cue.duckTo !== undefined ? { duckTo: cue.duckTo } : {}),
        });
      }
      timeline = {
        fps: req.fps,
        totalFrames: runningStart,
        shots: shotPlacements,
        transitions: [],
        narration: narrationPlacements,
      };
    }

    if (timeline.totalFrames <= 0) {
      throw new Error("Computed timeline has zero frames to render");
    }

    let captions: RemotionCaptionSpec[] | null = null;
    if (req.captionsDigest) {
      const stored = await this.store.get(req.captionsDigest);
      if (stored) {
        try {
          const content = await fs.readFile(stored.path, "utf8");
          const parsed = JSON.parse(content) as unknown;
          if (Array.isArray(parsed)) {
            captions = parsed.map((c) => {
              const row = c as { startFrame?: unknown; endFrame?: unknown; text?: unknown };
              return {
                startFrame: Number(row.startFrame ?? 0),
                endFrame: Number(row.endFrame ?? 30),
                text: String(row.text ?? ""),
              };
            });
          }
        } catch {
          // Ignore non-JSON captions for now
        }
      }
    }

    const media: ResolvedAssembly["media"][number][] = [];
    const seenMedia = new Set<string>();
    const pushMedia = async (
      digest: ArtifactDigest,
      kind: ResolvedAssembly["media"][number]["kind"],
      extra?: { readonly shotId?: ShotId; readonly cueId?: string; readonly id?: string },
    ) => {
      if (seenMedia.has(digest)) return;
      const stored = await this.store.get(digest);
      if (!stored) throw new Error(`missing constituent ${digest}`);
      seenMedia.add(digest);
      const described = canonicalMediaDescriptor(digest, stored.mediaType);
      media.push({
        digest,
        mediaType: described.mediaType,
        relativePath: described.relativePath,
        kind,
        ...extra,
      });
    };

    const resolvedShots: ResolvedAssembly["shots"][number][] = [];
    for (const sp of timeline.shots) {
      if (sp.renderKind === "composed") {
        if (!sp.compositionId || sp.props === undefined) {
          throw new Error(`Composed shot '${sp.shotId}' is missing its composition declaration`);
        }
        if (sp.digest) {
          await pushMedia(sp.digest, "shot", { shotId: sp.shotId });
        }
        resolvedShots.push({
          renderKind: "composed",
          shotId: sp.shotId,
          compositionId: sp.compositionId,
          props: sp.props,
          timelineStartFrame: sp.timelineStartFrame,
          durationInFrames: sp.durationInFrames,
          incomingDissolveFrames: sp.incomingDissolveFrames,
          outgoingDissolveFrames: sp.outgoingDissolveFrames,
          ...(sp.digest ? { digest: sp.digest } : {}),
        });
        continue;
      }
      if (!sp.digest) throw new Error(`shot '${sp.shotId}' has no media digest`);
      await pushMedia(sp.digest, "shot", { shotId: sp.shotId });
      resolvedShots.push({
        renderKind: "media",
        shotId: sp.shotId,
        digest: sp.digest,
        inFrame: sp.inFrame,
        outFrame: sp.outFrame,
        timelineStartFrame: sp.timelineStartFrame,
        durationInFrames: sp.durationInFrames,
        incomingDissolveFrames: sp.incomingDissolveFrames,
        outgoingDissolveFrames: sp.outgoingDissolveFrames,
        ...(sp.nativeSpeech ? { nativeSpeech: sp.nativeSpeech } : {}),
      });
    }

    const resolvedNarration = [];
    for (const cue of timeline.narration) {
      if (!cue.digest) throw new Error(`narration cue '${cue.cueId}' has no media digest`);
      await pushMedia(cue.digest, "narration", { cueId: cue.cueId });
      const source = resolvedCues.find((item) => item.id === cue.cueId);
      const cueVolume = "volume" in cue && typeof cue.volume === "number" ? cue.volume : undefined;
      resolvedNarration.push({
        cueId: cue.cueId,
        digest: cue.digest,
        startFrame: cue.startFrame,
        durationFrames: cue.durationInFrames,
        endFrame: cue.endFrame,
        sourceStartFrame: 0,
        ...(cueVolume !== undefined ? { volume: cueVolume } : {}),
        ...(source?.speakerId !== undefined ? { speakerId: source.speakerId } : {}),
        ...(source?.text !== undefined ? { text: source.text } : {}),
        ...(cue.duckTo !== undefined ? { duckTo: cue.duckTo } : {}),
      });
    }

    if (req.music) await pushMedia(req.music, "music");
    const resolvedBeds = [];
    const bedOrder = timeline.ambientBeds ?? req.ambientBeds ?? [];
    for (const placed of bedOrder) {
      const bed = (req.ambientBeds ?? []).find((item) => item.id === placed.id) ?? placed;
      if (!("digest" in bed) || !bed.digest) throw new Error(`bed '${placed.id}' has no media digest`);
      await pushMedia(bed.digest, "bed", { id: bed.id });
      resolvedBeds.push({
        id: bed.id,
        digest: bed.digest,
        startFrame: placed.startFrame,
        durationInFrames: placed.durationInFrames,
        sourceStartFrame: 0,
        ...(placed.volume !== undefined ? { volume: placed.volume } : {}),
        ...(placed.fadeInFrames !== undefined ? { fadeInFrames: placed.fadeInFrames } : {}),
        ...(placed.fadeOutFrames !== undefined ? { fadeOutFrames: placed.fadeOutFrames } : {}),
      });
    }
    const resolvedEffects = [];
    const effectOrder = timeline.soundEffects ?? req.soundEffects ?? [];
    for (const placed of effectOrder) {
      const effect = (req.soundEffects ?? []).find((item) => item.id === placed.id) ?? placed;
      if (!("digest" in effect) || !effect.digest) throw new Error(`effect '${placed.id}' has no media digest`);
      let durationInFrames = placed.durationInFrames ?? effect.durationInFrames;
      if (durationInFrames === undefined) {
        const stored = await this.store.get(effect.digest);
        if (!stored) throw new Error(`missing effect '${effect.id}'`);
        const seconds = await probeAudioDurationSeconds(stored.path);
        if (!Number.isFinite(seconds) || seconds < 0) {
          throw new Error(`effect '${effect.id}' duration unmeasurable`);
        }
        durationInFrames = Math.ceil(seconds * req.fps);
        if (durationInFrames < 1) throw new Error(`effect '${effect.id}' has no measurable duration`);
      }
      await pushMedia(effect.digest, "effect", { id: effect.id });
      resolvedEffects.push({
        id: effect.id,
        digest: effect.digest,
        triggerFrame: "triggerFrame" in placed ? placed.triggerFrame : effect.triggerFrame,
        durationInFrames,
        sourceStartFrame: 0,
        ...(placed.volume !== undefined ? { volume: placed.volume } : {}),
      });
    }
    if (req.captionsDigest) await pushMedia(req.captionsDigest, "caption");

    const originalTotalFrames = timeline.totalFrames;
    timeline = {
      ...timeline,
      narration: resolvedNarration.map((cue) => {
        const placed = timeline.narration.find((item) => item.cueId === cue.cueId);
        if (!placed) throw new Error(`narration cue '${cue.cueId}' missing from timeline`);
        return {
          ...placed,
          sourceStartFrame: cue.sourceStartFrame,
          ...(cue.volume !== undefined ? { volume: cue.volume } : {}),
        };
      }),
      ...(resolvedBeds.length > 0
        ? {
            ambientBeds: resolvedBeds.map((bed) => ({
              id: bed.id,
              audioSrc: media.find((item) => item.digest === bed.digest)?.relativePath ?? missingDescriptor(bed.digest),
              startFrame: bed.startFrame,
              durationInFrames: bed.durationInFrames,
              sourceStartFrame: bed.sourceStartFrame,
              ...(bed.volume !== undefined ? { volume: bed.volume } : {}),
              ...(bed.fadeInFrames !== undefined ? { fadeInFrames: bed.fadeInFrames } : {}),
              ...(bed.fadeOutFrames !== undefined ? { fadeOutFrames: bed.fadeOutFrames } : {}),
            })),
          }
        : {}),
      ...(resolvedEffects.length > 0
        ? {
            soundEffects: resolvedEffects.map((effect) => ({
              id: effect.id,
              audioSrc: media.find((item) => item.digest === effect.digest)?.relativePath ?? missingDescriptor(effect.digest),
              triggerFrame: effect.triggerFrame,
              durationInFrames: effect.durationInFrames,
              sourceStartFrame: effect.sourceStartFrame,
              ...(effect.volume !== undefined ? { volume: effect.volume } : {}),
            })),
          }
        : {}),
    };

    const resolved: ResolvedAssembly = {
      productionId: req.productionId,
      width: req.width,
      height: req.height,
      fps: req.fps,
      totalFrames: originalTotalFrames,
      timeline,
      media,
      shots: resolvedShots,
      narration: resolvedNarration,
      music: req.music
        ? {
            digest: req.music,
            startFrame: 0,
            durationInFrames: originalTotalFrames,
            sourceStartFrame: 0,
            ...(req.musicVolume !== undefined ? { volume: req.musicVolume } : {}),
            ...(req.musicDuckedVolume !== undefined ? { duckedVolume: req.musicDuckedVolume } : {}),
          }
        : null,
      ...(resolvedBeds.length > 0 ? { ambientBeds: resolvedBeds } : {}),
      ...(resolvedEffects.length > 0 ? { soundEffects: resolvedEffects } : {}),
      captions,
      captionsDigest: req.captionsDigest,
      ...(req.graphics ? { graphics: req.graphics } : {}),
      seed: pinSeed(req.productionId, "render"),
      ...(req.resolveFrames !== undefined ? { resolveFrames: req.resolveFrames } : {}),
      ...(req.musicResolveFrames !== undefined ? { musicResolveFrames: req.musicResolveFrames } : {}),
      ...(this.options.filmLook ? { filmLook: this.options.filmLook } : {}),
      ...(this.options.deliveryLoudness ? { loudness: this.options.deliveryLoudness } : {}),
      ...(this.options.linearDeliveryLoudness
        ? { linearDeliveryLoudness: this.options.linearDeliveryLoudness }
        : {}),
      ...(this.options.persistComposite !== undefined
        ? { persistComposite: this.options.persistComposite }
        : {}),
      ...(req.provenance ? { provenance: req.provenance } : {}),
    };

    const contentJson = serializeOtio(resolved);
    const contentDigest = `sha256:${crypto.createHash("sha256").update(Buffer.from(contentJson, "utf8")).digest("hex")}` as ArtifactDigest;
    const bundleRoot =
      this.options.bundleRoot ??
      path.resolve(process.cwd(), ".backlot", "timelines", safeProductionId(req.productionId));
    const targetDirectory = resolveBundleDirectory(bundleRoot, contentDigest);

    if (existsSync(targetDirectory)) {
      const verification = await verifyTimelineBundle(targetDirectory);
      if (!verification.valid || verification.contentDigest !== contentDigest) {
        throw new Error(
          `Existing timeline bundle at ${targetDirectory} does not match this assembly: ${verification.errors.join("; ")}`,
        );
      }
    } else {
      await createTimelineBundle({
        assembly: resolved,
        store: this.store,
        bundleDirectory: targetDirectory,
      });
    }

    const archivePath = targetDirectory.endsWith(".otiod")
      ? `${targetDirectory.slice(0, -".otiod".length)}.otioz`
      : `${targetDirectory}.otioz`;
    let archiveDigest: ArtifactDigest;
    if (existsSync(archivePath)) {
      const verified = await verifyTimelineArchive(archivePath);
      if (!verified.valid || verified.contentDigest !== contentDigest) {
        throw new Error(
          `Existing timeline archive at ${archivePath} does not match this assembly: ${verified.errors.join("; ")}`,
        );
      }
      archiveDigest = verified.archiveDigest;
      const storedArchive = await this.store.put(archivePath, "application/zip");
      if (storedArchive.digest !== archiveDigest || !(await this.store.verify(archiveDigest))) {
        throw new Error(`Reused timeline archive failed artifact-store verification: ${archiveDigest}`);
      }
    } else {
      const packed = await packTimelineArchive({
        bundleDirectory: targetDirectory,
        store: this.store,
      });
      archiveDigest = packed.archiveDigest;
    }

    const reopened = await openTimelineBundle(targetDirectory, { verifyDigests: true });
    const spoken = speechFromReopened(reopened.assembly);
    const conflicts = findSpeechConflicts(spoken.speech);
    if (conflicts.length > 0) {
      return { kind: "talk_over", conflicts };
    }
    const rendered = await executeBundleRender({
      publicDir: reopened.directory,
      assembly: reopened.assembly,
      store: this.store,
      workDir: this.options.workDir,
      maxFramesPerChunk: this.options.maxFramesPerChunk,
      chunkRenderer: this.options.chunkRenderer,
      deliveryLoudness: this.options.deliveryLoudness,
      linearDeliveryLoudness: this.options.linearDeliveryLoudness,
      filmLook: this.options.filmLook,
      persistComposite: this.options.persistComposite,
    });
    if (!rendered.artifactDigest) {
      throw new Error("assembly render did not persist a delivery artifact");
    }
    return {
      kind: "rendered",
      digest: rendered.artifactDigest,
      frames: rendered.frames,
      speech: spoken.speech,
      shotBoundaries: spoken.shotBoundaries,
      cadence: bedCadenceRegions(
        reopened.assembly.totalFrames,
        reopened.assembly.musicResolveFrames ?? reopened.assembly.resolveFrames,
      ),
      ...(rendered.compositeDigest ? { composite: rendered.compositeDigest } : {}),
      timelineBundle: {
        contentDigest: reopened.contentDigest,
        archiveDigest,
        directory: reopened.directory,
      },
    };
  }
}

interface BundleRenderRequest {
  readonly publicDir: string;
  readonly assembly: ResolvedAssembly;
  readonly store?: ArtifactStore | undefined;
  readonly workDir?: string | undefined;
  readonly maxFramesPerChunk?: number | undefined;
  readonly chunkRenderer?: ChunkRenderer | undefined;
  readonly deliveryLoudness?: LoudnessExpectation | undefined;
  readonly linearDeliveryLoudness?:
    | Pick<LoudnessExpectation, "targetLufs" | "toleranceLu" | "maxTruePeakDbfs">
    | undefined;
  readonly filmLook?: FilmLookOptions | undefined;
  readonly persistComposite?: boolean | undefined;
  readonly outputPath?: string | undefined;
}

interface BundleRenderResult {
  readonly frames: number;
  readonly sizeBytes: number;
  readonly artifactDigest?: ArtifactDigest | undefined;
  readonly compositeDigest?: ArtifactDigest | undefined;
}

function canonicalMediaDescriptor(
  digest: ArtifactDigest,
  mediaType: string,
): { readonly mediaType: string; readonly relativePath: string } {
  const aliases: Record<string, string> = {
    "audio/mp3": "audio/mpeg",
    "audio/x-wav": "audio/wav",
    "audio/wave": "audio/wav",
  };
  const canonicalType = aliases[mediaType] ?? mediaType;
  const extensionByType: Record<string, string> = {
    "audio/mpeg": "mp3",
    "audio/wav": "wav",
    "audio/flac": "flac",
    "audio/mp4": "m4a",
    "audio/aac": "m4a",
    "video/mp4": "mp4",
    "application/json": "json",
    "image/png": "png",
    "image/jpeg": "jpg",
  };
  const ext = extensionByType[canonicalType];
  const hash = digest.replace(/^sha256:/, "").toLowerCase();
  if (!ext || !/^[0-9a-f]{64}$/.test(hash)) {
    throw new Error(`OTIO_UNSUPPORTED media/${hash || digest}: unknown media type ${mediaType}`);
  }
  return { mediaType: canonicalType, relativePath: `media/${hash}.${ext}` };
}

function mediaPathFor(assembly: ResolvedAssembly, digest: ArtifactDigest): string {
  const found = assembly.media.find((item) => item.digest === digest);
  if (!found) throw new Error(`OTIO_UNSUPPORTED media: missing descriptor for ${digest}`);
  return found.relativePath;
}

function missingDescriptor(digest: ArtifactDigest): never {
  throw new Error(`OTIO_UNSUPPORTED media: missing descriptor for ${digest}`);
}

function speechFromReopened(assembly: ResolvedAssembly): {
  speech: SpeechSpan[];
  shotBoundaries: number[];
} {
  const speech: SpeechSpan[] = [];
  const cutFrames = assembly.timeline.totalFrames;
  const pushAudible = (span: SpeechSpan) => {
    const startFrame = Math.max(0, span.startFrame);
    const endFrame = Math.min(cutFrames, span.endFrame);
    if (endFrame <= startFrame) return;
    speech.push({ ...span, startFrame, endFrame });
  };
  for (const shot of assembly.timeline.shots) {
    if (shot.renderKind === "composed") continue;
    const native = shot.nativeSpeech;
    if (!native) continue;
    pushAudible({
      id: `shot:${shot.shotId}`,
      speakerId: native.speakerId,
      source: "native",
      startFrame: shot.timelineStartFrame + (native.fromFrame - shot.inFrame),
      endFrame: shot.timelineStartFrame + (native.toFrame - shot.inFrame),
      text: native.text,
    });
  }
  for (const cue of assembly.timeline.narration) {
    const resolved = assembly.narration.find((item) => item.cueId === cue.cueId);
    pushAudible({
      id: cue.cueId,
      speakerId: resolved?.speakerId ?? null,
      source: "cue",
      startFrame: cue.startFrame,
      endFrame: cue.endFrame,
      ...(resolved?.text !== undefined ? { text: resolved.text } : {}),
    });
  }
  return {
    speech,
    shotBoundaries: assembly.timeline.shots.slice(1).map((shot) => shot.timelineStartFrame),
  };
}

async function readCaptionFile(filePath: string): Promise<RemotionCaptionSpec[] | null> {
  try {
    const parsed = JSON.parse(await fs.readFile(filePath, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return null;
    return parsed.map((c) => {
      const row = c as { startFrame?: unknown; endFrame?: unknown; text?: unknown };
      return {
        startFrame: Number(row.startFrame ?? 0),
        endFrame: Number(row.endFrame ?? 30),
        text: String(row.text ?? ""),
      };
    });
  } catch {
    return null;
  }
}
function isSameOrNested(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return (
    !path.isAbsolute(rel) &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`)
  );
}

function areDisjoint(dirA: string, dirB: string): boolean {
  return !isSameOrNested(dirA, dirB) && !isSameOrNested(dirB, dirA);
}


async function executeBundleRender(request: BundleRenderRequest): Promise<BundleRenderResult> {
  const assembly = request.assembly;
  const expectedTotalFrames = assembly.timeline.totalFrames;
  if (expectedTotalFrames <= 0) {
    throw new Error("Computed timeline has zero frames to render");
  }
  const deliveryLoudness = request.deliveryLoudness ?? assembly.loudness;
  const linearDeliveryLoudness = request.linearDeliveryLoudness ?? assembly.linearDeliveryLoudness;
  if (deliveryLoudness && linearDeliveryLoudness) {
    throw new Error("deliveryLoudness and linearDeliveryLoudness are mutually exclusive");
  }
  const filmLook = request.filmLook ?? assembly.filmLook;
  const persistComposite = request.persistComposite ?? assembly.persistComposite ?? false;

  const shotMediaMap: Record<string, string> = {};
  for (const shot of assembly.timeline.shots) {
    if (shot.renderKind === "composed") continue;
    if (!shot.digest) throw new Error(`reopened shot '${shot.shotId}' has no media digest`);
    shotMediaMap[shot.shotId] = mediaPathFor(assembly, shot.digest);
  }
  const narrationMediaMap: Record<string, string> = {};
  for (const cue of assembly.timeline.narration) {
    if (!cue.digest) throw new Error(`reopened narration cue '${cue.cueId}' has no media digest`);
    narrationMediaMap[cue.cueId] = mediaPathFor(assembly, cue.digest);
  }
  const musicMediaSrc = assembly.music
    ? mediaPathFor(assembly, assembly.music.digest)
    : null;
  const playbackTimeline = {
    ...assembly.timeline,
    narration: assembly.timeline.narration.map((cue) => {
      const resolved = assembly.narration.find((item) => item.cueId === cue.cueId);
      const sourceStartFrame =
        resolved && "sourceStartFrame" in resolved && typeof resolved.sourceStartFrame === "number"
          ? resolved.sourceStartFrame
          : 0;
      const volume =
        resolved && "volume" in resolved && typeof resolved.volume === "number" ? resolved.volume : undefined;
      return {
        ...cue,
        sourceStartFrame,
        ...(volume !== undefined ? { volume } : {}),
      };
    }),
  };
  const ambientBeds: AmbientBedSpec[] = (
    playbackTimeline.ambientBeds ??
    (assembly.ambientBeds ?? []).map((bed) => ({
      id: bed.id,
      audioSrc: mediaPathFor(assembly, bed.digest),
      startFrame: bed.startFrame,
      durationInFrames: bed.durationInFrames,
      ...(bed.volume !== undefined ? { volume: bed.volume } : {}),
      ...(bed.fadeInFrames !== undefined ? { fadeInFrames: bed.fadeInFrames } : {}),
      ...(bed.fadeOutFrames !== undefined ? { fadeOutFrames: bed.fadeOutFrames } : {}),
      ...("sourceStartFrame" in bed && typeof bed.sourceStartFrame === "number"
        ? { sourceStartFrame: bed.sourceStartFrame }
        : { sourceStartFrame: 0 }),
    }))
  ).map((bed) => ({
    ...bed,
    sourceStartFrame:
      "sourceStartFrame" in bed && typeof bed.sourceStartFrame === "number" ? bed.sourceStartFrame : 0,
  }));
  const soundEffects: SoundEffectSpec[] = (
    playbackTimeline.soundEffects ??
    (assembly.soundEffects ?? []).map((effect) => ({
      id: effect.id,
      audioSrc: mediaPathFor(assembly, effect.digest),
      triggerFrame: effect.triggerFrame,
      durationInFrames: effect.durationInFrames,
      ...(effect.volume !== undefined ? { volume: effect.volume } : {}),
      sourceStartFrame:
        "sourceStartFrame" in effect && typeof effect.sourceStartFrame === "number" ? effect.sourceStartFrame : 0,
    }))
  ).map((effect) => ({
    ...effect,
    sourceStartFrame:
      "sourceStartFrame" in effect && typeof effect.sourceStartFrame === "number" ? effect.sourceStartFrame : 0,
  }));

  let captions: RemotionCaptionSpec[] | null = assembly.captions ? [...assembly.captions] : null;
  if (!captions && assembly.captionsDigest) {
    captions = await readCaptionFile(
      path.join(request.publicDir, mediaPathFor(assembly, assembly.captionsDigest)),
    );
  }

  const compositionProps = buildCompositionProps({
    timeline: playbackTimeline,
    width: assembly.width,
    height: assembly.height,
    shotMediaMap,
    narrationMediaMap,
    musicMediaSrc,
    musicVolume: assembly.music?.volume,
    musicDuckedVolume: assembly.music?.duckedVolume,
    ...(assembly.music
      ? {
          musicStartFrame: assembly.music.startFrame,
          musicDurationInFrames: assembly.music.durationInFrames,
          musicSourceStartFrame: assembly.music.sourceStartFrame,
        }
      : {}),
    captions,
    ...(ambientBeds.length > 0 ? { ambientBeds } : {}),
    ...(soundEffects.length > 0 ? { soundEffects } : {}),
    graphics: assembly.graphics ?? undefined,
    resolveFrames: assembly.resolveFrames,
    musicResolveFrames: assembly.musicResolveFrames,
    seed: assembly.seed,
  });

  let sessionDir: string | undefined;
  let detachedBundleDir: string | undefined;

  try {
    const requestedScratch = path.resolve(
      request.workDir ?? path.join(process.cwd(), "node_modules", ".remotion-staging"),
    );
    await fs.mkdir(requestedScratch, { recursive: true });
    const canonicalScratch = await fs.realpath(requestedScratch);

    sessionDir = path.join(canonicalScratch, `session-${crypto.randomUUID()}`);
    const outputDir = path.join(sessionDir, "out");

    let canonicalPublicDir: string | null = null;
    if (request.publicDir) {
      try {
        canonicalPublicDir = await fs.realpath(request.publicDir);
      } catch {
        canonicalPublicDir = path.resolve(request.publicDir);
      }
    }

    const candidateBundleDir = path.join(sessionDir, "bundle");
    let bundleDir: string;

    if (canonicalPublicDir && !areDisjoint(canonicalPublicDir, candidateBundleDir)) {
      let allocatedDir: string | null = null;
      try {
        const canonicalTmp = await fs.realpath(os.tmpdir());
        if (areDisjoint(canonicalPublicDir, canonicalTmp)) {
          allocatedDir = await fs.mkdtemp(path.join(canonicalTmp, "backlot-bundle-"));
        }
      } catch {}

      if (!allocatedDir) {
        const parentOfPublic = path.dirname(canonicalPublicDir);
        allocatedDir = await fs.mkdtemp(path.join(parentOfPublic, ".backlot-bundle-"));
      }

      detachedBundleDir = allocatedDir;

      if (!areDisjoint(canonicalPublicDir, allocatedDir)) {
        throw new Error(
          `Cannot allocate disjoint bundle directory outside public source: ${canonicalPublicDir}`,
        );
      }
      bundleDir = allocatedDir;
    } else {
      bundleDir = candidateBundleDir;
    }

    await fs.mkdir(outputDir, { recursive: true });
    await fs.mkdir(bundleDir, { recursive: true });

    const bundleResult = await bundleInSubprocess({
      entryPoint: getRemotionRootPath(),
      publicDir: request.publicDir,
      outDir: bundleDir,
    });
    const bundleLocation = bundleResult.bundleLocation;
    const maxFramesPerChunk = Math.max(30, request.maxFramesPerChunk ?? 300);
    const chunks = planRenderChunks({
      totalFrames: expectedTotalFrames,
      maxFramesPerChunk,
      outputDir,
      withAudio: compositionHasAudio(compositionProps),
    });
    const chunkRenderer = request.chunkRenderer ?? new LocalRemotionChunkRenderer();
    const chunkContext: ChunkRenderContext = {
      serveUrl: bundleLocation,
      compositionId: COMPOSITION_ID,
      inputProps: compositionProps,
      fps: assembly.fps,
      width: assembly.width,
      height: assembly.height,
      codec: "h264-ts",
    };
    for (const chunk of chunks) {
      await chunkRenderer.renderChunk(chunk, chunkContext);
    }

    const finalOutputPath = path.join(outputDir, "final.mp4");
    await stitchChunkRenders({ chunks, fps: assembly.fps, outputFilePath: finalOutputPath });

    const composite = persistComposite && request.store
      ? await request.store.put(finalOutputPath, "video/mp4")
      : null;
    let deliveryPath = finalOutputPath;
    if (filmLook) {
      const lookPath = path.join(outputDir, "final-look.mp4");
      await applyFilmLook({
        inputPath: finalOutputPath,
        outputPath: lookPath,
        fps: assembly.fps,
        frames: expectedTotalFrames,
        width: assembly.width,
        height: assembly.height,
        look: filmLook,
      });
      deliveryPath = lookPath;
    }
    const conformedPath = path.join(outputDir, "final-conformed.mp4");
    if (linearDeliveryLoudness) {
      deliveryPath = await conformDeliveryLoudnessLinear(deliveryPath, conformedPath, linearDeliveryLoudness);
    } else if (deliveryLoudness) {
      deliveryPath = await conformDeliveryLoudness(deliveryPath, conformedPath, deliveryLoudness);
    }
    const delivered = await assertStrictTiming(deliveryPath, assembly.fps, expectedTotalFrames);
    if (request.outputPath) {
      await fs.mkdir(path.dirname(request.outputPath), { recursive: true });
      await fs.copyFile(deliveryPath, request.outputPath);
    }
    const measuredPath = request.outputPath ?? deliveryPath;
    const sizeBytes = (await fs.stat(measuredPath)).size;
    const stored = request.store ? await request.store.put(measuredPath, "video/mp4") : null;
    return {
      frames: delivered.frames,
      sizeBytes,
      ...(stored ? { artifactDigest: stored.digest } : {}),
      ...(composite ? { compositeDigest: composite.digest } : {}),
    };
  } finally {
    const cleanups: Promise<unknown>[] = [];
    if (sessionDir) {
      cleanups.push(fs.rm(sessionDir, { recursive: true, force: true }).catch(() => {}));
    }
    if (detachedBundleDir) {
      cleanups.push(fs.rm(detachedBundleDir, { recursive: true, force: true }).catch(() => {}));
    }
    await Promise.all(cleanups);
  }
}

export interface RenderTimelineBundleOptions {
  /** Local .otiod directory or .otioz archive. */
  readonly input: string;
  /** Explicit MP4 destination. */
  readonly outputPath: string;
  /** Disposable scratch for chunks and archive unpack. */
  readonly workDir?: string | undefined;
  /** Optional store for the delivery MP4 and clean composite. Not required to render. */
  readonly store?: ArtifactStore | undefined;
  readonly maxFramesPerChunk?: number | undefined;
  readonly chunkRenderer?: ChunkRenderer | undefined;
  readonly deliveryLoudness?: LoudnessExpectation | undefined;
  readonly linearDeliveryLoudness?:
    | Pick<LoudnessExpectation, "targetLufs" | "toleranceLu" | "maxTruePeakDbfs">
    | undefined;
  readonly filmLook?: FilmLookOptions | undefined;
  readonly persistComposite?: boolean | undefined;
  /** Refuse to replace an existing output unless this is true. */
  readonly overwrite?: boolean | undefined;
}

export interface RenderTimelineBundleResult {
  readonly outputPath: string;
  readonly contentDigest: ArtifactDigest;
  readonly archiveDigest?: ArtifactDigest | undefined;
  readonly frameCount: number;
  readonly durationSeconds: number;
  readonly sizeBytes: number;
  readonly artifactDigest?: ArtifactDigest | undefined;
  readonly compositeDigest?: ArtifactDigest | undefined;
}

/**
 * Reopens a local timeline bundle and renders it. No original CAS and no generation.
 * An .otioz is unpacked into disposable scratch. An .otiod is mounted as Remotion's publicDir.
 */
export async function renderTimelineBundle(
  options: RenderTimelineBundleOptions,
): Promise<RenderTimelineBundleResult> {
  const input = path.resolve(options.input);
  const outputPath = path.resolve(options.outputPath);
  if (existsSync(outputPath) && !options.overwrite) {
    throw new Error(`Output already exists: ${outputPath} (no implicit overwrite)`);
  }
  const scratch = options.workDir ?? path.join(process.cwd(), "node_modules", ".remotion-staging");
  const stat = await fs.stat(input);
  let bundleDir = input;
  let archiveDigest: ArtifactDigest | undefined;
  let unpackDir: string | undefined;
  if (stat.isFile()) {
    unpackDir = path.join(scratch, `unpack-${crypto.randomUUID()}`);
    const unpacked = await unpackTimelineArchive({
      archivePath: input,
      destinationDirectory: unpackDir,
    });
    bundleDir = unpacked.bundle.directory;
    archiveDigest = unpacked.archiveDigest;
  }
  try {
    const opened = await openTimelineBundle(bundleDir, { verifyDigests: true });
    const rendered = await executeBundleRender({
      publicDir: opened.directory,
      assembly: opened.assembly,
      store: options.store,
      workDir: scratch,
      maxFramesPerChunk: options.maxFramesPerChunk,
      chunkRenderer: options.chunkRenderer,
      deliveryLoudness: options.deliveryLoudness,
      linearDeliveryLoudness: options.linearDeliveryLoudness,
      filmLook: options.filmLook,
      persistComposite: options.persistComposite,
      outputPath,
    });
    return {
      outputPath,
      contentDigest: opened.contentDigest,
      ...(archiveDigest ? { archiveDigest } : {}),
      frameCount: rendered.frames,
      durationSeconds: rendered.frames / opened.assembly.fps,
      sizeBytes: rendered.sizeBytes,
      ...(rendered.artifactDigest ? { artifactDigest: rendered.artifactDigest } : {}),
      ...(rendered.compositeDigest ? { compositeDigest: rendered.compositeDigest } : {}),
    };
  } finally {
    if (unpackDir) {
      await fs.rm(unpackDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
