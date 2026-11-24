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

/** One frame's scene-change score: its number in the picture and the score scdet gave it. */
export interface SceneScore { readonly frame: number; readonly score: number }

/**
 * The scene-change score of each frame, from the metadata print that `l-edit-scdet` writes to stdout (`file=-`). A frame
 * prints its `frame:N` header, then its `lavfi.scd.score=V` line. A score takes the number of the header before it; a score
 * with no header takes its place in the output. The scores must be one per frame, numbered 0 to `frames - 1` in order.
 * Any other count or numbering is not a measurement of this picture, so the result is null.
 */
export function parseScdet(output: string, frames: number): readonly SceneScore[] | null {
  const scores: SceneScore[] = [];
  let header: number | null = null;
  for (const line of output.split("\n")) {
    const tagged = /^frame:\s*(\d+)\s+pts:/.exec(line);
    if (tagged) {
      header = Number(tagged[1]);
      continue;
    }
    const score = /^lavfi\.scd\.score=(-?\d+(?:\.\d+)?(?:e[-+]?\d+)?)$/.exec(line);
    if (score === null) continue;
    scores.push({ frame: header ?? scores.length, score: Number(score[1]) });
    header = null;
  }
  return scores.length === frames && scores.every((item, index) => item.frame === index) ? scores : null;
}

/** A join measurement keeps this many of the highest scores, in frame order. */
const JOIN_PEAKS = 200;
/** The threshold `l-edit-scdet` reports against: a frame at or above it is a scene change. */
const JOIN_THRESHOLD = 10;

/**
 * Where each join starts in the joined picture. A dissolve is a blend clip of its own, and each shot is trimmed by the
 * dissolve after it, so the next join starts `shot - dissolve` frames after the last one. A cut has no dissolve, so its
 * join is the first frame of the next shot.
 */
export function joinFrames(picture: {
  readonly items: readonly { readonly inFrame: number; readonly outFrame: number }[];
  readonly joins: readonly { readonly method: string; readonly frames: number }[];
}): readonly { readonly after: number; readonly frame: number; readonly frames: number }[] {
  const starts: { after: number; frame: number; frames: number }[] = [];
  let frame = 0;
  picture.items.forEach((item, index) => {
    const join = picture.joins[index];
    if (join === undefined) return;
    frame += item.outFrame - item.inFrame - join.frames;
    starts.push({ after: index, frame, frames: join.frames });
  });
  return starts;
}

/**
 * The join measurement a render records. Each join keeps the highest scene score across its frames (its first frame for a
 * cut, the whole dissolve for a dissolve), because the continuity check classifies every join. The summary also keeps the
 * frame count, the changes past the threshold, and the highest scores in frame order. Null when the scores do not cover a
 * join. The record grows with the joins, which the cut's shots bound, not with its frames.
 */
export function summarizeJoins(
  scores: readonly { readonly frame: number; readonly score: number }[],
  joins: readonly { readonly after: number; readonly frame: number; readonly frames: number }[],
): {
  readonly frames: number;
  readonly threshold: number;
  readonly changes: number;
  readonly joins: readonly { readonly after: number; readonly frame: number; readonly frames: number; readonly score: number }[];
  readonly peaks: readonly { readonly frame: number; readonly score: number }[];
} | null {
  const byFrame = new Map(scores.map((item) => [item.frame, item.score] as const));
  const measured: { after: number; frame: number; frames: number; score: number }[] = [];
  for (const join of joins) {
    let score: number | undefined;
    for (let frame = join.frame; frame < join.frame + Math.max(1, join.frames); frame++) {
      const value = byFrame.get(frame);
      if (value !== undefined && (score === undefined || value > score)) score = value;
    }
    if (score === undefined) return null;
    measured.push({ after: join.after, frame: join.frame, frames: join.frames, score });
  }
  const peaks = [...scores].sort((a, b) => b.score - a.score || a.frame - b.frame).slice(0, JOIN_PEAKS).sort((a, b) => a.frame - b.frame);
  return { frames: scores.length, threshold: JOIN_THRESHOLD, changes: scores.filter((item) => item.score >= JOIN_THRESHOLD).length, joins: measured, peaks };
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
    streams?: {
      codec_type?: string; codec_name?: string; width?: number; height?: number; r_frame_rate?: string;
      nb_read_frames?: string; nb_frames?: string; sample_rate?: string; channels?: number
    }[];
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
