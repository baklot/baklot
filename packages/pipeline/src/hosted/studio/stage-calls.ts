import { randomBytes } from "node:crypto";
import { z } from "zod";
import { studioAgentExecutorChoiceSchema } from "../../../../core/src/studio/agent-executor.ts";
import { newStudioCallBudget, readStudioCallBudget, studioCallBudgetId, studioShotInstrumentStep } from "./call-budget.ts";
import type { StudioCallCeiling } from "./starts.ts";
import type { StudioPricedItem } from "./ceiling-types.ts";
import { creativeStationSchema, principalSchema, type ArtifactRef, type CreativeStation, type Principal } from "../../../../core/src/studio/common.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import { validateSeriesState } from "../../../../core/src/studio/documents/series-state.ts";
import { validateShotContract } from "../../../../core/src/studio/documents/shot-contract.ts";
import { validateStudioPointer, type StudioPointer } from "../../../../core/src/studio/revision.ts";
import type { StudioStageDefinition } from "../../../../core/src/studio/stage.ts";
import { validateStageCall, type StageBinding, type StageCall } from "../../../../core/src/studio/stage-call.ts";
import { validateStageNote, validateStageNoteAnswer, validateStageNoteWithdrawal, type StageNote, type StageNoteAnchor, type StageNoteAnswer, type StageNoteWithdrawal } from "../../../../core/src/studio/stage-note.ts";
import { hostedActionPath, hostedProductionPath, StateConflict, type Action, type Json, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { hostedOperationPath, type ProviderOperation } from "../operation-state.ts";
import { hostedActionId } from "../controller.ts";
import type { WorkflowBinding, WorkflowEvidence } from "../workflow-graph.ts";
import { assertStateMutationBudget, bufferedTransaction, loadJsonValue, verifyPublishedJsonValue, StateValueIntegrityError } from "../state-values.ts";
import { isStudioMediaAnchor, studioAnchorShot, StudioAnchorRefused, validateStudioAnchor, type StudioAnchorTargets } from "./anchors.ts";
import { assertStudioAccessCurrent, type StudioAccess } from "./access.ts";
import { readStudioArtifact, studioArtifactFence, StudioArtifactRefused } from "./artifact-store.ts";
import { productionMedium, readStudioCommission } from "./commission-store.ts";
import { prepareStudioListeningAcceptance } from "./audio/acceptance-order.ts";
import { prepareStudioDecisionConsent, studioConsentStageHeldLine, StudioConsentFenceMoved, StudioConsentHeld, withStudioConsentClearance, writeStudioDecision, type StudioDecisionSubject } from "./audio/consent-fence.ts";
import { studioAudioPlanSources } from "./audio/plan-provenance.ts";
import { studioArtifactPointerPath, studioDigest, studioProductionScope, type StudioArtifactSnapshot, type StudioAssertionVerifier, type StudioBindingState, type StudioCheckRead, type StudioGateActionPayload, type StudioPerson, type StudioRuntime } from "./contract.ts";
import { iso, nowOf, readStudioHead, type StudioAddress, type StudioReader } from "./controller-core.ts";
import { evaluateProspectiveShotSource, loadStudioBindingState, readStudioProductionView, type StudioProductionView } from "./controller.ts";
import { studioEvidenceNodes } from "./graph.ts";
import { bindStudioJoinBindingDigest, studioJoinReelMarker, studioJoinReviewMarkers } from "./joins/gate-actions.ts";
import { stageCallState } from "./stage-call-state.ts";
import { studioTransitionsRole } from "./joins/applicability.ts";
import { prepareStudioStudyRequest, readStudioStudyRequest, STUDIO_STUDY_REQUEST_FORMAT, studioStudyForCall, studioStudyRequestPath, type PreparedStudioStudyRequest, type StudioStudyRequest } from "./study-request.ts";
import { STUDIO_INSTRUMENTS, studioCheckOnStage, studioInstrumentOnStage } from "./instruments/index.ts";
import { studioInstrumentCheckSchema } from "./production-checks.ts";
import { isImportedState } from "./imported-kind.ts";
import { isStudioState, STUDIO_STAGE_CALL_HEAD_FORMAT, STUDIO_STAGE_NOTE_HEAD_FORMAT } from "./kind.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { STUDIO_SHOWN_DOCUMENTS } from "./shown-documents.ts";
import { readStudioPlacement } from "./projects.ts";
import { isStudioProductionArchived } from "./production-listing.ts";
import { prepareStudioActJournal, type StudioActToken } from "./act-journal-store.ts";
import { assertStudioWorkActive, readStudioReviewedRelease, studioResumeShotAcceptanceMatches, StudioWorkStopped, type StudioResumeShotAcceptance } from "./resume-hold.ts";
import { readAgentWork, readStageAgentState } from "./agent-records.ts";
import { readAgentExecutor, type AgentExecutorChoice } from "./agent-executor.ts";
import { readStudioActJournal } from "./act-journal-store.ts";
import { readStudioShotAcceptance, studioShotAcceptanceDigest, studioShotAcceptancePath, studioShotAcceptedStudySubset, studioShotAcceptedWorkIdentity, type StudioGateInstrumentSlot, type StudioShotAcceptance } from "./shot-acceptance.ts";
import { loadStudioCheckCalls, studioAuthorityDecides, studioCheckArming, studioCheckStanding, studioInstrumentCost, studioJudgeMatches, studioSubjectMedia } from "./control-standing.ts";
import type { StudioAct } from "./act.ts";
import type { StudioReplayScope } from "./after-act.ts";
import { StudioProductionWaiting } from "./held-gates.ts";
import { readStudioReviewSource, studioReviewMediaFrom, studioViewingDigests } from "./review-media.ts";
import { loadStudioReviewState, readStudioReviewChallenge, studioReviewSequence, type PreparedStudioDecision, type StudioDecisionWritePreparation } from "./review.ts";
import { HUMAN_CURRENCY_KEYS } from "./human-currency.ts";
import { readStudioLayerArtifact, studioLayerArtifactIndexPath } from "./scope-store.ts";
import { readCurrentStudioSharedFreeze } from "./shared-freeze.ts";
import { effectiveStageDefinition, loadStudioStageRegistry, studioEvidenceStation, type StudioStageScope } from "./stage-registry.ts";
import type { StudioEscalationChoice, StudioLineLink } from "./stage-view.ts";
import type { StudioReads } from "./views.ts";

export type StageId = CreativeStation;
export type StudioStageBinding = StageBinding;

/** The existing review decision projected onto a stage call. */
export interface StudioDecisionCall {
 readonly outcome: "accepted" | "sent_back";
 readonly by: string;
 readonly at: string;
}

export interface StudioStageDecisionHandler {
 readonly id: "greenlight" | "screening" | "still" | "escalation" | "cut-lock" | "release";
 view(rt: StudioRuntime, address: StudioAddress, person: StudioPerson, reads: StudioReads): Promise<{ readonly ready: boolean; readonly why: string | null; readonly viewDigest: string; readonly current: StudioDecisionCall | null; readonly invite?: StudioLineLink | null; readonly heading?: string | null; readonly note?: string | null; readonly choices?: readonly StudioEscalationChoice[] | null }>;
 prepare(rt: StudioRuntime, address: StudioAddress, input: { person: StudioPerson; viewDigest: string; call: "accept" | "send_back"; reason: string | null; choice?: string | null; candidateBinding?: { readonly stageId: CreativeStation; readonly candidateId: string; readonly viewDigest: string } }): Promise<PreparedStudioDecision>;
 /** The call a prepared challenge was made for, or null when the challenge is unknown, expired or consumed. Reads only. */
 prepared(rt: StudioRuntime, address: StudioAddress, challengeId: string): Promise<{ readonly call: "accept" | "send_back" } | null>;
 record(rt: StudioRuntime, address: StudioAddress, input: { person: StudioPerson; challengeId: string; response: Json }, options: { verifier: StudioAssertionVerifier; prepareWrites?: StudioDecisionWritePreparation }): Promise<{ readonly decisionIds: readonly string[] }>;
}

export type StudioStageCallRefusalCode = "not_found" | "view_changed" | "notes_open" | "note_required" | "not_waiting" | "not_ready" | "passkey_required" | "invalid_body" | "not_author" | "not_open" | "not_a_decision" | "not_eligible" | "challenge_expired" | "choice_unavailable" | "model_not_eligible" | "price_changed" | "price_unconfirmed" | `join_needs_repair:${string}`;
export class StudioStageCallRefused extends Error {
 constructor(readonly code: StudioStageCallRefusalCode, message: string, readonly line?: string) { super(message); this.name = "StudioStageCallRefused"; }
}
function refuse(code: StudioStageCallRefusalCode, message: string): never { throw new StudioStageCallRefused(code, message); }
/** Read the release freeze inside the caller's existing transaction. */
export async function assertTransitionsRevisionAllowed(reader: StudioReader, db: StateDatabase, address: StudioAddress): Promise<void> {
 const transactionDb: StateDatabase = {
  get: reader.get.bind(reader), listActions: db.listActions.bind(db),
  transaction: async (body) => body(reader as StateTransaction),
 };
 if (await readCurrentStudioSharedFreeze(transactionDb, address) !== null) refuse("not_eligible", "A released production keeps its existing Transitions.");
}

function settledValue<T>(result: PromiseSettledResult<T>): T {
 if (result.status === "rejected") throw result.reason;
 return result.value;
}

export interface StudioStageCallsHead {
 readonly format: typeof STUDIO_STAGE_CALL_HEAD_FORMAT;
 readonly productionId: string;
 readonly stageId: StageId;
 readonly callIds: readonly string[];
}
export interface StudioStageNotesHead {
 readonly format: typeof STUDIO_STAGE_NOTE_HEAD_FORMAT;
 readonly productionId: string;
 readonly stageId: StageId;
 readonly notes: readonly { readonly id: string; readonly answer: boolean; readonly withdrawal: boolean }[];
}
export interface StudioStageNoteRecord {
 readonly note: StageNote;
 readonly answer: StageNoteAnswer | null;
 readonly withdrawal: StageNoteWithdrawal | null;
}
export type StudioNoteSend =
 | { readonly kind: "stage_call"; readonly callId: string; readonly noteIds: readonly string[]; readonly at: string }
 | { readonly kind: "decision"; readonly decisionId: string; readonly at: string; readonly shotId?: string | null; readonly candidateId?: string | null };
export type StudioNoteState = StudioStageNoteRecord & { readonly state: "open" | "sent" | "answered" | "withdrawn" };

/** Source pointers read around a binding projection and rechecked in the write transaction. */
export interface StudioStageSourceFence {
 readonly artifacts: string;
 readonly production: string;
 readonly controller: string;
 readonly reviewSequence: number | null;
 readonly series: { readonly id: string; readonly index: string } | null;
}
export interface StudioStageCallFence {
 readonly bindingDigest: string;
 readonly callsHead: string;
 readonly notesHead: string;
 readonly source: StudioStageSourceFence;
}
export interface StudioStagePinsFence {
 readonly stageId: StageId;
 readonly notesHead: string;
 readonly callsHead: string;
 readonly review: number | null;
}
export interface StudioStageReviewMediaFence {
 readonly stageId: StageId;
 readonly current: number;
 readonly copies: readonly {
  readonly version: number;
  readonly recordId: string;
  readonly viewingDigests: readonly string[];
 }[];
}
/** Built by stage-view.ts from the stage view it just computed, and handed to a call by the front door. */
export interface StudioStageCallView {
 readonly stageId: StageId;
 readonly decisionStage: boolean;
 readonly waiting: boolean;
 /** The accepted Sound edit can be sent back for a new sound-only revision. */
 readonly reopenable?: boolean;
 readonly version: number | null;
 readonly binding: StudioStageBinding;
 readonly viewDigest: string;
 /** The digest of the starts lines the stage shows (what the call starts and the most it can cost), when it shows any. It is part of `viewDigest`. */
 readonly startsDigest?: string;
 /** The amounts the two calls' starts lines print, in microdollars, or null where no amount is printed. The call records the one it makes as its confirmed price. */
 readonly startsCeilings?: { readonly accept: StudioCallCeiling; readonly sendBack: StudioCallCeiling };
 /** Whether each call would queue paid work, including work whose price is withheld. */
 readonly startsPaidWork?: { readonly accept: boolean; readonly sendBack: boolean };
 /** Whether each call would queue media: work that needs the confirmed price it shows. Analysis work is not in it. */
 readonly startsMediaWork?: { readonly accept: boolean; readonly sendBack: boolean };
 /** The decision handler's own digest as this view was read, when the stage has one. The view digest covers it. */
 readonly decisionViewDigest?: string | null;
 readonly notReadyLine?: string;
 /** The media can be watched and sent back before its checks are ready to bind an acceptance. */
 readonly acceptNotReadyLine?: string;
 readonly joinRepair?: { readonly joinId: string; readonly words: string };
 readonly pins?: StudioStagePinsFence;
 readonly reviewMedia?: StudioStageReviewMediaFence;
 /** The player whose exact fence a fresh call must carry (a measured join at stake and no accept current). The server sets it; an absent fence then refuses. */
 readonly playerRequired?: StageId;
 readonly fence: StudioStageCallFence;
 /** True for a stage of an imported production (imported.ts): a plain call, never a decision, and it starts nothing. */
 readonly imported?: true;
}

/** Translate the shared fence's two outcomes at the decision boundary. */
export function studioDecisionConsentError(error: unknown): never {
 if (error instanceof StudioConsentHeld) throw new StudioStageCallRefused("not_ready", studioConsentStageHeldLine(error.reason), studioConsentStageHeldLine(error.reason));
 if (error instanceof StudioConsentFenceMoved) throw new StudioStageCallRefused("view_changed", "The stage changed while it was being read.");
 throw error;
}

/** Read the exact source of a copy, rather than reconstructing it from the current stage binding. */
export async function studioDecisionReviewSource(rt: StudioRuntime, address: StudioAddress, stageId: StageId, version: number, expectedId?: string): Promise<StudioDecisionSubject["reviewSource"]> {
 const copy = await studioReviewMediaFrom(rt.db, address, stageId, version);
 if (!copy) {
  if (expectedId !== undefined) throw new StudioStageCallRefused("view_changed", "The review copy changed while it was being read.");
  return null;
 }
 if (expectedId !== undefined && copy.record.id !== expectedId) throw new StudioStageCallRefused("view_changed", "The review copy changed while it was being read.");
 if (!rt.media) throw new StudioStageCallRefused("not_ready", "The review copy is unavailable.");
 return readStudioReviewSource({ db: rt.db, media: rt.media }, address, copy.record);
}

/** The bound primary and the source of the current review copy, never the stage's historical takes. */
export async function studioStageDecisionSubject(rt: StudioRuntime, address: StudioAddress, view: Pick<StudioStageCallView, "stageId" | "binding" | "reviewMedia">): Promise<StudioDecisionSubject> {
 const commission = await readStudioCommission(rt.db, address);
 if (commission?.medium !== "audio") return { refs: [] };
 const definition = effectiveStageDefinition(loadStudioStageRegistry(), view.stageId, { medium: "audio", form: commission.form, story: commission.story }).definition;
 const primary = view.binding.artifacts.find((ref) => ref.artifactId === definition.artifacts.primary);
 const media = view.reviewMedia;
 const current = media?.copies.find((copy) => copy.version === media.current);
 if (media && !current) throw new StudioStageCallRefused("view_changed", "The review copy changed while it was being read.");
 const reviewSource = media && current ? await studioDecisionReviewSource(rt, address, media.stageId, media.current, current.recordId) : null;
 if (primary === undefined) return { refs: [], reviewSource };
 const sources = await audioDecisionSources(rt, address, view.binding, primary);
 return sources === null ? { refs: [primary], reviewSource } : { refs: [], sources, reviewSource };
}

/** The rows and copy chain belong to the binding that produced the view, not a later binding. */
async function audioDecisionSources(rt: StudioRuntime, address: StudioAddress, binding: StudioStageBinding, primary: ArtifactRef): Promise<NonNullable<StudioDecisionSubject["sources"]> | null> {
 const captured = stageBindingStates.get(binding);
 const own = captured !== undefined && captured.db === rt.db && captured.accountId === address.accountId && captured.productionId === address.productionId ? captured : null;
 const existing = own?.sources.get(primary.artifactId);
 if (existing !== undefined) return existing;
 const read = async () => {
  const state = own?.state ?? await loadStudioBindingState(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE());
  const rows = state.layers?.sources.get(primary.artifactId);
  if (rows === undefined || rows.length === 0) return null;
  return (await studioAudioPlanSources(rt.db, address, state, [primary]))[0]!.sources;
 };
 const pending = read();
 own?.sources.set(primary.artifactId, pending);
 return pending;
}

/** Include the bound audio primary's source identities in the token the owner receives. */
export async function studioStageAudioSourcesDigest(rt: StudioRuntime, address: StudioAddress, binding: StudioStageBinding, primaryId: string | null): Promise<string | null> {
 const primary = binding.artifacts.find((ref) => ref.artifactId === primaryId);
 if (primary === undefined) return null;
 const sources = await audioDecisionSources(rt, address, binding, primary);
 return sources === null ? null : studioDigest(sources);
}
export interface StudioStageBindingRead { readonly binding: StudioStageBinding; readonly source: StudioStageSourceFence }

/** One fenced source shared by the stage bindings of a production. */
export interface StudioStageBindingSource {
 readonly source: StudioStageSourceFence;
 readonly snapshots: readonly StudioArtifactSnapshot[];
 productionView(): Promise<StudioProductionView>;
}
interface BindingSourceState {
 readonly db: StateDatabase;
 readonly accountId: string;
 readonly productionId: string;
 readonly actions: Map<string, Promise<Action | null>>;
 readonly prospective?: { readonly state: StudioBindingState; readonly production: Production; readonly stateDigest: string; readonly productionDigest: string; readonly snapshotsDigest: string; readonly sourceDigest: string };
}
const bindingSources = new WeakMap<StudioStageBindingSource, BindingSourceState>();
const stageBindingStates = new WeakMap<StudioStageBinding, { readonly db: StateDatabase; readonly accountId: string; readonly productionId: string; readonly state: StudioBindingState; readonly bindingDigest: string; readonly prospective?: true; readonly sources: Map<string, Promise<NonNullable<StudioDecisionSubject["sources"]> | null>> }>();
function prospectiveStateDigest(state: StudioBindingState): string {
 const { artifacts, shotContracts, qualified, series, layers, ...rest } = state;
 return studioDigest({ ...rest, artifacts: [...artifacts], shotContracts: [...shotContracts],
  ...(qualified === undefined ? {} : { qualified: [...qualified].map(([key, values]) => [key, [...values]]) }),
  ...(series === undefined ? {} : { series: series === null ? null : { ...series, artifacts: [...series.artifacts] } }),
  ...(layers === undefined ? {} : { layers: { ...layers, sources: [...layers.sources] } }),
 });
}
function prospectiveViewDigest(view: StudioProductionView): string {
 const { state, evaluation, checkCalls, ...rest } = view;
 const projected = evaluation === null ? null : {
  ...evaluation, qualified: [...evaluation.qualified].map(([key, values]) => [key, [...values]]),
 };
 return studioDigest({ ...rest, state: prospectiveStateDigest(state), evaluation: projected, checkCalls: [...checkCalls] });
}


function bindingSourceState(db: StateDatabase, address: StudioAddress, loaded: StudioStageBindingSource): BindingSourceState {
 const state = bindingSources.get(loaded);
 if (state === undefined || state.db !== db || state.accountId !== address.accountId || state.productionId !== address.productionId) {
  throw new StateValueIntegrityError("stage binding source belongs to another database or production");
 }
 if (state.prospective !== undefined && (prospectiveStateDigest(state.prospective.state) !== state.prospective.stateDigest
  || studioDigest(state.prospective.production) !== state.prospective.productionDigest
  || studioDigest(loaded.source) !== state.prospective.sourceDigest
  || studioDigest(loaded.snapshots) !== state.prospective.snapshotsDigest)) throw new StateValueIntegrityError("prospective stage source was changed");
 return state;
}

/** Internal evaluator capability: only the factory can register its state. */
export function prospectiveShotSourceInput(db: StateDatabase, address: StudioAddress, loaded: StudioStageBindingSource): { readonly state: StudioBindingState; readonly production: Production } {
 const source = bindingSourceState(db, address, loaded);
 if (source.prospective === undefined) throw new StateValueIntegrityError("the source is not a prospective shot candidate");
 return { state: source.prospective.state, production: source.prospective.production };
}

function validStage(stageId: StageId): void {
 if (!creativeStationSchema.safeParse(stageId).success) refuse("not_found", "stage not found");
}
function validRecord(id: string, prefix: "call" | "note"): void {
 if (!new RegExp(`^${prefix}_[A-Za-z0-9_-]{1,123}$`).test(id)) refuse("not_found", "record not found");
}
export function studioStageCallsHeadPath(address: StudioAddress, stageId: StageId): string {
 validStage(stageId); return `${hostedProductionPath(address.accountId, address.productionId)}/stageCalls/${stageId}`;
}
export function studioStageCallPath(address: StudioAddress, stageId: StageId, callId: string): string {
 validRecord(callId, "call"); return `${studioStageCallsHeadPath(address, stageId)}/records/${callId}`;
}
export function studioStageNotesHeadPath(address: StudioAddress, stageId: StageId): string {
 validStage(stageId); return `${hostedProductionPath(address.accountId, address.productionId)}/stageNotes/${stageId}`;
}
export function studioStageNotePath(address: StudioAddress, stageId: StageId, noteId: string): string {
 validRecord(noteId, "note"); return `${studioStageNotesHeadPath(address, stageId)}/records/${noteId}`;
}
export function studioStageNoteAnswerPath(address: StudioAddress, stageId: StageId, noteId: string): string {
 return `${studioStageNotePath(address, stageId, noteId)}/answer/current`;
}
export function studioStageNoteWithdrawalPath(address: StudioAddress, stageId: StageId, noteId: string): string {
 return `${studioStageNotePath(address, stageId, noteId)}/withdrawal/current`;
}

export async function readStageCallsHead(reader: StudioReader, address: StudioAddress, stageId: StageId): Promise<StudioStageCallsHead | null> {
 const head = await reader.get<StudioStageCallsHead>(studioStageCallsHeadPath(address, stageId));
 if (head === null) return null;
 if (head.format !== STUDIO_STAGE_CALL_HEAD_FORMAT || head.productionId !== address.productionId || head.stageId !== stageId || !Array.isArray(head.callIds) || head.callIds.some((id) => typeof id !== "string" || !/^call_[A-Za-z0-9_-]{1,123}$/.test(id)) || new Set(head.callIds).size !== head.callIds.length) throw new StateValueIntegrityError("invalid stage calls head");
 return head;
}
export async function readStageNotesHead(reader: StudioReader, address: StudioAddress, stageId: StageId): Promise<StudioStageNotesHead | null> {
 const head = await reader.get<StudioStageNotesHead>(studioStageNotesHeadPath(address, stageId));
 if (head === null) return null;
 if (head.format !== STUDIO_STAGE_NOTE_HEAD_FORMAT || head.productionId !== address.productionId || head.stageId !== stageId || !Array.isArray(head.notes) || head.notes.some((item) => !item || typeof item.id !== "string" || !/^note_[A-Za-z0-9_-]{1,123}$/.test(item.id) || typeof item.answer !== "boolean" || typeof item.withdrawal !== "boolean") || new Set(head.notes.map((item) => item.id)).size !== head.notes.length) throw new StateValueIntegrityError("invalid stage notes head");
 return head;
}
export async function readStageCalls(reader: StudioReader, address: StudioAddress, stageId: StageId, head?: StudioStageCallsHead | null): Promise<readonly StageCall[]> {
 const index = head === undefined ? await readStageCallsHead(reader, address, stageId) : head;
 const ids = index?.callIds ?? [];
 const values = await Promise.allSettled(ids.map((id) =>
  Promise.resolve().then(() => reader.get<unknown>(studioStageCallPath(address, stageId, id))),
 ));
 return ids.map((id, position) => {
  const checked = validateStageCall(settledValue(values[position]!));
  if (!checked.valid || checked.value.id !== id || checked.value.stageId !== stageId || checked.value.productionId !== address.productionId || checked.value.binding.digest !== studioDigest({ artifacts: checked.value.binding.artifacts, evidence: checked.value.binding.evidence })) throw new StateValueIntegrityError(`stage call ${id} is missing or invalid`);
  return checked.value;
 });
}
export async function readStageNotes(reader: StudioReader, address: StudioAddress, stageId: StageId, head?: StudioStageNotesHead | null): Promise<readonly StudioStageNoteRecord[]> {
 const index = head === undefined ? await readStageNotesHead(reader, address, stageId) : head;
 const records = await Promise.allSettled((index?.notes ?? []).map(async (entry): Promise<StudioStageNoteRecord> => {
  const [rawResult, answerResult, withdrawalResult] = await Promise.allSettled([
   Promise.resolve().then(() => reader.get<unknown>(studioStageNotePath(address, stageId, entry.id))),
   Promise.resolve().then(() => entry.answer ? reader.get<unknown>(studioStageNoteAnswerPath(address, stageId, entry.id)) : null),
   Promise.resolve().then(() => entry.withdrawal ? reader.get<unknown>(studioStageNoteWithdrawalPath(address, stageId, entry.id)) : null),
  ] as const);
  const checked = validateStageNote(settledValue(rawResult));
  if (!checked.valid || checked.value.id !== entry.id || checked.value.stageId !== stageId || checked.value.productionId !== address.productionId) throw new StateValueIntegrityError(`stage note ${entry.id} is missing or invalid`);
  let answer: StageNoteAnswer | null = null;
  let withdrawal: StageNoteWithdrawal | null = null;
  if (entry.answer) {
   const parsed = validateStageNoteAnswer(settledValue(answerResult));
   if (!parsed.valid) throw new StateValueIntegrityError(`stage note ${entry.id} answer is missing or invalid`);
   answer = parsed.value;
  }
  if (entry.withdrawal) {
   const parsed = validateStageNoteWithdrawal(settledValue(withdrawalResult));
   if (!parsed.valid || parsed.value.by.accountId !== checked.value.author.accountId) throw new StateValueIntegrityError(`stage note ${entry.id} withdrawal is missing or invalid`);
   withdrawal = parsed.value;
  }
  return { note: checked.value, answer, withdrawal };
 }));
 return records.map((result) => settledValue(result));
}

/** Later records derive state; neither a send nor a withdrawal edits the note. */
export function noteStates(records: readonly StudioStageNoteRecord[], sends: readonly StudioNoteSend[]): readonly StudioNoteState[] {
 return records.map((record): StudioNoteState => {
  if (record.withdrawal !== null) return { ...record, state: "withdrawn" };
  if (record.answer !== null) return { ...record, state: "answered" };
  const sent = sends.some((send) => {
   if (send.kind === "stage_call") return send.noteIds.includes(record.note.id);
   if ((record.note.target?.candidateId ?? null) !== (send.candidateId ?? null)) return false;
   if (Date.parse(send.at) <= Date.parse(record.note.createdAt)) return false;
   return send.shotId == null || (record.note.anchor !== null && studioAnchorShot(record.note.anchor) === send.shotId);
  });
  return { ...record, state: sent ? "sent" : "open" };
 });
}
/** Reads ordinary send-back calls and, on decision stages, reject decisions from the existing review store. */
export async function readStageNoteSends(reader: StudioReader, address: StudioAddress, stageId: StageId, calls?: readonly StageCall[], scope?: StudioStageScope): Promise<readonly StudioNoteSend[]> {
 const sends: StudioNoteSend[] = (calls ?? await readStageCalls(reader, address, stageId)).filter((call) => call.call === "send_back").map((call) => ({ kind: "stage_call", callId: call.id, noteIds: call.noteIds, at: call.createdAt }));
 const commission = scope === undefined ? await readStudioCommission(reader, address) : null;
 const actualScope = scope ?? { medium: commission?.medium ?? await productionMedium(reader, address), form: commission?.form ?? null, story: commission?.story ?? null };
 const stage = effectiveStageDefinition(loadStudioStageRegistry(), stageId, actualScope).definition;
 if (stage.decision !== null) {
  const review = await loadStudioReviewState(reader, address);
  const decisions = review.versions.flatMap((record) => record.decisions
   .filter((decision) => decision.stage === stage.decision!.humanStage && decision.decision === "reject")
   .map((decision) => ({ decision, shotId: record.version.round !== undefined && decision.subject.kind === "shot" ? decision.subject.shotId : null })));
  for (const { decision, shotId, candidateId } of await Promise.all(decisions.map(async ({ decision, shotId }) => {
   const challenge = await readStudioReviewChallenge(reader, address, decision.challengeId);
   return { decision, shotId, candidateId: challenge?.candidateBinding?.candidateId ?? null };
  }))) {
   sends.push({ kind: "decision", decisionId: decision.id, at: decision.createdAt, ...(candidateId === null ? {} : { candidateId }), ...(shotId === null ? {} : { shotId }) });
  }
 }
 return sends;
}
/** Notes to put into a send-back reason, in creation order. Supply a binding digest for an ordinary version. */
export function openNoteBodies(states: readonly StudioNoteState[], bindingDigest?: string): readonly string[] {
 return states.filter((item) => item.state === "open" && (bindingDigest === undefined || item.note.madeOn.bindingDigest === bindingDigest)).map((item) => item.note.body);
}
/** Call before a decision handler's prepare and again immediately before its record, as well as before an ordinary acceptance. */
export function assertStageNotesCanAccept(states: readonly StudioNoteState[]): void {
 if (states.some((item) => item.state === "open" || item.state === "sent")) refuse("notes_open", "Each open note needs an answer, or withdraw it, before you accept.");
}
/** A send back requires at least one open note on the current binding, or on the stage for a decision. */
export function assertStageNotesCanSendBack(states: readonly StudioNoteState[], bindingDigest?: string): readonly string[] {
 const ids = states.filter((item) => item.state === "open" && (bindingDigest === undefined || item.note.madeOn.bindingDigest === bindingDigest)).map((item) => item.note.id);
 if (ids.length === 0) refuse("note_required", "Add a note first: say what should change.");
 return ids;
}
export { stageCallState };
export function stageViewDigest(parts: { readonly binding: StudioStageBinding; readonly status: { readonly stamp: string; readonly word: string }; readonly notes: readonly StudioNoteState[]; readonly current: StageCall | StudioDecisionCall | null; readonly decisionViewDigest: string | null; readonly player?: string | null; readonly starts?: string | null; readonly audioSources?: string | null }): string {
 const openNoteIds = parts.notes.filter((item) => item.state === "open" || item.state === "sent").map((item) => item.note.id).sort();
 return studioDigest({
  bindingDigest: parts.binding.digest, status: { stamp: parts.status.stamp, word: parts.status.word }, openNoteIds, currentCall: parts.current, decisionViewDigest: parts.decisionViewDigest,
  ...(parts.audioSources == null ? {} : { audioSources: parts.audioSources }),
  ...(parts.player == null ? {} : { player: parts.player }),
  // What the call starts and the most it can cost is part of what the person decides on: a changed price is a changed view.
  ...(parts.starts == null ? {} : { starts: parts.starts })
 });
}
export function stageCallFence(binding: StudioStageBinding, calls: StudioStageCallsHead | null, notes: StudioStageNotesHead | null, source: StudioStageSourceFence): StudioStageCallFence {
 return { bindingDigest: binding.digest, callsHead: studioDigest(calls), notesHead: studioDigest(notes), source };
}

/** The stored inputs that determine the pins shown from another stage. */
export async function readStagePinsFence(reader: StudioReader, address: StudioAddress, stageId: StageId): Promise<StudioStagePinsFence> {
 validStage(stageId);
 const decides = loadStudioStageRegistry().byId[stageId].decision !== null;
 const [notes, calls, review] = await Promise.all([
  readStageNotesHead(reader, address, stageId), readStageCallsHead(reader, address, stageId),
  decides ? studioReviewSequence(reader, address) : Promise.resolve(null),
 ]);
 return { stageId, notesHead: studioDigest(notes), callsHead: studioDigest(calls), review };
}

/** Read before and after the view projection; changed pointers mean the view must be rebuilt. */
export async function readStageSourceFence(reader: StudioReader, address: StudioAddress, seriesId: string | null = null): Promise<StudioStageSourceFence> {
 const [productionResult, controllerResult, seriesResult, artifactsResult, reviewResult] = await Promise.allSettled([
  Promise.resolve().then(() => reader.get<Production>(hostedProductionPath(address.accountId, address.productionId))),
  Promise.resolve().then(() => readStudioHead(reader, address)),
  Promise.resolve().then(() => seriesId === null ? null : reader.get<unknown>(studioLayerArtifactIndexPath(address.accountId, { kind: "project", projectId: seriesId }, "series-state"))),
  Promise.resolve().then(() => studioArtifactFence(reader, address)),
  Promise.resolve().then(() => studioReviewSequence(reader, address)),
 ] as const);
 const production = settledValue(productionResult);
 // An import has no controller, artifacts or reviews. Its record is the source: a re-import changes its digest.
 if (production !== null && isImportedState(production.state)) return { artifacts: studioDigest(null), production: studioDigest(production), controller: studioDigest(null), reviewSequence: null, series: null };
 if (production === null || !isStudioState(production.state)) refuse("not_found", "studio production not found");
 const controller = settledValue(controllerResult);
 const seriesIndex = settledValue(seriesResult);
 const artifacts = settledValue(artifactsResult);
 const productionDigest = studioDigest(production);
 const controllerDigest = studioDigest(controller);
 const reviewSequence = settledValue(reviewResult);
 return { artifacts, production: productionDigest, controller: controllerDigest, reviewSequence, series: seriesId === null ? null : { id: seriesId, index: studioDigest(seriesIndex) } };
}
function matchesPattern(id: string, pattern: string): boolean {
 const actual = id.split("/"); const expected = pattern.split("/");
 return actual.length === expected.length && expected.every((part, index) => part === "*" || part === actual[index]);
}
function matchesUnit(id: string, template: string): boolean {
 const expression = template.split(/(\{[^}]+\})/).map((part) => /^\{[^}]+\}$/.test(part) ? "[^/]+" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("");
 return new RegExp(`^${expression}$`).test(id);
}
function sameBinding(a: WorkflowBinding, b: WorkflowBinding): boolean {
 const keys: readonly (keyof WorkflowBinding)[] = ["artifactDigest", "inputDigest", "rubricDigest", "configDigest", "controlDigest", "implementationDigest"];
 return keys.every((key) => a[key] === b[key]);
}
/** One stage's binding: its artifact refs and evidence, sorted and unique by id, with their digest. */
export function studioStageBindingOf(artifacts: readonly ArtifactRef[], evidence: readonly { readonly id: string; readonly inputDigest: string }[]): StudioStageBinding {
 const refs = [...artifacts].sort((a, b) => a.artifactId < b.artifactId ? -1 : a.artifactId > b.artifactId ? 1 : 0);
 const items = [...evidence].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
 if (new Set(refs.map((item) => item.artifactId)).size !== refs.length || new Set(items.map((item) => item.id)).size !== items.length) throw new StateValueIntegrityError("duplicate stage binding id");
 return { artifacts: refs, evidence: items, digest: studioDigest({ artifacts: refs, evidence: items }) };
}
/** Loads one production view and shares its artifact snapshots and gate outcomes. */
export async function loadStageBindingSource(db: StateDatabase, address: StudioAddress, release: StudioGateRelease = STUDIO_GATE_RELEASE()): Promise<StudioStageBindingSource> {
 const before = await readStageSourceFence(db, address);
 const placement = await readStudioPlacement(db, address);
 let seriesId = placement?.seriesId ?? null;
 if (placement === null) {
  // The artifact reader refuses a stored series-state its schema no longer accepts. For a stage binding that is the production's integrity error, as is a document that fails the check below.
  const series = await readStudioArtifact(db, { ...address, artifactId: "series-state" }).catch((error: unknown) => {
   throw error instanceof StudioArtifactRefused ? new StateValueIntegrityError("invalid production series-state") : error;
  });
  if (series?.content !== null && series?.content !== undefined) {
   const checked = validateSeriesState(series.content);
   if (!checked.valid) throw new StateValueIntegrityError("invalid production series-state");
   if (checked.value.scope === "episode") seriesId = checked.value.seriesId;
  }
 }
 const source = await readStageSourceFence(db, address, seriesId);
 if (studioDigest({ ...before, series: null }) !== studioDigest({ ...source, series: null })) refuse("view_changed", "stage changed while its binding was read");
 const productionView = readStudioProductionView(db, address, release);
 const view = await productionView;
 const snapshots = [...view.state.artifacts.values()];
 const loaded: StudioStageBindingSource = {
  source,
  snapshots,
  productionView: () => productionView,
 };
 bindingSources.set(loaded, { db, accountId: address.accountId, productionId: address.productionId, actions: new Map() });
 return loaded;
}

export interface StudioProspectiveShotSource {
 /** Read-only observing database. Queries are refused until a transaction can fence them. */
 readonly database: StateDatabase;
 readonly bindingSource: StudioStageBindingSource;
 readonly candidateId: string;
 /** Rechecks every observed document, including absent paths, and the candidate's immutable manifests. */
 revalidatePreimage(reader: StudioReader): Promise<boolean>;
}

/**
 * A read-only projection of the persisted current candidate over its exact current bases.
 * It cannot authorize a call or artifact write, and it does not stand in for a transactional query fence.
 */
export async function prepareProspectiveShotSource(
 base: StateDatabase, address: StudioAddress, candidateId: string, release: StudioGateRelease = STUDIO_GATE_RELEASE(),
): Promise<StudioProspectiveShotSource> {
 const observed = new Map<string, string>();
 const remember = <T>(path: string, value: T | null): T | null => {
  const digest = studioDigest(value), previous = observed.get(path);
  if (previous !== undefined && previous !== digest) throw new StateConflict("prospective shot source moved");
  observed.set(path, digest);
  return value;
 };
 const refuseWrite = (): never => { throw new StateConflict("prospective shot source is read only"); };
 const db: StateDatabase = {
  get: async <T>(path: string) => remember(path, await base.get<T>(path)),
  listActions: async () => { throw new StateConflict("prospective action queries cannot be transactionally fenced"); },
  transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => base.transaction((tx) => body({
   get: async <V>(path: string) => remember(path, await tx.get<V>(path)),
   create: refuseWrite, set: refuseWrite, delete: refuseWrite,
  })),
 };
 const live = await loadStageBindingSource(db, address, release);
 const view = await live.productionView();
 const agent = await readStageAgentState(db, address, "shot-plan");
 const candidate = agent.candidate;
 if (candidate === null || candidate.candidateId !== candidateId || candidate.stageId !== "shot-plan"
  || candidate.kind !== "made" || candidate.state !== "current" || candidate.documents.length === 0) {
  throw new StudioStageCallRefused("view_changed", "the shot list candidate changed");
 }
 const work = await readAgentWork(db, address, candidate.workId);
 if (work === null || work.state !== "done" || work.kind === "read" || work.resultId !== candidate.candidateId
  || work.role !== candidate.role || work.context === null || work.instructionsDigest !== candidate.instructionsDigest
  || studioDigest(work.context) !== studioDigest(candidate.context) || studioDigest(work.operationIds) !== studioDigest(candidate.operationIds)) {
  throw new StateValueIntegrityError("prospective shot candidate provenance is unavailable");
 }
 const replacements: StudioArtifactSnapshot[] = [];
 const seen = new Set<string>();
 for (const document of candidate.documents) {
  if (!document.artifactId.startsWith("shot-contract/") || seen.has(document.artifactId)) throw new StateValueIntegrityError("invalid prospective shot candidate documents");
  seen.add(document.artifactId);
  const base = live.snapshots.find((item) => item.artifactId === document.artifactId);
  if ((base?.revision ?? null) !== (document.base?.revision ?? null) || (base?.digest ?? null) !== (document.base?.digest ?? null)) {
   throw new StudioStageCallRefused("view_changed", "the candidate base moved");
  }
  if (view.state.layers?.sources.get(document.artifactId)?.some((item) => item.layer.kind === "project")) {
   throw new StudioStageCallRefused("not_ready", "a shared shot must be changed through its shared proposal");
  }
  const content = await loadJsonValue(db, studioProductionScope(address.accountId, address.productionId), document.content);
  if (!validateShotContract(content).valid || studioDigest(content) !== document.content.digest) throw new StateValueIntegrityError("invalid prospective shot document");
  replacements.push({ artifactId: document.artifactId, type: "shot-contract", revision: (document.base?.revision ?? 0) + 1,
   digest: document.content.digest, content, inputDigest: null });
 }
 // The change engine imports the stage controller; defer it to keep the front-door import boundary intact.
 const { studioAfterChange } = await import("./change.ts");
 const state = studioAfterChange(view.state, replacements);
 if (!state.plan.ok) throw new StudioStageCallRefused("not_ready", "the proposed shot list does not compile");
 const snapshots = [...state.artifacts.values()];
 const candidateDigest = studioDigest(candidate);
 const workDigest = studioDigest(work);
 const sourceDigest = studioDigest(live.source);
 const revalidatePreimage = async (reader: StudioReader): Promise<boolean> => {
  const [current, currentWork, fence] = await Promise.all([
   readStageAgentState(reader, address, "shot-plan"), readAgentWork(reader, address, candidate.workId),
   readStageSourceFence(reader, address, live.source.series?.id ?? null),
  ]);
  if (studioDigest(current.candidate) !== candidateDigest || studioDigest(currentWork) !== workDigest || studioDigest(fence) !== sourceDigest) return false;
  for (const document of candidate.documents) {
   const pointer = await reader.get<StudioPointer>(studioArtifactPointerPath(address.accountId, address.productionId, document.artifactId));
   if (document.base === null ? pointer !== null : pointer === null || !validateStudioPointer(pointer).valid
    || pointer.artifactId !== document.artifactId || pointer.revision !== document.base.revision || pointer.digest !== document.base.digest) return false;
   await verifyPublishedJsonValue(reader, studioProductionScope(address.accountId, address.productionId), document.content);
  }
  for (const [path, digest] of [...observed]) if (studioDigest(await reader.get(path)) !== digest) return false;
  return true;
 };
 let evaluated: Promise<StudioProductionView> | undefined;
 let evaluatedDigest: string | undefined;
 const bindingSource: StudioStageBindingSource = {
  source: live.source, snapshots,
  async productionView() {
   if (!await revalidatePreimage(db)) throw new StateConflict("prospective shot source moved");
   const result = await (evaluated ??= evaluateProspectiveShotSource(db, address, bindingSource));
   const digest = prospectiveViewDigest(result);
   if (evaluatedDigest !== undefined && evaluatedDigest !== digest) throw new StateValueIntegrityError("prospective stage view was changed");
   evaluatedDigest = digest;
   bindingSourceState(db, address, bindingSource);
   if (!await revalidatePreimage(db)) throw new StateConflict("prospective shot source moved");
   return result;
  },
 };
 bindingSources.set(bindingSource, { db, accountId: address.accountId, productionId: address.productionId, actions: new Map(),
  prospective: { state, production: view.production, stateDigest: prospectiveStateDigest(state), productionDigest: studioDigest(view.production),
   snapshotsDigest: studioDigest(snapshots), sourceDigest } });
 if (!await revalidatePreimage(db)) throw new StateConflict("prospective shot source moved");
 return { database: db, bindingSource, candidateId, revalidatePreimage };
}

/**
 * A placed check describes the material a person reviewed. The gate still needs fresh evidence on
 * every release. Once it has that evidence, the run id, tool invocation and time are provenance,
 * not a change to the decision. Legacy ungrouped results qualify only on a free-only gate.
 */
function placedCheckKey(item: WorkflowEvidence, raw: Json): string {
 const parsed = studioInstrumentCheckSchema.safeParse(raw);
 if (!parsed.success) throw new StateValueIntegrityError(`invalid placed check for ${item.evidenceId}`);
 const { instrument, check, result, reasons, decides, measured, medium } = parsed.data;
 const { artifactDigest, inputDigest, rubricDigest, configDigest } = item.binding;
 return studioDigest({
  unit: item.unitId, gate: item.gate, cost: item.cost ?? "free", instrument, check, medium: medium ?? null,
  artifactDigest, inputDigest, rubricDigest, configDigest, result, reasons,
  available: item.instrumentAvailable, decides: item.decides !== false && decides !== false,
  subject: measured ? { input: measured.input, sha256: measured.sha256 } : null,
 });
}

/** Computes one stage binding from the shared source. The caller checks the source after its last projection. */
export async function stageBindingFrom(db: StateDatabase, address: StudioAddress, loaded: StudioStageBindingSource, stage: StudioStageDefinition, scope?: StudioStageScope, includePlacedChecks = true): Promise<StudioStageBinding> {
 validStage(stage.id);
 const state = bindingSourceState(db, address, loaded);
 const snapshots = loaded.snapshots;
 if (stage.id === "bridges" && studioTransitionsRole((await loaded.productionView()).state) === "not_applicable") return studioStageBindingOf([], []);
 const stationOf = (station: string) => scope === undefined
  ? station : studioEvidenceStation(loadStudioStageRegistry(), station, scope);
 // A decision that shows one document alone is a call on that document, though another stage makes it: the stage binds it without owning it.
 const shown = stage.decision === null ? undefined : STUDIO_SHOWN_DOCUMENTS.only[stage.decision.humanStage];
 const artifacts = snapshots.filter((item) => shown?.includes(item.artifactId) === true || item.artifactId === stage.artifacts.primary || stage.artifacts.patterns.some((pattern) => matchesPattern(item.artifactId, pattern))).map((item) => ({ artifactId: item.artifactId, revision: item.revision, digest: item.digest }));
 const evidence: { id: string; inputDigest: string }[] = [];
 if (artifacts.length === 0 || (includePlacedChecks && hasPlacedChecks(stage.id))) {
  const view = await loaded.productionView();
  const nodes = studioEvidenceNodes(view.state, scope?.medium);
  // Aggregate and authority-only records can both be current. Count equal subjects across the
  // projection, not just within one action. The final sort makes their arrival order irrelevant.
  let occurrences: Map<string, number> | undefined;
  const items = await Promise.allSettled([...(view.run?.evidence ?? []), ...view.human.evidence].map(async (item) => {
   const selectedEvidence: { id: string; inputDigest: string }[] = [];
   // Final checks runs assembly after these calls. Its later evidence is displayed on both stages, but cannot invalidate the calls that made it possible.
   if ((stage.id === "mix" || stage.id === "titles-captions") && item.unitId === "cut" && item.gate === "assembly" && item.authority === "instrument") return selectedEvidence;
   const unit = view.evaluation?.units.find((candidate) => candidate.unit.id === item.unitId);
   const groups = unit?.instrumentBindings[item.gate];
   const live = item.authority === "human" ? unit?.bindings[item.gate] : item.authority === "instrument"
    ? item.cost === undefined ? groups?.judged === undefined && unit?.bindings[item.gate] !== undefined && sameBinding(item.binding, unit.bindings[item.gate]!)
     ? unit.bindings[item.gate] : groups?.judged === undefined ? unit?.authorityBindings[item.gate]?.instrument : undefined
     : groups?.[item.cost]
    : unit?.authorityBindings[item.gate]?.agent;
   if (unit === undefined || live === undefined || !(item.authority === "human" ? HUMAN_CURRENCY_KEYS.every((key) => item.binding[key] === live[key]) : sameBinding(item.binding, live))) return selectedEvidence;
   const possible = nodes.filter((node) => node.gate === item.gate && node.authority === item.authority && node.unitKind === unit.unit.kind && matchesUnit(item.unitId, node.unit));
   const selectors = stage.evidence.selectors.filter((selector) => selector.gate === item.gate && selector.authority === item.authority);
   if (artifacts.length > 0 && (item.authority !== "instrument" || !possible.some((node) => studioInstrumentOnStage(stage, node, stationOf)))) return selectedEvidence;
   if (!possible.some((node) => stationOf(node.station) === stage.id || (includePlacedChecks && node.authority === "instrument" && studioInstrumentOnStage(stage, node, stationOf))) && selectors.length === 0) return selectedEvidence;
   if (item.authority === "human") {
    if (possible.some((node) => stationOf(node.station) === stage.id)) selectedEvidence.push({ id: item.evidenceId, inputDigest: item.binding.inputDigest });
    return selectedEvidence;
   }
   const actionId = hostedActionId(address.productionId, `gate/${item.unitId}/${item.gate}/${item.authority}`, studioDigest(item.binding));
   let pending = state.actions.get(actionId);
   if (pending === undefined) {
    pending = db.get<Action>(hostedActionPath(address.accountId, actionId));
    state.actions.set(actionId, pending);
   }
   const action = await pending;
   const outcome = action?.result;
   if (action === null || action.productionId !== address.productionId || action.status !== "succeeded" || outcome === null || typeof outcome !== "object" || Array.isArray(outcome) || outcome["evidenceId"] !== item.evidenceId || outcome["result"] !== item.result) throw new StateValueIntegrityError(`missing or invalid gate outcome for ${item.evidenceId}`);
   const checks = outcome["checks"];
   if (checks !== undefined && !Array.isArray(checks)) throw new StateValueIntegrityError(`invalid checks for ${item.evidenceId}`);
   const recordedChecks = Array.isArray(checks) ? checks : [];
   let claimed = false;
   for (const check of recordedChecks) {
    if (check === null || typeof check !== "object" || Array.isArray(check) || typeof check["instrument"] !== "string" || typeof check["check"] !== "string") throw new StateValueIntegrityError(`invalid check for ${item.evidenceId}`);
    const instrument = check["instrument"];
    const owners = possible.filter((node) => node.instrument === instrument);
    if (owners.length > 0) claimed = true;
    const selected = includePlacedChecks ? studioCheckOnStage(stage, possible, item.gate, instrument, check["check"], stationOf)
     : owners.some((node) => stationOf(node.station) === stage.id) || (owners.length === 0 && selectors.some((selector) => selector.authority === "instrument" && (selector.instrument === undefined || selector.instrument === instrument)));
    if (selected) {
     const placed = STUDIO_INSTRUMENTS()[instrument]?.stages?.[check["check"]]?.some((id) => stationOf(id) === stage.id) === true;
     // Transitions uses the exact measurement id to project human authority over the reviewed joins.
     if (placed && item.authority === "instrument" && stage.id !== "bridges") {
      const key = placedCheckKey(item, check);
      occurrences ??= new Map();
      const occurrence = occurrences.get(key) ?? 0;
      occurrences.set(key, occurrence + 1);
      selectedEvidence.push({ id: `placed/${key}/${occurrence}`, inputDigest: item.binding.inputDigest });
     } else {
      const fact = placed ? { check } : { check, result: outcome["result"], available: outcome["instrumentAvailable"] ?? null };
      selectedEvidence.push({ id: `${item.evidenceId}/${instrument}/${check["check"]}/${studioDigest(fact)}`, inputDigest: item.binding.inputDigest });
     }
    }
   }
   if (item.authority === "agent" && !claimed && selectors.some((selector) => selector.authority === "agent")) {
    const actor = principalSchema.safeParse(outcome["actor"]);
    if (actor.success && actor.data.kind === "agent") selectedEvidence.push({ id: `${item.evidenceId}/agent/${studioDigest({ actor: actor.data, result: outcome["result"], detail: outcome["detail"] ?? null, checks: recordedChecks })}`, inputDigest: item.binding.inputDigest });
   }
   return selectedEvidence;
  }));
  evidence.push(...items.flatMap((result) => settledValue(result)));
  if (stage.id === "bridges" && includePlacedChecks) {
   const markers = studioJoinReviewMarkers(view);
   evidence.push(...markers);
   if (view.state.medium !== "audio" && markers.length > 0) {
    evidence.push(studioJoinReelMarker(view.state));
   }
  }
 }
 const binding = studioStageBindingOf(artifacts, evidence);
 stageBindingStates.set(binding, { db, accountId: address.accountId, productionId: address.productionId, state: (await loaded.productionView()).state, bindingDigest: studioDigest(binding), ...(state.prospective === undefined ? {} : { prospective: true }), sources: new Map() });
 return binding;
}

/** Project a stage binding from the controller's preliminary view without recursively reading the controller. */
export async function studioStageBindingForView(db: StateDatabase, address: StudioAddress, view: StudioProductionView, stage: StudioStageDefinition): Promise<StudioStageBinding | null> {
 const source = await readStageSourceFence(db, address);
 const current = await loadStudioBindingState(db, address, view.state.release);
 const refs = (state: typeof current) => [...state.artifacts.values()].map(({ artifactId, revision, digest }) => ({ artifactId, revision, digest }))
  .sort((a, b) => a.artifactId.localeCompare(b.artifactId));
 if (source.production !== studioDigest(view.production) || source.controller !== studioDigest(view.head)
  || source.reviewSequence !== (view.review.head?.sequence ?? null)
  || studioDigest(refs(current)) !== studioDigest(refs(view.state))) return null;
 const loaded: StudioStageBindingSource = {
  source, snapshots: [...view.state.artifacts.values()], productionView: () => Promise.resolve(view),
 };
 bindingSources.set(loaded, { db, accountId: address.accountId, productionId: address.productionId, actions: new Map() });
 const binding = await stageBindingFrom(db, address, loaded, stage);
 try { await assertStageBindingSourceCurrent(db, address, loaded); } catch (error) {
  if (error instanceof StudioStageCallRefused) return null;
  throw error;
 }
 return binding;
}

/** The digest of the Transitions binding as it stands for this view, or null when the production moved while it was read. */
export async function studioJoinBindingDigest(db: StateDatabase, address: StudioAddress, view: StudioProductionView): Promise<string | null> {
 return (await studioStageBindingForView(db, address, view, loadStudioStageRegistry().byId.bridges))?.digest ?? null;
}
bindStudioJoinBindingDigest(studioJoinBindingDigest);

/** Refuses a shared source whose artifact, controller, review, production or series pointers moved. */
export async function assertStageBindingSourceCurrent(db: StateDatabase, address: StudioAddress, loaded: StudioStageBindingSource): Promise<void> {
 if (bindingSourceState(db, address, loaded).prospective !== undefined) throw new StateValueIntegrityError("a prospective stage source cannot authorize a mutation");
 const after = await readStageSourceFence(db, address, loaded.source.series?.id ?? null);
 if (studioDigest(loaded.source) !== studioDigest(after)) refuse("view_changed", "stage changed while its binding was read");
}

/** Reads one binding with the same source and final fence used for a shared projection. */
export async function readStageBinding(db: StateDatabase, address: StudioAddress, stage: StudioStageDefinition, release: StudioGateRelease = STUDIO_GATE_RELEASE()): Promise<StudioStageBindingRead> {
 validStage(stage.id);
 const [loaded, commission] = await Promise.all([loadStageBindingSource(db, address, release), readStudioCommission(db, address)]);
 const scope = commission?.medium === "audio" ? { medium: commission.medium, form: commission.form, story: commission.story } : undefined;
 const effective = scope === undefined ? stage : effectiveStageDefinition(loadStudioStageRegistry(), stage.id, scope).definition;
 const binding = await stageBindingFrom(db, address, loaded, effective, scope);
 await assertStageBindingSourceCurrent(db, address, loaded);
 return { binding, source: loaded.source };
}

async function stageContext(reader: StudioReader, address: StudioAddress, view: StudioStageCallView): Promise<{ callsHead: StudioStageCallsHead | null; notesHead: StudioStageNotesHead | null; calls: readonly StageCall[]; notes: readonly StudioNoteState[] }> {
 const captured = stageBindingStates.get(view.binding);
 if (captured?.prospective === true) throw new StateValueIntegrityError("a prospective stage binding cannot authorize a mutation");
 if (view.stageId === "shot-plan" && view.imported !== true
  && (captured === undefined || captured.accountId !== address.accountId || captured.productionId !== address.productionId
   || captured.bindingDigest !== studioDigest(view.binding))) {
  throw new StateValueIntegrityError("shot list binding is not from a live stage source");
 }
 const [callsHeadResult, notesHeadResult, sourceResult] = await Promise.allSettled([
  readStageCallsHead(reader, address, view.stageId),
  readStageNotesHead(reader, address, view.stageId),
  readStageSourceFence(reader, address, view.fence.source.series?.id ?? null),
 ] as const);
 const callsHead = settledValue(callsHeadResult);
 const notesHead = settledValue(notesHeadResult);
 const source = settledValue(sourceResult);
 if (view.binding.digest !== studioDigest({ artifacts: view.binding.artifacts, evidence: view.binding.evidence }) || studioDigest(stageCallFence(view.binding, callsHead, notesHead, source)) !== studioDigest(view.fence)) refuse("view_changed", "the stage changed while it was being read");
 const [callsResult, recordsResult] = await Promise.allSettled([
  readStageCalls(reader, address, view.stageId, callsHead),
  readStageNotes(reader, address, view.stageId, notesHead),
 ] as const);
 const calls = settledValue(callsResult);
 const records = settledValue(recordsResult);
 const sends = await readStageNoteSends(reader, address, view.stageId, calls);
 return { callsHead, notesHead, calls, notes: noteStates(records.filter(({ note }) => note.target === undefined), sends) };
}
async function checkView(reader: StudioReader, address: StudioAddress, person: StudioPerson, clientViewDigest: string, view: StudioStageCallView, access?: StudioAccess): Promise<StudioStageDefinition> {
 if (person.kind !== "person" || (person.accountId !== address.accountId && (access?.viewer.kind !== "member"
  || access.person.accountId !== person.accountId || access.address.accountId !== address.accountId || access.address.productionId !== address.productionId))) refuse("not_found", "studio production not found");
 validStage(view.stageId);
 if (clientViewDigest !== view.viewDigest) refuse("view_changed", "the stage changed while it was being read");
 const commission = await readStudioCommission(reader, address);
 const scope = { medium: commission?.medium ?? await productionMedium(reader, address), form: commission?.form ?? null, story: commission?.story ?? null } as const;
 const stage = effectiveStageDefinition(loadStudioStageRegistry(), view.stageId, scope).definition;
 // An import's stages are never decisions, whatever the registry says of the stage in a studio production.
 if (view.imported !== true && ((stage.decision === null && view.decisionStage) || (stage.decision !== null && stage.decision.applies === "always" && !view.decisionStage))) throw new StateValueIntegrityError("stage decision status disagrees with the registry");
 return stage;
}
function checkWaiting(view: StudioStageCallView, calls: readonly StageCall[], action: "note" | "accept" | "send_back"): void {
 const current = stageCallState(calls, view.binding.digest);
 const reopen = (view.stageId === "sound-edit" || view.stageId === "bridges") && !view.decisionStage && view.reopenable === true && current?.call === "accept" && action !== "accept";
 const acceptWithdrawn = view.stageId === "bridges" && !view.decisionStage && current?.call === "send_back" && action === "accept" && view.waiting;
 if ((view.binding.artifacts.length === 0 && view.binding.evidence.length === 0) || (!reopen && !acceptWithdrawn && (!view.waiting || (!view.decisionStage && current !== null)))) refuse("not_waiting", "There is nothing to make a call on yet.");
 if (action === "accept" && view.acceptNotReadyLine !== undefined) throw new StudioStageCallRefused("not_ready", view.acceptNotReadyLine, view.acceptNotReadyLine);
}

/** Refuses a call while its stage's review media is being prepared. */
export function assertStageCallReady(view: StudioStageCallView): void {
 if (view.notReadyLine !== undefined) throw new StudioStageCallRefused("not_ready", view.notReadyLine, view.notReadyLine);
}
export const STUDIO_PLAYER_CALL_NOT_READY =
 "It is still being prepared. You can make the call when it plays.";

function hasPlacedChecks(stageId: StageId): boolean {
 return Object.values(STUDIO_INSTRUMENTS()).some((entry) => Object.values(entry.stages ?? {}).some((stages) => stages.includes(stageId)));
}

/** The copy and its wake are committed together. Accepting before the wake runs can immediately supersede the call's binding. */
export async function pendingPlayerCheckLine(reader: StudioReader, address: StudioAddress, stageId: StageId,
 player: Pick<StudioStageReviewMediaFence, "stageId" | "current">): Promise<string | undefined> {
 if (stageId !== player.stageId || !hasPlacedChecks(stageId)) return undefined;
 const journal = await readStudioActJournal(reader, address);
 if (journal?.entries[studioDigest({ kind: "media_ready", stageId, version: player.current })] === undefined) return undefined;
 return "Wait for the checks on this version before accepting it.";
}

export async function assertStageCallReviewMediaCurrent(
 reader: Pick<StateTransaction, "get">,
 address: StudioAddress,
 view: StudioStageCallView,
): Promise<void> {
 assertStageCallReady(view);
 const fence = view.reviewMedia;
 if (view.playerRequired !== undefined && (fence === undefined || fence.stageId !== view.playerRequired)) {
  throw new StudioStageCallRefused("not_ready", STUDIO_PLAYER_CALL_NOT_READY, STUDIO_PLAYER_CALL_NOT_READY);
 }
 if (fence === undefined) return;
 const copies = await Promise.all(fence.copies.map(async (copy) => ({
  copy, read: await studioReviewMediaFrom(reader, address, fence.stageId, copy.version),
 })));
 const current = copies.find(({ copy }) => copy.version === fence.current);
 if (current === undefined) refuse("view_changed", "the stage changed while it was being read");
 if (current.read === null || current.read.state.state !== "finished" || current.read.state.outputs === null) {
  throw new StudioStageCallRefused("not_ready", STUDIO_PLAYER_CALL_NOT_READY, STUDIO_PLAYER_CALL_NOT_READY);
 }
 for (const { copy, read } of copies) {
  if (read === null || read.state.state !== "finished" || read.state.outputs === null
   || read.record.id !== copy.recordId) refuse("view_changed", "the stage changed while it was being read");
  const digests = studioViewingDigests(read);
  if (digests.length !== copy.viewingDigests.length || digests.some((digest, index) => digest !== copy.viewingDigests[index])) {
   refuse("view_changed", "the stage changed while it was being read");
  }
 }
}
function nextId(prefix: "call" | "note"): string { return `${prefix}_${randomBytes(16).toString("hex")}`; }

/** Prepare the ordinary call, its budget, study request and journal before any transaction writes. */
async function prepareStageCallWrites(tx: StateTransaction, address: StudioAddress, input: {
 readonly call: StageCall; readonly head: StudioStageCallsHead | null; readonly now: number;
 readonly epoch: string | null; readonly imported: boolean; readonly ceilingMicros?: StudioCallCeiling;
 readonly pricedItems?: readonly StudioPricedItem[];
 readonly derived?: StudioResumeShotAcceptance;
 readonly studyPriceNeeded?: boolean;
 readonly reuseBudget?: boolean;
 readonly requireExistingBudget?: boolean;
}): Promise<{ readonly continuation: StudioActToken | null; readonly documents: readonly unknown[]; write(): void }> {
 const { call, head, now, epoch, imported } = input;
 const nextHead: StudioStageCallsHead = { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: address.productionId, stageId: call.stageId, callIds: [...(head?.callIds ?? []), call.id] };
 const journal = imported ? null : await prepareStudioActJournal(tx, address, now, epoch, undefined, input.derived);
 const continuation = journal?.append({ kind: "stage_call", stageId: call.stageId, callId: call.id }) ?? null;
 const study = imported ? null : studioStudyForCall({ stageId: call.stageId, call: call.call, callId: call.id });
 let request: PreparedStudioStudyRequest | null = null;
 if (study !== null && input.studyPriceNeeded === true) {
  const previous = await readStudioStudyRequest(tx, address, study.stageId);
  if (previous?.trigger === study.trigger) throw new StateConflict("shot study request already exists");
  const held: StudioStudyRequest = { format: STUDIO_STUDY_REQUEST_FORMAT, ...study, state: "held", priceNeeded: true, authorizedEpoch: epoch, ...(input.derived === undefined ? {} : { releaseHoldId: epoch! }) };
  request = { documents: [held], write(target) { const path = studioStudyRequestPath(address, study.stageId); if (previous === null) target.create(path, held); else target.set(path, held); } };
 } else if (study !== null) {
  request = await prepareStudioStudyRequest(tx, address, { ...study, authorizedEpoch: epoch, ...(input.derived === undefined ? {} : { releaseHoldId: epoch! }) });
 }
 const proposedBudget = typeof input.ceilingMicros === "number" ? newStudioCallBudget(address, studioCallBudgetId("stage_call", call.id), input.ceilingMicros, input.pricedItems ?? []) : null;
 const existingBudget = proposedBudget === null ? null : await readStudioCallBudget(tx, address, proposedBudget.value.budgetId);
 if (input.requireExistingBudget === true && existingBudget === null) throw new StateConflict("the accepted pre-call budget is unavailable");
 if (existingBudget !== null && (input.reuseBudget !== true || existingBudget.ceilingMicros !== proposedBudget!.value.ceilingMicros || studioDigest(existingBudget.items ?? []) !== studioDigest(proposedBudget!.value.items ?? []))) throw new StateConflict("the accepted call budget changed");
 const budget = existingBudget === null ? proposedBudget : null;
 const callExecutor = !imported && call.stageId === "shot-plan"
  ? await prepareStudioCallExecutor(tx, address, call.id, call.stageId) : null;
 return {
  continuation,
  documents: [nextHead, call, ...(journal?.mutationDocuments() ?? []), ...(request?.documents ?? []), ...(budget === null ? [] : [budget.value]), ...(callExecutor === null ? [] : [callExecutor.value])],
  write() {
   tx.create(studioStageCallPath(address, call.stageId, call.id), call);
   if (budget !== null) tx.create(budget.path, budget.value);
   callExecutor?.write(tx);
   tx.set(studioStageCallsHeadPath(address, call.stageId), nextHead);
   journal?.write();
   request?.write(tx);
  },
 };
}

/** What a call is recorded from. */
export interface StageCallInput {
 readonly person: StudioPerson; readonly call: "accept" | "send_back"; readonly clientViewDigest: string; readonly view: StudioStageCallView;
 readonly expectedEpoch?: string | null; readonly guard?: (tx: StateTransaction) => Promise<void>;
 /** The amount the person was shown the call can cost, which the work it starts then counts against. Null: no number was shown (it could not be bounded, or nothing spends). */
 readonly ceilingMicros?: StudioCallCeiling;
 readonly pricedItems?: readonly StudioPricedItem[];
}

/**
 * A call on a studio production's stage: recorded with its continuation (the act journal entry that carries the call on to the
 * work it starts), which the caller then delivers. A call on an import is `recordImportedStageCall`, and this refuses it.
 */
export async function recordStageCall(rt: StudioRuntime, address: StudioAddress, input: StageCallInput): Promise<{ readonly callId: string; readonly continuation: StudioActToken; readonly epoch: string | null }> {
 if (input.view.imported === true) throw new StateValueIntegrityError("a call on an import is recorded by recordImportedStageCall: it has no continuation");
 const recorded = await recordCall(rt, address, input, input.expectedEpoch);
 if (recorded.continuation === null) throw new StateValueIntegrityError("a call on a studio production has a continuation");
 return { callId: recorded.callId, continuation: recorded.continuation, epoch: recorded.epoch };
}

/**
 * A call on an import records a review and starts nothing (K3, 08 row 9): no study, whatever the stage would start in a studio
 * production, and no act journal entry, so no continuation exists to deliver and no open-work entry puts the import in a sweep.
 */
export async function recordImportedStageCall(rt: StudioRuntime, address: StudioAddress, input: StageCallInput): Promise<{ readonly callId: string; readonly epoch: string | null }> {
 if (input.view.imported !== true) throw new StateValueIntegrityError("recordImportedStageCall records a call on an import");
 // An import starts nothing, so nothing is priced: a ceiling here would persist a call budget for work that cannot exist.
 if (input.ceilingMicros !== undefined && input.ceilingMicros !== null) throw new StateValueIntegrityError("a call on an import starts nothing, so it carries no price");
 const { callId, epoch } = await recordCall(rt, address, input, input.expectedEpoch);
 return { callId, epoch };
}

async function recordCall(rt: StudioRuntime, address: StudioAddress, input: StageCallInput, expectedEpoch: string | null | undefined): Promise<{ readonly callId: string; readonly continuation: StudioActToken | null; readonly epoch: string | null }> {
 if (input.person.kind !== "person" || input.person.accountId !== address.accountId) refuse("not_found", "studio production not found");
 const workFence = await assertStudioWorkActive(rt.db, address, expectedEpoch).catch((error: unknown) => {
  if (error instanceof StudioWorkStopped && error.fence.state === "archived") refuse("not_found", "studio production not found");
  throw error;
 });
 await checkView(rt.db, address, input.person, input.clientViewDigest, input.view);
 if (input.view.decisionStage) refuse("passkey_required", "this stage needs a passkey decision");
 if (await isStudioProductionArchived(rt.db, address)) refuse("not_found", "studio production not found");
 const consentFence = input.call === "accept" ? await prepareStudioDecisionConsent(rt, address, await studioStageDecisionSubject(rt, address, input.view)) : null;
 const callId = nextId("call"); const now = nowOf(rt); const createdAt = iso(now);
  return rt.db.transaction(async function recordStageCallMutation(rawTx) {
   const record = async (tx: StateTransaction) => {
    if (await isStudioProductionArchived(tx, address)) refuse("not_found", "studio production not found");
    await assertStudioWorkActive(tx, address, workFence.epoch);
    if (input.guard !== undefined) await input.guard(tx);
    if (input.view.stageId === "bridges" && input.call === "send_back" && input.view.imported !== true) await assertTransitionsRevisionAllowed(tx, rt.db, address);
    const current = await stageContext(tx, address, input.view);
    if (input.view.stageId === "shot-plan" && input.call === "accept" && input.view.imported !== true) {
     const candidate = (await readStageAgentState(tx, address, "shot-plan")).candidate;
     const pending = candidate?.state === "accepted" ? await readStudioShotAcceptance(tx, address, candidate.candidateId) : null;
     if (pending?.state === "pending" && studioDigest(pending.shotRefs) === studioDigest(input.view.binding.artifacts)) {
      refuse("not_ready", "The accepted shot list is waiting for its checks.");
     }
    }
    if (input.call === "accept" && input.view.joinRepair !== undefined) {
     throw new StudioStageCallRefused(`join_needs_repair:${input.view.joinRepair.joinId}`, input.view.joinRepair.words, input.view.joinRepair.words);
    }
    checkWaiting(input.view, current.calls, input.call);
    if (input.call === "accept" || input.view.stageId !== "bridges") await assertStageCallReviewMediaCurrent(tx, address, input.view);
    if (input.call === "accept") {
     assertStageNotesCanAccept(current.notes);
    }
    const noteIds = input.call === "send_back" ? assertStageNotesCanSendBack(current.notes, input.view.binding.digest) : [];
    const candidate = { schemaVersion: 1, id: callId, productionId: address.productionId, stageId: input.view.stageId, call: input.call, binding: input.view.binding, version: input.view.version, noteIds, actor: input.person, createdAt };
    const checked = validateStageCall(candidate);
    if (!checked.valid) throw new StateValueIntegrityError(`invalid stage call: ${JSON.stringify(checked.failures)}`);
    const imported = input.view.imported === true;
    const writes = await prepareStageCallWrites(tx, address, {
     call: checked.value, head: current.callsHead, now, epoch: workFence.epoch, imported,
     ...(input.ceilingMicros === undefined ? {} : { ceilingMicros: input.ceilingMicros }),
     ...(input.pricedItems === undefined ? {} : { pricedItems: input.pricedItems }),
    });
    const listening = !imported && input.call === "accept" && (input.view.stageId === "pages" || input.view.stageId === "bridges")
     ? await prepareStudioListeningAcceptance(tx, address, { kind: "stage_call", stageId: input.view.stageId, id: callId, budgetId: typeof input.ceilingMicros === "number" ? studioCallBudgetId("stage_call", callId) : null }) : null;
    assertStateMutationBudget([...writes.documents, ...(listening === null ? [] : [listening.value])]);
    writes.write();
    if (listening !== null) tx.set(listening.path, listening.value);
    return { callId, continuation: writes.continuation, epoch: workFence.epoch };
   };
   if (consentFence === null) return record(rawTx);
   try {
    return await withStudioConsentClearance(rawTx, address, createdAt, consentFence, async (clearance, tx) => {
     const staged = bufferedTransaction(tx);
     const result = await record(staged.tx);
     writeStudioDecision(tx, address, clearance, staged.flush);
     return result;
    });
   }
   catch (error) { studioDecisionConsentError(error); }
 });
}

export const STUDIO_CALL_EXECUTOR_FORMAT = "studio-call-executor-v1";
const studioCallExecutorSchema = z.object({
 format: z.literal(STUDIO_CALL_EXECUTOR_FORMAT),
 productionId: z.string().min(1),
 callId: z.string().regex(/^call_[A-Za-z0-9_-]{1,123}$/),
 stageId: creativeStationSchema,
 executor: z.object({
  choice: studioAgentExecutorChoiceSchema,
  revision: z.number().int().nonnegative().safe(),
 }).strict(),
}).strict();
export type StudioCallExecutorRecord = z.infer<typeof studioCallExecutorSchema>;

export function studioCallExecutorPath(address: StudioAddress, callId: string): string {
 if (!/^call_[A-Za-z0-9_-]{1,123}$/.test(callId)) throw new StateConflict("invalid call executor identity");
 return `${hostedProductionPath(address.accountId, address.productionId)}/callExecutors/${callId}`;
}

export async function readStudioCallExecutor(
 reader: Pick<StateTransaction, "get">,
 address: StudioAddress,
 callId: string,
 expectedStageId?: StageId,
): Promise<StudioCallExecutorRecord | null> {
 const value = await reader.get<unknown>(studioCallExecutorPath(address, callId));
 if (value === null) return null;
 const parsed = studioCallExecutorSchema.safeParse(value);
 if (!parsed.success || parsed.data.productionId !== address.productionId || parsed.data.callId !== callId
  || (expectedStageId !== undefined && parsed.data.stageId !== expectedStageId)) {
  throw new StateConflict("invalid call executor record");
 }
 return parsed.data;
}

export async function prepareStudioCallExecutor(
 tx: StateTransaction,
 address: StudioAddress,
 callId: string,
 stageId: StageId,
): Promise<{ readonly path: string; readonly value: StudioCallExecutorRecord; write(target?: StateTransaction): void }> {
 const path = studioCallExecutorPath(address, callId);
 if (await tx.get<unknown>(path) !== null) throw new StateConflict("call executor record already exists");
 const executor = await readAgentExecutor(tx, address.accountId);
 const value = studioCallExecutorSchema.parse({
  format: STUDIO_CALL_EXECUTOR_FORMAT,
  productionId: address.productionId,
  callId,
  stageId,
  executor,
 });
 return {
  path,
  value,
  write(target = tx) {
   target.create(path, value);
  },
 };
}

/** A legacy sketch can have its own confirmed price without authorizing any executor-dependent follow-on. */
export async function studioShotCallExecutorMatches(
 reader: Pick<StateTransaction, "get">,
 address: StudioAddress,
 callId: string,
 purpose: "follow-on" | "study",
 current?: AgentExecutorChoice,
): Promise<boolean> {
 const [recorded, accepted] = await Promise.all([
  readStudioCallExecutor(reader, address, callId, "shot-plan"),
  readStudioShotAcceptanceForCall(reader, address, callId),
 ]);
 if (accepted !== null && (accepted.slots === undefined || accepted.executor === undefined)
  && (purpose === "follow-on" || recorded !== null)) return false;
 const priced = recorded?.executor ?? accepted?.executor;
 if (priced === undefined) return true;
 if (accepted?.executor !== undefined && (priced.choice !== accepted.executor.choice || priced.revision !== accepted.executor.revision)) {
  throw new StateConflict("shot call executor disagrees with acceptance");
 }
 const selected = current ?? await readAgentExecutor(reader, address.accountId);
 return selected.choice === priced.choice && selected.revision === priced.revision;
}

/** The reverse index is created with the call, never with the pending candidate. */
export function studioShotAcceptanceCallPath(address: StudioAddress, callId: string): string {
 return `${hostedProductionPath(address.accountId, address.productionId)}/shotAcceptanceCalls/${callId}`;
}

/** Resolve only calls created by the shot-design finalizer; ordinary older calls have no index. */
export async function readStudioShotAcceptanceForCall(reader: Pick<StateTransaction, "get">, address: StudioAddress, callId: string): Promise<StudioShotAcceptance | null> {
 const value = await reader.get<unknown>(studioShotAcceptanceCallPath(address, callId));
 if (value === null) return null;
 if (typeof value !== "object" || Array.isArray(value) || value === null) throw new StateValueIntegrityError("invalid shot acceptance call index");
 const link = value as Record<string, unknown>;
 if (Object.keys(link).sort().join(",") !== "callId,candidateId,format,productionId" || link.format !== "studio-shot-acceptance-call-v1"
  || link.callId !== callId || link.productionId !== address.productionId || typeof link.candidateId !== "string") throw new StateValueIntegrityError("invalid shot acceptance call index");
 const pending = await readStudioShotAcceptance(reader, address, link.candidateId);
 if (pending === null || pending.state !== "recorded" || pending.callId !== callId) throw new StateValueIntegrityError("shot acceptance call index has no recorded acceptance");
 return pending;
}

/** Every priced judged request needs its own deciding verdict, joined to its accepted operation. */
async function acceptedJudgedChecksPassed(reader: Pick<StateTransaction, "get">, address: StudioAddress, view: StudioProductionView, accepted: StudioShotAcceptance, origin: StudioResumeShotAcceptance): Promise<boolean> {
 const slots = (accepted.slots ?? []).filter((slot): slot is StudioGateInstrumentSlot => slot.kind === "gate_instrument");
 if (slots.length === 0) return true;
 if (view.state.release === null || view.head === null) return false;
 const budget = await readStudioCallBudget(reader, address, studioCallBudgetId("stage_call", accepted.callId));
 if (budget === null || budget.ceilingMicros !== accepted.ceilingMicros || studioDigest(budget.items ?? []) !== studioDigest(accepted.items)) return false;
 const nodes = studioEvidenceNodes(view.state);
 for (const slot of slots) {
  const node = nodes.find((item) => item.authority === "instrument" && item.unitKind === slot.unitKind
   && item.gate === slot.gate && item.instrument === slot.instrument && item.station === slot.stageId);
  if (node === undefined || !node.media.includes(slot.medium)) return false;
  const arming = studioCheckArming({ node, medium: slot.medium, release: view.state.release, confirmed: view.checkCalls, catalog: view.checkCatalog });
  if (arming?.judge == null || studioDigest(arming) !== slot.armingDigest || slot.checks.some((check) => !arming.checks.includes(check))) return false;
  const actionId = hostedActionId(address.productionId, `gate/${slot.unitId}/${slot.gate}/instrument`, slot.bindingDigest);
  const action = await reader.get<Action>(hostedActionPath(address.accountId, actionId));
  const payload = action?.payload as unknown as StudioGateActionPayload | undefined;
  const outcome = action?.result;
  if (action?.status !== "succeeded" || action.productionId !== address.productionId || payload?.authority !== "instrument"
   || payload.cost !== "judged" || payload.unitId !== slot.unitId || payload.unitKind !== slot.unitKind || payload.gate !== slot.gate
   || payload.planRevision !== view.head.planRevision || payload.planDigest !== view.head.planDigest
   || studioDigest(payload.binding) !== slot.bindingDigest || studioDigest(payload.shotAcceptance ?? null) !== studioDigest(origin)
   || outcome === null || typeof outcome !== "object" || Array.isArray(outcome) || !Array.isArray(outcome.checks)) return false;
  const checks = outcome.checks;
  const step = studioShotInstrumentStep(actionId, slot);
  const usage = budget.shotSlotCharges?.find((entry) => entry.slotId === studioShotAcceptedWorkIdentity(slot));
  if (usage === undefined) return false;
  let passed = false;
  for (const admission of usage.admissions) {
   if (admission.step !== step) continue;
   const operation = await reader.get<ProviderOperation>(hostedOperationPath(address.accountId, admission.operationId));
   if (operation === null || operation.id !== admission.operationId || operation.productionId !== address.productionId
    || operation.parentActionId !== actionId || operation.logicalStepId !== step || operation.operationClass !== "gate-instrument"
    || operation.stationId !== slot.stageId || operation.state !== "settled" || operation.maximumMicros > slot.maxAdmissionMicros) continue;
   const matching = slot.checks.every((expected) => checks.some((raw) => {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw) || raw.instrument !== slot.instrument || raw.medium !== slot.medium
     || raw.check !== expected || raw.result !== "pass" || raw.decides === false) return false;
    const measured = raw.measured;
    if (measured === null || typeof measured !== "object" || Array.isArray(measured)) return false;
    const values = measured.values, read = measured.read;
    if (values === null || typeof values !== "object" || Array.isArray(values) || values.operation !== operation.id
     || read === null || typeof read !== "object" || Array.isArray(read) || typeof read.instructionsDigest !== "string"
     || read.model === null || typeof read.model !== "object" || Array.isArray(read.model)
     || typeof read.model.provider !== "string" || typeof read.model.model !== "string") return false;
    return studioJudgeMatches(arming.judge!, read as unknown as StudioCheckRead, view.checkCatalog);
   }));
   if (matching) { passed = true; break; }
  }
  if (!passed) return false;
 }
 return true;
}

/** A stage's required instrument checks must have current, passing evidence before its call is bound. */
async function shotPlanChecksPassed(db: Pick<StateTransaction, "get">, address: StudioAddress, view: StudioProductionView, stage: StudioStageDefinition): Promise<boolean> {
 if (!view.state.plan.ok || view.head === null || view.run === null || view.evaluation === null || view.state.release === null) return false;
 const plan = view.state.artifacts.get("production-plan");
 if (plan === undefined || plan.digest !== view.state.plan.digest || view.head.planDigest !== plan.digest || view.head.planRevision !== plan.revision) return false;
 const unit = view.evaluation.units.find((item) => item.unit.kind === "intent" && item.unit.id === "intent");
 if (unit === undefined) return false;
 const brief = view.state.artifacts.get("brief")?.content;
 const form = brief !== null && brief !== undefined && typeof brief === "object" && !Array.isArray(brief) && typeof brief.form === "string" ? brief.form : null;
 const registry = STUDIO_INSTRUMENTS();
 const nodes = studioEvidenceNodes(view.state).filter((node) => node.authority === "instrument" && node.unitKind === unit.unit.kind
  && matchesUnit(unit.unit.id, node.unit) && studioInstrumentOnStage(stage, node)
  && (node.requiredFor === undefined || (form !== null && (node.requiredFor as readonly string[]).includes(form))));
 for (const node of nodes) {
  const media = studioSubjectMedia({ state: view.state, unit: unit.unit, node });
  if (!studioAuthorityDecides({ nodes: [node], release: view.state.release, confirmed: view.checkCalls, catalog: view.checkCatalog, mediaOf: () => media })) continue;
  if (media === null || media.length === 0) return false;
  const cost = studioInstrumentCost({ node, state: view.state, unit: unit.unit, release: view.state.release, registry });
  const binding = unit.instrumentBindings[node.gate]?.[cost] ?? (cost === "free" ? unit.authorityBindings[node.gate]?.instrument : undefined);
  if (binding === undefined) return false;
  const evidence = view.run.evidence.find((item) => item.unitId === unit.unit.id && item.gate === node.gate && item.authority === "instrument"
   && (item.cost ?? "free") === cost && studioDigest(item.binding) === studioDigest(binding));
  if (evidence === undefined || !evidence.instrumentAvailable || evidence.result !== "pass" || evidence.decides === false) return false;
  const actionId = hostedActionId(address.productionId, `gate/${unit.unit.id}/${node.gate}/instrument`, studioDigest(evidence.binding));
  const action = await db.get<Action>(hostedActionPath(address.accountId, actionId));
  const outcome = action?.result;
  if (action === null || action.status !== "succeeded" || action.productionId !== address.productionId || outcome === null
   || typeof outcome !== "object" || Array.isArray(outcome) || outcome.evidenceId !== evidence.evidenceId || !Array.isArray(outcome.checks)) return false;
  const checks = outcome.checks.filter((item) => item !== null && typeof item === "object" && !Array.isArray(item)
   && item.instrument === node.instrument && typeof item.check === "string" && studioCheckOnStage(stage, [node], node.gate, node.instrument, item.check));
  const placed = Object.entries(registry[node.instrument]?.stages ?? {}).filter(([, stages]) => stages.includes(stage.id)).map(([name]) => name);
  if (checks.length === 0 || placed.some((name) => !checks.some((item) => item !== null && typeof item === "object" && !Array.isArray(item) && item.check === name))) return false;
  for (const check of checks) {
   if (check === null || typeof check !== "object" || Array.isArray(check) || typeof check.check !== "string" || check.result !== "pass" || check.decides === false) return false;
   if (media.some((medium) => {
    const standing = studioCheckStanding({ node, medium, release: view.state.release!, confirmed: view.checkCalls, catalog: view.checkCatalog, judgeModel: null, check: check.check as string, judged: false });
    return !("decides" in standing) || !standing.decides;
   })) return false;
  }
 }
 return true;
}

/** Turn a person's pending shot-list acceptance into its one checked, priced stage call. */
export async function finalizeStudioShotAcceptance(rt: StudioRuntime, address: StudioAddress, act: StudioAct, epoch: string | null, scope?: StudioReplayScope): Promise<void> {
 if (act.kind !== "version" || act.stageId !== "shot-plan") return;
 const revision = await readStudioArtifact(rt.db, { ...address, artifactId: act.artifactId, revision: act.revision });
 const candidateId = revision?.revision.origin === "agent_proposal" ? revision.revision.proposalId : undefined;
 if (candidateId === undefined) return;
 const pending = await readStudioShotAcceptance(rt.db, address, candidateId);
 if (pending === null || pending.state === "recorded" || pending.state === "obsolete") return;
 if (pending.callId !== `call_${studioDigest({ stageId: "shot-plan", candidateId }).slice(7, 39)}`) throw new StateValueIntegrityError("the shot acceptance call identity changed");
 const journal = await readStudioActJournal(rt.db, address);
 const entry = journal?.entries[studioDigest(act)];
 if (entry === undefined || (entry.authorizedEpoch ?? null) !== pending.authorizedEpoch) throw new StudioProductionWaiting();
 const origin: StudioResumeShotAcceptance = {
  candidateId, callId: pending.callId, acceptanceDigest: studioShotAcceptanceDigest(pending), journal: { key: entry.key, tokenId: entry.tokenId },
 };
 const derived = pending.authorizedEpoch === epoch ? undefined : origin;
 if (derived !== undefined && (scope?.source.kind !== "journal" || scope.source.key !== entry.key || scope.source.tokenId !== entry.tokenId
  || !studioResumeShotAcceptanceMatches(scope.release, epoch, derived))) throw new StudioProductionWaiting();
 const candidate = (await readStageAgentState(rt.db, address, "shot-plan")).candidate;
 if (candidate === null || candidate.candidateId !== candidateId || candidate.stageId !== "shot-plan" || candidate.state !== "accepted" || candidate.kind !== "made") {
  await rt.db.transaction(async (tx) => {
   await assertStudioWorkActive(tx, address, epoch);
   const saved = await readStudioShotAcceptance(tx, address, candidateId);
   const currentJournal = await readStudioActJournal(tx, address);
   const currentCandidate = (await readStageAgentState(tx, address, "shot-plan")).candidate;
   if (saved === null || saved.state !== "pending" || studioDigest(saved) !== studioDigest(pending)
    || currentJournal?.entries[entry.key]?.tokenId !== entry.tokenId || studioDigest(currentCandidate) !== studioDigest(candidate)) throw new StateConflict("the pending shot acceptance moved");
   if (derived !== undefined) {
    const release = await readStudioReviewedRelease(tx, address, epoch);
    if (release === null || scope === undefined || studioDigest(release) !== studioDigest(scope.release) || !studioResumeShotAcceptanceMatches(release, epoch, derived)) throw new StateConflict("the reviewed shot acceptance changed");
   }
   tx.set(studioShotAcceptancePath(address, candidateId), { ...saved, state: "obsolete" });
  });
  return;
 }
 if (pending.slots === undefined || pending.executor === undefined || studioDigest(await readAgentExecutor(rt.db, address.accountId)) !== studioDigest(pending.executor)) throw new StudioProductionWaiting();
 const first = candidate.documents[0];
 if (first === undefined || first.artifactId !== act.artifactId || (first.base?.revision ?? 0) + 1 !== act.revision) throw new StateValueIntegrityError("the shot acceptance continuation changed");
 const loaded = await loadStageBindingSource(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE());
 const view = await loaded.productionView();
 const obsolete = async (): Promise<void> => {
  await rt.db.transaction(async (tx) => {
   await assertStudioWorkActive(tx, address, epoch);
   const saved = await readStudioShotAcceptance(tx, address, candidateId);
   const currentJournal = await readStudioActJournal(tx, address);
   if (saved === null || saved.state !== "pending" || studioDigest(saved) !== studioDigest(pending)
    || currentJournal?.entries[entry.key]?.tokenId !== entry.tokenId
    || studioDigest(await readStageSourceFence(tx, address, loaded.source.series?.id ?? null)) !== studioDigest(loaded.source)) throw new StateConflict("the pending shot acceptance moved");
   tx.set(studioShotAcceptancePath(address, candidateId), { ...saved, state: "obsolete" });
  });
 };
 const refs = [...view.state.artifacts.values()].filter((item) => item.type === "shot-contract")
  .map(({ artifactId, revision, digest }) => ({ artifactId, revision, digest })).sort((a, b) => a.artifactId < b.artifactId ? -1 : a.artifactId > b.artifactId ? 1 : 0);
 if (studioDigest(refs) !== studioDigest(pending.shotRefs)) { await obsolete(); return; }
 const docs = await Promise.all(candidate.documents.map((doc) => readStudioArtifact(rt.db, { ...address, artifactId: doc.artifactId, revision: (doc.base?.revision ?? 0) + 1 })));
 if (docs.some((doc, index) => {
  const source = candidate.documents[index]!;
  return doc === null || doc.pointer.revision !== doc.revision.revision || doc.revision.digest !== source.content.digest
   || doc.revision.origin !== "agent_proposal" || doc.revision.proposalId !== candidateId
   || doc.revision.author.kind !== "person" || doc.revision.author.accountId !== pending.owner.accountId;
 })) { await obsolete(); return; }
 const stage = loadStudioStageRegistry().byId["shot-plan"];
 if (!await shotPlanChecksPassed(rt.db, address, view, stage) || !await acceptedJudgedChecksPassed(rt.db, address, view, pending, origin)) throw new StudioProductionWaiting();
 const binding = await stageBindingFrom(rt.db, address, loaded, stage);
 if (studioDigest(binding.artifacts) !== studioDigest(pending.shotRefs)) { await obsolete(); return; }
 const pins = await readStagePinsFence(rt.db, address, "storyboard");
 const feedback = studioDigest({ notes: await readStageNotes(rt.db, address, "storyboard"), sends: await readStageNoteSends(rt.db, address, "storyboard") });
 let studyPriceNeeded = false;
 if (pending.studiesReady) {
  // The front-door import closure must not statically load the generation engine.
  const { planStudioStudies } = await import("./intent-generation.ts");
  const plan = await planStudioStudies(rt, address, "storyboard", { assume: { callId: pending.callId, accepts: "shot-plan", sends: [] } });
  const planned = plan.kind === "jobs" ? plan.jobs.map((job) => ({ artifactId: job.input.result.artifactId, workDigest: job.workDigest })) : [];
  const studies = planned.filter((item): item is { artifactId: string; workDigest: string } => typeof item.workDigest === "string")
   .sort((a, b) => a.artifactId < b.artifactId ? -1 : a.artifactId > b.artifactId ? 1 : 0);
  studyPriceNeeded = plan.kind === "waiting" || studies.length !== planned.length || !studioShotAcceptedStudySubset(pending.studies, studies)
   || (studies.length > 0 && pending.ceilingMicros === null);
 } else {
  studyPriceNeeded = true;
 }
 const ordinaryNotes = noteStates((await readStageNotes(rt.db, address, "shot-plan")).filter(({ note }) => note.target === undefined), await readStageNoteSends(rt.db, address, "shot-plan"));
 try { assertStageNotesCanAccept(ordinaryNotes); }
 catch (error) { if (error instanceof StudioStageCallRefused && error.code === "notes_open") throw new StudioProductionWaiting(); throw error; }
 await assertStageBindingSourceCurrent(rt.db, address, loaded);
 const checked = validateStageCall({
  schemaVersion: 1, id: pending.callId, productionId: address.productionId, stageId: "shot-plan", call: "accept",
  binding, version: null, noteIds: [], actor: pending.owner, createdAt: pending.acceptedAt,
 });
 if (!checked.valid) throw new StateValueIntegrityError("the accepted shot list cannot form a stage call");
 await rt.db.transaction(async (tx) => {
  await assertStudioWorkActive(tx, address, epoch);
  const saved = await readStudioShotAcceptance(tx, address, candidateId);
  if (saved === null) throw new StateValueIntegrityError("the pending shot acceptance disappeared");
  if (saved.state === "recorded" || saved.state === "obsolete") return;
  if (studioDigest(saved) !== studioDigest(pending)) throw new StateConflict("the pending shot acceptance changed");
  if (studioDigest(await readAgentExecutor(tx, address.accountId)) !== studioDigest(pending.executor)) throw new StateConflict("the quoted executor changed");
  const currentJournal = await readStudioActJournal(tx, address);
  if (currentJournal?.entries[entry.key]?.tokenId !== entry.tokenId) throw new StudioProductionWaiting();
  if (derived !== undefined) {
   const release = await readStudioReviewedRelease(tx, address, epoch);
   if (release === null || scope === undefined || studioDigest(release) !== studioDigest(scope.release) || !studioResumeShotAcceptanceMatches(release, epoch, derived)) throw new StateConflict("the reviewed shot acceptance changed");
  }
  if (studioDigest(await readStageSourceFence(tx, address, loaded.source.series?.id ?? null)) !== studioDigest(loaded.source)
   || studioDigest(await readStagePinsFence(tx, address, "storyboard")) !== studioDigest(pins)
   || studioDigest({ notes: await readStageNotes(tx, address, "storyboard"), sends: await readStageNoteSends(tx, address, "storyboard") }) !== feedback) throw new StateConflict("the accepted shot list or its studies changed");
  const checkCalls = await loadStudioCheckCalls(tx, view.state.release!, view.checkCatalog);
  if (!await shotPlanChecksPassed(tx, address, { ...view, checkCalls }, stage)
   || !await acceptedJudgedChecksPassed(tx, address, { ...view, checkCalls }, pending, origin)) throw new StateConflict("the shot list checks changed");
  const currentCandidate = (await readStageAgentState(tx, address, "shot-plan")).candidate;
  if (studioDigest(currentCandidate) !== studioDigest(candidate)) throw new StateConflict("the accepted shot candidate changed");
  const head = await readStageCallsHead(tx, address, "shot-plan");
  const calls = await readStageCalls(tx, address, "shot-plan", head);
  const notes = noteStates((await readStageNotes(tx, address, "shot-plan")).filter(({ note }) => note.target === undefined), await readStageNoteSends(tx, address, "shot-plan", calls));
  assertStageNotesCanAccept(notes);
  if (stageCallState(calls, binding.digest) !== null || await tx.get(studioStageCallPath(address, "shot-plan", pending.callId)) !== null
   || await tx.get(studioShotAcceptanceCallPath(address, pending.callId)) !== null) throw new StateConflict("the shot acceptance already has a call");
  const writes = await prepareStageCallWrites(tx, address, {
   call: checked.value, head, now: nowOf(rt), epoch, imported: false, ceilingMicros: pending.ceilingMicros, pricedItems: pending.items, reuseBudget: true,
   requireExistingBudget: pending.slots?.some((slot) => slot.kind === "gate_instrument") === true, studyPriceNeeded,
   ...(derived === undefined ? {} : { derived }),
  });
  const recorded: StudioShotAcceptance = { ...pending, state: "recorded" };
  const link = { format: "studio-shot-acceptance-call-v1", productionId: address.productionId, callId: pending.callId, candidateId };
  assertStateMutationBudget([...writes.documents, recorded, link]);
  writes.write();
  tx.create(studioShotAcceptanceCallPath(address, pending.callId), link);
  tx.set(studioShotAcceptancePath(address, candidateId), recorded);
 });
}
export async function pinStageNote(rt: StudioRuntime, address: StudioAddress, input: {
 readonly person: StudioPerson; readonly clientViewDigest: string; readonly view: StudioStageCallView; readonly body: string;
 readonly expectedEpoch: string | null;
 readonly anchor?: StageNoteAnchor | null; readonly access?: StudioAccess; readonly targets?: StudioAnchorTargets;
 readonly candidateTarget?: NonNullable<StageNote["target"]>;
 readonly authorize?: (tx: StateTransaction) => Promise<void>;
}): Promise<{ readonly noteId: string }> {
 await checkView(rt.db, address, input.person, input.clientViewDigest, input.view, input.access);
 if (input.person.accountId !== address.accountId && (input.access?.viewer.kind !== "member" || input.authorize === undefined)) refuse("not_found", "studio production not found");
 const noteId = nextId("note"); const createdAt = iso(nowOf(rt));
 const candidate = {
  schemaVersion: 1, id: noteId, productionId: address.productionId, stageId: input.view.stageId,
  madeOn: input.candidateTarget === undefined
   ? { version: isStudioMediaAnchor(input.anchor) ? input.targets?.version ?? null : input.view.version, bindingDigest: input.view.binding.digest }
   : { version: null, bindingDigest: input.candidateTarget.digest },
  anchor: input.anchor ?? null, ...(input.candidateTarget === undefined ? {} : { target: input.candidateTarget }),
  author: input.person, body: input.body, createdAt
 };
 const checked = validateStageNote(candidate);
 if (!checked.valid) refuse("invalid_body", "a note needs 1 to 2000 characters and a valid anchor");
 return rt.db.transaction(async function pinStageNoteMutation(tx) {
  if (await isStudioProductionArchived(tx, address)) refuse("not_found", "studio production not found");
  if (input.access !== undefined) await assertStudioAccessCurrent(tx, input.access);
  if (input.expectedEpoch === undefined) throw new StateValueIntegrityError("note work epoch is required");
  await assertStudioWorkActive(tx, address, input.expectedEpoch);
  if (input.authorize !== undefined) await input.authorize(tx);
  const current = await stageContext(tx, address, input.view);
  if (input.candidateTarget === undefined) checkWaiting(input.view, current.calls, "note");
  else if (input.authorize === undefined) refuse("not_eligible", "the candidate must be checked in this transaction");
  const targets = input.targets ?? { stageId: input.view.stageId, version: input.view.version, source: null, images: [], documents: [] };
  let anchor: StageNoteAnchor | null;
  try { anchor = await validateStudioAnchor(tx, address, input.view.binding, input.anchor ?? null, targets); }
  catch (error) {
   if (error instanceof StudioAnchorRefused) refuse("invalid_body", "the anchor is not shown on this stage");
   throw error;
  }
  const head: StudioStageNotesHead = { format: STUDIO_STAGE_NOTE_HEAD_FORMAT, productionId: address.productionId, stageId: input.view.stageId, notes: [...(current.notesHead?.notes ?? []), { id: noteId, answer: false, withdrawal: false }] };
  const note = { ...checked.value, anchor };
  assertStateMutationBudget([head, note]);
  tx.create(studioStageNotePath(address, input.view.stageId, noteId), note);
  tx.set(studioStageNotesHeadPath(address, input.view.stageId), head);
  return { noteId };
 });
}
export async function withdrawStageNote(rt: StudioRuntime, address: StudioAddress, input: { readonly person: StudioPerson; readonly stageId: StageId; readonly noteId: string; readonly expectedEpoch: string | null }): Promise<{ readonly noteId: string }> {
 validStage(input.stageId); validRecord(input.noteId, "note");
 const at = iso(nowOf(rt));
 return rt.db.transaction(async (tx) => {
  if (await isStudioProductionArchived(tx, address)) refuse("not_found", "studio production not found");
  if (input.expectedEpoch === undefined) throw new StateValueIntegrityError("note work epoch is required");
  await assertStudioWorkActive(tx, address, input.expectedEpoch);
  const head = await readStageNotesHead(tx, address, input.stageId);
  const entry = head?.notes.find((item) => item.id === input.noteId);
  if (head === null || entry === undefined) refuse("not_found", "note not found");
  const records = await readStageNotes(tx, address, input.stageId, head);
  const record = records.find((item) => item.note.id === input.noteId)!;
  if (input.person.kind !== "person" || input.person.accountId !== record.note.author.accountId) refuse("not_author", "only the author can withdraw this note");
  if (entry.answer || entry.withdrawal) refuse("not_open", "this note is no longer open");
  const withdrawal: StageNoteWithdrawal = { by: input.person, at };
  const next: StudioStageNotesHead = { ...head, notes: head.notes.map((item) => item.id === input.noteId ? { ...item, withdrawal: true } : item) };
  assertStateMutationBudget([next, withdrawal]);
  tx.create(studioStageNoteWithdrawalPath(address, input.stageId, input.noteId), withdrawal);
  tx.set(studioStageNotesHeadPath(address, input.stageId), next);
  return { noteId: input.noteId };
 });
}
export async function answerStageNote(rt: StudioRuntime, address: StudioAddress, input: { readonly stageId: StageId; readonly noteId: string; readonly author: Exclude<Principal, { kind: "system" }>; readonly body: string; readonly version: number | null; readonly expectedEpoch: string | null }): Promise<{ readonly noteId: string }> {
 validStage(input.stageId); validRecord(input.noteId, "note");
 const answer = validateStageNoteAnswer({ author: input.author, body: input.body, version: input.version, createdAt: iso(nowOf(rt)) });
 if (!answer.valid) refuse("invalid_body", "an answer needs 1 to 2000 characters");
 if ((input.author.kind === "person" ? input.author.accountId : input.author.onBehalfOf) !== address.accountId) refuse("not_found", "note not found");
 return rt.db.transaction(async (tx) => {
  if (await isStudioProductionArchived(tx, address)) refuse("not_found", "studio production not found");
  if (input.expectedEpoch === undefined) throw new StateValueIntegrityError("note work epoch is required");
  await assertStudioWorkActive(tx, address, input.expectedEpoch);
  const head = await readStageNotesHead(tx, address, input.stageId);
  const entry = head?.notes.find((item) => item.id === input.noteId);
  if (head === null || entry === undefined) refuse("not_found", "note not found");
  await readStageNotes(tx, address, input.stageId, head);
  if (entry.answer || entry.withdrawal) refuse("not_open", "this note is no longer open");
  const next: StudioStageNotesHead = { ...head, notes: head.notes.map((item) => item.id === input.noteId ? { ...item, answer: true } : item) };
  assertStateMutationBudget([next, answer.value]);
  tx.create(studioStageNoteAnswerPath(address, input.stageId, input.noteId), answer.value);
  tx.set(studioStageNotesHeadPath(address, input.stageId), next);
  return { noteId: input.noteId };
 });
}
