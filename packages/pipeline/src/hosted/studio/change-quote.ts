import { randomBytes } from "node:crypto";
import { creativeStationSchema, type CreativeStation } from "../../../../core/src/studio/common.ts";
import { validateChangeRequest, type ChangeRefusal, type ChangeRequest } from "../../../../core/src/studio/change-proposal.ts";
import { CHANGE_REFUSALS } from "../../../../core/src/studio/change-refusals-data.ts";
import { reservationPath, type Reservation } from "../budget-state.ts";
import { validateAccountedOperation } from "../operation-accounting.ts";
import { ledgerAmounts } from "../operation-ledger.ts";
import { hostedActionPath, hostedProductionPath, StateConflict, type Action, type Json, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { hostedActionOperationIndexPath, hostedOperationAdmissionPath, hostedOperationId, hostedOperationPath, readActionOperationIndexInTransaction, type ActionOperationIndex, type OperationAdmission, type ProviderOperation } from "../operation-state.ts";
import { assertStateMutationBudget, canonicalStateJson, StateValueIntegrityError } from "../state-values.ts";
import { assertPerson, assembleContext, currentOf, fillProposal, interpretOnce, loadStudioChangeReads, manifestOf, StudioChangeRefused, targetAt, unanswered, validateProposal, validateShotDesignProposal, withInheritedRefusal } from "./change.ts";
import { readStudioChangeAnswer, studioChangeAnswerProposal, type StudioChangeAnswer } from "./change-answer.ts";
import { readStudioChangeSendIndex, STUDIO_CHANGE_SEND_INDEX_FORMAT, writeStudioChangeSendIndex } from "./change-send-index.ts";
import { studioArtifactPointerPath, studioChangeSendPath, studioDigest, studioProposalPath, type StudioChangeSendMarker, type StudioChangeSentResult, type StudioInterpretation, type StudioInterpretationQuote, type StudioPerson, type StudioProposalRecord } from "./contract.ts";
import { outstandingStudioActions, studioProduction, StudioQuotedTargetMoved, type StudioAddress } from "./controller-core.ts";
import type { StudioRuntime } from "./front-door.ts";
import { INTERPRETATION_CLASS } from "./interpretation-availability.ts";
import { STUDIO_CHANGE_REQUEST_FORMAT, STUDIO_CHANGE_REQUEST_SENT_FORMAT, STUDIO_INTERPRET_ACTION_FORMAT, STUDIO_INTERPRET_ACTION_KIND, STUDIO_PROPOSAL_FORMAT } from "./kind.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { assertStudioWorkActive, readStudioWorkFence, StudioWorkStopped } from "./resume-hold.ts";
import { readStudioStageView, STAGE_REASON_LINES, studioMoney, type StudioLineLink, type StudioStageView } from "./stage-view.ts";

export type StudioQuotedChange = Extract<StudioInterpretationQuote, { readonly kind: "quoted" }>;
export interface StudioChangeRequestRecord {
 readonly format: typeof STUDIO_CHANGE_REQUEST_FORMAT;
 readonly request: ChangeRequest;
 readonly stageId: CreativeStation;
 readonly quote: StudioQuotedChange;
 readonly supersedes: string | null;
}
export type StudioChangeHeld = Extract<StudioInterpretation, { readonly kind: "held" }> & {
 readonly line: string;
 readonly links: readonly StudioLineLink[];
};
export type StudioChangeQuoteResult = { readonly kind: "quoted"; readonly requestId: string } | StudioChangeHeld;
export type StudioChangeInProgress = { readonly kind: "in_progress"; readonly line: string; readonly links: readonly StudioLineLink[] };
export type StudioChangeSendResult = StudioChangeSentResult | StudioChangeHeld | StudioChangeInProgress;
type SentResult = StudioChangeSentResult;

export interface StudioChangeRequestView {
 readonly requestId: string;
 readonly productionId: string;
 readonly productionTitle: string;
 readonly stageId: CreativeStation;
 readonly stageLabel: string;
 readonly target: ChangeRequest["target"];
 readonly text: string;
 readonly quote: StudioQuotedChange;
 readonly expired: boolean;
 readonly metaLine: string;
 readonly interpreterLine: string;
 readonly selectionLine: string;
 readonly maximumLine: string;
 readonly maximumAmount: string;
 readonly providerLine: string;
 readonly capLine: string;
 readonly requoteLine: string | null;
 readonly expiredLine: string | null;
 readonly stageLink: { readonly text: string; readonly path: string };
 readonly sent: SentResult | null;
 readonly inProgress: StudioChangeInProgress | null;
 readonly answerUnavailable: boolean;
 readonly canCloseLoss: boolean;
 readonly lossWarning: string | null;
 readonly readyLine: string;
}

function requestPath(address: StudioAddress, requestId: string): string {
 return `${hostedProductionPath(address.accountId, address.productionId)}/changeRequests/${Buffer.from(requestId).toString("base64url")}`;
}
function sentPath(address: StudioAddress, requestId: string): string {
 return studioChangeSendPath(address.accountId, address.productionId, requestId);
}
function missingRequest(): never {
 throw new StudioChangeRefused("missing_requirements", "the change request does not exist in this production");
}
async function requireRequest(db: Pick<StateDatabase, "get">, address: StudioAddress, requestId: string): Promise<StudioChangeRequestRecord> {
 const value = await db.get<StudioChangeRequestRecord>(requestPath(address, requestId));
 if (value === null) return missingRequest();
 const request = validateChangeRequest(value.request);
 const stage = creativeStationSchema.safeParse(value.stageId);
 const quote = value.quote;
 if (value.format !== STUDIO_CHANGE_REQUEST_FORMAT || !request.valid || request.value.requestId !== requestId
  || request.value.productionId !== address.productionId || request.value.author.accountId !== address.accountId
  || !stage.success || quote?.kind !== "quoted" || typeof quote.provider !== "string" || typeof quote.model !== "string"
  || !Number.isSafeInteger(quote.maximumMicros) || quote.maximumMicros < 0 || !Number.isSafeInteger(quote.capMicros)
  || quote.capMicros < 0 || !Number.isSafeInteger(quote.quotedCandidates) || quote.quotedCandidates < 1
  || typeof quote.quoteDigest !== "string" || (value.supersedes !== null && typeof value.supersedes !== "string")) {
  throw new StateValueIntegrityError("invalid quoted change request");
 }
 return value;
}
async function stageFor(rt: StudioRuntime, address: StudioAddress, person: StudioPerson, stageId: CreativeStation, artifactId: string): Promise<StudioStageView> {
 const view = await readStudioStageView(rt, address, person, stageId, {
  reads: { release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants: [] }, hasPasskey: true, timeZone: "UTC",
 });
 if (!view.change?.targets.some((target) => target.artifactId === artifactId)) {
  throw new StudioChangeRefused("out_of_scope", "the target is not offered by this stage");
 }
 return view;
}
function providerName(provider: string): string {
 if (provider === "openai") return "OpenAI";
 if (provider === "gemini") return "Gemini";
 return provider;
}
const HOLD_LINKS: Readonly<Partial<Record<StudioChangeHeld["reason"], StudioLineLink>>> = {
 credential_unavailable: { text: "key", path: "/account/keys" },
 spend_refused: { text: "spending limit", path: "/account/limits" },
 budget_breached: { text: "spending limit", path: "/account/limits" },
};

function presentHold(hold: Extract<StudioInterpretation, { readonly kind: "held" }>): StudioChangeHeld {
 const link = HOLD_LINKS[hold.reason];
 return { ...hold, line: hold.reason === "catalog_changed" ? hold.detail : STAGE_REASON_LINES[hold.reason], links: link === undefined ? [] : [link] };
}

const IN_PROGRESS: StudioChangeInProgress = { kind: "in_progress", line: "This request is being interpreted.", links: [] };
const RETRY_SEND: StudioChangeInProgress = { kind: "in_progress", line: "The production changed. Send again.", links: [] };

/** A completed send claim has no lease, regardless of the clock on the host reading it. */
const ENDED_SEND_LEASE = Number.MIN_SAFE_INTEGER;

/** The sentinel is an explicitly ended claim, not a timestamp on the reader's clock. */
export function studioChangeSendClaimLive(expiresAtMs: number, now: number, skew: number): boolean {
 return expiresAtMs !== ENDED_SEND_LEASE && expiresAtMs > now - skew;
}

type SendHistory =
 | { readonly kind: "unsent" }
 | { readonly kind: "reserved" }
 | { readonly kind: "unresolved"; readonly operationId: string | null }
 | { readonly kind: "unanswerable"; readonly operationId: string }
 | { readonly kind: "answered"; readonly operationIds: readonly string[]; readonly answer: StudioChangeAnswer }
 | { readonly kind: "lost"; readonly operationIds: readonly string[]; readonly recordedMicros: number; readonly provisional: boolean; readonly writtenOff: boolean; readonly stageId: CreativeStation; readonly actionSucceeded: boolean; readonly requestRecordDigest: string; readonly historyDigest: string };

type ClaimedSend = { readonly kind: "claimed"; readonly claimId: string; readonly workEpoch: string | null; readonly history: Extract<SendHistory, { kind: "unsent" | "answered" }> };

function isRequestAction(action: Action, address: StudioAddress, requestId: string): boolean {
 const payload = action.payload;
 return action.productionId === address.productionId && action.kind === STUDIO_INTERPRET_ACTION_KIND
  && payload !== null && typeof payload === "object" && !Array.isArray(payload)
  && payload["format"] === STUDIO_INTERPRET_ACTION_FORMAT && payload["requestId"] === requestId;
}

/** The admission history, not the current marker, determines whether another paid send is allowed. */
export async function readStudioChangeSendHistory(tx: Pick<StateTransaction, "get">, address: StudioAddress, requestId: string): Promise<SendHistory> {
 const logicalStepId = `interpret/${requestId}`;
 if (Buffer.byteLength(logicalStepId, "utf8") > 500) throw new StateValueIntegrityError("invalid change operation id");
 const admission = await tx.get<OperationAdmission>(hostedOperationAdmissionPath(address.accountId, address.productionId, logicalStepId));
 const ordinal = admission?.ordinal ?? 0;
 if (!Number.isSafeInteger(ordinal) || ordinal < 0 || (admission !== null && (
  admission.format !== "operation-admission-v1" || admission.productionId !== address.productionId
  || admission.logicalStepId !== logicalStepId || admission.operationId !== hostedOperationId(address.productionId, logicalStepId, ordinal)
 ))) throw new StateValueIntegrityError("invalid change operation admission");
 const submitted: { operation: ProviderOperation; action: Action; answer: StudioChangeAnswer | null }[] = [];
 let reserved = false;
 let running = false;
 for (let index = 0; index <= ordinal; index += 1) {
  const id = hostedOperationId(address.productionId, logicalStepId, index);
  const operation = await tx.get<ProviderOperation>(hostedOperationPath(address.accountId, id));
  if (operation === null) {
   if (admission !== null) throw new StateValueIntegrityError("change operation is missing");
   continue;
  }
  if (operation.id !== id || operation.productionId !== address.productionId || operation.logicalStepId !== logicalStepId
   || (operation.admissionOrdinal ?? 0) !== index || typeof operation.parentActionId !== "string"
   || !["reserved", "dispatching", "acknowledged", "result_ready", "settled", "unknown", "not_submitted"].includes(operation.state)) {
   throw new StateValueIntegrityError("invalid change operation");
  }
  const action = await tx.get<Action>(hostedActionPath(address.accountId, operation.parentActionId));
  if (action === null || action.id !== operation.parentActionId || !isRequestAction(action, address, requestId) || action.paid !== false
   || !["pending", "running", "succeeded", "failed"].includes(action.status)) throw new StateValueIntegrityError("invalid change operation action");
  const answer = await readStudioChangeAnswer(tx, address, id);
  if (answer !== null) {
   if (answer.requestId !== requestId || answer.nonce !== operation.dispatchNonce || operation.dispatchConsumed !== true
    || answer.interpreter.provider !== operation.provider || answer.interpreter.model !== operation.model
    || (operation.resultDigest != null && answer.resultDigest !== operation.resultDigest)
    || operation.state === "reserved" || operation.state === "not_submitted") throw new StateValueIntegrityError("saved change answer does not match operation");
   if (await tx.get(requestPath(address, requestId)) === null) throw new StateValueIntegrityError("saved change answer has no request");
   const record = await requireRequest(tx, address, requestId);
   const raw = studioChangeAnswerProposal(answer);
   if ((answer.answer.ok && canonicalStateJson(raw.interpreter) !== canonicalStateJson(answer.interpreter))
    || fillProposal(raw, { requestId, target: record.request.target, contextDigest: answer.context.digest }) === null) {
    throw new StateValueIntegrityError("invalid saved change proposal");
   }
  }
  if (operation.state === "reserved" || (operation.state === "dispatching" && operation.dispatchConsumed === false)) {
   reserved = true;
   continue;
  }
  if (operation.state === "not_submitted") continue;
  submitted.push({ operation, action, answer });
  if (action.status === "pending" || action.status === "running") running = true;
 }
 if (reserved) return { kind: "reserved" };
 if (submitted.length === 0) return { kind: "unsent" };
 const last = submitted[submitted.length - 1]!;
 if (running || submitted.slice(0, -1).some(({ operation }) => operation.state !== "settled")) {
  return { kind: "unresolved", operationId: last.operation.id };
 }
 if (last.answer !== null) return { kind: "answered", operationIds: submitted.map(({ operation }) => operation.id), answer: last.answer };
 if (last.operation.state === "settled" && last.operation.accounting?.basis === "owner_write_off" && last.operation.resultDigest == null) {
  const earlier = submitted.slice(0, -1).reverse().find(({ answer }) => answer !== null)?.answer;
  if (earlier) return { kind: "answered", operationIds: submitted.map(({ operation }) => operation.id), answer: earlier };
  return { kind: "unanswerable", operationId: last.operation.id };
 }
 if (last.operation.state === "settled" && last.operation.resultDigest != null) {
  if (typeof last.operation.resultDigest !== "string" || !last.operation.resultDigest.trim()) throw new StateValueIntegrityError("invalid change result digest");
  if (await tx.get(requestPath(address, requestId)) === null) throw new StateValueIntegrityError("lost change answer has no request");
  const record = await requireRequest(tx, address, requestId);
  let recordedMicros = 0, provisional = false, writtenOff = false;
  const evidence: { operation: ProviderOperation; action: Action; reservation: Reservation }[] = [];
  for (const { operation, action } of submitted) {
   const reservation = await tx.get<Reservation>(reservationPath(address.accountId, operation.id));
   if (reservation === null || reservation.actionId !== operation.id || reservation.productionId !== address.productionId) {
    throw new StateValueIntegrityError("invalid change reservation");
   }
   try {
    validateAccountedOperation(operation, reservation);
    const amounts = ledgerAmounts(reservation);
    if (amounts.reservedMicros !== 0) throw new StateValueIntegrityError("change reservation remains open");
    recordedMicros += amounts.spentMicros;
   } catch (error) {
    if (error instanceof StateConflict) throw new StateValueIntegrityError("invalid change accounting");
    throw error;
   }
   if (!Number.isSafeInteger(recordedMicros)) throw new StateValueIntegrityError("change cost overflow");
   provisional ||= reservation.accounting?.basis === "metered_list_price";
   writtenOff ||= reservation.accounting?.basis === "owner_write_off" || reservation.accounting?.basis === "owner_unverified";
   evidence.push({ operation, action, reservation });
  }
  return {
   kind: "lost", operationIds: submitted.map(({ operation }) => operation.id), recordedMicros, provisional, writtenOff,
   stageId: record.stageId, actionSucceeded: last.action.status === "succeeded", requestRecordDigest: studioDigest(record), historyDigest: studioDigest(evidence)
  };
 }
 return { kind: "unresolved", operationId: last.operation.id };
}
/**
 * A saved response proves this interpretation completed, but not its cost.
 * The owner may write off its reservation after the action ends.
 */
export async function savedInterpretationWriteOffEvidence(
 tx: Pick<StateTransaction, "get">, accountId: string, operation: ProviderOperation,
): Promise<string | null> {
 if (operation.operationClass !== INTERPRETATION_CLASS || !["dispatching", "acknowledged", "result_ready"].includes(operation.state)
  || operation.dispatchConsumed !== true || !operation.dispatchNonce) return null;
 const address = { accountId, productionId: operation.productionId };
 const action = await tx.get<Action>(hostedActionPath(accountId, operation.parentActionId));
 const payload = action?.payload;
 if (!action || action.id !== operation.parentActionId || action.productionId !== operation.productionId || action.paid !== false
  || action.kind !== STUDIO_INTERPRET_ACTION_KIND || (action.status !== "failed" && action.status !== "succeeded")
  || typeof payload !== "object" || payload === null || Array.isArray(payload) || payload.format !== STUDIO_INTERPRET_ACTION_FORMAT
  || typeof payload.requestId !== "string" || operation.logicalStepId !== `interpret/${payload.requestId}`) return null;
 try {
  const history = await readStudioChangeSendHistory(tx, address, payload.requestId);
  if (history.kind !== "answered" || history.answer.operationId !== operation.id || history.answer.nonce !== operation.dispatchNonce
   || history.answer.resultDigest === null || (operation.state === "result_ready" && operation.resultDigest !== history.answer.resultDigest)) return null;
  return studioDigest(history.answer);
 } catch (error) {
  if (error instanceof StateValueIntegrityError || error instanceof StateConflict) return null;
  throw error;
 }
}


export const STUDIO_CHANGE_ANSWER_LOSS_FORMAT = "studio-change-answer-loss-ack-v1";
type LossHistory = Extract<SendHistory, { kind: "lost" }>;
export interface StudioChangeLossAcknowledgement {
 readonly format: typeof STUDIO_CHANGE_ANSWER_LOSS_FORMAT;
 readonly requestId: string;
 readonly operationIds: readonly string[];
 readonly originalSend: "may_have_been_running" | "ended";
 readonly acknowledgedBy: StudioPerson;
 readonly acknowledgedAt: string;
 readonly challengeId: string;
}
export interface StudioChangeLossBound {
 readonly state: "ready" | "live" | "closed" | "recorded" | "not_lost" | "missing" | "archived" | "paused";
 readonly workEpoch: string | null;
 readonly marker: StudioChangeSendMarker | null;
 readonly indexed: boolean;
 readonly history: LossHistory | null;
 readonly acknowledgement: StudioChangeLossAcknowledgement | null;
}

function lossPath(address: StudioAddress, requestId: string): string {
 return `${requestPath(address, requestId)}/answerLoss/current`;
}

async function readLossAcknowledgement(tx: Pick<StateTransaction, "get">, address: StudioAddress, requestId: string): Promise<StudioChangeLossAcknowledgement | null> {
 const value = await tx.get<StudioChangeLossAcknowledgement>(lossPath(address, requestId));
 if (value === null) return null;
 if (typeof value !== "object" || Array.isArray(value) || value.format !== STUDIO_CHANGE_ANSWER_LOSS_FORMAT || value.requestId !== requestId
  || !Array.isArray(value.operationIds) || value.operationIds.length === 0 || value.operationIds.some((id) => typeof id !== "string" || !id)
  || new Set(value.operationIds).size !== value.operationIds.length || !["may_have_been_running", "ended"].includes(value.originalSend)
  || value.acknowledgedBy?.kind !== "person" || value.acknowledgedBy.accountId !== address.accountId
  || typeof value.acknowledgedAt !== "string" || !Number.isFinite(Date.parse(value.acknowledgedAt))
  || new Date(value.acknowledgedAt).toISOString() !== value.acknowledgedAt || typeof value.challengeId !== "string" || !value.challengeId
  || Object.keys(value).some((key) => !["format", "requestId", "operationIds", "originalSend", "acknowledgedBy", "acknowledgedAt", "challengeId"].includes(key))) {
  throw new StateValueIntegrityError("invalid change answer loss acknowledgement");
 }
 return value;
}

/** Read-only snapshot used in the owner passkey challenge and re-read in its committing transaction. */
export async function readStudioChangeLossBound(tx: Pick<StateTransaction, "get">, address: StudioAddress, requestId: string, now: number, skew: number): Promise<StudioChangeLossBound> {
 if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(skew) || skew < 0 || !Number.isFinite(new Date(now).getTime())) {
  throw new StateValueIntegrityError("invalid change loss clock");
 }
 const request = await tx.get(requestPath(address, requestId));
 const marker = await tx.get<StudioChangeSendMarker>(sentPath(address, requestId));
 const indexed = (await readStudioChangeSendIndex(tx, address)).includes(requestId);
 const acknowledgement = await readLossAcknowledgement(tx, address, requestId);
 const fence = await readStudioWorkFence(tx, address);
 const base = { marker, indexed, history: null, acknowledgement, workEpoch: fence.epoch };
 if (request === null) return { ...base, state: "missing" };
 if (fence.state !== "active") return { ...base, state: fence.state };
 if (marker === null) {
  if (indexed || acknowledgement !== null) throw new StateValueIntegrityError("missing change send marker");
  const history = await readStudioChangeSendHistory(tx, address, requestId);
  if (history.kind === "lost") throw new StateValueIntegrityError("missing change send marker");
  return { ...base, state: "not_lost" };
 }
 if (marker.format !== STUDIO_CHANGE_REQUEST_SENT_FORMAT) throw new StateValueIntegrityError("invalid change send marker");
 if ("result" in marker) {
  const result = marker.result;
  if (result === null || typeof result !== "object"
   || !((result.kind === "proposal" && typeof result.proposalId === "string" && result.proposalId.length > 0)
    || (result.kind === "requoted" && typeof result.requestId === "string" && result.requestId.length > 0))
   || indexed || acknowledgement !== null) throw new StateValueIntegrityError("invalid change result or conflicting loss state");
  return { ...base, state: "recorded" };
 }
 if (marker.state === "sending") {
  if (!marker.claimId || !Number.isSafeInteger(marker.expiresAtMs)) throw new StateValueIntegrityError("invalid change send claim");
 } else if (marker.state !== "idle" || indexed) throw new StateValueIntegrityError("change send index disagrees with marker");
 if (acknowledgement !== null && (marker.state !== "idle" || indexed)) throw new StateValueIntegrityError("change loss acknowledgement conflicts with marker");
 if (marker.state === "sending" && studioChangeSendClaimLive(marker.expiresAtMs, now, skew)) return { ...base, state: "live" };
 const history = await readStudioChangeSendHistory(tx, address, requestId);
 if (acknowledgement !== null) {
  if (history.kind !== "lost" || canonicalStateJson(history.operationIds) !== canonicalStateJson(acknowledgement.operationIds)) {
   throw new StateValueIntegrityError("change loss acknowledgement conflicts with history");
  }
  return { ...base, history, state: "closed" };
 }
 return { ...base, history: history.kind === "lost" ? history : null, state: history.kind === "lost" ? "ready" : "not_lost" };
}

/** Called only by a verified owner act, after its bound snapshot is rechecked, before any transaction write. */
export async function commitStudioChangeLoss(tx: StateTransaction, address: StudioAddress, requestId: string, expected: StudioChangeLossBound,
 actor: StudioPerson, at: number, skew: number, challengeId: string): Promise<StudioChangeLossAcknowledgement> {
 await assertStudioWorkActive(tx, address, expected.workEpoch);
 const current = await readStudioChangeLossBound(tx, address, requestId, at, skew);
 if (current.state !== "ready" || current.history === null || canonicalStateJson(current) !== canonicalStateJson(expected)) {
  throw new StateConflict("change answer loss moved");
 }
 const active = await readStudioChangeSendIndex(tx, address);
 const next = active.filter((id) => id !== requestId);
 if (current.indexed !== active.includes(requestId) || !challengeId) throw new StateConflict("change answer loss moved");
 const marker = current.marker;
 if (marker === null || "result" in marker) throw new StateConflict("change answer loss moved");
 const originalSend = marker.state === "sending" && marker.expiresAtMs !== ENDED_SEND_LEASE && current.history.actionSucceeded
  ? "may_have_been_running" : "ended";
 const acknowledgement: StudioChangeLossAcknowledgement = {
  format: STUDIO_CHANGE_ANSWER_LOSS_FORMAT, requestId, operationIds: current.history.operationIds, originalSend,
  acknowledgedBy: actor, acknowledgedAt: new Date(at).toISOString(), challengeId,
 };
 const idle = { format: STUDIO_CHANGE_REQUEST_SENT_FORMAT, state: "idle" } as const;
 assertStateMutationBudget([...(marker.state === "sending" ? [idle] : []),
 ...(current.indexed ? [{ format: STUDIO_CHANGE_SEND_INDEX_FORMAT, requestIds: next }] : []), acknowledgement, {}, {}]);
 if (marker.state === "sending") tx.set(sentPath(address, requestId), idle);
 if (current.indexed) writeStudioChangeSendIndex(tx, address, next);
 tx.create(lossPath(address, requestId), acknowledgement);
 return acknowledgement;
}

/** One caller owns a request while interpreting or recovering its already submitted answer. */
async function claimSend(rt: StudioRuntime, address: StudioAddress, requestId: string, intent: "send" | "recover", workEpoch: string | null, authorize?: (tx: StateTransaction) => Promise<void>): Promise<StudioChangeSendResult | ClaimedSend> {
 const claimId = randomBytes(16).toString("hex");
 const now = (rt.clock ?? Date.now)();
 const expiresAtMs = now + rt.leaseMs;
 if (!Number.isSafeInteger(now) || !Number.isSafeInteger(expiresAtMs) || rt.leaseMs <= 0) throw new StateValueIntegrityError("invalid change send claim lease");
 const path = sentPath(address, requestId);
 // Enqueue advances the production revision. Fence the outside action query with that revision in the takeover transaction.
 const production = await studioProduction(rt.db, address);
 const actions = (await outstandingStudioActions(rt.db, address)).filter((action) => isRequestAction(action, address, requestId));
 return rt.db.transaction(async (tx) => {
  await assertStudioWorkActive(tx, address, workEpoch);
  const marker = await tx.get<StudioChangeSendMarker>(path);
  if (marker !== null && marker.format !== STUDIO_CHANGE_REQUEST_SENT_FORMAT) throw new StateValueIntegrityError("invalid change send marker");
  if (marker !== null && "result" in marker) return marker.result;
  const activeSends = await readStudioChangeSendIndex(tx, address);
  const indexed = activeSends.includes(requestId);
  if (indexed && (marker === null || marker.state !== "sending")) throw new StateValueIntegrityError("change send index disagrees with marker");
  if (marker !== null && marker.state === "sending") {
   if (!Number.isSafeInteger(marker.expiresAtMs) || typeof marker.claimId !== "string") throw new StateValueIntegrityError("invalid change send claim");
   if (studioChangeSendClaimLive(marker.expiresAtMs, now, rt.maxClockSkewMs)) return IN_PROGRESS;
  } else if (marker !== null && marker.state !== "idle") {
   throw new StateValueIntegrityError("invalid change send marker");
  }
  const currentProduction = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  if (currentProduction === null) throw new StateValueIntegrityError("the change production is missing");
  if (currentProduction.revision !== production.revision) return RETRY_SEND;
  const history = await readStudioChangeSendHistory(tx, address, requestId);
  if (intent === "recover" && history.kind !== "answered") return IN_PROGRESS;
  if (history.kind === "lost") {
   throw new StudioChangeRefused("submission_unknown", "the settled request has no saved answer; explicit recovery is required", history.operationIds[history.operationIds.length - 1]);
  }
  if (history.kind === "reserved") return presentHold({ kind: "held", reason: "spend_refused", detail: "the request already has a reserved operation" });
  if (history.kind === "unresolved" || history.kind === "unanswerable") {
   throw new StudioChangeRefused("submission_unknown", "the request has an earlier submission without a recorded proposal", history.operationId ?? undefined);
  }
  const currentActions = await Promise.all(actions.map((action) => tx.get<Action>(hostedActionPath(address.accountId, action.id))));
  const retired: Action[] = [];
  for (let index = 0; index < actions.length; index += 1) {
   const action = currentActions[index];
   if (action === null || action === undefined || !isRequestAction(action, address, requestId) || action.id !== actions[index]!.id || action.paid !== false || !Number.isSafeInteger(action.updatedAtMs)) {
    throw new StateValueIntegrityError("invalid change interpretation action");
   }
   if (action.status !== "pending" && action.status !== "running") continue;
   if (history.kind === "answered") return IN_PROGRESS;
   const storedIndex = await tx.get<ActionOperationIndex>(hostedActionOperationIndexPath(address.accountId, action.id));
   if (storedIndex !== null) {
    const operations = await readActionOperationIndexInTransaction(tx, address.accountId, address.productionId, action.id);
    if (operations.stateCounts.reserved > 0) return presentHold({ kind: "held", reason: "spend_refused", detail: "the request already has a reserved operation" });
    if (operations.count !== operations.stateCounts.not_submitted) throw new StudioChangeRefused("submission_unknown", "the request has an earlier submission without a recorded proposal");
   }
   retired.push({
    ...action, status: "failed", owner: null, claimId: null, expiresAtMs: null,
    updatedAtMs: Math.max(now, action.updatedAtMs), result: { outcome: "superseded", reason: "change_claim_replaced" }
   });
  }
  if (history.kind !== "unsent" && history.kind !== "answered") return IN_PROGRESS;
  if (authorize !== undefined) await authorize(tx);
  const next: StudioChangeSendMarker = { format: STUDIO_CHANGE_REQUEST_SENT_FORMAT, state: "sending", claimId, expiresAtMs };
  const nextSends = indexed ? activeSends : [...activeSends, requestId];
  assertStateMutationBudget([...retired, next, { format: STUDIO_CHANGE_SEND_INDEX_FORMAT, requestIds: nextSends }]);
  for (const action of retired) tx.set(hostedActionPath(address.accountId, action.id), action as unknown as Json);
  if (marker === null) tx.create(path, next as unknown as Json);
  else tx.set(path, next as unknown as Json);
  writeStudioChangeSendIndex(tx, address, nextSends);
  return { kind: "claimed", claimId, workEpoch, history };
 });
}

async function releaseClaim(db: StateDatabase, address: StudioAddress, requestId: string, claimId: string, workEpoch: string | null): Promise<void> {
 const path = sentPath(address, requestId);
 await db.transaction(async (tx) => {
  try {
   await assertStudioWorkActive(tx, address, workEpoch);
  } catch (error) {
   if (error instanceof StudioWorkStopped) return;
   throw error;
  }
  const marker = await tx.get<StudioChangeSendMarker>(path);
  if (marker !== null && !("result" in marker) && marker.state === "sending" && marker.claimId === claimId) {
   const activeSends = await readStudioChangeSendIndex(tx, address);
   const history = await readStudioChangeSendHistory(tx, address, requestId);
   if (history.kind !== "unsent") {
    // Keep the uncertain operation indexed until it is settled, but mark the local send as ended on every reader.
    const ended = { ...marker, expiresAtMs: ENDED_SEND_LEASE } satisfies StudioChangeSendMarker;
    const listed = activeSends.includes(requestId) ? activeSends : [...activeSends, requestId];
    assertStateMutationBudget([ended, { format: STUDIO_CHANGE_SEND_INDEX_FORMAT, requestIds: listed }]);
    tx.set(path, ended);
    if (listed !== activeSends) writeStudioChangeSendIndex(tx, address, listed);
    return;
   }
   const next = { format: STUDIO_CHANGE_REQUEST_SENT_FORMAT, state: "idle" } satisfies StudioChangeSendMarker;
   const nextSends = activeSends.filter((id) => id !== requestId);
   assertStateMutationBudget([next, { format: STUDIO_CHANGE_SEND_INDEX_FORMAT, requestIds: nextSends }]);
   tx.set(path, next);
   writeStudioChangeSendIndex(tx, address, nextSends);
  }
 });
}


type QuoteInput = {
 readonly person: StudioPerson; readonly stageId: CreativeStation; readonly artifactId: string; readonly baseRevision: number; readonly text: string; readonly supersedes?: string;
};

/** Prices without an action or reservation, then stores only a successfully quoted request. */
export async function quoteStudioChange(rt: StudioRuntime, address: StudioAddress, input: QuoteInput): Promise<StudioChangeQuoteResult> {
 return quoteChange(rt, address, input);
}

async function quoteChange(rt: StudioRuntime, address: StudioAddress, input: QuoteInput, fence?: { readonly requestId: string; readonly claimId: string; readonly workEpoch: string | null }): Promise<StudioChangeQuoteResult> {
 assertPerson(address, input.person);
 const workFence = await assertStudioWorkActive(rt.db, address, fence?.workEpoch);
 if (rt.interpreter === null) throw new StudioChangeRefused("no_interpreter", "No interpreter is available for this account yet.");
 await stageFor(rt, address, input.person, input.stageId, input.artifactId);
 const target = await targetAt(rt.db, address, input.artifactId, input.baseRevision);
 if (target.scope.stageId !== input.stageId) throw new StudioChangeRefused("out_of_scope", "the target belongs to another stage");
 if (target.currentRevision !== target.baseRevision) throw new StudioChangeRefused("expired", "the target moved before the quote");
 const createdAt = new Date((rt.clock ?? Date.now)()).toISOString();
 const requestId = `req_${randomBytes(16).toString("hex")}`;
 const checked = validateChangeRequest({
  schemaVersion: 1, requestId, productionId: address.productionId,
  target: { artifactId: target.artifactId, baseRevision: target.baseRevision, baseDigest: target.baseDigest },
  text: input.text, author: input.person, createdAt
 });
 if (!checked.valid) throw new StudioChangeRefused("unsupported", "the change request does not validate");
 const context = await assembleContext(rt.db, address, target, rt.interpreter.contextLimitBytes, rt);
 await rt.db.transaction(async (tx) => {
  await assertStudioWorkActive(tx, address, workFence.epoch);
  if (fence !== undefined) {
   const marker = await tx.get<StudioChangeSendMarker>(sentPath(address, fence.requestId));
   if (marker === null || marker.format !== STUDIO_CHANGE_REQUEST_SENT_FORMAT || "result" in marker
    || marker.state !== "sending" || marker.claimId !== fence.claimId) throw new StudioChangeRefused("not_permitted", "the send claim moved");
  }
 });
 const quote = await rt.interpreter.quote({ address, stationId: input.stageId, person: input.person, request: checked.value, context, workEpoch: workFence.epoch });
 await assertStudioWorkActive(rt.db, address, workFence.epoch);
 if (quote.kind === "held") {
  const current = await currentOf(rt.db, address, target.artifactId);
  if (current === null || current.revision !== target.baseRevision) throw new StudioChangeRefused("expired", "the target moved during the quote");
  return presentHold(quote);
 }
 if (!Number.isSafeInteger(quote.maximumMicros) || quote.maximumMicros < 0
  || !Number.isSafeInteger(quote.capMicros) || quote.maximumMicros > quote.capMicros
  || !Number.isSafeInteger(quote.quotedCandidates) || quote.quotedCandidates < 1
  || !quote.provider || !quote.model || !quote.quoteDigest) {
  throw new StateValueIntegrityError("the interpreter returned an invalid quote");
 }
 const record: StudioChangeRequestRecord = { format: STUDIO_CHANGE_REQUEST_FORMAT, request: checked.value, stageId: input.stageId, quote, supersedes: input.supersedes ?? null };
 await rt.db.transaction(async (tx) => {
  await assertStudioWorkActive(tx, address, workFence.epoch);
  if (fence !== undefined) {
   const marker = await tx.get<StudioChangeSendMarker>(sentPath(address, fence.requestId));
   if (marker === null || marker.format !== STUDIO_CHANGE_REQUEST_SENT_FORMAT || "result" in marker
    || marker.state !== "sending" || marker.claimId !== fence.claimId) throw new StudioChangeRefused("not_permitted", "the send claim moved");
  }
  const pointer = await tx.get<{ readonly revision: number; readonly digest: string }>(studioArtifactPointerPath(address.accountId, address.productionId, target.artifactId));
  if (pointer === null || pointer.revision !== target.baseRevision || pointer.digest !== target.baseDigest) {
   throw new StudioChangeRefused("expired", "the target moved during the quote");
  }
  tx.create(requestPath(address, requestId), record as unknown as Json);
 });
 return { kind: "quoted", requestId };
}

/** Reads the stored quote and prints the lines the quote screen displays. */
export async function studioChangeRequestView(rt: StudioRuntime, address: StudioAddress, input: { readonly person: StudioPerson; readonly requestId: string }): Promise<StudioChangeRequestView> {
 assertPerson(address, input.person);
 const record = await requireRequest(rt.db, address, input.requestId);
 const view = await stageFor(rt, address, input.person, record.stageId, record.request.target.artifactId);
 const current = await currentOf(rt.db, address, record.request.target.artifactId);
 const expired = current === null || current.revision !== record.request.target.baseRevision;
 const { sent, inProgress, history, acknowledgement } = await rt.db.transaction(async (tx) => {
  const sent = await tx.get<StudioChangeSendMarker>(sentPath(address, input.requestId));
  if (sent !== null && sent.format !== STUDIO_CHANGE_REQUEST_SENT_FORMAT) throw new StateValueIntegrityError("invalid change send marker");
  if (sent !== null && !("result" in sent) && sent.state === "sending"
   && (!Number.isSafeInteger(sent.expiresAtMs) || typeof sent.claimId !== "string")) throw new StateValueIntegrityError("invalid change send claim");
  if (sent !== null && !("result" in sent) && sent.state !== "sending" && sent.state !== "idle") throw new StateValueIntegrityError("invalid change send marker");
  const inProgress = sent !== null && !("result" in sent) && sent.state === "sending"
   && studioChangeSendClaimLive(sent.expiresAtMs, (rt.clock ?? Date.now)(), rt.maxClockSkewMs) ? IN_PROGRESS : null;
  const history = inProgress !== null || (sent !== null && "result" in sent) ? null : await readStudioChangeSendHistory(tx, address, input.requestId);
  const acknowledgement = await readLossAcknowledgement(tx, address, input.requestId);
  if (acknowledgement !== null) {
   const indexed = (await readStudioChangeSendIndex(tx, address)).includes(input.requestId);
   if (sent === null || "result" in sent || sent.state !== "idle" || indexed || history?.kind !== "lost"
    || canonicalStateJson(acknowledgement.operationIds) !== canonicalStateJson(history.operationIds)) {
    throw new StateValueIntegrityError("change loss acknowledgement conflicts with request");
   }
  }
  return { sent, inProgress, history, acknowledgement };
 });
 const answerUnavailable = history?.kind === "lost";
 const canCloseLoss = answerUnavailable && acknowledgement === null && sent !== null && inProgress === null;
 const mayRecord = history?.kind === "lost" && sent !== null && !("result" in sent) && sent.state === "sending"
  && sent.expiresAtMs !== ENDED_SEND_LEASE && history.actionSucceeded;
 const lossWarning = canCloseLoss && mayRecord
  ? "The original worker may still hold the answer. Stopping prevents it from saving that answer. The request will not be sent again."
  : null;
 const qualifier = history?.kind !== "lost" ? "" : [
  history.provisional ? "includes a listed-rate estimate, not a final bill" : null,
  history.writtenOff ? "includes a write-off" : null,
 ].filter((part): part is string => part !== null).join("; ");
 const amount = history?.kind === "lost" ? ` The recorded amount is ${studioMoney(history.recordedMicros)}${qualifier ? ` (${qualifier})` : ""}.` : "";
 const readyLine = inProgress !== null ? IN_PROGRESS.line
  : sent !== null && "result" in sent ? "This request was sent."
   : history?.kind === "lost" && acknowledgement !== null ? `The response was not saved. You stopped waiting.${amount}`
    : history?.kind === "lost" && mayRecord ? `The provider response was not saved. The original worker may still finish.${amount}`
     : history?.kind === "lost" ? `The response was not saved and cannot be recovered.${amount}`
      : history?.kind === "answered" ? "The response was saved. Send to recover it without another provider call."
       : history?.kind === "reserved" ? "This request has an outstanding reservation."
        : history?.kind === "unresolved" ? "This request may have been sent. Check its status and cost."
         : history?.kind === "unanswerable" ? "This request may have been sent. It cannot be sent again."
          : "The request was not sent. You can send it again.";
 const provider = providerName(record.quote.provider);
 return {
  requestId: input.requestId, productionId: address.productionId, productionTitle: view.productionTitle,
  stageId: record.stageId, stageLabel: view.stage.label, target: record.request.target, text: record.request.text,
  quote: record.quote, expired, metaLine: `${view.stage.label.toLowerCase()} revision ${record.request.target.baseRevision}`,
  interpreterLine: `Hosted · ${provider} · ${record.quote.model}`, selectionLine: "Chosen as the cheapest eligible model",
  maximumLine: `At most ${studioMoney(record.quote.maximumMicros)}`, maximumAmount: studioMoney(record.quote.maximumMicros),
  providerLine: `On your ${provider} key`, capLine: `Under the change-interpretation cap of ${studioMoney(record.quote.capMicros)}`,
  requoteLine: record.supersedes === null ? null : "The price changed since the last quote.",
  expiredLine: expired ? CHANGE_REFUSALS.expired.message : null,
  stageLink: { text: `${view.stage.label} revision ${current?.revision ?? record.request.target.baseRevision}`, path: `/studio/${address.productionId}/${record.stageId}` },
  sent: sent !== null && "result" in sent ? sent.result : null,
  inProgress, answerUnavailable, canCloseLoss, lossWarning, readyLine,
 };
}

/** Submits a quoted request once and records its proposal together with its replay marker. */
export async function sendStudioChange(rt: StudioRuntime, address: StudioAddress, input: { readonly person: StudioPerson; readonly requestId: string; readonly authorize?: (tx: StateTransaction) => Promise<void> }): Promise<StudioChangeSendResult> {
 assertPerson(address, input.person);
 const workFence = await assertStudioWorkActive(rt.db, address);
 const record = await requireRequest(rt.db, address, input.requestId);
 const claim = await claimSend(rt, address, input.requestId, "send", workFence.epoch, input.authorize);
 if (claim.kind !== "claimed") return claim;
 try {
  if (claim.history.kind === "answered") return await recoverClaimedChange(rt, address, record, claim);
  if (claim.history.kind !== "unsent") return IN_PROGRESS;
  await stageFor(rt, address, input.person, record.stageId, record.request.target.artifactId);
  return await sendClaimedChange(rt, address, input, record, claim.claimId, claim.workEpoch);
 } finally {
  await releaseClaim(rt.db, address, input.requestId, claim.claimId, claim.workEpoch);
 }
}


/** Archive uses the same claim takeover as Send, but never starts an interpreter. */
export async function recoverStudioChangeSend(rt: StudioRuntime, address: StudioAddress, requestId: string, expectedEpoch?: string | null): Promise<"recorded" | "busy"> {
 try {
  const workFence = await assertStudioWorkActive(rt.db, address, expectedEpoch);
  const claim = await claimSend(rt, address, requestId, "recover", workFence.epoch);
  if (claim.kind !== "claimed") return claim.kind === "proposal" || claim.kind === "requoted" ? "recorded" : "busy";
  try {
   if (claim.history.kind !== "answered") return "busy";
   const record = await requireRequest(rt.db, address, requestId);
   const result = await recoverClaimedChange(rt, address, record, claim);
   return result.kind === "proposal" || result.kind === "requoted" ? "recorded" : "busy";
  } finally {
   await releaseClaim(rt.db, address, requestId, claim.claimId, claim.workEpoch);
  }
 } catch (error) {
  if (error instanceof StudioWorkStopped || (error instanceof StudioChangeRefused && error.code === "not_permitted")) return "busy";
  throw error;
 }
}

async function recoverClaimedChange(rt: StudioRuntime, address: StudioAddress, record: StudioChangeRequestRecord, claim: ClaimedSend): Promise<StudioChangeSendResult> {
 if (claim.history.kind !== "answered") throw new StateValueIntegrityError("change answer missing during recovery");
 const { answer, operationIds } = claim.history;
 const requestId = record.request.requestId;
 const target = await targetAt(rt.db, address, record.request.target.artifactId, record.request.target.baseRevision);
 const current = await currentOf(rt.db, address, target.artifactId);
 const context = answer.context;
 let proposal: StudioProposalRecord["proposal"];
 let validation: StudioProposalRecord["validation"];
 if (target.currentRevision !== target.baseRevision || target.baseDigest !== record.request.target.baseDigest || current === null || current.revision !== target.baseRevision) {
  const cause: ChangeRefusal = { code: "expired", detail: "the target moved after the quote" };
  proposal = unanswered(record.request, "expired", context.digest, cause);
  validation = { ok: false, refusal: cause };
 } else {
  const filled = fillProposal(studioChangeAnswerProposal(answer), { requestId, target: record.request.target, contextDigest: context.digest });
  if (filled === null) throw new StateValueIntegrityError("saved change answer is not a typed proposal");
  proposal = filled;
  const reads = await loadStudioChangeReads(rt.db, address);
  const scoped = await withInheritedRefusal(rt.db, address, target, proposal, current.content,
   validateProposal(proposal, target.scope, current.content, reads));
  validation = await validateShotDesignProposal(rt, address, target.scope, current.content, proposal, context.items, scoped);
 }
 return recordSentProposal(rt, address, record, claim.claimId, claim.workEpoch, target, { proposal, context, validation, operationIds });
}

async function sendClaimedChange(rt: StudioRuntime, address: StudioAddress, input: { readonly person: StudioPerson; readonly requestId: string; readonly authorize?: (tx: StateTransaction) => Promise<void> }, record: StudioChangeRequestRecord, claimId: string, workEpoch: string | null): Promise<StudioChangeSendResult> {
 const markerPath = sentPath(address, input.requestId);
 if (rt.interpreter === null) throw new StudioChangeRefused("no_interpreter", "No interpreter is available for this account yet.");
 const target = await targetAt(rt.db, address, record.request.target.artifactId, record.request.target.baseRevision);
 let proposal: StudioProposalRecord["proposal"];
 let context: StudioProposalRecord["context"];
 let validation: StudioProposalRecord["validation"];
 let operationIds: readonly string[] = [];
 if (target.currentRevision !== target.baseRevision || target.baseDigest !== record.request.target.baseDigest) {
  const cause: ChangeRefusal = { code: "expired", detail: "the target moved after the quote" };
  const digest = studioDigest({ requestId: input.requestId, expired: true });
  proposal = unanswered(record.request, "expired", digest, cause);
  context = { items: [], digest };
  validation = { ok: false, refusal: cause };
 } else {
  const assembled = await assembleContext(rt.db, address, target, rt.interpreter.contextLimitBytes, rt);
  await assertStudioWorkActive(rt.db, address, workEpoch);
  const interpreted = await interpretOnce(rt.interpreter, {
   address, stationId: record.stageId, person: input.person,
   request: record.request, context: assembled, ceilingMicros: record.quote.maximumMicros, sendClaimId: claimId, workEpoch,
   ...(input.authorize === undefined ? {} : { authorize: input.authorize }),
  }).catch((error: unknown) => {
   if (error instanceof StudioQuotedTargetMoved) return error;
   throw error;
  });
  if (interpreted instanceof StudioQuotedTargetMoved) {
   const cause: ChangeRefusal = { code: "expired", detail: "the target moved after the quote" };
   const digest = assembled.digest;
   return recordSentProposal(rt, address, record, claimId, workEpoch, target, {
    proposal: unanswered(record.request, "expired", digest, cause),
    context: { items: manifestOf(assembled), digest },
    validation: { ok: false, refusal: cause },
    operationIds: [],
   }, interpreted);
  }
  await assertStudioWorkActive(rt.db, address, workEpoch);
  const currentAfter = await currentOf(rt.db, address, target.artifactId);
  const moved = currentAfter === null || currentAfter.revision !== target.baseRevision;
  if (interpreted.kind === "held" && !moved) return presentHold(interpreted);
  if (moved) {
   const cause: ChangeRefusal = { code: "expired", detail: "the target moved after the quote" };
   const digest = assembled.digest;
   proposal = unanswered(record.request, "expired", digest, cause);
   context = { items: manifestOf(assembled), digest };
   validation = { ok: false, refusal: cause };
   operationIds = interpreted.kind === "over_quote" ? [] : interpreted.operationIds ?? [];
  } else if (interpreted.kind === "held") {
   return presentHold(interpreted);
  } else if (interpreted.kind === "over_quote") {
   const quoted = await quoteChange(rt, address, {
    person: input.person, stageId: record.stageId,
    artifactId: target.artifactId, baseRevision: target.baseRevision, text: record.request.text, supersedes: input.requestId
   }, { requestId: input.requestId, claimId, workEpoch }).catch((error: unknown) => {
    if (error instanceof StudioChangeRefused && error.code === "expired") return null;
    throw error;
   });
   if (quoted === null) {
    const cause: ChangeRefusal = { code: "expired", detail: "the target moved after the quote" };
    proposal = unanswered(record.request, "expired", assembled.digest, cause);
    context = { items: manifestOf(assembled), digest: assembled.digest };
    validation = { ok: false, refusal: cause };
   } else {
    if (quoted.kind === "held") return quoted;
    const result = { kind: "requoted" as const, requestId: quoted.requestId };
    return rt.db.transaction(async (tx) => {
     await assertStudioWorkActive(tx, address, workEpoch);
     const existing = await tx.get<StudioChangeSendMarker>(markerPath);
     if (existing !== null && "result" in existing) return existing.result;
     if (existing === null || existing.state !== "sending" || existing.claimId !== claimId) return IN_PROGRESS;
     const activeSends = await readStudioChangeSendIndex(tx, address);
     const nextSends = activeSends.filter((id) => id !== input.requestId);
     assertStateMutationBudget([{ format: STUDIO_CHANGE_REQUEST_SENT_FORMAT, result }, { format: STUDIO_CHANGE_SEND_INDEX_FORMAT, requestIds: nextSends }]);
     tx.set(markerPath, { format: STUDIO_CHANGE_REQUEST_SENT_FORMAT, result } satisfies StudioChangeSendMarker);
     writeStudioChangeSendIndex(tx, address, nextSends);
     return result;
    });
   }
  } else {
   operationIds = interpreted.operationIds;
   const filled = fillProposal(interpreted.proposal, { requestId: input.requestId, target: record.request.target, contextDigest: assembled.digest });
   const reads = await loadStudioChangeReads(rt.db, address);
   context = { items: manifestOf(assembled), digest: assembled.digest };
   if (filled === null) {
    const cause: ChangeRefusal = { code: "unsupported", detail: "the interpreter's answer is not a typed proposal" };
    proposal = unanswered(record.request, "refused", assembled.digest, cause);
    validation = { ok: false, refusal: cause };
   } else {
    proposal = filled;
    const scoped = await withInheritedRefusal(rt.db, address, target, proposal, currentAfter.content,
     validateProposal(proposal, target.scope, currentAfter.content, reads));
    validation = await validateShotDesignProposal(rt, address, target.scope, currentAfter.content, proposal, context.items, scoped);
   }
  }
 }
 return recordSentProposal(rt, address, record, claimId, workEpoch, target, { proposal, context, validation, operationIds });
}

async function recordSentProposal(rt: StudioRuntime, address: StudioAddress, record: StudioChangeRequestRecord, claimId: string, workEpoch: string | null,
 target: { readonly artifactId: string; readonly baseRevision: number; readonly baseDigest: string }, output: Pick<StudioProposalRecord, "proposal" | "context" | "validation" | "operationIds">,
 movedTargetError?: StudioQuotedTargetMoved): Promise<StudioChangeSendResult> {
 const { proposal, context, validation, operationIds } = output;
 const requestId = record.request.requestId;
 const markerPath = sentPath(address, requestId);
 const createdAt = new Date((rt.clock ?? Date.now)()).toISOString();
 return rt.db.transaction(async (tx) => {
  await assertStudioWorkActive(tx, address, workEpoch);
  const existing = await tx.get<StudioChangeSendMarker>(markerPath);
  if (existing !== null && "result" in existing) return existing.result;
  if (existing === null || existing.state !== "sending" || existing.claimId !== claimId) return IN_PROGRESS;
  const pointer = await tx.get<{ readonly revision: number; readonly digest: string }>(studioArtifactPointerPath(address.accountId, address.productionId, target.artifactId));
  if (movedTargetError !== undefined) {
   const now = (rt.clock ?? Date.now)();
   if (!Number.isSafeInteger(now) || !Number.isSafeInteger(existing.expiresAtMs) || existing.expiresAtMs <= now + rt.maxClockSkewMs) return IN_PROGRESS;
   if (pointer !== null && pointer.revision === target.baseRevision && pointer.digest === target.baseDigest) throw movedTargetError;
   if ((await readStudioChangeSendHistory(tx, address, requestId)).kind !== "unsent") throw movedTargetError;
  }
  let finalProposal = proposal;
  let finalValidation = validation;
  if (proposal.status !== "expired" && (pointer === null || pointer.revision !== target.baseRevision || pointer.digest !== target.baseDigest)) {
   const cause: ChangeRefusal = { code: "expired", detail: "the target moved after the quote" };
   finalProposal = unanswered(record.request, "expired", context.digest, cause);
   finalValidation = { ok: false, refusal: cause };
  }
  const result = { kind: "proposal" as const, proposalId: finalProposal.proposalId };
  const proposalPath = studioProposalPath(address.accountId, address.productionId, finalProposal.proposalId);
  const existingProposal = await tx.get<StudioProposalRecord>(proposalPath);
  const activeSends = await readStudioChangeSendIndex(tx, address);
  const nextSends = activeSends.filter((id) => id !== requestId);
  const proposalRecord: StudioProposalRecord = { format: STUDIO_PROPOSAL_FORMAT, request: record.request, proposal: finalProposal, context, validation: finalValidation, createdAt, operationIds };
  assertStateMutationBudget([proposalRecord, { format: STUDIO_CHANGE_REQUEST_SENT_FORMAT, result }, { format: STUDIO_CHANGE_SEND_INDEX_FORMAT, requestIds: nextSends }]);
  if (existingProposal === null) tx.create(proposalPath, proposalRecord as unknown as Json);
  tx.set(markerPath, { format: STUDIO_CHANGE_REQUEST_SENT_FORMAT, result } satisfies StudioChangeSendMarker);
  writeStudioChangeSendIndex(tx, address, nextSends);
  return result;
 });
}
