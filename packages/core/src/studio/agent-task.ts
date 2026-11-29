import { z } from "zod";
import { studioAgentRoleIdSchema } from "./agent-charter.ts";
import { agentBoundedText } from "./agent-rules.ts";
import { artifactTypeSchema, creativeStationSchema, type CreativeStation, type StudioMedium } from "./common.ts";
import { studioDocumentValidator } from "./documents/index.ts";
import type { StudioStageDefinition } from "./stage.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

/** SHA-256 of contracts/studio/agent-task.schema.json. */
export const AGENT_TASK_SCHEMA_SHA256 = "159687eb63e0f99678b21c621f4f54b0c16c4b305549a5ab3f65f8d146e4c97c";

const targetSchema = z.string().regex(/^[a-z][a-z0-9-]*(\/(\*|[A-Za-z0-9][A-Za-z0-9._~-]*))*$/);
const tokensSchema = z.number().int().min(256).max(16384);
const makeSchema = z.object({
  role: studioAgentRoleIdSchema,
  returns: z.enum(["document", "read"]),
  targets: z.array(targetSchema),
  task: agentBoundedText(600),
  maxOutputTokens: tokensSchema,
  enabled: z.boolean(),
  gate: z.boolean(),
}).strict();
const reviseSchema = z.object({
  role: studioAgentRoleIdSchema,
  returns: z.enum(["document", "generation_request"]),
  at: creativeStationSchema.nullable(),
  task: agentBoundedText(600),
  maxOutputTokens: tokensSchema,
  enabled: z.boolean(),
}).strict();
const readSchema = z.object({
  role: studioAgentRoleIdSchema,
  medium: z.enum(["text", "image", "video", "audio"]),
  subjects: z.enum(["items", "primary"]).optional(),
  task: agentBoundedText(600),
  maxOutputTokens: tokensSchema,
  enabled: z.boolean(),
  gate: z.boolean(),
}).strict().refine((read) => !read.gate || read.subjects === undefined, {
  path: ["subjects"], message: "gate reads select their gate inputs",
});

export const studioAgentTaskSchema = z.object({
  schemaVersion: z.literal(1),
  stage: creativeStationSchema,
  make: makeSchema.nullable(),
  revise: reviseSchema.nullable(),
  reads: z.array(readSchema),
  media: z.object({
    audio: z.object({
      make: makeSchema.nullable(),
      revise: reviseSchema.nullable(),
      reads: z.array(readSchema),
    }).strict(),
  }).strict().optional(),
}).strict();

export type StudioAgentTask = z.infer<typeof studioAgentTaskSchema>;

/** Select the production's task arm, preserving the ordinary task when there is no override. */
export function studioAgentTaskForMedium(task: StudioAgentTask, medium: StudioMedium): StudioAgentTask {
  return medium === "audio" && task.media !== undefined ? { ...task, ...task.media.audio } : task;
}
export function validateStudioAgentTask(value: unknown): StudioValidationResult<StudioAgentTask> {
  return validateWithZod(studioAgentTaskSchema, value);
}

/** Validate one task against the stage registry used by the task loader. */
export function validateStudioAgentTaskForStage(
  value: unknown,
  stage: StudioStageDefinition,
  stages: Readonly<Partial<Record<CreativeStation, StudioStageDefinition>>> = {},
  tasks: Readonly<Partial<Record<CreativeStation, StudioAgentTask>>> = {},
): StudioValidationResult<StudioAgentTask> {
  const result = validateStudioAgentTask(value);
  if (!result.valid) return result;
  const task = result.value;
  const failures: { field: string; reason: string }[] = [];
  const fail = (field: string, reason: string) => failures.push({ field, reason });
  if (task.stage !== stage.id) fail("stage", "must match the stage and task filename");
  if (task.make !== null) {
    if (stage.maker.kind === "agent" && task.make.role !== stage.maker.role) fail("make.role", "must match the stage maker");
    for (const [index, target] of task.make.targets.entries()) {
      if (!stage.artifacts.patterns.includes(target)) fail(`make.targets[${index}]`, "must be a stage artifact pattern");
    }
    if (task.make.returns === "read" && stage.artifacts.primary !== null) fail("make.returns", "a read make requires a stage without a primary artifact");
    if (task.make.returns === "document" && task.make.targets.length === 0) fail("make.targets", "a document make needs a target");
  }
  for (const [index, read] of task.reads.entries()) {
    if (!stage.readers.includes(read.role)) fail(`reads[${index}].role`, "must be a reader of the stage");
    if (read.subjects !== undefined && stage.artifacts.primary === null) {
      fail(`reads[${index}].subjects`, "an explicit read subject requires a primary artifact");
    } else if (read.subjects === "items" && studioAgentItemPatterns(stage).length === 0) {
      fail(`reads[${index}].subjects`, "an item read requires a non-primary artifact pattern");
    }
  }
  const checkDocuments = (targets: readonly string[], field: string) => {
    for (const target of targets) {
      const type = artifactTypeSchema.safeParse(target.split("/", 1)[0]);
      if (!type.success || !studioDocumentValidator(type.data)) fail(field, `no document validator for ${target}`);
    }
  };
  if (task.make?.enabled && task.make.returns === "document") checkDocuments(task.make.targets, "make.targets");
  if (task.revise?.enabled && task.revise.returns === "document") {
    const destination = task.revise.at === null || task.revise.at === stage.id ? stage : stages[task.revise.at];
    if (!destination || (task.revise.at !== null && destination.id !== task.revise.at)) {
      fail("revise.at", "the destination stage must exist in the registry");
    } else {
      const destinationTask = destination.id === task.stage ? task : tasks[destination.id];
      if (!destinationTask) fail("revise.at", "the destination task must exist in the registry");
      else checkDocuments(destinationTask.make?.targets ?? destination.artifacts.patterns, "revise.at");
    }
  }
  return failures.length > 0 ? { valid: false, failures } : result;
}

/** Item reads exclude every pattern that can select the stage's primary artifact. */
export function studioAgentItemPatterns(stage: Pick<StudioStageDefinition, "artifacts">): readonly string[] {
  const primary = stage.artifacts.primary?.split("/");
  if (primary === undefined) return [];
  return stage.artifacts.patterns.filter((pattern) => {
    const parts = pattern.split("/");
    return parts.length !== primary.length || parts.some((part, index) => part !== "*" && part !== primary[index]);
  });
}