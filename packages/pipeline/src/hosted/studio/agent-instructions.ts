import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { studioAgentRoleIdSchema, validateStudioAgentCharter, type StudioAgentCharter } from "../../../../core/src/studio/agent-charter.ts";
import { validateStudioAgentRules, type StudioAgentRules } from "../../../../core/src/studio/agent-rules.ts";
import { studioAgentTaskForMedium, validateStudioAgentTask, validateStudioAgentTaskForStage, type StudioAgentTask } from "../../../../core/src/studio/agent-task.ts";
import { creativeStationSchema, type CreativeStation, type StudioMedium } from "../../../../core/src/studio/common.ts";
import type { StudioAgentWorkRecord } from "../../../../core/src/studio/agent-work.ts";
import { studioDigest } from "./contract.ts";
import { AGENT_ANSWER_SCHEMAS, type AgentAnswerSchemaName } from "./agent-answers.ts";
import { effectiveStageDefinition, loadStudioStageRegistry, type StudioStageRegistry } from "./stage-registry.ts";

type Role = StudioAgentCharter["role"];
export interface StudioAgentInstructionRegistry {
  readonly rules: StudioAgentRules;
  readonly charters: Readonly<Record<Role, StudioAgentCharter>>;
}
export type StudioAgentTasks = Readonly<Record<CreativeStation, StudioAgentTask>>;
export type StudioAgentSubjectMaker = { readonly kind: "person" } | { readonly kind: "agent"; readonly role: Role };
export interface StudioAgentInstructionSelection {
  readonly subjectMaker?: StudioAgentSubjectMaker | null;
  readonly instructions?: StudioAgentInstructionRegistry;
  readonly tasks?: StudioAgentTasks;
  readonly medium?: StudioMedium;
}
export interface StudioAgentInstructions {
  readonly rules: readonly string[];
  readonly charter: readonly string[];
  readonly task: string;
  readonly text: string;
  readonly digest: string;
  readonly answerSchemaName: AgentAnswerSchemaName;
  readonly answerSchema: (typeof AGENT_ANSWER_SCHEMAS)[AgentAnswerSchemaName];
  readonly maxOutputTokens: number;
}
export class StudioAgentInstructionsRefused extends Error {
  constructor(readonly code: "not_built" | "invalid_work" | "subject_maker_unknown" | "self_read", detail: string) {
    super(detail);
    this.name = "StudioAgentInstructionsRefused";
  }
}

const CONTRACTS = fileURLToPath(new URL("../../../../../contracts/studio/", import.meta.url));

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch (error) {
    throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
function jsonFiles(directory: string): string[] {
  try {
    return readdirSync(directory).filter((name) => name.endsWith(".json")).sort();
  } catch (error) {
    throw new Error(`${directory}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
function requireValid<T>(file: string, result: { valid: true; value: T } | { valid: false; failures: readonly unknown[] }): T {
  if (!result.valid) throw new Error(`${file}: ${JSON.stringify(result.failures)}`);
  return result.value;
}

/** Load every role's charter and the shared rules from the given contracts directory. */
export function readStudioAgentInstructions(directory: string): StudioAgentInstructionRegistry {
  const rulesFile = join(directory, "agent-rules.json");
  const rules = requireValid(rulesFile, validateStudioAgentRules(readJson(rulesFile)));
  const charterDirectory = join(directory, "agent-charters");
  const files = jsonFiles(charterDirectory);
  const expected = new Set(studioAgentRoleIdSchema.options.map((role) => `${role}.json`));
  for (const file of files) if (!expected.has(file)) throw new Error(`${join(charterDirectory, file)}: extra charter file`);
  for (const file of expected) if (!files.includes(file)) throw new Error(`${join(charterDirectory, file)}: missing charter file`);
  const charters = Object.create(null) as Record<Role, StudioAgentCharter>;
  for (const file of files) {
    const path = join(charterDirectory, file);
    const charter = requireValid(path, validateStudioAgentCharter(readJson(path), file.slice(0, -5)));
    if (Object.hasOwn(charters, charter.role)) throw new Error(`${path}: duplicate charter role`);
    charters[charter.role] = charter;
  }
  return { rules, charters };
}

/** Load and cross-check all stage tasks against the same stage registry. */
export function readStudioAgentTasks(
  directory: string,
  registry: StudioStageRegistry = loadStudioStageRegistry(),
  instructions: StudioAgentInstructionRegistry = readStudioAgentInstructions(directory),
): StudioAgentTasks {
  const taskDirectory = join(directory, "agent-tasks");
  const files = jsonFiles(taskDirectory);
  const expected = new Set(creativeStationSchema.options.map((stage) => `${stage}.json`));
  for (const file of files) if (!expected.has(file)) throw new Error(`${join(taskDirectory, file)}: extra task file`);
  for (const file of expected) if (!files.includes(file)) throw new Error(`${join(taskDirectory, file)}: missing task file`);
  const tasks = Object.create(null) as Record<CreativeStation, StudioAgentTask>;
  for (const file of files) {
    const path = join(taskDirectory, file);
    const task = requireValid(path, validateStudioAgentTask(readJson(path)));
    if (`${task.stage}.json` !== file) throw new Error(`${path}: stage must match task filename`);
    if (Object.hasOwn(tasks, task.stage)) throw new Error(`${path}: duplicate task stage`);
    tasks[task.stage] = task;
  }
  const audioScope = { medium: "audio" as const, form: null, story: null };
  const audioStages = Object.fromEntries(creativeStationSchema.options.map((id) =>
    [id, effectiveStageDefinition(registry, id, audioScope).definition])) as Record<CreativeStation, typeof registry.byId[CreativeStation]>;
  const audioTasks = Object.fromEntries(creativeStationSchema.options.map((id) =>
    [id, studioAgentTaskForMedium(tasks[id], "audio")])) as Record<CreativeStation, StudioAgentTask>;
  for (const id of creativeStationSchema.options) {
    const path = join(taskDirectory, `${id}.json`);
    const base = tasks[id];
    const stage = registry.byId[id];
    if (!stage) throw new Error(`${path}: stage is absent from registry`);
    const validateArm = (task: StudioAgentTask, stage: typeof registry.byId[CreativeStation],
      stages: typeof registry.byId, armTasks: StudioAgentTasks): void => {
      requireValid(path, validateStudioAgentTaskForStage(task, stage, stages, armTasks));
      const roles = [task.make?.role, task.revise?.role, ...task.reads.map((read) => read.role)];
      for (const role of roles) {
        if (role !== undefined && !Object.hasOwn(instructions.charters, role)) throw new Error(`${path}: role ${role} has no charter`);
      }
      if (task.make !== null) {
        if (stage.maker.kind !== "agent" || task.make.role !== stage.maker.role) throw new Error(`${path}: make role must match the stage maker`);
        if (new Set(task.make.targets).size !== task.make.targets.length) throw new Error(`${path}: duplicate make target`);
      }
      const readers = new Set<Role>();
      for (const read of task.reads) {
        if (readers.has(read.role)) throw new Error(`${path}: duplicate read role ${read.role}`);
        readers.add(read.role);
      }
      if (task.revise !== null) {
        const destinationId = task.revise.at ?? id;
        const destination = stages[destinationId];
        const destinationTask = armTasks[destinationId];
        if (!destination || !destinationTask) throw new Error(`${path}: revision destination is absent`);
        if (task.revise.returns === "document") {
          if (destination.maker.kind !== "agent" || destination.maker.role !== task.revise.role) {
            throw new Error(`${path}: revision role must match the destination maker`);
          }
          const reviseOnly = destinationId === id && destinationTask.make === null && destination.artifacts.patterns.length > 0;
          if (destinationTask.make?.returns !== "document" && !reviseOnly) throw new Error(`${path}: revision destination has no document task`);
        } else if (destinationId !== id || stage.maker.kind !== "generation" || stage.readers[0] !== task.revise.role) {
          throw new Error(`${path}: generation revision must use the first reader of its generation stage`);
        }
      }
    };
    validateArm(base, stage, registry.byId, tasks);
    if (base.media !== undefined) validateArm(audioTasks[id], audioStages[id], audioStages, audioTasks);
  }
  return tasks;
}

let cachedInstructions: StudioAgentInstructionRegistry | undefined;
let cachedTasks: StudioAgentTasks | undefined;
export function loadStudioAgentInstructions(): StudioAgentInstructionRegistry {
  return (cachedInstructions ??= readStudioAgentInstructions(CONTRACTS));
}
export function loadStudioAgentTasks(): StudioAgentTasks {
  return (cachedTasks ??= readStudioAgentTasks(CONTRACTS, loadStudioStageRegistry(), loadStudioAgentInstructions()));
}

/** Instructions use only shipped files. The separately assembled production material is never an input here. */
export function instructionsFor(
  work: Pick<StudioAgentWorkRecord, "stageId" | "role" | "kind" | "notesStageId">,
  options: StudioAgentInstructionSelection = {},
): StudioAgentInstructions {
  const tasks = options.tasks ?? loadStudioAgentTasks();
  const registry = options.instructions ?? loadStudioAgentInstructions();
  const declaredTask = tasks[work.stageId];
  if (!declaredTask) throw new StudioAgentInstructionsRefused("not_built", "No task is registered for this stage.");
  const stageTask = studioAgentTaskForMedium(declaredTask, options.medium ?? "picture");
  let selected: { readonly role: Role; readonly task: string; readonly maxOutputTokens: number; readonly enabled: boolean; readonly returns?: string } | null | undefined;
  if (work.kind === "make") selected = stageTask.make;
  else if (work.kind === "revise") {
    const sourceTask = work.notesStageId === null ? declaredTask : tasks[work.notesStageId];
    const source = sourceTask === undefined ? undefined : studioAgentTaskForMedium(sourceTask, options.medium ?? "picture");
    const revision = source?.revise;
    if (source && revision && (revision.at ?? source.stage) !== work.stageId) {
      throw new StudioAgentInstructionsRefused("invalid_work", "The revision does not name its task's destination.");
    }
    selected = revision;
  } else if (work.kind === "read") {
    selected = stageTask.reads.find((entry) => entry.role === work.role);
    if (!selected && stageTask.make?.returns === "read" && stageTask.make.role === work.role) selected = stageTask.make;
  } else {
    throw new StudioAgentInstructionsRefused("invalid_work", "Unknown agent work kind.");
  }
  if (!selected || !selected.enabled) throw new StudioAgentInstructionsRefused("not_built", "This task is not built.");
  if (selected.role !== work.role) throw new StudioAgentInstructionsRefused("invalid_work", "The task belongs to another role.");
  const isRead = work.kind === "read" || selected.returns === "read";
  if (isRead) {
    const maker = options.subjectMaker;
    if (!maker || (maker.kind !== "person" && (maker.kind !== "agent" || !studioAgentRoleIdSchema.safeParse(maker.role).success))) {
      throw new StudioAgentInstructionsRefused("subject_maker_unknown", "The subject's maker must be resolved before a read.");
    }
    if (maker.kind === "agent" && maker.role === work.role) throw new StudioAgentInstructionsRefused("self_read", "A role cannot read its own work.");
  }
  const answerSchemaName: AgentAnswerSchemaName = isRead ? "agent_read" : selected.returns === "generation_request" ? "agent_generation" : "agent_made";
  const answerSchema = AGENT_ANSWER_SCHEMAS[answerSchemaName];
  const charter = registry.charters[work.role];
  if (!charter) throw new StudioAgentInstructionsRefused("invalid_work", "The role has no charter.");
  const rules = registry.rules.rules;
  const task = selected.task;
  const text = [...rules, ...charter.charter, task].join("\n\n");
  const digest = studioDigest({ rules, charter: charter.charter, task, answerSchemaName, answerSchema });
  return { rules, charter: charter.charter, task, text, digest, answerSchemaName, answerSchema, maxOutputTokens: selected.maxOutputTokens };
}
