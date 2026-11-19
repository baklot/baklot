import { z } from "zod";
import { studioAgentRolesSchema } from "./agent-roles.ts";
import {
  artifactIdSchema,
  artifactTypeSchema,
  creativeStationSchema,
  engineGateSchema,
  humanStageSchema,
  nonEmptyStringSchema,
  operationClassSchema,
  positiveIntegerSchema,
} from "./common.ts";
import { briefSchema, type Brief } from "./documents/brief.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

export const STUDIO_STAGE_SCHEMA_SHA256 = "56abc02b25f1df6d725608690298115efbfbf479aa76458077c4b1a3370fddf5";
export const STUDIO_STAGE_FRAME_SCHEMA_SHA256 = "1ab3226e1e6dee5551fc95bd5dfdabfb162a717a39e813152d4645b76dcf6b60";

function uniqueStrings<T extends z.ZodType<string>>(item: T) {
  return z.array(item).superRefine((values, ctx) => {
    const seen = new Set<string>();
    values.forEach((value, index) => {
      if (seen.has(value)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [index], message: "must be unique" });
      seen.add(value);
    });
  });
}

const artifactPatternSchema = z.string().regex(/^[a-z][a-z0-9-]*(\/(\*|[A-Za-z0-9][A-Za-z0-9._~-]*))*$/);
const agentRoleIdSchema = studioAgentRolesSchema.shape.roles.keyof();
const makerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("agent"), role: agentRoleIdSchema }).strict(),
  z.object({ kind: z.literal("generation"), operationClass: operationClassSchema }).strict(),
  z.object({ kind: z.literal("tool"), tool: z.enum(["source-ledger", "final-checks", "master", "archive"]) }).strict(),
  z.object({ kind: z.literal("none") }).strict(),
]);
const changeScopeSchema = z.object({
  artifactType: artifactTypeSchema,
  editablePaths: z.array(nonEmptyStringSchema),
  maxOperations: positiveIntegerSchema,
  maxChangedBytes: positiveIntegerSchema,
  context: z.array(nonEmptyStringSchema),
}).strict();
const decisionSchema = z.object({
  humanStage: humanStageSchema,
  gate: engineGateSchema,
  handler: nonEmptyStringSchema,
  applies: z.enum(["always", "when_open"]),
}).strict();
const evidenceSelectorSchema = z.discriminatedUnion("authority", [
  z.object({ gate: engineGateSchema, authority: z.literal("instrument"), instrument: nonEmptyStringSchema.optional() }).strict(),
  z.object({ gate: engineGateSchema, authority: z.literal("agent") }).strict(),
]);
const evidenceSelectorsSchema = z.array(evidenceSelectorSchema).superRefine((selectors, ctx) => {
  const seen = new Set<string>();
  selectors.forEach((selector, index) => {
    const key = JSON.stringify([selector.gate, selector.authority, selector.authority === "instrument" ? selector.instrument ?? null : null]);
    if (seen.has(key)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [index], message: "must be unique" });
    seen.add(key);
  });
});

export const studioStageSchema = z.object({
  schemaVersion: z.literal(1),
  id: creativeStationSchema,
  label: nonEmptyStringSchema,
  craft: z.string().nullable(),
  purpose: nonEmptyStringSchema,
  question: z.string().nullable(),
  accept: nonEmptyStringSchema,
  inputs: z.union([uniqueStrings(creativeStationSchema), z.tuple([z.literal("*")])]),
  kind: z.enum(["authoring", "gate", "decision", "projection"]),
  decision: decisionSchema.nullable(),
  artifacts: z.object({ patterns: uniqueStrings(artifactPatternSchema), primary: artifactIdSchema.nullable() }).strict(),
  evidence: z.object({ selectors: evidenceSelectorsSchema }).strict(),
  maker: makerSchema,
  readers: uniqueStrings(agentRoleIdSchema),
  change: changeScopeSchema.nullable(),
  flow: z.object({
    waitsForLock: z.boolean(),
    gate: uniqueStrings(creativeStationSchema).nullable(),
    gateTarget: creativeStationSchema.nullable(),
    runningLine: z.string().nullable(),
  }).strict(),
  empty: z.object({ tools: z.string().nullable(), agents: z.string().nullable() }).strict(),
  detailsNote: z.array(z.string()).nullable(),
}).strict().superRefine((stage, ctx) => {
  if (stage.change === null) return;
  const { primary, patterns } = stage.artifacts;
  const type = stage.change.artifactType;
  if (primary !== null && type !== primary.split("/", 1)[0]) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["change", "artifactType"], message: "must match the primary artifact type" });
  } else if (primary === null && patterns.some((pattern) => pattern.split("/", 1)[0] !== type)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["change", "artifactType"], message: "must match every artifact pattern type when the primary is null" });
  }
});

const overrideSchema = z.object({
  label: nonEmptyStringSchema.optional(),
  craft: z.string().nullable().optional(),
  purpose: nonEmptyStringSchema.optional(),
  question: z.string().nullable().optional(),
  accept: nonEmptyStringSchema.optional(),
}).strict();
const overrideMapSchema = z.record(z.string(), overrideSchema);
const mediumOverrideSchema = z.object({
  kind: z.enum(["authoring", "gate", "decision", "projection"]).optional(),
  decision: decisionSchema.nullable().optional(),
  artifacts: z.object({ patterns: uniqueStrings(artifactPatternSchema), primary: artifactIdSchema.nullable() }).strict().optional(),
  maker: makerSchema.optional(),
  readers: uniqueStrings(agentRoleIdSchema).optional(),
  inputs: z.union([uniqueStrings(creativeStationSchema), z.tuple([z.literal("*")])]).optional(),
  change: changeScopeSchema.nullable().optional(),
}).strict();
const phaseSchema = z.object({ id: nonEmptyStringSchema, name: nonEmptyStringSchema, stages: uniqueStrings(creativeStationSchema) }).strict();
const whenSchema = z.union([
  z.object({ medium: z.enum(["audio", "picture"]) }).strict(),
  z.object({ form: briefSchema.shape.form, placement: z.literal("standalone").optional() }).strict(),
  z.object({ story: briefSchema.shape.story }).strict(),
]);
const notApplicableSchema = z.object({ stage: creativeStationSchema, when: whenSchema, text: nonEmptyStringSchema, go: creativeStationSchema.nullable() }).strict();

// These shapes are exhaustive over the values stored in the brief.
const formWordShape = {
  film: nonEmptyStringSchema,
  commercial: nonEmptyStringSchema,
  episodic: nonEmptyStringSchema,
  podcast: nonEmptyStringSchema,
} satisfies Record<Brief["form"], typeof nonEmptyStringSchema>;
const storyWordShape = {
  "scripted fiction": nonEmptyStringSchema,
  "factual essay": nonEmptyStringSchema,
  "documentary/interview": nonEmptyStringSchema,
} satisfies Record<Brief["story"], typeof nonEmptyStringSchema>;

export const studioStageFrameSchema = z.object({
  schemaVersion: z.literal(1),
  phases: z.array(phaseSchema),
  forms: z.object({ audio: overrideMapSchema, commercial: overrideMapSchema }).strict(),
  media: z.object({ audio: z.record(z.string(), mediumOverrideSchema) }).strict().optional(),
  notApplicable: z.array(notApplicableSchema),
  formWords: z.object(formWordShape).strict(),
  storyWords: z.object(storyWordShape).strict(),
}).strict().superRefine((frame, ctx) => {
  for (const form of ["audio", "commercial"] as const) {
    for (const id of Object.keys(frame.forms[form])) {
      if (!creativeStationSchema.safeParse(id).success) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["forms", form, id], message: "does not name a stage" });
      }
    }
  }
  for (const id of Object.keys(frame.media?.audio ?? {})) {
    if (!creativeStationSchema.safeParse(id).success) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["media", "audio", id], message: "does not name a stage" });
    }
  }
});

export type StudioStageDefinition = z.infer<typeof studioStageSchema>;
export type StudioStageDecision = z.infer<typeof decisionSchema>;
export type StudioEvidenceSelector = z.infer<typeof evidenceSelectorSchema>;
export type StudioStageMaker = z.infer<typeof makerSchema>;
export type StudioStageChangeScope = z.infer<typeof changeScopeSchema>;
export type StudioStageFrame = z.infer<typeof studioStageFrameSchema>;

export function validateStudioStageDefinition(value: unknown): StudioValidationResult<StudioStageDefinition> {
  return validateWithZod(studioStageSchema, value);
}

export function validateStudioStageFrame(value: unknown): StudioValidationResult<StudioStageFrame> {
  return validateWithZod(studioStageFrameSchema, value);
}
