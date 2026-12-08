import type { CatalogEntry, Fact } from "../../../../core/src/provider-catalog-entry.ts";
import { atlasRequestShape } from "../../../../core/src/atlas-request-shape.ts";
import { kieRequestShape } from "../../../../core/src/kie-request-shape.ts";
import { oxenRequestShape } from "../../../../core/src/oxen-request-shape.ts";
import { sandRequestShape } from "../../../../core/src/sand-request-shape.ts";
import { elevenLabsRequestShape } from "../../../../core/src/elevenlabs-request-shape.ts";
import { falRequestShape } from "../../../../core/src/fal-request-shape.ts";
import type { StudioGenerationRequest, StudioMediaRequestDraft } from "./contract.ts";
import { loadStudioPack } from "./pack/load.ts";

export type StudioRequestShapeResult = { readonly usable: true } | { readonly usable: false; readonly reason: string };

/** A missing fact is unknown, never permission to send a request the offer cannot represent. */
export function studioRequestShape(entry: CatalogEntry, draft?: StudioMediaRequestDraft | StudioGenerationRequest | null): StudioRequestShapeResult {
 const shape = entry.requestShape;
 const dependent = shape !== undefined || ((entry.provider === "atlasCloud" || entry.provider === "fal" || entry.provider === "kie" || entry.provider === "elevenLabs" || entry.provider === "oxen" || entry.provider === "sand") && entry.operationClasses.some((item) => item === "shot-still" || item === "shot-video" || item === "poc-study" || item === "board-study" || item === "still-edit" || item === "shot-edit" || item === "model-3d" || item === "scratch-narration" || item === "final-voice" || item === "sound-effect" || item === "lip-sync" || item === "score" || item === "temp-score"));
 if (!draft) return dependent ? { usable: false, reason: "depends_on_request" } : { usable: true };
 if (entry.provider === "atlasCloud") {
  const atlas = atlasRequestShape(entry, draft);
  if (!atlas.usable) return atlas;
 }
 if (entry.provider === "oxen") {
  const oxen = oxenRequestShape(entry, draft, loadStudioPack().code.providerData.oxen);
  if (!oxen.usable) return oxen;
 }
 if (entry.provider === "sand") {
  const sand = sandRequestShape(entry, draft);
  if (!sand.usable) return sand;
 }
 if (entry.provider === "elevenLabs") {
  const elevenLabs = elevenLabsRequestShape(entry, draft);
  if (!elevenLabs.usable) return elevenLabs;
 }
 if (entry.provider === "kie") {
  const kie = kieRequestShape(entry, draft);
  if (!kie.usable) return kie;
 }
 if (entry.provider === "fal") {
  const fal = falRequestShape(entry, draft);
  if (!fal.usable) return fal;
 }
 if (!("kind" in draft)) return entry.provider === "atlasCloud" || entry.provider === "oxen" || entry.provider === "sand" || entry.provider === "kie" || entry.provider === "fal" ? { usable: true } : { usable: false, reason: "generation_shape_unavailable" };
 const allows = (fact: Fact<boolean> | undefined): boolean => fact !== undefined && "value" in fact && fact.value;
 if ((draft.kind === "image_edit" || draft.kind === "video_edit") && draft.area !== null && !allows(shape?.editArea)) return { usable: false, reason: "editArea" };
 if (draft.kind === "image_edit" && (entry.provider === "atlasCloud" || entry.provider === "fal") && !allows(shape?.editInput)) return { usable: false, reason: "editInput" };
 if (draft.kind === "mesh") {
  if (shape?.maxImages === undefined || draft.images.length > shape.maxImages.value || draft.images.length < 1) return { usable: false, reason: "maxImages" };
  if (!draft.textured && !allows(shape.untextured)) return { usable: false, reason: "untextured" };
 }
 if (draft.kind === "music" && shape?.instrumental !== undefined && (!("value" in shape.instrumental) || shape.instrumental.value !== draft.instrumental)) return { usable: false, reason: "instrumental" };
 if (draft.kind === "speech" && entry.provider === "atlasCloud" && shape?.voiceModel?.value !== entry.model) return { usable: false, reason: "voiceModel" };
 return { usable: true };
}
