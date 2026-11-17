import { z } from "zod";
import { artifactIdSchema, artifactTypeSchema, digestSchema, opaqueAccountIdSchema, positiveIntegerSchema, principalSchema, productionIdSchema, timestampSchema } from "./common.ts";
import { changeOperationSchema } from "./change-proposal.ts";
import { studioLayerSchema } from "./shared-freeze.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";
import { studioAgentRoleIdSchema } from "./agent-charter.ts";

export const STUDIO_SHARED_PROPOSAL_SCHEMA_SHA256 = "08122913d737b6caa894c0efc6f2d39890e557fdff9d880466cea0ac0129f725";
export const STUDIO_SHARED_PROPOSAL_DECISION_SCHEMA_SHA256 = "f9e464af850e397a2116075369d39ecf1cb01252f985ca266173b07bd967307d";

export const sharedProposalIdSchema = z.string().regex(/^prop_[a-f0-9]{32}$/);
export const studioAssetRefSchema = z.object({
  clientId: z.string().regex(/^(?:own|c_[a-z2-7]{26})$/),
  where: z.string().regex(/^(?:client|s_[a-z2-7]{26}|[a-z][a-z0-9-]{0,63})$/),
  type: z.enum(["cast", "canon", "references", "direction-book", "brand", "product", "ident", "series-state", "rights"]),
  key: z.string().min(1).refine((value) => [...value].length <= 500),
}).strict();
export type StudioAssetRef = z.infer<typeof studioAssetRefSchema>;
export const studioWriteLayerSchema = z.union([studioLayerSchema, z.object({ kind: z.literal("production"), productionId: productionIdSchema }).strict()]);
const personSchema = z.object({ kind: z.literal("person"), accountId: opaqueAccountIdSchema }).strict();
const text = z.string().min(1).refine((value) => [...value].length <= 2000);
const writeSchema = z.union([
  z.object({ layer: studioWriteLayerSchema, artifactId: artifactIdSchema, type: artifactTypeSchema, baseRevision: positiveIntegerSchema.nullable(), baseDigest: digestSchema.nullable(), after: digestSchema }).strict(),
  z.object({ layer: z.object({ kind: z.literal("production"), productionId: productionIdSchema }).strict(), artifactId: artifactIdSchema, type: artifactTypeSchema, baseRevision: positiveIntegerSchema, baseDigest: digestSchema, remove: z.literal(true) }).strict(),
]);

export const sharedProposalSchema = z.object({
  schemaVersion: z.literal(1), proposalId: sharedProposalIdSchema, asset: studioAssetRefSchema,
  maker: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("system"), component: z.literal("studio.share") }).strict(),
    z.object({ kind: z.literal("person") }).strict(),
    z.object({ kind: z.literal("agent"), role: studioAgentRoleIdSchema, executor: z.enum(["hosted", "connected"]), model: z.string().nullable(), clientId: z.string().nullable() }).strict(),
  ]),
  summary: text, writes: z.array(writeSchema).min(1).max(20),
  request: z.object({ words: text, operations: z.array(changeOperationSchema) }).strict().nullable(),
  createdAt: timestampSchema,
}).strict().superRefine((proposal, ctx) => {
  const identities = new Set<string>();
  proposal.writes.forEach((write, index) => {
    if ((write.baseRevision === null) !== (write.baseDigest === null)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["writes", index, "baseDigest"], message: "base revision and digest must both be present or absent" });
    const identity = JSON.stringify([write.layer, write.artifactId]);
    if (identities.has(identity)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["writes", index, "artifactId"], message: "a proposal writes an artifact once" });
    identities.add(identity);
  });
});
export type SharedProposal = z.infer<typeof sharedProposalSchema>;
export const sharedProposalDecisionSchema = z.object({
  schemaVersion: z.literal(1), proposalId: sharedProposalIdSchema, outcome: z.enum(["accepted", "sent_back"]), actor: personSchema, at: timestampSchema,
  revisions: z.array(z.object({ layer: studioWriteLayerSchema, artifactId: artifactIdSchema, revision: positiveIntegerSchema, digest: digestSchema }).strict()).max(20),
  noteIds: z.array(z.string().regex(/^note_[A-Za-z0-9_-]{1,123}$/)),
}).strict().superRefine((decision, ctx) => {
  if (decision.outcome === "accepted" && (decision.revisions.length === 0 || decision.noteIds.length !== 0)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["revisions"], message: "accepted decisions carry revisions and no notes" });
  if (decision.outcome === "sent_back" && (decision.revisions.length !== 0 || decision.noteIds.length === 0)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["noteIds"], message: "sent-back decisions carry notes and no revisions" });
  if (new Set(decision.noteIds).size !== decision.noteIds.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["noteIds"], message: "note ids must be unique" });
});
export type SharedProposalDecision = z.infer<typeof sharedProposalDecisionSchema>;
export function validateSharedProposal(value: unknown): StudioValidationResult<SharedProposal> { return validateWithZod(sharedProposalSchema, value); }
export function validateSharedProposalDecision(value: unknown): StudioValidationResult<SharedProposalDecision> { return validateWithZod(sharedProposalDecisionSchema, value); }
