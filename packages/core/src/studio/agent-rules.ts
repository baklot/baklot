import { z } from "zod";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

/** SHA-256 of contracts/studio/agent-rules.schema.json. */
export const AGENT_RULES_SCHEMA_SHA256 = "93641c7b182563192d00447094d6cef6b762374c1e7b6df13c1eefcdc131777f";

/** JSON Schema counts Unicode code points, not UTF-16 code units. */
export function agentBoundedText(max: number) {
  return z.string().refine((value) => {
    const length = [...value].length;
    return length >= 1 && length <= max;
  }, `must have 1 to ${max} characters`);
}

export const studioAgentRulesSchema = z.object({
  schemaVersion: z.literal(1),
  rules: z.array(agentBoundedText(400)).min(1).max(12),
}).strict();

export type StudioAgentRules = z.infer<typeof studioAgentRulesSchema>;
export function validateStudioAgentRules(value: unknown): StudioValidationResult<StudioAgentRules> {
  return validateWithZod(studioAgentRulesSchema, value);
}
