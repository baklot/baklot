import { z } from "zod";
import { studioAgentRolesSchema } from "./agent-roles.ts";
import { agentBoundedText } from "./agent-rules.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

/** SHA-256 of contracts/studio/agent-charter.schema.json. */
export const AGENT_CHARTER_SCHEMA_SHA256 = "38618f4c7adda4bd9f33bfacf3c0d3f9084da6dac805e8fa6fe314e08172f7b0";

export const studioAgentRoleIdSchema = studioAgentRolesSchema.shape.roles.keyof();
export const studioAgentCharterSchema = z.object({
  schemaVersion: z.literal(1),
  role: studioAgentRoleIdSchema,
  charter: z.array(agentBoundedText(400)).min(1).max(4),
}).strict();

export type StudioAgentCharter = z.infer<typeof studioAgentCharterSchema>;

/** filename is the role file's basename without .json, when loading an entry. */
export function validateStudioAgentCharter(value: unknown, filename?: string): StudioValidationResult<StudioAgentCharter> {
  const result = validateWithZod(studioAgentCharterSchema, value);
  if (result.valid && filename !== undefined && result.value.role !== filename) {
    return { valid: false, failures: [{ field: "role", reason: "must match the charter filename" }] };
  }
  return result;
}
