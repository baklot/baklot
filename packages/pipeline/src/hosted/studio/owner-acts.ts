/**
 * Owner acts (studio-application phase E, L54): the engine's only path that writes off an operation, clears a breach, or
 * moves a budget limit or a class cap. `set_limit` is the only engine writer of a budget limit and of
 * settings/operation-classes (test/studio/money-writers.test.ts pins that).
 *
 * Every act needs a person who owns the account (StudioAccountAuthority), a passkey assertion from the injected verifier,
 * and a challenge that binds the state the act changes. The verifier runs outside the transaction. The transaction then
 * reads the challenge, its consumption and its expiry again, checks the actor and the ownership, and refuses if the bound
 * state moved. The act, its consumption and its effect commit together or not at all. Every transaction here reads all it
 * needs before its first write, as the state database requires.
 *
 * A write-off settles through OperationRepository.writeOffOperation: its guard runs the act's checks, and its finish writes the
 * act record and the consumption, so the settlement, the record and the consumption commit together.
 */
import { z } from "zod";
import { dateSchema, localIdSchema, recordIdSchema, type Principal } from "../../../../core/src/studio/common.ts";
import { validateRightsRecord, type RightsRecord } from "../../../../core/src/studio/rights.ts";
import { operationCapFor, type OperationCap } from "../../../../core/src/operation-class-settings.ts";
import { OPERATION_CLASS_IDS, type OperationClass } from "../../../../core/src/operation-classes.ts";
import { BudgetRepository, productionBudgetPath, reservationPath, stationBudgetPath, validateReservationBudgetKind, type Budget, type BudgetTarget, type Reservation } from "../budget-state.ts";
import { ledgerAmounts, readOperationLedger } from "../operation-ledger.ts";
import { validateAccountedOperation } from "../operation-accounting.ts";
import { hostedActionOperationIndexPath, prepareActionOperationMembership, type ActionOperationIndex, type PreparedActionOperationMembership } from "../operation-index.ts";
import { operationClassSettingsPath, readOperationClassSettingsInTransaction } from "../operation-class-settings.ts";
import { hostedOperationPath, OperationRepository, type OperationAuthority, type ProviderOperation } from "../operation-state.ts";
import { hostedActionPath, hostedProductionPath, StateConflict, type Action, type ActionStatus, type Json, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { canonicalStateJson } from "../state-values.ts";
import { assertStudioAssetGenerationRequestCurrent } from "./asset-generation-request.ts";
import { readStudioAssetFee, type StudioAssetFee } from "./asset-fee-record.ts";
import { prepareStudioAssetFeeApprovalInTransaction, prepareStudioAssetFeeDeclineInTransaction, verifyStudioFeeWriteOffInTransaction } from "./asset-fees.ts";
import { commitStudioChangeLoss, readStudioChangeLossBound, savedInterpretationWriteOffEvidence, type StudioChangeLossBound } from "./change-quote.ts";
import { studioDigest, type StudioAccountAuthority, type StudioAssertionVerifier } from "./contract.ts";
import { nowOf, type StudioClockOptions } from "./controller-core.ts";
import { INTERPRETATION_CLASS } from "./interpretation-availability.ts";
import { isStudioState, STUDIO_ADMISSION } from "./kind.ts";
import { isStudioChecks, isStudioLibrary, STUDIO_CHECKS_PRODUCTION_ID, STUDIO_LIBRARY_PRODUCTION_ID } from "./library.ts";
import { ownerActChallengePath, ownerActConsumedPath, ownerActId, ownerActPath } from "./owner-act-paths.ts";
import { STUDIO_CHALLENGE_LIFETIME_MS } from "./review.ts";
import { prepareStudioRightsInTransaction, readStudioRightsRecord, StudioRightsHeld, studioRightsHistoryPath, studioRightsPath } from "./rights-ledger.ts";
import type { StudioWriteLayer } from "./scope-store.ts";
import { consentGrantChoicesCurrent, readConsentGrantChoices, type ConsentGrantChoices } from "./consent-grant.ts";
import { readStudioRecordedCharge, readStudioSettlementHold, studioProviderFailureSnapshotDigest, unverifiedHoldOf, unverifiedWriteOffEvidence, verifyStudioProviderFailureInTransaction, type StudioProviderFailureSnapshot, type StudioSettlementHold, type UnverifiedHold } from "./settlement.ts";
import { oxenWriteOffHeldBack, unverifiedWriteOffHold } from "./unverified-write-off.ts";
import { markStudioOpenWork } from "./open-work-index.ts";

export const OWNER_ACT_CHALLENGE_FORMAT = "owner-act-challenge-v1" as const;
export const OWNER_ACT_FORMAT = "owner-act-v1" as const;

/** The states a write-off settles from: submitted, with no settlement evidence (L54, 02 section 9.2). */
const WRITE_OFF_STATES: readonly ProviderOperation["state"][] = ["dispatching", "acknowledged", "result_ready", "unknown"];

export type StudioOwnerActRefusalCode = "not_found" | "not_owner" | "expired" | "consumed" | "moved" | "invalid_payload" | "verifier_refused" | "below_committed" | "too_many_runs" | "rights_missing" | "rights_withdrawn";

export class StudioOwnerActRefused extends Error {
 constructor(readonly code: StudioOwnerActRefusalCode, message: string) {
  super(message);
  this.name = "StudioOwnerActRefused";
 }
}

function refuse(code: StudioOwnerActRefusalCode, message: string): never {
 throw new StudioOwnerActRefused(code, message);
}

/** An asset-fee decision that is unavailable is a refusal, not an internal state conflict. */
async function refusingAssetFee<T>(code: "invalid_payload" | "moved", prepare: () => Promise<T>): Promise<T> {
 try { return await prepare(); }
 catch (error) {
  // A source licence withdrawn since the fee was quoted refuses the approval in the owner's own words.
  if (error instanceof StudioRightsHeld) refuse(error.reason, error.detail);
  if (error instanceof StateConflict) refuse(code, "the asset fee cannot take this decision");
  throw error;
 }
}

/** The breach a clear_breach names: settled operations whose amount exceeded their maximum, or the budget's own figures. */
export type OwnerBreachEvidence = { readonly kind: "settled_overrun"; readonly operationIds: readonly string[] } | { readonly kind: "budget_figures" };

export interface OwnerTargetLimit {
 readonly target: BudgetTarget;
 readonly limitMicros: number;
}

export interface OwnerClassCap {
 readonly operationClass: OperationClass;
 readonly maxOperationMicroUsd: number;
}

/** One entry of a set_limit list: a budget target with its limit, or a class cap (L81: one act, four targets). */
export type OwnerLimitEntry = OwnerTargetLimit | OwnerClassCap;

/** One owner act. `set_limit` takes a list of entries, or one class cap; the two arms differ by their fields. */
export type OwnerAct =
 | { readonly kind: "write_off"; readonly operationId: string }
 | { readonly kind: "write_off_many"; readonly operationIds: readonly string[]; readonly productionId?: string }
 | { readonly kind: "stop_waiting_change"; readonly productionId: string; readonly requestId: string; readonly acknowledgeLostAnswer: true }
 | { readonly kind: "clear_breach"; readonly target: BudgetTarget; readonly limitMicros: number; readonly evidence: OwnerBreachEvidence }
 | { readonly kind: "set_checks_budget"; readonly limitMicros: number }
 | { readonly kind: "withdraw_rights_grant"; readonly layer: StudioWriteLayer; readonly recordId: string }
 | { readonly kind: "grant_consent"; readonly productionId: string; readonly projectId: string; readonly subject: string; readonly evidence: string; readonly commercialUse: "allowed" | "prohibited"; readonly expires?: string }
 | { readonly kind: "approve_asset_fee" | "decline_asset_fee"; readonly actionId: string; readonly revision: number; readonly maximumMicros: number }
 | { readonly kind: "set_limit"; readonly targets: readonly OwnerLimitEntry[]; readonly studioOnly?: true }
 | ({ readonly kind: "set_limit" } & OwnerClassCap);

const nonEmpty = z.string().min(1);
const money = z.number().int().safe().min(0);
const budgetProductionId = nonEmpty.refine((id) => id !== STUDIO_LIBRARY_PRODUCTION_ID && id !== STUDIO_CHECKS_PRODUCTION_ID, "budget target must be a production");
const budgetTargetSchema = z.union([
 z.object({ kind: z.literal("production"), productionId: budgetProductionId }).strict(),
 z.object({ kind: z.literal("station"), productionId: budgetProductionId, stationId: nonEmpty }).strict(),
]);
const evidenceSchema = z.union([
 z.object({ kind: z.literal("settled_overrun"), operationIds: z.array(nonEmpty).min(1) }).strict(),
 z.object({ kind: z.literal("budget_figures") }).strict(),
]);
const operationClassSchema = z.enum(OPERATION_CLASS_IDS as unknown as [OperationClass, ...OperationClass[]]);
const rightsLayerSchema = z.union([
 z.object({ kind: z.literal("project"), projectId: nonEmpty }).strict(),
 z.object({ kind: z.literal("production"), productionId: nonEmpty }).strict(),
]);
const actSchema = z.union([
 z.object({ kind: z.literal("write_off"), operationId: nonEmpty }).strict(),
 z.object({ kind: z.literal("write_off_many"), operationIds: z.array(nonEmpty).min(1).max(50), productionId: nonEmpty.optional() }).strict(),
 z.object({ kind: z.literal("stop_waiting_change"), productionId: budgetProductionId.refine((id) => Buffer.byteLength(id, "utf8") <= 500), requestId: recordIdSchema, acknowledgeLostAnswer: z.literal(true) }).strict(),
 z.object({ kind: z.literal("clear_breach"), target: budgetTargetSchema, limitMicros: money, evidence: evidenceSchema }).strict(),
 z.object({ kind: z.literal("set_checks_budget"), limitMicros: money }).strict(),
 z.object({ kind: z.literal("withdraw_rights_grant"), layer: rightsLayerSchema, recordId: recordIdSchema }).strict(),
 z.object({ kind: z.literal("grant_consent"), productionId: budgetProductionId, projectId: recordIdSchema, subject: localIdSchema,
  evidence: z.string().trim().min(1).max(2000), commercialUse: z.enum(["allowed", "prohibited"]), expires: dateSchema.refine((value) => {
   const at = Date.parse(value);
   return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === value;
  }).optional() }).strict(),
 z.object({ kind: z.enum(["approve_asset_fee", "decline_asset_fee"]), actionId: nonEmpty, revision: z.number().int().positive().safe(), maximumMicros: z.number().int().positive().safe() }).strict(),
 z.object({ kind: z.literal("set_limit"), targets: z.array(z.union([z.object({ target: budgetTargetSchema, limitMicros: money }).strict(), z.object({ operationClass: operationClassSchema, maxOperationMicroUsd: z.number().int().safe().min(1) }).strict()])).min(1), studioOnly: z.literal(true).optional() }).strict(),
 z.object({ kind: z.literal("set_limit"), operationClass: operationClassSchema, maxOperationMicroUsd: z.number().int().safe().min(1) }).strict(),
]);

function jsonOf(value: unknown): Json {
 return JSON.parse(JSON.stringify(value)) as Json;
}

function parseAct(value: unknown): OwnerAct {
 const parsed = actSchema.safeParse(value);
 if (!parsed.success) refuse("invalid_payload", `owner act does not validate: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"} ${issue.message}`).join("; ")}`);
 const act = parsed.data as OwnerAct;
 if (act.kind === "write_off_many" && new Set(act.operationIds).size !== act.operationIds.length) refuse("invalid_payload", "a write_off_many names each operation once");
 if (act.kind === "set_limit" && "targets" in act) {
  const keys = new Set(act.targets.map((entry) => canonicalStateJson(jsonOf("target" in entry ? entry.target : { operationClass: entry.operationClass }))));
  if (keys.size !== act.targets.length) refuse("invalid_payload", "a set_limit names each target once");
 }
 return act;
}

/** The state an act binds at prepare and re-reads inside its transaction. A missing subject is null, never an error here. */
export interface OwnerBudgetState {
 readonly revision: number;
 readonly limitMicros: number;
 readonly spentMicros: number;
 readonly reservedMicros: number;
 readonly breached: boolean;
}

export interface OwnerOperationState {
 readonly productionId: string;
 readonly state: ProviderOperation["state"];
 readonly dispatchNonce: string | null;
 readonly maximumMicros: number;
 /** What the operation settled at: its actual cost, or a metered settlement's provisional list price. Null until it settles. */
 readonly settledMicros: number | null;
 readonly stationId: string | null;
 /** The status of the action that admitted the operation; null when that action is absent. */
 readonly parentActionStatus: ActionStatus | null;
}

/** A held route an owner may write off without provider proof, bound to the action and admission ordinal it settles. */
export interface OwnerUnverifiedHold extends UnverifiedHold {
 readonly actionId: string;
 readonly admissionOrdinal: number;
}

/** The state of one entry of a set_limit list: a budget's figures and its production, or a class cap and its settings revision. */
export type OwnerLimitBound =
 | { readonly kind: "budget"; readonly budget: OwnerBudgetState | null; readonly productionExists: boolean; readonly productionFence?: { readonly id: string; readonly revision: number; readonly status: Production["status"]; readonly studio: boolean } | null; readonly adoption?: { readonly spentMicros: number; readonly reservedMicros: number; readonly open: readonly { readonly operationId: string; readonly reservation: Reservation }[] } }
 | { readonly kind: "cap"; readonly revision: number; readonly cap: OperationCap };

export type OwnerBound =
 | { readonly kind: "write_off"; readonly operation: OwnerOperationState | null; readonly studio: boolean; readonly hold?: StudioSettlementHold | null; readonly providerFailure?: string | null; readonly failureProductionTerminal?: boolean; readonly unverifiedHold?: OwnerUnverifiedHold | null; readonly savedInterpretationAnswer?: string; readonly unknownHeldBack?: boolean; readonly recordedCharge?: { readonly kind: "fal_bill" | "synchronous_receipt"; readonly evidenceDigest: string } }
 | { readonly kind: "write_off_many"; readonly production?: { readonly id: string; readonly revision: number; readonly status: Production["status"]; readonly studio: boolean } | null; readonly operations: readonly { readonly operation: OwnerOperationState | null; readonly studio: boolean; readonly unknownHeldBack?: boolean; readonly scope?: { readonly id: string | null; readonly actionId: string | null; readonly parentActionId: string | null; readonly actionProductionId: string | null; readonly reservation: Reservation | null; readonly hold: StudioSettlementHold | null; readonly accounted: boolean; readonly providerFailure?: string | null; readonly failureProductionTerminal?: boolean; readonly unverifiedHold?: OwnerUnverifiedHold | null; readonly savedInterpretationAnswer?: string; readonly recordedCharge?: { readonly kind: "fal_bill" | "synchronous_receipt"; readonly evidenceDigest: string } } }[] }
 | { readonly kind: "stop_waiting_change"; readonly loss: StudioChangeLossBound; readonly maxClockSkewMs: number }
 | { readonly kind: "clear_breach"; readonly budget: OwnerBudgetState | null; readonly evidence: readonly (OwnerOperationState | null)[] }
 | { readonly kind: "withdraw_rights_grant"; readonly record: RightsRecord | null }
 | { readonly kind: "grant_consent"; readonly choices: ConsentGrantChoices }
 | { readonly kind: "set_checks_budget"; readonly budget: OwnerBudgetState | null; readonly productionExists: boolean }
 | { readonly kind: "asset_fee"; readonly identity: StudioAssetFee["identity"]; readonly revision: number; readonly quote: StudioAssetFee["quote"]; readonly approval: Pick<NonNullable<StudioAssetFee["approval"]>, "revision" | "maximumMicros" | "actId" | "atMs"> | null; readonly declined: StudioAssetFee["declined"] }
 | { readonly kind: "set_limit_entries"; readonly entries: readonly OwnerLimitBound[] }
 | { readonly kind: "set_limit_cap"; readonly revision: number; readonly cap: OperationCap };

export interface OwnerActChallengeRecord {
 readonly format: typeof OWNER_ACT_CHALLENGE_FORMAT;
 readonly act: OwnerAct;
 readonly actor: Principal;
 readonly boundState: OwnerBound;
 readonly providerFailureDigests?: Readonly<Record<string, string>>;
 /** Epoch milliseconds from the injected clock. */
 readonly createdAt: number;
 readonly expiresAt: number;
}

export interface OwnerActRecord {
 readonly format: typeof OWNER_ACT_FORMAT;
 readonly kind: OwnerAct["kind"];
 readonly actor: Principal;
 readonly credentialId: string;
 readonly challengeId: string;
 readonly at: number;
 readonly subject: Json;
 readonly before: Json;
 readonly after: Json;
 readonly evidence: Json;
}

/** The account owner is the person whose accountId is the account (L54). A production-scoped member holds no account authority. */
export const personAccountAuthority: StudioAccountAuthority = {
 async isAccountOwner(accountId, actor) {
  return actor.kind === "person" && actor.accountId === accountId;
 },
};


function budgetPathOf(accountId: string, target: BudgetTarget): string {
 if (target.kind === "production") return productionBudgetPath(accountId, target.productionId);
 return stationBudgetPath(accountId, target.productionId, target.stationId);
}

async function readBudget(tx: StateTransaction, accountId: string, target: BudgetTarget): Promise<OwnerBudgetState | null> {
 const budget = await tx.get<Budget>(budgetPathOf(accountId, target));
 if (budget === null) return null;
 return { revision: budget.revision ?? 0, limitMicros: budget.limitMicros, spentMicros: budget.spentMicros, reservedMicros: budget.reservedMicros, breached: budget.breached };
}

/** What an operation settled at: its actual cost, or the provisional list price of a metered settlement (null until settled). */
function settledMicrosOf(operation: ProviderOperation, reservation: Reservation | null): number | null {
 if (operation.actualMicros !== null) return operation.actualMicros;
 const accounting = reservation?.accounting ?? operation.accounting;
 return accounting?.basis === "metered_list_price" ? accounting.provisionalMicros : null;
}

async function readOperation(tx: StateTransaction, accountId: string, operationId: string): Promise<OwnerOperationState | null> {
 const operation = await tx.get<ProviderOperation>(hostedOperationPath(accountId, operationId));
 if (operation === null) return null;
 if (operation.id !== operationId) throw new StateConflict("operation identity does not match the requested id");
 const reservation = await tx.get<Reservation>(reservationPath(accountId, operationId));
 const action = await tx.get<Action>(hostedActionPath(accountId, operation.parentActionId));
 return {
  productionId: operation.productionId,
  state: operation.state,
  dispatchNonce: operation.dispatchNonce,
  maximumMicros: operation.maximumMicros,
  settledMicros: settledMicrosOf(operation, reservation),
  stationId: reservation?.stationId ?? null,
  parentActionStatus: action?.status ?? null,
 };
}

async function isStudioProduction(tx: StateTransaction, accountId: string, productionId: string): Promise<boolean> {
 const production = await tx.get<Production>(hostedProductionPath(accountId, productionId));
 const state = production?.state;
 return isStudioLibrary(production) || isStudioChecks(production) || (typeof state === "object" && state !== null && !Array.isArray(state) && state.hostedAdmission === STUDIO_ADMISSION);
}

type FailureSnapshots = ReadonlyMap<string, StudioProviderFailureSnapshot>;
type FeeMemberships = ReadonlyMap<string, PreparedActionOperationMembership>;

async function failureDigestInTransaction(tx: StateTransaction, accountId: string, operationId: string, snapshots: FailureSnapshots): Promise<{ readonly digest: string; readonly productionTerminal: boolean } | null> {
 const snapshot = snapshots.get(operationId);
 if (snapshot === undefined) return null;
 if (snapshot.accountId !== accountId || snapshot.operationId !== operationId) throw new StateConflict("provider failure snapshot scope changed");
 await verifyStudioProviderFailureInTransaction(tx, snapshot);
 return { digest: studioProviderFailureSnapshotDigest(snapshot), productionTerminal: snapshot.parentTerminal === "production_terminal" };
}

/** The held route the operation's action recorded, bound to that action and its admission ordinal. Reads only. */
async function unverifiedHoldInTransaction(tx: StateTransaction, accountId: string, operationId: string, nowMs: number | null): Promise<OwnerUnverifiedHold | null> {
 const record = await tx.get<ProviderOperation>(hostedOperationPath(accountId, operationId));
 if (record === null || record.id !== operationId) return null;
 const action = await tx.get<Action>(hostedActionPath(accountId, record.parentActionId));
 const hold = unverifiedWriteOffHold(record, action, nowMs);
 return hold === null || record.admissionOrdinal === undefined ? null : { ...hold, actionId: record.parentActionId, admissionOrdinal: record.admissionOrdinal };
}

/** Whether an unknown operation is held back by the Oxen reconcile window. A missing parent holds it back. Reads only. */
async function unknownHeldBackInTransaction(tx: StateTransaction, accountId: string, operationId: string, nowMs: number | null): Promise<boolean> {
 const record = await tx.get<ProviderOperation>(hostedOperationPath(accountId, operationId));
 if (record === null || record.id !== operationId) return true;
 const parent = await tx.get<Action>(hostedActionPath(accountId, record.parentActionId));
 return parent === null || oxenWriteOffHeldBack(record, parent.updatedAtMs, nowMs);
}

async function readBound(tx: StateTransaction, accountId: string, act: OwnerAct, previous?: OwnerBound, snapshots: FailureSnapshots = new Map(), feeMemberships: FeeMemberships = new Map(), nowMs: number | null = null, maxClockSkewMs: number | null = null, preparedConsent?: ConsentGrantChoices): Promise<OwnerBound> {
 if (act.kind === "stop_waiting_change") {
  if (nowMs === null || maxClockSkewMs === null || !Number.isSafeInteger(maxClockSkewMs) || maxClockSkewMs < 0) refuse("invalid_payload", "the change send clock bound is unavailable");
  return { kind: "stop_waiting_change", loss: await readStudioChangeLossBound(tx, { accountId, productionId: act.productionId }, act.requestId, nowMs, maxClockSkewMs), maxClockSkewMs };
 }
 if (act.kind === "write_off") {
  const operation = await readOperation(tx, accountId, act.operationId);
  if (operation?.productionId === STUDIO_LIBRARY_PRODUCTION_ID) {
   const record = await tx.get<ProviderOperation>(hostedOperationPath(accountId, act.operationId));
   const membership = record === null ? undefined : feeMemberships.get(record.parentActionId);
   if (record === null || record.id !== act.operationId || membership === undefined) refuse("invalid_payload", "the fee operation history is unavailable");
   await verifyStudioFeeWriteOffInTransaction(tx, accountId, { operationId: act.operationId, operation: record, membership });
  }
  const studio = operation === null ? false : await isStudioProduction(tx, accountId, operation.productionId);
  const hold = operation?.state === "result_ready" ? { hold: await readStudioSettlementHold(tx, accountId, act.operationId) } : {};
  const failure = operation?.state === "acknowledged" ? await failureDigestInTransaction(tx, accountId, act.operationId, snapshots) : null;
  const providerFailure = operation?.state === "acknowledged" ? { providerFailure: failure?.digest ?? null, failureProductionTerminal: failure?.productionTerminal ?? false } : {};
  const unverifiedHold = operation?.state === "acknowledged" && failure === null ? await unverifiedHoldInTransaction(tx, accountId, act.operationId, nowMs) : null;
  const unknownHeldBack = operation?.state === "unknown" ? await unknownHeldBackInTransaction(tx, accountId, act.operationId, nowMs) : false;
  const record = operation === null ? null : await tx.get<ProviderOperation>(hostedOperationPath(accountId, act.operationId));
  const answer = record === null ? null : await savedInterpretationWriteOffEvidence(tx, accountId, record);
  const recordedCharge = record !== null && (record.state === "acknowledged" || record.state === "result_ready") ? await readStudioRecordedCharge(tx, accountId, record) : null;
  return { kind: "write_off", operation, studio, ...hold, ...providerFailure, unverifiedHold, ...(answer === null ? {} : { savedInterpretationAnswer: answer }), ...(recordedCharge === null ? {} : { recordedCharge }), unknownHeldBack };
 }
 if (act.kind === "write_off_many") {
  const operations: Extract<OwnerBound, { kind: "write_off_many" }>["operations"][number][] = [];
  const productionRecord = act.productionId === undefined ? null : await tx.get<Production>(hostedProductionPath(accountId, act.productionId));
  const production = act.productionId === undefined ? {} : {
   production: productionRecord === null ? null : {
    id: productionRecord.id, revision: productionRecord.revision, status: productionRecord.status,
    studio: isStudioState(productionRecord.state) || isStudioLibrary(productionRecord),
   }
  };
  for (const id of act.operationIds) {
   const operation = await readOperation(tx, accountId, id);
   if (operation?.productionId === STUDIO_LIBRARY_PRODUCTION_ID) {
    const record = await tx.get<ProviderOperation>(hostedOperationPath(accountId, id));
    const membership = record === null ? undefined : feeMemberships.get(record.parentActionId);
    if (record === null || record.id !== id || membership === undefined) refuse("invalid_payload", "the fee operation history is unavailable");
    await verifyStudioFeeWriteOffInTransaction(tx, accountId, { operationId: id, operation: record, membership });
   }
   const studio = operation === null ? false : await isStudioProduction(tx, accountId, operation.productionId);
   const unknownHeldBack = operation?.state === "unknown" ? await unknownHeldBackInTransaction(tx, accountId, id, nowMs) : false;
   if (act.productionId === undefined && operation?.state !== "dispatching" && operation?.state !== "acknowledged" && operation?.state !== "result_ready") {
    operations.push({ operation, studio, unknownHeldBack });
    continue;
   }
   const record = await tx.get<ProviderOperation>(hostedOperationPath(accountId, id));
   const reservation = await tx.get<Reservation>(reservationPath(accountId, id));
   const action = record === null ? null : await tx.get<Action>(hostedActionPath(accountId, record.parentActionId));
   const hold = record?.state === "result_ready" ? await readStudioSettlementHold(tx, accountId, id) : null;
   const failure = record?.state === "acknowledged" ? await failureDigestInTransaction(tx, accountId, id, snapshots) : null;
   const providerFailure = record?.state === "acknowledged" ? { providerFailure: failure?.digest ?? null, failureProductionTerminal: failure?.productionTerminal ?? false } : {};
   const unverifiedHold = record?.state === "acknowledged" && failure === null ? await unverifiedHoldInTransaction(tx, accountId, id, nowMs) : null;
   const answer = record === null ? null : await savedInterpretationWriteOffEvidence(tx, accountId, record);
   const recordedCharge = record !== null && (record.state === "acknowledged" || record.state === "result_ready") ? await readStudioRecordedCharge(tx, accountId, record) : null;
   let accounted = false;
   if (record !== null && reservation !== null && record.accounting !== undefined && reservation.accounting !== undefined) {
    try { validateAccountedOperation(record, reservation); accounted = true; } catch { /* An invalid reservation cannot be settled. */ }
   }
   operations.push({
    operation, studio, unknownHeldBack, scope: {
     id: record?.id ?? null, actionId: action?.id ?? null,
     parentActionId: record?.parentActionId ?? null, actionProductionId: action?.productionId ?? null, reservation, hold, accounted, ...providerFailure, unverifiedHold, ...(answer === null ? {} : { savedInterpretationAnswer: answer }), ...(recordedCharge === null ? {} : { recordedCharge })
    }
   });
  }
  return { kind: "write_off_many", ...production, operations };
 }
 if (act.kind === "clear_breach") {
  const evidence: (OwnerOperationState | null)[] = [];
  if (act.evidence.kind === "settled_overrun") for (const id of act.evidence.operationIds) evidence.push(await readOperation(tx, accountId, id));
  return { kind: "clear_breach", budget: await readBudget(tx, accountId, act.target), evidence };
 }
if (act.kind === "set_checks_budget") {
 return { kind: "set_checks_budget", budget: await readBudget(tx, accountId, { kind: "production", productionId: STUDIO_CHECKS_PRODUCTION_ID }), productionExists: (await tx.get<Production>(hostedProductionPath(accountId, STUDIO_CHECKS_PRODUCTION_ID))) !== null };
}
 if (act.kind === "withdraw_rights_grant") {
  return { kind: "withdraw_rights_grant", record: await readStudioRightsRecord(tx, accountId, act.layer, act.recordId) };
 }
 if (act.kind === "grant_consent") {
  const choices = previous?.kind === "grant_consent" ? previous.choices : preparedConsent;
  if (choices === undefined || !Object.hasOwn(choices, "audioPlanDigest") || !(await consentGrantChoicesCurrent(tx, choices))) refuse("moved", "the recording plan, guest or project changed");
  return { kind: "grant_consent", choices };
 }
 if (act.kind === "approve_asset_fee" || act.kind === "decline_asset_fee") {
  const fee = await readStudioAssetFee(tx, accountId, act.actionId);
  if (fee === null) refuse("not_found", "the asset fee does not exist");
  const request = await assertStudioAssetGenerationRequestCurrent(tx, accountId, fee.identity.requestId);
  if (request.actionId !== act.actionId || fee.identity.actionId !== act.actionId) refuse("invalid_payload", "the asset fee does not match the request");
  const approval = fee.approval === null ? null : { revision: fee.approval.revision, maximumMicros: fee.approval.maximumMicros, actId: fee.approval.actId, atMs: fee.approval.atMs };
  return { kind: "asset_fee", identity: fee.identity, revision: fee.revision, quote: fee.quote, approval, declined: fee.declined };
 }
 if ("targets" in act) {
  const hasCaps = act.targets.some((entry) => "operationClass" in entry);
  let commitWrites = 2 + (hasCaps ? 1 : 0) + act.targets.filter((entry) => "target" in entry).length;
  if (commitWrites > 500) refuse("invalid_payload", "too many limits to save at once");
  const settings = hasCaps ? await readOperationClassSettingsInTransaction(tx, accountId) : null;
  const entries: OwnerLimitBound[] = [];
  let adoptionWrites = 0;
  for (const [index, entry] of act.targets.entries()) {
   if ("operationClass" in entry) {
    entries.push({ kind: "cap", revision: settings?.revision ?? 0, cap: operationCapFor(settings, entry.operationClass) });
    continue;
   }
   const production = await tx.get<Production>(hostedProductionPath(accountId, entry.target.productionId));
   const productionExists = production !== null;
   const oldEntry = previous?.kind === "set_limit_entries" ? previous.entries[index] : undefined;
   const bindProduction = previous === undefined || (oldEntry?.kind === "budget" && Object.hasOwn(oldEntry, "productionFence"));
   const productionFence = !bindProduction ? {} : {
    productionFence: production === null ? null : {
     id: production.id, revision: production.revision, status: production.status, studio: isStudioState(production.state),
    }
   };
   const budget = await readBudget(tx, accountId, entry.target);
   if (budget !== null || !productionExists) {
    entries.push({ kind: "budget", budget, productionExists, ...productionFence });
    continue;
   }
   const target = entry.target;
   const rows = (await readOperationLedger(tx, accountId, target.productionId)).filter((row) => target.kind !== "station" || row.stationId === target.stationId);
   let spentMicros = 0;
   let reservedMicros = 0;
   const open: { operationId: string; reservation: Reservation }[] = [];
   for (const row of rows) {
    const reservation = await tx.get<Reservation>(reservationPath(accountId, row.operationId));
    if (reservation === null || reservation.actionId !== row.operationId || reservation.productionId !== target.productionId) throw new StateConflict("budget ledger reservation is missing or invalid");
    validateReservationBudgetKind(reservation);
    if (target.kind === "station" && reservation.stationId !== undefined) throw new StateConflict("stage ledger reservation is missing or invalid");
    const amounts = ledgerAmounts(reservation);
    spentMicros += amounts.spentMicros;
    reservedMicros += amounts.reservedMicros;
    if (!Number.isSafeInteger(spentMicros) || !Number.isSafeInteger(reservedMicros) || !Number.isSafeInteger(spentMicros + reservedMicros)) throw new StateConflict("budget spend overflow");
    // Provisional debits may later be replaced by an invoice or billing event.
    if (target.kind === "station" && (reservation.status === "reserved" || reservation.accounting?.basis === "metered_list_price")) {
     open.push({ operationId: row.operationId, reservation });
     if (++adoptionWrites > 400) refuse("too_many_runs", "too many runs are in progress on this stage to add a budget now");
     if (++commitWrites > 500) refuse("invalid_payload", "too many limits to save at once");
    }
   }
   entries.push({ kind: "budget", budget, productionExists, ...productionFence, ...(rows.length === 0 ? {} : { adoption: { spentMicros, reservedMicros, open } }) });
  }
  return { kind: "set_limit_entries", entries };
 }
 if (act.kind !== "set_limit" || !("operationClass" in act)) throw new StateConflict("owner act does not name a class cap");
 const settings = await readOperationClassSettingsInTransaction(tx, accountId);
 return { kind: "set_limit_cap", revision: settings?.revision ?? 0, cap: operationCapFor(settings, act.operationClass) };
}

function inScope(operation: OwnerOperationState, target: BudgetTarget): boolean {
 if (operation.productionId !== target.productionId) return false;
 return target.kind === "production" || operation.stationId === target.stationId;
}

/** Refuses an act the bound state cannot take: a missing subject, a limit below spent plus reserved, or evidence that does not hold. */
async function validateAct(act: OwnerAct, bound: OwnerBound): Promise<void> {
 if (act.kind === "stop_waiting_change" && bound.kind === "stop_waiting_change") {
  if (bound.loss.state === "missing") refuse("not_found", "the change request does not exist");
  if (bound.loss.state !== "ready") refuse("moved", "the change request is no longer ready to stop waiting");
  return;
 }
 if (act.kind === "write_off" && bound.kind === "write_off") {
  if (bound.operation === null) refuse("not_found", "no operation has that id");
  if (!bound.studio) refuse("invalid_payload", "an outbox-v2 operation cannot be written off");
  if (bound.recordedCharge !== undefined) refuse("invalid_payload", "a verified charge is recorded for this operation; settlement records it.");
  if (bound.operation.state === "unknown" && bound.unknownHeldBack === true) refuse("invalid_payload", "the operation is not eligible for settlement");
  if (bound.operation.parentActionStatus !== "succeeded" && bound.operation.parentActionStatus !== "failed" &&
   !(bound.operation.state === "acknowledged" && bound.providerFailure != null && bound.failureProductionTerminal === true)) refuse("invalid_payload", "the generation action that admitted this operation has not finished");
  const unverified = bound.operation.state === "acknowledged" && bound.providerFailure == null && bound.unverifiedHold != null;
  if (bound.operation.state !== "unknown" && !(bound.operation.state === "result_ready" && bound.hold != null) &&
   !(bound.operation.state === "acknowledged" && bound.providerFailure != null) && !unverified && bound.savedInterpretationAnswer === undefined) refuse("invalid_payload", "the operation is not eligible for settlement");
  return;
 }
 if (act.kind === "write_off_many" && bound.kind === "write_off_many") {
  if (act.productionId !== undefined && (bound.production == null || bound.production.id !== act.productionId || !bound.production.studio)) {
   refuse("not_found", "the production does not exist");
  }
  for (const [index, item] of bound.operations.entries()) {
   const operation = item.operation;
   if (operation === null) refuse("not_found", "no operation has that id");
   const scope = item.scope;
   const productionId = act.productionId ?? operation.productionId;
   if ((act.productionId !== undefined || scope !== undefined) && (scope === undefined || operation.productionId !== productionId || scope.id !== act.operationIds[index] ||
    scope.actionId === null || scope.actionId !== scope.parentActionId || scope.actionProductionId !== productionId)) {
    refuse("not_found", "the operation is not in this production");
   }
   await validateAct({ kind: "write_off", operationId: "" }, { kind: "write_off", operation, studio: item.studio, hold: scope?.hold ?? null, providerFailure: scope?.providerFailure ?? null, failureProductionTerminal: scope?.failureProductionTerminal ?? false, unverifiedHold: scope?.unverifiedHold ?? null, ...(scope?.savedInterpretationAnswer === undefined ? {} : { savedInterpretationAnswer: scope.savedInterpretationAnswer }), ...(scope?.recordedCharge === undefined ? {} : { recordedCharge: scope.recordedCharge }), unknownHeldBack: item.unknownHeldBack ?? false });
   if (scope === undefined) continue;
   const reservation = scope.reservation;
   if (((operation.parentActionStatus !== "succeeded" && operation.parentActionStatus !== "failed") && !(operation.state === "acknowledged" && scope.providerFailure != null && scope.failureProductionTerminal === true)) || !scope.accounted ||
    reservation === null || reservation.actionId !== act.operationIds[index] || reservation.productionId !== productionId ||
    reservation.status !== "reserved" || reservation.maximumMicros !== operation.maximumMicros || reservation.maximumMicros <= 0 ||
    (operation.state !== "unknown" && !(operation.state === "result_ready" && scope.hold !== null) && !(operation.state === "acknowledged" && scope.providerFailure != null) && !(operation.state === "acknowledged" && scope.providerFailure == null && scope.unverifiedHold != null) && scope.savedInterpretationAnswer === undefined)) {
    refuse("invalid_payload", "the operation is not eligible for settlement");
   }
  }
  return;
 }
 if ((act.kind === "approve_asset_fee" || act.kind === "decline_asset_fee") && bound.kind === "asset_fee") {
  if (bound.revision !== act.revision || bound.quote.maximumMicros !== act.maximumMicros) refuse("invalid_payload", "the asset fee revision or amount changed");
  if (bound.declined !== null || (act.kind === "approve_asset_fee" && bound.approval !== null)) refuse("invalid_payload", "the asset fee already has that disposition");
  return;
 }
 if (act.kind === "withdraw_rights_grant" && bound.kind === "withdraw_rights_grant") {
  if (bound.record === null) refuse("not_found", "no rights grant has that id");
  if (bound.record.cites !== null) refuse("invalid_payload", "a use cannot be withdrawn as a grant");
  if (bound.record.status === "withdrawn") refuse("moved", "the rights grant was already withdrawn");
  return;
 }
 if (act.kind === "grant_consent" && bound.kind === "grant_consent") {
  if (!bound.choices.active) refuse("moved", "the production is not active");
  if (!bound.choices.places.some((place) => place.projectId === act.projectId)) refuse("invalid_payload", "the consent place is not in this production's project chain");
  if (bound.choices.guests.filter((guest) => guest.personId === act.subject).length !== 1) refuse("invalid_payload", "the consent subject is not a uniquely identified speaker in the current recording plan");
  return;
 }
 if (act.kind === "clear_breach" && bound.kind === "clear_breach") {
  const budget = bound.budget;
  if (budget === null) refuse("invalid_payload", "the budget does not exist");
  if (!budget.breached) refuse("invalid_payload", "the budget is not breached");
  if (act.limitMicros < budget.spentMicros + budget.reservedMicros) refuse("invalid_payload", "the limit is below spent plus reserved");
  if (act.evidence.kind === "budget_figures") {
   if (budget.spentMicros + budget.reservedMicros <= budget.limitMicros) refuse("invalid_payload", "the budget's own figures show no breach");
   return;
  }
  for (const [index, id] of act.evidence.operationIds.entries()) {
   const operation = bound.evidence[index] ?? null;
   if (operation === null) refuse("invalid_payload", `evidence operation ${id} does not exist`);
   if (operation.state !== "settled" || operation.settledMicros === null || operation.settledMicros <= operation.maximumMicros) refuse("invalid_payload", `evidence operation ${id} does not exceed its maximum`);
   if (!inScope(operation, act.target)) refuse("invalid_payload", `evidence operation ${id} is outside the budget`);
  }
  return;
 }
if (act.kind === "set_checks_budget" && bound.kind === "set_checks_budget") {
 const figures = bound.budget;
 if (figures !== null && act.limitMicros < figures.spentMicros + figures.reservedMicros) refuse("below_committed", "the limit is below spent plus reserved");
}
 if (act.kind === "set_limit" && "targets" in act && bound.kind === "set_limit_entries") {
  for (const [index, entry] of act.targets.entries()) {
   const current = bound.entries[index];
   if (current === undefined) throw new StateConflict("owner act bound state does not match its targets");
   if ("operationClass" in entry) {
    if (current.kind !== "cap") throw new StateConflict("owner act bound state does not match its targets");
    continue;
   }
   if (current.kind !== "budget") throw new StateConflict("owner act bound state does not match its targets");
   if (!current.productionExists) refuse("not_found", "the production does not exist");
   if (act.studioOnly === true &&
    (current.productionFence == null || current.productionFence.id !== entry.target.productionId || !current.productionFence.studio)) {
    refuse("not_found", "the production does not exist");
   }
   const figures = current.budget ?? current.adoption;
   if (figures !== undefined && figures !== null && entry.limitMicros < figures.spentMicros + figures.reservedMicros) refuse("below_committed", "the limit is below spent plus reserved");
  }
 }
}

function writeOffEvidence(challengeId: string, operationId: string, operation: OwnerOperationState, providerFailureDigest?: string): string {
 return studioDigest({ kind: "owner-write-off", challengeId, operationId, dispatchNonce: operation.dispatchNonce, maximumMicros: operation.maximumMicros, ...(providerFailureDigest === undefined ? {} : { providerFailureDigest }) });
}

interface Effect {
 readonly subject: Json;
 readonly after: Json;
 readonly evidence: Json;
}

function mismatch(): never {
 throw new StateConflict("owner act bound state does not match its kind");
}

/** Applies an act's writes from the bound reads confirmed current in this transaction. */
async function applyAct(db: StateDatabase, tx: StateTransaction, accountId: string, act: OwnerAct, bound: OwnerBound, actor: Principal, at: number, challengeId: string, feeMemberships: FeeMemberships): Promise<Effect> {
 if (act.kind === "stop_waiting_change") {
  if (bound.kind !== "stop_waiting_change" || actor.kind !== "person") mismatch();
  const acknowledgement = await commitStudioChangeLoss(tx, { accountId, productionId: act.productionId }, act.requestId,
   bound.loss, actor, at, bound.maxClockSkewMs, challengeId);
  return {
   subject: jsonOf({ productionId: act.productionId, requestId: act.requestId }),
   after: jsonOf({ kind: "closed", originalSend: acknowledgement.originalSend }),
   evidence: jsonOf({ acknowledgeLostAnswer: true, operationIds: acknowledgement.operationIds }),
  };
 }
 if (act.kind === "approve_asset_fee" || act.kind === "decline_asset_fee") {
  if (bound.kind !== "asset_fee" || actor.kind !== "person") mismatch();
  const input = { actionId: act.actionId, revision: act.revision, maximumMicros: act.maximumMicros, actId: ownerActId(challengeId), atMs: at, ...(feeMemberships.has(act.actionId) ? { membership: feeMemberships.get(act.actionId)! } : {}) };
  const prepared = await refusingAssetFee("moved", () => act.kind === "approve_asset_fee" ? prepareStudioAssetFeeApprovalInTransaction(tx, accountId, input) : prepareStudioAssetFeeDeclineInTransaction(tx, accountId, input));
  await markStudioOpenWork(tx, { accountId, productionId: STUDIO_LIBRARY_PRODUCTION_ID }, at);
  prepared.commit();
  return { subject: jsonOf({ actionId: act.actionId, revision: act.revision, maximumMicros: act.maximumMicros }), after: jsonOf({ approval: prepared.fee.approval, declined: prepared.fee.declined }), evidence: jsonOf({}) };
 }
 if (act.kind === "withdraw_rights_grant") {
  if (bound.kind !== "withdraw_rights_grant" || bound.record === null || actor.kind !== "person") mismatch();
  const withdrawnAt = new Date(at).toISOString();
  if (Date.parse(withdrawnAt) < Date.parse(bound.record.recordedAt)) refuse("invalid_payload", "the withdrawal precedes the grant");
  const next = validateRightsRecord({ ...bound.record, status: "withdrawn", withdrawnAt, withdrawnBy: actor });
  if (!next.valid) throw new StateConflict("the withdrawn rights grant does not validate");
  tx.create(studioRightsHistoryPath(accountId, act.layer, act.recordId, 1), bound.record);
  tx.set(studioRightsPath(accountId, act.layer, act.recordId), next.value);
  return { subject: jsonOf({ kind: "rights_grant", layer: act.layer, recordId: act.recordId }), after: jsonOf(next.value), evidence: jsonOf({}) };
 }
 if (act.kind === "grant_consent") {
  if (bound.kind !== "grant_consent" || actor.kind !== "person") mismatch();
  const layer = { kind: "project" as const, projectId: act.projectId };
  const declaration = { format: "studio-consent-declaration-v1", productionId: act.productionId, subject: act.subject, evidence: act.evidence };
  const grant: RightsRecord = {
   schemaVersion: 1, useId: `consent-${studioDigest({ challengeId }).slice(7, 39)}`, kind: "consent", subject: act.subject,
   scope: "project", scopeId: act.projectId, evidenceDigest: studioDigest(declaration),
   terms: { commercialUse: act.commercialUse, ...(act.expires === undefined ? {} : { expires: act.expires }) },
   recordedBy: actor, recordedAt: new Date(at).toISOString(), status: "active", withdrawnAt: null, withdrawnBy: null, cites: null,
  };
  const write = await prepareStudioRightsInTransaction(tx, accountId, layer, grant);
  write();
  return { subject: jsonOf({ kind: "rights_grant", layer, recordId: grant.useId }), after: jsonOf(grant), evidence: jsonOf(declaration) };
 }
 if (act.kind === "clear_breach") {
  if (bound.kind !== "clear_breach" || bound.budget === null) mismatch();
  await new BudgetRepository(db, accountId).clearBreachInTransaction(tx, act.target, { revision: bound.budget.revision, limitMicros: act.limitMicros });
  return {
   subject: jsonOf({ kind: "budget", target: act.target }),
   after: jsonOf({ revision: bound.budget.revision + 1, limitMicros: act.limitMicros, breached: false }),
   evidence: jsonOf(act.evidence),
  };
 }
if (act.kind === "set_checks_budget") {
 if (bound.kind !== "set_checks_budget") mismatch();
 const path = productionBudgetPath(accountId, STUDIO_CHECKS_PRODUCTION_ID);
 if (!bound.productionExists) tx.create(hostedProductionPath(accountId, STUDIO_CHECKS_PRODUCTION_ID), jsonOf({ id: STUDIO_CHECKS_PRODUCTION_ID, revision: 0, status: "active", state: { format: "studio-checks-v1" }, updatedAtMs: at } satisfies Production));
 // The ceiling the owner sets covers spent plus reserved (checked at prepare and again at commit), so it lifts the breach:
 // the overrun itself stays in the operation ledger.
 if (bound.budget === null) {
  tx.create(path, jsonOf({ limitMicros: act.limitMicros, reservedMicros: 0, spentMicros: 0, breached: false, revision: 1 } satisfies Budget));
  return { subject: jsonOf({ kind: "checks_budget" }), after: jsonOf({ revision: 1, limitMicros: act.limitMicros, breached: false }), evidence: jsonOf({}) };
 }
 const budget = bound.budget;
 tx.set(path, jsonOf({ limitMicros: act.limitMicros, reservedMicros: budget.reservedMicros, spentMicros: budget.spentMicros, breached: false, revision: budget.revision + 1 } satisfies Budget));
 return { subject: jsonOf({ kind: "checks_budget" }), after: jsonOf({ revision: budget.revision + 1, limitMicros: act.limitMicros, breached: false }), evidence: jsonOf({}) };
}
 if ("targets" in act) {
  if (bound.kind !== "set_limit_entries") mismatch();
  // Every read comes before the first write: a cap entry's settings are read here, then the budgets and the cap write.
  const settings = act.targets.some((entry) => "operationClass" in entry) ? await readOperationClassSettingsInTransaction(tx, accountId) : null;
  const caps: Partial<Record<OperationClass, { maxOperationMicroUsd: number }>> = {};
  let capRevision: number | null = null;
  const after: Json[] = [];
  for (const [index, entry] of act.targets.entries()) {
   const current = bound.entries[index];
   if (current === undefined) mismatch();
   if ("operationClass" in entry) {
    if (current.kind !== "cap") mismatch();
    capRevision = current.revision;
    caps[entry.operationClass] = { maxOperationMicroUsd: entry.maxOperationMicroUsd };
    after.push(jsonOf({ operationClass: entry.operationClass, revision: current.revision + 1, maxOperationMicroUsd: entry.maxOperationMicroUsd }));
    continue;
   }
   if (current.kind !== "budget") mismatch();
   const path = budgetPathOf(accountId, entry.target);
   if (current.budget === null) {
    tx.create(path, jsonOf({ limitMicros: entry.limitMicros, reservedMicros: current.adoption?.reservedMicros ?? 0, spentMicros: current.adoption?.spentMicros ?? 0, breached: false, revision: 1 } satisfies Budget));
    if (current.adoption !== undefined && entry.target.kind === "station") {
     for (const open of current.adoption.open) tx.set(reservationPath(accountId, open.operationId), jsonOf({ ...open.reservation, stationId: entry.target.stationId }));
    }
    after.push(jsonOf({ target: entry.target, revision: 1, limitMicros: entry.limitMicros }));
   } else {
    // A limit moves only here: the revision advances by one, spent, reserved and breached keep their values (L54).
    const budget = current.budget;
    tx.set(path, jsonOf({ limitMicros: entry.limitMicros, reservedMicros: budget.reservedMicros, spentMicros: budget.spentMicros, breached: budget.breached, revision: budget.revision + 1 } satisfies Budget));
    after.push(jsonOf({ target: entry.target, revision: budget.revision + 1, limitMicros: entry.limitMicros }));
   }
  }
  if (capRevision !== null) {
   // The class settings move once, at the revision the act bound, so every cap entry of the act lands in one document.
   const document = { schemaVersion: 1, revision: capRevision + 1, classes: { ...(settings?.classes ?? {}), ...caps } };
   if (settings === null) tx.create(operationClassSettingsPath(accountId), jsonOf(document));
   else tx.set(operationClassSettingsPath(accountId), jsonOf(document));
  }
  return { subject: jsonOf({ kind: "limits", targets: act.targets.map((entry) => ("target" in entry ? entry.target : { operationClass: entry.operationClass })) }), after: jsonOf(after), evidence: jsonOf({}) };
 }
 if (act.kind !== "set_limit" || !("operationClass" in act) || bound.kind !== "set_limit_cap") mismatch();
 const settings = await readOperationClassSettingsInTransaction(tx, accountId);
 const revision = bound.revision + 1;
 const document = { schemaVersion: 1, revision, classes: { ...(settings?.classes ?? {}), [act.operationClass]: { maxOperationMicroUsd: act.maxOperationMicroUsd } } };
 if (settings === null) tx.create(operationClassSettingsPath(accountId), jsonOf(document));
 else tx.set(operationClassSettingsPath(accountId), jsonOf(document));
 return {
  subject: jsonOf({ kind: "operation_class", operationClass: act.operationClass }),
  after: jsonOf({ revision, maxOperationMicroUsd: act.maxOperationMicroUsd }),
  evidence: jsonOf({}),
 };
}

function requirePerson(actor: Principal): void {
 if (actor.kind !== "person") refuse("not_owner", "only a person can act on an account");
}

async function requireOwner(tx: StateTransaction, options: OwnerActOptions, accountId: string, actor: Principal): Promise<void> {
 if (!(await options.authority.isAccountOwner(accountId, actor)) ||
  (options.ownerFence !== undefined && !(await options.ownerFence(tx, accountId, actor)))) {
  refuse("not_owner", "the person does not own this account");
 }
}

export interface OwnerActOptions extends StudioClockOptions {
 readonly authority: StudioAccountAuthority;
 /** Required for stop_waiting_change; the same trusted skew bound used by send claims. */
 readonly maxClockSkewMs?: number;
 /** Optional server-owned current-standing check, read inside the same transaction as the act. */
 readonly ownerFence?: (tx: StateTransaction, accountId: string, actor: Principal) => Promise<boolean>;
 /** Trusted server preparation of bounded, content-verified provider-failure evidence. */
 readonly providerFailure?: (address: { readonly accountId: string; readonly productionId: string }, operationId: string) => Promise<StudioProviderFailureSnapshot | null>;
}

export interface RecordOwnerActOptions extends OwnerActOptions {
 readonly verifier: StudioAssertionVerifier;
}

export interface PrepareOwnerActInput {
 readonly actor: Principal;
 /** Validated as an owner act; a payload the act schema refuses is `invalid_payload`. */
 readonly act: unknown;
}

export interface PreparedOwnerAct {
 readonly challengeId: string;
 readonly challenge: OwnerActChallengeRecord;
}

export interface RecordOwnerActInput {
 readonly challengeId: string;
 readonly actor: Principal;
 readonly response: Json;
}
async function prepareFeeMemberships(db: StateDatabase, accountId: string, act: OwnerAct): Promise<Map<string, PreparedActionOperationMembership>> {
 const actionIds = new Set<string>();
 if (act.kind === "approve_asset_fee" || act.kind === "decline_asset_fee") actionIds.add(act.actionId);
 const operationIds = act.kind === "write_off" ? [act.operationId] : act.kind === "write_off_many" ? act.operationIds : [];
 for (const id of operationIds) {
  const operation = await db.get<ProviderOperation>(hostedOperationPath(accountId, id));
  if (operation !== null && operation.id !== id) throw new StateConflict("operation identity does not match the requested id");
  if (operation?.productionId === STUDIO_LIBRARY_PRODUCTION_ID) actionIds.add(operation.parentActionId);
 }
 const result = new Map<string, PreparedActionOperationMembership>();
 for (const actionId of actionIds) {
  const head = await db.get<ActionOperationIndex>(hostedActionOperationIndexPath(accountId, actionId));
  if (head !== null && head.count > 0) result.set(actionId, await prepareActionOperationMembership(db, accountId, STUDIO_LIBRARY_PRODUCTION_ID, actionId));
 }
 return result;
}


async function prepareFailureSnapshots(db: StateDatabase, accountId: string, act: OwnerAct, options: OwnerActOptions, expected?: Readonly<Record<string, string>>): Promise<Map<string, StudioProviderFailureSnapshot>> {
 const ids = act.kind === "write_off" ? [act.operationId] : act.kind === "write_off_many" ? act.operationIds : [];
 const snapshots = new Map<string, StudioProviderFailureSnapshot>();
 for (const id of ids) {
  const operation = await db.get<ProviderOperation>(hostedOperationPath(accountId, id));
  if (operation !== null && operation.id !== id) throw new StateConflict("operation identity does not match the requested id");
  if (operation?.state !== "acknowledged") continue;
  if (act.kind === "write_off_many" && act.productionId !== undefined && operation.productionId !== act.productionId) continue;
  if (operation.operationClass === INTERPRETATION_CLASS && expected?.[id] === undefined) continue;
  let snapshot: StudioProviderFailureSnapshot | null = null;
  try {
   if (options.providerFailure !== undefined) snapshot = await options.providerFailure({ accountId, productionId: operation.productionId }, id);
  } catch (error) {
   if (expected !== undefined && error instanceof StateConflict) refuse("moved", "the provider failure evidence moved");
   throw error;
  }
  if (snapshot === null && unverifiedWriteOffHold(operation, await db.get<Action>(hostedActionPath(accountId, operation.parentActionId)), nowOf(options)) !== null) continue;
  if (snapshot === null || snapshot.accountId !== accountId || snapshot.productionId !== operation.productionId || snapshot.operationId !== id) {
   refuse(expected === undefined ? "invalid_payload" : "moved", "the operation is not eligible for settlement");
  }
  const digest = studioProviderFailureSnapshotDigest(snapshot);
  if (expected !== undefined && expected[id] !== digest) refuse("moved", "the provider failure evidence moved");
  snapshots.set(id, snapshot);
 }
 if (expected !== undefined && (Object.keys(expected).length !== snapshots.size || Object.keys(expected).some((id) => !snapshots.has(id)))) refuse("moved", "the provider failure evidence moved");
 return snapshots;
}

/**
 * Prepares a passkey challenge for one owner act. It refuses a non-person actor, a non-owner, an invalid payload, and an
 * act whose subject is missing or cannot take the change. It binds the subject's state and writes the challenge.
 */
export async function prepareOwnerAct(db: StateDatabase, accountId: string, input: PrepareOwnerActInput, options: OwnerActOptions): Promise<PreparedOwnerAct> {
 if (!input || typeof input !== "object" || Object.keys(input).some((key) => key !== "actor" && key !== "act")) refuse("invalid_payload", "invalid owner act input");
 requirePerson(input.actor);
 const act = parseAct(input.act);
 if (!(await options.authority.isAccountOwner(accountId, input.actor))) refuse("not_owner", "the person does not own this account");
 const failures = await prepareFailureSnapshots(db, accountId, act, options);
 const feeMemberships = await prepareFeeMemberships(db, accountId, act);
 const consent = act.kind === "grant_consent" ? await readConsentGrantChoices(db, { accountId, productionId: act.productionId }) : undefined;
 const failureDigests = Object.fromEntries([...failures].map(([id, snapshot]) => [id, studioProviderFailureSnapshotDigest(snapshot)]));
 return db.transaction(async (tx) => {
  const now = nowOf(options);
  await requireOwner(tx, options, accountId, input.actor);
  const bound = await readBound(tx, accountId, act, undefined, failures, feeMemberships, now, options.maxClockSkewMs ?? null, consent);
  await validateAct(act, bound);
  const challenge: OwnerActChallengeRecord = {
   format: OWNER_ACT_CHALLENGE_FORMAT,
   act,
   actor: input.actor,
   boundState: bound,
   ...(failures.size === 0 ? {} : { providerFailureDigests: failureDigests }),
   createdAt: now,
   expiresAt: now + STUDIO_CHALLENGE_LIFETIME_MS,
  };
  const challengeId = `owner-challenge-${studioDigest({ accountId, challenge: jsonOf(challenge) })}`;
  if (act.kind === "decline_asset_fee") {
   const membership = feeMemberships.get(act.actionId);
   await refusingAssetFee("invalid_payload", () => prepareStudioAssetFeeDeclineInTransaction(tx, accountId, { actionId: act.actionId, revision: act.revision, maximumMicros: act.maximumMicros, actId: ownerActId(challengeId), atMs: now, ...(membership === undefined ? {} : { membership }) }));
  }
  const path = ownerActChallengePath(accountId, challengeId);
  const existing = await tx.get<OwnerActChallengeRecord>(path);
  if (existing === null) tx.create(path, jsonOf(challenge));
  else if (canonicalStateJson(jsonOf(existing)) !== canonicalStateJson(jsonOf(challenge))) throw new StateConflict("challenge id names a different challenge");
  return { challengeId, challenge };
 });
}

async function verifyAssertion(verifier: StudioAssertionVerifier, challenge: OwnerActChallengeRecord, response: Json): Promise<string> {
 let credentialId: string;
 try {
  credentialId = (await verifier.verify({ challenge: jsonOf(challenge), response })).credentialId;
 } catch (error) {
  refuse("verifier_refused", `passkey assertion rejected: ${error instanceof Error ? error.message : String(error)}`);
 }
 if (typeof credentialId !== "string" || credentialId.trim() === "") refuse("verifier_refused", "the verifier named no credential");
 return credentialId;
}

interface CommitInput {
 readonly accountId: string;
 readonly challengeId: string;
 readonly credentialId: string;
 readonly options: RecordOwnerActOptions;
 readonly failures: FailureSnapshots;
 readonly feeMemberships: FeeMemberships;
 readonly verifiedChallenge: OwnerActChallengeRecord;
}

/** What an act's checks established, read in the same transaction as its writes. */
interface Checked {
 readonly challenge: OwnerActChallengeRecord;
 readonly at: number;
 readonly bound: OwnerBound;
}

/**
 * Every read an act makes before its first write: the challenge, its consumption, the expiry, the actor, the ownership, the
 * bound state, and the act's own refusals.
 */
async function checkInTransaction(tx: StateTransaction, input: CommitInput): Promise<Checked> {
 const { accountId, challengeId, options } = input;
 const challenge = await tx.get<OwnerActChallengeRecord>(ownerActChallengePath(accountId, challengeId));
 if (challenge === null) refuse("not_found", "no owner act has that challenge");
 const act = parseAct(challenge.act);
 if (canonicalStateJson(jsonOf(challenge)) !== canonicalStateJson(jsonOf(input.verifiedChallenge))) refuse("moved", "the owner act changed after passkey verification");
 if ((await tx.get(ownerActConsumedPath(accountId, challengeId))) !== null) refuse("consumed", "the challenge was already consumed");
 const at = nowOf(options);
 if (at >= challenge.expiresAt) refuse("expired", "the challenge expired");
 requirePerson(challenge.actor);
 await requireOwner(tx, options, accountId, challenge.actor);
 const failureDigests = Object.fromEntries([...input.failures].map(([id, snapshot]) => [id, studioProviderFailureSnapshotDigest(snapshot)]));
 if (canonicalStateJson(jsonOf(failureDigests)) !== canonicalStateJson(jsonOf(challenge.providerFailureDigests ?? {}))) refuse("moved", "the provider failure evidence moved");
 let bound: OwnerBound;
 try { bound = await readBound(tx, accountId, act, challenge.boundState, input.failures, input.feeMemberships, at, options.maxClockSkewMs ?? null); }
 catch (error) {
  if (error instanceof StateConflict && input.failures.size > 0) refuse("moved", "the provider failure evidence moved");
  throw error;
 }
 if (canonicalStateJson(jsonOf(bound)) !== canonicalStateJson(jsonOf(challenge.boundState))) refuse("moved", "the state this act binds moved after it was prepared");
 await validateAct(act, bound);
 return { challenge, at, bound };
}

/** The act record and its consumption: the last writes of every act's transaction. */
function writeActRecord(tx: StateTransaction, accountId: string, record: OwnerActRecord): void {
 const actId = ownerActId(record.challengeId);
 tx.create(ownerActPath(accountId, actId), jsonOf(record));
 tx.create(ownerActConsumedPath(accountId, record.challengeId), jsonOf({ consumedAt: record.at, credentialId: record.credentialId, actId }));
}

function actRecord(input: CommitInput, checked: Checked, effect: Effect): OwnerActRecord {
 return {
  format: OWNER_ACT_FORMAT,
  kind: checked.challenge.act.kind,
  actor: checked.challenge.actor,
  credentialId: input.credentialId,
  challengeId: input.challengeId,
  at: checked.at,
  subject: effect.subject,
  before: jsonOf(checked.bound),
  after: effect.after,
  evidence: effect.evidence,
 };
}

/** Every act except a write-off: its checks, its effect, then the act record and the consumption, in one transaction. */
async function commitInTransaction(db: StateDatabase, tx: StateTransaction, input: CommitInput): Promise<OwnerActRecord> {
 const checked = await checkInTransaction(tx, input);
 const effect = await applyAct(db, tx, input.accountId, checked.challenge.act, checked.bound, checked.challenge.actor, checked.at, input.challengeId, input.feeMemberships);
 const record = actRecord(input, checked, effect);
 writeActRecord(tx, input.accountId, record);
 return record;
}

/** writeOffOperation opens its own transaction and never quotes, dispatches or costs an operation, so this authority is never called. */
const writeOffOnlyAuthority: OperationAuthority = {
 quote: async () => unusedAuthority(),
 dispatch: async () => unusedAuthority(),
 cost: async () => unusedAuthority(),
};

function unusedAuthority(): never {
 throw new StateConflict("owner write-off uses no operation authority");
}

/**
 * A write-off settles through OperationRepository.writeOffOperation. Its guard runs every check of the act (reads only). The
 * settlement follows, and its finish writes the act record and the consumption last, so the settlement, the record and the
 * consumption commit together or not at all. The evidence digest comes from the prepared snapshot: the guard's moved check
 * confirms the current operation still matches it.
 */
async function recordWriteOff(db: StateDatabase, input: CommitInput, challenge: OwnerActChallengeRecord): Promise<OwnerActRecord> {
 const { accountId, challengeId } = input;
 const act = challenge.act;
 const prepared = challenge.boundState;
 if (act.kind !== "write_off" || prepared.kind !== "write_off" || prepared.operation === null) mismatch();
 const operationId = act.operationId;
 const providerFailureDigest = challenge.providerFailureDigests?.[operationId];
 const unverifiedHold = prepared.operation.state === "acknowledged" && prepared.providerFailure == null ? prepared.unverifiedHold ?? null : null;
 const evidenceDigest = unverifiedHold === null ? writeOffEvidence(challengeId, operationId, prepared.operation, providerFailureDigest) : unverifiedWriteOffEvidence({ challengeId, operationId, actionId: unverifiedHold.actionId, admissionOrdinal: unverifiedHold.admissionOrdinal, hold: unverifiedHold });
 const done: { checked?: Checked; record?: OwnerActRecord } = {};
 const operations = new OperationRepository(db, accountId, { maxClockSkewMs: 0, authority: writeOffOnlyAuthority });
 await operations.writeOffOperation({
  operationId,
  evidenceDigest,
  states: WRITE_OFF_STATES,
  ...(unverifiedHold === null ? {} : { basis: "owner_unverified" as const }),
  guard: async (tx) => {
   done.checked = await checkInTransaction(tx, input);
  },
  finish: async (tx, operation) => {
   const checked = done.checked;
   if (checked === undefined) mismatch();
   const effect: Effect = {
    subject: jsonOf({ kind: "operation", operationId }),
    after: jsonOf({ state: "settled", actualMicros: operation.maximumMicros }),
    evidence: jsonOf({ evidenceDigest, ...(providerFailureDigest === undefined ? {} : { providerFailureDigest }), ...(unverifiedHold === null ? {} : { heldRoute: unverifiedHold.route }), ...(prepared.savedInterpretationAnswer === undefined ? {} : { savedInterpretationAnswer: prepared.savedInterpretationAnswer }) }),
   };
   done.record = actRecord(input, checked, effect);
   writeActRecord(tx, accountId, done.record);
  },
 });
 if (done.record === undefined) mismatch();
 return done.record;
}

async function recordWriteOffMany(db: StateDatabase, input: CommitInput, challenge: OwnerActChallengeRecord): Promise<OwnerActRecord> {
 const { accountId, challengeId } = input;
 const act = challenge.act;
 const prepared = challenge.boundState;
 if (act.kind !== "write_off_many" || prepared.kind !== "write_off_many" || act.operationIds.length !== prepared.operations.length) mismatch();
 const items = act.operationIds.map((operationId, index) => {
  const state = prepared.operations[index]?.operation;
  if (state == null) mismatch();
  const providerFailureDigest = challenge.providerFailureDigests?.[operationId];
  const scope = prepared.operations[index]?.scope;
  const unverifiedHold = state.state === "acknowledged" && scope?.providerFailure == null && scope?.unverifiedHold != null ? scope.unverifiedHold : null;
  const evidenceDigest = unverifiedHold === null ? writeOffEvidence(challengeId, operationId, state, providerFailureDigest) : unverifiedWriteOffEvidence({ challengeId, operationId, actionId: unverifiedHold.actionId, admissionOrdinal: unverifiedHold.admissionOrdinal, hold: unverifiedHold });
  return { operationId, evidenceDigest, ...(unverifiedHold === null ? {} : { basis: "owner_unverified" as const }), ...(providerFailureDigest === undefined ? {} : { providerFailureDigest }) };
 });
 const done: { checked?: Checked; record?: OwnerActRecord } = {};
 const operations = new OperationRepository(db, accountId, { maxClockSkewMs: 0, authority: writeOffOnlyAuthority });
 await operations.writeOffManyOperations({
  items,
  states: WRITE_OFF_STATES,
  guard: async (tx) => { done.checked = await checkInTransaction(tx, input); },
  finish: async (tx, settled) => {
   if (done.checked === undefined) mismatch();
   const effect: Effect = {
    subject: jsonOf({ kind: "operations", operationIds: act.operationIds }),
    after: jsonOf(settled.map((operation) => ({ operationId: operation.id, state: "settled", actualMicros: operation.maximumMicros }))),
    evidence: jsonOf(items),
   };
   done.record = actRecord(input, done.checked, effect);
   writeActRecord(tx, accountId, done.record);
  },
 });
 if (done.record === undefined) mismatch();
 return done.record;
}

/**
 * Records one owner act. The verifier runs first, outside any transaction, and a rejected response writes nothing. The commit
 * then re-checks everything inside one transaction, and the act and its effect commit together or not at all.
 */
export async function recordOwnerAct(db: StateDatabase, accountId: string, input: RecordOwnerActInput, options: RecordOwnerActOptions): Promise<OwnerActRecord> {
 if (!input || typeof input !== "object" || Object.keys(input).some((key) => key !== "actor" && key !== "challengeId" && key !== "response")) refuse("invalid_payload", "invalid owner act input");
 const stored = await db.get<OwnerActChallengeRecord>(ownerActChallengePath(accountId, input.challengeId));
 if (stored === null || canonicalStateJson(jsonOf(stored.actor)) !== canonicalStateJson(jsonOf(input.actor))) refuse("not_found", "no owner act of this actor has that challenge");
 requirePerson(input.actor);
 if ((await db.get(ownerActConsumedPath(accountId, input.challengeId))) !== null) refuse("consumed", "the challenge was already consumed");
 if (nowOf(options) >= stored.expiresAt) refuse("expired", "the challenge expired");
 const act = parseAct(stored.act);
 const credentialId = await verifyAssertion(options.verifier, stored, input.response);
 const failures = await prepareFailureSnapshots(db, accountId, act, options, stored.providerFailureDigests ?? {});
 const feeMemberships = await prepareFeeMemberships(db, accountId, act);
 const commit: CommitInput = { accountId, challengeId: input.challengeId, credentialId, options, failures, feeMemberships, verifiedChallenge: stored };
 if (stored.act.kind === "write_off") return recordWriteOff(db, commit, stored);
 if (stored.act.kind === "write_off_many") return recordWriteOffMany(db, commit, stored);
 return db.transaction((tx) => commitInTransaction(db, tx, commit));
}
