import { z } from "zod";
import { isStudioReviewText } from "./review-anchor.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

/** The sha256 of contracts/studio/common.schema.json. The mirror agreement test checks this pin. */
export const STUDIO_COMMON_SCHEMA_SHA256 = "6f93ad8e05f718dafc9d860f0463448e320155c7ff47c10628a3187f34398bfc";

/** Every JSON Schema maximum in this file is Number.MAX_SAFE_INTEGER. */
const MAX_SAFE = Number.MAX_SAFE_INTEGER;

/** Zod mirror of every $defs entry in common.schema.json. Each export is named `<name>Schema`. */

export const nonEmptyStringSchema = z.string().min(1).regex(/.*\S.*/);
export const digestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const timestampSchema = z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,9})?Z$/);
export const dateSchema = z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/);
export const positiveIntegerSchema = z.number().int().min(1).max(MAX_SAFE);
export const nonNegativeIntegerSchema = z.number().int().min(0).max(MAX_SAFE);
export const microUsdSchema = nonNegativeIntegerSchema;
export const localIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
export const transitionIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*~[A-Za-z0-9][A-Za-z0-9._-]*$/);
export const recordIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const productionIdSchema = nonEmptyStringSchema.refine((value) => [...value].length <= 500, "must be at most 500 characters");

export const artifactTypeSchema = z.enum([
  "brief",
  "audience",
  "constraints",
  "deliverables",
  "premise",
  "directions",
  "poc-study",
  "canon",
  "cast",
  "references",
  "series-state",
  "synopsis",
  "beats",
  "treatment",
  "episode-arc",
  "script",
  "voice-direction",
  "claims",
  "direction-book",
  "shot-contract",
  "routing",
  "transition",
  "transition-intent",
  "passage",
  "recording-plan",
  "audio-relation",
  "recording",
  "recording-set",
  "transcript",
  "bridge-frame",
  "production-plan",
  "board-study",
  "board",
  "scratch-narration",
  "temp-score",
  "animatic",
  "source",
  "shot-still",
  "take",
  "bridge-take",
  "voice-take",
  "score-take",
  "sound",
  "takes-reel",
  "voice-reel",
  "score-reel",
  "sound-reel",
  "cut-proxy",
  "program-mix",
  "finished-cut",
  "master",
  "timeline",
  "sound-edit",
  "edit-decision",
  "picture-treatment",
  "mix",
  "titles",
  "captions",
  "master-spec",
  "delivery-manifest",
  "destinations",
  "brand",
  "product",
  "ident",
]);
export const artifactIdSchema = z.string().regex(/^[a-z][a-z0-9-]*(\/[A-Za-z0-9][A-Za-z0-9._~-]*)*$/);
export const artifactRefSchema = z
  .object({ artifactId: artifactIdSchema, revision: positiveIntegerSchema, digest: digestSchema })
  .strict();
export const opaqueAccountIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const normalizedEmailSchema = z.string().regex(/^[^@\sA-Z]+@[^@\sA-Z]+$/);

const personPrincipalSchema = z.object({ kind: z.literal("person"), accountId: opaqueAccountIdSchema }).strict();
const agentPrincipalSchema = z
  .object({ kind: z.literal("agent"), clientId: nonEmptyStringSchema, onBehalfOf: opaqueAccountIdSchema })
  .strict();
const systemPrincipalSchema = z.object({ kind: z.literal("system"), component: nonEmptyStringSchema }).strict();
export const principalSchema = z.discriminatedUnion("kind", [personPrincipalSchema, agentPrincipalSchema, systemPrincipalSchema]);
const timelineLabelSchema = z.string().min(1).refine((label) => [...label].length <= 200, "must be at most 200 characters");
const timelineIdSchema = z.union([localIdSchema, z.string().refine(isStudioReviewText, "must be 1 to 500 characters")]);

export const anchorSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("frame"),
      frame: nonNegativeIntegerSchema,
      sourceShotId: localIdSchema.optional(),
      sourceFrame: nonNegativeIntegerSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("time"),
      ms: nonNegativeIntegerSchema,
      sourceCueId: localIdSchema.optional(),
      sourceShotId: localIdSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("region"),
      frame: nonNegativeIntegerSchema,
      x: z.number().min(0).max(1),
      y: z.number().min(0).max(1),
      width: z.number().gt(0).max(1),
      height: z.number().gt(0).max(1),
      artifact: artifactRefSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("line"),
      artifactId: artifactIdSchema,
      path: nonEmptyStringSchema,
      range: z.object({ from: nonNegativeIntegerSchema, to: nonNegativeIntegerSchema }).strict(),
      revision: positiveIntegerSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("object"),
      objectId: nonEmptyStringSchema,
      digest: digestSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("timeline"),
      start: nonNegativeIntegerSchema,
      duration: z.number().int().min(1).max(216000),
      rate: z.number().int().min(1).max(120),
      track: timelineIdSchema.nullable(),
      trackLabel: timelineLabelSchema.nullable(),
      item: timelineIdSchema.nullable(),
      itemLabel: timelineLabelSchema.nullable(),
    })
    .strict(),
]).superRefine((anchor, ctx) => {
  if (anchor.kind !== "timeline") return;
  if (anchor.item !== null && anchor.track === null) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["item"], message: "an item requires a track" });
  }
  if ((anchor.track === null) !== (anchor.trackLabel === null)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["trackLabel"], message: "a track and its label must be present together" });
  }
  if ((anchor.item === null) !== (anchor.itemLabel === null)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["itemLabel"], message: "an item and its label must be present together" });
  }
});

export const canonKeySchema = nonEmptyStringSchema;
export const canonRefSchema = z.object({ key: canonKeySchema, digest: digestSchema }).strict();
export const prohibitionKindSchema = z.enum(["generated_imagery", "likeness", "text", "logo", "camera_move", "other"]);
export const prohibitionSchema = z.object({ kind: prohibitionKindSchema, detail: nonEmptyStringSchema }).strict();
export const modelCapabilitySchema = z.enum([
  "startFrame",
  "endFrame",
  "referenceImage",
  "referenceVideo",
  "nativeAudio",
  "lipSync",
  "seedControl",
  "deterministic",
  "textToVideo",
  "imageToVideo",
  "imageEdit",
  "videoEdit",
  "imageTo3d",
  "textTo3d",
  "readsImages",
  "readsVideo",
  "readsAudio",
  "structuredOutput",
]);
export const priceUnitSchema = z.enum([
  "per_second_output",
  "per_minute_output",
  "per_image",
  "per_megapixel",
  "per_request",
  "per_output",
  "per_model",
  "per_1k_characters",
  "per_million_input_tokens",
  "per_million_output_tokens",
  "unstated",
]);
/** The model capability set without startFrame, which a requirement cannot name (the schema's allOf with `not`). */
export const requirementCapabilitySchema = z.enum([
  "endFrame",
  "referenceImage",
  "referenceVideo",
  "nativeAudio",
  "lipSync",
  "seedControl",
  "deterministic",
  "textToVideo",
  "imageToVideo",
  "imageEdit",
  "videoEdit",
  "imageTo3d",
  "textTo3d",
  "readsImages",
  "readsVideo",
  "readsAudio",
  "structuredOutput",
]);
export const stillSourceSchema = z.enum(["generated", "source_excerpt", "ui_capture", "composite"]);
export const startFrameRequirementSchema = z.enum(["required", "none"]);
export const audioModeSchema = z.enum(["none", "native_joint", "retained_source", "corrected_dub", "audio_conditioned_performance"]);
export const transitionMethodSchema = z.enum(["cut", "dissolve", "match", "effect", "generated_bridge"]);
export const contractTransitionMethodSchema = z.enum(["match", "generated_bridge"]);
export const editorialTransitionMethodSchema = z.enum(["cut", "dissolve", "effect"]);
export const correspondenceSchema = z.enum(["graphic", "action", "gaze", "motion"]);
export const audioRelationSchema = z.enum(["none", "j_cut", "l_cut", "continuous_bed"]);
export const passageConstructionSchema = z.enum(["whole", "stitched", "bridged"]);
export const aspectRatioSchema = z.enum(["16:9", "9:16", "1:1", "4:3"]);
export const resolutionSchema = z
  .object({ width: z.number().int().min(16).max(8192), height: z.number().int().min(16).max(8192) })
  .strict();
export const durationEnvelopeSchema = z
  .object({ minFrames: positiveIntegerSchema, maxFrames: positiveIntegerSchema })
  .strict();
export const workflowStatusSchema = z.enum([
  "pending",
  "running",
  "waiting_provider",
  "waiting_agent",
  "waiting_human",
  "held",
  "passed",
  "failed",
  "stale",
  "cancelled",
]);
export const statusReasonCodeSchema = z.enum([
  "evidence_missing",
  "instrument_unavailable",
  "unarmed",
  "inconclusive",
  "policy_invalid",
  "binding_unavailable",
  "outputs_incomplete",
  "clause_unmeasured",
  "prohibition",
  "rights_missing",
  "handle_deficit",
  "spend_refused",
  "budget_breached",
  "quote_unavailable",
  "route_unavailable",
  "credential_unavailable",
  "provider_unavailable",
  "submission_unknown",
  "feedback_unresolved",
  "not_started",
  "upstream_not_passed",
  "decision_required",
  "binding_moved",
  "gate_failed",
  "rights_withdrawn",
  "work_unusable",
  "context_too_large",
  "no_technique",
]);
export const refusalCodeSchema = z.enum([
  "authority_request",
  "out_of_scope",
  "prohibited_content",
  "canon_conflict",
  "likeness_or_identity",
  "claim_without_source",
  "simulated_audience",
  "needs_contract_change",
  "missing_requirements",
  "over_budget",
  "locked",
  "read_only",
  "too_large",
  "expired",
  "unsupported",
  "inherited",
]);
export const changeOriginSchema = z.enum(["human_edit", "change_request", "agent_proposal", "generation", "transform"]);
export const authoritySchema = z.enum(["instrument", "agent", "human"]);
export const engineStationSchema = z.enum(["intent", "produce", "deliver"]);
export const engineGateSchema = z.enum([
  "plan",
  "board",
  "greenlight",
  "animatic",
  "screening",
  "still",
  "technical",
  "review",
  "cut_lock",
  "assembly",
  "package",
  "bridge_continuity",
]);
export const humanStageSchema = z.enum(["board", "plan", "screening", "still", "take", "escalation", "cut", "package"]);
export const decisionValueSchema = z.enum(["approve", "reject"]);
export const unitKindSchema = z.enum(["intent", "shot", "audio", "passage", "bridge", "cut", "deliver"]);
export const creativeStationSchema = z.enum([
  "brief",
  "audience",
  "constraints",
  "deliverable-intent",
  "premise",
  "directions",
  "proof-of-concept",
  "constitution",
  "people",
  "references",
  "series-memory",
  "synopsis",
  "beat-map",
  "treatment",
  "episode-arc",
  "pages",
  "dialogue-voice",
  "claims",
  "script-review",
  "direction-book",
  "shot-plan",
  "storyboard",
  "bridges",
  "animatic",
  "screening",
  "sources",
  "takes",
  "voice",
  "score",
  "sound",
  "shot-review",
  "cut",
  "continuity",
  "sound-edit",
  "cut-review",
  "picture",
  "mix",
  "titles-captions",
  "qc",
  "master-spec",
  "package",
  "release",
  "destinations",
  "archive",
]);
export const operationClassSchema = z.enum([
  "poc-study",
  "board-study",
  "shot-still",
  "still-edit",
  "shot-video",
  "shot-edit",
  "model-3d",
  "scratch-narration",
  "final-voice",
  "temp-score",
  "score",
  "sound-effect",
  "lip-sync",
  "model-review",
  "gate-instrument",
  "change-interpretation",
  "agent-authoring",
]);
export const spendClassSchema = z.enum(["analysis", "sketch", "animatic", "still", "production", "finishing"]);
export const roleSchema = z.enum(["owner", "approver", "screener", "delegate", "director", "editor", "agent"]);
export const studioMediumSchema = z.enum(["picture", "audio"]);
export const controlMediumSchema = z.enum(["cel_animation", "photoreal", "image", "audio", "document"]);
export const providerIdSchema = z.string().regex(/^[a-z][A-Za-z0-9]*$/);
export const modelRefSchema = z.object({ provider: providerIdSchema, model: nonEmptyStringSchema }).strict();
export const factSourceSchema = z
  .object({
    kind: z.enum(["provider_document", "provider_api", "measurement", "price_index"]),
    url: z.string().regex(/^https:\/\//).optional(),
    title: nonEmptyStringSchema.optional(),
    sha256: digestSchema.optional(),
    observedAt: z.union([dateSchema, timestampSchema]),
  })
  .strict();
export const unknownFactSchema = z.object({ unknown: z.literal(true) }).strict();
export const findingSchema = z
  .object({
    ref: nonEmptyStringSchema,
    status: z.enum(["open", "closed_by_schema"]),
    note: nonEmptyStringSchema,
  })
  .strict();

const schemaRejectSchema = z
  .object({ layer: z.literal("schema"), instancePath: z.string(), keyword: nonEmptyStringSchema })
  .strict();
const mirrorRejectSchema = z.object({ layer: z.literal("mirror"), field: nonEmptyStringSchema }).strict();

export const fixtureProvenanceEntrySchema = z
  .object({
    class: z.enum(["converted", "authored-from-facts", "upgraded", "synthetic"]),
    sources: z.array(nonEmptyStringSchema),
    assumptions: z.array(nonEmptyStringSchema),
    dropped: z.array(nonEmptyStringSchema),
    target: z.string().regex(/^#\/\$defs\/[A-Za-z0-9_]+$/).optional(),
    external: z.array(nonEmptyStringSchema).optional(),
    rejects: z.discriminatedUnion("layer", [schemaRejectSchema, mirrorRejectSchema]).optional(),
  })
  .strict();
export const fixtureProvenanceSchema = z
  .object({
    schemaVersion: z.literal(1),
    fixtures: z.record(z.string(), fixtureProvenanceEntrySchema),
    external: z
      .array(nonEmptyStringSchema)
      .min(1)
      .refine((items) => new Set(items).size === items.length, "must be unique")
      .optional(),
  })
  .strict();

/** Every $defs entry, keyed by its name in common.schema.json. The drift test checks this set against the file. */
export const STUDIO_COMMON_DEFS = {
  nonEmptyString: nonEmptyStringSchema,
  digest: digestSchema,
  timestamp: timestampSchema,
  date: dateSchema,
  positiveInteger: positiveIntegerSchema,
  nonNegativeInteger: nonNegativeIntegerSchema,
  microUsd: microUsdSchema,
  localId: localIdSchema,
  transitionId: transitionIdSchema,
  recordId: recordIdSchema,
  productionId: productionIdSchema,
  artifactType: artifactTypeSchema,
  artifactId: artifactIdSchema,
  artifactRef: artifactRefSchema,
  opaqueAccountId: opaqueAccountIdSchema,
  normalizedEmail: normalizedEmailSchema,
  principal: principalSchema,
  anchor: anchorSchema,
  canonKey: canonKeySchema,
  canonRef: canonRefSchema,
  prohibitionKind: prohibitionKindSchema,
  prohibition: prohibitionSchema,
  modelCapability: modelCapabilitySchema,
  priceUnit: priceUnitSchema,
  requirementCapability: requirementCapabilitySchema,
  stillSource: stillSourceSchema,
  startFrameRequirement: startFrameRequirementSchema,
  audioMode: audioModeSchema,
  transitionMethod: transitionMethodSchema,
  contractTransitionMethod: contractTransitionMethodSchema,
  editorialTransitionMethod: editorialTransitionMethodSchema,
  correspondence: correspondenceSchema,
  audioRelation: audioRelationSchema,
  passageConstruction: passageConstructionSchema,
  aspectRatio: aspectRatioSchema,
  resolution: resolutionSchema,
  durationEnvelope: durationEnvelopeSchema,
  workflowStatus: workflowStatusSchema,
  statusReasonCode: statusReasonCodeSchema,
  refusalCode: refusalCodeSchema,
  changeOrigin: changeOriginSchema,
  authority: authoritySchema,
  engineStation: engineStationSchema,
  engineGate: engineGateSchema,
  humanStage: humanStageSchema,
  decisionValue: decisionValueSchema,
  unitKind: unitKindSchema,
  creativeStation: creativeStationSchema,
  operationClass: operationClassSchema,
  spendClass: spendClassSchema,
  role: roleSchema,
  studioMedium: studioMediumSchema,
  controlMedium: controlMediumSchema,
  providerId: providerIdSchema,
  modelRef: modelRefSchema,
  factSource: factSourceSchema,
  unknownFact: unknownFactSchema,
  finding: findingSchema,
  fixtureProvenanceEntry: fixtureProvenanceEntrySchema,
  fixtureProvenance: fixtureProvenanceSchema,
} as const;

/** Validators keyed by the fixture target form `#/$defs/<name>`, for the harness mirror. */
export const studioCommonDefValidators: Readonly<Record<string, (value: unknown) => StudioValidationResult<unknown>>> =
  Object.fromEntries(
    Object.entries(STUDIO_COMMON_DEFS).map(([name, schema]) => [`#/$defs/${name}`, (value: unknown) => validateWithZod(schema, value)] as const),
  );

export type ArtifactType = z.infer<typeof artifactTypeSchema>;
export type ArtifactRef = z.infer<typeof artifactRefSchema>;
export type Principal = z.infer<typeof principalSchema>;
export type CanonRef = z.infer<typeof canonRefSchema>;
export type Prohibition = z.infer<typeof prohibitionSchema>;
export type ProhibitionKind = z.infer<typeof prohibitionKindSchema>;
export type ModelCapability = z.infer<typeof modelCapabilitySchema>;
export type PriceUnit = z.infer<typeof priceUnitSchema>;
export type RequirementCapability = z.infer<typeof requirementCapabilitySchema>;
export type StillSource = z.infer<typeof stillSourceSchema>;
export type StartFrameRequirement = z.infer<typeof startFrameRequirementSchema>;
export type AudioMode = z.infer<typeof audioModeSchema>;
export type TransitionMethod = z.infer<typeof transitionMethodSchema>;
export type ContractTransitionMethod = z.infer<typeof contractTransitionMethodSchema>;
export type EditorialTransitionMethod = z.infer<typeof editorialTransitionMethodSchema>;
export type Correspondence = z.infer<typeof correspondenceSchema>;
export type AudioRelation = z.infer<typeof audioRelationSchema>;
export type PassageConstruction = z.infer<typeof passageConstructionSchema>;
export type AspectRatio = z.infer<typeof aspectRatioSchema>;
export type Resolution = z.infer<typeof resolutionSchema>;
export type DurationEnvelope = z.infer<typeof durationEnvelopeSchema>;
export type WorkflowStatus = z.infer<typeof workflowStatusSchema>;
export type StatusReasonCode = z.infer<typeof statusReasonCodeSchema>;
export type RefusalCode = z.infer<typeof refusalCodeSchema>;
export type ChangeOrigin = z.infer<typeof changeOriginSchema>;
export type Authority = z.infer<typeof authoritySchema>;
export type EngineStation = z.infer<typeof engineStationSchema>;
export type EngineGate = z.infer<typeof engineGateSchema>;
export type HumanStage = z.infer<typeof humanStageSchema>;
export type DecisionValue = z.infer<typeof decisionValueSchema>;
export type UnitKind = z.infer<typeof unitKindSchema>;
export type CreativeStation = z.infer<typeof creativeStationSchema>;
export type OperationClass = z.infer<typeof operationClassSchema>;
export type SpendClass = z.infer<typeof spendClassSchema>;
export type Role = z.infer<typeof roleSchema>;
export type StudioMedium = z.infer<typeof studioMediumSchema>;
export type ControlMedium = z.infer<typeof controlMediumSchema>;
export type ModelRef = z.infer<typeof modelRefSchema>;
export type FactSource = z.infer<typeof factSourceSchema>;
export type Finding = z.infer<typeof findingSchema>;
export type FixtureProvenance = z.infer<typeof fixtureProvenanceSchema>;
export type FixtureProvenanceEntry = z.infer<typeof fixtureProvenanceEntrySchema>;
