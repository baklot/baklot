/** Parsers for what the declared measurement commands print. Each reads only the output of its own command. */

export interface Ebur128 { readonly integratedLufs: number; readonly loudnessRangeLu: number; readonly truePeakDbfs: number }

/** The summary ffmpeg's ebur128 filter prints at the end of a run (`-v info`, on stderr). */
export function parseEbur128(stderr: string): Ebur128 | null {
  const summary = stderr.slice(stderr.lastIndexOf("Summary:"));
  if (!summary.includes("Summary:")) return null;
  const integrated = /\bI:\s+(-?\d+(?:\.\d+)?)\s+LUFS/.exec(summary);
  const range = /\bLRA:\s+(-?\d+(?:\.\d+)?)\s+LU/.exec(summary);
  const peak = /True peak:\s*\n\s*Peak:\s+(-?\d+(?:\.\d+)?)\s+dBFS/.exec(summary);
  if (!integrated || !range || !peak) return null;
  return { integratedLufs: Number(integrated[1]), loudnessRangeLu: Number(range[1]), truePeakDbfs: Number(peak[1]) };
}

/**
 * The darkest and brightest luma over every frame, from `signalstats` metadata printed on stderr. The declared command
 * prints each extreme through its own metadata filter, so every frame carries both: output with only one of them, or with
 * the two counts unequal, is not a measurement.
 */
export function parseSignalstats(stderr: string): { readonly ymin: number; readonly ymax: number } | null {
  const lows = [...stderr.matchAll(/lavfi\.signalstats\.YMIN=(\d+(?:\.\d+)?)/g)].map((match) => Number(match[1]));
  const highs = [...stderr.matchAll(/lavfi\.signalstats\.YMAX=(\d+(?:\.\d+)?)/g)].map((match) => Number(match[1]));
  if (lows.length === 0 || lows.length !== highs.length) return null;
  return { ymin: Math.min(...lows), ymax: Math.max(...highs) };
}

/** The scene-change score of each frame, from `scdet` metadata: `frame:N ... pts_time:T` then `lavfi.scd.score=S`. */
export function parseScdet(stderr: string): readonly { readonly frame: number; readonly score: number }[] {
  const scores: { frame: number; score: number }[] = [];
  const pattern = /frame:(\d+)\s+pts:\S+\s+pts_time:\S+\s*\n\s*lavfi\.scd\.score=(-?\d+(?:\.\d+)?)/g;
  for (const match of stderr.matchAll(pattern)) scores.push({ frame: Number(match[1]), score: Number(match[2]) });
  return scores;
}

/** A join measurement keeps this many of the highest scores, in frame order. */
const JOIN_PEAKS = 200;
/** The threshold `l-edit-scdet` reports against: a frame at or above it is a scene change. */
const JOIN_THRESHOLD = 10;

/**
 * The join measurement a render records: the frame count, how many frames change the picture past the threshold, and the
 * highest scores in frame order. The record grows with the peaks, not with the length of the cut.
 */
export function summarizeJoins(scores: readonly { readonly frame: number; readonly score: number }[]): {
  readonly frames: number;
  readonly threshold: number;
  readonly changes: number;
  readonly peaks: readonly { readonly frame: number; readonly score: number }[];
} {
  const peaks = [...scores].sort((a, b) => b.score - a.score || a.frame - b.frame).slice(0, JOIN_PEAKS).sort((a, b) => a.frame - b.frame);
  return { frames: scores.length, threshold: JOIN_THRESHOLD, changes: scores.filter((item) => item.score >= JOIN_THRESHOLD).length, peaks };
}

/** The loudest sample level in dB over a span, from `astats` metadata printed on stderr. Silence reads `-inf`. */
export function parseAstatsPeak(stderr: string): number | null {
  const levels = [...stderr.matchAll(/lavfi\.astats\.Overall\.Peak_level=(-?\d+(?:\.\d+)?|-inf)/g)]
    .map((match) => match[1] === "-inf" ? Number.NEGATIVE_INFINITY : Number(match[1]));
  return levels.length === 0 ? null : Math.max(...levels);
}

/** The pauses `silencedetect` reports on stderr, as start and end times in seconds. */
export function parseSilences(stderr: string): readonly { readonly start: number; readonly end: number }[] {
  const spans: { start: number; end: number }[] = [];
  let open: number | null = null;
  for (const line of stderr.split("\n")) {
    const start = /silence_start:\s*(-?\d+(?:\.\d+)?)/.exec(line);
    const end = /silence_end:\s*(-?\d+(?:\.\d+)?)/.exec(line);
    if (start) open = Number(start[1]);
    if (end && open !== null) {
      spans.push({ start: open, end: Number(end[1]) });
      open = null;
    }
  }
  return spans;
}

export interface ProbeFacts {
  readonly frames: number | null;
  readonly rate: number | null;
  readonly durationSeconds: number;
  readonly width: number | null;
  readonly height: number | null;
  readonly videoCodec: string | null;
  readonly audioCodec: string | null;
  readonly sampleRate: number | null;
  readonly channels: number | null;
  readonly audio: boolean;
}

function fraction(text: string | undefined): number | null {
  if (!text) return null;
  const [top, bottom] = text.split("/").map(Number);
  if (!Number.isFinite(top) || !bottom || !Number.isFinite(bottom)) return null;
  return top! / bottom;
}

/** Reads the first video and audio streams of an ffprobe `-of json` document. */
export function parseProbe(json: string): ProbeFacts {
  const document = JSON.parse(json) as {
    streams?: { codec_type?: string; codec_name?: string; width?: number; height?: number; r_frame_rate?: string;
      nb_read_frames?: string; nb_frames?: string; sample_rate?: string; channels?: number }[];
    format?: { duration?: string };
  };
  const streams = document.streams ?? [];
  const video = streams.find((stream) => stream.codec_type === "video");
  const audio = streams.find((stream) => stream.codec_type === "audio");
  const frameCount = video?.nb_read_frames ?? video?.nb_frames;
  return {
    frames: frameCount === undefined ? null : Number(frameCount),
    rate: fraction(video?.r_frame_rate),
    durationSeconds: Number(document.format?.duration ?? 0),
    width: video?.width ?? null,
    height: video?.height ?? null,
    videoCodec: video?.codec_name ?? null,
    audioCodec: audio?.codec_name ?? null,
    sampleRate: audio?.sample_rate === undefined ? null : Number(audio.sample_rate),
    channels: audio?.channels ?? null,
    audio: audio !== undefined,
  };
}
