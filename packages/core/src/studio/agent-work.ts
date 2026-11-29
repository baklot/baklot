import { z } from "zod";
import { studioAgentRoleIdSchema } from "./agent-charter.ts";
import { studioAgentExecutorChoiceSchema } from "./agent-executor.ts";
import { agentBoundedText } from "./agent-rules.ts";
import { REVIEW_MEDIA_PERMANENT_CODES } from "./review-media.ts";
import {
  artifactIdSchema, artifactRefSchema, creativeStationSchema, digestSchema, engineGateSchema,
  nonEmptyStringSchema, nonNegativeIntegerSchema, positiveIntegerSchema, principalSchema,
  productionIdSchema, statusReasonCodeSchema, timestampSchema,
} from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

/** SHA-256 pins for the three persisted record schemas. */
export const AGENT_WORK_SCHEMA_SHA256 = "53820eb27c9d59cc28550c63c4c255143dbdcfe6de166d7b098d3ce178645859";
export const AGENT_CANDIDATE_SCHEMA_SHA256 = "4224b77d361f0227b0a1cd1ffa694c7f2ca47024597eac3a7cfbc3fe5523d31d";
export const AGENT_READ_SCHEMA_SHA256 = "47a3a97d1bcdb73f7120b7f87a7a328c27d06102a4e0086cd29a513ba7bad69e";

export const STUDIO_AGENT_WORK_FORMAT = "studio-agent-work-v1";
export const STUDIO_AGENT_WORK_INDEX_FORMAT = "studio-agent-work-index-v1";
export const STUDIO_AGENT_WORK_OPEN_FORMAT = "studio-agent-work-open-v1";
export const STUDIO_AGENT_CANDIDATE_FORMAT = "studio-agent-candidate-v1";
export const STUDIO_AGENT_CANDIDATE_HEAD_FORMAT = "studio-agent-candidate-head-v1";
export const STUDIO_AGENT_READ_FORMAT = "studio-agent-read-v1";
export const STUDIO_AGENT_READ_HEAD_FORMAT = "studio-agent-read-head-v1";

export const studioAgentWorkIdSchema = z.string().regex(/^work_[a-f0-9]{64}$/);
export const studioAgentCandidateIdSchema = z.string().regex(/^cand_[a-f0-9]{32}$/);
export const studioAgentReadIdSchema = z.string().regex(/^read_[a-f0-9]{32}$/);
export const studioAgentWorkKindSchema = z.enum(["make", "revise", "read"]);
export const studioAgentWorkStateSchema = z.enum(["queued", "running", "done", "held", "unusable", "superseded"]);

/** Null is the never-held epoch. Missing is accepted only for pre-hold legacy records. */
const workEpochSchema = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/).nullable();

const manifestItemSchema = z.object({ kind: nonEmptyStringSchema, id: nonEmptyStringSchema, digest: digestSchema }).strict();
export const studioAgentContextSchema = z.object({ items: z.array(manifestItemSchema), digest: digestSchema }).strict();
const candidateSubjectSchema = z.object({ kind: z.literal("candidate"), candidateId: studioAgentCandidateIdSchema }).strict();
const revisionSubjectSchema = z.object({ kind: z.literal("revision"), artifactId: artifactIdSchema, revision: positiveIntegerSchema, digest: digestSchema }).strict();
const workGateSubjectSchema = z.object({ kind: z.literal("gate"), actionId: nonEmptyStringSchema }).strict();
const readGateSubjectSchema = z.object({ kind: z.literal("gate"), actionId: nonEmptyStringSchema, gate: engineGateSchema, unitId: nonEmptyStringSchema }).strict();
export const studioAgentWorkStartedBySchema = z.object({
  kind: z.enum(["commission", "stage_call", "decision", "version", "make_again", "approval"]),
  stageId: creativeStationSchema,
  id: nonEmptyStringSchema,
  at: timestampSchema,
  person: principalSchema,
}).strict();


export const studioAgentWorkRecordSchema = z.object({
  schemaVersion: z.literal(1),
  format: z.literal(STUDIO_AGENT_WORK_FORMAT),
  workId: studioAgentWorkIdSchema,
  productionId: productionIdSchema,
  stageId: creativeStationSchema,
  role: studioAgentRoleIdSchema,
  kind: studioAgentWorkKindSchema,
  executor: studioAgentExecutorChoiceSchema.nullable(),
  startedBy: studioAgentWorkStartedBySchema,
  attempt: positiveIntegerSchema,
  connectedFailures: z.union([z.literal(1), z.literal(2)]).optional(),
  bases: z.array(artifactRefSchema),
  from: z.object({ candidateId: studioAgentCandidateIdSchema }).strict().nullable(),
  subject: z.discriminatedUnion("kind", [candidateSubjectSchema, revisionSubjectSchema, workGateSubjectSchema]).nullable(),
  noteIds: z.array(nonEmptyStringSchema),
  notesStageId: creativeStationSchema.nullable(),
  inputBindingDigest: digestSchema,
  /**
   * The confirmed price this work draws on when it differs from the call or decision that started it: a read of a study draws on
   * the budget of the action that made the study, and a retry keeps the budget of the work it replaces.
   */
  budgetId: nonEmptyStringSchema.optional(),
  /** Epoch in which this work was created; absent on legacy records. */
  authorizedEpoch: workEpochSchema.optional(),
  /** Release whose replay created this work; creation-only. */
  releaseHoldId: workEpochSchema.unwrap().optional(),
  instructionsDigest: digestSchema.nullable(),
  contextDigest: digestSchema.nullable(),
  context: studioAgentContextSchema.nullable(),
  state: studioAgentWorkStateSchema,
  hold: z.object({
    reason: statusReasonCodeSchema, detail: z.string(), media: z.object({
      stageId: creativeStationSchema, version: positiveIntegerSchema.nullable(),
      failure: z.object({ scope: z.enum(["copy", "speech"]), code: z.enum(REVIEW_MEDIA_PERMANENT_CODES) }).strict().nullable(),
    }).strict().optional()
  }).strict().nullable(),
  lease: z.object({ owner: nonEmptyStringSchema, claimId: nonEmptyStringSchema, epoch: nonNegativeIntegerSchema, expiresAtMs: nonNegativeIntegerSchema, workEpoch: workEpochSchema.optional() }).strict().nullable(),
  operationIds: z.array(nonEmptyStringSchema),
  resultId: nonEmptyStringSchema.nullable(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
}).strict().superRefine((work, ctx) => {
  if (work.startedBy.kind === "approval") {
    if (!workEpochSchema.unwrap().safeParse(work.startedBy.id).success) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["startedBy", "id"], message: "approval must name a hold" });
    if (work.startedBy.person.kind !== "person") ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["startedBy", "person"], message: "approval requires a person" });
    if (work.authorizedEpoch !== work.startedBy.id || work.releaseHoldId !== work.startedBy.id) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["startedBy", "id"], message: "approval must match its release origin" });
  }
  if (work.releaseHoldId !== undefined && work.releaseHoldId !== work.authorizedEpoch) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["releaseHoldId"], message: "must match the creation authorization epoch" });
  if (work.connectedFailures === 2 && work.state !== "unusable" && work.state !== "superseded") ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["state"], message: "two connected failures require unusable or superseded work" });
  if (work.state === "queued" && (work.executor !== null || work.lease !== null)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["executor"], message: "queued work is unclaimed" });
  if (work.state === "running" && (work.executor === null || work.lease === null)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["lease"], message: "running work names its claimant" });
  if (work.state === "done" && work.resultId === null) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["resultId"], message: "done work names its result" });
  if (work.state === "held" && work.hold === null) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["hold"], message: "held work names its reason" });
  if (work.context !== null && work.context.digest !== work.contextDigest) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["contextDigest"], message: "must match the context manifest" });
  if ((work.noteIds.length === 0) !== (work.notesStageId === null)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["notesStageId"], message: "the notes' stage is present exactly when notes are named" });
});

export const studioAgentWorkIndexSchema = z.object({
  schemaVersion: z.literal(1),
  format: z.literal(STUDIO_AGENT_WORK_INDEX_FORMAT),
  open: z.array(z.object({ workId: studioAgentWorkIdSchema, stageId: creativeStationSchema, kind: studioAgentWorkKindSchema, executor: studioAgentExecutorChoiceSchema.nullable(), state: studioAgentWorkStateSchema }).strict().superRefine((entry, ctx) => {
    if (entry.state === "queued" && entry.executor !== null) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["executor"], message: "queued work is unclaimed" });
    if (entry.state === "running" && entry.executor === null) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["executor"], message: "running work names its executor" });
  })),
  runner: z.object({ executionNonce: nonEmptyStringSchema, expiresAtMs: nonNegativeIntegerSchema, workEpoch: workEpochSchema.optional() }).strict().nullable(),
  launch: z.object({
    attemptId: z.string().regex(/^[a-f0-9]{32}$/),
    epoch: workEpochSchema.optional(),
    sendPermit: z.object({ expiresAtMs: nonNegativeIntegerSchema, nonce: z.string().regex(/^[a-f0-9]{32}$/).optional() }).strict().optional(),
    executorRevision: nonNegativeIntegerSchema.optional(),
    nextAttemptAtMs: nonNegativeIntegerSchema.optional(),
    consumed: z.boolean().optional(),
    state: z.enum(["starting", "requested", "failed"]),
    at: z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/)
      .refine((value) => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value, "must be a canonical UTC timestamp"),
  }).strict().superRefine((launch, ctx) => {
    if ((launch.epoch === undefined) !== (launch.sendPermit === undefined)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "launch epoch and send permit must appear together" });
    }
  }).optional(),
}).strict();
export const studioAgentWorkOpenSchema = z.object({
  schemaVersion: z.literal(1),
  format: z.literal(STUDIO_AGENT_WORK_OPEN_FORMAT),
  items: z.array(z.object({ productionId: productionIdSchema, workId: studioAgentWorkIdSchema }).strict()),
}).strict();

const documentValueRefSchema = z.object({
  format: z.literal("json-pages-v1"), kind: z.literal("studio-document"), digest: digestSchema,
  bytes: positiveIntegerSchema, pageCount: positiveIntegerSchema,
}).strict().superRefine((ref, ctx) => {
  if (ref.pageCount !== Math.ceil(ref.bytes / 65536)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["pageCount"], message: "must match the byte count" });
});
const agentAnswerSchema = z.object({ noteId: nonEmptyStringSchema, body: agentBoundedText(600) }).strict();
const generationRequestSchema = z.object({
  unit: nonEmptyStringSchema, steeringNote: agentBoundedText(500),
  requirements: z.array(z.object({ guarantee: nonEmptyStringSchema, reason: agentBoundedText(300) }).strict()),
}).strict();
const candidateExecutorSchema = z.object({
  kind: z.enum(["hosted", "connected"]), provider: nonEmptyStringSchema.nullable(), model: nonEmptyStringSchema.nullable(),
  clientId: nonEmptyStringSchema.nullable(), parametersDigest: digestSchema.nullable(), promptDigest: digestSchema,
}).strict();

export const studioAgentCandidateSchema = z.object({
  schemaVersion: z.literal(1),
  format: z.literal(STUDIO_AGENT_CANDIDATE_FORMAT),
  candidateId: studioAgentCandidateIdSchema,
  workId: studioAgentWorkIdSchema,
  productionId: productionIdSchema,
  stageId: creativeStationSchema,
  role: studioAgentRoleIdSchema,
  kind: z.enum(["made", "generation_request"]),
  documents: z.array(z.object({ artifactId: artifactIdSchema, base: z.object({ revision: positiveIntegerSchema, digest: digestSchema }).strict().nullable(), content: documentValueRefSchema }).strict()),
  generation: generationRequestSchema.nullable(),
  expectedEffects: z.array(agentBoundedText(300)).max(8),
  answers: z.array(agentAnswerSchema),
  executor: candidateExecutorSchema,
  instructionsDigest: digestSchema,
  /** Absent only on legacy results whose received answer was not recorded. */
  answerDigest: digestSchema.optional(),
  context: studioAgentContextSchema,
  preview: z.object({ goesOutOfDate: z.array(nonEmptyStringSchema) }).strict(),
  operationIds: z.array(nonEmptyStringSchema),
  state: z.enum(["current", "accepted", "sent_back", "superseded"]),
  createdAt: timestampSchema,
}).strict().superRefine((candidate, ctx) => {
  if (candidate.kind === "made") {
    if (candidate.generation !== null) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["generation"], message: "made work has no generation request" });
    if (candidate.documents.length === 0) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["documents"], message: "made work has documents" });
    if (candidate.expectedEffects.length === 0) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["expectedEffects"], message: "made work describes its effects" });
  } else {
    if (candidate.generation === null) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["generation"], message: "a generation request names its request" });
    if (candidate.documents.length !== 0) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["documents"], message: "a generation request has no documents" });
  }
});
export const studioAgentCandidateHeadSchema = z.object({
  schemaVersion: z.literal(1), format: z.literal(STUDIO_AGENT_CANDIDATE_HEAD_FORMAT), candidateId: studioAgentCandidateIdSchema.nullable(),
}).strict();

export const studioAgentReadSchema = z.object({
  schemaVersion: z.literal(1),
  format: z.literal(STUDIO_AGENT_READ_FORMAT),
  readId: studioAgentReadIdSchema,
  workId: studioAgentWorkIdSchema.nullable(),
  productionId: productionIdSchema,
  stageId: creativeStationSchema,
  role: studioAgentRoleIdSchema,
  subject: z.discriminatedUnion("kind", [candidateSubjectSchema, revisionSubjectSchema, readGateSubjectSchema]),
  outcome: z.enum(["no_concerns", "concern", "inconclusive"]),
  text: agentBoundedText(2000),
  evidence: z.array(z.object({ id: nonEmptyStringSchema, digest: digestSchema }).strict()).max(50),
  watched: nonEmptyStringSchema,
  source: nonEmptyStringSchema.nullable(),
  gate: z.object({ actionId: nonEmptyStringSchema, result: z.enum(["pass", "fail", "env_blocked"]) }).strict().nullable(),
  instructionsDigest: digestSchema.nullable(),
  assessmentDigest: digestSchema.nullable(),
  /** Absent only on legacy results whose received answer was not recorded. */
  answerDigest: digestSchema.optional(),
  executor: z.object({ kind: z.enum(["hosted", "connected"]), provider: nonEmptyStringSchema.nullable(), model: nonEmptyStringSchema.nullable(), clientId: nonEmptyStringSchema.nullable(), promptDigest: digestSchema.nullable() }).strict(),
  operationIds: z.array(nonEmptyStringSchema),
  createdAt: timestampSchema,
}).strict().superRefine((read, ctx) => {
  if (read.executor.kind === "hosted") {
    if (read.instructionsDigest === null) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["instructionsDigest"], message: "hosted reads name their served instructions digest" });
    if (read.executor.promptDigest === null) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["executor", "promptDigest"], message: "hosted reads name their prompt digest" });
  }
  if ((read.subject.kind === "gate") !== (read.gate !== null)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["gate"], message: "gate subjects and outcomes must appear together" });
  } else if (read.subject.kind === "gate" && read.gate !== null) {
    if (read.gate.actionId !== read.subject.actionId) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["gate", "actionId"], message: "must match the subject action" });
    const expected = { no_concerns: "pass", concern: "fail", inconclusive: "env_blocked" } as const;
    if (read.gate.result !== expected[read.outcome]) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["gate", "result"], message: "must match the read outcome" });
  }
});
export const studioAgentReadHeadSchema = z.object({
  schemaVersion: z.literal(1), format: z.literal(STUDIO_AGENT_READ_HEAD_FORMAT),
  current: z.array(z.object({ role: studioAgentRoleIdSchema, readId: studioAgentReadIdSchema }).strict()),
}).strict().superRefine((head, ctx) => {
  if (new Set(head.current.map((item) => item.readId)).size !== head.current.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["current"], message: "read ids must be unique" });
  }
});

export type StudioAgentWorkRecord = z.infer<typeof studioAgentWorkRecordSchema>;
export type StudioAgentHoldMedia = NonNullable<NonNullable<StudioAgentWorkRecord["hold"]>["media"]>;
export type StudioAgentWorkIndex = z.infer<typeof studioAgentWorkIndexSchema>;
export type StudioAgentWorkOpen = z.infer<typeof studioAgentWorkOpenSchema>;
export type StudioAgentCandidate = z.infer<typeof studioAgentCandidateSchema>;
export type StudioAgentCandidateHead = z.infer<typeof studioAgentCandidateHeadSchema>;
export type StudioAgentRead = z.infer<typeof studioAgentReadSchema>;
export type StudioAgentReadHead = z.infer<typeof studioAgentReadHeadSchema>;
export type StudioAgentContext = z.infer<typeof studioAgentContextSchema>;

/** The logical subject of a read; revisions, digests and action bindings determine currency separately. */
export function studioAgentReadSlot(read: Pick<StudioAgentRead, "role" | "subject">): string {
  const subject = read.subject;
  switch (subject.kind) {
    case "revision": return JSON.stringify([read.role, "revision", subject.artifactId]);
    case "gate": return JSON.stringify([read.role, "gate", subject.unitId, subject.gate]);
    case "candidate": return JSON.stringify([read.role, "candidate", subject.candidateId]);
  }
}

export function validateStudioAgentWorkRecord(value: unknown): StudioValidationResult<StudioAgentWorkRecord> { return validateWithZod(studioAgentWorkRecordSchema, value); }
export function validateStudioAgentWorkIndex(value: unknown): StudioValidationResult<StudioAgentWorkIndex> { return validateWithZod(studioAgentWorkIndexSchema, value); }
export function validateStudioAgentWorkOpen(value: unknown): StudioValidationResult<StudioAgentWorkOpen> { return validateWithZod(studioAgentWorkOpenSchema, value); }
export function validateStudioAgentCandidate(value: unknown): StudioValidationResult<StudioAgentCandidate> { return validateWithZod(studioAgentCandidateSchema, value); }
export function validateStudioAgentCandidateHead(value: unknown): StudioValidationResult<StudioAgentCandidateHead> { return validateWithZod(studioAgentCandidateHeadSchema, value); }
export function validateStudioAgentRead(value: unknown): StudioValidationResult<StudioAgentRead> { return validateWithZod(studioAgentReadSchema, value); }
export function validateStudioAgentReadHead(value: unknown): StudioValidationResult<StudioAgentReadHead> { return validateWithZod(studioAgentReadHeadSchema, value); }

export const studioAgentWorkDefValidators: Readonly<Record<string, (value: unknown) => StudioValidationResult<unknown>>> = {
  "#/$defs/index": validateStudioAgentWorkIndex,
  "#/$defs/openIndex": validateStudioAgentWorkOpen,
};
export const studioAgentCandidateDefValidators: Readonly<Record<string, (value: unknown) => StudioValidationResult<unknown>>> = {
  "#/$defs/head": validateStudioAgentCandidateHead,
};
export const studioAgentReadDefValidators: Readonly<Record<string, (value: unknown) => StudioValidationResult<unknown>>> = {
  "#/$defs/head": validateStudioAgentReadHead,
};
