import { z } from "zod";
import { OPERATION_CLASS_IDS, type OperationClass } from "./operation-classes.ts";
import { SELECTION_MODES, type ModelRef, type SelectionMode } from "./provider-vocabulary.ts";

/**
 * A routing record says which models an operation class, or one shot, may use (09-providers-cost section 4;
 * DISPATCH.md phase E, contract D). The schema is contracts/studio/routing.schema.json. This mirror is hand-written and
 * pinned to the schema's bytes by BACKLOT_ROUTING_RECORD_SCHEMA_SHA256; the mirror test checks the pin.
 *
 * Routing is an input to no evidence and no decision (0017 D1). A routing change voids nothing, and an operation records
 * the routing revision it was admitted under. routing-voids-nothing.test.ts guards that in the dependency graph.
 */

export const BACKLOT_ROUTING_RECORD_SCHEMA_SHA256 = "21119383c6b9863468967ad93fb45de118de9290936f5d8a0241f8c77e7abd27";

/** The operation classes a shot record may key its rules by (routing.schema.json, shotRules). */
export const SHOT_RULE_CLASSES = ["shot-still", "shot-video", "lip-sync"] as const;
export type ShotRuleClass = (typeof SHOT_RULE_CLASSES)[number];

export interface RoutingRule {
  readonly permitted: readonly ModelRef[];
  readonly mode: SelectionMode;
  readonly fallback: boolean;
  readonly estimates: boolean;
  readonly pin?: ModelRef | undefined;
  /** The balanced-mode weights. Their shape is open (routing.schema.json x-finding), so any object is admitted. */
  readonly weights?: Readonly<Record<string, unknown>> | undefined;
}

export type ShotRules = { readonly [K in ShotRuleClass]?: RoutingRule | undefined };

export interface ClassRoutingRecord {
  readonly schemaVersion: 1;
  readonly scope: { readonly kind: "class"; readonly operationClass: OperationClass };
  readonly rules: RoutingRule;
}

export interface ShotRoutingRecord {
  readonly schemaVersion: 1;
  readonly scope: { readonly kind: "shot"; readonly shotId: string };
  readonly rules: ShotRules;
}

export type RoutingRecord = ClassRoutingRecord | ShotRoutingRecord;
export type RoutingScope = RoutingRecord["scope"];

export interface RoutingRecordFailure {
  readonly field: string;
  readonly reason: string;
}

export type RoutingRecordValidation = { readonly valid: true; readonly record: RoutingRecord } | { readonly valid: false; readonly failures: RoutingRecordFailure[] };

const positiveSafeInteger = z.number().int().safe().min(1);
const localId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "must be a local id");
const providerId = z.string().regex(/^[a-z][A-Za-z0-9]*$/, "must be a provider id");
const nonEmptyString = z.string().min(1).regex(/\S/, "must be a non-empty string");
const modelRef = z.object({ provider: providerId, model: nonEmptyString }).strict();

const permitted = z
  .array(modelRef)
  .min(1, "must name at least one model")
  .refine((models) => new Set(models.map((model) => `${model.provider}\u0000${model.model}`)).size === models.length, "must not repeat a model");

/**
 * Every rule the schema states. The pin must be one of `permitted`, which JSON Schema cannot express, so the pin
 * membership check is a separate refinement (validateRoutingRecord) rather than part of this structure.
 */
const ruleStructure = z
  .object({
    permitted,
    mode: z.enum(SELECTION_MODES),
    fallback: z.boolean(),
    estimates: z.boolean(),
    pin: modelRef.optional(),
    weights: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .superRefine((rule, ctx) => {
    if (rule.mode === "pinned" && rule.pin === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["pin"], message: "is required when mode is pinned" });
    if (rule.mode === "balanced" && rule.weights === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["weights"], message: "is required when mode is balanced" });
  });

const shotRulesStructure = z
  .object({
    "shot-still": ruleStructure.optional(),
    "shot-video": ruleStructure.optional(),
    "lip-sync": ruleStructure.optional(),
  })
  .strict()
  .refine((rules) => Object.keys(rules).length >= 1, "must hold at least one rule");

const classRecordStructure = z
  .object({
    schemaVersion: z.literal(1),
    scope: z.object({ kind: z.literal("class"), operationClass: z.enum(OPERATION_CLASS_IDS) }).strict(),
    rules: ruleStructure,
  })
  .strict();

const shotRecordStructure = z
  .object({
    schemaVersion: z.literal(1),
    scope: z.object({ kind: z.literal("shot"), shotId: localId }).strict(),
    rules: shotRulesStructure,
  })
  .strict();

export type RoutingRecordStructure = { readonly success: true; readonly record: RoutingRecord } | { readonly success: false; readonly error: z.ZodError };

function scopeKindOf(value: unknown): unknown {
  if (typeof value !== "object" || value === null || !("scope" in value)) return undefined;
  const scope = value.scope;
  if (typeof scope !== "object" || scope === null || !("kind" in scope)) return undefined;
  return scope.kind;
}

/**
 * The structure the schema states, without the pin membership refinement. The schema accepts exactly what this accepts.
 * validateRoutingRecord adds the refinement; the routing record test removes it to show that it is load-bearing.
 */
export function parseRoutingRecordStructure(value: unknown): RoutingRecordStructure {
  const kind = scopeKindOf(value);
  if (kind === "class") {
    const parsed = classRecordStructure.safeParse(value);
    return parsed.success ? { success: true, record: parsed.data } : { success: false, error: parsed.error };
  }
  if (kind === "shot") {
    const parsed = shotRecordStructure.safeParse(value);
    return parsed.success ? { success: true, record: parsed.data } : { success: false, error: parsed.error };
  }
  return {
    success: false,
    error: new z.ZodError([{ code: z.ZodIssueCode.custom, path: ["scope"], message: "must be a class or shot scope" }]),
  };
}

function isShotRecord(record: RoutingRecord): record is ShotRoutingRecord {
  return record.scope.kind === "shot";
}

/** Every rule in the record, with the field it sits at. */
function ruleEntries(record: RoutingRecord): { readonly field: string; readonly rule: RoutingRule }[] {
  if (isShotRecord(record)) {
    return SHOT_RULE_CLASSES.flatMap((ruleClass) => {
      const rule = record.rules[ruleClass];
      return rule === undefined ? [] : [{ field: `rules.${ruleClass}`, rule }];
    });
  }
  return [{ field: "rules", rule: record.rules }];
}

/** The refinement the schema cannot state: a pinned rule's pin is one of its permitted models. */
function pinFailures(record: RoutingRecord): RoutingRecordFailure[] {
  return ruleEntries(record).flatMap(({ field, rule }) => {
    if (rule.mode !== "pinned" || rule.pin === undefined) return [];
    const pin = rule.pin;
    const isPermitted = rule.permitted.some((model) => model.provider === pin.provider && model.model === pin.model);
    return isPermitted ? [] : [{ field: `${field}.pin`, reason: "pin must be one of permitted" }];
  });
}

/** Refuses a record the schema refuses, and a pinned rule whose pin is not permitted. */
export function validateRoutingRecord(value: unknown): RoutingRecordValidation {
  const parsed = parseRoutingRecordStructure(value);
  if (!parsed.success) {
    const failures = parsed.error.issues.map((issue) => ({ field: issue.path.length === 0 ? "(root)" : issue.path.join("."), reason: issue.message }));
    return { valid: false, failures };
  }
  const failures = pinFailures(parsed.record);
  if (failures.length > 0) return { valid: false, failures };
  return { valid: true, record: parsed.record };
}

/** The artifact id a record is stored under (SD7): routing/class/<operationClass> or routing/shot/<shotId>. */
export function routingArtifactId(scope: RoutingScope): string {
  return scope.kind === "class" ? `routing/class/${scope.operationClass}` : `routing/shot/${scope.shotId}`;
}

export interface RoutingRecordRevision {
  readonly record: RoutingRecord;
  readonly revision: number;
  readonly digest: string;
}

export interface RoutingBinding {
  readonly artifactId: string;
  readonly revision: number;
  readonly digest: string;
}

export type RoutingResolution =
  | { readonly status: "resolved"; readonly rule: RoutingRule; readonly binding: RoutingBinding }
  | { readonly status: "unrouted"; readonly reason: "route_unavailable" };

function isShotRuleClass(operationClass: OperationClass): operationClass is ShotRuleClass {
  return (SHOT_RULE_CLASSES as readonly string[]).includes(operationClass);
}

/**
 * The rule an operation is admitted under. A shot record's rule for the class wins for shot-still, shot-video and
 * lip-sync; otherwise the class record; otherwise unrouted. A record whose scope does not match the request throws.
 * Pure: it reads no storage.
 */
export function resolveRoutingRule(input: {
  readonly operationClass: OperationClass;
  readonly shotId?: string | undefined;
  readonly classRecord: RoutingRecordRevision | null;
  readonly shotRecord: RoutingRecordRevision | null;
}): RoutingResolution {
  const classRecord = input.classRecord;
  if (classRecord !== null) {
    const scope = classRecord.record.scope;
    if (scope.kind !== "class" || scope.operationClass !== input.operationClass) throw new Error("routing class record does not match the request");
  }
  const shotRecord = input.shotRecord;
  if (shotRecord !== null) {
    const scope = shotRecord.record.scope;
    if (scope.kind !== "shot" || input.shotId === undefined || scope.shotId !== input.shotId) throw new Error("routing shot record does not match the request");
  }
  if (shotRecord !== null && isShotRuleClass(input.operationClass) && isShotRecord(shotRecord.record)) {
    const rule = shotRecord.record.rules[input.operationClass];
    if (rule !== undefined) {
      return {
        status: "resolved",
        rule,
        binding: { artifactId: routingArtifactId(shotRecord.record.scope), revision: shotRecord.revision, digest: shotRecord.digest },
      };
    }
  }
  if (classRecord !== null && !isShotRecord(classRecord.record)) {
    return {
      status: "resolved",
      rule: classRecord.record.rules,
      binding: { artifactId: routingArtifactId(classRecord.record.scope), revision: classRecord.revision, digest: classRecord.digest },
    };
  }
  return { status: "unrouted", reason: "route_unavailable" };
}
