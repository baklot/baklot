import { z } from "zod";
import { studioProjectIdSchema } from "./asset-ref.ts";
import { principalSchema, productionIdSchema, timestampSchema } from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

export const STUDIO_PROJECTS_SCHEMA_SHA256 = "27b84a661606bad99a18210e7cc2aaa77ff93d6e41861d630ad1aaf51a700774";
export const STUDIO_OWN_PROJECT_ID = "own";
export const STUDIO_PROJECT_MAX_DEPTH = 8;
export const STUDIO_PROJECT_MAX_COUNT = 700;
export const STUDIO_PLACEMENT_MAX_COUNT = 2000;

export const studioProjectKindSchema = z.enum(["client", "brand", "franchise", "campaign", "series", "season", "other"]);
export type StudioProjectKind = z.infer<typeof studioProjectKindSchema>;

const boundedText = (max: number) => z.string().min(1).regex(/\S/).refine((value) => [...value].length <= max);
const projectSchema = z.object({
  projectId: studioProjectIdSchema,
  kind: studioProjectKindSchema,
  title: boundedText(120),
  label: boundedText(40).nullable(),
  parentId: studioProjectIdSchema.nullable(),
  plannedEpisodes: z.number().int().min(1).max(999).nullable(),
  createdAt: timestampSchema,
  createdBy: principalSchema,
  podcast: z.literal(true).optional(),
}).strict().superRefine((project, ctx) => {
  if (project.projectId === STUDIO_OWN_PROJECT_ID) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["projectId"], message: "The own client is implicit" });
  else if (project.kind !== "series" && !/^p_[a-z2-7]{26}$/.test(project.projectId)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["projectId"], message: "Only a series may use a legacy slug" });
  if (!studioProjectKindAllows(project.parentId === null ? null : "client", project.kind)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["parentId"], message: "Clients are roots; every other project has a parent" });
  if ((project.kind === "other") !== (project.label !== null)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["label"], message: "Only another kind of group has a label" });
  if (project.kind !== "series" && project.plannedEpisodes !== null) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["plannedEpisodes"], message: "Only a series has planned episodes" });
  if (project.podcast !== undefined && project.kind !== "series") ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["podcast"], message: "Only a series is a podcast" });
});

const placementSchema = z.object({
  productionId: productionIdSchema,
  projectId: studioProjectIdSchema,
  placedAt: timestampSchema,
  placedBy: principalSchema,
}).strict();

export const studioProjectsSchema = z.object({
  schemaVersion: z.literal(1),
  projects: z.array(projectSchema).max(STUDIO_PROJECT_MAX_COUNT),
  placements: z.array(placementSchema).max(STUDIO_PLACEMENT_MAX_COUNT),
}).strict().superRefine((doc, ctx) => {
  const byId = new Map<string, (typeof doc.projects)[number]>();
  const titlesByParent = new Map<string | null, Set<string>>([[null, new Set(["your own work"])]]);
  for (const [index, project] of doc.projects.entries()) {
    if (byId.has(project.projectId)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["projects", index, "projectId"], message: "Project ids must be unique" });
    else byId.set(project.projectId, project);
    const titles = titlesByParent.get(project.parentId) ?? new Set<string>();
    if (titles.has(project.title.toLowerCase())) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["projects", index, "title"], message: "Sibling titles must be unique ignoring case" });
    titles.add(project.title.toLowerCase());
    titlesByParent.set(project.parentId, titles);
  }
  for (const [index, project] of doc.projects.entries()) {
    if (project.parentId !== null && project.parentId !== STUDIO_OWN_PROJECT_ID && !byId.has(project.parentId)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["projects", index, "parentId"], message: "Parent must be in this account" });
      continue;
    }
    const seen = new Set<string>();
    let current: (typeof doc.projects)[number] | undefined = project;
    let depth = 0;
    while (current !== undefined) {
      if (seen.has(current.projectId)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["projects", index, "parentId"], message: "Projects cannot form a cycle" });
        break;
      }
      seen.add(current.projectId);
      depth++;
      if (current.parentId === STUDIO_OWN_PROJECT_ID) { depth++; break; }
      if (current.parentId === null) break;
      current = byId.get(current.parentId);
    }
    if (depth > STUDIO_PROJECT_MAX_DEPTH) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["projects", index, "parentId"], message: "Projects go at most eight levels deep" });
  }
  const productionIds = new Set<string>();
  for (const [index, placement] of doc.placements.entries()) {
    if (productionIds.has(placement.productionId)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["placements", index, "productionId"], message: "Productions are placed once" });
    if (index > 0 && doc.placements[index - 1]!.productionId > placement.productionId) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["placements", index, "productionId"], message: "Placements must be sorted by production id" });
    if (placement.projectId !== STUDIO_OWN_PROJECT_ID && !byId.has(placement.projectId)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["placements", index, "projectId"], message: "Placement project must be in this account" });
    productionIds.add(placement.productionId);
  }
});

export type StudioProjects = z.infer<typeof studioProjectsSchema>;
export type StudioProject = StudioProjects["projects"][number];
export type StudioProjectNode = StudioProject | {
  projectId: typeof STUDIO_OWN_PROJECT_ID;
  kind: "client";
  title: "Your own work";
  label: null;
  parentId: null;
  plannedEpisodes: null;
  createdAt: null;
  createdBy: null;
};

const ownProject: StudioProjectNode = {
  projectId: STUDIO_OWN_PROJECT_ID, kind: "client", title: "Your own work", label: null,
  parentId: null, plannedEpisodes: null, createdAt: null, createdBy: null,
};

export function validateStudioProjects(value: unknown): StudioValidationResult<StudioProjects> {
  return validateWithZod(studioProjectsSchema, value);
}

/** Returns the client first and the requested project last. */
export function studioProjectChain(doc: StudioProjects, id: string): StudioProjectNode[] {
  const byId = new Map(doc.projects.map((project) => [project.projectId, project]));
  const chain: StudioProjectNode[] = [];
  const seen = new Set<string>();
  let current: string | null = id;
  while (current !== null) {
    if (seen.has(current)) throw new Error("Project chain contains a cycle");
    seen.add(current);
    const project: StudioProjectNode | undefined = current === STUDIO_OWN_PROJECT_ID ? ownProject : byId.get(current);
    if (!project) throw new Error(`Unknown project: ${current}`);
    chain.push(project);
    current = project.parentId;
  }
  return chain.reverse();
}

/** Returns the requested project and all descendants in parent-before-child order. */
export function studioProjectSubtree(doc: StudioProjects, id: string): StudioProjectNode[] {
  const root = studioProjectChain(doc, id).at(-1)!;
  const children = new Map<string, StudioProject[]>();
  for (const project of doc.projects) {
    if (project.parentId === null) continue;
    const siblings = children.get(project.parentId) ?? [];
    siblings.push(project);
    children.set(project.parentId, siblings);
  }
  const result: StudioProjectNode[] = [];
  const visit = (project: StudioProjectNode): void => {
    result.push(project);
    for (const child of children.get(project.projectId) ?? []) visit(child);
  };
  visit(root);
  return result;
}

export function studioProjectClient(doc: StudioProjects, id: string): StudioProjectNode {
  return studioProjectChain(doc, id)[0]!;
}

export function studioProjectKindAllows(parentKind: StudioProjectKind | null, kind: StudioProjectKind): boolean {
  return (parentKind === null) === (kind === "client");
}

/** Form rules follow the closest series or campaign, not the general inheritance chain. */
export function studioPlacementFormAllowed(form: "film" | "episodic" | "commercial" | "podcast", continuity: "series" | "campaign" | null): string | null {
  if (form === "episodic" && continuity !== "series") return "An episode belongs to a series. Choose one, or start a new series.";
  if (form === "podcast" && continuity !== "series") return "A podcast episode belongs to a series. Choose one, or start a new series.";
  if (form === "commercial" && continuity === "series") return "A commercial sits on its own or in a campaign.";
  if (form === "film" && continuity === "campaign") return "A film sits on its own or in a series.";
  return null;
}
