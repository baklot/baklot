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
