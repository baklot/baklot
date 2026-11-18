import { z } from "zod";
import { positiveIntegerSchema, principalSchema, timestampSchema, type Principal } from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

/** SHA-256 of contracts/studio/agent-executor.schema.json. */
export const AGENT_EXECUTOR_SCHEMA_SHA256 = "fd3432da017322fbcb9da71fac88805692c98ab52c1502ead3c10f587ba26b9d";

export const studioAgentExecutorChoiceSchema = z.enum(["assistant", "studio"]);
export const studioAgentExecutorSchema = z.object({
  schemaVersion: z.literal(1),
  revision: positiveIntegerSchema,
  executor: studioAgentExecutorChoiceSchema,
  setAt: timestampSchema,
  setBy: principalSchema.refine((person): person is Extract<Principal, { kind: "person" }> => person.kind === "person", "must be a person"),
}).strict();

export type StudioAgentExecutorChoice = z.infer<typeof studioAgentExecutorChoiceSchema>;
export type StudioAgentExecutor = z.infer<typeof studioAgentExecutorSchema>;
export function validateStudioAgentExecutor(value: unknown): StudioValidationResult<StudioAgentExecutor> {
  return validateWithZod(studioAgentExecutorSchema, value);
}
