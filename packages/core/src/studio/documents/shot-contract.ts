import { z } from "zod";
import { boundElementSchema, shotMeasuresSchema, shotPrevizDeclarationSchema } from "../../production-plan-v2.ts";
import { contractSubstitutionSchema, continuitySchema, grammarRequestSchema, performanceSchema } from "../../production-plan-v3.ts";
import {
  canonKeySchema,
  digestSchema,
  localIdSchema,
  nonEmptyStringSchema,
  nonNegativeIntegerSchema,
  positiveIntegerSchema,
  prohibitionSchema,
  requirementCapabilitySchema,
  startFrameRequirementSchema,
} from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

/** The sha256 of contracts/studio/documents/shot-contract.schema.json. The mirror agreement test checks this pin. */
export const STUDIO_SHOT_CONTRACT_SCHEMA_SHA256 = "6fd4651c3a3ec478d092be26ac62d6f695bc7713332732f7c151653fff2e981f";

const visualStatusSchema = z.enum(["illustrative reconstruction", "hypothetical future", "deterministic diagram", "archival record"]);

const waivedDepartmentSchema = z.object({ department: nonEmptyStringSchema, reason: nonEmptyStringSchema }).strict();

// capabilities is a set (uniqueItems). requirementCapabilitySchema omits startFrame, which has its own field.
const requirementsSchema = z
  .object({
    capabilities: z.array(requirementCapabilitySchema).superRefine((capabilities, ctx) => {
      const seen = new Set<string>();
      capabilities.forEach((capability, index) => {
        if (seen.has(capability)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [index], message: "requirement capability must be unique" });
        seen.add(capability);
      });
    }),
    startFrame: startFrameRequirementSchema,
  })
  .strict();

// Narration (Q2 A): a program edge, or a beat anchor with an offset in milliseconds. Boundaries never carry frames.
const narrationBoundarySchema = z.union([
  z.literal("programStart"),
  z.literal("programEnd"),
  z.object({ beatId: localIdSchema, anchor: z.enum(["start", "end"]), offsetMs: nonNegativeIntegerSchema }).strict(),
]);
const narrationRangeSchema = z
  .object({
    start: narrationBoundarySchema.refine((boundary) => boundary !== "programEnd", "start is never programEnd"),
    end: narrationBoundarySchema.refine((boundary) => boundary !== "programStart", "end is never programStart"),
  })
  .strict();

// The client's mark and where it sits: the four corners of its footprint, in picture pixels at the plan resolution. It stays in
// the contract and is not compiled into the plan, as narration is not.
const clientMarkSchema = z
  .object({
    markId: localIdSchema,
    corners: z.array(z.tuple([z.number().finite(), z.number().finite()])).length(4),
  })
  .strict();

const rawShotContractSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: localIdSchema,
    sceneId: localIdSchema,
    ordinal: nonNegativeIntegerSchema,
    narrativePurpose: nonEmptyStringSchema,
    prompt: nonEmptyStringSchema,
    targetFrames: positiveIntegerSchema,
    handleFrames: nonNegativeIntegerSchema,
    requiredVisible: z.array(nonEmptyStringSchema),
    prohibitions: z.array(prohibitionSchema),
    canonKeys: z.array(canonKeySchema),
    requiredDepartments: z.array(nonEmptyStringSchema),
    waivedDepartments: z.array(waivedDepartmentSchema),
    permittedSubstitutions: z.array(contractSubstitutionSchema),
    performance: performanceSchema,
    requirements: requirementsSchema,
    referenceImages: z.array(digestSchema).optional(),
    elements: z.array(boundElementSchema).optional(),
    measures: shotMeasuresSchema.optional(),
    previz: shotPrevizDeclarationSchema.optional(),
    repairPrompt: nonEmptyStringSchema.optional(),
    visualStatus: visualStatusSchema.optional(),
    renderRationale: nonEmptyStringSchema.optional(),
    audienceInference: nonEmptyStringSchema.optional(),
    subjectAction: nonEmptyStringSchema.optional(),
    cameraMotion: nonEmptyStringSchema.optional(),
    sound: nonEmptyStringSchema.optional(),
    referenceRequirements: z.array(nonEmptyStringSchema).optional(),
    continuity: continuitySchema.optional(),
    grammarRequest: grammarRequestSchema.optional(),
    visualStudy: nonEmptyStringSchema.optional(),
    narration: narrationRangeSchema.optional(),
    clientMark: clientMarkSchema.optional(),
    design: z.object({
      elements: z.array(z.object({
        element: z.string().regex(/^[a-z][a-z0-9-]*$/),
        reason: z.string().min(1).regex(/^[^\r\n\u2028\u2029]+$/u).refine((reason) => [...reason].length <= 120, "must be at most 120 characters"),
        params: z.record(z.unknown()).optional(),
      }).strict()).max(8).superRefine((elements, ctx) => {
        const seen = new Set<string>();
        elements.forEach(({ element }, index) => {
          if (seen.has(element)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [index, "element"], message: "element must be unique" });
          seen.add(element);
        });
      }),
    }).strict().optional(),
  })
  .strict();

function addIssue(ctx: z.RefinementCtx, path: (string | number)[], message: string): void {
  ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
}

/** The audio modes a generated or source_excerpt shot may take, by performers (production-plan-v2.ts:525-529). */
function allowedAudioModes(source: string | undefined, characters: string | undefined): string[] | undefined {
  if (source === "generated") return characters === "present" ? ["native_joint", "audio_conditioned_performance"] : ["native_joint", "none"];
  if (source === "source_excerpt") return characters === "present" ? ["retained_source", "corrected_dub"] : ["retained_source", "none"];
  return undefined;
}

// The shot contract's allOf rules. Refinements run on the parsed shape, so each reads optionally.
export const shotContractSchema = rawShotContractSchema.superRefine((shot, ctx) => {
  const source = shot.performance?.source?.kind;
  const characters = shot.performance?.characters?.kind;
  const audio = shot.performance?.audio?.mode;
  const startFrame = shot.requirements?.startFrame;

  // 03 section 4.3, decision 0015: a generated shot starts from its approved still.
  if (source === "generated" && startFrame !== "required") {
    addIssue(ctx, ["requirements", "startFrame"], "a generated shot requires its start frame (03 section 4.3; decision 0015)");
  }

  // SD5: a composite shot has no performers, no audio and no start frame.
  if (source === "composite") {
    if (characters !== "none") addIssue(ctx, ["performance", "characters", "kind"], "a composite shot has no performers (SD5)");
    if (audio !== "none") addIssue(ctx, ["performance", "audio", "mode"], "a composite shot has no audio (SD5)");
    if (startFrame !== "none") addIssue(ctx, ["requirements", "startFrame"], "a composite shot has no start frame (SD5)");
  }

  // A ui_capture shot has no performers and no audio (production-plan-v2.ts:527-528).
  if (source === "ui_capture") {
    if (characters !== "none") addIssue(ctx, ["performance", "characters", "kind"], "a ui_capture shot has no performers");
    if (audio !== "none") addIssue(ctx, ["performance", "audio", "mode"], "a ui_capture shot has no audio");
  }

  const allowed = allowedAudioModes(source, characters);
  if (allowed !== undefined && audio !== undefined && !allowed.includes(audio)) {
    addIssue(ctx, ["performance", "audio", "mode"], `${source} with ${characters} performers cannot use '${audio}' audio`);
  }

  // clientMark: the mark is placed on a generated still only.
  if (shot.clientMark !== undefined && source !== "generated") {
    addIssue(ctx, ["performance", "source", "kind"], "a client mark is placed on a generated still, so the shot's source must be generated");
  }
});

export type ShotContract = z.infer<typeof shotContractSchema>;

export function validateShotContract(value: unknown): StudioValidationResult<ShotContract> {
  return validateWithZod(shotContractSchema, value);
}
