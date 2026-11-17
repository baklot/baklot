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
          ((executable === "whisper-cli" || executable === "whisper-vad-speech-segments") && previous === "-f");
        break;
      case "output":
        safe = (executable === "ffmpeg" && last) || (executable === "whisper-cli" && previous === "-of");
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
