import { z } from "zod";
import {
  artifactIdSchema,
  artifactRefSchema,
  artifactTypeSchema,
  changeOriginSchema,
  digestSchema,
  nonEmptyStringSchema,
  positiveIntegerSchema,
  principalSchema,
  productionIdSchema,
  providerIdSchema,
  recordIdSchema,
  timestampSchema,
} from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

/** The sha256 of contracts/studio/revision.schema.json. The mirror agreement test checks this pin. */
export const STUDIO_REVISION_SCHEMA_SHA256 = "0ea84f0c5bf8a028ce2cdd5e99bc5462f3dfebbc9b23b342a68b4d6d2e8c698b";

const operationIdSchema = z.string().regex(/^operation-[a-f0-9]{64}$/);

const copySourceSchema = z.object({
  productionId: productionIdSchema,
  artifactId: artifactIdSchema,
  revision: positiveIntegerSchema,
  digest: digestSchema,
}).strict();

const generatorSchema = z
  .object({
    provider: providerIdSchema,
    model: nonEmptyStringSchema,
    parametersDigest: digestSchema,
    promptDigest: digestSchema,
    catalogRevision: digestSchema,
  })
  .strict();

const revisionFieldsSchema = z
  .object({
    artifactId: artifactIdSchema,
    type: artifactTypeSchema,
    revision: positiveIntegerSchema,
    digest: digestSchema,
    parentRevision: positiveIntegerSchema.nullable(),
    baseDigest: digestSchema.nullable(),
    schemaVersion: positiveIntegerSchema.nullable(),
    createdAt: timestampSchema,
    author: principalSchema,
    origin: changeOriginSchema,
    operationId: operationIdSchema.optional(),
    proposalId: recordIdSchema.optional(),
    generator: generatorSchema.optional(),
    inputDigest: digestSchema.optional(),
    inputs: z.array(artifactRefSchema).optional(),
    copiedFrom: copySourceSchema.optional(),
    summary: nonEmptyStringSchema,
  })
  .strict();

/**
 * One immutable revision of an artifact. The allOf rules of revision.schema.json are refinements here: the first revision
 * has no parent, every later revision has one, and each origin names what it requires and who may make it.
 */
export const studioRevisionSchema = revisionFieldsSchema.superRefine((revision, ctx) => {
  const author = revision.author.kind;
  const requireField = (field: keyof typeof revision, message: string): void => {
    if (revision[field] === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message });
  };
  const requirePerson = (message: string): void => {
    if (author !== "person") ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["author", "kind"], message });
  };

  if (revision.revision === 1) {
    if (revision.parentRevision !== null) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["parentRevision"], message: "must be null on revision 1" });
    if (revision.baseDigest !== null) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["baseDigest"], message: "must be null on revision 1" });
  } else {
    if (revision.parentRevision === null) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["parentRevision"], message: "must be set after revision 1" });
    if (revision.baseDigest === null) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["baseDigest"], message: "must be set after revision 1" });
  }

  const copySource = revision.copiedFrom;
  if (copySource !== undefined) {
    if (revision.origin !== "transform") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["origin"], message: "a copy source is recorded only on a transform" });
    } else if (!revision.inputs?.some((input) => input.artifactId === copySource.artifactId
      && input.revision === copySource.revision && input.digest === copySource.digest)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["copiedFrom"], message: "a copy source is one of the transform's inputs" });
    }
  }

  switch (revision.origin) {
    case "transform":
      requireField("inputs", "required on a transform");
      requireField("inputDigest", "required on a transform");
      if (author !== "system") ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["author", "kind"], message: "a transform's author is the system" });
      break;
    case "generation":
      requireField("operationId", "required on a generation");
      requireField("generator", "required on a generation");
      requireField("inputDigest", "required on a generation");
      if (author === "agent") ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["author", "kind"], message: "a generation is never requested by an agent" });
      break;
    case "change_request":
    case "agent_proposal":
      requireField("proposalId", "required on a change request or an agent proposal");
      requirePerson("a change request or agent proposal is accepted by a person");
      break;
    case "human_edit":
      requirePerson("a human edit's author is a person");
      break;
    default:
      break;
  }
});

/** The artifact's pointer document: its current revision and digest. It has its own revision counter. */
export const studioPointerSchema = z
  .object({
    schemaVersion: z.literal(1),
    artifactId: artifactIdSchema,
    type: artifactTypeSchema,
    revision: positiveIntegerSchema,
    digest: digestSchema,
  })
  .strict();

export type StudioRevision = z.infer<typeof studioRevisionSchema>;
export type StudioRevisionCopySource = z.infer<typeof copySourceSchema>;
export type StudioPointer = z.infer<typeof studioPointerSchema>;

export function validateStudioRevision(value: unknown): StudioValidationResult<StudioRevision> {
  return validateWithZod(studioRevisionSchema, value);
}

export function validateStudioPointer(value: unknown): StudioValidationResult<StudioPointer> {
  return validateWithZod(studioPointerSchema, value);
}

/** The schema's $defs entries that fixtures target, keyed as `#/$defs/<name>`. */
export const studioRevisionDefValidators: Readonly<Record<string, (value: unknown) => StudioValidationResult<unknown>>> = {
  "#/$defs/pointer": validateStudioPointer,
};
