import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { constants } from "node:fs";
import { copyFile, link, lstat, open, readFile, readdir, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { isSafeStudioToolFileName } from "../../core/src/studio/render-job.ts";
import { validateStudioToolCommandReferences, type StudioToolCommand } from "../../core/src/studio/tool-command.ts";
import { studioProductionGraphInputs } from "../../pipeline/src/hosted/studio/l-prod-graphs.ts";
import { isSafeStudioCommandText, studioMediaInputOptions, studioRepeatedInput, studioRepeatedInputName, studioToolArgvTemplate, studioToolInputCoder, studioToolOutputSuffix, validateStudioCommandSafety, type StudioToolRegistry } from "../../pipeline/src/hosted/studio/tools.ts";
import { validateContainer } from "./inspection/container.ts";
import { reviewAudioConcatGraph } from "./review-profile.ts";
import { assertSafeSvgMark, SVG_MARK_LIMIT } from "./svg-mark.ts";

export interface StudioCommandWorkspace {
  /** Private per-job directory created by the worker, not supplied by a request. */
  readonly directory: string;
  /** The worker binds input names to authorized stored digests and local copies. */
  readonly resolveInput: (name: string) => Promise<StudioCommandInput | null>;
  readonly deadlineMs?: number;
  readonly reviewedScripts?: readonly string[];
}
export type StudioCommandInput = { readonly path: string; readonly digest: string; readonly mediaType?: string } | { readonly sequence: readonly { readonly path: string; readonly digest: string; readonly mediaType?: string }[] };
export interface StudioCommandResult {
  readonly tool: { readonly id: string; readonly version: string };
  readonly argv: readonly string[];
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly exitCode: number;
  readonly outputs: Readonly<Record<string, string>>;
  /** Present only for a run under a proof worker's interpreter binding. */
  readonly runtime?: StudioCommandRuntime;
}
const internalTurntableWorkspaces = new WeakSet<StudioCommandWorkspace>();
const DIGEST = /^sha256:[0-9a-f]{64}$/;
// Dynamic filters use only these closed grammars; no expression can name a file or protocol.
const SAFE_FILTER = /^scale=\d+:\d+:force_original_aspect_ratio=decrease,pad=\d+:\d+:\(ow-iw\)\/2:\(oh-ih\)\/2(?:,tile=\d+x\d+)?$/;
const SPEED_FACTOR = /^(?:0\.[5-9][0-9]{0,5}|1(?:\.[0-9]{1,6})?|2(?:\.0{1,6})?)$/;
const PRODUCTION_GRAPHS: Readonly<Record<string, true>> = {
  "reel-picture-segment": true, "reel-picture-join": true, "reel-audio-segment": true, "reel-audio-join": true,
  "loop-palindrome": true, "loop-seam": true, "audio-envelope": true, "still-hold": true, "source-conform": true,
};
function safeFilter(command: string, name: string, value: string): boolean {
  if (command.startsWith("master-")) {
    if (name === "gain-filter") {
      const match = /^(?:atrim=end_sample=([1-9]\d*),)?volume=(-?\d+(?:\.\d+)?)dB$/.exec(value);
      return match !== null && (match[1] === undefined || Number.isSafeInteger(Number(match[1]))) && Math.abs(Number(match[2])) <= 100;
    }
    if (name === "picture-filter" && command === "master-picture") {
      const match = /^scale=([1-9]\d{0,3}):([1-9]\d{0,3}):flags=lanczos,format=yuv420p$/.exec(value);
      return match !== null && Number(match[1]) <= 8192 && Number(match[2]) <= 8192;
    }
    return false;
  }
  if (command === "loudness" || command === "loudness-range") {
    if (name !== "graph") return false;
    const trim = "(?:atrim=end_sample=([1-9]\\d*),)?";
    const expression = command === "loudness"
      ? `^\\[0:a:0\\]asplit=2\\[count_in\\]\\[loud_in\\];\\[count_in\\]astats=measure_perchannel=none:measure_overall=Number_of_samples\\[count\\];\\[loud_in\\]${trim}ebur128=peak=true\\[loud\\]$`
      : `^\\[0:a:0\\]${trim}apad=pad_dur=1\\.5,ebur128$`;
    const match = new RegExp(expression).exec(value);
    return match !== null && (match[1] === undefined || Number.isSafeInteger(Number(match[1])));
  }
  if (command === "review-audio-concat") {
    const match = /concat=n=([1-9]\d*):v=0:a=1\[out\]$/.exec(value);
    const count = match ? Number(match[1]) : 0;
    return name === "graph" && count >= 2 && count <= 500 && value === reviewAudioConcatGraph(count);
  }
  if (Object.hasOwn(PRODUCTION_GRAPHS, command)) return name === "graph" && studioProductionGraphInputs(command, value) !== null;
  if (command === "review-picture" || command === "review-picture-short" || command === "review-window" || command === "review-window-short") {
    if (name === "picture-filter") {
      const match = /^fps=([1-9]\d{0,2}),scale=w='min\(1280,iw\)':h=-2:flags=bicubic,format=yuv420p$/.exec(value);
      return match !== null && Number(match[1]) <= 120;
    }
    if (name === "sound-filter") {
      const short = /^aresample=async=1:first_pts=0,atrim=end_sample=([1-9]\d*),volume=0,asetpts=PTS-STARTPTS,apad=whole_len=([1-9]\d*)$/.exec(value);
      if (short) return command.endsWith("-short") && Number(short[1]) <= 1024 && short[1] === short[2];
      const long = /^aresample=async=1:first_pts=0,atrim=end_sample=([1-9]\d*),atrim=start_sample=1024,asetpts=PTS-STARTPTS,apad=whole_len=([1-9]\d*)$/.exec(value);
      return long !== null && !command.endsWith("-short") && Number(long[1]) > 1024 &&
        Number(long[1]) <= 10368000000 && Number(long[2]) === Number(long[1]) - 1024;
    }
    if (name === "bitstream-filter") {
      const match = /^noise=drop='gte\(n\\,1\)',setts=pts=0:dts=0:duration=([1-9]\d*)$/.exec(value);
      return command.endsWith("-short") && match !== null && Number(match[1]) <= 1024;
    }
    return false;
  }
  if (command === "review-preview" || command === "review-strip") {
    if (name !== "filter") return false;
    const preview = /^scale=([1-9]\d{0,3}):([1-9]\d{0,3}):flags=bicubic$/.exec(value);
    if (preview) return command === "review-preview" && Number(preview[1]) <= 8192 && Number(preview[2]) <= 8192;
    const strip = /^select='((?:eq\(n\\,\d+\))(?:\+eq\(n\\,\d+\))*)',scale=([1-9]\d{0,3}):([1-9]\d{0,3}):flags=bicubic,tile=([1-6])x([1-4])$/.exec(value);
    if (!strip || command !== "review-strip" || Number(strip[2]) > 8192 || Number(strip[3]) > 8192) return false;
    const frames = [...strip[1]!.matchAll(/eq\(n\\,(\d+)\)/g)].map((match) => Number(match[1]));
    return frames.length >= 1 && frames.length <= 24 && frames.every((frame) => frame < 216000);
  }
  if (command === "speed") {
    const prefix = name === "video-filter" ? "setpts=PTS/" : name === "audio-filter" ? "atempo=" : null;
    return prefix !== null && value.startsWith(prefix) && SPEED_FACTOR.test(value.slice(prefix.length));
  }
  if (command === "crop" || command === "reframe") {
    if (name !== "filter") return false;
    const match = /^crop=([1-9]\d{0,3}):([1-9]\d{0,3}):(0|[1-9]\d{0,3}):(0|[1-9]\d{0,3}):exact=1(?:,scale=([1-9]\d{0,3}):([1-9]\d{0,3}))?$/.exec(value);
    if (!match || (command === "crop") !== (match[5] === undefined)) return false;
    return match.slice(1).every((part) => part === undefined || Number(part) <= 8192);
  }
  if (command === "colour") {
    if (name !== "filter") return false;
    const match = /^eq=brightness=(-?(?:0(?:\.\d{1,6})?|1(?:\.0{1,6})?)):contrast=((?:[01](?:\.\d{1,6})?|2(?:\.0{1,6})?)):saturation=((?:[0-2](?:\.\d{1,6})?|3(?:\.0{1,6})?))$/.exec(value);
    return match !== null && Number(match[1]) >= -1 && Number(match[1]) <= 1 &&
      Number(match[2]) >= 0 && Number(match[2]) <= 2 && Number(match[3]) >= 0 && Number(match[3]) <= 3;
  }
  if (command === "shared-mark-scale") {
    const match = name === "scale" ? /^scale=([1-9]\d{0,3}):([1-9]\d{0,3}):flags=lanczos$/.exec(value) : null;
    return match !== null && Number(match[1]) <= 8192 && Number(match[2]) <= 8192;
  }
  if (command === "shared-picture-frame" || command === "passage-still") return name === "frame" && /^select=eq\(n\\,(?:0|[1-9]\d{0,6})\)$/.test(value);
  if (command === "shared-product-samples") {
    const match = name === "sampling" ? /^(?:fps=([1-9]\d{0,2}\.\d{4}),)?scale=160:90$/.exec(value) : null;
    return match !== null && (match[1] === undefined || Number(match[1]) <= 240);
  }
  if (command === "distort-perspective") {
    if (name === "extent") return /^[1-9]\d{0,3}x[1-9]\d{0,3}$/.test(value) && value.split("x").every((part) => Number(part) <= 8192);
    return name === "points" && /^\d{1,4},\d{1,4}(?: \d{1,4},\d{1,4}){7}$/.test(value) && value.split(/[ ,]/).every((part) => Number(part) <= 8192);
  }
  return SAFE_FILTER.test(value);
}
const MAX_OUTPUT = 4 * 1024 * 1024;
/** Commands that print one line per frame or per 100 milliseconds, so their raw output grows with the length of the cut. Measured
 * with ffmpeg 8.1.2: levels (two metadata filters) print about 494 KB a minute at 30 fps, so about 988 KB at 60 fps; scene
 * scores, printed on stdout, about 118 KB a minute at 30 fps and 237 KB at 60 fps (ffmpeg 7.1.5 prints the same bytes); loudness
 * about 97 KB a minute at any rate. At 256 MiB the runner reads about 4.5 hours of 60 fps levels, 19 hours of 60 fps scene scores
 * and 46 hours of loudness (the padded range pass prints the same one line per 100 ms). The render keeps a summary of the scene scores, so its outcome does not grow with the cut. A longer cut
 * fails with the output limit. */
const PER_FRAME_OUTPUT: Readonly<Record<string, true>> = { "l-edit-ebur128": true, "l-edit-scdet": true, "l-edit-signalstats": true, "loudness": true, "loudness-range": true };
export function outputLimit(toolId: string, commandId: string): number {
  if (toolId === "ffprobe" && (commandId === "review-keyframes" || commandId === "assembly-timing-packets")) return 32 * 1024 * 1024;
  if (toolId === "ffmpeg" && PER_FRAME_OUTPUT[commandId] === true) return 256 * 1024 * 1024;
  return MAX_OUTPUT;
}

/** The ways `stageJobInput` puts a file in place. A test replaces one to reach a branch this host cannot. */
export interface StageJobInputOps {
  readonly cloneOrCopy: (source: string, destination: string) => Promise<void>;
  readonly link: (source: string, destination: string) => Promise<void>;
  readonly copy: (source: string, destination: string) => Promise<void>;
}
const STAGE_OPS: StageJobInputOps = {
  cloneOrCopy: (source, destination) => copyFile(source, destination, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL),
  link: (source, destination) => link(source, destination),
  copy: (source, destination) => copyFile(source, destination, constants.COPYFILE_EXCL),
};
function exists(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST";
}

/**
 * Stages `source` in a job directory as `destination`, which must not exist (an existing one is an error in every branch).
 * macOS never links: a hard-linked file can resolve to the other link's path there (measured on macOS 27.0 / APFS, one
 * `realpath` in about 900 came back as the source's path after the source was opened by its other name), which `verifiedFile`
 * then refuses as outside the job directory. So macOS clones where the volume can (APFS) and copies where it cannot. Every other
 * platform keeps the hard link, which has no aliasing there and costs nothing; a link that fails for any reason but "exists",
 * such as across devices, falls back to an exclusive copy.
 */
export async function stageJobInput(source: string, destination: string, platform: string = process.platform, ops: StageJobInputOps = STAGE_OPS): Promise<void> {
  if (platform === "darwin") return ops.cloneOrCopy(source, destination);
  try { return await ops.link(source, destination); }
  catch (error) { if (exists(error)) throw error; }
  await ops.copy(source, destination);
}

async function verifiedFile(input: { readonly path: string; readonly digest: string }, directory: string): Promise<string> {
  if (!DIGEST.test(input.digest)) throw new Error("input is not authorized for this job");
  const info = await lstat(input.path);
  if (!info.isFile()) throw new Error("input is not a regular file");
  const path = await realpath(input.path);
  const within = relative(directory, path);
  if (!within || within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)) throw new Error("input is outside the job directory");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  if (`sha256:${hash.digest("hex")}` !== input.digest) throw new Error("input digest mismatch");
  return path;
}

async function verifiedInput(name: string, directory: string, workspace: StudioCommandWorkspace, command: StudioToolCommand, exactSequenceLength?: number): Promise<{ path: string; mediaType: string | undefined; sequence: boolean }> {
  if (!isSafeStudioToolFileName(name) || Buffer.byteLength(name) > 255) throw new Error("invalid input name");
  const input = await workspace.resolveInput(name);
  if (input === null) throw new Error("input is not authorized for this job");
  if ("path" in input) {
    if (exactSequenceLength !== undefined) throw new Error("turntable needs a verified sequence");
    if (name.includes("%")) throw new Error("a file name cannot select a sequence");
    return { path: await verifiedFile(input, directory), mediaType: input.mediaType, sequence: false };
  }
  const parts = /^([^%]*)%d([^%]*)$/.exec(name);
  if (!parts || (exactSequenceLength === undefined
    ? input.sequence.length < 1 || input.sequence.length > 16
    : input.sequence.length !== exactSequenceLength || new Set(input.sequence.map(item => item.path)).size !== exactSequenceLength)) throw new Error("invalid input sequence");
  if (command.tool !== "ffmpeg" || !["contact-sheet", "encode-turntable"].includes(command.id)) throw new Error("input sequence is not allowed");
  const mediaType = exactSequenceLength === undefined ? input.sequence[0]!.mediaType : "image/png";
  if (!mediaType || (exactSequenceLength === undefined && input.sequence.some(item => item.mediaType !== mediaType))) throw new Error("input sequence media types differ");
  studioMediaInputOptions(command, "input", mediaType);
  const expected = input.sequence.map((_, index) => `${parts[1]}${index}${parts[2]}`);
  const matching = (await readdir(directory)).filter((entry) => {
    const prefix = parts[1]!, suffix = parts[2]!;
    if (!entry.startsWith(prefix) || !entry.endsWith(suffix)) return false;
    const middle = entry.slice(prefix.length, suffix ? -suffix.length : undefined);
    return exactSequenceLength !== undefined ? middle.length > 0 : /^(0|[1-9][0-9]*)$/.test(middle);
  });
  if (matching.length !== expected.length || matching.some((entry) => !expected.includes(entry))) throw new Error("input sequence is not the bound set");
  for (const [index, item] of input.sequence.entries()) {
    const path = await verifiedFile(item, directory);
    if (basename(path) !== expected[index] || relative(directory, path) !== expected[index]) throw new Error("input sequence is not the bound set");
    if (exactSequenceLength !== undefined) {
      const file = await open(path, "r");
      try {
        const header = Buffer.alloc(24);
        const { bytesRead } = await file.read(header, 0, header.length, 0);
        if (bytesRead !== 24 || !header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
          header.subarray(12, 16).toString("ascii") !== "IHDR" || header.readUInt32BE(16) !== 768 ||
          header.readUInt32BE(20) !== 768) throw new Error("invalid turntable frame");
      } finally { await file.close(); }
    } else {
      await validateMediaContent(path, mediaType);
    }
  }
  return { path: join(directory, name), mediaType, sequence: true };
}

async function verifiedRepeatedInput(name: string, directory: string, workspace: StudioCommandWorkspace, command: StudioToolCommand): Promise<readonly { path: string; mediaType: string }[]> {
  const profile = studioRepeatedInput(command);
  if (!profile || name !== profile.name || !isSafeStudioToolFileName(name) || Buffer.byteLength(name) > 255) throw new Error("invalid input name");
  const input = await workspace.resolveInput(name);
  if (input === null) throw new Error("input is not authorized for this job");
  if (!("sequence" in input) || !Array.isArray(input.sequence) || input.sequence.length < profile.min || input.sequence.length > profile.max) {
    throw new Error("invalid input sequence");
  }
  const files: { path: string; mediaType: string }[] = [];
  for (const [index, item] of input.sequence.entries()) {
    const mediaType = item.mediaType;
    studioMediaInputOptions(command, "input", mediaType);
    const path = await verifiedFile(item, directory);
    const expected = studioRepeatedInputName(name, index, profile.max - 1);
    if (basename(path) !== expected || relative(directory, path) !== expected) throw new Error("input sequence is not the bound set");
    await validateMediaContent(path, mediaType!);
    files.push({ path, mediaType: mediaType! });
  }
  return files;
}

async function validateMediaContent(path: string, mediaType: string): Promise<void> {
  if (mediaType === "video/mp4" || mediaType === "audio/mp4") {
    await validateContainer(path, (await lstat(path)).size);
    return;
  }
  const file = await open(path, "r");
  try {
    const header = Buffer.alloc(24);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    let matches = false;
    switch (mediaType) {
      case "image/png":
        matches = bytesRead >= 24 && header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) && header.toString("ascii", 12, 16) === "IHDR";
        break;
      case "image/jpeg": matches = bytesRead >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff; break;
      case "image/webp": matches = bytesRead >= 12 && header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "WEBP"; break;
      case "audio/wav":
      case "audio/x-wav": matches = bytesRead >= 12 && header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "WAVE"; break;
      case "audio/mpeg": matches = bytesRead >= 3 && (header.toString("ascii", 0, 3) === "ID3" || (header[0] === 0xff && (header[1]! & 0xe0) === 0xe0)); break;
      case "audio/flac":
      case "audio/x-flac": matches = bytesRead >= 4 && header.toString("ascii", 0, 4) === "fLaC"; break;
    }
    if (!matches) throw new Error("media content does not match its type");
  } finally { await file.close(); }
}

/** Expands only registered positions; paths come from authorized digests or the private job directory. */
export async function buildToolCommand(registry: StudioToolRegistry, toolId: string, commandId: string, params: Readonly<Record<string, string | number>>, workspace: StudioCommandWorkspace): Promise<{ readonly command: StudioToolCommand; readonly argv: readonly string[]; readonly outputs: Readonly<Record<string, string>> }> {
  const tool = registry.byId[toolId];
  const declared = registry.commandsById[`${toolId}/${commandId}`];
  if (!tool || !declared || declared.tool !== toolId || declared.id !== commandId) throw new Error("unknown tool command");
  const references = validateStudioToolCommandReferences({ schemaVersion: 1, lane: "job", commands: [declared] }, [tool]);
  if (!references.valid) throw new Error(`invalid tool command: ${JSON.stringify(references.failures)}`);
  const command = references.value.commands[0]!;
  validateStudioCommandSafety(command, workspace.reviewedScripts);
  const internalTurntable = toolId === "ffmpeg" && commandId === "encode-turntable";
  const markRaster = toolId === "imagemagick" && (commandId === "shared-mark-raster" || commandId === "mark-raster-transparent");
  if (internalTurntable && !internalTurntableWorkspaces.has(workspace)) throw new Error("turntable encoding is internal only");
  if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("invalid command parameters");
  for (const key of Object.keys(params)) if (!Object.hasOwn(command.params, key)) throw new Error(`undeclared command parameter: ${key}`);
  const dirInfo = await lstat(workspace.directory);
  if (!dirInfo.isDirectory() || (dirInfo.mode & 0o077) !== 0) throw new Error("job directory must be private");
  const directory = await realpath(workspace.directory);
  const values: Record<string, string> = Object.create(null) as Record<string, string>;
  const outputs: Record<string, string> = Object.create(null) as Record<string, string>;
  const outputNames = new Set<string>();
  let mediaTypes: readonly (string | undefined)[] = [];
  let repeatedFiles: readonly { path: string; mediaType: string }[] = [];
  for (const [name, rule] of Object.entries(command.params)) {
    if (!Object.hasOwn(params, name)) throw new Error(`missing command parameter: ${name}`);
    const value = params[name];
    if (rule.kind === "number") {
      if (typeof value !== "number" || !Number.isFinite(value) || (rule.min !== null && value < rule.min) || (rule.max !== null && value > rule.max)) throw new Error(`invalid number: ${name}`);
    } else if (typeof value !== "string" || value.length === 0 || value.length > (commandId === "review-audio-concat" && name === "graph" ? 65536 : 4096) || /[\x00-\x1f\x7f]/.test(value)) throw new Error(`invalid parameter: ${name}`);
    const text = String(value);
    if (rule.pattern !== null && !new RegExp(`^(?:${rule.pattern})$`).test(text)) throw new Error(`parameter does not match its pattern: ${name}`);
    if (rule.kind === "input") {
      if (studioRepeatedInput(command)) {
        repeatedFiles = await verifiedRepeatedInput(text, directory, workspace, command);
        mediaTypes = repeatedFiles.map((file) => file.mediaType);
      } else {
        const input = await verifiedInput(text, directory, workspace, command, internalTurntable ? 24 : undefined);
        if (markRaster) {
          if ((await lstat(input.path)).size > SVG_MARK_LIMIT) throw new Error("mark is too large");
          assertSafeSvgMark(await readFile(input.path));
        }
        const options = studioMediaInputOptions(command, name, input.mediaType, typeof params.format === "string" ? params.format : undefined);
        if (options !== null && !input.sequence) await validateMediaContent(input.path, input.mediaType!);
        mediaTypes = [input.mediaType];
        values[name] = studioToolInputCoder(command, name) + input.path;
      }
    }
    else if (rule.kind === "output") {
      const suffix = studioToolOutputSuffix(command, name);
      const actualName = text + suffix;
      if (!isSafeStudioToolFileName(text) || text.includes("%") || Buffer.byteLength(actualName) > 255 || outputNames.has(text) || outputNames.has(actualName)) throw new Error(`invalid output name: ${name}`);
      outputNames.add(text); outputNames.add(actualName);
      const target = join(directory, text), actual = join(directory, actualName);
      for (const path of new Set([target, actual])) {
        try { await lstat(path); throw new Error(`output already exists: ${name}`); }
        catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
      }
      values[name] = target;
      outputs[name] = actual;
    } else {
      if (rule.kind === "text" && !isSafeStudioCommandText(command, text)) throw new Error(`unsafe text parameter: ${name}`);
      if (rule.kind === "filter" && (rule.pattern === null || !safeFilter(commandId, name, text))) throw new Error(`unsafe filter parameter: ${name}`);
      if (rule.kind === "time" && !/^\d+(?::[0-5]\d){0,2}(?:\.\d+)?$/.test(text)) throw new Error(`invalid time parameter: ${name}`);
      values[name] = text;
    }
  }
  if ((commandId === "review-picture-short" || commandId === "review-window-short" || commandId === "review-window" || commandId === "review-audio-window") &&
    (typeof params.duration !== "string" || Number(params.duration) <= 0 || Number(params.duration) > 216000)) throw new Error("invalid review duration");
  if ((commandId === "review-window-short" || commandId === "review-window" || commandId === "review-audio-window") &&
    (typeof params.start !== "string" || Number(params.start) > 216000)) throw new Error("invalid review start");
  if (toolId === "ffmpeg" && commandId === "speed") {
    const video = values["video-filter"], audio = values["audio-filter"];
    if (!video || !audio || !safeFilter(commandId, "video-filter", video) || !safeFilter(commandId, "audio-filter", audio) ||
      video.slice("setpts=PTS/".length) !== audio.slice("atempo=".length)) throw new Error("video and audio speed must match");
  }
  if (toolId === "ffmpeg" && Object.hasOwn(PRODUCTION_GRAPHS, commandId) &&
    studioProductionGraphInputs(commandId, values.graph ?? "") !== (studioRepeatedInput(command) ? repeatedFiles.length : 1)) {
    throw new Error("unsafe filter parameter: graph");
  }
  if (commandId === "review-audio-concat" && values.graph !== reviewAudioConcatGraph(repeatedFiles.length)) throw new Error("sound part graph does not match its inputs");
  const argv = studioToolArgvTemplate(command, mediaTypes, typeof params.format === "string" ? params.format : undefined)
    .map((part) => typeof part === "string" ? part : part.file === undefined ? values[part.param]! : repeatedFiles[part.file]!.path);
  return { command, argv, outputs };
}

/**
 * What a run under a proof worker's interpreter binding actually ran, as the interpreter itself reports it: its own path, its Python
 * version and the version of the module the declared program imports. It is never the declared argv or the registry's pinned version.
 */
export interface StudioCommandRuntime {
  readonly interpreter: string;
  readonly python: string;
  readonly cv2: string;
}
/** Options a worker is built with. Only the local proof worker passes one; no deployed composition does. */
export interface StudioToolOptions {
  /** The absolute path of the interpreter a declared `python3` starts. Python only: the command's PATH and environment stay the fixed ones. */
  readonly pythonInterpreter?: string;
}
const INTERPRETER_PROBE = ["-I", "-c", "import json, sys\nimport cv2\nprint(json.dumps({'interpreter': sys.executable, 'python': sys.version.split()[0], 'cv2': cv2.__version__}, sort_keys=True))"];
const PROBE_TIMEOUT_MS = 30_000;

/** Runs one declared command without a shell or inherited credentials. */
export async function runToolCommand(registry: StudioToolRegistry, toolId: string, commandId: string, params: Readonly<Record<string, string | number>>, workspace: StudioCommandWorkspace, options: StudioToolOptions = {}): Promise<StudioCommandResult> {
  const built = await buildToolCommand(registry, toolId, commandId, params, workspace);
  const deadline = workspace.deadlineMs ?? built.command.timeoutMs;
  if (!Number.isFinite(deadline) || deadline <= 0) throw new Error("command deadline expired");
  // The binding replaces a declared python3 and nothing else. The receipt's argv stays the declared one; `runtime` says what ran.
  const bound = built.argv[0] === "python3" ? options.pythonInterpreter : undefined;
  if (bound !== undefined && (!isAbsolute(bound) || !existsSync(bound))) throw new Error("the python interpreter binding must be the absolute path of an existing interpreter");
  const launch = async (executable: string, args: readonly string[], limitMs: number) => {
    const child = spawn(executable, args, {
      cwd: workspace.directory, shell: false, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.NODE_ENV !== "production" && process.env.BACKLOT_REVIEW_LOCAL_TOOLS === "1" && commandId.startsWith("review-")
          ? (process.env.PATH ?? "") : "/opt/homebrew/opt/ffmpeg-full/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
        HOME: workspace.directory, TMPDIR: workspace.directory, LANG: "C",
      },
    });
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    let size = 0;
    let failure: Error | undefined;
    const stop = (error: Error) => {
      failure ??= error;
      if (process.platform !== "win32" && child.pid !== undefined) {
        try { process.kill(-child.pid, "SIGKILL"); return; } catch { /* It may already have exited. */ }
      }
      child.kill("SIGKILL");
    };
    const timer = setTimeout(() => stop(new Error("tool command timed out")), limitMs);
    const collect = (target: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length;
      if (size > outputLimit(toolId, commandId)) stop(new Error("tool command output exceeded its limit"));
      else target.push(chunk);
    };
    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    const { promise, resolve, reject } = Promise.withResolvers<number>();
    child.once("error", (error) => { failure ??= error; });
    child.once("close", (code) => { clearTimeout(timer); if (failure) reject(failure); else resolve(code ?? -1); });
    const exitCode = await promise;
    return { stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), exitCode };
  };
  const ran = await launch(bound ?? built.argv[0]!, built.argv.slice(1), Math.min(deadline, built.command.timeoutMs));
  const receipt = { tool: { id: toolId, version: registry.byId[toolId]!.version }, argv: built.argv, stdout: ran.stdout, stderr: ran.stderr, exitCode: ran.exitCode, outputs: built.outputs };
  if (bound === undefined) return receipt;
  const probe = await launch(bound, INTERPRETER_PROBE, PROBE_TIMEOUT_MS);
  const reported: unknown = probe.exitCode === 0 ? JSON.parse(probe.stdout.toString("utf8")) : null;
  const record = reported !== null && typeof reported === "object" && !Array.isArray(reported) ? reported as Record<string, unknown> : null;
  if (record === null || typeof record.interpreter !== "string" || typeof record.python !== "string" || typeof record.cv2 !== "string") throw new Error("the bound interpreter did not report its versions");
  return { ...receipt, runtime: { interpreter: record.interpreter, python: record.python, cv2: record.cv2 } };
}

/** Only the worker's private, digest-bound frame sequence may use this encoder. */
export async function runTurntableEncoder(
  registry: StudioToolRegistry,
  directory: string,
  output: string,
  sequence: readonly { readonly path: string; readonly digest: string }[],
  deadlineMs: number,
): Promise<StudioCommandResult> {
  const workspace: StudioCommandWorkspace = {
    directory, deadlineMs,
    resolveInput: async name => name === "turntable-frame-%d.png" ? { sequence } : null,
  };
  internalTurntableWorkspaces.add(workspace);
  try {
    return await runToolCommand(registry, "ffmpeg", "encode-turntable",
      { input: "turntable-frame-%d.png", output }, workspace);
  } finally {
    internalTurntableWorkspaces.delete(workspace);
  }
}
