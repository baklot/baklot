import { validateBrand } from "../../../../core/src/studio/documents/brand.ts";
import { validateBrief } from "../../../../core/src/studio/documents/brief.ts";
import { validateCast } from "../../../../core/src/studio/documents/cast.ts";
import { validateProduct } from "../../../../core/src/studio/documents/product.ts";
import { studioDigest, type StudioBindingState } from "./contract.ts";

/** Supplies commercial preflight only when the effective cast, product, brand and its owning project are bound. */
export function studioCommercialInputOf(state: StudioBindingState): { readonly productAnchor: string; readonly brandId: string } | undefined {
 const brief = validateBrief(state.artifacts.get("brief")?.content);
 const cast = validateCast(state.artifacts.get("cast")?.content);
 const effectiveBrand = state.artifacts.get("brand");
 const brand = validateBrand(effectiveBrand?.content);
 const layers = state.layers;
 const brandSources = layers?.sources.get("brand");
 const brandSource = brandSources?.length === 1 ? brandSources[0] : undefined;
 if (layers === undefined || !brief.valid || brief.value.form !== "commercial" || !cast.valid || !brand.valid || effectiveBrand?.type !== "brand"
  || brandSource?.layer.kind !== "project" || brandSource.keys !== "whole" || brandSource.artifactId !== "brand"
  || effectiveBrand.digest !== brandSource.digest || effectiveBrand.content === null || studioDigest(effectiveBrand.content) !== brandSource.digest) return undefined;
 const brandId = brandSource.layer.projectId;
 if (!layers.placement.chain.some((project) => project.projectId === brandId)) return undefined;
 const snapshots = layers.sourceSnapshots?.filter((snapshot) => snapshot.layer.kind === "project" && snapshot.layer.projectId === brandId
  && snapshot.artifactId === "brand" && snapshot.type === "brand" && snapshot.revision === brandSource.revision && snapshot.digest === brandSource.digest);
 if (snapshots?.length !== 1 || snapshots[0]!.content === null || studioDigest(snapshots[0]!.content) !== brandSource.digest) return undefined;
 for (const member of cast.value.members) {
  if (member.role !== "product" || typeof member.geometryReference === "string") continue;
  const artifactId = member.geometryReference.artifactId;
  const snapshot = state.artifacts.get(artifactId);
  const product = validateProduct(snapshot?.content);
  if (snapshot?.type === "product" && product.valid && artifactId === `product/${product.value.id}`) return { productAnchor: artifactId, brandId };
 }
 return undefined;
}
