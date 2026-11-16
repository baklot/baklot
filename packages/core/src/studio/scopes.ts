import { z } from "zod";
import { principalSchema, productionIdSchema, timestampSchema } from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

export const STUDIO_SCOPES_SCHEMA_SHA256 = "9a55fba0110b6534845cf8234594cf14a9d04c53b5f8062c401022d2f4d43649";
export const STUDIO_OWN_CLIENT_ID = "own";

const clientIdSchema = z.string().regex(/^c_[a-z2-7]{26}$/);
const scopeClientIdSchema = z.union([z.literal(STUDIO_OWN_CLIENT_ID), clientIdSchema]);
const seriesIdSchema = z.string().regex(/^(?:s_[a-z2-7]{26}|[a-z][a-z0-9-]{0,63})$/);
const clientSchema = z.object({
  clientId: clientIdSchema,
  name: z.string().min(1).regex(/^\S(?:[\s\S]*\S)?(?![\s\S])/).refine((value) => [...value].length <= 120),
  createdAt: timestampSchema,
  createdBy: principalSchema,
}).strict();
const seriesSchema = z.object({
  seriesId: seriesIdSchema,
  kind: z.enum(["series", "campaign"]),
  clientId: scopeClientIdSchema,
  title: z.string().min(1).refine((value) => [...value].length <= 120),
  plannedEpisodes: z.number().int().min(1).max(999).nullable(),
  createdAt: timestampSchema,
  createdBy: principalSchema,
}).strict().superRefine((series, ctx) => {
  if (series.kind === "campaign" && series.plannedEpisodes !== null) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["plannedEpisodes"], message: "A campaign has no planned episode count" });
  }
});
const placementSchema = z.object({
  productionId: productionIdSchema,
  clientId: scopeClientIdSchema,
  seriesId: z.string().nullable(),
  placedAt: timestampSchema,
  placedBy: principalSchema,
}).strict();

export const studioScopesSchema = z.object({
  schemaVersion: z.literal(1),
  clients: z.array(clientSchema).max(200),
  series: z.array(seriesSchema).max(500),
  placements: z.array(placementSchema).max(2000),
}).strict().superRefine((scopes, ctx) => {
  const clientIds = new Set<string>();
  const clientNames = new Set<string>();
  for (const [index, client] of scopes.clients.entries()) {
    if (clientIds.has(client.clientId)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["clients", index, "clientId"], message: "Client ids must be unique" });
    if (clientNames.has(client.name.toLowerCase())) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["clients", index, "name"], message: "Client names must be unique ignoring case" });
    clientIds.add(client.clientId);
    clientNames.add(client.name.toLowerCase());
  }
  const seriesById = new Map<string, (typeof scopes.series)[number]>();
  const titlesByClient = new Map<string, Set<string>>();
  for (const [index, series] of scopes.series.entries()) {
    if (seriesById.has(series.seriesId)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["series", index, "seriesId"], message: "Series ids must be unique" });
    if (series.clientId !== STUDIO_OWN_CLIENT_ID && !clientIds.has(series.clientId)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["series", index, "clientId"], message: "Client must be listed" });
    const titles = titlesByClient.get(series.clientId) ?? new Set<string>();
    if (titles.has(series.title.toLowerCase())) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["series", index, "title"], message: "Titles must be unique within a client ignoring case" });
    titles.add(series.title.toLowerCase());
    titlesByClient.set(series.clientId, titles);
    seriesById.set(series.seriesId, series);
  }
  const productionIds = new Set<string>();
  for (const [index, placement] of scopes.placements.entries()) {
    if (productionIds.has(placement.productionId)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["placements", index, "productionId"], message: "Production ids must be unique" });
    if (index > 0 && scopes.placements[index - 1]!.productionId > placement.productionId) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["placements", index, "productionId"], message: "Placements must be sorted by production id" });
    if (placement.clientId !== STUDIO_OWN_CLIENT_ID && !clientIds.has(placement.clientId)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["placements", index, "clientId"], message: "Client must be listed" });
    if (placement.seriesId !== null && seriesById.get(placement.seriesId)?.clientId !== placement.clientId) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["placements", index, "seriesId"], message: "Series must be listed under the placement's client" });
    productionIds.add(placement.productionId);
  }
});

export type StudioScopes = z.infer<typeof studioScopesSchema>;
export function validateStudioScopes(value: unknown): StudioValidationResult<StudioScopes> {
  return validateWithZod(studioScopesSchema, value);
}
