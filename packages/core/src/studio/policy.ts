import { z } from "zod";
import {
  digestSchema,
  engineGateSchema,
  engineStationSchema,
  humanStageSchema,
  modelRefSchema,
  normalizedEmailSchema,
  nonEmptyStringSchema,
  positiveIntegerSchema,
  principalSchema,
  productionIdSchema,
  authoritySchema,
  roleSchema,
  timestampSchema,
  unitKindSchema,
  type Principal,
} from "./common.ts";
import { STUDIO_LOUDNESS_STANDARDS } from "./loudness-standards.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

/** The sha256 of contracts/studio/policy.schema.json. The mirror agreement test checks this pin. */
export const STUDIO_POLICY_SCHEMA_SHA256 = "964102b282a3aa5449bf5282c12c9ec5d77c10cabb8988c8776108b41d8ef237";

const MAX_SAFE = Number.MAX_SAFE_INTEGER;

const membershipPrincipalSchema = z.union([
  z.object({ kind: z.literal("invitee"), email: normalizedEmailSchema }).strict(),
  principalSchema.refine((principal) => principal.kind !== "system", "a membership principal is a person or an agent, never the system"),
]);

const instrumentSchema = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9_]*$/),
    marking: z.enum(["required", "conditional"]),
  })
  .strict();

const membershipSchema = z
  .object({
    schemaVersion: z.literal(1),
    scope: z.enum(["account", "production"]),
    scopeId: nonEmptyStringSchema,
    principal: membershipPrincipalSchema,
    role: roleSchema,
    grantedBy: principalSchema,
    grantedAt: timestampSchema,
    revokedAt: timestampSchema.optional(),
  })
  .strict();

const gateSchema = z
  .object({
    station: engineStationSchema,
    unitKind: unitKindSchema,
    gate: engineGateSchema,
    authorities: z.array(authoritySchema).min(1),
    minimumHumanApprovals: positiveIntegerSchema.optional(),
    humanStage: humanStageSchema.optional(),
    instruments: z.array(instrumentSchema),
    rubricDigest: digestSchema,
    configDigest: digestSchema,
  })
  .strict()
  .superRefine((gate, ctx) => {
    if (new Set(gate.authorities).size !== gate.authorities.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["authorities"], message: "must be unique" });
    }
    if (gate.authorities.includes("human")) {
      if (gate.humanStage === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["humanStage"], message: "required for a human gate" });
      if (gate.minimumHumanApprovals === undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["minimumHumanApprovals"], message: "required for a human gate" });
      }
    }
    const seen = new Set<string>();
    gate.instruments.forEach((instrument, index) => {
      if (seen.has(instrument.id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["instruments", index, "id"], message: "duplicates an earlier instrument in this gate" });
      }
      seen.add(instrument.id);
    });
  });

const animaticSoundSchema = z
  .object({
    music: z.unknown().refine((value) => value !== undefined, "is required"),
    effects: z.array(z.unknown()),
    ambientBeds: z.array(z.unknown()),
  })
  .passthrough();

const programLoudnessSchema = z.object({
  standard: nonEmptyStringSchema.regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
  targetLufs: z.number(),
  toleranceLu: z.number().min(0),
  maxTruePeakDbfs: z.number(),
  maxLoudnessRangeLu: z.number().min(0).nullable(),
  chosenBy: principalSchema,
  chosenAt: timestampSchema,
}).strict().superRefine((loudness, ctx) => {
  if (loudness.chosenBy.kind !== "person") {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["chosenBy"], message: "must be a person" });
  }
  const standard = STUDIO_LOUDNESS_STANDARDS.standards.find((entry) => entry.id === loudness.standard);
  if (standard === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["standard"], message: "must name a listed standard" });
    return;
  }
  for (const field of ["targetLufs", "toleranceLu", "maxTruePeakDbfs", "maxLoudnessRangeLu"] as const) {
    if (loudness[field] !== standard[field]) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message: "must equal the named standard" });
    }
  }
});

/** The membership principal key. A person and an invitee with the same email are different principals. */
function principalKey(principal: Principal | { kind: "invitee"; email: string }): string {
  if (principal.kind === "invitee") return `invitee:${principal.email}`;
  if (principal.kind === "person") return `person:${principal.accountId}`;
  if (principal.kind === "agent") return `agent:${principal.clientId}:${principal.onBehalfOf}`;
  return `system:${principal.component}`;
}

export const studioPolicySnapshotSchema = z
  .object({
    schemaVersion: z.literal(1),
    productionId: productionIdSchema,
    version: positiveIntegerSchema,
    createdAt: timestampSchema,
    createdBy: principalSchema,
    memberships: z.array(membershipSchema),
    gates: z.array(gateSchema),
    minimumScreeners: positiveIntegerSchema,
    reviewMode: z.enum(["connected-agent", "hosted-model"]),
    stillAttemptBudget: positiveIntegerSchema,
    qualitySampleMinimum: z.number().int().min(10).max(MAX_SAFE),
    maxEvaluationsPerArtifact: positiveIntegerSchema,
    interpreterPin: modelRefSchema.optional(),
    animaticSound: animaticSoundSchema,
    programLoudness: programLoudnessSchema.optional(),
    nonCommercial: z.literal(true).optional(),
  })
  .strict()
  .superRefine((policy, ctx) => {
    // Cross-item invariant: one (station, unitKind, gate) per gate item.
    const gateKeys = new Set<string>();
    policy.gates.forEach((gate, index) => {
      const key = JSON.stringify([gate.station, gate.unitKind, gate.gate]);
      if (gateKeys.has(key)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["gates", index], message: "duplicates an earlier gate for this station, unit kind and gate" });
      }
      gateKeys.add(key);
    });
    // Cross-item invariant: one active grant per scope, scope id, principal and role. A revoked grant stays as history,
    // so the same grant can be made again after it is revoked.
    const activeKeys = new Set<string>();
    policy.memberships.forEach((membership, index) => {
      if (membership.revokedAt !== undefined) return;
      const key = JSON.stringify([membership.scope, membership.scopeId, principalKey(membership.principal), membership.role]);
      if (activeKeys.has(key)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["memberships", index], message: "duplicates an earlier active membership" });
      }
      activeKeys.add(key);
    });
  });

/** The schema's $defs entries that fixtures target, keyed as `#/$defs/<name>`. */
export const studioPolicyDefSchemas = {
  membership: membershipSchema,
  membershipPrincipal: membershipPrincipalSchema,
  gate: gateSchema,
  instrument: instrumentSchema,
  programLoudness: programLoudnessSchema,
} as const;

export type StudioPolicySnapshot = z.infer<typeof studioPolicySnapshotSchema>;

export function validateStudioPolicySnapshot(value: unknown): StudioValidationResult<StudioPolicySnapshot> {
  return validateWithZod(studioPolicySnapshotSchema, value);
}

/** Validators for the policy's $defs entries, keyed as `#/$defs/<name>`. */
export const studioPolicyDefValidators: Readonly<Record<string, (value: unknown) => StudioValidationResult<unknown>>> =
  Object.fromEntries(
    Object.entries(studioPolicyDefSchemas).map(([name, schema]) => [`#/$defs/${name}`, (value: unknown) => validateWithZod(schema, value)] as const),
  );
