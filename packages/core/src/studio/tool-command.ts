import { z } from "zod";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";
import { studioToolExecutableSchema, type StudioTool } from "./tool.ts";

export const STUDIO_TOOL_COMMAND_SET_SCHEMA_SHA256 = "6243552bfd1a6b34b4d372fbe73f68fb65b54a0dddb2674ad7160ba6c3950775";
const id = z.string().regex(/^[a-z][a-z0-9-]*$/);
const text = z.string().min(1);
export const studioToolParameterSchema = z.object({ kind: z.enum(["input", "output", "number", "text", "filter", "time"]), pattern: text.nullable(), min: z.number().nullable(), max: z.number().nullable() }).strict();
export const studioToolCommandSchema = z.object({ tool: id, id, argv: z.array(z.union([text, z.object({ param: id }).strict()])).min(1), params: z.record(id, studioToolParameterSchema), does: text, timeoutMs: z.number().int().min(1) }).strict();
export const studioToolCommandSetSchema = z.object({ schemaVersion: z.literal(1), lane: id, commands: z.array(studioToolCommandSchema) }).strict().superRefine((set, ctx) => {
  const seen = new Set<string>();
  for (const [i, command] of set.commands.entries()) {
    const key = command.tool + "/" + command.id;
    if (seen.has(key)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["commands", i, "id"], message: "duplicate command" });
    seen.add(key);
    if (typeof command.argv[0] !== "string" || !studioToolExecutableSchema.safeParse(command.argv[0]).success) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["commands", i, "argv", 0], message: "the executable must be a fixed non-shell name" });
    for (const [j, arg] of command.argv.entries()) if (typeof arg !== "string" && !Object.hasOwn(command.params, arg.param)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["commands", i, "argv", j, "param"], message: "undeclared parameter" });
    for (const [name, param] of Object.entries(command.params)) {
      if (param.pattern !== null) try { new RegExp(param.pattern); } catch { ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["commands", i, "params", name, "pattern"], message: "invalid pattern" }); }
      if (param.min !== null && param.max !== null && param.min > param.max) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["commands", i, "params", name, "min"], message: "minimum exceeds maximum" });
    }
  }
});
export type StudioToolParameter = z.infer<typeof studioToolParameterSchema>;
export type StudioToolCommand = z.infer<typeof studioToolCommandSchema>;
export type StudioToolCommandSet = z.infer<typeof studioToolCommandSetSchema>;
export function validateStudioToolCommandSet(value: unknown): StudioValidationResult<StudioToolCommandSet> { return validateWithZod(studioToolCommandSetSchema, value); }
export function validateStudioToolCommandReferences(value: unknown, tools: readonly Pick<StudioTool, "id" | "executables">[]): StudioValidationResult<StudioToolCommandSet> {
  const result = validateStudioToolCommandSet(value);
  if (!result.valid) return result;
  const known = new Map(tools.map((tool) => [tool.id, tool]));
  const failures = result.value.commands.flatMap((command, i) => {
    const tool = known.get(command.tool);
    if (!tool) return [{ field: `commands[${i}].tool`, reason: "unknown tool" }];
    const executable = command.argv[0];
    return typeof executable === "string" && tool.executables.includes(executable) ? [] : [{ field: `commands[${i}].argv[0]`, reason: "executable is not declared by this tool" }];
  });
  return failures.length ? { valid: false, failures } : result;
}
