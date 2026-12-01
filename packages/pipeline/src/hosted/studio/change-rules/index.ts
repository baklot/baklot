import type { ArtifactType } from "../../../../../core/src/studio/common.ts";
import { rules as audioRelation } from "./audio-relation.ts";
import { rules as audience } from "./audience.ts";
import { rules as beats } from "./beats.ts";
import { rules as brief } from "./brief.ts";
import { rules as canon } from "./canon.ts";
import { rules as captions } from "./captions.ts";
import { rules as cast } from "./cast.ts";
import { rules as claims } from "./claims.ts";
import { rules as constraints } from "./constraints.ts";
import { rules as deliverables } from "./deliverables.ts";
import { rules as destinations } from "./destinations.ts";
import { rules as directionBook } from "./direction-book.ts";
import { rules as directions } from "./directions.ts";
import { rules as editDecision } from "./edit-decision.ts";
import { rules as episodeArc } from "./episode-arc.ts";
import { rules as masterSpec } from "./master-spec.ts";
import { rules as mix } from "./mix.ts";
import { rules as passage } from "./passage.ts";
import { rules as pictureTreatment } from "./picture-treatment.ts";
import { rules as premise } from "./premise.ts";
import { rules as productionPlan } from "./production-plan.ts";
import { rules as recordingPlan } from "./recording-plan.ts";
import { rules as references } from "./references.ts";
import { rules as routing } from "./routing.ts";
import { rules as script } from "./script.ts";
import { rules as seriesState } from "./series-state.ts";
import { rules as shotContract } from "./shot-contract.ts";
import { rules as soundEdit } from "./sound-edit.ts";
import { rules as synopsis } from "./synopsis.ts";
import { rules as timeline } from "./timeline.ts";
import { rules as titles } from "./titles.ts";
import { rules as transition } from "./transition.ts";
import { rules as transitionIntent } from "./transition-intent.ts";
import { rules as treatment } from "./treatment.ts";
import { rules as voiceDirection } from "./voice-direction.ts";
import type { StudioChangeRules } from "./types.ts";
export type { StudioChangeReads, StudioChangeRuleInput, StudioChangeRules } from "./types.ts";

const RULES: Readonly<Partial<Record<ArtifactType, StudioChangeRules>>> = {
 "audio-relation": audioRelation, audience, beats, brief, canon, captions, cast, claims, constraints, deliverables, destinations,
 "direction-book": directionBook, directions, "edit-decision": editDecision, "episode-arc": episodeArc,
 "master-spec": masterSpec, mix, passage, "picture-treatment": pictureTreatment, premise,
 "production-plan": productionPlan, "recording-plan": recordingPlan, references, routing, script, "series-state": seriesState,
 "shot-contract": shotContract, "sound-edit": soundEdit, synopsis, timeline, titles,
 transition, "transition-intent": transitionIntent, treatment, "voice-direction": voiceDirection,
};

export function studioChangeRules(type: ArtifactType): StudioChangeRules | undefined {
 return Object.hasOwn(RULES, type) ? RULES[type] : undefined;
}
