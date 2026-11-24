import { createHash } from "node:crypto";
import type { Principal } from "../../../../core/src/studio/common.ts";
import {
 STUDIO_OWN_PROJECT_ID, STUDIO_PROJECT_MAX_COUNT, STUDIO_PROJECT_MAX_DEPTH, STUDIO_PLACEMENT_MAX_COUNT,
 studioProjectChain, studioProjectClient, studioProjectKindAllows, studioProjectSubtree, studioPlacementFormAllowed,
 validateStudioProjects, type StudioProject, type StudioProjectKind, type StudioProjectNode, type StudioProjects,
} from "../../../../core/src/studio/projects.ts";
import { encodeFirestoreDocument, FirestoreDocumentBudgetExceeded } from "../firestore-codec.ts";
import { hostedAccountKey, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { StateValueIntegrityError } from "../state-values.ts";
import { iso, nowOf, type StudioAddress, type StudioClockOptions } from "./controller-core.ts";
import type { StudioPerson, StudioRuntime } from "./contract.ts";

export { STUDIO_OWN_PROJECT_ID } from "../../../../core/src/studio/projects.ts";
export type StudioPlacementEntry = StudioProjects["placements"][number];
export type StudioContinuity = "series" | "campaign" | null;
export type StudioProductionForm = "film" | "episodic" | "commercial" | "podcast";
export type StudioPlacementChoice = {
 readonly client: { readonly projectId: string } | { readonly newClient: { readonly title: string } };
 readonly part: null | { readonly projectId: string } | { readonly newProject: { readonly parent: "client" | { readonly projectId: string }; readonly kind: StudioProjectKind; readonly title: string; readonly label?: string; readonly plannedEpisodes?: number } };
};
export interface StudioPlacementView extends StudioPlacementEntry {
 readonly chain: readonly StudioProjectNode[];
 readonly continuity: StudioContinuity;
 readonly seriesId: string | null;
}
export interface StudioProjectChoices {
 readonly clients: readonly { readonly projectId: string; readonly title: string }[];
 readonly projects: readonly { readonly projectId: string; readonly clientId: string; readonly parentId: string | null; readonly depth: number; readonly kind: StudioProjectKind; readonly kindWord: string; readonly title: string; readonly forms: readonly StudioProductionForm[]; readonly childKinds: readonly StudioProjectKind[]; readonly continuity: StudioContinuity; readonly seriesId: string | null }[];
 readonly rootChildKinds: readonly StudioProjectKind[];
}
export type StudioProjectRefusalCode = "invalid_choice" | "name_empty" | "name_too_long" | "title_taken" | "unknown_project" | "kind_not_allowed" | "too_deep" | "too_many" | "form_not_allowed" | "already_placed" | "conflict";
export class StudioProjectRefused extends Error {
 constructor(readonly code: StudioProjectRefusalCode, message: string) { super(message); this.name = "StudioProjectRefused"; }
}
export class StudioProjectUnplaced extends Error {
 constructor() { super("This production has no placement."); this.name = "StudioProjectUnplaced"; }
}

const kinds: readonly StudioProjectKind[] = ["client", "brand", "franchise", "campaign", "series", "season", "other"];
const childKinds = kinds.filter((kind) => kind !== "client");
const forms: readonly StudioProductionForm[] = ["film", "episodic", "commercial", "podcast"];
const emptyProjects = (): StudioProjects => ({ schemaVersion: 1, projects: [], placements: [] });
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const keysOnly = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).every((key) => keys.includes(key));
const invalid = (): never => { throw new StudioProjectRefused("invalid_choice", "Choose a client and where the production belongs."); };

export function studioProjectsPath(accountId: string): string { return `hostedAccounts/${hostedAccountKey(accountId)}/studioProjects/index`; }
/** The old path is read only to refuse migration from an unknown earlier build. */
export function legacyStudioScopesPath(accountId: string): string { return `hostedAccounts/${hostedAccountKey(accountId)}/studioScopes/index`; }
export function checkedStudioProjects(value: unknown): StudioProjects {
 const result = validateStudioProjects(value);
 if (!result.valid) throw new StateValueIntegrityError(`invalid studio projects: ${JSON.stringify(result.failures)}`);
 return result.value;
}
function fit(projects: StudioProjects): void {
 try { encodeFirestoreDocument(projects); }
 catch (error) {
  if (error instanceof FirestoreDocumentBudgetExceeded) throw new StudioProjectRefused("too_many", "This studio holds as many projects and productions as it can.");
  throw error;
 }
}
export async function readStudioProjects(reader: Pick<StateTransaction, "get">, accountId: string): Promise<StudioProjects> {
 const raw = await reader.get<unknown>(studioProjectsPath(accountId));
 return raw === null ? emptyProjects() : checkedStudioProjects(raw);
}
export function studioPlacementOf(projects: StudioProjects, productionId: string): StudioPlacementEntry | null {
 return projects.placements.find((entry) => entry.productionId === productionId) ?? null;
}
export function studioProjectUsers(projects: StudioProjects, projectId: string): readonly StudioPlacementEntry[] {
 const descendants = new Set(studioProjectSubtree(projects, projectId).map((node) => node.projectId));
 return projects.placements.filter((entry) => descendants.has(entry.projectId));
}
export function studioNearestContinuity(chain: readonly StudioProjectNode[]): StudioProjectNode | null {
 for (let index = chain.length - 1; index >= 0; index--) {
  const node = chain[index]!;
  if (node.kind === "series" || node.kind === "campaign") return node;
 }
 return null;
}
/** Series continuity is independent of a nearer campaign's form rules. */
export function studioNearestSeries(chain: readonly StudioProjectNode[]): StudioProjectNode | null {
 for (let index = chain.length - 1; index >= 0; index--) if (chain[index]!.kind === "series") return chain[index]!;
 return null;
}
export async function readStudioPlacement(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<StudioPlacementView | null> {
 const projects = await readStudioProjects(reader, address.accountId);
 const placement = studioPlacementOf(projects, address.productionId);
 if (placement === null) return null;
 const chain = studioProjectChain(projects, placement.projectId);
 const nearest = studioNearestContinuity(chain);
 return { ...placement, chain, continuity: nearest === null ? null : nearest.kind as "series" | "campaign", seriesId: studioNearestSeries(chain)?.projectId ?? null };
}
function kindWord(project: StudioProjectNode, parent: StudioProjectNode | undefined): string {
 if (project.kind === "other") return project.label!;
 if (project.kind === "franchise" && parent?.kind === "franchise") return "Sub-franchise";
 if (project.kind === "series" && project.podcast === true) return "Podcast series";
 return project.kind.charAt(0).toUpperCase() + project.kind.slice(1);
}
export function readStudioProjectChoices(projects: StudioProjects): StudioProjectChoices {
 const roots = [STUDIO_OWN_PROJECT_ID, ...projects.projects.filter((project) => project.parentId === null).map((project) => project.projectId).sort((a, b) => {
  const left = projects.projects.find((project) => project.projectId === a)!;
  const right = projects.projects.find((project) => project.projectId === b)!;
  return left.title.localeCompare(right.title) || a.localeCompare(b);
 })];
 const result: StudioProjectChoices["projects"][number][] = [];
 const visit = (projectId: string): void => {
  const chain = studioProjectChain(projects, projectId), project = chain[chain.length - 1]!;
  const nearest = studioNearestContinuity(chain);
  const continuity: StudioContinuity = nearest === null ? null : nearest.kind as "series" | "campaign";
  result.push({ projectId, clientId: chain[0]!.projectId, parentId: project.parentId, depth: chain.length, kind: project.kind, kindWord: kindWord(project, chain.at(-2)), title: project.title, forms: forms.filter((form) => studioPlacementFormAllowed(form, continuity) === null), childKinds: chain.length < STUDIO_PROJECT_MAX_DEPTH ? childKinds : [], continuity, seriesId: studioNearestSeries(chain)?.projectId ?? null });
  const children = projects.projects.filter((candidate) => candidate.parentId === projectId).sort((a, b) => a.title.localeCompare(b.title) || a.projectId.localeCompare(b.projectId));
  for (const child of children) visit(child.projectId);
 };
 for (const root of roots) visit(root);
 return { clients: roots.map((projectId) => ({ projectId, title: studioProjectChain(projects, projectId)[0]!.title })), projects: result, rootChildKinds: childKinds };
}

export function parseStudioPlacementChoice(value: unknown): StudioPlacementChoice {
 if (!object(value) || Object.keys(value).length !== 2 || !object(value.client) || !("part" in value)) return invalid();
 const client = value.client;
 let selected: StudioPlacementChoice["client"];
 if (Object.keys(client).length === 1 && typeof client.projectId === "string") selected = { projectId: client.projectId };
 else if (Object.keys(client).length === 1 && object(client.newClient) && Object.keys(client.newClient).length === 1 && typeof client.newClient.title === "string") selected = { newClient: { title: client.newClient.title } };
 else return invalid();
 if (value.part === null) return { client: selected, part: null };
 if (!object(value.part) || Object.keys(value.part).length !== 1) return invalid();
 if (typeof value.part.projectId === "string") return { client: selected, part: { projectId: value.part.projectId } };
 const next = value.part.newProject;
 if (!object(next) || !keysOnly(next, ["parent", "kind", "title", "label", "plannedEpisodes"]) || typeof next.kind !== "string" || !kinds.includes(next.kind as StudioProjectKind) || typeof next.title !== "string" || (next.label !== undefined && typeof next.label !== "string") || (next.plannedEpisodes !== undefined && (typeof next.plannedEpisodes !== "number" || !Number.isInteger(next.plannedEpisodes)))) return invalid();
 const parent = next.parent === "client" ? "client" : object(next.parent) && Object.keys(next.parent).length === 1 && typeof next.parent.projectId === "string" ? { projectId: next.parent.projectId } : null;
 if (parent === null) return invalid();
 return { client: selected, part: { newProject: { parent, kind: next.kind as StudioProjectKind, title: next.title, ...(next.label === undefined ? {} : { label: next.label as string }), ...(next.plannedEpisodes === undefined ? {} : { plannedEpisodes: next.plannedEpisodes as number }) } } };
}

function mintId(input: string): string {
 const digest = createHash("sha256").update(input, "utf8").digest();
 const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
 let value = 0, bits = 0, id = "p_";
 for (const byte of digest) {
  value = (value << 8) | byte; bits += 8;
  while (bits >= 5 && id.length < 28) { bits -= 5; id += alphabet[(value >>> bits) & 31]; }
  if (id.length === 28) break;
 }
 return id;
}
function titleOf(value: string): string {
 const title = value.trim();
 if (!title) throw new StudioProjectRefused("name_empty", "Give it a name.");
 if ([...title].length > 120) throw new StudioProjectRefused("name_too_long", "A name is at most 120 characters.");
 return title;
}
function addProject(projects: StudioProjects, project: StudioProject): StudioProjects {
 const parent = project.parentId === null ? null : projectNode(projects, project.parentId);
 if (!studioProjectKindAllows(parent?.kind ?? null, project.kind)) throw new StudioProjectRefused("kind_not_allowed", project.kind === "client" ? "A client sits at the top, not inside another project." : "Choose the client or project it belongs to.");
 if ((project.kind === "other" && (project.label === null || project.label.trim().length === 0 || [...project.label].length > 40)) || (project.kind !== "other" && project.label !== null)) throw new StudioProjectRefused("kind_not_allowed", "Say what kind of group this is.");
 if (project.plannedEpisodes !== null && (project.kind !== "series" || !Number.isInteger(project.plannedEpisodes) || project.plannedEpisodes < 1 || project.plannedEpisodes > 999)) throw new StudioProjectRefused("invalid_choice", "Choose a planned episode count from 1 to 999 for a series.");
 if (parent !== null && studioProjectChain(projects, parent.projectId).length >= STUDIO_PROJECT_MAX_DEPTH) throw new StudioProjectRefused("too_deep", "Projects go at most eight levels deep.");
 if (projects.projects.some((candidate) => candidate.parentId === project.parentId && candidate.title.toLowerCase() === project.title.toLowerCase()) || (project.parentId === null && project.title.toLowerCase() === "your own work")) throw new StudioProjectRefused("title_taken", parent === null ? "A client with this name already exists." : `${parent.title} already holds something with this name.`);
 if (projects.projects.length >= STUDIO_PROJECT_MAX_COUNT) throw new StudioProjectRefused("too_many", "This studio holds as many projects as it can.");
 if (projects.projects.some((candidate) => candidate.projectId === project.projectId)) throw new StudioProjectRefused("conflict", "This project request conflicts with an existing project.");
 const result = checkedStudioProjects({ ...projects, projects: [...projects.projects, project] });
 fit(result);
 return result;
}
function projectNode(projects: StudioProjects, projectId: string): StudioProjectNode {
 try { return studioProjectChain(projects, projectId).at(-1)!; }
 catch { throw new StudioProjectRefused("unknown_project", "Choose a project for this client."); }
}
function isUnder(projects: StudioProjects, projectId: string, clientId: string): boolean {
 try { return studioProjectClient(projects, projectId).projectId === clientId; } catch { return false; }
}
function sameProject(project: StudioProject | undefined, expected: Pick<StudioProject, "projectId" | "parentId" | "kind" | "title" | "label" | "plannedEpisodes" | "podcast">): boolean {
 return project !== undefined && project.projectId === expected.projectId && project.parentId === expected.parentId && project.kind === expected.kind && project.title === expected.title && project.label === expected.label && project.plannedEpisodes === expected.plannedEpisodes && (project.podcast === true) === (expected.podcast === true);
}
export type StudioPlacementOptions = StudioClockOptions & { readonly seedSeries?: { readonly seriesId: string; readonly title: string; readonly plannedEpisodes: number } };
/** Calculates the complete projects document without writing it. */
export function calculateStudioPlacement(stored: unknown, address: StudioAddress, by: Principal, choice: StudioPlacementChoice, form: StudioProductionForm | null, options: StudioPlacementOptions = {}): { readonly projects: StudioProjects; readonly placement: StudioPlacementEntry; readonly changed: boolean } {
 const selected = parseStudioPlacementChoice(choice);
 if (form !== null && !forms.includes(form)) return invalid();
 let projects = stored === null ? emptyProjects() : checkedStudioProjects(stored);
 const existing = studioPlacementOf(projects, address.productionId);
 const at = iso(nowOf(options));
 const clientId = "projectId" in selected.client ? selected.client.projectId : mintId(`${address.productionId}\nclient`);
 const clientTitle = "newClient" in selected.client ? selected.client.newClient.title.trim() : null;
 const newPart = selected.part !== null && "newProject" in selected.part ? selected.part.newProject : null;
 const partId = selected.part === null ? clientId : "projectId" in selected.part ? selected.part.projectId : mintId(`${address.productionId}\nproject`);
 const parentId = newPart === null ? null : newPart.parent === "client" ? clientId : newPart.parent.projectId;
 const podcast = newPart !== null && newPart.kind === "series" && form === "podcast";
 const requested = newPart === null ? null : { projectId: partId, parentId, kind: newPart.kind, title: newPart.title.trim(), label: newPart.label?.trim() ?? null, plannedEpisodes: newPart.plannedEpisodes ?? null, ...(podcast ? { podcast: true as const } : {}) };
 if (existing !== null) {
  const sameClient = clientTitle === null ? isUnder(projects, existing.projectId, clientId) : sameProject(projects.projects.find((item) => item.projectId === clientId), { projectId: clientId, parentId: null, kind: "client", title: clientTitle, label: null, plannedEpisodes: null });
  const samePart = existing.projectId === partId && (requested === null || sameProject(projects.projects.find((item) => item.projectId === partId), requested));
  if (!sameClient || !samePart) throw new StudioProjectRefused("already_placed", "This production already belongs to a project and cannot be moved.");
  const nearest = studioNearestContinuity(studioProjectChain(projects, existing.projectId));
  const refusal = form === null ? null : studioPlacementFormAllowed(form, nearest === null ? null : nearest.kind as "series" | "campaign");
  if (refusal !== null) throw new StudioProjectRefused("form_not_allowed", refusal);
  return { projects, placement: existing, changed: false };
 }
 if (clientTitle !== null) projects = addProject(projects, { projectId: clientId, kind: "client", title: titleOf(clientTitle), label: null, parentId: null, plannedEpisodes: null, createdAt: at, createdBy: by });
 else if (projectNode(projects, clientId).kind !== "client" || studioProjectClient(projects, clientId).projectId !== clientId) throw new StudioProjectRefused("unknown_project", "Choose a project for this client.");
 if (selected.part !== null && "projectId" in selected.part && options.seedSeries?.seriesId === partId && clientId === STUDIO_OWN_PROJECT_ID && !projects.projects.some((item) => item.projectId === partId)) {
  projects = addProject(projects, { projectId: partId, parentId: clientId, kind: "series", title: titleOf(options.seedSeries.title), label: null, plannedEpisodes: options.seedSeries.plannedEpisodes, createdAt: at, createdBy: by });
 }
 if (requested !== null) {
  if (requested.parentId === null || !isUnder(projects, requested.parentId, clientId)) throw new StudioProjectRefused("unknown_project", "Choose a project for this client.");
  projects = addProject(projects, { ...requested, title: titleOf(requested.title), createdAt: at, createdBy: by });
 } else if (!isUnder(projects, partId, clientId)) throw new StudioProjectRefused("unknown_project", "Choose a project for this client.");
 const nearest = studioNearestContinuity(studioProjectChain(projects, partId));
 const refusal = form === null ? null : studioPlacementFormAllowed(form, nearest === null ? null : nearest.kind as "series" | "campaign");
 if (refusal !== null) throw new StudioProjectRefused("form_not_allowed", refusal);
 if (projects.placements.length >= STUDIO_PLACEMENT_MAX_COUNT) throw new StudioProjectRefused("too_many", "This studio holds as many productions as it can place.");
 const placement: StudioPlacementEntry = { productionId: address.productionId, projectId: partId, placedAt: at, placedBy: by };
 const placements = [...projects.placements, placement].sort((a, b) => a.productionId < b.productionId ? -1 : a.productionId > b.productionId ? 1 : 0);
 projects = checkedStudioProjects({ ...projects, placements });
 fit(projects);
 return { projects, placement, changed: true };
}
export async function placeStudioProduction(db: StateDatabase, address: StudioAddress, by: Principal, choice: StudioPlacementChoice, form: StudioProductionForm | null, options: StudioPlacementOptions = {}): Promise<StudioPlacementEntry> {
 const path = studioProjectsPath(address.accountId);
 return db.transaction(async (tx) => {
  const stored = await tx.get<unknown>(path);
  const result = calculateStudioPlacement(stored, address, by, choice, form, options);
  if (result.changed) { if (stored === null) tx.create(path, result.projects); else tx.set(path, result.projects); }
  return result.placement;
 });
}
export async function createStudioProject(rt: StudioRuntime, accountId: string, person: StudioPerson, input: { readonly createToken: string; readonly parent: string | null; readonly kind: StudioProjectKind; readonly title: string; readonly label?: string; readonly plannedEpisodes?: number }): Promise<{ readonly projectId: string }> {
 if (!object(input) || !keysOnly(input, ["createToken", "parent", "kind", "title", "label", "plannedEpisodes"]) || person.kind !== "person" || person.accountId !== accountId || typeof input.createToken !== "string" || input.createToken.trim().length === 0 || Buffer.byteLength(input.createToken, "utf8") > 200 || !kinds.includes(input.kind) || (input.parent !== null && typeof input.parent !== "string") || typeof input.title !== "string" || (input.label !== undefined && typeof input.label !== "string") || (input.plannedEpisodes !== undefined && (typeof input.plannedEpisodes !== "number" || !Number.isInteger(input.plannedEpisodes)))) return invalid();
 const projectId = mintId(`${accountId}\nproject\n${input.createToken}`);
 const expected = { projectId, parentId: input.parent, kind: input.kind, title: titleOf(input.title), label: input.label?.trim() ?? null, plannedEpisodes: input.plannedEpisodes ?? null };
 const path = studioProjectsPath(accountId);
 return rt.db.transaction(async (tx) => {
  const raw = await tx.get<unknown>(path);
  const projects = raw === null ? emptyProjects() : checkedStudioProjects(raw);
  const existing = projects.projects.find((item) => item.projectId === projectId);
  if (existing !== undefined) {
   if (!sameProject(existing, expected)) throw new StudioProjectRefused("conflict", "This project request has already been used for something else.");
   return { projectId };
  }
  const next = addProject(projects, { ...expected, createdAt: iso(nowOf(rt)), createdBy: person });
  if (raw === null) tx.create(path, next); else tx.set(path, next);
  return { projectId };
 });
}
