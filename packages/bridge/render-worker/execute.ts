import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { lstat, mkdtemp, open, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { Readable } from "node:stream";
import { isSafeStudioToolFileName, validateStudioRenderJob, type StudioRenderJob, type StudioRenderOutcome } from "../../core/src/studio/render-job.ts";
import { loadStudioToolRegistry, studioMediaInputOptions, studioRepeatedInput, studioRepeatedInputName, type StudioToolRegistry } from "../../pipeline/src/hosted/studio/tools.ts";
import { FramedMediaStreamParser, type ConstituentFile } from "../src/media-framing.ts";
import { buildToolCommand, runToolCommand, type StudioCommandInput, type StudioToolOptions } from "../src/tool-command.ts";
import { loadStudioPack } from "../../pipeline/src/hosted/studio/pack/load.ts";
import { packRoot } from "../../pipeline/src/hosted/studio/pack-link.ts";
import { renderScriptsDigest, type StudioRenderFinishRequest, type StudioRenderFinishResult } from "../../pipeline/src/hosted/studio/pack/api.ts";
import { finishRenderFrames, readRenderFrame, RENDER_FILE_COUNT, RENDER_FILE_LIMIT, RENDER_TOTAL_LIMIT } from "./framing.ts";

export class RenderRefusal extends Error { }
export class RenderTimeout extends Error { }
export interface RenderExecution {
  readonly outcome: StudioRenderOutcome;
  readonly files: readonly ConstituentFile[];
  readonly dispose: () => Promise<void>;
}


function safeName(name: string): boolean {
  return isSafeStudioToolFileName(name) && Buffer.byteLength(name) <= 255 && !name.includes("%") && !name.toLowerCase().endsWith(".blend");
}
function validateFinishValues(value: unknown, existing: Readonly<Record<string, unknown>>): asserts value is Record<string, unknown> {
  const plain = (item: object) => Object.getPrototypeOf(item) === Object.prototype || Object.getPrototypeOf(item) === null;
  if (!value || typeof value !== "object" || Array.isArray(value) || !plain(value)) throw new RenderRefusal("invalid render values");
  const ancestors = new Set<object>();
  const check = (item: unknown, depth: number): void => {
    if (depth > 16) throw new RenderRefusal("render values exceed depth limit");
    if (item === null || typeof item === "string" || typeof item === "boolean" || (typeof item === "number" && Number.isFinite(item))) return;
    if (typeof item !== "object" || ancestors.has(item) || (!Array.isArray(item) && !plain(item))) throw new RenderRefusal("invalid render values");
    ancestors.add(item);
    if (Array.isArray(item)) {
      for (let index = 0; index < item.length; index++) {
        if (!Object.hasOwn(item, index)) throw new RenderRefusal("invalid render values");
        check(item[index], depth + 1);
      }
    } else {
      for (const child of Object.values(item)) check(child, depth + 1);
    }
    ancestors.delete(item);
  };
  for (const [key, item] of Object.entries(value)) {
    if (["runtime", "stdout", "__proto__", "prototype", "constructor"].includes(key) || Object.hasOwn(existing, key)) throw new RenderRefusal(`reserved render value: ${key}`);
    check(item, 1);
  }
  if (Buffer.byteLength(JSON.stringify(value)) > 256 * 1024) throw new RenderRefusal("render values exceed size limit");
}


async function runFinishTool(registry: StudioToolRegistry, directory: string, outputs: Readonly<Record<string, string>>, remaining: () => number, request: StudioRenderFinishRequest): Promise<StudioRenderFinishResult> {
  const file = async (path: string) => {
    if (typeof path !== "string" || !safeName(basename(path)) || path !== join(directory, basename(path))) throw new RenderRefusal("finish path is outside job directory");
    const info = await lstat(path);
    if (!info.isFile() || info.size < 1 || info.size > RENDER_FILE_LIMIT || await realpath(path) !== path) throw new RenderRefusal("invalid finish input");
    return info.size;
  };
  let argv: string[];
  if (request.tool === "ffmpeg") {
    const name = basename(request.input);
    const sequence = /^([A-Za-z0-9_.-]+)%d(\.png)$/.exec(name);
    if (!sequence || request.input !== join(directory, name) || !Number.isSafeInteger(request.frames) || request.frames < 1 || request.frames > 10000 ||
        !Number.isFinite(request.fps) || request.fps <= 0 || request.fps > 240) throw new RenderRefusal("invalid finish sequence");
    let total = 0;
    for (let index = 0; index < request.frames; index++) {
      total += await file(join(directory, `${sequence[1]}${index}${sequence[2]}`));
      if (total > RENDER_TOTAL_LIMIT) throw new RenderRefusal("finish inputs exceed limit");
    }
    if (!Object.values(outputs).includes(request.output) || request.output !== join(directory, basename(request.output)) || !safeName(basename(request.output))) throw new RenderRefusal("finish output is not declared");
    try { await lstat(request.output); throw new RenderRefusal("finish output already exists"); }
    catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
    argv = ["-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe", "-f", "image2", "-c:v", "png", "-framerate", String(request.fps), "-start_number", "0", "-i", request.input, "-frames:v", String(request.frames), "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-f", "mp4", request.output];
  } else if (request.tool === "ffprobe") {
    await file(request.input);
    argv = ["-v", "error", "-protocol_whitelist", "file,pipe", "-show_format", "-show_streams", "-of", "json", request.input];
  } else {
    throw new RenderRefusal("finish tool is not allowed");
  }
  const tool = registry.byId[request.tool];
  if (!tool) throw new RenderRefusal("finish tool is unavailable");
  const timeout = remaining();
  if (timeout <= 0) throw new RenderTimeout("deadline expired");
  const { promise, resolve, reject } = Promise.withResolvers<StudioRenderFinishResult>();
    const child = spawn(request.tool, argv, { cwd: directory, shell: false, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"], env: { PATH: "/opt/homebrew/opt/ffmpeg-full/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", HOME: directory, TMPDIR: directory, LANG: "C" } });
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    let size = 0, failure: Error | undefined;
    const stop = (error: Error) => {
      failure ??= error;
      if (process.platform !== "win32" && child.pid !== undefined) { try { process.kill(-child.pid, "SIGKILL"); return; } catch {} }
      child.kill("SIGKILL");
    };
    const timer = setTimeout(() => stop(new RenderTimeout("deadline expired")), timeout);
    const collect = (target: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length;
      if (size > 4 * 1024 * 1024) stop(new Error("finish tool output exceeded its limit")); else target.push(chunk);
    };
    child.stdout.on("data", collect(stdout)); child.stderr.on("data", collect(stderr));
    child.once("error", error => { failure ??= error; });
    child.once("close", code => {
      clearTimeout(timer);
      if (failure) reject(failure);
      else if (code !== 0) reject(new Error("finish tool failed"));
      else resolve({ tool: { id: request.tool, version: tool.version }, argv: [request.tool, ...argv], stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") });
    });
  return await promise;
}

const REPORT_LIMIT = 256 * 1024;
async function readReport(path: string, directory: string): Promise<{ readonly bytes: Buffer; readonly text: string; readonly digest: string }> {
  const info = await lstat(path);
  const resolved = await realpath(path);
  if (!info.isFile() || info.size < 1 || info.size > REPORT_LIMIT || relative(directory, resolved) !== basename(path)) throw new Error("invalid Blender report");
  const bytes = await readFile(resolved);
  if (bytes.length !== info.size) throw new Error("Blender report changed during read");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  return { bytes, text, digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}` };
}

/** Recheck the pack's pinned script paths in the worker before executing them. */
export async function verifiedRenderScripts(root: string, names: readonly string[]): Promise<Record<string, string>> {
  if (!names.length) return {};
  const directory = await realpath(join(root, "checks", "render"));
  const manifest = await readFile(join(directory, "scripts.sha256"), "utf8");
  const result: Record<string, string> = {};
  for (const name of names) {
    if (!name || isAbsolute(name) || name.includes("\\") || name.split("/").includes("..")) throw new RenderRefusal("invalid render script path");
    const file = await realpath(join(directory, name));
    const inside = relative(directory, file);
    if (!inside || isAbsolute(inside) || inside === ".." || inside.startsWith(`..${sep}`)) throw new RenderRefusal("render script escapes pack");
    const hash = createHash("sha256").update(await readFile(file)).digest("hex");
    if (!manifest.split(/\r?\n/).some((line) => line === `${hash}  ${name}` || line === `${hash} *${name}`)) throw new RenderRefusal("render script digest mismatch");
    result[name] = file;
  }
  return result;
}

/** A frame is bound by its declared name as well as its digest and length. */
export function validateRenderRequest(value: unknown, registry: StudioToolRegistry): StudioRenderJob {
  const parsed = validateStudioRenderJob(value, registry.commands);
  if (!parsed.valid) throw new RenderRefusal("invalid job");
  const job = parsed.value;
  const render = loadStudioPack().code.render;
  if (!Object.hasOwn(render, job.command)) throw new RenderRefusal("command is unavailable on the render worker");
  if (job.command === "ffmpeg/encode-turntable") throw new RenderRefusal("turntable encoding is internal only");
  const command = registry.commandsById[job.command];
  const tool = command && registry.byId[command.tool];
  if (!command || !tool || tool.kind !== "installed" || !tool.runsOn.includes("render")) throw new RenderRefusal("command is unavailable on the render worker");
  const names = new Set<string>();
  for (const input of job.inputs) {
    if (!safeName(input.name) || names.has(input.name)) throw new RenderRefusal("invalid input name");
    if (input.name.toLowerCase().endsWith(".glb") !== (input.mediaType === "model/gltf-binary")) throw new RenderRefusal("model filename and media type differ");
    names.add(input.name);
  }
  const repeated = studioRepeatedInput(command);
  const bound = new Set<string>();
  for (const [key, param] of Object.entries(command.params)) {
    if (param.kind !== "input") continue;
    const name = job.params[key];
    if (typeof name !== "string") throw new RenderRefusal("invalid input parameter");
    if (key === "input" && repeated) {
      if (name !== repeated.name || job.inputs.length < repeated.min || job.inputs.length > repeated.max) throw new RenderRefusal("invalid repeated input count or name");
      for (let index = 0; index < job.inputs.length; index++) {
        const expected = studioRepeatedInputName(repeated.name, index);
        if (!names.has(expected)) throw new RenderRefusal("input sequence is not declared");
        bound.add(expected);
      }
    } else if (!name.includes("%")) {
      if (!names.has(name)) throw new RenderRefusal("input name is not declared");
      bound.add(name);
    } else {
      const sequence = /^([^%]*)%d([^%]*)$/.exec(name);
      if (!sequence) throw new RenderRefusal("invalid input sequence");
      let count = 0;
      while (names.has(`${sequence[1]}${count}${sequence[2]}`)) bound.add(`${sequence[1]}${count++}${sequence[2]}`);
      if (count === 0) throw new RenderRefusal("input sequence is not declared");
    }
  }
  if (bound.size !== names.size) throw new RenderRefusal("an input is not used by this command");
  for (const [key, param] of Object.entries(command.params)) if (param.kind === "output" && (typeof job.params[key] !== "string" || !safeName(job.params[key] as string))) throw new RenderRefusal("invalid output name");
  try {
    const sequence = typeof job.params.input === "string" && job.params.input.includes("%");
    const format = typeof job.params.format === "string" ? job.params.format : undefined;
    if (repeated) {
      for (let index = 0; index < job.inputs.length; index++) {
        const name = studioRepeatedInputName(repeated.name, index);
        studioMediaInputOptions(command, "input", job.inputs.find(input => input.name === name)?.mediaType, format);
      }
    } else {
      const mediaType = sequence ? job.inputs[0]?.mediaType : job.inputs.find(input => input.name === job.params.input)?.mediaType;
      const options = studioMediaInputOptions(command, "input", mediaType, format);
      if (options !== null && sequence && job.inputs.some(input => input.mediaType !== mediaType)) throw new Error("input sequence media types differ");
    }
  } catch (error) {
    throw new RenderRefusal(error instanceof Error ? error.message : "invalid media input");
  }
  return job;
}

async function checkInput(path: string, job: StudioRenderJob, index: number): Promise<void> {
  const input = job.inputs[index]!;
  const file = await open(path, "r");
  try {
    const head = Buffer.alloc(12);
    const { bytesRead } = await file.read(head, 0, head.length, 0);
    if (bytesRead >= 7 && head.subarray(0, 7).toString("ascii") === "BLENDER") throw new RenderRefusal("scene files are not accepted");
    if (input.mediaType === "model/gltf-binary" && (bytesRead < 12 || head.subarray(0, 4).toString("ascii") !== "glTF" || head.readUInt32LE(4) !== 2 || head.readUInt32LE(8) !== input.bytes)) throw new RenderRefusal("invalid GLB");
  } finally { await file.close(); }
}

export function renderOutputMediaType(name: string): string {
  const ext = name.toLowerCase().split(".").pop();
  const types: Readonly<Record<string, string>> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", svg: "image/svg+xml", glb: "model/gltf-binary", mp4: "video/mp4", m4a: "audio/mp4", json: "application/json" };
  const type = ext && types[ext];
  if (!type) throw new RenderRefusal("unsupported output type");
  return type;
}


/** Runs only after every input and command parameter has been verified in a private directory. */
export async function executeRenderJob(value: unknown, source: Readable, registry: StudioToolRegistry = loadStudioToolRegistry(), onToolStart?: () => void, options: StudioToolOptions = {}): Promise<RenderExecution> {
  const started = Date.now();
  const job = validateRenderRequest(value, registry);
  const directory = await realpath(await mkdtemp(join(tmpdir(), "backlot-render-")));
  const dispose = () => rm(directory, { recursive: true, force: true });
  try {
    const parser = new FramedMediaStreamParser(source);
    const paths = new Map<string, { path: string; digest: string; mediaType: string }>();
    for (const [index, input] of job.inputs.entries()) {
      const path = join(directory, input.name);
      try { await readRenderFrame(parser, input, path); await checkInput(path, job, index); }
      catch (error) { throw new RenderRefusal(error instanceof Error ? error.message : "invalid input"); }
      paths.set(input.name, { path, digest: input.digest, mediaType: input.mediaType });
    }
    try { await finishRenderFrames(parser, source); } catch { throw new RenderRefusal("invalid input framing"); }
    const resolveInput = async (name: string): Promise<StudioCommandInput | null> => {
      const direct = paths.get(name);
      if (direct) return direct;
      const sequence = /^([^%]*)%d([^%]*)$/.exec(name);
      if (!sequence) return null;
      const items: { path: string; digest: string; mediaType: string }[] = [];
      for (let i = 0; ; i++) { const item = paths.get(`${sequence[1]}${i}${sequence[2]}`); if (!item) break; items.push(item); }
      return items.length ? { sequence: items } : null;
    };
    const [toolId, commandId] = job.command.split("/") as [string, string];
    const remaining = () => job.deadlineMs - (Date.now() - started);
    if (remaining() <= 0) throw new RenderTimeout("deadline expired");
    const render = loadStudioPack().code.render[job.command]!;
    const scripts = await verifiedRenderScripts(packRoot(), render.scripts);
    if (job.params.code !== undefined) {
      if (renderScriptsDigest(scripts) !== job.params.code) throw new RenderRefusal("reviewed code digest mismatch");
    }
    const original = registry.commandsById[job.command]!;
    const selected = render.command?.(original, scripts) ?? original;
    if (selected.tool !== original.tool || selected.id !== original.id || JSON.stringify(selected.params) !== JSON.stringify(original.params) || selected.argv[0] !== original.argv[0]) throw new RenderRefusal("pack changed command identity or parameters");
    const executionRegistry = { ...registry, commands: registry.commands.map((item) => item === original ? selected : item), commandsById: { ...registry.commandsById, [job.command]: selected } };
    const workspace = { directory, resolveInput, deadlineMs: remaining(), reviewedScripts: Object.values(scripts) };
    let built: { readonly outputs: Readonly<Record<string, string>> };
    try { built = await buildToolCommand(executionRegistry, toolId, commandId, job.params, workspace); }
    catch (error) { throw new RenderRefusal(error instanceof Error ? error.message : "invalid command"); }
    await render.prepare?.(job, { directory, inputs: Object.fromEntries(paths), outputs: built.outputs, scripts });
    if (remaining() <= 0) throw new RenderTimeout("deadline expired");
    onToolStart?.();
    let result;
    try { result = await runToolCommand(executionRegistry, toolId, commandId, job.params, { ...workspace, deadlineMs: remaining() }, options); }
    catch (error) { if (error instanceof Error && error.message === "tool command timed out") throw new RenderTimeout("deadline expired"); throw error; }
    if (result.exitCode !== 0) {
      const rule = render.measuredRefusal;
      if (!rule || !render.validateRefusal) throw new Error("tool failed");
      const outputPath = built.outputs[rule.output], reportPath = built.outputs[rule.report];
      if (!outputPath || !reportPath) throw new Error("tool failed");
      try { await lstat(outputPath); throw new Error("tool failed"); }
      catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
      const report = await readReport(reportPath, directory);
      let reportValue: unknown;
      try { reportValue = JSON.parse(report.text); } catch { throw new Error("tool failed"); }
      if (!render.validateRefusal(reportValue, job)) throw new Error("tool failed");
      const name = basename(reportPath);
      const descriptor = { name, digest: report.digest, bytes: report.bytes.length, mediaType: "application/json" };
      return {
        outcome: {
          schemaVersion: 1, jobId: job.jobId, status: "refused", reason: "measured_out_of_tolerance",
          outputs: [descriptor], values: { reportJson: report.text, codeDigest: job.params.code }, tool: result.tool, argv: [...result.argv], wallMs: Date.now() - started
        },
        files: [{ digest: report.digest, size: report.bytes.length, path: reportPath }], dispose,
      };
    }
    await render.finish?.(job, { directory, outputs: built.outputs, scripts, run: request => runFinishTool(registry, directory, built.outputs, remaining, request) });
    if (remaining() <= 0) throw new RenderTimeout("deadline expired");
    const descriptors: StudioRenderOutcome["outputs"][number][] = [];
    const files: ConstituentFile[] = [];
    let total = 0;
    let reportText: string | undefined;
    for (const path of Object.values(result.outputs)) {
      const name = basename(path);
      const info = await lstat(path);
      const resolved = await realpath(path);
      const inside = relative(directory, resolved);
      if (!info.isFile() || !safeName(name) || inside !== name || isAbsolute(inside) || inside.startsWith(`..${sep}`) || info.size < 1 || info.size > RENDER_FILE_LIMIT || (total += info.size) > RENDER_TOTAL_LIMIT || files.length >= RENDER_FILE_COUNT) throw new Error("invalid tool output");
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(resolved)) hash.update(chunk as Buffer);
      const digest = `sha256:${hash.digest("hex")}`;
      if (path === built.outputs[render.measuredRefusal?.report ?? "report"] && (render.measuredRefusal || render.values)) reportText = (await readReport(path, directory)).text;
      descriptors.push({ name, digest, bytes: info.size, mediaType: renderOutputMediaType(name) });
      files.push({ digest, size: info.size, path: resolved });
    }
    let values: Record<string, unknown> = {};
    if (result.stdout.length) {
      const text = result.stdout.toString("utf8");
      try { const parsed: unknown = JSON.parse(text); values = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : { stdout: text }; }
      catch { values = { stdout: text }; }
    }
    if (reportText !== undefined && render.measuredRefusal) values.reportJson = reportText;
    // Only a proof worker's interpreter binding produces this: what actually ran, beside the declared argv and the registry's version.
    if (result.runtime !== undefined) values.runtime = result.runtime;
    if (render.values) {
      const extra = await render.values(job, { directory, outputs: built.outputs, scripts, report: reportText });
      validateFinishValues(extra, values);
      Object.assign(values, extra);
      if (remaining() <= 0) throw new RenderTimeout("deadline expired");
    }
    return { outcome: { schemaVersion: 1, jobId: job.jobId, status: "ok", reason: null, outputs: descriptors, values, tool: result.tool, argv: [...result.argv], wallMs: Date.now() - started }, files, dispose };
  } catch (error) { await dispose(); throw error; }
}
