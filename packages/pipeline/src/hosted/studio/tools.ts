import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { validateStudioTool, type StudioTool } from "../../../../core/src/studio/tool.ts";
import { validateStudioToolCommandReferences, type StudioToolCommand } from "../../../../core/src/studio/tool-command.ts";
import { assertProgramCommand, programCommandFor } from "./program-commands.ts";
import { assemblyCommandFor, assertAssemblyCommand } from "./assembly-commands.ts";

export interface StudioToolRegistry {
  readonly tools: readonly StudioTool[];
  readonly commands: readonly StudioToolCommand[];
  readonly byId: Readonly<Record<string, StudioTool>>;
  readonly commandsById: Readonly<Record<string, StudioToolCommand>>;
}

/** The same admission rule is used when a command is offered and when the worker runs it. */
export function studioRenderCommandAvailable(
  id: string,
  registry: StudioToolRegistry,
  render: Readonly<Record<string, unknown>>,
): boolean {
  if (id === "ffmpeg/encode-turntable" || !Object.hasOwn(render, id)) return false;
  const command = registry.commandsById[id];
  const tool = command && registry.byId[command.tool];
  return !!command && !!tool && tool.kind === "installed" && tool.runsOn.includes("render");
}

const CONTRACTS = fileURLToPath(new URL("../../../../../contracts/studio/", import.meta.url));
const RESEARCH = "docs/plans/studio-application/research/tools/";

function files(directory: string): string[] {
  return readdirSync(directory).filter((file) => file.endsWith(".json")).sort();
}
function readJson(path: string): unknown {
  try { return JSON.parse(readFileSync(path, "utf8")) as unknown; }
  catch (error) { throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`); }
}
function sourceRecord(name: string, source: string): boolean {
  return source === `${RESEARCH}${name}.md`;
}
function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

const STILL_MEDIA = ["image/png", "image/jpeg", "image/webp"] as const;
const AUDIO_MEDIA = ["audio/mp4", "audio/wav", "audio/x-wav", "audio/mpeg", "audio/flac", "audio/x-flac"] as const;
const REVIEW_MEDIA_TYPES = [...AUDIO_MEDIA, "video/mp4"] as const;
const REVIEW_VIDEO = ["video/mp4"] as const;
const param = (name: string) => ({ param: name });
const REVIEW_BASE = ["ffmpeg", "-nostdin", "-y", "-v", "error", "-xerror"] as const;
const REVIEW_PICTURE = [
  "-map", "0:v:0", "-map", "0:a:0?", "-vf", param("picture-filter"), "-fps_mode", "cfr",
  "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-profile:v", "high",
  "-g", param("keyframes"), "-keyint_min", param("keyframes"), "-sc_threshold", "0", "-bf", "0",
  "-x264-params", "open-gop=0", "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2", "-af", param("sound-filter"),
] as const;
const REVIEW_OUTPUT = ["-flush_packets", "1", "-fs", param("limit"), param("output")] as const;
const REVIEW_TAIL = ["-avoid_negative_ts", "disabled", "-movflags", "+faststart", "-use_editlist", "0", "-f", "mp4", ...REVIEW_OUTPUT] as const;
const REVIEW_IMAGE = [...REVIEW_BASE, "-i", param("input"), "-map", "0:v:0", "-an", "-vf", param("filter"),
  "-frames:v", "1", "-c:v", "mjpeg", "-q:v", "6", "-update", "1", "-f", "image2", ...REVIEW_OUTPUT] as const;
const REVIEW_KEYFRAME_FIELDS = "stream=codec_type,avg_frame_rate,nb_read_frames,duration,width,height,has_b_frames:format=duration";
const REVIEW_COMMANDS: Readonly<Record<string, { readonly argv: readonly (string | { readonly param: string })[]; readonly mediaTypes: readonly string[] }>> = {
  "ffprobe/review-probe": { argv: ["ffprobe", "-v", "error", "-show_entries", REVIEW_KEYFRAME_FIELDS, "-of", "json", param("input")], mediaTypes: REVIEW_MEDIA_TYPES },
  "ffprobe/review-count": { argv: ["ffprobe", "-v", "error", "-count_frames", "-show_entries", REVIEW_KEYFRAME_FIELDS, "-of", "json", param("input")], mediaTypes: REVIEW_MEDIA_TYPES },
  "ffprobe/review-keyframes": { argv: ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_frames", "-show_entries", "frame=key_frame,best_effort_timestamp_time", "-of", "json", param("input")], mediaTypes: REVIEW_VIDEO },
  "ffprobe/review-duration": { argv: ["ffprobe", "-v", "error", "-show_entries", "stream=codec_type,duration:format=duration", "-of", "json", param("input")], mediaTypes: REVIEW_MEDIA_TYPES },
  "ffmpeg/review-loudness": { argv: ["ffmpeg", "-nostdin", "-hide_banner", "-nostats", "-v", "info", "-i", param("input"), "-map", "0:a:0", "-vn", "-af", "ebur128=peak=true:framelog=quiet", "-f", "null", "-"], mediaTypes: REVIEW_MEDIA_TYPES },
  "ffmpeg/review-picture": { argv: [...REVIEW_BASE, "-i", param("input"), ...REVIEW_PICTURE, ...REVIEW_TAIL], mediaTypes: REVIEW_VIDEO },
  "ffmpeg/review-picture-short": { argv: [...REVIEW_BASE, "-i", param("input"), "-t", param("duration"), ...REVIEW_PICTURE, "-bsf:a", param("bitstream-filter"), ...REVIEW_TAIL], mediaTypes: REVIEW_VIDEO },
  "ffmpeg/review-window": { argv: [...REVIEW_BASE, "-ss", param("start"), "-i", param("input"), "-t", param("duration"), "-map", "0:v:0", "-map", "0:a:0?", "-frames:v", param("frames"), ...REVIEW_PICTURE.slice(4), ...REVIEW_TAIL], mediaTypes: REVIEW_VIDEO },
  "ffmpeg/review-window-short": { argv: [...REVIEW_BASE, "-ss", param("start"), "-i", param("input"), "-t", param("duration"), "-map", "0:v:0", "-map", "0:a:0?", "-frames:v", param("frames"), ...REVIEW_PICTURE.slice(4), "-bsf:a", param("bitstream-filter"), ...REVIEW_TAIL], mediaTypes: REVIEW_VIDEO },
  "ffmpeg/review-audio": { argv: [...REVIEW_BASE, "-i", param("input"), "-map", "0:a:0", "-vn", "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2", "-af", "aresample=async=1:first_pts=0", "-movflags", "+faststart", "-f", "mp4", ...REVIEW_OUTPUT], mediaTypes: REVIEW_MEDIA_TYPES },
  "ffmpeg/review-audio-window": { argv: [...REVIEW_BASE, "-ss", param("start"), "-t", param("duration"), "-i", param("input"), "-map", "0:a:0", "-vn", "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2", "-movflags", "+faststart", "-f", "mp4", ...REVIEW_OUTPUT], mediaTypes: ["audio/mp4"] },
  "ffmpeg/review-preview": { argv: REVIEW_IMAGE, mediaTypes: REVIEW_VIDEO },
  "ffmpeg/review-strip": { argv: REVIEW_IMAGE, mediaTypes: REVIEW_VIDEO },
};
const REVIEW_PARAMETERS: Readonly<Record<string, { readonly kind: "input" | "output" | "number" | "filter" | "time"; readonly pattern: string | null; readonly min: number | null; readonly max: number | null }>> = {
  input: { kind: "input", pattern: null, min: null, max: null },
  output: { kind: "output", pattern: null, min: null, max: null },
  limit: { kind: "number", pattern: "^[1-9][0-9]*$", min: 1, max: 2147483648 },
  keyframes: { kind: "number", pattern: "^[1-9][0-9]*$", min: 1, max: 60 },
  frames: { kind: "number", pattern: "^[1-9][0-9]*$", min: 1, max: 150 },
  start: { kind: "time", pattern: "^[0-9]+\\.[0-9]{6}$", min: null, max: null },
  duration: { kind: "time", pattern: "^[0-9]+\\.[0-9]{6}$", min: null, max: null },
  "picture-filter": { kind: "filter", pattern: ".+", min: null, max: null },
  "sound-filter": { kind: "filter", pattern: ".+", min: null, max: null },
  "bitstream-filter": { kind: "filter", pattern: ".+", min: null, max: null },
  filter: { kind: "filter", pattern: ".+", min: null, max: null },
};
const PRODUCTION_BASE = ["ffmpeg", "-nostdin", "-v", "error", "-xerror"] as const;
const PRODUCTION_FILTER = ["-filter_complex", param("graph"), "-map", "[out]"] as const;
const PRODUCTION_PICTURE = [...PRODUCTION_FILTER, "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
  "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-y", param("output")] as const;
const PRODUCTION_AUDIO = [...PRODUCTION_FILTER, "-vn", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", "-y", param("output")] as const;
const PRODUCTION_MEASURE = [...PRODUCTION_FILTER, "-f", "null", "-"] as const;

const MEDIA_INPUTS: Readonly<Record<string, {
  readonly argv: readonly (string | { readonly param: string })[];
  readonly mediaTypes: readonly string[];
  readonly filter?: string;
  readonly files?: { readonly min: number; readonly max: number; readonly name: string };
}>> = {
  ...REVIEW_COMMANDS,
  "ffmpeg/review-audio-concat": {
    argv: [...REVIEW_BASE, "-filter_complex_threads", "1", "-i", param("input"), "-filter_complex", param("graph"), "-map", "[out]", "-vn", "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2", "-f", "wav", ...REVIEW_OUTPUT],
    mediaTypes: AUDIO_MEDIA, filter: "graph", files: { min: 2, max: 500, name: "part-%d.audio" },
  },
  "ffprobe/streams": {
    argv: ["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", { param: "input" }],
    mediaTypes: [...STILL_MEDIA, ...AUDIO_MEDIA, "video/mp4"],
  },
  "ffprobe/audio-duration": {
    argv: ["ffprobe", "-v", "error", "-show_entries", "stream=codec_type,duration:format=duration", "-of", "json", { param: "input" }],
    mediaTypes: [...AUDIO_MEDIA, "video/mp4"],
  },
  "ffmpeg/transcribe-audio": {
    argv: ["ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe", "-f", { param: "format" }, "-i", { param: "input" }, "-map", "0:a:0", "-vn", "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", "-fs", "536870912", "-f", "wav", "-y", { param: "output" }],
    mediaTypes: AUDIO_MEDIA,
  },
  "ffmpeg/contact-sheet": {
    argv: ["ffmpeg", "-nostdin", "-v", "error", "-f", "image2", "-pattern_type", "sequence", "-framerate", "1", "-i", { param: "input" }, "-filter_complex", { param: "filter" }, "-frames:v", "1", "-y", { param: "output" }],
    mediaTypes: STILL_MEDIA,
  },
  "ffmpeg/image-to-video": {
    argv: ["ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe", "-loop", "1", "-framerate", { param: "fps" }, "-i", { param: "input" }, "-vf", { param: "filter" }, "-frames:v", { param: "frames" }, "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", { param: "output" }],
    mediaTypes: STILL_MEDIA,
  },
  "ffmpeg/encode-turntable": {
    argv: ["ffmpeg", "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file,pipe", "-f", "image2", "-framerate", "24", "-start_number", "0", "-i", { param: "input" }, "-frames:v", "24", "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-y", { param: "output" }],
    mediaTypes: ["image/png"],
  },
  "ffmpeg/trim": {
    argv: ["ffmpeg", "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file,pipe", "-i", { param: "input" }, "-ss", { param: "start" }, "-t", { param: "duration" }, "-map", "0:v:0", "-map", "0:a?", "-c:v", "libx264", "-c:a", "aac", "-y", { param: "output" }],
    mediaTypes: ["video/mp4"],
  },
  "ffmpeg/speed": {
    argv: ["ffmpeg", "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file,pipe", "-i", { param: "input" }, "-map", "0:v:0", "-map", "0:a?", "-vf", { param: "video-filter" }, "-af", { param: "audio-filter" }, "-fps_mode", "vfr", "-c:v", "libx264", "-c:a", "aac", "-y", { param: "output" }],
    mediaTypes: ["video/mp4"],
  },
  "ffmpeg/crop": {
    argv: ["ffmpeg", "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file,pipe", "-i", { param: "input" }, "-map", "0:v:0", "-map", "0:a?", "-vf", { param: "filter" }, "-c:v", "libx264", "-c:a", "copy", "-y", { param: "output" }],
    mediaTypes: ["video/mp4"],
  },
  "ffmpeg/reframe": {
    argv: ["ffmpeg", "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file,pipe", "-i", { param: "input" }, "-map", "0:v:0", "-map", "0:a?", "-vf", { param: "filter" }, "-c:v", "libx264", "-c:a", "copy", "-y", { param: "output" }],
    mediaTypes: ["video/mp4"],
  },
  "ffmpeg/colour": {
    argv: ["ffmpeg", "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file,pipe", "-i", { param: "input" }, "-map", "0:v:0", "-map", "0:a?", "-vf", { param: "filter" }, "-c:v", "libx264", "-c:a", "copy", "-y", { param: "output" }],
    mediaTypes: ["video/mp4"],
  },
  "ffprobe/shared-picture-dimensions": {
    argv: ["ffprobe", "-v", "error", "-protocol_whitelist", "file,pipe", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=s=x:p=0", { param: "input" }],
    mediaTypes: [...STILL_MEDIA, "video/mp4"],
  },
  "ffprobe/shared-product-duration": {
    argv: ["ffprobe", "-v", "error", "-protocol_whitelist", "file,pipe", "-show_entries", "format=duration", "-show_entries", "stream=duration,nb_frames,codec_type", "-of", "json", { param: "input" }],
    mediaTypes: ["video/mp4"],
  },
  "ffmpeg/shared-mark-scale": {
    argv: ["ffmpeg", "-nostdin", "-y", "-protocol_whitelist", "file,pipe", "-i", { param: "input" }, "-vf", { param: "scale" }, "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"],
    mediaTypes: STILL_MEDIA, filter: "scale",
  },
  "ffmpeg/shared-picture-frame": {
    argv: ["ffmpeg", "-nostdin", "-y", "-protocol_whitelist", "file,pipe", "-i", { param: "input" }, "-vf", { param: "frame" }, "-vframes", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"],
    mediaTypes: ["video/mp4"], filter: "frame",
  },
  "ffmpeg/shared-product-reference": {
    argv: ["ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe", "-i", { param: "input" }, "-vf", "scale=160:90", "-f", "rawvideo", "-pix_fmt", "gray", "-"],
    mediaTypes: STILL_MEDIA,
  },
  "ffmpeg/shared-product-samples": {
    argv: ["ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe", "-i", { param: "input" }, "-vf", { param: "sampling" }, "-f", "rawvideo", "-pix_fmt", "gray", "-"],
    mediaTypes: ["video/mp4"], filter: "sampling",
  },
  "ffmpeg/reel-picture-segment": {
    argv: [...PRODUCTION_BASE, "-i", param("input"), ...PRODUCTION_PICTURE],
    mediaTypes: REVIEW_VIDEO, filter: "graph", files: { min: 1, max: 15, name: "take-%d.mp4" },
  },
  "ffmpeg/reel-picture-join": {
    argv: [...PRODUCTION_BASE, "-i", param("input"), ...PRODUCTION_PICTURE],
    mediaTypes: REVIEW_VIDEO, filter: "graph", files: { min: 2, max: 16, name: "segment-%d.mp4" },
  },
  "ffmpeg/reel-audio-segment": {
    argv: [...PRODUCTION_BASE, "-i", param("input"), ...PRODUCTION_AUDIO],
    mediaTypes: AUDIO_MEDIA, filter: "graph", files: { min: 1, max: 15, name: "clip-%d.audio" },
  },
  "ffmpeg/reel-audio-join": {
    argv: [...PRODUCTION_BASE, "-i", param("input"), ...PRODUCTION_AUDIO],
    mediaTypes: ["audio/mp4"], filter: "graph", files: { min: 2, max: 16, name: "segment-%d.m4a" },
  },
  "ffmpeg/loop-palindrome": {
    argv: [...PRODUCTION_BASE, "-protocol_whitelist", "file,pipe", "-i", param("input"), ...PRODUCTION_PICTURE],
    mediaTypes: REVIEW_VIDEO, filter: "graph",
  },
  "ffmpeg/loop-seam": {
    argv: [...PRODUCTION_BASE, "-protocol_whitelist", "file,pipe", "-i", param("input"), ...PRODUCTION_MEASURE],
    mediaTypes: REVIEW_VIDEO, filter: "graph",
  },
  "ffmpeg/audio-envelope": {
    argv: [...PRODUCTION_BASE, "-protocol_whitelist", "file,pipe", "-i", param("input"), ...PRODUCTION_MEASURE],
    mediaTypes: REVIEW_MEDIA_TYPES, filter: "graph",
  },
  "ffmpeg/still-hold": {
    argv: [...PRODUCTION_BASE, "-protocol_whitelist", "file,pipe", "-loop", "1", "-i", param("input"), ...PRODUCTION_PICTURE],
    mediaTypes: STILL_MEDIA, filter: "graph",
  },
  "ffmpeg/source-conform": {
    argv: [...PRODUCTION_BASE, "-protocol_whitelist", "file,pipe", "-i", param("input"), ...PRODUCTION_PICTURE],
    mediaTypes: REVIEW_VIDEO, filter: "graph",
  },
  "ffmpeg/passage-still": {
    argv: ["ffmpeg", "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file,pipe", "-i", param("input"), "-vf", param("frame"), "-frames:v", "1", "-an", "-update", "1", "-y", param("output")],
    mediaTypes: REVIEW_VIDEO, filter: "frame",
  },
};
// These hashes pin the complete reviewed declarations, including parameter bounds.
const MASTER_COMMANDS: Readonly<Record<string, string>> = {
  "ffmpeg/master-picture": "c1bc1634a43144e920dd961a459bbe589bbcf90996ff578e600f5af7d6dc7b08",
  "ffmpeg/master-picture-video-copy": "07e4bc9bf38845167c47425099a16c82745cbbe50faa921e03a016b9b7dd4c22",
  "ffmpeg/master-picture-copy": "6f51f0979b5af449db4c6c3eaf35b3e655f086bd78b926b47af41a44a5428a90",
  "ffmpeg/master-sound-aac": "5012588c6a4df56345405f0178da4a47e936f0115fc66deaf2465578bd6e4598",
  "ffmpeg/master-sound-mp3": "f511bc4a05cec6fe543510d8a46a61e3bdc239089383b8bd8c267b415aeca7e0",
  "ffmpeg/master-sound-wav": "1854537cd1d6c4d3b363ba97c5e173e5d948cc24123a4dbdc2cd7bdea5ec2b3b",
  "ffmpeg/loudness": "1e9bc82bafd88407f36d9154988b94966b9bf92bca2ad06951b13aef6b731015",
  "ffmpeg/loudness-range": "b495b5489890286b90e177c52622e6690434f1f67885a3ce5dd232a9302f997b",
  "ffprobe/master-facts": "ae13550870e6782630c040d55554d456d1c6cd55eaf8595d29127e2ce30359de",
};

const PNG_NAME = "^[A-Za-z0-9][A-Za-z0-9._-]*\\.png$";
const SVG_NAME = "^[A-Za-z0-9][A-Za-z0-9._-]*\\.svg$";
const exactRule = (kind: string, pattern: string | null, min: number | null = null, max: number | null = null) => ({ kind, pattern, min, max });
const exactParam = (name: string) => ({ param: name });
/** Exact grammars for the mark placement and measurement commands. The measurement program is pinned by its SHA-256. */
const EXACT_MARK_COMMANDS: Readonly<Record<string, { readonly argv: readonly (string | { readonly param: string })[]; readonly params: Readonly<Record<string, unknown>>; readonly programAt?: number; readonly programDigest?: string }>> = {
  "imagemagick/mark-raster-transparent": {
    argv: ["magick", "-background", "none", "-define", "png:color-type=6", exactParam("input"), exactParam("output")],
    params: { input: exactRule("input", SVG_NAME), output: exactRule("output", PNG_NAME) },
  },
  "imagemagick/distort-perspective": {
    argv: ["magick", exactParam("input"), "-background", "none", "-virtual-pixel", "transparent", "-set", "option:distort:viewport", exactParam("extent"), "-distort", "Perspective", exactParam("points"), "-define", "png:color-type=6", exactParam("output")],
    params: { input: exactRule("input", PNG_NAME), extent: exactRule("filter", "^[1-9][0-9]{0,3}x[1-9][0-9]{0,3}$"), points: exactRule("filter", "^[0-9]{1,4},[0-9]{1,4}( [0-9]{1,4},[0-9]{1,4}){7}$"), output: exactRule("output", PNG_NAME) },
  },
  "imagemagick/composite-mark": {
    argv: ["magick", exactParam("input"), "-colorspace", "sRGB", exactParam("layer"), "-composite", exactParam("output")],
    params: { input: exactRule("input", PNG_NAME), layer: exactRule("input", PNG_NAME), output: exactRule("output", PNG_NAME) },
  },
  "opencv/trace-overlap": {
    argv: ["python3", "-I", "-c", "", exactParam("vector"), exactParam("plate"), exactParam("picture"), exactParam("red"), exactParam("green"), exactParam("blue"), exactParam("tolerance")],
    programAt: 3,
    programDigest: "sha256:e96e14ec0b26e42fe841989a28f10e11fe5d93e29d37688cdcb3804e373b99dd",
    params: { vector: exactRule("input", PNG_NAME), plate: exactRule("input", PNG_NAME), picture: exactRule("input", PNG_NAME), red: exactRule("number", null, 0, 255), green: exactRule("number", null, 0, 255), blue: exactRule("number", null, 0, 255), tolerance: exactRule("number", null, 0, 255) },
  },
};
/** Object keys are sorted, so a comparison does not depend on the order a file lists them. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    : item);
}
/** Reject declarations whose dynamic positions have no reviewed tool grammar. */
export function validateStudioCommandSafety(command: StudioToolCommand, reviewedScripts: readonly string[] = []): void {
  const masterHash = MASTER_COMMANDS[`${command.tool}/${command.id}`];
  if (masterHash) {
    if (createHash("sha256").update(JSON.stringify(command)).digest("hex") !== masterHash) throw new Error("master command differs from reviewed declaration");
    return;
  }
  const program = programCommandFor(command.tool, command.id);
  if (program) { assertProgramCommand(command, program); return; }
  if (assemblyCommandFor(command.tool, command.id)) { assertAssemblyCommand(command); return; }
  for (const [name, parameter] of Object.entries(command.params)) {
    if (["text", "filter", "time"].includes(parameter.kind) && parameter.pattern === null) throw new Error(`${name}: parameter needs a pattern`);
    if (parameter.kind === "number" && (parameter.min === null || parameter.max === null || !Number.isFinite(parameter.min) || !Number.isFinite(parameter.max))) {
      throw new Error(`${name}: number needs finite minimum and maximum`);
    }
  }
  const executable = command.argv[0];
  if (executable === "blender" && command.id !== "version") {
    const scripts: Readonly<Record<string, string>> = {
      "normalize-model": "build_scene.py",
      "turntable": "render_turntable.py",
      "render-into-plate": "render_into_plate.py",
      "staging-guide": "render_into_plate.py",
      "mark-sign": "mark_sign.py",
    };
    const script = scripts[command.id];
    const declaredScript = command.argv[8];
    const scriptPath = typeof declaredScript === "string" && reviewedScripts.includes(declaredScript) && declaredScript.endsWith(`/${script}`)
      ? declaredScript : `/opt/render/blender/${script}`;
    const expected = script && ["blender", "--background", "--factory-startup", "--disable-autoexec", "-noaudio",
      "--python-exit-code", "1", "--python", scriptPath, "--", "__backlot_blender_job.json"];
    if (!expected || command.argv.length !== expected.length || command.argv.some((arg, index) => arg !== expected[index])) {
      throw new Error("Blender command must use its fixed reviewed script and job file");
    }
    const code = command.params.code;
    if (!code || code.kind !== "text" || !/^\^sha256:[a-f0-9]{64}\$$/.test(code.pattern ?? "")) {
      throw new Error("Blender command needs an exact reviewed code digest");
    }
  }
  if (command.tool === "ffmpeg" && command.id === "encode-turntable") {
    const expected = ["ffmpeg", "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file,pipe", "-f", "image2",
      "-framerate", "24", "-start_number", "0", "-i", { param: "input" }, "-frames:v", "24", "-an",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-y", { param: "output" }];
    const input = command.params.input, output = command.params.output;
    if (JSON.stringify(command.argv) !== JSON.stringify(expected) ||
      Object.keys(command.params).sort().join(",") !== "input,output" ||
      !input || input.kind !== "input" || input.pattern !== "^turntable-frame-%d\\.png$" ||
      !output || output.kind !== "output" || output.pattern !== "^[A-Za-z0-9][A-Za-z0-9._-]*\\.mp4$") {
      throw new Error("turntable encoder must use its fixed frame and output grammar");
    }
  }
  const markRaster = command.tool === "imagemagick" && command.id === "shared-mark-raster";
  if (markRaster) {
    const input = command.params.input, output = command.params.output;
    if (JSON.stringify(command.argv) !== JSON.stringify(["magick", { param: "input" }, { param: "output" }]) ||
      Object.keys(command.params).sort().join(",") !== "input,output" ||
      !input || input.kind !== "input" || input.pattern !== "^[A-Za-z0-9][A-Za-z0-9._-]*\\.svg$" ||
      !output || output.kind !== "output" || output.pattern !== "^[A-Za-z0-9][A-Za-z0-9._-]*\\.png$") {
      throw new Error("mark rasterizer must use its fixed SVG and PNG grammar");
    }
  }
  const exact = EXACT_MARK_COMMANDS[`${command.tool}/${command.id}`];
  if (exact) {
    const program = exact.programAt === undefined ? undefined : command.argv[exact.programAt];
    if (exact.programAt !== undefined && (typeof program !== "string" || `sha256:${createHash("sha256").update(program).digest("hex")}` !== exact.programDigest)) {
      throw new Error(`${command.tool}/${command.id} must run its reviewed measurement program`);
    }
    const argv = command.argv.map((part, index) => index === exact.programAt ? "" : part);
    if (canonicalJson(argv) !== canonicalJson(exact.argv) || canonicalJson(command.params) !== canonicalJson(exact.params)) {
      throw new Error(`${command.tool}/${command.id} must use its fixed grammar`);
    }
    return;
  }
  const review = REVIEW_COMMANDS[`${command.tool}/${command.id}`];
  if (review && Object.entries(command.params).some(([name, rule]) => JSON.stringify(rule) !== JSON.stringify(REVIEW_PARAMETERS[name]))) {
    throw new Error("review command parameters must use the fixed bounds");
  }
  if (command.tool === "ffmpeg" && command.id === "review-version" &&
    (JSON.stringify(command.argv) !== JSON.stringify(["ffmpeg", "-version"]) || Object.keys(command.params).length !== 0)) {
    throw new Error("review version must use its fixed grammar");
  }
  const mediaProfile = MEDIA_INPUTS[`${command.tool}/${command.id}`];
  if (mediaProfile) {
    const expectedParams = [...new Set(mediaProfile.argv.flatMap(part => typeof part === "string" ? [] : [part.param]))].sort();
    if (JSON.stringify(command.argv) !== JSON.stringify(mediaProfile.argv) ||
      JSON.stringify(Object.keys(command.params).sort()) !== JSON.stringify(expectedParams) ||
      command.params.input?.kind !== "input" ||
      (mediaProfile.filter !== undefined && command.params[mediaProfile.filter]?.kind !== "filter")) {
      throw new Error("media command must use its fixed input grammar");
    }
    if (mediaProfile.files && command.params.input?.pattern !== `^${mediaProfile.files.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) {
      throw new Error("repeated media input must use its fixed name grammar");
    }
  } else if ((command.tool === "ffmpeg" || command.tool === "ffprobe") &&
    Object.values(command.params).some(parameter => parameter.kind === "input")) {
    throw new Error("no safe argument grammar for this media input");
  }
  for (let index = 1; index < command.argv.length; index++) {
    const arg = command.argv[index]!;
    if (typeof arg === "string") continue;
    const parameter = command.params[arg.param];
    if (!parameter) throw new Error(`${arg.param}: undeclared parameter`);
    const previous = command.argv[index - 1];
    const last = index === command.argv.length - 1;
    let safe = false;
    switch (parameter.kind) {
      case "input":
        safe = (executable === "ffmpeg" && previous === "-i") ||
          (executable === "ffprobe" && last) ||
          ((executable === "whisper-cli" || executable === "whisper-vad-speech-segments") && previous === "-f") ||
          (markRaster && index === 1);
        break;
      case "output":
        safe = (executable === "ffmpeg" && last) || (executable === "whisper-cli" && previous === "-of") || (markRaster && last);
        if (safe && executable === "whisper-cli") studioToolOutputSuffix(command, arg.param);
        break;
      case "text": safe = executable === "ffmpeg" && previous === "-f"; break;
      case "filter": safe = executable === "ffmpeg" && (previous === "-vf" || previous === "-filter_complex" ||
        (command.id === "speed" && arg.param === "audio-filter" && previous === "-af") ||
        (review !== undefined && ((arg.param === "sound-filter" && previous === "-af") || (arg.param === "bitstream-filter" && previous === "-bsf:a")))); break;
      case "number": safe = executable === "ffmpeg" && (previous === "-framerate" || previous === "-frames:v" ||
        (review !== undefined && arg.param === "keyframes" && (previous === "-g" || previous === "-keyint_min")) ||
        ((review !== undefined || command.id === "review-audio-concat") && arg.param === "limit" && previous === "-fs")); break;
      case "time": safe = executable === "ffmpeg" && (previous === "-ss" || previous === "-t" || previous === "-to"); break;
    }
    if (!safe) throw new Error(`${arg.param}: no safe argument grammar for this tool position`);
  }
}

/** whisper's fixed -ojf mode writes JSON at the -of prefix plus .json. */
export function studioToolOutputSuffix(command: StudioToolCommand, parameter: string): string {
  if (command.argv[0] !== "whisper-cli") return "";
  const outputFlags = command.argv.filter((arg): arg is string => typeof arg === "string" && /^--?o(?:utput)?/.test(arg));
  if (outputFlags.length !== 2 || !outputFlags.includes("-ojf") || !outputFlags.includes("-of")) throw new Error(`${parameter}: unsupported whisper output mode`);
  return ".json";
}

/** Pin decoders: librsvg for vector marks, and the PNG coder for placed pictures. */
export function studioToolInputCoder(command: StudioToolCommand, parameter: string): string {
  if (command.tool !== "imagemagick") return "";
  if (command.id === "shared-mark-raster" || command.id === "mark-raster-transparent") return parameter === "input" ? "rsvg:" : "";
  if (command.id === "distort-perspective") return parameter === "input" ? "png:" : "";
  if (command.id === "composite-mark") return parameter === "input" || parameter === "layer" ? "png:" : "";
  return "";
}

/** Fixed demuxer and decoder options for the bound MIME, never supplied as job arguments. */
export function studioMediaInputOptions(command: StudioToolCommand, parameter: string, mediaType: string | undefined, requestedFormat?: string): readonly string[] | null {
  const program = programCommandFor(command.tool, command.id);
  if (program) {
    if (!program.media.includes(parameter)) return null;
    if (!mediaType || !program.mediaTypes.includes(mediaType)) throw new Error("unsupported media type");
    return [];
  }
  if (assemblyCommandFor(command.tool, command.id)) return null;
  if (parameter === "input" && MASTER_COMMANDS[`${command.tool}/${command.id}`]) {
    if (!mediaType || !REVIEW_MEDIA_TYPES.includes(mediaType as typeof REVIEW_MEDIA_TYPES[number])) throw new Error("unsupported media type");
    const format = mediaType === "audio/wav" || mediaType === "audio/x-wav" ? "wav" : mediaType === "audio/mpeg" ? "mp3" : mediaType === "audio/flac" || mediaType === "audio/x-flac" ? "flac" : "mov";
    return ["-protocol_whitelist", "file", "-format_whitelist", format, "-f", format, ...(format === "mov" ? ["-enable_drefs", "0", "-use_absolute_path", "0"] : [])];
  }
  const profile = MEDIA_INPUTS[`${command.tool}/${command.id}`];
  if (!profile || parameter !== "input") return null;
  if (!mediaType || !profile.mediaTypes.includes(mediaType)) throw new Error("unsupported media type");
  const protocol = command.argv.includes("-protocol_whitelist") ? [] : ["-protocol_whitelist", Object.hasOwn(REVIEW_COMMANDS, `${command.tool}/${command.id}`) ? "file" : "file,pipe"];
  if (mediaType.startsWith("image/")) {
    const codec = mediaType === "image/png" ? "png" : mediaType === "image/jpeg" ? "mjpeg" : "webp";
    if (command.tool === "ffmpeg" && ["contact-sheet", "image-to-video", "encode-turntable", "still-hold"].includes(command.id)) {
      return [...protocol, "-format_whitelist", "image2", "-codec_whitelist", codec,
      ...(command.id === "image-to-video" || command.id === "still-hold" ? ["-f", "image2", "-pattern_type", "none"] : []), "-c:v", codec];
    }
    const format = mediaType === "image/png" ? "png_pipe" : mediaType === "image/jpeg" ? "jpeg_pipe" : "webp_pipe";
    return [...protocol, "-format_whitelist", format, "-codec_whitelist", codec, "-f", format];
  }
  const format = mediaType === "audio/wav" || mediaType === "audio/x-wav" ? "wav" :
    mediaType === "audio/mpeg" ? "mp3" : mediaType === "audio/flac" || mediaType === "audio/x-flac" ? "flac" : "mov";
  const transcribe = command.tool === "ffmpeg" && command.id === "transcribe-audio";
  if (transcribe && requestedFormat !== undefined && requestedFormat !== format) throw new Error("media format does not match its type");
  return [...protocol, "-format_whitelist", format, ...(transcribe ? [] : ["-f", format]),
  ...(format === "mov" ? ["-enable_drefs", "0", "-use_absolute_path", "0"] : [])];
}

export type StudioToolArgvPart = string | { readonly param: string; readonly file?: number };

/** Repeated files are explicit argv inputs, not an ffmpeg image sequence. */
export function studioRepeatedInput(command: StudioToolCommand): { readonly min: number; readonly max: number; readonly name: string } | null {
  return MEDIA_INPUTS[`${command.tool}/${command.id}`]?.files ?? null;
}

export function studioRepeatedInputName(name: string, index: number, maxIndex = 15): string {
  if (!/^[^%]*%d[^%]*$/.test(name) || !Number.isInteger(index) || index < 0 || index > maxIndex || maxIndex > 499) {
    throw new Error("invalid repeated input name or index");
  }
  return name.replace("%d", String(index));
}

/** Expand fixed per-file options without allowing a job to supply argv. */
export function studioToolArgvTemplate(command: StudioToolCommand, mediaTypes: readonly (string | undefined)[], requestedFormat?: string): readonly StudioToolArgvPart[] {
  if (MASTER_COMMANDS[`${command.tool}/${command.id}`]) {
    if (mediaTypes.length !== 1) throw new Error("invalid media input count");
    const input = command.argv.findIndex(part => typeof part !== "string" && part.param === "input");
    const insertion = command.tool === "ffmpeg" ? input - 1 : input;
    if (input < 1 || insertion < 1) throw new Error("invalid media input position");
    return [...command.argv.slice(0, insertion), ...studioMediaInputOptions(command, "input", mediaTypes[0])!, ...command.argv.slice(insertion)];
  }
  const profile = MEDIA_INPUTS[`${command.tool}/${command.id}`];
  if (!profile) return command.argv;
  const files = profile.files;
  if (!Array.isArray(mediaTypes) || (files
    ? mediaTypes.length < files.min || mediaTypes.length > files.max
    : mediaTypes.length !== 1)) throw new Error("invalid media input count");
  const input = command.argv.findIndex(part => typeof part !== "string" && part.param === "input");
  const insertion = command.tool === "ffmpeg" ? input - 1 : input;
  if (input < 1 || insertion < 1 || (command.tool === "ffmpeg" && command.argv[insertion] !== "-i") ||
    (command.tool !== "ffmpeg" && command.tool !== "ffprobe")) throw new Error("invalid media input position");
  if (!files) {
    const options = studioMediaInputOptions(command, "input", mediaTypes[0], requestedFormat)!;
    return [...command.argv.slice(0, insertion), ...options, ...command.argv.slice(insertion)];
  }
  const expanded: StudioToolArgvPart[] = [];
  for (let file = 0; file < mediaTypes.length; file++) {
    expanded.push(...studioMediaInputOptions(command, "input", mediaTypes[file], requestedFormat)!, "-i", { param: "input", file });
  }
  return [...command.argv.slice(0, insertion), ...expanded, ...command.argv.slice(input + 1)];
}

/** Text is data only, never a Blender argv position or an interpreter program. */
export function isSafeStudioCommandText(command: StudioToolCommand, value: string): boolean {
  if (programCommandFor(command.tool, command.id)) return true;
  if (assemblyCommandFor(command.tool, command.id)) return true;
  if (command.argv[0] === "ffmpeg") return /^(?:wav|mp3|mov|flac)$/.test(value);
  return command.argv[0] === "blender" &&
    ["normalize-model", "turntable", "render-into-plate", "staging-guide", "mark-sign"].includes(command.id) &&
    (/^[A-Za-z0-9_-]+$/.test(value) || /^(?:none|sha256:[a-f0-9]{64})$/.test(value));
}


/** Validates the records themselves. Captured evidence and image versions are checked in CI. */
export function readStudioToolRegistry(directory: string): StudioToolRegistry {
  const toolDirectory = join(directory, "tools");
  const tools = files(toolDirectory).map((file) => {
    const path = join(toolDirectory, file);
    const parsed = validateStudioTool(readJson(path));
    if (!parsed.valid) throw new Error(`${path}: ${JSON.stringify(parsed.failures)}`);
    const tool = parsed.value;
    if (file !== `${tool.id}.json`) throw new Error(`${path}: tool id does not match its file`);
    if (!sourceRecord(tool.id, tool.commercialUse.source)) throw new Error(`${path}: missing commercial-use source`);
    if (tool.kind === "installed" && (!tool.licence || !tool.versionSource ||
      !sourceRecord(tool.id, tool.licence.source.record) || !sourceRecord(tool.id, tool.versionSource.record))) {
      throw new Error(`${path}: missing licence or version source`);
    }
    for (const dependency of tool.dependencies) {
      if (!sourceRecord(dependency.name, dependency.source.record) || !sourceRecord(dependency.name, dependency.versionSource.record)) {
        throw new Error(`${path}: missing dependency source for ${dependency.name}`);
      }
    }
    if (tool.versionCheck && !tool.executables.includes(tool.versionCheck.argv[0]!)) {
      throw new Error(`${path}: version check names another executable`);
    }
    return tool;
  });
  const byId: Record<string, StudioTool> = Object.create(null) as Record<string, StudioTool>;
  for (const tool of tools) {
    if (Object.hasOwn(byId, tool.id)) throw new Error(`duplicate tool ${tool.id}`);
    byId[tool.id] = tool;
  }
  const commands: StudioToolCommand[] = [];
  const commandsById: Record<string, StudioToolCommand> = Object.create(null) as Record<string, StudioToolCommand>;
  const commandDirectory = join(directory, "tool-commands");
  for (const file of files(commandDirectory)) {
    const path = join(commandDirectory, file);
    const parsed = validateStudioToolCommandReferences(readJson(path), tools);
    if (!parsed.valid) throw new Error(`${path}: ${JSON.stringify(parsed.failures)}`);
    if (file !== `${parsed.value.lane}.json`) throw new Error(`${path}: lane does not match its file`);
    for (const command of parsed.value.commands) {
      try { validateStudioCommandSafety(command); }
      catch (error) { throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`); }
      const id = `${command.tool}/${command.id}`;
      if (Object.hasOwn(commandsById, id)) throw new Error(`${path}: duplicate command ${id}`);
      commands.push(command);
      commandsById[id] = command;
    }
  }
  return freeze({ tools, commands, byId, commandsById });
}

let cached: StudioToolRegistry | undefined;
/** Reads the shipped registry once per process. */
export function loadStudioToolRegistry(): StudioToolRegistry {
  return (cached ??= readStudioToolRegistry(CONTRACTS));
}
