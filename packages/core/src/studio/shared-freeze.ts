import { z } from "zod";
import { artifactIdSchema, artifactTypeSchema, digestSchema, positiveIntegerSchema, productionIdSchema, recordIdSchema, timestampSchema } from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

export const STUDIO_SHARED_FREEZE_SCHEMA_SHA256 = "8d9fed323593bc2ae1baffceb7f2bff9c8106e3abd6885460767c4b51619c079";

export const studioLayerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("client"), clientId: z.string().regex(/^(?:own|c_[a-z2-7]{26})$/) }).strict(),
  z.object({ kind: z.literal("series"), seriesId: z.string().regex(/^(?:s_[a-z2-7]{26}|[a-z][a-z0-9-]{0,63})$/) }).strict(),
]);
export type StudioLayer = z.infer<typeof studioLayerSchema>;

export const studioSharedFreezeSchema = z.object({
  schemaVersion: z.literal(1),
  productionId: productionIdSchema,
  decisionId: recordIdSchema,
  frozenAt: timestampSchema,
  layers: z.array(z.object({ layer: studioLayerSchema, artifactId: artifactIdSchema, type: artifactTypeSchema, revision: positiveIntegerSchema, digest: digestSchema }).strict()),
}).strict().superRefine((freeze, ctx) => {
  let previous: readonly [string, string, string] | null = null;
  freeze.layers.forEach((entry, index) => {
    const id = entry.layer.kind === "client" ? entry.layer.clientId : entry.layer.seriesId;
    const order = [entry.layer.kind, id, entry.artifactId] as const;
    if (previous !== null) {
      const comparison = previous[0] < order[0] ? -1 : previous[0] > order[0] ? 1 : previous[1] < order[1] ? -1 : previous[1] > order[1] ? 1 : previous[2] < order[2] ? -1 : previous[2] > order[2] ? 1 : 0;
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
