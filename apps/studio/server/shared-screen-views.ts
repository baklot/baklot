import { STUDIO_PROJECT_MAX_DEPTH, studioProjectKindSchema } from "../../../packages/core/src/studio/projects.ts";
import { studioDayMonth, studioMoney } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import type { StudioAssetView, StudioProductionSharedView, StudioProjectRow, StudioProjectView, StudioSharedAssetSummary, StudioSharedLibraryView } from "../../../packages/pipeline/src/hosted/studio/shared-views.ts";
import type { StudioProductionLibraryItem, StudioProductionLibraryView } from "../../../packages/pipeline/src/hosted/studio/production-library.ts";
import type { AssetScreenView, ProductionLibraryView, ProductionSharedView, ProjectScreenView, SharedAsset, SharedLibraryView, SharedPlace, SharedProject } from "../web/api-shared.ts";
import type { StudioAssetRef } from "../../../packages/core/src/studio/asset-ref.ts";
import type { StudioAssetMaking } from "../../../packages/pipeline/src/hosted/studio/asset-new.ts";
import { studioDigest } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { STUDIO_SHARED_ASSETS } from "../../../packages/core/src/studio/shared-assets.ts";
import type { StudioSharedWorkBrief } from "../../../packages/pipeline/src/hosted/studio/shared-work.ts";

function sharedProject(project: StudioProjectRow): SharedProject {
 return { projectId: project.projectId, kind: project.kind, title: project.title, kindWord: project.kindWord, placeName: project.placeName };
}
function sharedAsset(asset: StudioSharedAssetSummary): SharedAsset {
 return { asset: asset.asset, name: asset.name, kindLabel: asset.kind, line: asset.summary || null, state: asset.state, usedBy: asset.usedBy };
}

/** Screen records contain only the data the server read, including an unknown rather than a guessed use count. */
export function projectScreenView(view: StudioProjectView): ProjectScreenView {
 return {
  project: sharedProject(view.project), ancestors: view.ancestors.map(sharedProject), lead: view.lead || null, spend: { line: view.spend.line },
  continuity: view.continuityDetails, inside: view.children.map((project) => ({ project: sharedProject(project), meta: project.meta })),
  episodes: view.episodes, pieces: view.pieces, productions: view.productions, shared: view.shared.map(sharedAsset),
  above: view.ancestorAssets.map((group) => ({ from: sharedProject(group.project), assets: group.assets.map(sharedAsset) })),
  below: view.descendantAssetCounts.map((group) => ({ place: sharedProject(group.project), count: group.count })),
  newProject: view.ancestors.length + 1 >= STUDIO_PROJECT_MAX_DEPTH ? null : { kinds: studioProjectKindSchema.options.filter((kind) => kind !== "client") },
 };
}

export function sharedLibraryScreenView(view: StudioSharedLibraryView): SharedLibraryView {
 const byId = new Map(view.places.map((place) => [place.projectId, place]));
 const place = (entry: StudioProjectRow): SharedPlace => {
  const above: SharedProject[] = [];
  let parent = entry.parentId;
  while (parent !== null && parent !== view.client.projectId) {
   const item = byId.get(parent);
   if (item === undefined) throw new Error("shared library parent is missing");
   above.unshift(sharedProject(item)); parent = item.parentId;
  }
  return { ...sharedProject(entry), above };
 };
 return { client: sharedProject(view.client), kinds: view.kinds, kind: view.kind === "All" ? null : view.kind, where: view.where === "All" ? null : view.where,
  places: view.places.map(place), parts: view.groups.map((group) => ({ place: place(group.project), assets: group.assets.map(sharedAsset) })) };
}

export function assetScreenView(view: StudioAssetView, hasPasskey: boolean, image: AssetScreenView["image"], accountId: string, recompileWaiting: number): AssetScreenView {
 const call: AssetScreenView["call"] = view.pending !== null ? { kind: "decide", question: view.pending.question, proposalId: view.pending.proposalId, acceptDigest: view.pending.acceptDigest, accept: view.pending.accept }
  : view.assetState.kind === "sent_back" ? { kind: "sent_back", line: view.callLine }
   : { kind: "made", line: view.callLine, mayAsk: view.asset.type !== "rights" && view.assetState.kind !== "withdrawn" };
 const money = (amount: number | null): string | null => amount === null ? null : studioMoney(amount);
 return {
  accountId, asset: view.asset, name: view.name, kindLabel: view.kind, holder: sharedProject(view.project), craft: view.craft, purpose: view.purpose,
  state: view.assetState, call, madeBy: view.madeBy, blocks: view.blocks, image,
  checked: { tools: [], reads: [], empty: view.checkedEmpty, toolsEmpty: "No tool measures this.", agentsEmpty: "No agent has read this yet." }, files: [],
  versions: view.versions.map((entry) => ({ version: entry.version, day: studioDayMonth(entry.createdAt, "UTC"), summary: entry.summary })),
  compare: view.compare, uses: view.value.links, ifYouAccept: view.pending?.ifYouAccept ?? [],
  notes: view.notes.map((note) => ({ id: note.id, author: "You", when: studioDayMonth(note.createdAt, "UTC"), body: note.body, state: note.state,
   answer: note.answer === null ? null : { author: note.answer.author, when: studioDayMonth(note.answer.createdAt, "UTC"), body: note.answer.body, version: null }, mayWithdraw: note.mayWithdraw })),
  withdraw: view.asset.type === "rights" && view.assetState.kind !== "withdrawn" ? { hasPasskey } : null,
  value: { cost: money(view.value.actualCostMicros), uses: view.value.verifiedProductions, costPerUse: money(view.value.costPerUseMicros), avoided: money(view.value.avoidedMicros),
   versions: view.value.versions.map((entry) => ({ version: entry.version, uses: entry.verifiedProductions, cost: money(entry.actualCostMicros) })) },
  making: null,
  recompileWaiting,
  viewDigest: view.viewDigest,
 };
}

/** A made asset before any version exists: its page shows the make, read from its make record and the quote it has. */
export function makingScreenView(accountId: string, asset: StudioAssetRef, holder: SharedProject, making: StudioAssetMaking, fileName: string | null, hasPasskey: boolean): AssetScreenView {
 const fee = making.fee, record = making.record;
 const quote = fee === null ? null : { revision: fee.revision, maximumMicros: fee.maximumMicros, provider: fee.provider, model: fee.model, why: making.why, quotedOn: studioDayMonth(new Date(fee.quotedAtMs).toISOString(), "UTC"), catalogRevision: fee.catalogRevision };
 const again = making.retry ? { holderId: record.projectId, kind: record.kind, name: record.name, words: record.words, file: record.file } : null;
 return {
  accountId, asset, name: record.name, kindLabel: "Characters & voices", holder, craft: null,
  purpose: "A character in this cast, made from the client's own reference image.", state: { kind: "making", status: making.status },
  call: { kind: "made", line: "", mayAsk: false }, madeBy: null, blocks: [], image: null,
  checked: { tools: [], reads: [], empty: "Nothing to check yet.", toolsEmpty: "No tool measures this.", agentsEmpty: "No agent has read this yet." },
  files: fileName === null ? [] : [{ name: fileName, line: `Added by you, ${studioDayMonth(new Date(record.createdAtMs).toISOString(), "UTC")}` }],
  versions: [], compare: null, uses: [], ifYouAccept: [], notes: [], withdraw: null, value: null, recompileWaiting: 0,
  making: { actionId: record.actionId, status: making.status, version: making.version, quote, held: making.held, hasPasskey, again },
  viewDigest: studioDigest({ asset, actionId: record.actionId, status: making.status, version: making.version, held: making.held, quote }),
 };
}

/** A request queued for the connected assistant, before its first proposal: the page says it is being made, in the mock's words. */
export function queuedScreenView(accountId: string, asset: StudioAssetRef, holder: SharedProject, brief: StudioSharedWorkBrief, hasPasskey: boolean): AssetScreenView {
 const request = brief.request;
 const name = request?.name ?? asset.key;
 return {
  accountId, asset, name, kindLabel: STUDIO_SHARED_ASSETS.kinds.find((entry) => entry.id === request?.kind)?.label ?? "Shared asset", holder, craft: null,
  purpose: request?.words ?? "A shared asset your assistant is making.", state: { kind: "making", status: "queued" },
  call: { kind: "made", line: "", mayAsk: false }, madeBy: null, blocks: [], image: null,
  checked: { tools: [], reads: [], empty: "Nothing to check yet.", toolsEmpty: "No tool measures this.", agentsEmpty: "No agent has read this yet." },
  files: (request?.files ?? []).map((file) => ({ name: file.name, line: `Added by you, ${studioDayMonth(brief.createdAt, "UTC")}` })),
  versions: [], compare: null, uses: [], ifYouAccept: [], notes: [], withdraw: null, value: null, recompileWaiting: 0,
  making: { actionId: brief.workId, status: "queued", version: 1, quote: null, held: null, hasPasskey, again: null },
  viewDigest: studioDigest({ asset, workId: brief.workId, status: "queued" }),
 };
}

export function productionSharedScreenView(view: StudioProductionSharedView): ProductionSharedView {
 return { productionId: view.productionId, partOf: view.partOf.map(sharedProject), noun: view.noun, continuity: view.continuity, released: view.released,
  groups: view.groups.map((group) => ({ from: sharedProject(group.project), assets: group.assets.map((item) => ({ asset: item.asset, name: item.name, version: item.version, state: item.state, usedOn: item.stages.map(({ id, label }) => ({ id, label })), link: item.link })) })), adds: view.adds };
}

/** Match the exact media a stage's scope shows, never a different row that happens to share its bytes. */
export function libraryMediaKey(stageId: string, media: { readonly artifactId: string; readonly revision: number; readonly digest: string }): string {
 return JSON.stringify([stageId, media.artifactId, media.revision, media.digest]);
}

/** The owner's rows play from the Library media route. A delegate's rows play only from the stage media URL their scoped stage view authorized. */
export function productionLibraryScreenView(view: StudioProductionLibraryView, owner: boolean, stageUrls: ReadonlyMap<string, string> = new Map()): ProductionLibraryView {
 const urlOf = (item: StudioProductionLibraryItem): string => {
  if (owner) return `/api/studio/productions/${encodeURIComponent(view.productionId)}/library/media/${item.media.digest.slice(7)}?${new URLSearchParams({ artifact: item.media.artifactId, revision: String(item.media.revision) })}`;
  const url = item.stage === null ? undefined : stageUrls.get(libraryMediaKey(item.stage.id, item.media));
  if (url === undefined) throw new Error("a delegate's library row has no authorized stage media URL");
  return url;
 };
 return { productionId: view.productionId, kinds: view.kinds.filter((kind) => kind.id !== "all"), kind: view.kind === "all" ? null : view.kind,
  items: view.items.map((item) => ({ artifactId: item.artifactId, kind: item.kind, caption: item.caption, text: item.text, details: item.details, model: item.model,
   settled: owner && item.settledMicros !== null ? studioMoney(item.settledMicros) : null, stage: item.stage === null ? null : { id: item.stage.id, label: item.stage.label },
   held: item.held, media: item.held === null ? { kind: item.media.kind, url: urlOf(item) } : null })) };
}
