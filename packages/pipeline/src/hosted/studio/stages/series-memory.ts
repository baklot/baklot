import { validateCanon } from "../../../../../core/src/studio/documents/canon.ts";
import { validateCast } from "../../../../../core/src/studio/documents/cast.ts";
import { validateIdent } from "../../../../../core/src/studio/documents/ident.ts";
import { validateProduct } from "../../../../../core/src/studio/documents/product.ts";
import { validateReferences } from "../../../../../core/src/studio/documents/references.ts";
import { validateSeriesState } from "../../../../../core/src/studio/documents/series-state.ts";
import { STUDIO_SHARED_ASSETS } from "../../../../../core/src/studio/shared-assets.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import { studioNothingMade } from "../stage-view.ts";
import { genericStage, type StudioStageContext, type StudioStageModule } from "./generic.ts";

function joinNames(names: readonly string[]): string {
 if (names.length < 2) return names[0] ?? "";
 return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function campaignRows(ctx: StudioStageContext): readonly (readonly [string, string])[] {
 const placement = ctx.placement;
 const layers = ctx.binding.layers;
 if (placement === null || layers === undefined) throw new StateValueIntegrityError("campaign has no bound placement");
 const carried: string[] = [];
 const otherShared = new Set<string>();
 const additions: string[] = [];
 let brand: string | null = null;
 const products: string[] = [];
 for (const [id, artifact] of ctx.binding.artifacts) {
  const sources = layers.sources.get(id);
  if (sources === undefined) continue;
  const inheritedSources = sources.filter((source) => source.layer.kind !== "production");
  const own = sources.filter((source) => source.layer.kind === "production");
  const inherited = inheritedSources.length > 0;
  const inheritedKeys = new Set(inheritedSources.flatMap((source) => source.keys === "whole" ? [] : source.keys));
  const ownKeys = new Set(own.flatMap((source) => source.keys === "whole" ? [] : source.keys));
  if (artifact.type === "brand" && inherited) {
   const source = inheritedSources.length === 1 ? inheritedSources[0] : undefined;
   const ownerId = source?.layer.kind === "project" ? source.layer.projectId : null;
   const owner = placement.chain.find((project) => project.projectId === ownerId);
   if (owner === undefined) throw new StateValueIntegrityError("brand has no owning project in the placement");
   brand = owner.title;
  }
  if (artifact.type === "product") {
   const parsed = validateProduct(artifact.content);
   if (!parsed.valid) throw new StateValueIntegrityError("invalid bound product");
   if (inherited) products.push(`the ${parsed.value.name}`);
   if (own.length > 0) additions.push(parsed.value.name);
  } else if (artifact.type === "ident" && inherited) {
   const parsed = validateIdent(artifact.content);
   if (!parsed.valid) throw new StateValueIntegrityError("invalid bound ident");
   otherShared.add(`the ${parsed.value.name}`);
  } else if (artifact.type === "direction-book") {
   if (inherited) otherShared.add("the look");
   if (own.length > 0) additions.push("Look");
  } else if (artifact.type === "cast") {
   const parsed = validateCast(artifact.content);
   if (!parsed.valid) throw new StateValueIntegrityError("invalid bound cast");
   for (const member of parsed.value.members) {
    if (inheritedKeys.has(member.id)) otherShared.add(member.name);
    if (ownKeys.has(member.id)) additions.push(member.name);
   }
  } else if (artifact.type === "canon") {
   const parsed = validateCanon(artifact.content);
   if (!parsed.valid) throw new StateValueIntegrityError("invalid bound canon");
   for (const entry of parsed.value.entries) {
    if (inheritedKeys.has(entry.key)) otherShared.add(`the ${STUDIO_SHARED_ASSETS.types.canon.domains[entry.domain].name.toLowerCase()}`);
    if (ownKeys.has(entry.key)) additions.push(entry.key);
   }
  } else if (artifact.type === "references") {
   const parsed = validateReferences(artifact.content);
   if (!parsed.valid) throw new StateValueIntegrityError("invalid bound references");
   if (inheritedKeys.size > 0) otherShared.add("the sources");
   additions.push(...parsed.value.entries.filter((entry) => ownKeys.has(entry.id)).map((entry) => entry.id));
  }
 }
 if (brand !== null) carried.push(`${brand}${brand.endsWith("s") ? "'" : "'s"} brand`);
 carried.push(...products.sort());
 carried.push(...[...otherShared].sort());
 additions.sort();
 return [
  ["Carried", carried.length === 0 ? "Nothing is shared with this piece yet." : `This piece carries ${joinNames(carried)}.`],
  ["This piece adds", additions.length === 0 ? "Nothing yet." : joinNames(additions)],
 ];
}

export const stage: StudioStageModule = {
 async made(ctx) {
  if (ctx.placement === null) return genericStage.made(ctx);
  if (ctx.placement.continuity === "campaign") {
   return { kind: "document", madeBy: ctx.madeBy, blocks: [{ type: "rows", rows: campaignRows(ctx) }] };
  }
  if (ctx.placement.continuity !== "series") return studioNothingMade();
  const bible = ctx.binding.series?.artifacts.get("series-state")?.content;
  const episode = ctx.binding.artifacts.get("series-state")?.content;
  const parsedBible = bible == null ? null : validateSeriesState(bible);
  const parsedEpisode = episode == null ? null : validateSeriesState(episode);
  if (parsedBible !== null && (!parsedBible.valid || parsedBible.value.scope !== "series")) throw new StateValueIntegrityError("invalid bound series bible");
  if (parsedEpisode !== null && !parsedEpisode.valid) throw new StateValueIntegrityError("invalid bound episode state");
  if (parsedBible?.valid && parsedBible.value.scope === "series" && parsedBible.value.seriesId !== ctx.placement.seriesId) throw new StateValueIntegrityError("bound bible is not the nearest series");
  if (parsedEpisode?.valid && parsedEpisode.value.scope === "episode" && parsedEpisode.value.seriesId !== ctx.placement.seriesId) throw new StateValueIntegrityError("episode is not in the nearest series");
  const fixed = parsedBible?.valid && parsedBible.value.scope === "series" && parsedBible.value.elements.some((element) => element.role === "fixed");
  const description = parsedEpisode?.valid && parsedEpisode.value.scope === "episode" ? parsedEpisode.value.description : "Nothing yet.";
  return {
   kind: "document", madeBy: ctx.madeBy,
   blocks: [{ type: "rows", rows: [
    ["Carried", fixed ? "The fixed parts of the frame are the same in every episode." : "Nothing is fixed for every episode yet."],
    ["This episode adds", description],
   ] }],
  };
 },
};
