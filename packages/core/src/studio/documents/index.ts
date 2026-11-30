/**
 * The document registry (Phase C1 slice S7). The artifact store accepts a document revision only when its type has a
 * validator here; a type not listed is refused. Most document types use their studio mirror, `production-plan` uses the plan v3
 * mirror, and `routing` uses the routing record validator, which adds the pin refinement the schema cannot state.
 */
import { validateProductionPlanV3 } from "../../production-plan-v3.ts";
import { validateProductionPlan } from "../../production-plan.ts";
import { validateRoutingRecord } from "../../routing-record.ts";
import type { ArtifactType } from "../common.ts";
import { validateAudience } from "./audience.ts";
import { validateAudioRelation } from "./audio-relation.ts";
import { validateBeats } from "./beats.ts";
import { validateBrand } from "./brand.ts";
import { validateBrief } from "./brief.ts";
import { validateCanon } from "./canon.ts";
import { validateCaptions } from "./captions.ts";
import { validateCast } from "./cast.ts";
import { validateClaims } from "./claims.ts";
import { validateConstraints } from "./constraints.ts";
import { validateDeliverables } from "./deliverables.ts";
import { validateCurrentDeliveryManifest } from "./delivery-manifest.ts";
import { validateDestinations } from "./destinations.ts";
import { validateDirectionBook } from "./direction-book.ts";
import { validateDirections } from "./directions.ts";
import { validateEditDecision } from "./edit-decision.ts";
import { validateEpisodeArc } from "./episode-arc.ts";
import { validateMasterSpec } from "./master-spec.ts";
import { validateIdent } from "./ident.ts";
import { validateMix } from "./mix.ts";
import { validatePassage } from "./passage.ts";
import { validatePictureTreatment } from "./picture-treatment.ts";
import { validatePremise } from "./premise.ts";
import { validateProduct } from "./product.ts";
import { validateReferences } from "./references.ts";
import { validateRecordingPlan } from "./recording-plan.ts";
import { validateRecordingSet } from "./recording-set.ts";
import { validateScript } from "./script.ts";
import { validateSeriesState } from "./series-state.ts";
import { validateShotContract } from "./shot-contract.ts";
import { validateSoundEdit } from "./sound-edit.ts";
import { validateSynopsis } from "./synopsis.ts";
import { validateTimeline } from "./timeline.ts";
import { validateTitles } from "./titles.ts";
import { validateTranscript } from "./transcript.ts";
import { validateStoredTransition, validateTransition, type Transition } from "./transition.ts";
import { validateStoredTransitionIntent, validateTransitionIntent } from "./transition-intent.ts";
import { validateTreatment } from "./treatment.ts";
import { validateVoiceDirection } from "./voice-direction.ts";
import type { StudioValidationResult } from "../validation.ts";

/** A JSON value as the store holds it. A validated document is stored as the authored value, never as a parsed copy. */
export type StudioDocumentValue = null | boolean | number | string | StudioDocumentValue[] | { [key: string]: StudioDocumentValue };

export type StudioDocumentValidator = (value: unknown) => StudioValidationResult<StudioDocumentValue>;

type Failure = { readonly field: string; readonly reason: string };

/** A mirror result: a success, or the failures of a refusal. The routing validator returns its record on success, not a value. */
type MirrorResult = { readonly valid: true } | { readonly valid: false; readonly failures: readonly Failure[] };

function registered(validate: (value: unknown) => MirrorResult): StudioDocumentValidator {
  return (value) => {
    const result = validate(value);
    if (result.valid) return { valid: true, value: value as StudioDocumentValue, failures: [] };
    return { valid: false, failures: result.failures.map(({ field, reason }) => ({ field, reason })) };
  };
}

/** The plan as it is read: a plan of either medium, with every rule an earlier revision was held to. */
function validateProductionPlanStored(value: unknown): MirrorResult {
  return value !== null && typeof value === "object" && "medium" in value && value.medium === "audio"
    ? validateProductionPlan(value)
    : validateProductionPlanV3(value);
}

/**
 * The plan as it is written: the stored rules, and an embedded transition carries an audio overlap only for a J-cut or an L-cut
 * (the strict-on-write rule of the transition document, L-IJ 5.1). A stored plan that carries one elsewhere still reads.
 */
function validateProductionPlanForWrite(value: unknown): MirrorResult {
  const result = validateProductionPlanStored(value);
  if (!result.valid || value === null || typeof value !== "object" || !("transitions" in value) || !Array.isArray(value.transitions)) return result;
  const failures: Failure[] = [];
  value.transitions.forEach((item, index) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return;
    const { audioRelation, audioOverlapFrames } = item as { audioRelation?: unknown; audioOverlapFrames?: unknown };
    if (audioOverlapFrames !== undefined && !carriesAudioOverlap(audioRelation)) {
      failures.push({ field: `transitions[${index}].audioOverlapFrames`, reason: "allowed only for a J-cut and an L-cut" });
    }
  });
  return failures.length === 0 ? result : { valid: false, failures };
}

/** An audio overlap means something only for a J-cut and an L-cut (L-IJ 5.1). */
export function carriesAudioOverlap(audioRelation: unknown): boolean {
  return audioRelation === "j_cut" || audioRelation === "l_cut";
}

/**
 * A stored contract transition as a plan carries it. An earlier release stored an overlap on a relation that has none; the plan leaves
 * that overlap out. The source document keeps its bytes and its ref, so this projects a copy and never rewrites the source.
 */
export function planTransitionOf(transition: Transition): Transition {
  if (transition.audioOverlapFrames === undefined || carriesAudioOverlap(transition.audioRelation)) return transition;
  const { audioOverlapFrames: _overlap, ...planned } = transition;
  return planned;
}

const VALIDATORS: Readonly<Partial<Record<ArtifactType, StudioDocumentValidator>>> = {
  brief: registered(validateBrief),
  "audio-relation": registered(validateAudioRelation),
  brand: registered(validateBrand),
  audience: registered(validateAudience),
  constraints: registered(validateConstraints),
  deliverables: registered(validateDeliverables),
  "delivery-manifest": registered(validateCurrentDeliveryManifest),
  destinations: registered(validateDestinations),
  premise: registered(validatePremise),
  directions: registered(validateDirections),
  canon: registered(validateCanon),
  captions: registered(validateCaptions),
  cast: registered(validateCast),
  references: registered(validateReferences),
  "series-state": registered(validateSeriesState),
  synopsis: registered(validateSynopsis),
  treatment: registered(validateTreatment),
  "episode-arc": registered(validateEpisodeArc),
  beats: registered(validateBeats),
  script: registered(validateScript),
  claims: registered(validateClaims),
  "direction-book": registered(validateDirectionBook),
  ident: registered(validateIdent),
  product: registered(validateProduct),
  transition: registered(validateTransition),
  passage: registered(validatePassage),
  "picture-treatment": registered(validatePictureTreatment),
  "recording-plan": registered(validateRecordingPlan),
  "recording-set": registered(validateRecordingSet),
  "shot-contract": registered(validateShotContract),
  "voice-direction": registered(validateVoiceDirection),
  timeline: registered(validateTimeline),
  transcript: registered(validateTranscript),
  "transition-intent": registered(validateTransitionIntent),
  titles: registered(validateTitles),
  "sound-edit": registered(validateSoundEdit),
  "edit-decision": registered(validateEditDecision),
  "master-spec": registered(validateMasterSpec),
  mix: registered(validateMix),
  "production-plan": registered(validateProductionPlanForWrite),
  routing: registered(validateRoutingRecord),
};

/** The validator for a document type, or undefined when the store must refuse the type as a document. */
export function studioDocumentValidator(type: ArtifactType): StudioDocumentValidator | undefined {
  return Object.hasOwn(VALIDATORS, type) ? VALIDATORS[type] : undefined;
}

/**
 * Documents a stricter rule has since refused as new writes but that earlier productions already hold. A document of one of these types is read
 * with the rules it was written under; every other type is read with the validator that guards writes.
 */
const STORED_VALIDATORS: Readonly<Partial<Record<ArtifactType, StudioDocumentValidator>>> = {
  transition: registered(validateStoredTransition),
  "production-plan": registered(validateProductionPlanStored),
  "transition-intent": registered(validateStoredTransitionIntent),
};

/** The validator a stored document is read with: the stored rules where a type has them, otherwise the write validator. */
export function studioStoredDocumentValidator(type: ArtifactType): StudioDocumentValidator | undefined {
  return Object.hasOwn(STORED_VALIDATORS, type) ? STORED_VALIDATORS[type] : studioDocumentValidator(type);
}
