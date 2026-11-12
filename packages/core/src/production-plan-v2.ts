import { z } from "zod";
export interface PlanValidationFailure { field: string; reason: string; }
export interface PlanValidationResult { valid: boolean; failures: PlanValidationFailure[]; }

/** The schema is derived from this historical Backlot revision and reconciled locally. */
export const BACKLOT_PRODUCTION_PLAN_V2_SCHEMA_VERSION = 2 as const;
export const BACKLOT_PRODUCTION_PLAN_V2_SOURCE_REVISION = "7212407ac899c15a79d34aa55c46d7f6554463e6";
export const BACKLOT_PRODUCTION_PLAN_V2_SCHEMA_SHA256 = "468802dfb43a93f0eb9ffcb6371430745f674385fd162ec8788f876ee8e4f237";

const nonEmptyString = z.string().refine((value) => /\S/.test(value), "must be a non-empty string");
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/, "must be a sha256 artifact digest");
const safeInteger = (minimum: number) =>
  z.number().int().safe().min(minimum, `must be an integer greater than or equal to ${minimum}`);
const dimension = (minimum = 16, maximum = 8192) =>
  z.number().int().safe().min(minimum, `must be an integer greater than or equal to ${minimum}`).max(maximum, `must not exceed ${maximum}`);

export const planResolutionSchema = z
  .object({
    width: dimension(),
    height: dimension(),
  })
  .strict();

// Canon bodies must survive serialization unchanged; reject cycles, non-JSON
// values, non-finite numbers, and objects with custom prototypes.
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

const characterCastMemberSchema = z
  .object({
    id: nonEmptyString,
    name: nonEmptyString.optional(),
    role: z.literal("character"),
    visualIdentity: nonEmptyString,
    voiceDescription: nonEmptyString.optional(),
  })
  .strict();
const narratorCastMemberSchema = z
  .object({
    id: nonEmptyString,
    name: nonEmptyString.optional(),
    role: z.literal("narrator"),
    voiceId: nonEmptyString,
  })
  .strict();
export const castMemberSchema = z.discriminatedUnion("role", [characterCastMemberSchema, narratorCastMemberSchema]);

export const narrationCueSchema = z
  .object({
    id: nonEmptyString,
    kind: z.literal("narration"),
    speakerId: nonEmptyString,
    text: nonEmptyString,
    placement: z.object({ shotId: nonEmptyString, offsetFrames: safeInteger(0) }).strict(),
  })
  .strict();

const sourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("generated") }).strict(),
  z.object({ kind: z.literal("ui_capture"), artifactDigest: digest, captureReceiptDigest: digest }).strict(),
  z.object({ kind: z.literal("source_excerpt"), artifactDigest: digest, evidenceDigest: digest }).strict(),
]);
export const charactersSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }).strict(),
  z.object({ kind: z.literal("present"), ids: z.array(nonEmptyString).min(1) }).strict(),
]);
export const dialogueLineSchema = z
  .object({
    id: nonEmptyString,
    speakerId: nonEmptyString,
    text: nonEmptyString,
    language: z.string().regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/, "must be a language tag"),
  })
  .strict();
const dialogueSchema = z.array(dialogueLineSchema);
const subjectSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("fictional"), characterId: nonEmptyString }).strict(),
  z
    .object({
      kind: z.literal("known_person"),
      characterId: nonEmptyString,
      personId: nonEmptyString,
      likenessRightsDigest: digest,
      voiceRightsDigest: digest,
    })
    .strict(),
]);
const audioSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("none") }).strict(),
  z.object({ mode: z.literal("native_joint"), sceneIntent: nonEmptyString, dialogue: dialogueSchema }).strict(),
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
]);

const performanceSchema = z
  .object({
    source: sourceSchema,
    characters: charactersSchema,
    audio: audioSchema,
  })
  .strict();

const substitutionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("same_family"), model: nonEmptyString }).strict(),
  z.object({ kind: z.literal("alternate_model"), model: nonEmptyString }).strict(),
  z.object({ kind: z.literal("still_frame"), note: nonEmptyString }).strict(),
  z.object({ kind: z.literal("stock"), licensedSource: nonEmptyString }).strict(),
  z.object({ kind: z.literal("human_escalation") }).strict(),
]);

const planCanonAssetSchema = z
  .object({
    name: nonEmptyString,
    bytes: z.array(z.number().int().min(0).max(255)),
  })
  .strict();

export const planCanonEntrySchema = z
  .object({
    key: nonEmptyString,
    domain: z.enum(["character", "environment", "prop", "style", "music", "rule"]),
    body: z.record(z.unknown()).refine(isJsonValue, "must contain finite, acyclic JSON data"),
    referenceAssets: z.array(planCanonAssetSchema).optional(),
  })
  .strict();

export const boundElementSchema = z
  .object({
    name: nonEmptyString,
    description: nonEmptyString,
    images: z.array(digest).min(1),
    video: digest.optional(),
  })
  .strict();

export const planGeneratorSchema = z
  .object({
    provider: nonEmptyString,
    model: nonEmptyString,
    negativePrompt: nonEmptyString.nullable(),
    referenceImages: z.array(digest),
    seed: z.number().int().safe().nullable(),
    settings: z.record(z.union([z.string(), z.number().finite(), z.boolean()])),
    elements: z.array(boundElementSchema).optional(),
  })
  .strict();

const visibleMeasuredBySchema = z.discriminatedUnion("gate", [
  z.object({ gate: z.literal("state_sequence"), subject: nonEmptyString }).strict(),
  z.object({ gate: z.literal("eye_state"), subject: nonEmptyString }).strict(),
  z.object({ gate: z.literal("orbit_motion") }).strict(),
  z.object({ gate: z.literal("semantic"), department: nonEmptyString }).strict(),
  z.object({ gate: z.literal("human") }).strict(),
]);

const visibleClauseSchema = z
  .object({
    clause: nonEmptyString,
    kind: z.enum(["presence", "state", "action", "path", "circling", "look"]),
    measuredBy: z.array(visibleMeasuredBySchema).min(1),
  })
  .strict();

const hiddenRangeSchema = z
  .object({
    artifactDigest: digest,
    fromFrame: safeInteger(0),
    toFrame: safeInteger(0),
    reason: nonEmptyString,
    verifiedBy: nonEmptyString,
    evidence: nonEmptyString,
  })
  .strict();

const continuityTrackSchema = z
  .object({
    subject: nonEmptyString,
    element: nonEmptyString.optional(),
    canonKey: nonEmptyString.optional(),
    states: z.array(nonEmptyString).min(1),
    motion: z.enum(["travels", "held"]),
    enters: z.enum(["left", "right", "top", "bottom"]).optional(),
    exits: z.enum(["left", "right", "top", "bottom"]).optional(),
    minReversals: safeInteger(0).optional(),
    observed: z
      .union([z.literal("throughout"), z.object({ forAtLeastFrames: z.number().positive() }).strict()])
      .optional(),
    hidden: z.array(hiddenRangeSchema).optional(),
  })
  .strict();

const eyeWindowSchema = z
  .object({
    fromFrame: safeInteger(0),
    toFrame: safeInteger(0),
    openEyes: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
  })
  .strict();

const eyeExpectationSchema = z
  .object({
    subject: nonEmptyString,
    windows: z.array(eyeWindowSchema),
    samplesPerWindow: safeInteger(1),
  })
  .strict();

const orbitExpectationSchema = z
  .object({
    subjects: nonEmptyString,
    region: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).strict(),
    polarity: z.enum(["dark", "light"]),
    minTracks: z.number(),
    minDegrees: z.number(),
    maxStationaryFraction: z.number(),
    minBlobArea: z.number(),
    minTrackFraction: z.number(),
  })
  .strict();

export const shotMeasuresSchema = z
  .object({
    medium: z.enum(["cel_animation", "photoreal"]),
    renderStyle: nonEmptyString,
    forbidText: z.boolean(),
    clauses: z.array(visibleClauseSchema),
    tracks: z.array(continuityTrackSchema),
    eyes: eyeExpectationSchema.optional(),
    orbit: orbitExpectationSchema.optional(),
  })
  .strict();

const previzSubjectPlacementSchema = z
  .object({
    position: z.tuple([z.number(), z.number(), z.number()]),
    rotation: z.tuple([z.number(), z.number(), z.number()]).optional(),
    yawDeg: z.number().optional(),
    deployed: z.boolean().optional(),
    faceElevationDeg: z.number().optional(),
    modelAsset: nonEmptyString.optional(),
    bounds: z.object({ width: z.number(), height: z.number(), depth: z.number() }).strict().optional(),
  })
  .strict();

const previzCameraMoveSchema = z
  .object({
    kind: z.enum(["dolly", "pan", "tilt", "pedestal", "truck", "compound", "static"]),
    dollyMeters: z.number().optional(),
    panDegrees: z.number().optional(),
    tiltDegrees: z.number().optional(),
    pedestalMeters: z.number().optional(),
    truckMeters: z.number().optional(),
    endPosition: z.tuple([z.number(), z.number(), z.number()]).optional(),
    endRotation: z.tuple([z.number(), z.number(), z.number()]).optional(),
  })
  .strict();

const previzCameraDeclarationSchema = z
  .object({
    lens: z
      .object({
        focalLengthMm: z.number(),
        sensorWidthMm: z.number().optional(),
        sensorHeightMm: z.number().optional(),
      })
      .strict(),
    startPosition: z.tuple([z.number(), z.number(), z.number()]),
    startRotation: z.tuple([z.number(), z.number(), z.number()]).optional(),
    lookAt: z.tuple([z.number(), z.number(), z.number()]).optional(),
    move: previzCameraMoveSchema,
  })
  .strict();

export const shotPrevizDeclarationSchema = z
  .object({
    shotId: nonEmptyString.optional(),
    subject: z.object({ name: nonEmptyString, placement: previzSubjectPlacementSchema }).strict(),
    camera: previzCameraDeclarationSchema,
    duration: z.object({ frames: safeInteger(1), fps: safeInteger(1).optional() }).strict(),
    resolution: z.object({ width: safeInteger(1), height: safeInteger(1) }).strict().optional(),
    ground: z.object({ sizeMeters: z.number().optional(), shadowCatcher: z.boolean().optional() }).strict().optional(),
  })
  .strict();

const planShotSchema = z
  .object({
    id: nonEmptyString,
    sceneId: nonEmptyString,
    ordinal: safeInteger(0),
    narrativePurpose: nonEmptyString,
    prompt: nonEmptyString,
    targetFrames: safeInteger(1),
    handleFrames: safeInteger(0),
    requiredVisible: z.array(nonEmptyString),
    prohibited: z.array(nonEmptyString),
    canonRefs: z.array(z.object({ key: nonEmptyString, digest }).strict()),
    requiredDepartments: z.array(nonEmptyString),
    waivedDepartments: z.array(z.object({ department: nonEmptyString, reason: nonEmptyString }).strict()),
    permittedSubstitutions: z.array(substitutionSchema),
    narrationCueId: nonEmptyString.nullable(),
    generator: planGeneratorSchema,
    performance: performanceSchema,
    measures: shotMeasuresSchema.optional(),
    previz: shotPrevizDeclarationSchema.optional(),
    repairPrompt: nonEmptyString.optional(),
  })
  .strict();

const readoutSpeakerSchema = z
  .object({
    cue: nonEmptyString,
    characterId: nonEmptyString.optional(),
    narratorId: nonEmptyString.optional(),
    external: z.boolean().optional(),
  })
  .strict();

const readoutPresenceSchema = z
  .object({
    castId: nonEmptyString,
    names: z.array(nonEmptyString),
  })
  .strict();

const readoutShotSchema = z
  .object({
    shotId: nonEmptyString,
    anchor: nonEmptyString,
    blocks: z.tuple([safeInteger(0), safeInteger(0)]),
  })
  .strict();

const readoutExternalSchema = z
  .object({
    anchor: nonEmptyString,
    blocks: z.tuple([safeInteger(0), safeInteger(0)]),
    kind: z.enum(["retained_picture", "retained_narration", "graphic"]),
    evidenceDigest: digest,
  })
  .strict();

const readoutSchema = z
  .object({
    path: nonEmptyString,
    digest,
    form: z.enum(["screenplay", "shot_readout"]),
    speakers: z.array(readoutSpeakerSchema),
    presence: z.array(readoutPresenceSchema),
    shots: z.array(readoutShotSchema),
    external: z.array(readoutExternalSchema),
  })
  .strict();

const rawProductionPlanV2Schema = z
  .object({
    schemaVersion: z.literal(BACKLOT_PRODUCTION_PLAN_V2_SCHEMA_VERSION),
    title: nonEmptyString,
    brief: nonEmptyString,
    canonVersion: nonEmptyString,
    rubricVersion: nonEmptyString,
    rubricPack: nonEmptyString,
    aspectRatio: z.enum(["16:9", "9:16", "1:1", "4:3"]),
    resolution: planResolutionSchema,
    fps: safeInteger(1),
    durationEnvelope: z.object({ minFrames: safeInteger(1), maxFrames: safeInteger(1) }).strict(),
    cast: z.array(castMemberSchema),
    narration: z.array(narrationCueSchema),
    canon: z.array(planCanonEntrySchema).optional(),
    shots: z.array(planShotSchema).min(1),
    readout: readoutSchema.optional(),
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

export const productionPlanV2Schema = rawProductionPlanV2Schema.superRefine((plan, ctx) => {
  if (plan.durationEnvelope.minFrames > plan.durationEnvelope.maxFrames) {
    addIssue(ctx, ["durationEnvelope"], "minFrames must not exceed maxFrames");
  }
  if (plan.resolution.width % 2 !== 0) {
    addIssue(ctx, ["resolution", "width"], "must be an even integer (divisible by 2)");
  }
  if (plan.resolution.height % 2 !== 0) {
    addIssue(ctx, ["resolution", "height"], "must be an even integer (divisible by 2)");
  }
  const { width, height } = plan.resolution;
  const ratioMatches =
    plan.aspectRatio === "16:9" ? width * 9 === height * 16 :
      plan.aspectRatio === "9:16" ? width * 16 === height * 9 :
        plan.aspectRatio === "1:1" ? width === height :
          plan.aspectRatio === "4:3" ? width * 3 === height * 4 : false;
  if (!ratioMatches) {
    addIssue(ctx, ["resolution"], `resolution ${width}x${height} does not match declared aspectRatio '${plan.aspectRatio}'`);
  }
  unique(plan.cast.map((member) => member.id), ctx, ["cast"], "cast member id");
  unique(plan.shots.map((shot) => shot.id), ctx, ["shots"], "shot id");
  unique(plan.narration.map((cue) => cue.id), ctx, ["narration"], "narration cue id");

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
    if (shot.narrationCueId !== null && !narrationIds.has(shot.narrationCueId)) {
      addIssue(ctx, ["shots", shotIndex, "narrationCueId"], "must name a declared narration cue");
    }

    if (shot.previz) {
      if (shot.previz.shotId !== undefined && shot.previz.shotId !== shot.id) {
        addIssue(ctx, ["shots", shotIndex, "previz", "shotId"], `must match owning shot id '${shot.id}'`);
      }
      if (shot.previz.duration.frames !== shot.targetFrames) {
        addIssue(ctx, ["shots", shotIndex, "previz", "duration", "frames"], `must match shot targetFrames (${shot.targetFrames})`);
      }
      if (shot.previz.duration.fps !== undefined && shot.previz.duration.fps !== plan.fps) {
        addIssue(ctx, ["shots", shotIndex, "previz", "duration", "fps"], "must match plan fps");
      }
      if (shot.previz.resolution && (shot.previz.resolution.width !== plan.resolution.width || shot.previz.resolution.height !== plan.resolution.height)) {
        addIssue(ctx, ["shots", shotIndex, "previz", "resolution"], `must match plan resolution (${plan.resolution.width}x${plan.resolution.height})`);
      }
    }

    if (plan.canon && plan.canon.length > 0) {
      shot.canonRefs.forEach((ref, refIndex) => {
        if (!canonKeys.has(ref.key)) {
          addIssue(ctx, ["shots", shotIndex, "canonRefs", refIndex, "key"], `referenced canon key '${ref.key}' is not declared in plan canon`);
        }
      });
    }

    const hasVisible = shot.requiredVisible.length > 0;
    const hasCharacterOrPropRef = shot.canonRefs.some((ref) =>
      /^(?:character|prop):/.test(ref.key) ||
      plan.canon?.some((entry) => entry.key === ref.key && (entry.domain === "character" || entry.domain === "prop")),
    );
    const hasElements = Boolean(shot.generator.elements && shot.generator.elements.length > 0);

    if ((hasVisible || hasCharacterOrPropRef || hasElements) && !shot.measures) {
      addIssue(ctx, ["shots", shotIndex, "measures"], "measures are required when requiredVisible is nonempty, character/prop canon is referenced, or elements are supplied");
    }

    const provider = shot.generator.provider.trim().toLowerCase();
    const model = shot.generator.model.trim().toLowerCase();
    if ((provider === "kie" || provider === "kling" || provider === "kie.video") && model.includes("kling") && plan.aspectRatio === "4:3") {
      addIssue(ctx, ["aspectRatio"], "Kling video generation does not support '4:3' aspect ratio");
    }
    if ((provider === "gemini" || provider === "veo" || provider === "google") && (plan.aspectRatio !== "16:9" && plan.aspectRatio !== "9:16")) {
      addIssue(ctx, ["aspectRatio"], `Gemini video generation does not support '${plan.aspectRatio}' aspect ratio (must be 16:9 or 9:16)`);
    }
    if (shot.measures) {
      shot.measures.tracks.forEach((track, trackIndex) => {
        if (track.states.length === 1) {
          if (track.observed === undefined) {
            addIssue(ctx, ["shots", shotIndex, "measures", "tracks", trackIndex, "observed"], "single-state track requires observed");
          }
          if (track.enters !== undefined) {
            addIssue(ctx, ["shots", shotIndex, "measures", "tracks", trackIndex, "enters"], "enters is prohibited on a single-state track");
          }
          if (track.exits !== undefined) {
            addIssue(ctx, ["shots", shotIndex, "measures", "tracks", trackIndex, "exits"], "exits is prohibited on a single-state track");
          }
        } else if (track.observed !== undefined) {
          addIssue(ctx, ["shots", shotIndex, "measures", "tracks", trackIndex, "observed"], "observed is prohibited on a multi-state track");
        }
      });
    }

    const { source, characters, audio } = shot.performance;
    const allowed = source.kind === "generated"
      ? characters.kind === "present" ? ["native_joint", "audio_conditioned_performance"] : ["native_joint", "none"]
      : source.kind === "ui_capture"
        ? characters.kind === "none" ? ["none"] : []
        : characters.kind === "present" ? ["retained_source", "corrected_dub"] : ["retained_source", "none"];
    if (!allowed.includes(audio.mode)) {
      addIssue(ctx, ["shots", shotIndex, "performance"], `${source.kind} with ${characters.kind} characters cannot use '${audio.mode}' audio`);
    }

    const dialogue = audio.mode === "none" ? [] : audio.dialogue;
    unique(dialogue.map((line) => line.id), ctx, ["shots", shotIndex, "performance", "audio", "dialogue"], "dialogue line id");
    if (characters.kind === "none" && dialogue.length > 0) {
      addIssue(ctx, ["shots", shotIndex, "performance", "audio", "dialogue"], "must be empty when characters are absent");
    }
    if (characters.kind === "present") {
      unique(characters.ids, ctx, ["shots", shotIndex, "performance", "characters", "ids"], "character id");
      const present = new Set(characters.ids);
      characters.ids.forEach((id, index) => {
        if (!characterIds.has(id)) addIssue(ctx, ["shots", shotIndex, "performance", "characters", "ids", index], `character '${id}' is not declared in cast`);
      });
      dialogue.forEach((line, index) => {
        if (!present.has(line.speakerId)) {
          addIssue(ctx, ["shots", shotIndex, "performance", "audio", "dialogue", index, "speakerId"], `speaker '${line.speakerId}' is not present in this shot`);
        }
      });
    }
    if (audio.mode === "audio_conditioned_performance" && (characters.kind !== "present" || !characters.ids.includes(audio.subject.characterId))) {
      addIssue(ctx, ["shots", shotIndex, "performance", "audio", "subject", "characterId"], "must name a character present in this shot");
    }
  });

  if (plan.readout) {
    const traceShotIds = new Set<string>();
    plan.readout.speakers.forEach((speaker, speakerIndex) => {
      const speakerPath = ["readout", "speakers", speakerIndex];
      if (speaker.characterId !== undefined && !characterIds.has(speaker.characterId)) {
        addIssue(ctx, [...speakerPath, "characterId"], "must name a declared character role");
      }
      if (speaker.narratorId !== undefined && !narratorIds.has(speaker.narratorId)) {
        addIssue(ctx, [...speakerPath, "narratorId"], "must name a declared narrator role");
      }
    });

    plan.readout.shots.forEach((shotTrace, traceIndex) => {
      const shotTracePath = ["readout", "shots", traceIndex];
      if (!shotIds.has(shotTrace.shotId)) {
        addIssue(ctx, [...shotTracePath, "shotId"], "must name a plan shot");
      }
      if (traceShotIds.has(shotTrace.shotId)) {
        addIssue(ctx, [...shotTracePath, "shotId"], `shot '${shotTrace.shotId}' is duplicated in readout trace`);
      }
      traceShotIds.add(shotTrace.shotId);
      if (shotTrace.blocks[0] > shotTrace.blocks[1]) {
        addIssue(ctx, [...shotTracePath, "blocks"], "block range start must not exceed end");
      }
    });

    plan.readout.external.forEach((ext, extIndex) => {
      const extPath = ["readout", "external", extIndex];
      if (ext.blocks[0] > ext.blocks[1]) {
        addIssue(ctx, [...extPath, "blocks"], "block range start must not exceed end");
      }
    });
  }
});

export type ProductionPlanV2 = z.infer<typeof productionPlanV2Schema>;
export type ProductionPlanShotV2 = ProductionPlanV2["shots"][number];
export type ProductionPlanReadout = z.infer<typeof readoutSchema>;
export type ProductionPlanReadoutSpeaker = z.infer<typeof readoutSpeakerSchema>;
export type ProductionPlanReadoutPresence = z.infer<typeof readoutPresenceSchema>;
export type ProductionPlanReadoutShot = z.infer<typeof readoutShotSchema>;
export type ProductionPlanReadoutExternal = z.infer<typeof readoutExternalSchema>;

function fieldPath(path: readonly (string | number)[]): string {
  return path.reduce<string>((result, part) => {
    if (typeof part === "number") return `${result}[${part}]`;
    return result ? `${result}.${part}` : part;
  }, "");
}

export function validateProductionPlanV2(value: unknown): PlanValidationResult & { plan?: ProductionPlanV2 } {
  const parsed = productionPlanV2Schema.safeParse(value);
  if (parsed.success) return { valid: true, failures: [], plan: parsed.data };
  const failures: PlanValidationFailure[] = parsed.error.issues.map((issue) => ({
    field: fieldPath(issue.path) || "plan",
    reason: issue.message,
  }));
  return { valid: false, failures };
}

export function parseProductionPlanV2(value: unknown): ProductionPlanV2 {
  const result = validateProductionPlanV2(value);
  if (result.valid && result.plan) return result.plan;
  throw new Error(result.failures.map((failure) => `${failure.field}: ${failure.reason}`).join("; "));
}
