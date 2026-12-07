import { randomBytes } from "node:crypto";
import { newStudioCallBudget, studioCallBudgetId } from "./call-budget.ts";
import type { StudioCallCeiling } from "./starts.ts";
import type { StudioPricedItem } from "./ceiling-types.ts";
import { creativeStationSchema, principalSchema, type ArtifactRef, type CreativeStation, type Principal } from "../../../../core/src/studio/common.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import { validateSeriesState } from "../../../../core/src/studio/documents/series-state.ts";
import type { StudioStageDefinition } from "../../../../core/src/studio/stage.ts";
import { validateStageCall, type StageBinding, type StageCall } from "../../../../core/src/studio/stage-call.ts";
import { validateStageNote, validateStageNoteAnswer, validateStageNoteWithdrawal, type StageNote, type StageNoteAnchor, type StageNoteAnswer, type StageNoteWithdrawal } from "../../../../core/src/studio/stage-note.ts";
import { hostedActionPath, hostedProductionPath, type Action, type Json, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { hostedActionId } from "../controller.ts";
import type { WorkflowBinding } from "../workflow-graph.ts";
import { assertStateMutationBudget, bufferedTransaction, StateValueIntegrityError } from "../state-values.ts";
import { isStudioMediaAnchor, studioAnchorShot, StudioAnchorRefused, validateStudioAnchor, type StudioAnchorTargets } from "./anchors.ts";
import { assertStudioAccessCurrent, type StudioAccess } from "./access.ts";
import { readStudioArtifact, studioArtifactFence, StudioArtifactRefused } from "./artifact-store.ts";
import { productionMedium, readStudioCommission } from "./commission-store.ts";
import { prepareStudioListeningAcceptance } from "./audio/acceptance-order.ts";
import { prepareStudioDecisionConsent, studioConsentStageHeldLine, StudioConsentFenceMoved, StudioConsentHeld, withStudioConsentClearance, writeStudioDecision, type StudioDecisionSubject } from "./audio/consent-fence.ts";
import { studioAudioPlanSources } from "./audio/plan-provenance.ts";
import { studioDigest, type StudioArtifactSnapshot, type StudioAssertionVerifier, type StudioBindingState, type StudioPerson, type StudioRuntime } from "./contract.ts";
import { iso, nowOf, readStudioHead, type StudioAddress, type StudioReader } from "./controller-core.ts";
import { loadStudioBindingState, readStudioProductionView, type StudioProductionView } from "./controller.ts";
import { studioEvidenceNodes } from "./graph.ts";
import { bindStudioJoinBindingDigest, studioJoinReelMarker, studioJoinReviewMarkers } from "./joins/gate-actions.ts";
import { stageCallState } from "./stage-call-state.ts";
import { studioTransitionsRole } from "./joins/applicability.ts";
import { prepareStudioStudyRequest, studioStudyForCall } from "./study-request.ts";
import { STUDIO_INSTRUMENTS, studioCheckOnStage, studioInstrumentOnStage } from "./instruments/index.ts";
import { isImportedState } from "./imported-kind.ts";
import { isStudioState, STUDIO_STAGE_CALL_HEAD_FORMAT, STUDIO_STAGE_NOTE_HEAD_FORMAT } from "./kind.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { STUDIO_SHOWN_DOCUMENTS } from "./shown-documents.ts";
import { readStudioPlacement } from "./projects.ts";
import { isStudioProductionArchived } from "./production-listing.ts";
import { prepareStudioActJournal, type StudioActToken } from "./act-journal-store.ts";
import { assertStudioWorkActive, StudioWorkStopped } from "./resume-hold.ts";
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
}
const bindingSources = new WeakMap<StudioStageBindingSource, BindingSourceState>();
const stageBindingStates = new WeakMap<StudioStageBinding, { readonly db: StateDatabase; readonly accountId: string; readonly productionId: string; readonly state: StudioBindingState; readonly sources: Map<string, Promise<NonNullable<StudioDecisionSubject["sources"]> | null>> }>();

function bindingSourceState(db: StateDatabase, address: StudioAddress, loaded: StudioStageBindingSource): BindingSourceState {
 const state = bindingSources.get(loaded);
 if (state === undefined || state.db !== db || state.accountId !== address.accountId || state.productionId !== address.productionId) {
  throw new StateValueIntegrityError("stage binding source belongs to another database or production");
 }
 return state;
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
 const hasPlacedChecks = includePlacedChecks && Object.values(STUDIO_INSTRUMENTS()).some((entry) => Object.values(entry.stages ?? {}).some((stages) => stages.includes(stage.id)));
 if (artifacts.length === 0 || hasPlacedChecks) {
  const view = await loaded.productionView();
  const nodes = studioEvidenceNodes(view.state, scope?.medium);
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
     const fact = placed ? { check } : { check, result: outcome["result"], available: outcome["instrumentAvailable"] ?? null };
     selectedEvidence.push({ id: `${item.evidenceId}/${instrument}/${check["check"]}/${studioDigest(fact)}`, inputDigest: item.binding.inputDigest });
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
 stageBindingStates.set(binding, { db, accountId: address.accountId, productionId: address.productionId, state: (await loaded.productionView()).state, sources: new Map() });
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
 bindingSourceState(db, address, loaded);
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
}

/** Refuses a call while its stage's review media is being prepared. */
export function assertStageCallReady(view: StudioStageCallView): void {
 if (view.notReadyLine !== undefined) throw new StudioStageCallRefused("not_ready", view.notReadyLine, view.notReadyLine);
}
export const STUDIO_PLAYER_CALL_NOT_READY =
 "It is still being prepared. You can make the call when it plays.";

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
    const head: StudioStageCallsHead = { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: address.productionId, stageId: input.view.stageId, callIds: [...(current.callsHead?.callIds ?? []), callId] };
    const imported = input.view.imported === true;
    const journal = imported ? null : await prepareStudioActJournal(tx, address, now, workFence.epoch);
    const continuation = journal === null ? null : journal.append({ kind: "stage_call", stageId: input.view.stageId, callId });
    const study = imported ? null : studioStudyForCall({ stageId: input.view.stageId, call: input.call, callId });
    const studyWrite = study === null ? null : await prepareStudioStudyRequest(tx, address, { ...study, authorizedEpoch: workFence.epoch });
    // A call whose most is not known (`"unbounded"`) records no price: nothing a null ceiling could write would limit what it starts.
    const budget = typeof input.ceilingMicros === "number" ? newStudioCallBudget(address, studioCallBudgetId("stage_call", callId), input.ceilingMicros, input.pricedItems ?? []) : null;
    const listening = !imported && input.call === "accept" && (input.view.stageId === "pages" || input.view.stageId === "bridges")
     ? await prepareStudioListeningAcceptance(tx, address, { kind: "stage_call", stageId: input.view.stageId, id: callId, budgetId: budget?.value.budgetId ?? null }) : null;
    assertStateMutationBudget([head, checked.value, ...(journal?.mutationDocuments() ?? []), ...(studyWrite?.documents ?? []), ...(budget === null ? [] : [budget.value]), ...(listening === null ? [] : [listening.value])]);
    tx.create(studioStageCallPath(address, input.view.stageId, callId), checked.value);
    if (budget !== null) tx.create(budget.path, budget.value);
    if (listening !== null) tx.set(listening.path, listening.value);
    tx.set(studioStageCallsHeadPath(address, input.view.stageId), head);
    journal?.write();
    studyWrite?.write(tx);
    return { callId, continuation, epoch: workFence.epoch };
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
