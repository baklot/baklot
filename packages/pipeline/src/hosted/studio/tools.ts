import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { validateStudioTool, type StudioTool } from "../../../../core/src/studio/tool.ts";
import { validateStudioToolCommandReferences, type StudioToolCommand } from "../../../../core/src/studio/tool-command.ts";

export interface StudioToolRegistry {
  readonly tools: readonly StudioTool[];
  readonly commands: readonly StudioToolCommand[];
  readonly byId: Readonly<Record<string, StudioTool>>;
  readonly commandsById: Readonly<Record<string, StudioToolCommand>>;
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
const MEDIA_INPUTS: Readonly<Record<string, {
  readonly argv: readonly (string | { readonly param: string })[];
  readonly mediaTypes: readonly string[];
  readonly filter?: string;
}>> = {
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
};
/** Reject declarations whose dynamic positions have no reviewed tool grammar. */
export function validateStudioCommandSafety(command: StudioToolCommand): void {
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
    const expected = script && ["blender", "--background", "--factory-startup", "--disable-autoexec", "-noaudio",
      "--python-exit-code", "1", "--python", `/opt/render/blender/${script}`, "--", "__backlot_blender_job.json"];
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
  const mediaProfile = MEDIA_INPUTS[`${command.tool}/${command.id}`];
  if (mediaProfile) {
    const expectedParams = [...new Set(mediaProfile.argv.flatMap(part => typeof part === "string" ? [] : [part.param]))].sort();
    if (JSON.stringify(command.argv) !== JSON.stringify(mediaProfile.argv) ||
      JSON.stringify(Object.keys(command.params).sort()) !== JSON.stringify(expectedParams) ||
      command.params.input?.kind !== "input" ||
      (mediaProfile.filter !== undefined && command.params[mediaProfile.filter]?.kind !== "filter")) {
      throw new Error("media command must use its fixed input grammar");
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
        (command.id === "speed" && arg.param === "audio-filter" && previous === "-af")); break;
      case "number": safe = executable === "ffmpeg" && (previous === "-framerate" || previous === "-frames:v"); break;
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

/** Pin mark decoding to librsvg rather than content detection or the SVG delegate. */
export function studioToolInputCoder(command: StudioToolCommand, parameter: string): string {
  return command.tool === "imagemagick" && command.id === "shared-mark-raster" && parameter === "input" ? "rsvg:" : "";
}

/** Fixed demuxer and decoder options for the bound MIME, never supplied as job arguments. */
export function studioMediaInputOptions(command: StudioToolCommand, parameter: string, mediaType: string | undefined, requestedFormat?: string): readonly string[] | null {
  const profile = MEDIA_INPUTS[`${command.tool}/${command.id}`];
  if (!profile || parameter !== "input") return null;
  if (!mediaType || !profile.mediaTypes.includes(mediaType)) throw new Error("unsupported media type");
  const protocol = command.argv.includes("-protocol_whitelist") ? [] : ["-protocol_whitelist", "file,pipe"];
  if (mediaType.startsWith("image/")) {
    const codec = mediaType === "image/png" ? "png" : mediaType === "image/jpeg" ? "mjpeg" : "webp";
    if (command.tool === "ffmpeg" && ["contact-sheet", "image-to-video", "encode-turntable"].includes(command.id)) {
      return [...protocol, "-format_whitelist", "image2", "-codec_whitelist", codec,
      ...(command.id === "image-to-video" ? ["-f", "image2", "-pattern_type", "none"] : []), "-c:v", codec];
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

/** Expand fixed input options before the input; all other argv positions remain unchanged. */
export function studioToolArgvWithInputOptions(command: StudioToolCommand, options: readonly string[] | null): readonly (string | { readonly param: string })[] {
  if (options === null) return command.argv;
  const input = command.argv.findIndex(part => typeof part !== "string" && part.param === "input");
  const insertion = command.tool === "ffmpeg" ? input - 1 : input;
  if (input < 1 || insertion < 1 || (command.tool === "ffmpeg" && command.argv[insertion] !== "-i") ||
    (command.tool !== "ffmpeg" && command.tool !== "ffprobe")) throw new Error("invalid media input position");
  return [...command.argv.slice(0, insertion), ...options, ...command.argv.slice(insertion)];
}

/** Text is data only, never a Blender argv position or an interpreter program. */
export function isSafeStudioCommandText(command: StudioToolCommand, value: string): boolean {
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
