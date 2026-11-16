import { validateBrand } from "../../../../core/src/studio/documents/brand.ts";
import { validateBrief } from "../../../../core/src/studio/documents/brief.ts";
import { validateCast } from "../../../../core/src/studio/documents/cast.ts";
import { validateProduct } from "../../../../core/src/studio/documents/product.ts";
import type { StudioBindingState } from "./contract.ts";

/** Supplies commercial preflight only when the effective cast, product, brand and client are all bound. */
export function studioCommercialInputOf(state: StudioBindingState): { readonly productAnchor: string; readonly brandId: string } | undefined {
 const brief = validateBrief(state.artifacts.get("brief")?.content);
 const cast = validateCast(state.artifacts.get("cast")?.content);
 const brand = validateBrand(state.artifacts.get("brand")?.content);
 const clientId = state.layers?.placement.clientId;
 if (!brief.valid || brief.value.form !== "commercial" || !cast.valid || !brand.valid || clientId === undefined) return undefined;
 for (const member of cast.value.members) {
  if (member.role !== "product" || typeof member.geometryReference === "string") continue;
  const artifactId = member.geometryReference.artifactId;
  const snapshot = state.artifacts.get(artifactId);
  const product = validateProduct(snapshot?.content);
  if (snapshot?.type === "product" && product.valid && artifactId === `product/${product.value.id}`) return { productAnchor: artifactId, brandId: clientId };
 }
 return undefined;
}
