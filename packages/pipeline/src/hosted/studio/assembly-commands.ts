import type { StudioToolCommand } from "../../../../core/src/studio/tool-command.ts";

/**
 * The fixed argument grammar of the assembler's declared commands (CARRY 150 and 153). Each argv is exact: the
 * assembler fills the named parameters only, so a caller's value never becomes an option. The registry loader
 * checks every declared `assembly` command against this table, and `contracts/studio/tool-commands/assembly.json`
 * must equal `assemblyCommandSet()` byte for byte.
 *
 * Inputs are bound to a job directory by digest, so their names are plain file names. Outputs are `output` with
 * the extension of the destination, so ffmpeg picks the same muxer it picked before. Each computed filter is one
 * text parameter whose pattern is the generator's output for every value it can take.
 */

type Part = string | { readonly param: string };

export interface AssemblyParameter {
  readonly kind: "input" | "output" | "number" | "text";
  readonly pattern: string | null;
  readonly min: number | null;
  readonly max: number | null;
}

export interface AssemblyCommand {
  readonly tool: "ffmpeg" | "ffprobe";
  readonly id: string;
  readonly does: string;
  readonly argv: readonly Part[];
  readonly params: Readonly<Record<string, AssemblyParameter>>;
}

/** A full-length film encode with the slow preset can run for hours, so the ceiling is generous. */
export const ASSEMBLY_TIMEOUT_MS = 21_600_000;

const NUMBER = "-?[0-9]+(?:\\.[0-9]+)?";
const POSITIVE = "[0-9]+(?:\\.[0-9]+)?";
// `deliveryConformFilter` with `loudnorm` values, then the picture's end: see `conformAudioFilter`.
const CONFORM_AUDIO = `acompressor=threshold=-28dB:ratio=8:attack=5:release=100:makeup=4,dynaudnorm=f=300:g=11:p=0\\.95:m=6,loudnorm=I=${NUMBER}:LRA=${POSITIVE}:TP=${NUMBER},atrim=end=${POSITIVE}`;
// `linearConformFilter`: one gain in dB to three places, then the limiter's ceiling as a linear amplitude.
const CONFORM_LINEAR = "volume=-?[0-9]+\\.[0-9]{3}dB,aresample=192000,alimiter=limit=[0-9]+\\.[0-9]{6}:attack=1:release=60:level=false:latency=true,aresample=48000";
// `grainPlateSource`: a flat grey lavfi card of the cut's size, rate and length to four places.
const GRAIN_PLATE = `color=c=0x808080:s=[1-9][0-9]*x[1-9][0-9]*:r=${POSITIVE}:d=[0-9]+\\.[0-9]{4},format=yuv420p`;
// One weave term is `amp*sin(2*PI*in/period+phase)` with the amplitude to four places; three are summed in parentheses.
const WEAVE_TERM = `-?[0-9]+\\.[0-9]{4}\\*sin\\(2\\*PI\\*in/${POSITIVE}\\+${NUMBER}\\)`;
const WEAVE = `\\(${WEAVE_TERM}\\+${WEAVE_TERM}\\+${WEAVE_TERM}\\)`;
const OFFSET = `-?[0-9]+\\+${WEAVE}`;
// `filmLookFilterGraph` with its default pads: the cut is input 0, the grey plate input 1, the graded picture `v`.
const FILM_GRAPH = `\\[0:v\\]setpts=N/\\(${POSITIVE}\\*TB\\),format=yuv420p,` +
  `perspective=x0='${OFFSET}':y0='${OFFSET}':x1='W-${OFFSET}':y1='${OFFSET}':` +
  `x2='${OFFSET}':y2='H-${OFFSET}':x3='W-${OFFSET}':y3='H-${OFFSET}':interpolation=cubic:eval=frame\\[v_woven\\];` +
  `\\[1:v\\]noise=c0s=${NUMBER}:c0f=t:all_seed=${NUMBER},gblur=sigma=${NUMBER}:steps=2\\[v_grain\\];` +
  "\\[v_woven\\]\\[v_grain\\]blend=c0_mode=overlay:c1_mode=normal:c2_mode=normal,format=yuv420p\\[v\\]";
const WAV_ENTRIES = "stream=codec_type,codec_name,sample_rate,channels,time_base,duration_ts";
const TIMING_ENTRIES = "stream=index,codec_type,time_base,start_time,avg_frame_rate,r_frame_rate,duration_ts:packet=stream_index,pts";
const PROBE = ["ffprobe", "-v", "error"] as const;

const input: AssemblyParameter = { kind: "input", pattern: "[a-z][a-z0-9.-]*", min: null, max: null };
const output: AssemblyParameter = { kind: "output", pattern: "output(?:\\.[A-Za-z0-9]{1,16})?", min: null, max: null };
const text = (pattern: string): AssemblyParameter => ({ kind: "text", pattern, min: null, max: null });
const number = (min: number, max: number): AssemblyParameter => ({ kind: "number", pattern: null, min, max });
const p = (name: string): { readonly param: string } => ({ param: name });

const COMMANDS: readonly AssemblyCommand[] = [
  {
    tool: "ffprobe", id: "assembly-frame-count", does: "Counts the video frames in a file.",
    argv: [...PROBE, "-select_streams", "v:0", "-count_packets", "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0", p("input")],
    params: { input },
  },
  {
    tool: "ffprobe", id: "assembly-audio-duration", does: "Reads how long the audio in a file lasts.",
    argv: [...PROBE, "-show_entries", "format=duration", "-of", "csv=p=0", p("input")],
    params: { input },
  },
  {
    tool: "ffprobe", id: "assembly-video-duration", does: "Reads how long the first video stream of a file lasts.",
    argv: [...PROBE, "-select_streams", "v:0", "-show_entries", "stream=duration,time_base,duration_ts", "-of", "json", p("input")],
    params: { input },
  },
  {
    tool: "ffprobe", id: "assembly-wav-streams", does: "Reads the sample layout of an audio file.",
    argv: [...PROBE, "-show_streams", "-show_entries", WAV_ENTRIES, "-of", "json", p("input")],
    params: { input },
  },
  {
    tool: "ffprobe", id: "assembly-timing-packets", does: "Reads the presentation time of every packet, to prove a file's timing.",
    argv: [...PROBE, "-show_streams", "-show_packets", "-show_entries", TIMING_ENTRIES, "-of", "json", p("input")],
    params: { input },
  },
  {
    tool: "ffprobe", id: "assembly-audio-present", does: "Reports whether a file carries an audio stream.",
    argv: [...PROBE, "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", p("input")],
    params: { input },
  },
  {
    tool: "ffmpeg", id: "assembly-stitch-picture", does: "Joins rendered chunks into one picture, copying every frame.",
    argv: ["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", p("video"), "-map", "0:v:0", "-c:v", "copy", "-r", p("fps"), "-movflags", "+faststart", p("output")],
    params: { video: input, fps: number(1, 1000), output },
  },
  {
    tool: "ffmpeg", id: "assembly-stitch-program", does: "Joins rendered chunks into one picture and sound, encoding the sound once.",
    argv: ["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", p("video"), "-f", "concat", "-safe", "0", "-i", p("audio"),
      "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-r", p("fps"), "-c:a", "aac", "-b:a", "320k", "-cutoff", "18000", "-movflags", "+faststart", p("output")],
    params: { video: input, audio: input, fps: number(1, 1000), output },
  },
  {
    tool: "ffmpeg", id: "assembly-conform-audio", does: "Conforms a mix to a delivery loudness by compressing and re-levelling it.",
    argv: ["ffmpeg", "-y", "-i", p("input"), "-c:v", "copy", "-af", p("filter"), "-c:a", "aac", p("output")],
    params: { input, filter: text(CONFORM_AUDIO), output },
  },
  {
    tool: "ffmpeg", id: "assembly-conform-linear", does: "Conforms a mix to a delivery loudness with one gain and a true-peak limiter.",
    argv: ["ffmpeg", "-y", "-v", "error", "-i", p("input"), "-map", "0:v?", "-map", "0:a", "-c:v", "copy", "-af", p("filter"), "-c:a", "aac", "-b:a", "256k",
      "-ar", "48000", "-ac", "2", "-movflags", "+faststart", p("output")],
    params: { input, filter: text(CONFORM_LINEAR), output },
  },
  {
    tool: "ffmpeg", id: "assembly-loudness", does: "Measures the integrated loudness and the true peak of a mix.",
    argv: ["ffmpeg", "-nostats", "-i", p("input"), "-filter_complex", "ebur128=peak=true", "-f", "null", "-"],
    params: { input },
  },
  {
    tool: "ffmpeg", id: "assembly-film-look", does: "Grains and weaves a finished cut once, uniformly.",
    argv: ["ffmpeg", "-y", "-v", "error", "-i", p("input"), "-f", "lavfi", "-i", p("plate"), "-filter_complex", p("graph"), "-map", "[v]", "-map", "0:a?",
      "-c:v", "libx264", "-preset", "slow", "-tune", "grain", "-crf", p("crf"), "-pix_fmt", "yuv420p", "-profile:v", "high",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-fps_mode", "cfr", "-r", p("fps"), "-frames:v", p("frames"),
      "-c:a", "copy", "-movflags", "+faststart", p("output")],
    params: { input, plate: text(GRAIN_PLATE), graph: text(FILM_GRAPH), crf: number(0, 51), fps: number(1, 1000), frames: number(1, 10000000), output },
  },
];

export const ASSEMBLY_COMMANDS: Readonly<Record<string, AssemblyCommand>> = Object.freeze(
  Object.fromEntries(COMMANDS.map((command) => [`${command.tool}/${command.id}`, command])),
);

export function assemblyCommandFor(tool: string, id: string): AssemblyCommand | undefined {
  return Object.hasOwn(ASSEMBLY_COMMANDS, `${tool}/${id}`) ? ASSEMBLY_COMMANDS[`${tool}/${id}`] : undefined;
}

/** Throws unless a declared command is exactly its reviewed grammar. */
export function assertAssemblyCommand(command: StudioToolCommand): void {
  const reviewed = assemblyCommandFor(command.tool, command.id);
  if (!reviewed) throw new Error(`${command.id}: no reviewed assembly grammar`);
  if (JSON.stringify(command.argv) !== JSON.stringify(reviewed.argv)) throw new Error(`${reviewed.id}: argv differs from its reviewed grammar`);
  const names = Object.keys(command.params).sort();
  if (JSON.stringify(names) !== JSON.stringify(Object.keys(reviewed.params).sort())) throw new Error(`${reviewed.id}: parameters differ from their reviewed grammar`);
  for (const name of names) {
    if (JSON.stringify(command.params[name]) !== JSON.stringify(reviewed.params[name])) throw new Error(`${reviewed.id}: parameter ${name} differs from its reviewed grammar`);
  }
}

/** The `lane: assembly` document. `contracts/studio/tool-commands/assembly.json` must equal this, byte for byte. */
export function assemblyCommandSet(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    lane: "assembly",
    commands: COMMANDS.map((command) => ({
      tool: command.tool,
      id: command.id,
      argv: command.argv,
      params: command.params,
      does: command.does,
      timeoutMs: ASSEMBLY_TIMEOUT_MS,
    })),
  };
}
