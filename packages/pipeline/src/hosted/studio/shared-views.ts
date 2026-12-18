import { studioAssetRefSchema, type StudioAssetRef } from "../../../../core/src/studio/asset-ref.ts";
import { brandSchema } from "../../../../core/src/studio/documents/brand.ts";
import { studioProjectChain, studioProjectSubtree, type StudioProjectNode, type StudioProjects } from "../../../../core/src/studio/projects.ts";
import { sharedAssetDefinitionOf, STUDIO_SHARED_ASSETS } from "../../../../core/src/studio/shared-assets.ts";
import { validateStudioRevision } from "../../../../core/src/studio/revision.ts";
import { validateReservationBudgetKind } from "../budget-state.ts";
import { validateAccountedOperation } from "../operation-accounting.ts";
import { readOperationLedger } from "../operation-ledger.ts";
import type { ProviderOperation } from "../operation-state.ts";
import { hostedProductionPath, StateConflict, type Json, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { loadJsonValueByDigest, StateValueIntegrityError } from "../state-values.ts";
import { captureStudioCopiedConsent, studioCopiedConsent, type StudioCopiedConsent } from "./audio/consent.ts";
import { loadStudioArtifacts, readStudioArtifact } from "./artifact-store.ts";
import type { StudioOperationExtras } from "./admission.ts";
import { readStudioAssetFee } from "./asset-fee-record.ts";
import { readStudioAssetMaking, type StudioAssetMaking } from "./asset-new.ts";
import { studioArtifactRevisionPath, studioDigest, type StudioArtifactSnapshot, type StudioPerson, type StudioRuntime } from "./contract.ts";
import { PLAN_ARTIFACT } from "./controller-core.ts";
import { effectiveStudioArtifacts, loadStudioLayers, studioAssetVersionRefs, type StudioLayers } from "./effective.ts";
import { STUDIO_LIBRARY_PRODUCTION_ID } from "./library.ts";
import { readStudioProjects, studioProjectUsers } from "./projects.ts";
import { readStudioListedProductions } from "./production-listing.ts";
import { readStudioLedger } from "./provider-views.ts";
import { listStudioRights, listStudioRightsByLayer, readStudioRightsRecord, STUDIO_RIGHTS_HELD_SENTENCE, studioRightsCitedGrant, studioRightsHistoryPath } from "./rights-ledger.ts";
import { loadStudioLayerArtifacts, readStudioLayerArtifact, sharedLayerTypes, studioLayerStateScope, type StudioWriteLayer } from "./scope-store.ts";
import { readStudioSharedAssetIndex } from "./shared-asset-index.ts";
import { readStudioAssetState, readStudioSharedCall, studioAssetPath, studioSharedBlockedReason, StudioSharedRefused, type StudioAssetState } from "./shared-change.ts";
import { studioSharedKindHolders } from "./shared-work.ts";
import { loadStudioStageRegistry } from "./stage-registry.ts";
import { readStudioProductionSpend, studioDayMonth, studioMoney, type StageLink, type StageStamp, type StudioBlock, type StudioHomeView } from "./stage-view.ts";
import { readStudioTitle } from "./views.ts";

/** These views are owner-scoped. Routes resolve the authenticated owner before calling them. */
function owner(accountId: string, person: StudioPerson): void {
 if (person.kind !== "person" || person.accountId !== accountId) throw new StudioSharedRefused("not_found", "Not found.");
}
function projectOf(projects: StudioProjects, id: string): { readonly project: StudioProjectNode; readonly chain: readonly StudioProjectNode[] } {
 try {
  const chain = studioProjectChain(projects, id);
  return { project: chain[chain.length - 1]!, chain };
 } catch { throw new StudioSharedRefused("not_found", "Project not found."); }
}
function object(value: unknown): value is Record<string, Json> {
 return value !== null && typeof value === "object" && !Array.isArray(value);
}
function text(value: unknown): string | null { return typeof value === "string" && value.trim() ? value : null; }
function count(n: number, singular: string, plural = `${singular}s`): string { return `${n} ${n === 1 ? singular : plural}`; }
function projectHref(id: string): string { return `/projects/${encodeURIComponent(id)}`; }
function assetId(asset: StudioAssetRef): string {
 return asset.type === "product" || asset.type === "ident" ? `${asset.type}/${asset.key}` : asset.type;
}

/** Bind shared copies to the source production's immutable revision and current recording consent. */
export async function captureStudioSharedConsent(db: StateDatabase, accountId: string, items: readonly { readonly asset: StudioAssetRef; readonly version: number }[]): Promise<StudioCopiedConsent[]> {
 const fences: StudioCopiedConsent[] = [];
 const seen = new Set<string>();
 for (const { asset, version } of items) {
  if (asset.type === "rights" || version < 1) continue;
  const artifactId = assetId(asset), key = JSON.stringify([asset.projectId, artifactId, version]);
  if (seen.has(key)) continue;
  seen.add(key);
  const revision = await readStudioLayerArtifact(db, accountId, { kind: "project", projectId: asset.projectId }, artifactId, version);
  if (revision === null) throw new StudioSharedRefused("view_changed", "The shared asset changed while it was being read.");
  const fence = await captureStudioCopiedConsent(db, accountId, revision.revision);
  if (fence !== null) fences.push(fence);
 }
 return fences;
}

export async function assertStudioSharedConsent(reader: Pick<StateTransaction, "get">, fences: readonly StudioCopiedConsent[], at: string): Promise<void> {
 for (const fence of fences) if (!(await studioCopiedConsent(reader, fence, at)).covered) {
  throw new StudioSharedRefused("view_changed", "Recording consent changed while the shared asset was being read.");
 }
}
function kindWord(project: StudioProjectNode, parent?: StudioProjectNode): string {
 if (project.kind === "other") return project.label!;
 if (project.kind === "franchise" && parent?.kind === "franchise") return "Sub-franchise";
 return project.kind[0]!.toUpperCase() + project.kind.slice(1);
}
function kindLabel(id: string): string { return STUDIO_SHARED_ASSETS.kinds.find((kind) => kind.id === id)?.label ?? id; }

export interface StudioSharedAssetSummary {
 readonly asset: StudioAssetRef;
 readonly href: string;
 readonly name: string;
 readonly kind: string;
 readonly kindId: string;
 readonly summary: string;
 readonly version: number;
 readonly stamp: StageStamp;
 readonly word: string;
 readonly line: string;
 readonly state: { readonly kind: "accepted"; readonly version: number } | { readonly kind: "waiting"; readonly version: number; readonly accepted: number | null; readonly summary: string } | { readonly kind: "sent_back"; readonly version: number; readonly accepted: number | null } | { readonly kind: "withdrawn"; readonly on: string } | { readonly kind: "making"; readonly status: StudioAssetMaking["status"] };
 readonly usedBy: number | null;
}
export interface StudioProjectSpend { readonly spentMicros: number; readonly reservedMicros: number; readonly line: string }
export interface StudioProjectRow {
 readonly projectId: string; readonly parentId: string | null; readonly title: string; readonly href: string; readonly kind: StudioProjectNode["kind"]; readonly kindWord: string; readonly placeName: string; readonly meta: string;
}
export interface StudioProjectView {
 readonly project: StudioProjectRow;
 readonly ancestors: readonly StudioProjectRow[];
 readonly clientId: string;
 readonly lead: string;
 readonly spend: StudioProjectSpend;
 readonly children: readonly StudioProjectRow[];
 readonly episodes: { readonly planned: number | null; readonly numbered: readonly { readonly number: number; readonly production: StudioHomeView["items"][number] }[] } | null;
 readonly pieces: StudioHomeView["items"] | null;
 readonly continuityDetails: { readonly kind: "series"; readonly projectId: string; readonly title: string; readonly nextEpisode: number; readonly podcast: boolean } | { readonly kind: "campaign"; readonly projectId: string; readonly title: string } | null;
 readonly ancestorAssets: readonly { readonly project: StudioProjectRow; readonly assets: readonly StudioSharedAssetSummary[] }[];
 readonly descendantAssetCounts: readonly { readonly project: StudioProjectRow; readonly count: number }[];
 readonly productions: StudioHomeView["items"];
 readonly shared: readonly StudioSharedAssetSummary[];
 readonly inherited: readonly StudioSharedAssetSummary[];
 readonly plannedEpisodes: number | null;
 readonly nextEpisode: number | null;
 readonly continuity: "series" | "campaign" | null;
}
export interface StudioSharedLibraryView {
 readonly client: StudioProjectRow;
 readonly kinds: readonly { readonly id: string; readonly label: string; readonly holds: readonly string[] }[];
 readonly places: readonly StudioProjectRow[];
 readonly kind: string;
 readonly where: string;
 readonly groups: readonly { readonly project: StudioProjectRow; readonly assets: readonly StudioSharedAssetSummary[] }[];
}
export interface StudioAssetUse { readonly productionId: string; readonly title: string; readonly version: number; readonly href: string; readonly stages: readonly { readonly id: string; readonly label: string; readonly href: string }[] }
export interface StudioAssetValue {
 /** Only immutable, digest-verified output citations count; inheritance and page views do not. */
 readonly verifiedProductions: number;
 readonly actualCostMicros: number | null;
 readonly costPerUseMicros: number | null;
 readonly avoidedMicros: number | null;
 readonly versions: readonly { readonly version: number; readonly verifiedProductions: number; readonly actualCostMicros: number | null }[];
 readonly links: readonly { readonly productionId: string; readonly title: string; readonly version: number; readonly stage: StageLink }[];
}
/** A picture named by the selected asset document, before any authorization or URL is applied. */
export type StudioAssetPicture =
 | { readonly kind: "still"; readonly digest: string }
 | { readonly kind: "mark"; readonly digest: string; readonly name: string; readonly background: string; readonly backgroundName: string };

export interface StudioAssetView {
 readonly asset: StudioAssetRef;
 readonly project: StudioProjectRow;
 readonly name: string;
 readonly kind: string;
 readonly kicker: string;
 readonly craft: string | null;
 readonly purpose: string;
 readonly status: { readonly stamp: StageStamp; readonly word: string; readonly line: string };
 readonly assetState: StudioSharedAssetSummary["state"];
 readonly version: number;
 readonly madeBy: string | null;
 readonly document: Json | null;
 readonly blocks: readonly StudioBlock[];
 readonly pictures: readonly StudioAssetPicture[];
 readonly checkedEmpty: string;
 readonly compare: { readonly beforeVersion: number; readonly afterVersion: number; readonly before: readonly StudioBlock[]; readonly after: readonly StudioBlock[] } | null;
 readonly pending: { readonly proposalId: string; readonly summary: string; readonly question: string; readonly accept: { readonly enabled: boolean; readonly why: string | null }; readonly ifYouAccept: readonly string[]; readonly acceptDigest: string } | null;
 readonly notes: readonly { readonly id: string; readonly body: string; readonly createdAt: string; readonly state: "open" | "sent" | "answered" | "withdrawn"; readonly answer: { readonly author: string; readonly body: string; readonly createdAt: string } | null; readonly mayWithdraw: boolean }[];
 readonly versions: readonly { readonly version: number; readonly createdAt: string; readonly summary: string; readonly origin: string }[];
 readonly uses: readonly StudioAssetUse[];
 readonly value: StudioAssetValue;
 readonly callLine: string;
 readonly viewDigest: string;
}
export interface StudioProductionSharedView {
 readonly productionId: string;
 readonly partOf: readonly StudioProjectRow[];
 readonly noun: "episode" | "piece" | "film" | "commercial" | "production";
 readonly continuity: { readonly projectId: string; readonly kind: "series" | "campaign" } | null;
 readonly released: boolean;
 readonly groups: readonly { readonly project: StudioProjectRow; readonly assets: readonly (StudioSharedAssetSummary & { readonly stages: readonly (StageLink & { readonly href: string })[]; readonly link: boolean })[] }[];
 readonly adds: readonly { readonly label: string; readonly text: string }[];
}

export interface StudioHomeGroups {
 readonly showClients: boolean;
 readonly clients: readonly {
  readonly project: StudioProjectRow;
  readonly sharedHref: string;
  readonly spend: StudioProjectSpend;
  readonly groups: readonly { readonly project: StudioProjectRow; readonly depth: number; readonly productionIds: readonly string[] }[];
  readonly standalone: readonly string[];
 }[];
 readonly unplaced: readonly string[];
 readonly sharedWithYou: readonly string[];
}

function projectRow(project: StudioProjectNode, chain: readonly StudioProjectNode[], projects: StudioProjects): StudioProjectRow {
 const users = studioProjectUsers(projects, project.projectId).length;
 const children = projects.projects.filter((item) => item.parentId === project.projectId).length;
 const kind = kindWord(project, chain.at(-2));
 let meta: string;
 if (project.kind === "series") meta = `${kind} · ${project.plannedEpisodes === null ? count(users, "episode") : `${users} of ${count(project.plannedEpisodes, "episode")}`} started`;
 else if (project.kind === "campaign") meta = `${kind} · ${count(users, "piece")}`;
 else meta = `${kind} · ${[children ? `${count(children, "project")} inside` : "", users ? count(users, "production") : ""].filter(Boolean).join(", ") || "Nothing inside yet"}`;
 const series = project.kind === "season" ? [...chain].reverse().find((node) => node.kind === "series") : undefined;
 return { projectId: project.projectId, parentId: project.parentId, title: project.title, href: projectHref(project.projectId), kind: project.kind, kindWord: kind, placeName: series === undefined ? project.title : `${series.title}, ${project.title}`, meta };
}

/** Group only the owner's listed rows by the current project tree; invited rows stay outside it. */
export async function readStudioHomeGroups(db: StateDatabase, accountId: string, person: StudioPerson, rows: readonly { readonly productionId: string }[]): Promise<StudioHomeGroups> {
 owner(accountId, person);
 const [projects, listed] = await Promise.all([readStudioProjects(db, accountId), readStudioListedProductions(db, accountId)]);
 const owned = new Set(listed.map((item) => item.productionId)), visible = new Set(rows.map((item) => item.productionId));
 const roots = [studioProjectChain(projects, "own")[0]!, ...projects.projects.filter((project) => project.parentId === null)];
 const clients = await Promise.all(roots.map(async (root) => {
  const nodes = studioProjectSubtree(projects, root.projectId), groups = nodes.slice(1).map((node) => ({
   project: projectRow(node, studioProjectChain(projects, node.projectId), projects),
   depth: studioProjectChain(projects, node.projectId).length - 1,
   productionIds: projects.placements.filter((item) => item.projectId === node.projectId && visible.has(item.productionId) && owned.has(item.productionId)).map((item) => item.productionId),
  }));
  return {
   project: projectRow(root, [root], projects), sharedHref: `${projectHref(root.projectId)}/shared`,
   spend: await readStudioProjectSpend(db, accountId, projects, root.projectId),
   groups, standalone: projects.placements.filter((item) => item.projectId === root.projectId && visible.has(item.productionId) && owned.has(item.productionId)).map((item) => item.productionId),
  };
 }));
 const placed = new Set(projects.placements.map((item) => item.productionId));
 return {
  showClients: clients.length > 1, clients, unplaced: rows.filter((item) => owned.has(item.productionId) && !placed.has(item.productionId)).map((item) => item.productionId),
  sharedWithYou: rows.filter((item) => !owned.has(item.productionId)).map((item) => item.productionId)
 };
}

/** Sum each placed production once, including terminal and archived ones, and freeform fees at owned project layers. */
export async function readStudioProjectSpend(db: StateDatabase, accountId: string, projects: StudioProjects, projectId: string): Promise<StudioProjectSpend> {
 const nodes = studioProjectSubtree(projects, projectId);
 const ids = new Set(nodes.map((node) => node.projectId));
 const productions = projects.placements.filter((placement) => ids.has(placement.projectId));
 const spends = await Promise.all(productions.map(({ productionId }) => readStudioProductionSpend(db, { accountId, productionId })));
 const ledgerAddress = { accountId, productionId: STUDIO_LIBRARY_PRODUCTION_ID };
 const [entries, ledger] = await Promise.all([readOperationLedger(db, accountId, STUDIO_LIBRARY_PRODUCTION_ID), readStudioLedger(db, ledgerAddress)]);
 const feeEntries = new Map(entries.filter((entry) => entry.scope?.kind === "project" && ids.has(entry.scope.id)).map((entry) => [entry.operationId, entry]));
 let spentMicros = 0, reservedMicros = 0;
 for (const spend of spends) { spentMicros += spend.spentMicros; reservedMicros += spend.reservedMicros; }
 for (const row of ledger.rows) {
  const entry = feeEntries.get(row.operationId);
  if (entry === undefined) continue;
  const record = ledger.operations.get(row.operationId);
  const scope = (record?.op as (ProviderOperation & Partial<StudioOperationExtras>) | undefined)?.scope;
  if (record === undefined || scope?.kind !== "project" || scope.id !== entry.scope?.id || record.reservation === null) throw new StateValueIntegrityError("project fee attribution is inconsistent");
  validateReservationBudgetKind(record.reservation);
  validateAccountedOperation(record.op, record.reservation);
  spentMicros += row.spentMicros; reservedMicros += row.reservedMicros;
 }
 if (!Number.isSafeInteger(spentMicros) || !Number.isSafeInteger(reservedMicros)) throw new StateConflict("project spend overflow");
 const reserved = reservedMicros > 0 ? ` · ${studioMoney(reservedMicros)} reserved for work in progress` : "";
 return { spentMicros, reservedMicros, line: `${studioMoney(spentMicros)} spent${reserved}` };
}

function assetParts(snapshot: StudioArtifactSnapshot, projectId: string): StudioAssetRef[] {
 const { type, artifactId, content } = snapshot;
 if (!object(content)) return [];
 if (type === "series-state") return artifactId === "series-state" && content.intro !== undefined ? [{ projectId, type, key: "intro" }] : [];
 const def = sharedAssetDefinitionOf(type);
 if (def === undefined) return [];
 if (def.assets === "entry") {
  const entries = def.collection === undefined ? null : content[def.collection.slice(1)];
  return Array.isArray(entries) ? entries.filter(object).flatMap((entry) => typeof entry[def.key!] === "string" ? [{ projectId, type: type as StudioAssetRef["type"], key: entry[def.key!] as string }] : []) : [];
 }
 if (def.assets === "domain") {
  const entries = def.collection === undefined ? null : content[def.collection.slice(1)];
  const domains = Array.isArray(entries) ? entries.filter(object).flatMap((entry) => typeof entry.domain === "string" && def.domains?.[entry.domain] !== undefined ? [entry.domain] : []) : [];
  return [...new Set(domains)].map((key) => ({ projectId, type: type as StudioAssetRef["type"], key }));
 }
 if (type === "product" || type === "ident") return typeof content.id === "string" ? [{ projectId, type, key: content.id }] : [];
 return [{ projectId, type: type as StudioAssetRef["type"], key: type }];
}

/** Select only the named part of a shared document; the path cannot name a different item. */
export function studioAssetContent(asset: StudioAssetRef, content: Json | null): Json | null {
 if (!object(content)) return null;
 if (asset.type === "series-state") return asset.key === "intro" && content.scope === "series" && object(content.intro) ? content.intro : null;
 if (asset.type === "rights") return content;
 const def = sharedAssetDefinitionOf(asset.type);
 if (def === undefined) return null;
 if (asset.type === "product" || asset.type === "ident") return content.id === asset.key ? content : null;
 if (def.assets === "entry") {
  const entries = def.collection === undefined ? null : content[def.collection.slice(1)];
  return Array.isArray(entries) ? entries.find((entry) => object(entry) && entry[def.key!] === asset.key) ?? null : null;
 }
 if (def.assets === "domain") {
  if (def.domains?.[asset.key] === undefined || def.collection === undefined) return null;
  const entries = content[def.collection.slice(1)];
  if (!Array.isArray(entries)) return null;
  const selected = entries.filter((entry) => object(entry) && entry.domain === asset.key);
  return selected.length === 0 ? null : selected;
 }
 return asset.key === asset.type ? content : null;
}
function assetName(asset: StudioAssetRef, selected: Json): string {
 if (asset.type === "canon") return STUDIO_SHARED_ASSETS.types.canon.domains[asset.key as keyof typeof STUDIO_SHARED_ASSETS.types.canon.domains]?.name ?? asset.key;
 if (asset.type === "series-state") return "Intro";
 if (asset.type === "rights") return object(selected) ? text(selected.name) ?? text(selected.subject) ?? asset.key : asset.key;
 if (object(selected)) return text(selected.name) ?? sharedAssetDefinitionOf(asset.type)?.name ?? asset.key;
 return sharedAssetDefinitionOf(asset.type)?.name ?? asset.key;
}
function assetKind(asset: StudioAssetRef): string {
 if (asset.type === "rights") return STUDIO_SHARED_ASSETS.rights.kind;
 if (asset.type === "series-state") return STUDIO_SHARED_ASSETS.intro.kind;
 const def = sharedAssetDefinitionOf(asset.type);
 return asset.type === "canon" ? def?.domains?.[asset.key]?.kind ?? "looks-rules" : def?.kind ?? "looks-rules";
}
function assetSummary(asset: StudioAssetRef, selected: Json, holder: StudioProjectNode): string {
 if (asset.type === "canon" && Array.isArray(selected)) {
  const noun: Record<string, string> = { style: "motif", environment: "place", prop: "thing", character: "character" };
  if (asset.key === "rule") return "The rules every production keeps.";
  if (asset.key === "music") return text(object(selected[0]) && object(selected[0].body) ? selected[0].body.description : null) ?? "The music theme.";
  return `${count(selected.length, noun[asset.key] ?? "entry")}${asset.key === "style" ? ` the ${holder.kind === "series" || holder.kind === "campaign" ? holder.kind : "project"} returns to` : ""}.`;
 }
 if (object(selected)) {
  if (asset.type === "cast") {
   if (selected.role === "narrator") return `One voice: ${text(selected.provider) ? `${text(selected.provider)}, ` : ""}voice ${text(selected.voiceId) ?? "not chosen"}${text(selected.model) ? ` · ${text(selected.model)}` : ""}.`;
   if (selected.role === "known_person" && object(selected.rightsRequired)) {
    const required = [selected.rightsRequired.likeness === true ? "likeness" : "", selected.rightsRequired.voice === true ? "voice" : ""].filter(Boolean);
    return required.length ? `${text(selected.name) ?? asset.key}, with ${required.join(" and ")} rights required.` : `${text(selected.name) ?? asset.key}.`;
   }
   const description = text(selected.visualIdentity) ?? `${text(selected.name) ?? asset.key}.`;
   return object(selected.voice) && text(selected.voice.model) ? `${description} · Voice model: ${text(selected.voice.model)}` : description;
  }
  if (asset.type === "direction-book") return text(selected.look) ?? "The look.";
  if (asset.type === "product") return `The client's ${text(selected.name) ?? asset.key}, with its true shape and size.`;
  if (asset.type === "brand") {
   const marks = count(Array.isArray(selected.marks) ? selected.marks.length : 0, "mark"), colours = count(Array.isArray(selected.palette) ? selected.palette.length : 0, "colour");
   return Array.isArray(selected.rules) && selected.rules.length ? `${marks}, ${colours} and the rules from the client's guide.` : `${marks}, ${colours}, no written rules yet.`;
  }
  if (asset.type === "ident" && typeof selected.durationFrames === "number" && typeof selected.fps === "number" && selected.fps > 0) return `${selected.durationFrames / selected.fps} seconds at the ${selected.placement === "open" ? "start" : "end"} of every piece.`;
  if (asset.type === "series-state" && typeof selected.durationFrames === "number" && typeof selected.fps === "number" && selected.fps > 0) return `${selected.durationFrames / selected.fps} seconds, composited the same way in every episode.`;
  if (asset.type === "rights") return `${text(selected.kind) ?? "Rights"} for ${text(selected.subject) ?? asset.key}.`;
 }
 if (asset.type === "references") return `The ${holder.kind === "campaign" ? "campaign's" : "series'"} source ledger: every claim and the passage it rests on.`;
 if (asset.type === "series-state") return "The opening every episode shares.";
 return "";
}
function summaryOf(project: StudioProjectNode, asset: StudioAssetRef, content: Json, version: number, state: StudioAssetState): StudioSharedAssetSummary {
 const kindId = assetKind(asset), pending = state.pending !== null;
 const withdrawn = asset.type === "rights" && object(content) && content.status === "withdrawn";
 const stamp: StageStamp = pending ? "waiting_human" : withdrawn ? "failed" : state.decision?.outcome === "sent_back" ? "held" : "passed";
 const word = pending ? "Waiting for you" : withdrawn ? "Withdrawn" : state.decision?.outcome === "sent_back" ? "Sent back" : "Accepted";
 const on = withdrawn && object(content) && typeof content.withdrawnAt === "string" ? studioDayMonth(content.withdrawnAt, "UTC") : "";
 const status: StudioSharedAssetSummary["state"] = pending ? { kind: "waiting", version: version + 1, accepted: version > 0 ? version : null, summary: state.pending!.summary }
  : withdrawn ? { kind: "withdrawn", on } : state.decision?.outcome === "sent_back" ? { kind: "sent_back", version: version + 1, accepted: version > 0 ? version : null }
   : { kind: "accepted", version };
 const line = pending ? `Version ${version + 1}: ${state.pending!.summary}` : withdrawn ? `Withdrawn on ${on}.` : state.decision?.outcome === "sent_back" ? `Version ${version + 1} · Sent back` : `Version ${version}`;
 return { asset, href: studioAssetPath(asset), name: assetName(asset, content), kind: kindLabel(kindId), kindId, summary: assetSummary(asset, content, project), version, stamp, word, line, state: status, usedBy: null };
}
/**
 * A make that has no version yet, as the library lists it: the owner finds its quote, its progress or its stop from here until a
 * proposal supersedes it. The words are the approved mock's: a quote that waits is waiting, a declined one says so, and a make
 * in progress is being made.
 */
function makingSummary(asset: StudioAssetRef, making: StudioAssetMaking): StudioSharedAssetSummary {
 const word = { pricing: "Being made", approved: "Being made", quote: "Quote waiting", held: "Held", declined: "Quote declined" }[making.status];
 const stamp: StageStamp = making.status === "quote" ? "waiting_human" : making.status === "held" || making.status === "declined" ? "held" : "pending";
 const kindId = assetKind(asset);
 return { asset, href: studioAssetPath(asset), name: making.record.name, kind: kindLabel(kindId), kindId, summary: making.record.words, version: 0, stamp, word, line: word, state: { kind: "making", status: making.status }, usedBy: null };
}
async function assetsAt(rt: StudioRuntime, accountId: string, project: StudioProjectNode): Promise<StudioSharedAssetSummary[]> {
 const layer = { kind: "project" as const, projectId: project.projectId };
 const [snapshots, rights, indexed] = await Promise.all([loadStudioLayerArtifacts(rt.db, accountId, layer, sharedLayerTypes(project.kind)), listStudioRights(rt.db, accountId, [layer]), readStudioSharedAssetIndex(rt.db, accountId, project.projectId)]);
 const assets: StudioSharedAssetSummary[] = [], withheld = new Set<string>();
 for (const snapshot of snapshots) {
  const source = await readStudioLayerArtifact(rt.db, accountId, layer, snapshot.artifactId, snapshot.revision);
  if (source === null || source.revision.digest !== snapshot.digest) throw new StudioSharedRefused("view_changed", "The shared asset changed while it was being read.");
  const fence = await captureStudioCopiedConsent(rt.db, accountId, source.revision);
  if (!(await rt.db.transaction((tx) => studioCopiedConsent(tx, fence, new Date((rt.clock ?? Date.now)()).toISOString()))).covered) {
   withheld.add(snapshot.artifactId);
   continue;
  }
  for (const asset of assetParts(snapshot, project.projectId)) {
   const selected = studioAssetContent(asset, snapshot.content);
   if (selected !== null) assets.push(summaryOf(project, asset, selected, snapshot.revision, await readStudioAssetState(rt.db, accountId, asset)));
  }
 }
 for (const right of rights) if (right.cites === null) {
  const asset: StudioAssetRef = { projectId: project.projectId, type: "rights", key: right.useId };
  assets.push(summaryOf(project, asset, right as unknown as Json, 1, await readStudioAssetState(rt.db, accountId, asset)));
 }
 for (const asset of indexed) {
  if (withheld.has(assetId(asset))) continue;
  if (assets.some((item) => item.asset.type === asset.type && item.asset.key === asset.key)) continue;
  const state = await readStudioAssetState(rt.db, accountId, asset);
  // With nothing accepted yet, the owner still finds a version that waits, or the first version they sent back, or the make that has produced no version.
  const write = (state.pending ?? state.sentBack)?.writes.find((item) => item.layer.kind === "project" && item.layer.projectId === project.projectId && item.artifactId === assetId(asset) && !("remove" in item));
  if (write === undefined || "remove" in write) {
   const making = state.pending === null && state.sentBack === null ? await readStudioAssetMaking(rt.db, accountId, asset) : null;
   if (making !== null) assets.push(makingSummary(asset, making));
   continue;
  }
  const content = await loadJsonValueByDigest(rt.db, studioLayerStateScope(accountId, layer), "studio-document", write.after);
  const selected = studioAssetContent(asset, content);
  if (selected !== null) assets.push(summaryOf(project, asset, selected, write.baseRevision ?? 0, state));
 }
 return assets;
}

export async function readStudioProjectView(rt: StudioRuntime, accountId: string, person: StudioPerson, projectId: string, home: StudioHomeView): Promise<StudioProjectView> {
 owner(accountId, person);
 const projects = await readStudioProjects(rt.db, accountId), { project, chain } = projectOf(projects, projectId);
 const nearest = [...chain].reverse().find((entry) => entry.kind === "series" || entry.kind === "campaign");
 const [spend, shared, above] = await Promise.all([
  readStudioProjectSpend(rt.db, accountId, projects, projectId), assetsAt(rt, accountId, project),
  Promise.all(chain.slice(0, -1).map((node) => assetsAt(rt, accountId, node))),
 ]);
 const children = projects.projects.filter((entry) => entry.parentId === projectId).map((entry) => projectRow(entry, [...chain, entry], projects));
 const subtree = new Set(studioProjectUsers(projects, projectId).map((entry) => entry.productionId));
 const direct = new Set(projects.placements.filter((entry) => entry.projectId === projectId).map((entry) => entry.productionId));
 const relevant = nearest === undefined ? [] : studioProjectUsers(projects, nearest.projectId).filter((entry) =>
  [...studioProjectChain(projects, entry.projectId)].reverse().find((node) => node.kind === "series" || node.kind === "campaign")?.projectId === nearest.projectId);
 const records = nearest?.kind !== "series" ? [] : await Promise.all(relevant.map(async (entry) => {
  const address = { accountId, productionId: entry.productionId };
  const [episode, brief] = await Promise.all([readStudioArtifact(rt.db, { ...address, artifactId: "series-state" }), readStudioArtifact(rt.db, { ...address, artifactId: "brief" })]);
  const state = episode?.content, content = brief?.content;
  const number = object(state) && state.scope === "episode" && state.seriesId === nearest.projectId && typeof state.episodeNumber === "number" && Number.isSafeInteger(state.episodeNumber) && state.episodeNumber > 0 ? state.episodeNumber : null;
  return { productionId: entry.productionId, number, form: object(content) ? content.form : null };
 }));
 const joinNames = (names: readonly string[]): string => names.length < 2 ? names[0] ?? "" : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
 let lead = project.projectId === "own" ? "Your own series, films and podcasts." : project.kind === "client" ? `Everything made for ${project.title} uses its marks, colours and products.` : "";
 if (project.kind === "series") {
  const started = records.filter((record) => record.form === "episodic" || record.form === "podcast").length;
  const named = shared.filter((item) => item.version > 0).map((item) => item.name.toLowerCase());
  lead = `${project.plannedEpisodes === null ? `${count(started, "episode")} so far` : count(project.plannedEpisodes, "episode")}.${named.length ? ` Every episode keeps the series' ${joinNames(named)}.` : ""}`;
 } else if (project.kind === "campaign") {
  const named = [...above.flat(), ...shared].filter((item) => item.version > 0).map((item) => {
   if (item.asset.type === "brand") {
    const holder = chain.find((node) => node.projectId === item.asset.projectId)?.title ?? project.title;
    return `${holder}${holder.toLowerCase().endsWith("s") ? "'" : "'s"} brand`;
   }
   return item.asset.type === "product" ? `the ${item.name}` : item.name.toLowerCase();
  });
  lead = named.length ? `Every piece in this campaign uses ${joinNames(named)}.` : "Nothing is shared with every piece yet.";
 }
 const nextEpisode = nearest?.kind === "series" ? Math.max(0, ...records.flatMap((item) => item.number === null ? [] : [item.number])) + 1 : null;
 const rowById = new Map(home.items.map((item) => [item.productionId, item]));
 const numbered = records.flatMap((entry) => {
  const production = rowById.get(entry.productionId);
  return entry.number !== null && subtree.has(entry.productionId) && production !== undefined ? [{ number: entry.number, production }] : [];
 }).sort((a, b) => a.number - b.number);
 const episodes = nearest?.kind === "series" ? { planned: project.projectId === nearest.projectId ? nearest.plannedEpisodes : null, numbered } : null;
 const relevantIds = new Set(relevant.filter((entry) => subtree.has(entry.productionId)).map((entry) => entry.productionId));
 const pieces = nearest?.kind === "campaign" ? home.items.filter((item) => relevantIds.has(item.productionId)) : null;
 const shown = new Set([...numbered.map((item) => item.production.productionId), ...(pieces ?? []).map((item) => item.productionId)]);
 const productions = home.items.filter((item) => !shown.has(item.productionId) && (direct.has(item.productionId) || (nearest?.kind === "series" && relevantIds.has(item.productionId))));
 const continuityDetails = nearest?.kind === "series" && nextEpisode !== null ? { kind: "series" as const, projectId: nearest.projectId, title: nearest.title, nextEpisode, podcast: records.length > 0 && records.every((record) => record.form === "podcast") }
  : nearest?.kind === "campaign" ? { kind: "campaign" as const, projectId: nearest.projectId, title: nearest.title } : null;
 const ancestorAssets = chain.slice(0, -1).map((node, index) => ({ project: projectRow(node, chain.slice(0, index + 1), projects), assets: above[index]! }));
 const descendantAssetCounts = project.kind !== "client" ? [] : (await Promise.all(studioProjectSubtree(projects, projectId).slice(1).map(async (node) => ({
  project: projectRow(node, studioProjectChain(projects, node.projectId), projects), count: (await assetsAt(rt, accountId, node)).length,
 })))).filter((item) => item.count > 0);
 return {
  project: projectRow(project, chain, projects), ancestors: chain.slice(0, -1).map((entry, index) => projectRow(entry, chain.slice(0, index + 1), projects)), clientId: chain[0]!.projectId,
  lead, spend, children, episodes, pieces, continuityDetails, ancestorAssets, descendantAssetCounts, productions, shared, inherited: above.flat(), plannedEpisodes: project.plannedEpisodes,
  nextEpisode, continuity: nearest?.kind === "series" || nearest?.kind === "campaign" ? nearest.kind : null
 };
}
export async function readStudioSharedLibrary(rt: StudioRuntime, accountId: string, person: StudioPerson, projectId: string, kind = "All", where = "All"): Promise<StudioSharedLibraryView> {
 owner(accountId, person);
 const projects = await readStudioProjects(rt.db, accountId), { project, chain } = projectOf(projects, projectId);
 const client = chain[0]!, nodes = studioProjectSubtree(projects, client.projectId);
 if (where !== "All" && !nodes.some((node) => node.projectId === where)) throw new StudioSharedRefused("not_found", "Project not found.");
 if (kind !== "All" && !STUDIO_SHARED_ASSETS.kinds.some((entry) => entry.id === kind)) throw new StudioSharedRefused("not_found", "Kind not found.");
 const groups = await Promise.all(nodes.filter((node) => where === "All" || where === node.projectId).map(async (node) => ({
  project: projectRow(node, studioProjectChain(projects, node.projectId), projects),
  assets: (await assetsAt(rt, accountId, node)).filter((asset) => kind === "All" || asset.kindId === kind),
 })));
 return { client: projectRow(client, [client], projects), kinds: STUDIO_SHARED_ASSETS.kinds.map((entry) => ({ id: entry.id, label: entry.label, holds: studioSharedKindHolders(entry.id) })), places: nodes.map((node) => projectRow(node, studioProjectChain(projects, node.projectId), projects)), kind, where, groups: groups.filter((group) => group.assets.length > 0 || group.project.projectId === client.projectId) };
}

function blocksOf(asset: StudioAssetRef, selected: Json | null): StudioBlock[] {
 if (selected === null) return [];
 if (asset.type === "canon" && Array.isArray(selected)) return [{ type: "rows", rows: selected.filter(object).map((entry) => [String(entry.key ?? "").replace(/^[^:]+:/, "").replaceAll("-", " "), object(entry.body) ? text(entry.body.description) ?? "" : ""] as const) }];
 if (asset.type === "references" && object(selected) && Array.isArray(selected.entries)) return [{ type: "table", head: ["Claim", "Rests on", "How far it can go"], rows: selected.entries.filter(object).map((entry) => [text(entry.claim) ?? "", text(entry.supportingPassage) ?? "", text(entry.useLimit) ?? ""]) }];
 if (!object(selected)) return [];
 const rows: [string, string][] = [];
 const add = (label: string, value: unknown): void => {
  const line = Array.isArray(value) && value.every((item) => typeof item === "string") ? value.join(", ") : text(value);
  if (line !== null && line !== "") rows.push([label, line]);
 };
 if (asset.type === "cast") {
  add("Looks", selected.visualIdentity);
  const voice = object(selected.voice) ? selected.voice : selected;
  add("Voice", [voice.provider, voice.voiceId].filter((item): item is string => typeof item === "string").join(", "));
  add("Voice model", voice.model);
  const settings = voice.settings;
  if (object(settings)) add("Settings", Object.entries(settings).map(([key, value]) => `${key} ${typeof value === "string" ? value : JSON.stringify(value)}`).join(", "));
  if (object(selected.rightsRequired)) add("Rights required", [selected.rightsRequired.likeness === true ? "likeness" : "", selected.rightsRequired.voice === true ? "voice" : ""].filter(Boolean).join(" and "));
 } else if (asset.type === "direction-book") {
  add("Style", selected.look); add("Camera", selected.cameraLanguage); add("Grade", selected.gradeIntent); add("Shot types", selected.shotTypes);
 } else if (asset.type === "series-state") {
  if (typeof selected.durationFrames === "number" && typeof selected.fps === "number" && selected.fps > 0) add("Length", `${selected.durationFrames / selected.fps} seconds, ${selected.durationFrames} frames`);
  add("The frame", selected.fixedDescription); add("Each episode adds", selected.progressionDescription);
  if (object(selected.music)) add("Music", selected.music.brief);
 } else if (asset.type === "rights") {
  add("Kind", selected.kind); add("Subject", selected.subject);
  if (object(selected.terms)) { add("Covers", selected.terms.commercialUse === "allowed" ? "Commercial use allowed" : "No commercial use"); add("Ends", selected.terms.expires); }
 } else if (asset.type === "product") {
  add("Name", selected.name);
  if (object(selected.size)) rows.push(["Size", `${selected.size.widthMm} by ${selected.size.heightMm} by ${selected.size.depthMm} mm, within ${selected.size.tolerancePercent} percent, from ${selected.size.source}`]);
  add("Must show", selected.mustShow); add("Never show", selected.neverShow);
  add("3D model", object(selected.model) ? selected.model.format : "No model yet");
 } else if (asset.type === "ident") {
  if (typeof selected.durationFrames === "number" && typeof selected.fps === "number" && selected.fps > 0) add("Length", `${selected.durationFrames / selected.fps} seconds, ${selected.durationFrames} frames`);
  if (object(selected.props)) { add("Mark", selected.props.markId); add("Line", selected.props.line); add("Background", selected.props.background); }
 } else if (asset.type === "brand") {
  if (Array.isArray(selected.type)) add("Type", selected.type.filter(object).map((entry) => [text(entry.name), text(entry.role)].filter(Boolean).join(": ")));
 }
 const blocks: StudioBlock[] = rows.length === 0 ? [] : [{ type: "rows", rows }];
 if (asset.type === "brand" && Array.isArray(selected.palette)) {
  const colours = selected.palette.filter(object).flatMap((entry) => typeof entry.name === "string" && typeof entry.hex === "string" && typeof entry.use === "string" ? [{ name: entry.name, hex: entry.hex, use: entry.use }] : []);
  if (colours.length) blocks.push({ type: "swatches", items: colours });
  if (Array.isArray(selected.marks)) for (const mark of selected.marks.filter(object)) {
   if (mark.raster !== undefined) continue;
   const background = colours.find((colour) => Array.isArray(mark.backgrounds) && mark.backgrounds.includes(colour.name))?.hex;
   if (background === undefined) throw new StateValueIntegrityError("the mark has no allowed palette background");
   blocks.push({ type: "mark", media: null, background, caption: "No picture of this mark yet." });
  }
 }
 const lists: readonly (readonly [string, string])[] = asset.type === "direction-book" ? [["Rules", "rules"], ["Shot defaults", "shotDefaults"]] : asset.type === "brand" ? [["Rules", "rules"]] : [];
 for (const [heading, key] of lists) {
  const value = selected[key]; if (Array.isArray(value) && value.every((item) => typeof item === "string") && value.length) blocks.push({ type: "heading", text: heading }, { type: "list", items: value as string[] });
 }
 return blocks;
}

/** The project grants a production's own recorded uses resolve to, from one snapshot of its project chain and own layer. */
async function citedGrants(db: StateDatabase, accountId: string, chain: readonly StudioProjectNode[], productionId: string): Promise<ReadonlySet<string>> {
 const layers: StudioWriteLayer[] = [...chain.map((project): StudioWriteLayer => ({ kind: "project", projectId: project.projectId })), { kind: "production", productionId }];
 const records = await listStudioRightsByLayer(db, accountId, layers);
 const cited = new Set<string>();
 for (const entry of records) {
  if (entry.layer.kind !== "production") continue;
  const grant = studioRightsCitedGrant(records, entry.record);
  if (grant !== null && grant.layer.kind === "project") cited.add(JSON.stringify([grant.layer.projectId, grant.record.useId]));
 }
 return cited;
}
function citesGrant(cited: ReadonlySet<string>, asset: StudioAssetRef): boolean {
 return asset.type === "rights" && cited.has(JSON.stringify([asset.projectId, asset.key]));
}
/** The Intro a production takes: its nearest series' bible as loaded, at a release's pinned revision, never a guessed version. */
function introVersion(layers: StudioLayers, asset: StudioAssetRef): number | undefined {
 if (asset.type !== "series-state" || asset.key !== "intro" || layers.series?.seriesId !== asset.projectId) return undefined;
 const bible = layers.seriesState.find((item) => item.artifactId === "series-state");
 return bible !== undefined && studioAssetContent(asset, bible.content) !== null ? bible.revision : undefined;
}

async function inheritedUses(rt: StudioRuntime, accountId: string, projects: StudioProjects, asset: StudioAssetRef): Promise<StudioAssetUse[]> {
 const def = asset.type === "series-state" ? STUDIO_SHARED_ASSETS.intro : asset.type === "rights" ? STUDIO_SHARED_ASSETS.rights : sharedAssetDefinitionOf(asset.type);
 const registry = loadStudioStageRegistry();
 const uses: StudioAssetUse[] = [];
 for (const placement of studioProjectUsers(projects, asset.projectId)) {
  const address = { accountId, productionId: placement.productionId };
  const production = await rt.db.get<Production>(hostedProductionPath(accountId, placement.productionId));
  if (production === null) continue;
  const [own, layers, title, cited] = await Promise.all([
   loadStudioArtifacts(rt.db, address), loadStudioLayers(rt.db, address), readStudioTitle(rt.db, address),
   asset.type === "rights" ? citedGrants(rt.db, accountId, studioProjectChain(projects, placement.projectId), placement.productionId) : Promise.resolve(new Set<string>()),
  ]);
  const effective = effectiveStudioArtifacts(own, layers);
  const ref = effective.artifacts.flatMap((artifact) => (effective.sources.get(artifact.artifactId) ?? []).flatMap((source) => studioAssetVersionRefs(source, artifact.type))).find((entry) => entry.projectId === asset.projectId && entry.type === asset.type && entry.key === asset.key);
  const version = asset.type === "rights" ? (citesGrant(cited, asset) ? 1 : undefined) : asset.type === "series-state" ? introVersion(layers, asset) : ref?.version;
  if (version === undefined) continue;
  const stages = (def?.stages ?? []).flatMap((id) => {
   const stage = registry.byId[id];
   return stage === undefined ? [] : [{ id, label: stage.label, href: `/studio/${encodeURIComponent(placement.productionId)}/${encodeURIComponent(id)}` }];
  });
  uses.push({ productionId: placement.productionId, title: title ?? placement.productionId, version, href: `/studio/${encodeURIComponent(placement.productionId)}`, stages });
 }
 return uses;
}

/** Positive citation history only. An uncited or unavailable history never becomes a claimed use. */
async function verifiedUses(rt: StudioRuntime, accountId: string, projects: StudioProjects, asset: StudioAssetRef, onlyProductionId?: string): Promise<{ readonly counts: Map<number, Set<string>>; readonly links: StudioAssetValue["links"] }> {
 const uses = new Map<number, Set<string>>(), links = new Map<string, StudioAssetValue["links"][number]>(), layer = { kind: "project" as const, projectId: asset.projectId };
 for (const placement of projects.placements) {
  if (onlyProductionId !== undefined && placement.productionId !== onlyProductionId) continue;
  const address = { accountId, productionId: placement.productionId };
  if (await rt.db.get(hostedProductionPath(accountId, placement.productionId)) === null) continue;
  const snapshots = await loadStudioArtifacts(rt.db, address);
  const title = await readStudioTitle(rt.db, address) ?? placement.productionId;
  for (const snapshot of snapshots) for (let version = 1; version <= snapshot.revision; version++) {
   const raw = await rt.db.get<unknown>(studioArtifactRevisionPath(accountId, placement.productionId, snapshot.artifactId, version));
   const checked = validateStudioRevision(raw);
   if (!checked.valid || checked.value.artifactId !== snapshot.artifactId || checked.value.revision !== version) throw new StateValueIntegrityError("invalid artifact history");
   for (const consumed of checked.value.consumedSharedAssets ?? []) {
    const ref = consumed.ref;
    if (ref.projectId !== asset.projectId || ref.type !== asset.type || ref.key !== asset.key) continue;
    if (ref.type === "rights") {
     const grant = await readStudioRightsRecord(rt.db, accountId, layer, ref.key);
     if (grant === null || ref.version !== 1) continue;
     const original = grant.status === "active" ? grant : await rt.db.get(studioRightsHistoryPath(accountId, layer, ref.key, 1));
     if (original === null || studioDigest(original) !== consumed.digest) continue;
    } else {
     const source = await readStudioLayerArtifact(rt.db, accountId, layer, assetId(asset), ref.version);
     if (source === null || source.revision.digest !== consumed.digest || studioAssetContent(asset, source.content) === null) continue;
    }
    const set = uses.get(ref.version) ?? new Set<string>();
    set.add(placement.productionId); uses.set(ref.version, set);
    // Compiling the Shot list records citations on the derived plan, outside the editable shot patterns.
    const registry = loadStudioStageRegistry();
    const parts = snapshot.artifactId.split("/");
    const stage = snapshot.artifactId === PLAN_ARTIFACT && checked.value.type === PLAN_ARTIFACT
     ? registry.byId["shot-plan"]
     : registry.inPhaseOrder.find((candidate) => candidate.artifacts.patterns.some((pattern) => {
      const expected = pattern.split("/");
      return expected.length === parts.length && expected.every((part, index) => part === "*" || part === parts[index]);
     }));
    if (stage !== undefined) {
     const identity = JSON.stringify([placement.productionId, ref.version, stage.id]);
     links.set(identity, { productionId: placement.productionId, title, version: ref.version, stage: { id: stage.id, label: stage.label } });
    }
   }
  }
 }
 return { counts: uses, links: [...links.values()] };
}

async function assetValue(rt: StudioRuntime, accountId: string, projects: StudioProjects, asset: StudioAssetRef): Promise<StudioAssetValue> {
 const [provenance, ledger] = await Promise.all([verifiedUses(rt, accountId, projects, asset), readStudioLedger(rt.db, { accountId, productionId: STUDIO_LIBRARY_PRODUCTION_ID })]);
 const uses = provenance.counts;
 const byVersion = new Map<number, { actual: number; known: boolean }>();
 for (const row of ledger.rows) {
  const record = ledger.operations.get(row.operationId), operation = record?.op;
  if (operation === undefined || record === undefined) throw new StateValueIntegrityError("asset fee operation is missing");
  const fee = await readStudioAssetFee(rt.db, accountId, operation.parentActionId);
  const ref = fee?.identity.assetRef;
  if (fee === null || ref === undefined || ref.projectId !== asset.projectId || ref.type !== asset.type || ref.key !== asset.key || !fee.historyOperationIds.includes(row.operationId)) continue;
  const current = byVersion.get(ref.version) ?? { actual: 0, known: true };
  if (record.reservation === null || record.reservation.feeApproval?.actionId !== fee.identity.actionId) throw new StateValueIntegrityError("asset fee reservation does not match its action");
  validateReservationBudgetKind(record.reservation);
  validateAccountedOperation(operation, record.reservation);
  if (row.basis !== "actual" || row.settledMicros === null) current.known = false;
  else current.actual += row.settledMicros;
  if (!Number.isSafeInteger(current.actual)) throw new StateConflict("asset value overflow");
  byVersion.set(ref.version, current);
 }
 const versions = [...new Set([...uses.keys(), ...byVersion.keys()])].sort((a, b) => a - b).map((version) => ({ version, verifiedProductions: uses.get(version)?.size ?? 0, actualCostMicros: byVersion.get(version)?.known ? byVersion.get(version)!.actual : null }));
 const unique = new Set([...uses.values()].flatMap((set) => [...set]));
 const costsKnown = versions.length > 0 && versions.every((version) => version.actualCostMicros !== null);
 const actualCostMicros = costsKnown ? versions.reduce((sum, version) => sum + version.actualCostMicros!, 0) : null;
 const avoidedMicros = costsKnown ? versions.reduce((sum, version) => sum + Math.max(version.verifiedProductions - 1, 0) * version.actualCostMicros!, 0) : null;
 if ((actualCostMicros !== null && !Number.isSafeInteger(actualCostMicros)) || (avoidedMicros !== null && !Number.isSafeInteger(avoidedMicros))) throw new StateConflict("asset value overflow");
 return { verifiedProductions: unique.size, actualCostMicros, costPerUseMicros: actualCostMicros !== null && unique.size > 0 ? Math.round(actualCostMicros / unique.size) : null, avoidedMicros, versions, links: provenance.links };
}

async function assetDocuments(db: StateDatabase, accountId: string, asset: StudioAssetRef, pending: StudioAssetState["pending"]) {
 const layer = { kind: "project" as const, projectId: asset.projectId };
 const current = asset.type === "rights" ? null : await readStudioLayerArtifact(db, accountId, layer, assetId(asset));
 if (current !== null) {
  const fence = await captureStudioCopiedConsent(db, accountId, current.revision);
  if (!(await db.transaction((tx) => studioCopiedConsent(tx, fence, new Date().toISOString()))).covered) throw new StudioSharedRefused("not_found", "Recording consent is unavailable.");
 }
 const right = asset.type === "rights" ? await readStudioRightsRecord(db, accountId, layer, asset.key) : null;
 let document: Json | null = asset.type === "rights" ? right as unknown as Json | null : current?.content ?? null;
 let selected = studioAssetContent(asset, document);
 let proposed: Json | null = null;
 const write = pending?.writes.find((item) => item.layer.kind === "project" && item.layer.projectId === asset.projectId && item.artifactId === assetId(asset) && !("remove" in item));
 if (write !== undefined && !("remove" in write)) {
  const after = await loadJsonValueByDigest(db, studioLayerStateScope(accountId, layer), "studio-document", write.after);
  proposed = studioAssetContent(asset, after);
  if (selected === null) { document = after; selected = proposed; }
 }
 return { current, right, document, selected, proposed };
}

function picturesOf(asset: StudioAssetRef, selected: Json | null): StudioAssetPicture[] {
 if (!object(selected)) return [];
 if (asset.type === "brand") {
  const brand = brandSchema.safeParse(selected);
  if (!brand.success) throw new StateValueIntegrityError("the brand does not validate");
  const pictures: StudioAssetPicture[] = [];
  for (const mark of brand.data.marks) {
   if (mark.raster === undefined) continue;
   for (const background of brand.data.palette) {
    if (mark.backgrounds.includes(background.name)) pictures.push({ kind: "mark", digest: mark.raster.digest, name: mark.name, background: background.hex, backgroundName: background.name });
   }
  }
  return pictures;
 }
 const images = asset.type === "cast" ? selected.referenceImages : asset.type === "product" ? selected.photos : null;
 if (!Array.isArray(images)) return [];
 return images.flatMap<StudioAssetPicture>((image) => object(image) && typeof image.digest === "string" && /^sha256:[a-f0-9]{64}$/.test(image.digest)
  ? [{ kind: "still", digest: image.digest }] : []);
}

/** Resolve only the named asset's current picture sources, without loading its spend, uses, or the library. */
export async function readStudioAssetPictures(db: StateDatabase, accountId: string, asset: StudioAssetRef): Promise<readonly StudioAssetPicture[]> {
 if (asset.type !== "brand" && asset.type !== "cast" && asset.type !== "product") return [];
 const state = await readStudioAssetState(db, accountId, asset);
 const { selected, proposed } = await assetDocuments(db, accountId, asset, state.pending);
 return picturesOf(asset, proposed ?? selected);
}

/** The asset's purpose states what this version governs, rather than repeating the library card's inventory. */
function assetPurpose(asset: StudioAssetRef, shown: Json, project: StudioProjectNode, noun: string, summary: string): string {
 if (asset.type === "canon") {
  switch (asset.key) {
   case "rule":
    if (project.kind === "client") return `The rules every production keeps, so everything made for ${project.title} looks and sounds like one thing.`;
    return `The rules every ${noun} keeps, so the ${project.kind === "series" || project.kind === "campaign" ? project.kind : "project"} looks and sounds like one thing.`;
   case "style": return `The images the ${project.kind === "series" || project.kind === "campaign" ? project.kind : "project"} returns to, so the ${noun}s rhyme.`;
   case "environment": return `The places every ${noun} returns to.`;
   case "prop": return `The things every ${noun} shows the same way.`;
   case "character": return `How each character looks in every ${noun}.`;
   case "music": return `The sound every ${noun} is scored in.`;
  }
 }
 if (asset.type === "cast" && object(shown)) {
  if (shown.role === "narrator") return `The voice that narrates every ${noun}.`;
  if (shown.role === "character") return `Who may appear in every ${noun}.`;
  if (shown.role === "known_person") return "A real person who appears, with their rights on record.";
 }
 if (asset.type === "direction-book") return `How every ${noun} is drawn and shot: the style, the light and the camera rules.`;
 if (asset.type === "brand") return `${project.title}${project.title.toLowerCase().endsWith("s") ? "'" : "'s"} marks, colours and type, used the same way in every piece.`;
 if (asset.type === "product") return "The client's real product, so every shot shows its true shape and size.";
 if (asset.type === "rights" && object(shown) && typeof shown.subject === "string") return `What ${shown.subject} agreed to, and for how long.`;
 if (object(shown) && typeof shown.durationFrames === "number" && typeof shown.fps === "number" && shown.fps > 0) {
  const seconds = shown.durationFrames / shown.fps;
  if (asset.type === "series-state") return `The ${seconds} seconds that open every episode.`;
  if (asset.type === "ident") return `The ${shown.placement === "open" ? "first" : "last"} ${seconds} seconds of every ${noun}.`;
 }
 return summary;
}

/** What a sent-back proposal set for this asset, for the owner's page only: never the current document, a use, or a picture source. */
async function sentBackContent(db: StateDatabase, accountId: string, asset: StudioAssetRef, proposal: StudioAssetState["sentBack"]): Promise<Json | null> {
 const write = proposal?.writes.find((item) => item.layer.kind === "project" && item.layer.projectId === asset.projectId && item.artifactId === assetId(asset) && !("remove" in item));
 if (write === undefined || "remove" in write) return null;
 return studioAssetContent(asset, await loadJsonValueByDigest(db, studioLayerStateScope(accountId, { kind: "project", projectId: asset.projectId }), "studio-document", write.after));
}

/** Notes apply to a visible owner asset even when its proposal's impact cannot be simulated. */
export async function assertStudioAssetVisible(db: StateDatabase, accountId: string, asset: StudioAssetRef): Promise<void> {
 const state = await readStudioAssetState(db, accountId, asset);
 const { selected } = await assetDocuments(db, accountId, asset, state.pending);
 if (selected === null && await sentBackContent(db, accountId, asset, state.sentBack) === null) {
  throw new StudioSharedRefused("not_found", "Asset not found.");
 }
}

export interface StudioSharedAgentAsset {
 readonly document: Json | null;
 readonly version: number;
 readonly uses: readonly StudioAssetUse[];
 readonly pending: { readonly proposalId: string; readonly summary: string } | null;
}

/** Agent material has no owner history, preview, media authorization, or spend. Its caller fences these reads. */
export async function readStudioSharedAgentAsset(rt: StudioRuntime, accountId: string, asset: StudioAssetRef): Promise<StudioSharedAgentAsset> {
 const projects = await readStudioProjects(rt.db, accountId);
 const state = await readStudioAssetState(rt.db, accountId, asset);
 const { current, right, document, selected } = await assetDocuments(rt.db, accountId, asset, state.pending);
 if (selected === null) throw new StudioSharedRefused("not_found", "Asset not found.");
 const pending = state.pending === null ? null : { proposalId: state.pending.proposalId, summary: state.pending.summary };
 return { document, version: current?.revision.revision ?? (right === null ? 0 : 1), uses: await inheritedUses(rt, accountId, projects, asset), pending };
}

export async function readStudioAssetView(rt: StudioRuntime, accountId: string, person: StudioPerson, asset: StudioAssetRef): Promise<StudioAssetView> {
 owner(accountId, person);
 if (!studioAssetRefSchema.safeParse(asset).success) throw new StudioSharedRefused("not_found", "Asset not found.");
 const projects = await readStudioProjects(rt.db, accountId), { project, chain } = projectOf(projects, asset.projectId);
 const layer = { kind: "project" as const, projectId: asset.projectId };
 const state = await readStudioAssetState(rt.db, accountId, asset);
 const { current, right, document, selected, proposed } = await assetDocuments(rt.db, accountId, asset, state.pending);
 const attempted = selected === null && state.pending === null ? await sentBackContent(rt.db, accountId, asset, state.sentBack) : null;
 const base = selected ?? attempted;
 if (base === null) throw new StudioSharedRefused("not_found", "Asset not found.");
 const shown = proposed ?? base;
 const version = current?.revision.revision ?? (right === null ? 0 : 1);
 const summary = summaryOf(project, asset, base, version, state);
 const call = await readStudioSharedCall(rt, accountId, asset, state);
 const open = state.notes.some((note) => note.state === "open" || note.state === "sent");
 const why = (call === null ? null : studioSharedBlockedReason(call.preview)) ?? (open ? "Each open note needs an answer, or withdraw it, before you accept." : null);
 const versions = current === null ? [] : (await Promise.all(Array.from({ length: current.revision.revision }, (_, index) => readStudioLayerArtifact(rt.db, accountId, layer, current.revision.artifactId, current.revision.revision - index)))).flatMap((item) => item === null ? [] : [{ version: item.revision.revision, createdAt: item.revision.createdAt, summary: item.revision.summary, origin: item.revision.origin }]);
 const [uses, value] = await Promise.all([inheritedUses(rt, accountId, projects, asset), assetValue(rt, accountId, projects, asset)]);
 const previous = current !== null && current.revision.revision > 1 ? await readStudioLayerArtifact(rt.db, accountId, layer, current.revision.artifactId, current.revision.revision - 1) : null;
 const before = previous === null ? null : studioAssetContent(asset, previous.content);
 const compare = proposed !== null && current !== null
  ? { beforeVersion: current.revision.revision, afterVersion: current.revision.revision + 1, before: blocksOf(asset, selected), after: blocksOf(asset, proposed) }
  : before === null || current === null ? null : { beforeVersion: current.revision.revision - 1, afterVersion: current.revision.revision, before: blocksOf(asset, before), after: blocksOf(asset, selected) };
 const def = asset.type === "rights" || asset.type === "series-state" ? undefined : sharedAssetDefinitionOf(asset.type);
 const noun = project.kind === "series" ? "episode" : project.kind === "campaign" ? "piece" : "production";
 const rules = asset.type === "canon" && asset.key === "rule";
 const question = rules ? `Should every ${noun} keep these rules?`
  : project.projectId === "own" ? "Should all your work use this version?"
   : project.kind === "client" ? `Should everything made for ${project.title} use this version?`
    : project.kind === "series" || project.kind === "campaign" ? `Should every ${noun} use this version?`
     : `Should everything in ${project.title} use this version?`;
 const sharedFrom = current?.revision.copiedFrom === undefined ? null : await readStudioTitle(rt.db, { accountId, productionId: current.revision.copiedFrom.productionId });
 const callLine = summary.state.kind === "withdrawn" ? `Withdrawn on ${summary.state.on}. ${STUDIO_RIGHTS_HELD_SENTENCE}`
  : summary.state.kind === "sent_back" ? "You sent this back. Nothing was shared."
   : state.decision?.outcome === "accepted" ? sharedFrom === null ? `You accepted this on ${studioDayMonth(state.decision.at, "UTC")}.` : `You shared this from ${sharedFrom} on ${studioDayMonth(state.decision.at, "UTC")}.`
    : version > 0 ? `Version ${version} is in use.` : "Nothing has been accepted yet.";
 const revision = current?.revision;
 const madeBy = revision?.generator !== undefined ? `Made by ${revision.generator.model} on ${revision.generator.provider}`
  : revision?.origin === "human_edit" && revision.author.kind === "person" && revision.author.accountId === accountId ? "Made by you" : null;
 return {
  asset, project: projectRow(project, chain, projects), name: summary.name, kind: summary.kind, kicker: `${summary.kind} · ${project.title}`,
  craft: rules && project.kind === "series" ? "Also called the series bible" : def?.craft ?? null,
  purpose: assetPurpose(asset, shown, project, noun, summary.summary),
  status: { stamp: summary.stamp, word: summary.word, line: summary.line }, assetState: summary.state, version, document, madeBy, blocks: blocksOf(asset, shown),
  pictures: attempted === null ? picturesOf(asset, shown) : [], checkedEmpty: "Nothing to check yet.", compare,
  pending: state.pending === null || call === null ? null : { proposalId: state.pending.proposalId, summary: state.pending.summary, question, accept: { enabled: why === null, why }, ifYouAccept: call.preview.lines, acceptDigest: call.acceptDigest },
  notes: state.notes.map((item) => ({
   id: item.note.id, body: item.note.body, createdAt: item.note.createdAt, state: item.state,
   answer: item.answer === null ? null : { author: item.answer.author.kind === "agent" ? "Agent" : item.answer.author.kind === "person" ? "You" : "Studio", body: item.answer.body, createdAt: item.answer.createdAt },
   mayWithdraw: item.answer === null && item.withdrawal === null && item.note.author.accountId === accountId
  })),
  versions, uses, value, callLine, viewDigest: state.viewDigest
 };
}

export async function readStudioProductionShared(rt: StudioRuntime, address: { readonly accountId: string; readonly productionId: string }, person: StudioPerson): Promise<StudioProductionSharedView> {
 owner(address.accountId, person);
 const projects = await readStudioProjects(rt.db, address.accountId), placement = projects.placements.find((item) => item.productionId === address.productionId);
 if (placement === undefined) throw new StudioSharedRefused("not_found", "This production is not placed.");
 const chain = studioProjectChain(projects, placement.projectId), layers = await loadStudioLayers(rt.db, address);
 const own = await loadStudioArtifacts(rt.db, address), effective = effectiveStudioArtifacts(own, layers);
 const cited = await citedGrants(rt.db, address.accountId, chain, address.productionId);
 const refs = effective.artifacts.flatMap((artifact) => (effective.sources.get(artifact.artifactId) ?? []).flatMap((source) => studioAssetVersionRefs(source, artifact.type)));
 const bible = layers.seriesState.find((item) => item.artifactId === "series-state");
 const groups: StudioProductionSharedView["groups"][number][] = [];
 for (const project of chain) {
  const available = await assetsAt(rt, address.accountId, project);
  const assets: StudioProductionSharedView["groups"][number]["assets"][number][] = [];
  const take = async (item: StudioSharedAssetSummary, version: number, link: boolean): Promise<void> => {
   const verified = await verifiedUses(rt, address.accountId, projects, item.asset, address.productionId);
   const stages = verified.links.filter((entry) => entry.version === version).map(({ stage }) => ({ ...stage, href: `/studio/${encodeURIComponent(address.productionId)}/${encodeURIComponent(stage.id)}` }));
   assets.push({ ...item, version, stages, link });
  };
  for (const item of available) {
   const ref = refs.find((entry) => entry.projectId === item.asset.projectId && entry.type === item.asset.type && entry.key === item.asset.key);
   const version = item.asset.type === "rights" ? (citesGrant(cited, item.asset) ? 1 : undefined) : item.asset.type === "series-state" ? introVersion(layers, item.asset) : ref?.version;
   if (version === undefined) continue;
   await take(item, version, true);
  }
  // A release keeps the Intro it pinned after the series bible drops it. That row has no asset page to link.
  const intro: StudioAssetRef = { projectId: project.projectId, type: "series-state", key: "intro" };
  const pinned = introVersion(layers, intro);
  if (pinned !== undefined && bible !== undefined && !assets.some((item) => item.asset.type === "series-state")) {
   await take(summaryOf(project, intro, studioAssetContent(intro, bible.content)!, pinned, await readStudioAssetState(rt.db, address.accountId, intro)), pinned, false);
  }
  if (assets.length) groups.push({ project: projectRow(project, studioProjectChain(projects, project.projectId), projects), assets });
 }
 const adds = own.flatMap((snapshot) => {
  if (snapshot.type === "series-state" && object(snapshot.content) && snapshot.content.scope === "episode" && typeof snapshot.content.description === "string") return [{ label: "Series continuity", text: snapshot.content.description }];
  const def = sharedAssetDefinitionOf(snapshot.type);
  if (def === undefined || snapshot.content === null) return [];
  return assetParts(snapshot, placement.projectId).map((asset) => ({ label: assetName(asset, studioAssetContent(asset, snapshot.content)!), text: "" }));
 });
 const brief = own.find((item) => item.artifactId === "brief")?.content;
 const form = object(brief) ? brief.form : null;
 const noun: StudioProductionSharedView["noun"] = form === "episodic" || form === "podcast" ? "episode" : form === "commercial" ? "commercial" : form === "film" ? "film" : "production";
 const nearest = [...chain].reverse().find((node) => node.kind === "series" || node.kind === "campaign");
 const continuity = nearest?.kind === "series" || nearest?.kind === "campaign" ? { projectId: nearest.projectId, kind: nearest.kind } : null;
 return { productionId: address.productionId, partOf: chain.map((node, index) => projectRow(node, chain.slice(0, index + 1), projects)), noun, continuity, released: layers.freeze !== null, groups, adds };
}
