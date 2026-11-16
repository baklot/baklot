import { z } from "zod";
import { boundElementSchema, castMemberSchema, charactersSchema, dialogueLineSchema, narrationCueSchema, shotMeasuresSchema, shotPrevizDeclarationSchema } from "./production-plan-v2.ts";

export interface PlanV3ValidationFailure { field: string; reason: string; }
export interface PlanV3ValidationResult { valid: boolean; failures: PlanV3ValidationFailure[]; }

/**
 * Plan v3 is a new file beside plan v2 (DISPATCH.md 3.8 SD1). The schema is contracts/production-plan-v3.schema.json.
 * The pin is the sha256 of that file, checked by the slice test.
 */
export const BACKLOT_PRODUCTION_PLAN_V3_SCHEMA_VERSION = 3 as const;
export const BACKLOT_PRODUCTION_PLAN_V3_SOURCE_REVISION = "studio-application phase B: DISPATCH.md 3.8 SD1 to SD6";
export const BACKLOT_PRODUCTION_PLAN_V3_SCHEMA_SHA256 = "86608ed52bcd83bfba46b6edf63775f805433b6dddc200bea1bd63df9cd2f22c";

const nonEmptyString = z.string().refine((value) => /\S/.test(value), "must be a non-empty string");
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/, "must be a sha256 artifact digest");
const localId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "must be a local id (no slash, no tilde)");
const transitionId = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*~[A-Za-z0-9][A-Za-z0-9._-]*$/, "must be from~to with local ids");
const artifactId = z.string().regex(/^[a-z][a-z0-9-]*(\/[A-Za-z0-9][A-Za-z0-9._~-]*)*$/, "must be an artifact id");
const nonNegativeInteger = z.number().int().safe().min(0);
const positiveInteger = z.number().int().safe().min(1);
const dimension = z.number().int().safe().min(16).max(8192);

const aspectRatio = z.enum(["16:9", "9:16", "1:1", "4:3"]);
const stillSource = z.enum(["generated", "source_excerpt", "ui_capture", "composite"]);
const startFrameRequirement = z.enum(["required", "none"]);
const audioMode = z.enum(["none", "native_joint", "retained_source", "corrected_dub", "audio_conditioned_performance"]);
const requirementCapability = z.enum([
  "endFrame",
  "referenceImage",
  "referenceVideo",
  "nativeAudio",
  "lipSync",
  "seedControl",
  "deterministic",
  "textToVideo",
  "imageToVideo",
]);

/** The shot requirement capabilities the current plan format can consume. */
export { requirementCapability as planRequirementCapabilitySchema };
const prohibitionKind = z.enum(["generated_imagery", "likeness", "text", "logo", "camera_move", "other"]);
const visualStatus = z.enum(["illustrative reconstruction", "hypothetical future", "deterministic diagram", "archival record"]);
const contractTransitionMethod = z.enum(["match", "generated_bridge"]);
const correspondence = z.enum(["graphic", "action", "gaze", "motion"]);
const audioRelation = z.enum(["none", "j_cut", "l_cut", "continuous_bed"]);
const passageConstruction = z.enum(["whole", "stitched", "bridged"]);

/** Canon bodies must survive serialization unchanged: finite, acyclic JSON data with plain prototypes. */
function isJsonValue(value: unknown, ancestors = new Set<object>()): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object" || ancestors.has(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return false;
  ancestors.add(value);
  try {
    return (Array.isArray(value) ? value : Object.values(value)).every((entry) => isJsonValue(entry, ancestors));
  } finally {
    ancestors.delete(value);
  }
}

const planResolutionSchema = z.object({ width: dimension, height: dimension }).strict();
const durationEnvelopeSchema = z.object({ minFrames: positiveInteger, maxFrames: positiveInteger }).strict();

// Canon: the canon document's entry shape, with reference assets carried by digest (SD3).
const canonEntrySchema = z
  .object({
    key: nonEmptyString,
    domain: z.enum(["character", "environment", "prop", "style", "music", "rule"]),
    body: z.record(z.unknown()).refine(isJsonValue, "must contain finite, acyclic JSON data"),
    referenceAssets: z.array(z.object({ name: nonEmptyString, digest }).strict()).optional(),
  })
  .strict();

// Performance: shot-contract's $defs/performance (SD5), with plan v2's characters and dialogue arms.
const dialogueSchema = z.array(dialogueLineSchema);
const subjectSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("fictional"), characterId: nonEmptyString }).strict(),
  z.object({ kind: z.literal("known_person"), characterId: nonEmptyString, personId: nonEmptyString }).strict(),
]);
const audioSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("none") }).strict(),
  z.object({ mode: z.literal("native_joint"), sceneIntent: nonEmptyString, dialogue: dialogueSchema }).strict(),
  z.object({ mode: z.literal("retained_source"), dialogue: dialogueSchema }).strict(),
  z
    .object({
      mode: z.literal("corrected_dub"),
      sceneIntent: nonEmptyString,
      dialogue: dialogueSchema,
      replacementAudioDigest: digest,
      qualificationDigest: digest,
    })
    .strict(),
  z
    .object({
      mode: z.literal("audio_conditioned_performance"),
      sceneIntent: nonEmptyString,
      dialogue: dialogueSchema,
      subject: subjectSchema,
      inputAudioDigest: digest,
      qualificationDigest: digest,
    })
    .strict(),
]);
const performanceSourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("generated") }).strict(),
  z.object({ kind: z.literal("composite") }).strict(),
  z.object({ kind: z.literal("ui_capture"), artifactDigest: digest, captureReceiptDigest: digest }).strict(),
  z.object({ kind: z.literal("source_excerpt"), artifactDigest: digest, evidenceDigest: digest }).strict(),
]);
export const performanceSchema = z
  .object({ source: performanceSourceSchema, characters: charactersSchema, audio: audioSchema })
  .strict();

export const contractSubstitutionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("still_frame"), note: nonEmptyString }).strict(),
  z.object({ kind: z.literal("stock"), licensedSource: nonEmptyString }).strict(),
  z.object({ kind: z.literal("human_escalation") }).strict(),
]);
const waivedDepartmentSchema = z.object({ department: nonEmptyString, reason: nonEmptyString }).strict();

const planRequirementsSchema = z
  .object({
    capabilities: z.array(requirementCapability),
    startFrame: startFrameRequirement,
    durationSeconds: z.number().finite().positive(),
    audioMode,
  })
  .strict();

export const continuitySchema = z
  .object({
    withinShot: z.array(nonEmptyString),
    fromPrevious: z.array(nonEmptyString).optional(),
    toNext: z.array(nonEmptyString).optional(),
  })
  .strict();
export const grammarRequestSchema = z
  .object({ shotType: nonEmptyString, beat: nonEmptyString.optional(), scene: nonEmptyString.optional() })
  .strict();

const planShotSchema = z
  .object({
    id: localId,
    sceneId: localId,
    ordinal: nonNegativeInteger,
    narrativePurpose: nonEmptyString,
    prompt: nonEmptyString,
    targetFrames: positiveInteger,
    handleFrames: nonNegativeInteger,
    requiredVisible: z.array(nonEmptyString),
    canonRefs: z.array(z.object({ key: nonEmptyString, digest }).strict()),
    requiredDepartments: z.array(nonEmptyString),
    waivedDepartments: z.array(waivedDepartmentSchema),
    permittedSubstitutions: z.array(contractSubstitutionSchema),
    narrationCueId: nonEmptyString.nullable(),
    stillSource,
    performance: performanceSchema,
    requirements: planRequirementsSchema,
    referenceImages: z.array(digest).optional(),
    elements: z.array(boundElementSchema).optional(),
    measures: shotMeasuresSchema.optional(),
    previz: shotPrevizDeclarationSchema.optional(),
    repairPrompt: nonEmptyString.optional(),
    visualStatus: visualStatus.optional(),
    renderRationale: nonEmptyString.optional(),
    audienceInference: nonEmptyString.optional(),
    subjectAction: nonEmptyString.optional(),
    cameraMotion: nonEmptyString.optional(),
    sound: nonEmptyString.optional(),
    referenceRequirements: z.array(nonEmptyString).optional(),
    continuity: continuitySchema.optional(),
    grammarRequest: grammarRequestSchema.optional(),
    visualStudy: nonEmptyString.optional(),
  })
  .strict();

const planProhibitionSchema = z
  .object({
    kind: prohibitionKind,
    scope: z.enum(["production", "shot"]),
    shotId: localId.optional(),
    detail: nonEmptyString,
  })
  .strict();

const deliverableOutputSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("picture"),
      aspect: aspectRatio,
      resolution: planResolutionSchema,
      fps: positiveInteger,
      framing: nonEmptyString.optional(),
    })
    .strict(),
  z.object({ kind: z.literal("sound"), mixTarget: nonEmptyString }).strict(),
]);
const planDeliverableSchema = z.object({ id: artifactId, output: deliverableOutputSchema }).strict();

const planContractDocumentSchema = z.object({ artifactId, digest }).strict();

// Transitions and passages: the B3 document shapes (transition.schema.json, passage.schema.json), by their fields.
const transitionSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: transitionId,
    from: localId,
    to: localId,
    intent: nonEmptyString,
    method: contractTransitionMethod,
    frames: nonNegativeInteger,
    correspondence: correspondence.optional(),
    audioRelation,
    audioOverlapFrames: z.number().int().min(1).max(300).optional(),
    prompt: nonEmptyString.optional(),
  })
  .strict();
const passageSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: localId,
    intent: nonEmptyString,
    segments: z.array(localId).min(1),
    construction: passageConstruction,
    continuity: z
      .object({
        subjects: z.array(nonEmptyString),
        geography: nonEmptyString,
        lighting: nonEmptyString,
        cameraPath: nonEmptyString,
        audioBed: nonEmptyString,
      })
      .strict(),
  })
  .strict();

const rawProductionPlanV3Schema = z
  .object({
    schemaVersion: z.literal(BACKLOT_PRODUCTION_PLAN_V3_SCHEMA_VERSION),
    title: nonEmptyString,
    brief: nonEmptyString,
    canonVersion: digest,
    aspectRatio,
    resolution: planResolutionSchema,
    fps: positiveInteger,
    durationEnvelope: durationEnvelopeSchema,
    cast: z.array(castMemberSchema),
    narration: z.array(narrationCueSchema),
    canon: z.array(canonEntrySchema).optional(),
    prohibitions: z.array(planProhibitionSchema),
    contractDocuments: z.array(planContractDocumentSchema),
    deliverables: z.array(planDeliverableSchema),
    transitions: z.array(transitionSchema),
    passages: z.array(passageSchema),
    shots: z.array(planShotSchema).min(1),
  })
  .strict();

function addIssue(ctx: z.RefinementCtx, path: (string | number)[], message: string): void {
  ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
}

function unique(values: readonly string[], ctx: z.RefinementCtx, path: (string | number)[], label: string): void {
  const seen = new Set<string>();
  values.forEach((value, index) => {
    if (seen.has(value)) addIssue(ctx, [...path, index], `${label} must be unique`);
    seen.add(value);
  });
}

/** Plan v2's table (production-plan-v2.ts:525-531) extended for composite (SD5). */
function allowedAudioModes(source: string, characters: string): string[] {
  if (source === "generated") return characters === "present" ? ["native_joint", "audio_conditioned_performance"] : ["native_joint", "none"];
  if (source === "ui_capture" || source === "composite") return characters === "none" ? ["none"] : [];
  return characters === "present" ? ["retained_source", "corrected_dub"] : ["retained_source", "none"];
}

export const productionPlanV3Schema = rawProductionPlanV3Schema.superRefine((plan, ctx) => {
  if (plan.durationEnvelope.minFrames > plan.durationEnvelope.maxFrames) {
    addIssue(ctx, ["durationEnvelope"], "minFrames must not exceed maxFrames");
  }
  if (plan.resolution.width % 2 !== 0) addIssue(ctx, ["resolution", "width"], "must be an even integer (divisible by 2)");
  if (plan.resolution.height % 2 !== 0) addIssue(ctx, ["resolution", "height"], "must be an even integer (divisible by 2)");
  const { width, height } = plan.resolution;
  if (!ratioMatches(plan.aspectRatio, width, height)) {
    addIssue(ctx, ["resolution"], `resolution ${width}x${height} does not match declared aspectRatio '${plan.aspectRatio}'`);
  }

  unique(plan.cast.map((member) => member.id), ctx, ["cast"], "cast member id");
  unique(plan.shots.map((shot) => shot.id), ctx, ["shots"], "shot id");
  unique(plan.narration.map((cue) => cue.id), ctx, ["narration"], "narration cue id");
  unique(plan.deliverables.map((deliverable) => deliverable.id), ctx, ["deliverables"], "deliverable id");
  unique(plan.transitions.map((transition) => transition.id), ctx, ["transitions"], "transition id");
  unique(plan.passages.map((passage) => passage.id), ctx, ["passages"], "passage id");
  unique(plan.contractDocuments.map((document) => document.artifactId), ctx, ["contractDocuments"], "contract document artifactId");
  plan.contractDocuments.forEach((document, index) => {
    if (index > 0 && plan.contractDocuments[index - 1]!.artifactId > document.artifactId) {
      addIssue(ctx, ["contractDocuments", index, "artifactId"], "contract documents must be sorted by artifactId");
    }
  });

  const canonKeys = new Set<string>();
  if (plan.canon) {
    unique(plan.canon.map((entry) => entry.key), ctx, ["canon"], "canon entry key");
    plan.canon.forEach((entry, entryIndex) => {
      canonKeys.add(entry.key);
      if (entry.referenceAssets) {
        unique(entry.referenceAssets.map((asset) => asset.name), ctx, ["canon", entryIndex, "referenceAssets"], "canon asset name");
      }
    });
  }

  const characterIds = new Set(plan.cast.filter((member) => member.role === "character").map((member) => member.id));
  const narratorIds = new Set(plan.cast.filter((member) => member.role === "narrator").map((member) => member.id));
  const shotIds = new Set(plan.shots.map((shot) => shot.id));
  const narrationIds = new Set(plan.narration.map((cue) => cue.id));

  plan.narration.forEach((cue, index) => {
    if (!narratorIds.has(cue.speakerId)) addIssue(ctx, ["narration", index, "speakerId"], "must name a declared narrator");
    if (!shotIds.has(cue.placement.shotId)) addIssue(ctx, ["narration", index, "placement", "shotId"], "must name a plan shot");
  });

  plan.shots.forEach((shot, shotIndex) => {
    const shotPath = ["shots", shotIndex];
    if (shot.narrationCueId !== null && !narrationIds.has(shot.narrationCueId)) {
      addIssue(ctx, [...shotPath, "narrationCueId"], "must name a declared narration cue");
    }

    if (shot.previz) {
      if (shot.previz.shotId !== undefined && shot.previz.shotId !== shot.id) {
        addIssue(ctx, [...shotPath, "previz", "shotId"], `must match owning shot id '${shot.id}'`);
      }
      if (shot.previz.duration.frames !== shot.targetFrames) {
        addIssue(ctx, [...shotPath, "previz", "duration", "frames"], `must match shot targetFrames (${shot.targetFrames})`);
      }
      if (shot.previz.duration.fps !== undefined && shot.previz.duration.fps !== plan.fps) {
        addIssue(ctx, [...shotPath, "previz", "duration", "fps"], "must match plan fps");
      }
      if (shot.previz.resolution && (shot.previz.resolution.width !== width || shot.previz.resolution.height !== height)) {
        addIssue(ctx, [...shotPath, "previz", "resolution"], `must match plan resolution (${width}x${height})`);
      }
    }

    if (plan.canon && plan.canon.length > 0) {
      shot.canonRefs.forEach((ref, refIndex) => {
        if (!canonKeys.has(ref.key)) {
          addIssue(ctx, [...shotPath, "canonRefs", refIndex, "key"], `referenced canon key '${ref.key}' is not declared in plan canon`);
        }
      });
    }

    // SD4: each derived copy equals its authored home.
    const { source, characters, audio } = shot.performance;
    if (shot.stillSource !== source.kind) {
      addIssue(ctx, [...shotPath, "stillSource"], `must equal performance source kind '${source.kind}' (SD4)`);
    }
    if (shot.requirements.audioMode !== audio.mode) {
      addIssue(ctx, [...shotPath, "requirements", "audioMode"], `must equal performance audio mode '${audio.mode}' (SD4)`);
    }
    unique(shot.requirements.capabilities, ctx, [...shotPath, "requirements", "capabilities"], "requirement capability");
    const expectedSeconds = (shot.targetFrames + 2 * shot.handleFrames) / plan.fps;
    if (Math.abs(shot.requirements.durationSeconds - expectedSeconds) > 1e-9) {
      addIssue(ctx, [...shotPath, "requirements", "durationSeconds"], `must equal (targetFrames + 2 x handleFrames) / fps (${expectedSeconds})`);
    }

    // 03 section 4.3: a generated shot starts from its approved still; a composite shot has no start frame (SD5).
    if (source.kind === "generated" || shot.stillSource === "generated") {
      if (shot.requirements.startFrame !== "required") {
        addIssue(ctx, [...shotPath, "requirements", "startFrame"], "a generated shot requires its start frame");
      }
    }
    if (source.kind === "composite" || shot.stillSource === "composite") {
      if (shot.requirements.startFrame !== "none") addIssue(ctx, [...shotPath, "requirements", "startFrame"], "a composite shot has no start frame");
    }

    if (!allowedAudioModes(source.kind, characters.kind).includes(audio.mode)) {
      addIssue(ctx, [...shotPath, "performance"], `${source.kind} with ${characters.kind} characters cannot use '${audio.mode}' audio`);
    }

    const dialogue = audio.mode === "none" ? [] : audio.dialogue;
    unique(dialogue.map((line) => line.id), ctx, [...shotPath, "performance", "audio", "dialogue"], "dialogue line id");
    if (characters.kind === "none" && dialogue.length > 0) {
      addIssue(ctx, [...shotPath, "performance", "audio", "dialogue"], "must be empty when characters are absent");
    }
    if (characters.kind === "present") {
      unique(characters.ids, ctx, [...shotPath, "performance", "characters", "ids"], "character id");
      const present = new Set(characters.ids);
      characters.ids.forEach((id, index) => {
        if (!characterIds.has(id)) addIssue(ctx, [...shotPath, "performance", "characters", "ids", index], `character '${id}' is not declared in cast`);
      });
      dialogue.forEach((line, index) => {
        if (!present.has(line.speakerId)) {
          addIssue(ctx, [...shotPath, "performance", "audio", "dialogue", index, "speakerId"], `speaker '${line.speakerId}' is not present in this shot`);
        }
      });
    }
    if (audio.mode === "audio_conditioned_performance" && (characters.kind !== "present" || !characters.ids.includes(audio.subject.characterId))) {
      addIssue(ctx, [...shotPath, "performance", "audio", "subject", "characterId"], "must name a character present in this shot");
    }

    if (shot.measures) {
      shot.measures.tracks.forEach((track, trackIndex) => {
        const trackPath = [...shotPath, "measures", "tracks", trackIndex];
        if (track.states.length === 1) {
          if (track.observed === undefined) addIssue(ctx, [...trackPath, "observed"], "single-state track requires observed");
          if (track.enters !== undefined) addIssue(ctx, [...trackPath, "enters"], "enters is prohibited on a single-state track");
          if (track.exits !== undefined) addIssue(ctx, [...trackPath, "exits"], "exits is prohibited on a single-state track");
        } else if (track.observed !== undefined) {
          addIssue(ctx, [...trackPath, "observed"], "observed is prohibited on a multi-state track");
        }
      });
    }
  });

  plan.prohibitions.forEach((prohibition, index) => {
    const path = ["prohibitions", index, "shotId"];
    if (prohibition.scope === "shot") {
      if (prohibition.shotId === undefined) {
        addIssue(ctx, path, "a shot-scope prohibition must name its shot");
      } else if (!shotIds.has(prohibition.shotId)) {
        addIssue(ctx, path, `names shot '${prohibition.shotId}', which is not a plan shot`);
      }
    } else if (prohibition.shotId !== undefined) {
      addIssue(ctx, path, "a production-scope prohibition names no shot");
    }
  });

  plan.transitions.forEach((transition, index) => {
    const path = ["transitions", index];
    if (transition.id !== `${transition.from}~${transition.to}`) {
      addIssue(ctx, [...path, "id"], `must equal from~to ('${transition.from}~${transition.to}')`);
    }
    if (!shotIds.has(transition.from)) addIssue(ctx, [...path, "from"], "must name a plan shot");
    if (!shotIds.has(transition.to)) addIssue(ctx, [...path, "to"], "must name a plan shot");
    const isMatch = transition.method === "match";
    if (isMatch && transition.correspondence === undefined) addIssue(ctx, [...path, "correspondence"], "a match requires correspondence");
    if (!isMatch && transition.correspondence !== undefined) addIssue(ctx, [...path, "correspondence"], "only a match carries correspondence");
  });

  plan.passages.forEach((passage, index) => {
    const path = ["passages", index];
    unique(passage.segments, ctx, [...path, "segments"], "passage segment");
    passage.segments.forEach((segment, segmentIndex) => {
      if (!shotIds.has(segment)) addIssue(ctx, [...path, "segments", segmentIndex], "must name a plan shot");
    });
    if (passage.construction === "whole" && passage.segments.length !== 1) {
      addIssue(ctx, [...path, "segments"], "a whole passage has exactly one segment");
    }
    if (passage.construction !== "whole" && passage.segments.length < 2) {
      addIssue(ctx, [...path, "segments"], "a stitched or bridged passage has at least two segments");
    }
  });

  plan.deliverables.forEach((deliverable, index) => {
    const output = deliverable.output;
    if (output.kind !== "picture") return;
    const path = ["deliverables", index, "output", "resolution"];
    if (output.resolution.width % 2 !== 0) addIssue(ctx, [...path, "width"], "must be an even integer (divisible by 2)");
    if (output.resolution.height % 2 !== 0) addIssue(ctx, [...path, "height"], "must be an even integer (divisible by 2)");
    if (!ratioMatches(output.aspect, output.resolution.width, output.resolution.height)) {
      addIssue(ctx, path, `resolution ${output.resolution.width}x${output.resolution.height} does not match aspect '${output.aspect}'`);
    }
  });
});

function ratioMatches(aspect: string, width: number, height: number): boolean {
  if (aspect === "16:9") return width * 9 === height * 16;
  if (aspect === "9:16") return width * 16 === height * 9;
  if (aspect === "1:1") return width === height;
  if (aspect === "4:3") return width * 3 === height * 4;
  return false;
}

export type ProductionPlanV3 = z.infer<typeof productionPlanV3Schema>;
export type ProductionPlanShotV3 = ProductionPlanV3["shots"][number];

function fieldPath(path: readonly (string | number)[]): string {
  return path.reduce<string>((result, part) => {
    if (typeof part === "number") return `${result}[${part}]`;
    return result ? `${result}.${part}` : part;
  }, "");
}

export function validateProductionPlanV3(value: unknown): PlanV3ValidationResult & { plan?: ProductionPlanV3 } {
  const parsed = productionPlanV3Schema.safeParse(value);
  if (parsed.success) return { valid: true, failures: [], plan: parsed.data };
  const failures: PlanV3ValidationFailure[] = parsed.error.issues.map((issue) => ({
    field: fieldPath(issue.path) || "plan",
    reason: issue.message,
  }));
  return { valid: false, failures };
}

export function parseProductionPlanV3(value: unknown): ProductionPlanV3 {
  const result = validateProductionPlanV3(value);
  if (result.valid && result.plan) return result.plan;
  throw new Error(result.failures.map((failure) => `${failure.field}: ${failure.reason}`).join("; "));
}
