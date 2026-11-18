import { z } from "zod";
import { creativeStationSchema, dateSchema, digestSchema } from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

export const STUDIO_TOOL_SCHEMA_SHA256 = "b29659e19baa30c772d6856d64389ed09330702b390677d400f2ffece3e8f623";
const text = z.string().min(1);
const id = z.string().regex(/^[a-z][a-z0-9-]*$/);
export const studioToolExecutableSchema = z.string().regex(/^(?!(?:sh|bash|dash|zsh|ksh|csh|tcsh|fish|cmd|powershell|pwsh|env)$)[a-z0-9][a-z0-9._+-]*$/);
export const studioToolSourceSchema = z.object({ url: text, read: dateSchema, quote: text, record: text, digest: digestSchema }).strict();
export const studioToolArtifactSchema = z.object({ name: text, url: text, digest: digestSchema }).strict();
export const studioToolDependencySchema = z.object({ name: text, version: text, spdx: text, source: studioToolSourceSchema, versionSource: studioToolSourceSchema, artifacts: z.array(studioToolArtifactSchema) }).strict();
const licence = z.object({ spdx: text, words: text, source: studioToolSourceSchema }).strict();
const commercialUse = z.object({ value: z.enum(["allowed", "prohibited", "conditional"]), condition: text.nullable(), met: z.boolean().nullable(), source: text }).strict();
export const studioToolSchema = z.object({
  schemaVersion: z.literal(1), id, name: text, does: text, kind: z.enum(["installed", "built_in", "own"]),
  executables: z.array(studioToolExecutableSchema).refine((v) => new Set(v).size === v.length, "must be unique"),
  runsOn: z.array(z.enum(["studio", "inspection", "assembly", "render"])).min(1).refine((v) => new Set(v).size === v.length, "must be unique"), runsOnWords: text,
  version: text, versionWords: text, versionCheck: z.object({ argv: z.array(text).min(1), expect: text }).strict().nullable(),
  versionSource: studioToolSourceSchema.nullable(), artifacts: z.array(studioToolArtifactSchema), licence: licence.nullable(), commercialUse,
  dependencies: z.array(studioToolDependencySchema), usedFor: z.array(text), neverFor: z.array(text), howItRuns: text.nullable(),
  stages: z.array(creativeStationSchema).refine((v) => new Set(v).size === v.length, "must be unique"), sharedLibrary: z.boolean(),
}).strict().superRefine((tool, ctx) => {
  const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
  if (tool.kind === "installed" && tool.licence === null) issue(["licence"], "an installed tool needs a licence source");
  if (tool.kind === "installed" && tool.versionSource === null) issue(["versionSource"], "an installed tool needs a version source");
  const conditional = tool.commercialUse.value === "conditional";
  if (conditional !== (tool.commercialUse.condition !== null)) issue(["commercialUse", "condition"], "a condition exists exactly for conditional use");
  if (conditional !== (tool.commercialUse.met !== null)) issue(["commercialUse", "met"], "a decision exists exactly for conditional use");
});
export type StudioToolSource = z.infer<typeof studioToolSourceSchema>;
export type StudioToolArtifact = z.infer<typeof studioToolArtifactSchema>;
export type StudioToolDependency = z.infer<typeof studioToolDependencySchema>;
export type StudioTool = z.infer<typeof studioToolSchema>;
export function validateStudioTool(value: unknown): StudioValidationResult<StudioTool> { return validateWithZod(studioToolSchema, value); }
