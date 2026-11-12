import type { z } from "zod";

/**
 * The result of a studio mirror. Failure fields use the production-plan-v3 form: `shots[0].requirements.audioMode`.
 * Pure functions return this type; they do not throw for invalid authored content.
 */
export type StudioValidationResult<T> = { valid: true; value: T; failures: [] } | { valid: false; failures: { field: string; reason: string }[] };

function fieldPath(path: readonly (string | number)[]): string {
  return path.reduce<string>((result, part) => {
    if (typeof part === "number") return `${result}[${part}]`;
    return result ? `${result}.${part}` : part;
  }, "");
}

/** Validates with a zod schema and reports every failure in the plan v3 field-path form. */
export function validateWithZod<S extends z.ZodTypeAny>(schema: S, value: unknown): StudioValidationResult<z.output<S>> {
  const parsed = schema.safeParse(value);
  if (parsed.success) return { valid: true, value: parsed.data, failures: [] };
  return {
    valid: false,
    failures: parsed.error.issues.map((issue) => ({ field: fieldPath(issue.path) || "value", reason: issue.message })),
  };
}
