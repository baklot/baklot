import type { Brand } from "../../../../core/src/studio/documents/brand.ts";
import type { Cast } from "../../../../core/src/studio/documents/cast.ts";
import type { Product } from "../../../../core/src/studio/documents/product.ts";
import type { BrandKit } from "../../../../gates/src/brand-compliance.ts";
import type { ProductAnchor } from "../../../../gates/src/product-anchor.ts";
import type { Json } from "../production-state.ts";
import { studioDigest, type StudioInstrumentCheck } from "./contract.ts";
export { studioCommercialInputOf } from "./commercial-input.ts";

/** Adapts an effective brand; the client identity comes from the production's placement. */
export function brandKitOf(brand: Brand, pathOf: (digest: string) => string, requiredMarkFrames: readonly number[], frameWidthPx: number, brandId: string): BrandKit {
 const mark = brand.marks[0];
 if (brandId.trim() === "" || mark === undefined || !Number.isFinite(frameWidthPx) || frameWidthPx <= 0
  || requiredMarkFrames.some((frame) => !Number.isSafeInteger(frame) || frame < 0)) throw new Error("brand measurement facts are unavailable");
 return { brandId, palette: Object.fromEntries(brand.palette.map((color) => [color.name, color.hex])), markPath: pathOf(mark.vector.digest),
  minMarkCoveragePct: mark.minWidthPx / frameWidthPx * 100, requiredMarkFrames };
}

/** Adapts only the real photos and physical dimensions in the effective product document. */
export function productAnchorOf(product: Product, pathOf: (digest: string) => string): ProductAnchor {
 const { widthMm, heightMm, tolerancePercent } = product.size;
 if (!Number.isFinite(widthMm) || !Number.isFinite(heightMm) || !Number.isFinite(tolerancePercent)
  || widthMm <= 0 || heightMm <= 0 || tolerancePercent <= 0 || tolerancePercent > 50 || product.photos.length === 0) {
  throw new Error("product measurement facts are unavailable");
 }
 const ratio = widthMm / heightMm;
 const tolerance = tolerancePercent / 100;
 return { productId: product.id, category: "client_product", referenceImagePaths: product.photos.map((photo) => pathOf(photo.digest)),
  aspectRatioRange: [ratio * (1 - tolerance), ratio * (1 + tolerance)], prohibitedForms: product.neverShow };
}

export { voiceContinuityOf, type StudioVoiceOperation, type StudioVoiceSpeaker } from "./voice-continuity-check.ts";
