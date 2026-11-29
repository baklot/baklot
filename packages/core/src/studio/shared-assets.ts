import { z } from "zod";
import { artifactTypeSchema, creativeStationSchema, nonEmptyStringSchema, type ArtifactType, type CreativeStation } from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

export const STUDIO_SHARED_ASSETS_SCHEMA_SHA256 = "a43d20bc2aa174595c34d05242e74aa8028265f85c8c13ff5d1011af8e03b250";

const kindSchema = z.enum(["characters-voices", "brand", "intros-idents", "looks-rules", "music", "products", "sources-rights"]);
const stagesSchema = z.array(creativeStationSchema).min(1).refine((items) => new Set(items).size === items.length, "stages must be unique");
const assetSchema = z.object({ kind: kindSchema, stages: stagesSchema }).strict();
const namedAssetSchema = z.object({ name: nonEmptyStringSchema, kind: kindSchema, stages: stagesSchema }).strict();
const typeSchema = z.object({
  layers: z.array(z.enum(["client", "brand", "franchise", "campaign", "series", "season", "other", "production"])).min(1).refine((items) => new Set(items).size === items.length, "layers must be unique"),
  merge: z.enum(["keyed_union", "one_layer"]),
  collection: z.string().regex(/^\/[A-Za-z][A-Za-z0-9_-]*$/).optional(),
  key: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]*$/).optional(),
  assets: z.enum(["entry", "domain", "whole"]),
  name: nonEmptyStringSchema.optional(),
  craft: nonEmptyStringSchema.optional(),
  kind: kindSchema.optional(),
  stages: stagesSchema.optional(),
  domains: z.record(z.string(), namedAssetSchema).refine((domains) => Object.keys(domains).length > 0, "domains cannot be empty").optional(),
}).strict().superRefine((item, ctx) => {
  if (item.merge === "keyed_union") {
    if (item.collection === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["collection"], message: "keyed unions need a collection" });
    if (item.key === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["key"], message: "keyed unions need a key" });
  } else if (item.collection !== undefined || item.key !== undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["merge"], message: "one-layer types have no collection or key" });
  }
  if (item.assets === "domain") {
    if (item.domains === undefined || item.kind !== undefined || item.stages !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["domains"], message: "domain assets need domains instead of a kind and stages" });
  } else if (item.domains !== undefined || item.kind === undefined || item.stages === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["assets"], message: "entry and whole assets need a kind and stages, not domains" });
  }
});

export const sharedAssetsSchema = z.object({
  schemaVersion: z.literal(1),
  kinds: z.array(z.object({ id: kindSchema, label: nonEmptyStringSchema }).strict()).min(1),
  types: z.record(z.string(), typeSchema),
  intro: namedAssetSchema,
  rights: assetSchema,
}).strict().superRefine((registry, ctx) => {
  const kinds = new Set<string>();
  registry.kinds.forEach((kind, index) => {
    if (kinds.has(kind.id)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["kinds", index, "id"], message: "kind ids must be unique" });
    kinds.add(kind.id);
  });
  const checkKind = (kind: string | undefined, path: (string | number)[]) => {
    if (kind !== undefined && !kinds.has(kind)) ctx.addIssue({ code: z.ZodIssueCode.custom, path, message: "kind must be listed" });
  };
  checkKind(registry.intro.kind, ["intro", "kind"]);
  checkKind(registry.rights.kind, ["rights", "kind"]);
  for (const [type, item] of Object.entries(registry.types)) {
    if (!artifactTypeSchema.safeParse(type).success) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["types", type], message: "unknown artifact type" });
    if (item.assets === "whole" && item.name === undefined && type !== "product" && type !== "ident") ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["types", type, "name"], message: "this whole asset needs a name" });
    checkKind(item.kind, ["types", type, "kind"]);
    for (const [domain, asset] of Object.entries(item.domains ?? {})) checkKind(asset.kind, ["types", type, "domains", domain, "kind"]);
  }
});

export type StudioSharedAssets = z.infer<typeof sharedAssetsSchema>;
export type StudioSharedAssetType = "cast" | "canon" | "references" | "direction-book" | "brand" | "product" | "ident";
export interface StudioSharedAssetDefinition {
  readonly layers: readonly ("client" | "brand" | "franchise" | "campaign" | "series" | "season" | "other" | "production")[];
  readonly merge: "keyed_union" | "one_layer";
  readonly collection?: string;
  readonly key?: string;
  readonly assets: "entry" | "domain" | "whole";
  readonly name?: string;
  readonly craft?: string;
  readonly kind?: z.infer<typeof kindSchema>;
  readonly stages?: readonly CreativeStation[];
  readonly domains?: Readonly<Record<string, { readonly name: string; readonly kind: z.infer<typeof kindSchema>; readonly stages: readonly CreativeStation[] }>>;
}

/** Runtime registry; its equality with the contract data is checked by the contract test. */
export const STUDIO_SHARED_ASSETS = {
  schemaVersion: 1,
  kinds: [
    { id: "characters-voices", label: "Characters & voices" }, { id: "brand", label: "Brand" },
    { id: "intros-idents", label: "Intros & idents" }, { id: "looks-rules", label: "Looks & rules" },
    { id: "music", label: "Music" }, { id: "products", label: "Products" }, { id: "sources-rights", label: "Sources & rights" },
  ],
  types: {
    cast: { layers: ["client", "brand", "franchise", "campaign", "series", "season", "other", "production"], merge: "keyed_union", collection: "/members", key: "id", assets: "entry", kind: "characters-voices", stages: ["people", "voice"] },
    canon: { layers: ["client", "brand", "franchise", "campaign", "series", "season", "other", "production"], merge: "keyed_union", collection: "/entries", key: "key", assets: "domain", domains: {
      rule: { name: "Creative rules", kind: "looks-rules", stages: ["constitution"] },
      style: { name: "Recurring motifs", kind: "looks-rules", stages: ["storyboard"] },
      environment: { name: "Places", kind: "looks-rules", stages: ["constitution", "storyboard"] },
      prop: { name: "Things", kind: "looks-rules", stages: ["constitution", "storyboard"] },
      character: { name: "Characters", kind: "looks-rules", stages: ["constitution", "people"] },
      music: { name: "Music theme", kind: "music", stages: ["score"] },
    } },
    references: { layers: ["brand", "franchise", "campaign", "series", "season", "other", "production"], merge: "keyed_union", collection: "/entries", key: "id", assets: "whole", name: "Sources", kind: "sources-rights", stages: ["references", "claims"] },
    "direction-book": { layers: ["client", "brand", "franchise", "campaign", "series", "season", "other", "production"], merge: "one_layer", assets: "whole", name: "Look", craft: "Also called the direction book", kind: "looks-rules", stages: ["direction-book", "storyboard"] },
    brand: { layers: ["client", "brand"], merge: "one_layer", assets: "whole", name: "Brand", kind: "brand", stages: ["sources", "takes", "picture", "master-spec"] },
    product: { layers: ["client", "brand", "campaign", "production"], merge: "one_layer", assets: "whole", kind: "products", stages: ["people", "sources", "takes"] },
    ident: { layers: ["client", "brand", "campaign"], merge: "one_layer", assets: "whole", kind: "intros-idents", stages: ["cut", "titles-captions"] },
  },
  intro: { name: "Intro", kind: "intros-idents", stages: ["series-memory", "cut"] },
  rights: { kind: "sources-rights", stages: ["sources", "voice", "score", "people"] },
} as const satisfies { readonly types: Readonly<Record<StudioSharedAssetType, StudioSharedAssetDefinition>> } & Record<string, unknown>;

export function sharedAssetDefinitionOf(type: ArtifactType): StudioSharedAssetDefinition | undefined {
  const types: Readonly<Partial<Record<ArtifactType, StudioSharedAssetDefinition>>> = STUDIO_SHARED_ASSETS.types;
  return Object.hasOwn(types, type) ? types[type] : undefined;
}

export function validateSharedAssets(value: unknown): StudioValidationResult<StudioSharedAssets> {
  return validateWithZod(sharedAssetsSchema, value);
}
