import type { StudioToolCommand } from "../../../../core/src/studio/tool-command.ts";

/**
 * The fixed argument grammar of the editorial renderer's declared commands (L-EDIT 4.8). Each argv is exact:
 * the renderer can fill only the named parameters, so a caller's value never becomes an option. The
 * registry loader checks every declared `l-edit` command against this table, and `contracts/studio/
 * tool-commands/l-edit.json` is generated from it (see `programCommandSet`).
 */

type Part = string | { readonly param: string };

export interface ProgramParameter {
  readonly kind: "input" | "output" | "number" | "text" | "time";
  readonly pattern: string | null;
  readonly min: number | null;
  readonly max: number | null;
}

export interface ProgramCommand {
  readonly tool: "ffmpeg" | "ffprobe";
  readonly id: string;
  readonly does: string;
  readonly argv: readonly Part[];
  readonly params: Readonly<Record<string, ProgramParameter>>;
  /** The input parameters that carry media. Each is checked against `mediaTypes` and its bytes. */
  readonly media: readonly string[];
  readonly mediaTypes: readonly string[];
}

export const PROGRAM_TIMEOUT_MS = 1_800_000;
const TIME_PATTERN = "^[0-9]+\\.[0-9]{6}$";
const VIDEO = ["video/mp4"] as const;
const AUDIO = ["audio/wav", "audio/x-wav", "audio/mpeg", "audio/flac", "audio/x-flac", "audio/mp4"] as const;
const MEDIA = [...VIDEO, ...AUDIO] as const;

const input: ProgramParameter = { kind: "input", pattern: null, min: null, max: null };
const output: ProgramParameter = { kind: "output", pattern: null, min: null, max: null };
const time: ProgramParameter = { kind: "time", pattern: TIME_PATTERN, min: null, max: null };
const number = (min: number, max: number): ProgramParameter => ({ kind: "number", pattern: null, min, max });
const text = (pattern: string): ProgramParameter => ({ kind: "text", pattern, min: null, max: null });
const p = (name: string): { readonly param: string } => ({ param: name });

const BASE: readonly Part[] = ["ffmpeg", "-nostdin", "-y", "-v", "error", "-xerror"];
const MEASURE: readonly Part[] = ["ffmpeg", "-nostdin", "-v", "info", "-nostats"];
const ENCODE: readonly Part[] = ["-an", "-c:v", "libx264", "-preset", p("preset"), "-crf", p("crf"), "-pix_fmt", "yuv420p", "-g", p("gop"), "-bf", "0"];
const PICTURE_PARAMS = {
  preset: text("^(veryfast|medium)$"), crf: number(14, 23), gop: number(1, 120), graph: input, output,
} as const;

const COMMANDS: readonly ProgramCommand[] = [
  {
    tool: "ffprobe", id: "l-edit-probe", does: "Reads how long, how big and how fast a file is.",
    argv: ["ffprobe", "-v", "error", "-count_frames", "-show_streams", "-show_format", "-of", "json", p("input")],
    params: { input }, media: ["input"], mediaTypes: MEDIA,
  },
  {
    tool: "ffmpeg", id: "l-edit-picture-piece", does: "Cuts one shot from its take and sets its size, rate and grade.",
    argv: [...BASE, "-ss", p("start"), "-i", p("input"), "-frames:v", p("frames"), "-/filter_complex", p("graph"), "-map", "[v]", ...ENCODE, "-video_track_timescale", p("timescale"), p("output")],
    params: { ...PICTURE_PARAMS, start: time, input, frames: number(1, 216000), timescale: number(1, 120000) },
    media: ["input"], mediaTypes: VIDEO,
  },
  {
    tool: "ffmpeg", id: "l-edit-picture-dissolve", does: "Dissolves one shot into the next.",
    argv: [...BASE, "-i", p("a"), "-i", p("b"), "-/filter_complex", p("graph"), "-map", "[v]", ...ENCODE, "-video_track_timescale", p("timescale"), p("output")],
    params: { ...PICTURE_PARAMS, a: input, b: input, timescale: number(1, 120000) },
    media: ["a", "b"], mediaTypes: VIDEO,
  },
  {
    tool: "ffmpeg", id: "l-edit-picture-join", does: "Joins the shots in order without changing them.",
    argv: [...BASE, "-f", "concat", "-safe", "1", "-i", p("list"), "-c", "copy", p("output")],
    params: { list: input, output }, media: [], mediaTypes: [],
  },
  {
    tool: "ffmpeg", id: "l-edit-picture-titles", does: "Sets the titles on the picture.",
    argv: [...BASE, "-i", p("input"), "-/filter_complex", p("graph"), "-map", "[v]", ...ENCODE, p("output")],
    params: { ...PICTURE_PARAMS, input }, media: ["input"], mediaTypes: VIDEO,
  },
  {
    tool: "ffmpeg", id: "l-edit-sound-mix", does: "Places every line, cue and effect and mixes them.",
    argv: [...BASE, "-/filter_complex", p("graph"), "-map", "[a]", "-c:a", "pcm_s24le", "-ar", "48000", "-ac", "2", p("output")],
    params: { graph: input, output }, media: [], mediaTypes: [],
  },
  {
    tool: "ffmpeg", id: "l-edit-mux", does: "Puts the picture and the sound in one file.",
    argv: [...BASE, "-i", p("picture"), "-i", p("sound"), "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-c:a", "aac", "-b:a", p("bitrate"), "-ar", "48000", "-ac", "2", "-movie_timescale", "48000", "-movflags", "+faststart", p("output")],
    params: { picture: input, sound: input, bitrate: text("^(256k|320k)$"), output }, media: ["picture", "sound"], mediaTypes: MEDIA,
  },
  {
    tool: "ffmpeg", id: "l-edit-audio-copy", does: "Makes the mixed sound available as an audio-only review copy.",
    argv: [...BASE, "-i", p("input"), "-map", "0:a:0", "-vn", "-c:a", "aac", "-b:a", p("bitrate"), "-ar", "48000", "-ac", "2", "-movflags", "+faststart", p("output")],
    params: { input, bitrate: text("^(256k|320k)$"), output }, media: ["input"], mediaTypes: AUDIO,
  },
  {
    tool: "ffmpeg", id: "l-edit-ebur128", does: "Measures how loud it plays.",
    argv: [...MEASURE, "-i", p("input"), "-vn", "-filter_complex", "ebur128=peak=true", "-f", "null", "-"],
    params: { input }, media: ["input"], mediaTypes: MEDIA,
  },
  {
    tool: "ffmpeg", id: "l-edit-signalstats", does: "Measures the darkest and brightest pixels.",
    argv: [...MEASURE, "-i", p("input"), "-vf", "signalstats,metadata=print:key=lavfi.signalstats.YMIN,metadata=print:key=lavfi.signalstats.YMAX", "-an", "-f", "null", "-"],
    params: { input }, media: ["input"], mediaTypes: VIDEO,
  },
  {
    tool: "ffmpeg", id: "l-edit-scdet", does: "Scores how much the picture changes at each frame.",
    argv: [...MEASURE, "-i", p("input"), "-vf", "scdet=threshold=10,metadata=print:file=-:key=lavfi.scd.score", "-an", "-f", "null", "-"],
    params: { input }, media: ["input"], mediaTypes: VIDEO,
  },
  {
    tool: "ffmpeg", id: "l-edit-astats", does: "Measures the loudest moment in a span of sound.",
    argv: [...MEASURE, "-ss", p("start"), "-t", p("duration"), "-i", p("input"), "-vn", "-af", "astats=metadata=1:reset=0,ametadata=print:key=lavfi.astats.Overall.Peak_level", "-f", "null", "-"],
    params: { start: time, duration: time, input }, media: ["input"], mediaTypes: MEDIA,
  },
  {
    tool: "ffmpeg", id: "l-edit-silencedetect", does: "Finds the pauses in a line.",
    argv: [...MEASURE, "-i", p("input"), "-vn", "-af", "silencedetect=noise=-40dB:d=0.25", "-f", "null", "-"],
    params: { input }, media: ["input"], mediaTypes: MEDIA,
  },
  {
    tool: "ffmpeg", id: "l-edit-filters", does: "Checks whether this ffmpeg can set titles.",
    argv: ["ffmpeg", "-hide_banner", "-filters"], params: {}, media: [], mediaTypes: [],
  },
];

export const PROGRAM_COMMANDS: Readonly<Record<string, ProgramCommand>> = Object.freeze(
  Object.fromEntries(COMMANDS.map((command) => [`${command.tool}/${command.id}`, command])),
);

export function programCommandFor(tool: string, id: string): ProgramCommand | undefined {
  return Object.hasOwn(PROGRAM_COMMANDS, `${tool}/${id}`) ? PROGRAM_COMMANDS[`${tool}/${id}`] : undefined;
}

/** Throws unless a declared command is exactly its reviewed grammar. */
export function assertProgramCommand(command: StudioToolCommand, program: ProgramCommand): void {
  if (JSON.stringify(command.argv) !== JSON.stringify(program.argv)) throw new Error(`${program.id}: argv differs from its reviewed grammar`);
  const names = Object.keys(command.params).sort();
  if (JSON.stringify(names) !== JSON.stringify(Object.keys(program.params).sort())) throw new Error(`${program.id}: parameters differ from their reviewed grammar`);
  for (const name of names) {
    const declared = command.params[name]!, expected = program.params[name]!;
    if (JSON.stringify(declared) !== JSON.stringify(expected)) throw new Error(`${program.id}: parameter ${name} differs from its reviewed grammar`);
  }
}

/** The `lane: l-edit` document. `contracts/studio/tool-commands/l-edit.json` must equal this, byte for byte. */
export function programCommandSet(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    lane: "l-edit",
    commands: COMMANDS.map((command) => ({
      tool: command.tool,
      id: command.id,
      argv: command.argv,
      params: command.params,
      does: command.does,
      timeoutMs: PROGRAM_TIMEOUT_MS,
    })),
  };
}
