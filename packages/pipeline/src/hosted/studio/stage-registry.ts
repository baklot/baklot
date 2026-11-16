import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { z } from "zod";
import { studioAgentRolesSchema } from "../../../../core/src/studio/agent-roles.ts";
import { creativeStationSchema, type CreativeStation } from "../../../../core/src/studio/common.ts";
import {
  studioStageFrameSchema,
  studioStageSchema,
  type StudioStageDefinition,
  type StudioStageFrame,
} from "../../../../core/src/studio/stage.ts";
import { STUDIO_INSTRUMENTS } from "./instruments/index.ts";

export interface StudioStageRegistry {
  readonly byId: Readonly<Record<CreativeStation, StudioStageDefinition>>;
  readonly inPhaseOrder: readonly StudioStageDefinition[];
  readonly byForm: StudioStageFrame["forms"];
  readonly frame: StudioStageFrame;
}

const STUDIO_CONTRACTS = fileURLToPath(new URL("../../../../../contracts/studio/", import.meta.url));
const DECISION_STAGES: Readonly<Partial<Record<CreativeStation, true>>> = {
  storyboard: true, screening: true, sources: true, "shot-review": true, "cut-review": true, release: true,
};
function parseFile<S extends z.ZodTypeAny>(file: string, schema: S): z.output<S> {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch (error) {
    throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const result = schema.safeParse(value);
  if (!result.success) throw new Error(`${file}: ${JSON.stringify(result.error.issues)}`);
  return result.data;
}

/** Reads and validates a studio contracts directory, including its stage files and role registry. */
export function readStudioStageRegistry(directory: string): StudioStageRegistry {
  const stageDirectory = join(directory, "stages");
  const frameFile = join(directory, "stage-frame.json");
  const rolesFile = join(directory, "agent-roles.json");
  let files: string[];
  try {
    files = readdirSync(stageDirectory).filter((name) => name.endsWith(".json")).sort();
  } catch (error) {
    throw new Error(`${stageDirectory}: ${error instanceof Error ? error.message : String(error)}`);
  }

  const names = new Set(files);
  for (const file of files) {
    const id = file.slice(0, -5);
    if (!creativeStationSchema.safeParse(id).success) throw new Error(`${join(stageDirectory, file)}: extra stage file`);
  }
  for (const id of creativeStationSchema.options) {
    if (!names.has(`${id}.json`)) throw new Error(`${join(stageDirectory, `${id}.json`)}: missing stage file`);
  }

  const roles = new Set(Object.keys(parseFile(rolesFile, studioAgentRolesSchema).roles));
  const byId = Object.create(null) as Record<CreativeStation, StudioStageDefinition>;
  for (const file of files) {
    const path = join(stageDirectory, file);
    const stage = parseFile(path, studioStageSchema);
    if (`${stage.id}.json` !== file) throw new Error(`${path}: id ${stage.id} does not match its file name`);
    if ((DECISION_STAGES[stage.id] === true) !== (stage.decision !== null)) {
      throw new Error(`${path}: decision must be present on exactly the six decision stages`);
    }
    if (stage.maker.kind === "agent" && !roles.has(stage.maker.role)) {
      throw new Error(`${path}: unknown maker role ${stage.maker.role}`);
    }
    for (const role of stage.readers) {
      if (!roles.has(role)) throw new Error(`${path}: unknown reader role ${role}`);
    }
    for (const selector of stage.evidence.selectors) {
      if (selector.authority === "instrument" && selector.instrument !== undefined && !Object.hasOwn(STUDIO_INSTRUMENTS, selector.instrument)) {
        throw new Error(`${path}: unknown evidence instrument ${selector.instrument}`);
      }
    }
    byId[stage.id] = stage;
  }

  const frame = parseFile(frameFile, studioStageFrameSchema);
  const orderedIds = frame.phases.flatMap((phase) => phase.stages);
  const seen = new Set<CreativeStation>();
  for (const id of orderedIds) {
    if (seen.has(id)) throw new Error(`${frameFile}: stage ${id} appears more than once in the phases`);
    seen.add(id);
  }
  for (const id of creativeStationSchema.options) {
    if (!seen.has(id)) throw new Error(`${frameFile}: stage ${id} is missing from the phases`);
  }
  return { byId, inPhaseOrder: orderedIds.map((id) => byId[id]), byForm: frame.forms, frame };
}

let cachedRegistry: StudioStageRegistry | undefined;

/** Reads the shipped registry once per process. An invalid registry prevents studio startup. */
export function loadStudioStageRegistry(): StudioStageRegistry {
  return (cachedRegistry ??= readStudioStageRegistry(STUDIO_CONTRACTS));
}
