import { z } from "zod";
import { digestSchema, opaqueAccountIdSchema, timestampSchema } from "./common.ts";
import { studioAssetRefSchema } from "./asset-ref.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

export const STUDIO_SHARED_REQUEST_SCHEMA_SHA256 = "66efc022996eab79a9b06a2b8d2004feeaf59fc76aa4631bccc40f3985f04648";
/** The kinds a shared asset is made as (contracts/studio/shared-assets.json `kinds`). */
export const STUDIO_SHARED_ASSET_KINDS = ["characters-voices", "brand", "intros-idents", "looks-rules", "music", "products", "sources-rights"] as const;
export type StudioSharedAssetKind = (typeof STUDIO_SHARED_ASSET_KINDS)[number];
const text = (max: number) => z.string().min(1).refine((value) => [...value].length <= max);
/** What a person asked the studio to make: the asset's place, its kind, a name, words and the client's files, kept at `<layer root>/sharedRequests/<requestId>`. */
export const sharedRequestSchema = z.object({
  schemaVersion: z.literal(1),
  requestId: z.string().regex(/^req_[a-f0-9]{32}$/),
  asset: studioAssetRefSchema,
  kind: z.enum(STUDIO_SHARED_ASSET_KINDS),
  name: text(120),
  words: text(2000).nullable(),
  files: z.array(z.object({ name: text(200), digest: digestSchema, mediaType: text(100), bytes: z.number().int().min(1) }).strict()).max(20),
  createdAt: timestampSchema,
  createdBy: z.object({ kind: z.literal("person"), accountId: opaqueAccountIdSchema }).strict(),
}).strict();
export type SharedRequest = z.infer<typeof sharedRequestSchema>;
export function validateSharedRequest(value: unknown): StudioValidationResult<SharedRequest> { return validateWithZod(sharedRequestSchema, value); }
