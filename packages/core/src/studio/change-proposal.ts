import { z } from "zod";
import {
  artifactIdSchema,
  digestSchema,
  localIdSchema,
  nonEmptyStringSchema,
  nonNegativeIntegerSchema,
  operationClassSchema,
  positiveIntegerSchema,
  principalSchema,
  productionIdSchema,
  providerIdSchema,
  recordIdSchema,
  refusalCodeSchema,
  timestampSchema,
} from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

/** The sha256 of contracts/studio/change-proposal.schema.json. The mirror agreement test checks this pin. */
export const CHANGE_PROPOSAL_SCHEMA_SHA256 = "7994bf8b982dea42912fbdd6be79dc5222e2bdef2681125e68b941b5dba0dacb";

/** The JSON Pointer grammar of the schema's `path` and `from` fields (RFC 6901). */
const POINTER_PATTERN = /^(\/([^\/~]|~[01])*)*$/;
const pointerSchema = z.string().regex(POINTER_PATTERN);

/** One edit to a field path inside the target (06 section 2.3). `move` carries the pointer it moves from. */
export const changeOperationSchema = z
  .object({
    op: z.enum(["set", "insert", "remove", "move", "replace_text"]),
    path: pointerSchema,
    from: pointerSchema.optional(),
    before: z.unknown().optional(),
    value: z.unknown().optional(),
  })
  .strict()
  .superRefine((operation, ctx) => {
    if (operation.op === "move" && operation.from === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["from"], message: "required when op is move" });
    }
  });

const targetSchema = z
  .object({
    artifactId: artifactIdSchema,
    baseRevision: positiveIntegerSchema,
    baseDigest: digestSchema,
  })
  .strict();

const generationSchema = z
  .object({
    operationClass: operationClassSchema,
    unit: nonEmptyStringSchema,
    steeringNote: nonEmptyStringSchema,
  })
  .strict();

const readingSchema = z
  .object({
    id: localIdSchema,
    summary: nonEmptyStringSchema,
    operations: z.array(changeOperationSchema),
  })
  .strict();

const clarificationSchema = z
  .object({
    question: nonEmptyStringSchema,
    readings: z.array(readingSchema),
  })
  .strict();

const refusalSchema = z
  .object({
    code: refusalCodeSchema,
    detail: nonEmptyStringSchema,
    pointer: nonEmptyStringSchema.optional(),
  })
  .strict();

/**
 * Who interpreted the request. A hosted interpreter names its provider, model and parameters digest; a connected agent
 * names its client id. The schema states these as conditional requirements, and so does this mirror.
 */
const interpreterSchema = z
  .object({
    kind: z.enum(["hosted", "connected_agent"]),
    provider: providerIdSchema.optional(),
    model: nonEmptyStringSchema.optional(),
    parametersDigest: digestSchema.optional(),
    promptDigest: digestSchema,
    contextDigest: digestSchema,
    clientId: nonEmptyStringSchema.optional(),
  })
  .strict()
  .superRefine((interpreter, ctx) => {
    if (interpreter.kind === "hosted") {
      for (const key of ["provider", "model", "parametersDigest"] as const) {
        if (interpreter[key] === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: "required when the interpreter is hosted" });
      }
    }
    if (interpreter.kind === "connected_agent" && interpreter.clientId === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["clientId"], message: "required when the interpreter is a connected agent" });
    }
  });

/** A typed proposal from an interpreter. Its status decides which of clarification, refusal and generation it carries. */
export const changeProposalSchema = z
  .object({
    schemaVersion: z.literal(1),
    proposalId: recordIdSchema,
    requestId: recordIdSchema,
    target: targetSchema,
    status: z.enum(["proposed", "needs_clarification", "refused", "expired"]),
    operations: z.array(changeOperationSchema),
    generation: generationSchema.optional(),
    expectedEffects: z.array(nonEmptyStringSchema),
    clarification: clarificationSchema.optional(),
    refusal: refusalSchema.optional(),
    confidence: z.enum(["low", "medium", "high"]),
    interpreter: interpreterSchema,
  })
  .strict()
  .superRefine((proposal, ctx) => {
    if (proposal.status === "refused" && proposal.refusal === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["refusal"], message: "required when status is refused" });
    }
    if (proposal.status === "needs_clarification" && proposal.clarification === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["clarification"], message: "required when status is needs_clarification" });
    }
    if (proposal.generation !== undefined && proposal.operations.length > 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["operations"], message: "a generation request excludes operations" });
    }
  });

/** The selection a request narrows its target with (06 section 2.1). Each form is tagged by its kind. */
const selectionSchema = z.union([
  z.object({ kind: z.literal("field"), path: pointerSchema }).strict(),
  z.object({ kind: z.literal("lines"), fromLineId: localIdSchema, toLineId: localIdSchema }).strict(),
  z
    .object({
      kind: z.literal("shots"),
      shotIds: z
        .array(localIdSchema)
        .min(1)
        .refine((ids) => new Set(ids).size === ids.length, "must be unique"),
    })
    .strict(),
  z.object({ kind: z.literal("frames"), from: nonNegativeIntegerSchema, to: nonNegativeIntegerSchema }).strict(),
  z.object({ kind: z.literal("time"), fromMs: nonNegativeIntegerSchema, toMs: nonNegativeIntegerSchema }).strict(),
]);

/** A person's change request. The author is a person, never an agent's session. */
export const changeRequestSchema = z
  .object({
    schemaVersion: z.literal(1),
    requestId: recordIdSchema,
    productionId: productionIdSchema,
    target: targetSchema,
    selection: selectionSchema.optional(),
    text: nonEmptyStringSchema,
    author: principalSchema.refine((principal) => principal.kind === "person", "the author is a person"),
    createdAt: timestampSchema,
  })
  .strict();

export type ChangeOperation = z.infer<typeof changeOperationSchema>;
export type ChangeProposal = z.infer<typeof changeProposalSchema>;
export type ChangeRequest = z.infer<typeof changeRequestSchema>;
/** The refusal a proposal or a validation carries: its code, the server's reason and an optional pointer. */
export type ChangeRefusal = NonNullable<ChangeProposal["refusal"]>;

export function validateChangeProposal(value: unknown): StudioValidationResult<ChangeProposal> {
  return validateWithZod(changeProposalSchema, value);
}

export function validateChangeRequest(value: unknown): StudioValidationResult<ChangeRequest> {
  return validateWithZod(changeRequestSchema, value);
}
