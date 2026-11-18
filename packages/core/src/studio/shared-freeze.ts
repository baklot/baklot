import { z } from "zod";
import { artifactIdSchema, artifactTypeSchema, digestSchema, positiveIntegerSchema, productionIdSchema, recordIdSchema, timestampSchema } from "./common.ts";
import { studioProjectIdSchema } from "./asset-ref.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

export const STUDIO_SHARED_FREEZE_SCHEMA_SHA256 = "320e6c6f400ae4ab1b100b60f17a985958b9ac1d7a1e7b3064117646abfe02ae";

export const studioLayerSchema = z.object({ kind: z.literal("project"), projectId: studioProjectIdSchema }).strict();
export type StudioLayer = z.infer<typeof studioLayerSchema>;

export const studioSharedFreezeSchema = z.object({
  schemaVersion: z.literal(1),
  productionId: productionIdSchema,
  decisionId: recordIdSchema,
  frozenAt: timestampSchema,
  layers: z.array(z.object({ layer: studioLayerSchema, artifactId: artifactIdSchema, type: artifactTypeSchema, revision: positiveIntegerSchema, digest: digestSchema }).strict()),
}).strict().superRefine((freeze, ctx) => {
  let previous: readonly [string, string] | null = null;
  freeze.layers.forEach((entry, index) => {
    const order = [entry.layer.projectId, entry.artifactId] as const;
    if (previous !== null) {
      const comparison = previous[0] < order[0] ? -1 : previous[0] > order[0] ? 1 : previous[1] < order[1] ? -1 : previous[1] > order[1] ? 1 : 0;
      if (comparison >= 0) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["layers", index, "artifactId"], message: "layer artifacts must be unique and sorted" });
    }
    if (entry.artifactId.split("/", 1)[0] !== entry.type) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["layers", index, "type"], message: "type must match artifact id" });
    previous = order;
  });
});
export type StudioSharedFreeze = z.infer<typeof studioSharedFreezeSchema>;
export function validateSharedFreeze(value: unknown): StudioValidationResult<StudioSharedFreeze> {
  return validateWithZod(studioSharedFreezeSchema, value);
}
