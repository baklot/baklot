import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { z } from "zod";
import { studioAgentRolesSchema } from "../../../../core/src/studio/agent-roles.ts";
import { creativeStationSchema, type CreativeStation } from "../../../../core/src/studio/common.ts";
import type { StudioMedium } from "../../../../core/src/studio/common.ts";
import type { Brief } from "../../../../core/src/studio/documents/brief.ts";
import {
  studioStageFrameSchema,
  studioStageSchema,
  type StudioStageDefinition,
  type StudioStageFrame,
} from "../../../../core/src/studio/stage.ts";
import { STUDIO_INSTRUMENTS } from "./instruments/index.ts";
import { STUDIO_DEPENDENCY_GRAPH } from "./dependency-graph.ts";
import { packRoot } from "./pack-link.ts";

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

/** Reads and validates a studio contracts directory and its stage files, with the role registry from the selected pack content. */
export function readStudioStageRegistry(directory: string, rolesDirectory: string = directory): StudioStageRegistry {
  const stageDirectory = join(directory, "stages");
  const frameFile = join(directory, "stage-frame.json");
  const rolesFile = join(rolesDirectory, "agent-roles.json");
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
      if (selector.authority === "instrument" && selector.instrument !== undefined && !Object.hasOwn(STUDIO_INSTRUMENTS(), selector.instrument)) {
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
  for (const [id, override] of Object.entries(frame.media?.audio ?? {})) {
    const base = byId[id as CreativeStation];
    const effective = studioStageSchema.safeParse({ ...base, ...override });
    if (!effective.success) throw new Error(`${frameFile}: invalid audio override for ${id}: ${JSON.stringify(effective.error.issues)}`);
    for (const input of override.inputs ?? []) {
      if (input !== "*" && frame.notApplicable.some((rule) => rule.stage === input && "medium" in rule.when && rule.when.medium === "audio")) {
        throw new Error(`${frameFile}: audio input ${input} is not needed`);
      }
    }
    if (override.decision === null && base.decision !== null && base.decision.gate !== "still") {
      throw new Error(`${frameFile}: audio cannot remove decision ${base.decision.gate}`);
    }
    if (override.decision !== undefined && override.decision !== null) {
      if (!STUDIO_DEPENDENCY_GRAPH().decisions.some((entry) =>
        entry.stage === override.decision!.humanStage && entry.gate === override.decision!.gate)) {
        throw new Error(`${frameFile}: audio decision does not name a graph decision`);
      }
      if (!Object.values(byId).some((stage) => stage.decision?.handler === override.decision?.handler)) {
        throw new Error(`${frameFile}: unknown audio decision handler ${override.decision.handler}`);
      }
      for (const stage of Object.values(byId)) {
        if (stage.id !== id && stage.decision?.gate === override.decision.gate
          && !frame.notApplicable.some((rule) => rule.stage === stage.id && "medium" in rule.when && rule.when.medium === "audio")) {
          throw new Error(`${frameFile}: audio decision ${override.decision.gate} remains on ${stage.id}`);
        }
      }
    }
  }
  return { byId, inPhaseOrder: orderedIds.map((id) => byId[id]), byForm: frame.forms, frame };
}
export interface StudioStageScope {
  readonly medium: StudioMedium;
  readonly form: Brief["form"] | null;
  readonly story: Brief["story"] | null;
  /** The series or campaign the production is placed in; absent or null when it stands alone or is unplaced. */
  readonly seriesId?: string | null;
}

export function studioStageNotApplicable(registry: StudioStageRegistry, id: CreativeStation, scope: StudioStageScope): StudioStageFrame["notApplicable"][number] | null {
  return registry.frame.notApplicable.find((rule) => {
    if (rule.stage !== id) return false;
    if ("medium" in rule.when) return rule.when.medium === scope.medium;
    if ("form" in rule.when) return rule.when.form === scope.form && !(rule.when.placement === "standalone" && scope.seriesId != null);
    return rule.when.story === scope.story;
  }) ?? null;
}

export function studioEvidenceStation(registry: StudioStageRegistry, station: string, scope: StudioStageScope): string | null {
  const parsed = creativeStationSchema.safeParse(station);
  if (!parsed.success) return station;
  const rule = studioStageNotApplicable(registry, parsed.data, scope);
  return rule === null ? station : rule.go;
}

export function effectiveStageDefinition(
  registry: StudioStageRegistry,
  stageId: CreativeStation,
  scope: StudioStageScope,
): { readonly definition: StudioStageDefinition; readonly notApplicable: StudioStageFrame["notApplicable"][number] | null } {
  const base = registry.byId[stageId];
  const words = scope.medium === "audio" ? registry.byForm.audio[stageId]
    : scope.form === "commercial" ? registry.byForm.commercial[stageId] : undefined;
  const override = scope.medium === "audio" ? registry.frame.media?.audio[stageId] : undefined;
  const noun = scope.form === "commercial" ? "commercial" : scope.form === "podcast" ? "episode" : "film";
  const definition: StudioStageDefinition = {
    ...base,
    kind: override?.kind ?? base.kind,
    decision: override?.decision !== undefined ? override.decision : base.decision,
    artifacts: override?.artifacts ?? base.artifacts,
    maker: override?.maker ?? base.maker,
    readers: override?.readers ?? base.readers,
    inputs: override?.inputs ?? base.inputs,
    change: override?.change !== undefined ? override.change : base.change,
    label: words?.label ?? base.label,
    craft: words?.craft !== undefined ? words.craft : base.craft,
    purpose: words?.purpose ?? base.purpose.replace(/\bfilm\b/g, noun),
    question: words?.question !== undefined ? words.question : base.question?.replace(/\bfilm\b/g, noun) ?? null,
    accept: words?.accept ?? base.accept,
  };
  if (scope.medium === "audio" && definition.inputs[0] !== "*") {
    definition.inputs = definition.inputs.filter((id): id is CreativeStation => id !== "*" && studioStageNotApplicable(registry, id, scope) === null);
  }
  return { definition, notApplicable: studioStageNotApplicable(registry, stageId, scope) };
}


let cachedRegistry: StudioStageRegistry | undefined;

/** Reads the shipped registry once per process. An invalid registry prevents studio startup. */
export function loadStudioStageRegistry(): StudioStageRegistry {
  return (cachedRegistry ??= readStudioStageRegistry(STUDIO_CONTRACTS, join(packRoot(), "content")));
}
