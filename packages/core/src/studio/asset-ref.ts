import { z } from "zod";
import { positiveIntegerSchema } from "./common.ts";

export const studioProjectIdSchema = z.string().regex(/^(?:own|p_[a-z2-7]{26}|[a-z][a-z0-9-]{0,63})$/);
export const studioAssetRefSchema = z.object({
  projectId: studioProjectIdSchema,
  type: z.enum(["cast", "canon", "references", "direction-book", "brand", "product", "ident", "series-state", "rights"]),
  key: z.string().min(1).refine((value) => [...value].length <= 500),
}).strict();
export const studioAssetVersionRefSchema = studioAssetRefSchema.extend({ version: positiveIntegerSchema }).strict();
export type StudioAssetRef = z.infer<typeof studioAssetRefSchema>;
export type StudioAssetVersionRef = z.infer<typeof studioAssetVersionRefSchema>;
