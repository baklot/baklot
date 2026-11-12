import { z } from "zod";
import { OPERATION_CLASS_IDS, type OperationClass } from "./operation-classes.ts";

/**
 * The per-class operation caps of one account (studio-application phase E, DISPATCH.md section 4.3, contract D).
 * The schema is contracts/studio/operation-class-settings.schema.json. This mirror is hand-written and pinned to the
 * schema's bytes by BACKLOT_OPERATION_CLASS_SETTINGS_SCHEMA_SHA256; the mirror test checks the pin.
 */

export const BACKLOT_OPERATION_CLASS_SETTINGS_SCHEMA_SHA256 = "6aeb203e4410960bbb559a3fa3e27aa2ff5e5bc456f6635155811ea9b797ed39";

export interface OperationClassCap {
  readonly maxOperationMicroUsd: number;
}

export interface OperationClassSettings {
  readonly schemaVersion: 1;
  readonly revision: number;
  readonly classes: Partial<Record<OperationClass, OperationClassCap>>;
}

export interface OperationClassSettingsFailure {
  readonly field: string;
  readonly reason: string;
}

export type OperationClassSettingsValidation =
  | { readonly valid: true; readonly settings: OperationClassSettings }
  | { readonly valid: false; readonly failures: OperationClassSettingsFailure[] };

const positiveSafeInteger = z.number().int().safe().min(1);

const capSchema = z.object({ maxOperationMicroUsd: positiveSafeInteger }).strict();

const settingsSchema = z
  .object({
    schemaVersion: z.literal(1),
    revision: positiveSafeInteger,
    classes: z.record(z.string(), capSchema),
  })
  .strict();

/** Refuses a document the schema refuses. Each class key must be one of the operationClass enum. */
export function validateOperationClassSettings(value: unknown): OperationClassSettingsValidation {
  const parsed = settingsSchema.safeParse(value);
  if (!parsed.success) {
    const failures = parsed.error.issues.map((issue) => ({ field: issue.path.length === 0 ? "(root)" : issue.path.join("."), reason: issue.message }));
    return { valid: false, failures };
  }
  const classes: Partial<Record<OperationClass, OperationClassCap>> = {};
  const failures: OperationClassSettingsFailure[] = [];
  for (const [key, cap] of Object.entries(parsed.data.classes)) {
    const operationClass = OPERATION_CLASS_IDS.find((id) => id === key);
    if (operationClass === undefined) failures.push({ field: `classes.${key}`, reason: "is not an operation class" });
    else classes[operationClass] = cap;
  }
  if (failures.length > 0) return { valid: false, failures };
  return { valid: true, settings: { schemaVersion: 1, revision: parsed.data.revision, classes } };
}

export type OperationCap = { readonly kind: "set"; readonly maxOperationMicroUsd: number } | { readonly kind: "unset" };

/** The cap for one class. An absent document or an absent class is unset, and an unset class is not admissible. */
export function operationCapFor(settings: OperationClassSettings | null, operationClass: OperationClass): OperationCap {
  const cap = settings?.classes[operationClass];
  if (cap === undefined) return { kind: "unset" };
  return { kind: "set", maxOperationMicroUsd: cap.maxOperationMicroUsd };
}
