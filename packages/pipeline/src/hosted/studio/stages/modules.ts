import { creativeStationSchema, type CreativeStation, type StudioMedium } from "../../../../../core/src/studio/common.ts";
import { STUDIO_AUDIO_STAGE_MODULES } from "../audio/stages/index.ts";
import { registerStudioHostedPriceGate } from "../price-gate.ts";
import type { StudioStageModule } from "./generic.ts";
import { STUDIO_STAGE_MODULES } from "./index.ts";

/**
 * Additional documents read by stage renderers beyond their bound artifacts. Patterns name the
 * actual input documents, not every document in the production. Effective sources are resolved
 * by the stage consent projection. @audio-plan selects its compiled contract documents;
 * @transcripts selects current take transcripts; @series selects the bound series layer;
 * @current-recordings limits bound recording and transcript artifacts to the current takes.
 */
export const STUDIO_STAGE_DOCUMENT_INPUTS: Readonly<Record<CreativeStation, readonly string[]>> = {
  "animatic": [], "archive": [], "audience": [], "beat-map": ["script"], "bridges": ["animatic", "production-plan", "reel/takes"],
  "brief": [], "claims": ["references"], "constitution": [], "constraints": [], "continuity": [],
  "cut": [], "cut-review": [], "deliverable-intent": [], "destinations": [],
  "dialogue-voice": ["script", "cast"], "direction-book": ["directions", "premise", "constraints", "poc-study/*"],
  "directions": [], "episode-arc": [], "master-spec": [], "mix": [], "package": [], "pages": ["constraints"],
  "people": [], "picture": [], "premise": [], "proof-of-concept": [], "qc": [], "references": [],
  "release": [], "score": [], "screening": ["animatic"], "script-review": [],
  "series-memory": ["series-state", "brand", "product", "ident", "direction-book", "cast", "canon", "references", "@series"],
  "shot-plan": ["script", "constraints"], "shot-review": ["reel/takes"], "sound": [], "sound-edit": [],
  "sources": [], "storyboard": ["script", "constraints", "shot-contract/*", "board", "board-study/*"],
  "synopsis": [], "takes": [], "titles-captions": [], "treatment": [], "voice": [],
};

const AUDIO_PLAN_DOCUMENTS = ["@audio-plan"] as const;
export const STUDIO_AUDIO_STAGE_DOCUMENT_INPUTS: Readonly<Partial<Record<CreativeStation, readonly string[]>>> = {
  "shot-plan": AUDIO_PLAN_DOCUMENTS,
  bridges: [...AUDIO_PLAN_DOCUMENTS, "animatic"],
  screening: ["animatic"],
  voice: [...AUDIO_PLAN_DOCUMENTS, "recording-set", "@transcripts", "@current-recordings"],
  sources: [...AUDIO_PLAN_DOCUMENTS, "source/*", "recording/*/*"],
  pages: ["constraints", "@transcripts"],
};

export function studioStageDocumentInputs(id: CreativeStation, medium: StudioMedium): readonly string[] {
  return (medium === "audio" ? STUDIO_AUDIO_STAGE_DOCUMENT_INPUTS[id] : undefined) ?? STUDIO_STAGE_DOCUMENT_INPUTS[id];
}

/** The module of a stage for a production's medium: the sound module when one exists, otherwise the ordinary one. */
export function studioStageModuleFor(id: CreativeStation, medium: StudioMedium): StudioStageModule {
  return (medium === "audio" ? STUDIO_AUDIO_STAGE_MODULES[id] : undefined) ?? STUDIO_STAGE_MODULES[id];
}

/**
 * Whether a stage's hosted agent work waits for the owner's confirmed price (the editorial price gate). Derived from the stage modules of both
 * mediums, so a stage cannot hold a hosted model path without saying how it is priced: a module confirms its price when its review copy is made
 * by a separate owner (`reviewSourceDeferred`: the editorial stages) or when it says so (`confirmsHostedPrice`: Transitions).
 */
export function studioStageConfirmsHostedPrice(id: CreativeStation): boolean {
  return [STUDIO_STAGE_MODULES[id], STUDIO_AUDIO_STAGE_MODULES[id]].some((module) => module?.reviewSourceDeferred === true || module?.confirmsHostedPrice === true);
}

registerStudioHostedPriceGate((stageId) => creativeStationSchema.safeParse(stageId).success && studioStageConfirmsHostedPrice(stageId as CreativeStation));
