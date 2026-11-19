import { z } from "zod";
import { agentBoundedText } from "../../../../core/src/studio/agent-rules.ts";
import { digestSchema } from "../../../../core/src/studio/common.ts";
import { CHANGE_OPERATION_ANSWER_SCHEMA } from "./change-operation-schema.ts";

/** One initial send and, after a settled schema failure, one retry. */
export const AGENT_WORK_ATTEMPT_LIMIT = 2;

const noteAnswer = {
  type: "object", additionalProperties: false, required: ["noteId", "body"],
  properties: { noteId: { type: "string", minLength: 1 }, body: { type: "string", minLength: 1, maxLength: 600 } },
};

export const AGENT_MADE_SCHEMA = {
  type: "object", additionalProperties: false, required: ["documents", "expectedEffects", "answers"],
  properties: {
    documents: {
      type: "array", minItems: 1,
      items: {
        type: "object", additionalProperties: false, required: ["artifactId", "operations"],
        properties: { artifactId: { type: "string", minLength: 1 }, operations: { type: "array", items: CHANGE_OPERATION_ANSWER_SCHEMA } },
      },
    },
    expectedEffects: { type: "array", minItems: 1, maxItems: 8, items: { type: "string", minLength: 1, maxLength: 300 } },
    answers: { type: "array", items: noteAnswer },
  },
} as const;

export const AGENT_GENERATION_SCHEMA = {
  type: "object", additionalProperties: false, required: ["unit", "steeringNote", "requirements", "answers"],
  properties: {
    unit: { type: "string", minLength: 1 },
    steeringNote: { type: "string", minLength: 1, maxLength: 500 },
    requirements: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["guarantee", "reason"],
        properties: { guarantee: { type: "string", minLength: 1 }, reason: { type: "string", minLength: 1, maxLength: 300 } },
      },
    },
    answers: { type: "array", items: noteAnswer },
  },
} as const;

export const AGENT_READ_SCHEMA = {
  type: "object", additionalProperties: false, required: ["outcome", "text", "evidence"],
  properties: {
    outcome: { type: "string", enum: ["no_concerns", "concern", "inconclusive"] },
    text: { type: "string", minLength: 1, maxLength: 2000 },
    evidence: {
      type: "array", maxItems: 50,
      items: {
        type: "object", additionalProperties: false, required: ["id", "digest"],
        properties: { id: { type: "string", minLength: 1 }, digest: { type: "string", pattern: "^sha256:[a-f0-9]{64}$" } },
      },
    },
  },
} as const;

export const AGENT_ANSWER_SCHEMAS = {
  agent_made: AGENT_MADE_SCHEMA,
  agent_generation: AGENT_GENERATION_SCHEMA,
  agent_read: AGENT_READ_SCHEMA,
} as const;
export type AgentAnswerSchemaName = keyof typeof AGENT_ANSWER_SCHEMAS;

// Each value is validated without coercion or recovery, and the original is returned unchanged.
function isJson(value: unknown, ancestors = new Set<object>()): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object" || ancestors.has(value)) return false;
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return false;
  ancestors.add(value);
  const values = Array.isArray(value) ? value : Object.values(value);
  const valid = values.every((item) => isJson(item, ancestors));
  ancestors.delete(value);
  return valid;
}
const jsonValue = z.unknown().refine(isJson, "must be a JSON value");
const operation = z.object({
  op: z.enum(["set", "insert", "remove", "move", "replace_text"]),
  path: z.string(),
  from: z.string().nullable(),
  before: jsonValue,
  value: jsonValue,
}).strict();
const note = z.object({ noteId: z.string().min(1), body: agentBoundedText(600) }).strict();
const answerValidators = {
  agent_made: z.object({
    documents: z.array(z.object({ artifactId: z.string().min(1), operations: z.array(operation) }).strict()).min(1),
    expectedEffects: z.array(agentBoundedText(300)).min(1).max(8),
    answers: z.array(note),
  }).strict(),
  agent_generation: z.object({
    unit: z.string().min(1), steeringNote: agentBoundedText(500),
    requirements: z.array(z.object({ guarantee: z.string().min(1), reason: agentBoundedText(300) }).strict()),
    answers: z.array(note),
  }).strict(),
  agent_read: z.object({
    outcome: z.enum(["no_concerns", "concern", "inconclusive"]), text: agentBoundedText(2000),
    evidence: z.array(z.object({ id: z.string().min(1), digest: digestSchema }).strict()).max(50),
  }).strict(),
} as const;

export type AgentAnswerValidation = { readonly valid: true; readonly value: unknown } | { readonly valid: false; readonly failures: readonly { readonly field: string; readonly reason: string }[] };
export function validateAgentAnswer(name: AgentAnswerSchemaName, value: unknown): AgentAnswerValidation {
  if (!Object.hasOwn(answerValidators, name)) return { valid: false, failures: [{ field: "schema", reason: "unknown answer schema" }] };
  const validator = answerValidators[name];
  const result = validator.safeParse(value);
  if (!result.success) return { valid: false, failures: result.error.issues.map((issue) => ({ field: issue.path.join("."), reason: issue.message })) };
  return { valid: true, value };
}
