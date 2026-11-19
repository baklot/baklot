import { z } from "zod";
import type { OperationClass } from "../../../../core/src/operation-classes.ts";
import { BOUNDED_QUOTE_SOURCES, QUOTE_SOURCES, type QuoteSource } from "../../../../core/src/provider-vocabulary.ts";
import { studioAssetVersionRefSchema, studioProjectIdSchema, type StudioAssetVersionRef } from "../../../../core/src/studio/asset-ref.ts";
import { artifactIdSchema, digestSchema, operationClassSchema } from "../../../../core/src/studio/common.ts";
import { hostedProductionPath, StateConflict, type StateTransaction } from "../production-state.ts";
import { canonicalStateJson } from "../state-values.ts";
import { studioAssetGenerationRequestIdSchema } from "./asset-generation-slot.ts";
import { STUDIO_LIBRARY_PRODUCTION_ID } from "./library.ts";
import { ownerActChallengePath, ownerActConsumedPath, ownerActId, ownerActPath } from "./owner-act-paths.ts";

/** Identifies the stored request and its exact project-owned asset version. */
export interface StudioAssetFeeIdentity {
 readonly requestId: string;
 readonly actionId: string;
 readonly logicalStepId: string;
 readonly inputDigest: string;
 readonly scope: { readonly kind: "project"; readonly id: string };
 readonly resultArtifactId: string;
 readonly attempt: number;
 readonly assetRef: StudioAssetVersionRef;
}

/** The approved maximum bounds a request, not the provider's eventual invoice. */
export interface StudioAssetFeeQuote {
 readonly operationClass: OperationClass;
 readonly provider: string;
 readonly model: string;
 readonly endpointId: string;
 readonly requestDigest: string;
 readonly transportDigest: string;
 readonly maximumMicros: number;
 readonly capMicros: number;
 readonly quoteSource: QuoteSource;
 readonly catalogRevision: string;
 readonly quotedAtMs: number;
}

export interface StudioAssetFee {
 readonly format: "studio-asset-fee-v1";
 readonly identity: StudioAssetFeeIdentity;
 readonly revision: number;
 readonly quote: StudioAssetFeeQuote;
 /** Ordered exactly as the action's immutable operation membership index. */
 readonly historyOperationIds: readonly string[];
 readonly approval: null | {
  readonly revision: number;
  readonly maximumMicros: number;
  readonly actId: string;
  readonly atMs: number;
  readonly operationIds: readonly string[];
 };
 readonly declined: null | { readonly revision: number; readonly maximumMicros: number; readonly actId: string; readonly atMs: number };
}

const nonempty = z.string().min(1).refine((value) => value.trim().length > 0 && Buffer.byteLength(value, "utf8") <= 500);
const positive = z.number().int().safe().positive();
const timestamp = z.number().int().safe().nonnegative();
const wireDigest = z.string().regex(/^[a-f0-9]{64}$/);
const operationId = z.string().regex(/^operation-[a-f0-9]{64}$/);
const identitySchema = z.object({
 requestId: studioAssetGenerationRequestIdSchema, actionId: nonempty, logicalStepId: nonempty, inputDigest: digestSchema,
 scope: z.object({ kind: z.literal("project"), id: studioProjectIdSchema }).strict(),
 resultArtifactId: artifactIdSchema, attempt: positive, assetRef: studioAssetVersionRefSchema,
}).strict().refine((identity) => identity.scope.id === identity.assetRef.projectId);
export const studioAssetFeeQuoteSchema = z.object({
 operationClass: operationClassSchema, provider: nonempty, model: nonempty, endpointId: nonempty,
 requestDigest: wireDigest, transportDigest: wireDigest, maximumMicros: positive, capMicros: positive,
 quoteSource: z.enum(QUOTE_SOURCES).refine((source) => BOUNDED_QUOTE_SOURCES.includes(source)),
 catalogRevision: nonempty, quotedAtMs: timestamp,
}).strict().refine((quote) => quote.maximumMicros <= quote.capMicros);
export const studioAssetFeeDecisionSchema = z.object({ revision: positive, maximumMicros: positive, actId: nonempty, atMs: timestamp }).strict();
const feeSchema = z.object({
 format: z.literal("studio-asset-fee-v1"), identity: identitySchema, revision: positive, quote: studioAssetFeeQuoteSchema,
 historyOperationIds: z.array(operationId),
 approval: studioAssetFeeDecisionSchema.extend({ operationIds: z.array(operationId) }).strict().nullable(),
 declined: studioAssetFeeDecisionSchema.nullable(),
}).strict().refine((fee) => {
 const history = new Set(fee.historyOperationIds);
 return history.size === fee.historyOperationIds.length &&
  (fee.approval === null || (fee.approval.revision === fee.revision && fee.approval.maximumMicros === fee.quote.maximumMicros &&
   new Set(fee.approval.operationIds).size === fee.approval.operationIds.length && fee.approval.operationIds.every((id) => history.has(id)))) &&
  (fee.declined === null || (fee.declined.revision === fee.revision && fee.declined.maximumMicros === fee.quote.maximumMicros));
});

export function studioAssetFeePath(accountId: string, actionId: string): string {
 if (!nonempty.safeParse(actionId).success) throw new StateConflict("invalid asset fee action");
 return `${hostedProductionPath(accountId, STUDIO_LIBRARY_PRODUCTION_ID)}/assetFees/${Buffer.from(actionId, "utf8").toString("base64url")}`;
}

/** A valid stored shape is not approval; spending also verifies its request and owner act. */
export async function readStudioAssetFee(reader: Pick<StateTransaction, "get">, accountId: string, actionId: string): Promise<StudioAssetFee | null> {
 const value = await reader.get<unknown>(studioAssetFeePath(accountId, actionId));
 if (value === null) return null;
 const parsed = feeSchema.safeParse(value);
 if (!parsed.success || parsed.data.identity.actionId !== actionId) throw new StateConflict("invalid asset fee");
 return parsed.data;
}

export function sameStudioAssetFeeValue(a: unknown, b: unknown): boolean {
 try { return canonicalStateJson(a) === canonicalStateJson(b); } catch { return false; }
}
function object(value: unknown): Record<string, unknown> | null {
 return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function sameDecision(value: unknown, expected: NonNullable<StudioAssetFee["declined"]> | null): boolean {
 if (expected === null) return value === null;
 const actual = object(value);
 return actual !== null && actual.revision === expected.revision && actual.maximumMicros === expected.maximumMicros && actual.actId === expected.actId && actual.atMs === expected.atMs;
}

/** The passkey challenge, consumed record and owner act must all name this exact fee. */
async function verifyOwnerDecision(tx: StateTransaction, accountId: string, fee: StudioAssetFee, decision: NonNullable<StudioAssetFee["declined"]>, kind: "approve_asset_fee" | "decline_asset_fee"): Promise<void> {
 const act = object(await tx.get<unknown>(ownerActPath(accountId, decision.actId)));
 const actor = object(act?.actor), subject = object(act?.subject);
 if (!act || act.format !== "owner-act-v1" || act.kind !== kind || !actor || actor.kind !== "person" || actor.accountId !== accountId ||
  typeof act.credentialId !== "string" || !act.credentialId.trim() || typeof act.challengeId !== "string" || !act.challengeId ||
  ownerActId(act.challengeId) !== decision.actId || act.at !== decision.atMs || !subject || subject.actionId !== fee.identity.actionId ||
  subject.revision !== decision.revision || subject.maximumMicros !== decision.maximumMicros) throw new StateConflict("asset fee owner decision unavailable");
 const challenge = object(await tx.get<unknown>(ownerActChallengePath(accountId, act.challengeId)));
 const challengeAct = object(challenge?.act), bound = object(challenge?.boundState), challengeActor = object(challenge?.actor);
 if (!challenge || challenge.format !== "owner-act-challenge-v1" || !challengeActor || challengeActor.kind !== "person" || challengeActor.accountId !== accountId ||
  !challengeAct || challengeAct.kind !== kind || challengeAct.actionId !== fee.identity.actionId || challengeAct.revision !== fee.revision || challengeAct.maximumMicros !== decision.maximumMicros ||
  !bound || bound.kind !== "asset_fee" || !sameStudioAssetFeeValue(bound.identity, fee.identity) || bound.revision !== fee.revision || !sameStudioAssetFeeValue(bound.quote, fee.quote) ||
  !Number.isSafeInteger(challenge.createdAt) || !Number.isSafeInteger(challenge.expiresAt) ||
  decision.atMs < (challenge.createdAt as number) || decision.atMs >= (challenge.expiresAt as number)) throw new StateConflict("asset fee owner decision unavailable");
 const after = object(act.after);
 if (!sameStudioAssetFeeValue(act.before, challenge.boundState) || bound.declined !== null || !after ||
  (kind === "approve_asset_fee" && (bound.approval !== null || after.declined !== null || !sameDecision(after.approval, decision))) ||
  (kind === "decline_asset_fee" && (!sameDecision(bound.approval, fee.approval) || !sameDecision(after.approval, fee.approval) || !sameDecision(after.declined, decision)))) {
  throw new StateConflict("asset fee owner decision unavailable");
 }
 const consumed = object(await tx.get<unknown>(ownerActConsumedPath(accountId, act.challengeId)));
 if (!consumed || consumed.actId !== decision.actId || consumed.credentialId !== act.credentialId || consumed.consumedAt !== decision.atMs) throw new StateConflict("asset fee owner decision unavailable");
}

export async function verifyStudioAssetFeeApprovalInTransaction(tx: StateTransaction, accountId: string, fee: StudioAssetFee): Promise<NonNullable<StudioAssetFee["approval"]>> {
 const approval = fee.approval;
 if (approval === null || fee.declined !== null) throw new StateConflict("asset fee is not approved");
 await verifyOwnerDecision(tx, accountId, fee, approval, "approve_asset_fee");
 return approval;
}

/** Close callers also verify the actual request, slot, terminal action and zero-liability history. */
export async function verifyStudioAssetFeeDeclineInTransaction(tx: StateTransaction, accountId: string, input: { readonly actionId: string; readonly requestId: string }): Promise<StudioAssetFee> {
 const fee = await readStudioAssetFee(tx, accountId, input.actionId);
 if (fee === null || fee.identity.requestId !== input.requestId || fee.declined === null) throw new StateConflict("asset fee decline unavailable");
 await verifyOwnerDecision(tx, accountId, fee, fee.declined, "decline_asset_fee");
 return fee;
}
