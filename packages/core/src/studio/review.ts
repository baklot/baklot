import { z } from "zod";
import {
  artifactIdSchema,
  artifactRefSchema,
  decisionValueSchema,
  digestSchema,
  humanStageSchema,
  localIdSchema,
  nonEmptyStringSchema,
  nonNegativeIntegerSchema,
  positiveIntegerSchema,
  principalSchema,
  productionIdSchema,
  recordIdSchema,
  roleSchema,
  timestampSchema,
} from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

/** The sha256 of contracts/studio/review.schema.json. The mirror agreement test checks this pin. */
export const STUDIO_REVIEW_SCHEMA_SHA256 = "9421d4a9fdfc066fb769bb18d3e295fa49acb2640e72916285120be4dc56967e";

const PRODUCTION_STAGES: readonly string[] = ["board", "plan", "screening", "cut", "package"];
const COMMENT_BODY_LIMIT = 2000;

/** The canonical form of a JSON value with sorted keys, so two objects compare as the schema's uniqueItems does. */
function canonicalKey(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalKey).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalKey(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Round items and vector items are sorted by shotId and unique by shotId (review.schema.json, #/$defs/round and
 * #/$defs/challenge). JSON Schema cannot state this across items, so the mirror checks it.
 */
function refineSortedShotIds(items: readonly { shotId: string }[], ctx: z.RefinementCtx, path: (string | number)[]): void {
  items.forEach((item, index) => {
    const previous = items[index - 1];
    if (previous === undefined) return;
    if (item.shotId === previous.shotId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path, index, "shotId"], message: `${item.shotId} appears more than once` });
    } else if (item.shotId < previous.shotId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path, index, "shotId"], message: "must be sorted by shotId" });
    }
  });
}

const bindingSchema = z
  .object({
    artifactDigest: digestSchema,
    inputDigest: digestSchema,
    rubricDigest: digestSchema,
    configDigest: digestSchema,
    controlDigest: digestSchema,
    implementationDigest: digestSchema,
  })
  .strict();

/** A reviewer, and so any decider, is a person (review.schema.json, #/$defs/reviewer). */
const reviewerSchema = principalSchema.refine((principal) => principal.kind === "person", "a reviewer is a person");

const subjectSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("production") }).strict(),
  z.object({ kind: z.literal("shot"), shotId: localIdSchema }).strict(),
]);

const outcomeSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("execute_substitution"),
      substitution: z.enum(["same_family", "alternate_model", "still_frame", "stock"]),
    })
    .strict(),
  z.object({ kind: z.literal("amend_contract") }).strict(),
  z.object({ kind: z.literal("stop_shot") }).strict(),
]);

/**
 * One shot of a still round. A still gate judges the still, so the binding's artifactDigest (the bytes judged) is the
 * item's stillDigest. The schema does not state the equality; the descriptions of binding and round do (phase C3 L25).
 */
const roundItemSchema = z
  .object({
    shotId: localIdSchema,
    stillDigest: digestSchema,
    contractDigest: digestSchema,
    canonRefsDigest: digestSchema,
    binding: bindingSchema,
  })
  .strict()
  .superRefine((item, ctx) => {
    if (item.stillDigest !== item.binding.artifactDigest) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["stillDigest"],
        message: "must equal binding.artifactDigest: the still gate judges the still",
      });
    }
  });

const roundSchema = z
  .object({ items: z.array(roundItemSchema).min(1) })
  .strict()
  .superRefine((round, ctx) => refineSortedShotIds(round.items, ctx, ["items"]));

const vectorItemSchema = z
  .object({
    shotId: localIdSchema,
    decision: decisionValueSchema,
    reason: nonEmptyStringSchema.optional(),
  })
  .strict()
  .superRefine((item, ctx) => {
    if (item.decision === "reject" && item.reason === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["reason"], message: "a reject in the vector carries its reason" });
    }
  });

/**
 * The signed payload of one passkey assertion. Exactly one of decision, vector or outcome is present. A decision or a
 * vector is never signed at stage escalation, and an outcome is signed only there (phase C3 L27; 0015 D6).
 */
const challengeSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: recordIdSchema,
    stage: humanStageSchema,
    version: positiveIntegerSchema,
    digests: bindingSchema,
    decision: decisionValueSchema.optional(),
    vector: z.array(vectorItemSchema).min(1).optional(),
    outcome: outcomeSchema.optional(),
  })
  .strict()
  .superRefine((challenge, ctx) => {
    const signed = [challenge.decision, challenge.vector, challenge.outcome].filter((part) => part !== undefined).length;
    if (signed !== 1) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [], message: "carries exactly one of decision, vector or outcome" });
      return;
    }
    if (challenge.outcome !== undefined && challenge.stage !== "escalation") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["outcome"], message: "an outcome is signed only at stage escalation" });
    }
    if (challenge.outcome === undefined && challenge.stage === "escalation") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["stage"],
        message: "an escalation is signed by its outcome, never by a decision or a vector",
      });
    }
    if (challenge.vector !== undefined) refineSortedShotIds(challenge.vector, ctx, ["vector"]);
  });

/**
 * A human decision on one review version. An escalation carries an outcome and no approve or reject. Every other stage
 * carries decision and no outcome. A reject carries its reason (review.schema.json, #/$defs/decision).
 */
const decisionSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: recordIdSchema,
    version: positiveIntegerSchema,
    digests: bindingSchema,
    actor: reviewerSchema,
    createdAt: timestampSchema,
    committedSequence: positiveIntegerSchema,
    subject: subjectSchema,
    stage: humanStageSchema,
    policySnapshotVersion: positiveIntegerSchema,
    eligibilityAtDecision: z
      .object({
        role: roleSchema,
        scope: z.enum(["account", "production"]),
        grantedAt: timestampSchema,
      })
      .strict(),
    credentialId: nonEmptyStringSchema,
    challengeId: recordIdSchema,
    decision: decisionValueSchema.optional(),
    reason: nonEmptyStringSchema.optional(),
    outcome: outcomeSchema.optional(),
  })
  .strict()
  .superRefine((record, ctx) => {
    if (record.stage === "escalation") {
      if (record.outcome === undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["outcome"], message: "an escalation decision carries an outcome" });
      }
      if (record.decision !== undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["decision"], message: "an escalation decision carries no approve or reject" });
      }
      if (record.reason !== undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["reason"], message: "an escalation decision carries no reason" });
      }
    } else {
      if (record.decision === undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["decision"], message: "a decision is approve or reject" });
      }
      if (record.outcome !== undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["outcome"], message: "only an escalation decision carries an outcome" });
      }
    }
    if (record.decision === "reject" && record.reason === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["reason"], message: "a reject carries its reason" });
    }
  });

const anchorSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("frame"),
      frame: nonNegativeIntegerSchema,
      sourceShotId: localIdSchema.optional(),
      sourceFrame: nonNegativeIntegerSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("time"),
      ms: nonNegativeIntegerSchema,
      sourceCueId: localIdSchema.optional(),
      sourceShotId: localIdSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("region"),
      frame: nonNegativeIntegerSchema,
      x: z.number().min(0).max(1),
      y: z.number().min(0).max(1),
      width: z.number().gt(0).max(1),
      height: z.number().gt(0).max(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal("line"),
      artifactId: artifactIdSchema,
      path: nonEmptyStringSchema,
      range: z.object({ from: nonNegativeIntegerSchema, to: nonNegativeIntegerSchema }).strict(),
      revision: positiveIntegerSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("object"),
      objectId: nonEmptyStringSchema,
      digest: digestSchema,
    })
    .strict(),
]);

const commentSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: recordIdSchema,
    version: positiveIntegerSchema,
    author: reviewerSchema,
    body: z
      .string()
      .min(1)
      .refine((body) => [...body].length <= COMMENT_BODY_LIMIT, `must be at most ${COMMENT_BODY_LIMIT} characters`),
    anchor: anchorSchema,
    replyTo: recordIdSchema.optional(),
    madeOnDigest: digestSchema,
    createdAt: timestampSchema,
    resolution: z.object({ by: reviewerSchema, at: timestampSchema }).strict().optional(),
  })
  .strict();

/**
 * A review version (review.schema.json root). Its stage and subject must agree: an escalation is for a shot, the
 * production-level stages are for the production, and a round of stills is a still-stage version for the production
 * (phase C3 L24). A still version without a round is for one shot.
 */
export const reviewVersionSchema = z
  .object({
    schemaVersion: z.literal(1),
    productionId: productionIdSchema,
    stage: humanStageSchema,
    subject: subjectSchema,
    version: positiveIntegerSchema,
    binding: bindingSchema,
    eligibleReviewersByRole: z.record(
      roleSchema,
      z.array(reviewerSchema).refine((reviewers) => new Set(reviewers.map(canonicalKey)).size === reviewers.length, "must be unique"),
    ),
    viewingDigests: z.array(digestSchema).refine((digests) => new Set(digests).size === digests.length, "must be unique"),
    workingDocumentsShown: z
      .array(artifactRefSchema)
      .refine((documents) => new Set(documents.map(canonicalKey)).size === documents.length, "must be unique"),
    policySnapshotVersion: positiveIntegerSchema,
    createdAt: timestampSchema,
    round: roundSchema.optional(),
    imported: z.literal(true).optional(),
  })
  .strict()
  .superRefine((version, ctx) => {
    const production = version.subject.kind === "production";
    if (version.round !== undefined) {
      if (version.stage !== "still") {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["stage"], message: "a round of shot stills is a still-stage version" });
      }
      if (!production) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["subject", "kind"], message: "a round's subject is the production (L24)" });
      }
    } else if (version.stage === "still" && production) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["subject", "kind"], message: "a still version without a round is for one shot" });
    }
    if (PRODUCTION_STAGES.includes(version.stage) && !production) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["subject", "kind"], message: "a production-level stage is bound to the production" });
    }
    if (version.stage === "escalation" && production) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["subject", "kind"], message: "an escalation version is for a shot" });
    }
  });

/** The named `$defs` the review fixtures target, keyed as `#/$defs/<name>`. */
export const studioReviewDefSchemas = {
  decision: decisionSchema,
  challenge: challengeSchema,
  comment: commentSchema,
  round: roundSchema,
  roundItem: roundItemSchema,
  outcome: outcomeSchema,
  vectorItem: vectorItemSchema,
} as const;

export type StudioReviewVersion = z.infer<typeof reviewVersionSchema>;
export type StudioReviewDecision = z.infer<typeof decisionSchema>;
export type StudioReviewChallenge = z.infer<typeof challengeSchema>;
export type StudioReviewComment = z.infer<typeof commentSchema>;
export type StudioReviewRound = z.infer<typeof roundSchema>;
export type StudioReviewOutcome = z.infer<typeof outcomeSchema>;

export function validateReviewVersion(value: unknown): StudioValidationResult<StudioReviewVersion> {
  return validateWithZod(reviewVersionSchema, value);
}

export function validateReviewDecision(value: unknown): StudioValidationResult<StudioReviewDecision> {
  return validateWithZod(decisionSchema, value);
}

export function validateReviewChallenge(value: unknown): StudioValidationResult<StudioReviewChallenge> {
  return validateWithZod(challengeSchema, value);
}

export function validateReviewComment(value: unknown): StudioValidationResult<StudioReviewComment> {
  return validateWithZod(commentSchema, value);
}

export function validateReviewRound(value: unknown): StudioValidationResult<StudioReviewRound> {
  return validateWithZod(roundSchema, value);
}

/** Validators for the named `$defs` entries, keyed as `#/$defs/<name>`, for the harness mirror. */
export const studioReviewDefValidators: Readonly<Record<string, (value: unknown) => StudioValidationResult<unknown>>> =
  Object.fromEntries(
    Object.entries(studioReviewDefSchemas).map(([name, schema]) => [`#/$defs/${name}`, (value: unknown) => validateWithZod(schema, value)] as const),
  );
