import { creativeStationSchema, type ArtifactRef, type Principal, type StudioMedium } from "../../../../core/src/studio/common.ts";
import { validateStageNoteAnswer, validateStageNoteWithdrawal, type StageNoteAnchor } from "../../../../core/src/studio/stage-note.ts";
import type { StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget, StateValueIntegrityError } from "../state-values.ts";
import { assertStudioAccessCurrent, StudioAccessRefused, type StudioAccess } from "./access.ts";
import { isStudioMediaAnchor } from "./anchors.ts";
import { readStageAgentState, studioCandidateTargetDigest } from "./agent-records.ts";
import { readStudioCommission } from "./commission-store.ts";
import { studioArtifactPointerPath, studioDigest, type StudioPerson, type StudioRuntime } from "./contract.ts";
import type { StudioReader } from "./controller-core.ts";
import { studioReviewMediaFrom, studioViewingDigests } from "./review-media.ts";
import { loadStudioReviewState, type StudioReviewState } from "./review.ts";
import { readStudioReviewRefusals } from "./review-refusals.ts";
import { assertStudioWorkActive } from "./resume-hold.ts";
import { readScopedStudioStageView, studioReviewMediaEligible, studioReviewVersionEligible, studioVisibleStages, type StudioOwnerAgentGrants } from "./scope.ts";
import {
  readStageCalls, readStageCallsHead, readStageNotes, readStageNotesHead, readStageSourceFence,
  stageCallFence, studioStageNoteAnswerPath, studioStageNotesHeadPath, studioStageNoteWithdrawalPath,
  type StageId, type StudioStageCallView,
} from "./stage-calls.ts";
import { studioShownDocumentAllowed } from "./shown-documents.ts";
import { effectiveStageDefinition, loadStudioStageRegistry } from "./stage-registry.ts";
import { studioDayMonth, type StageLink, type StudioStageNote, type StudioStageViewOptions } from "./stage-view.ts";
import type { StudioReads } from "./views.ts";

export interface StudioNotesCallsView {
  readonly productionId: string;
  readonly items: readonly (
    | { readonly kind: "note"; readonly at: string; readonly stage: StageLink; readonly note: StudioStageNote }
    | { readonly kind: "call"; readonly at: string; readonly when: string; readonly stage: StageLink; readonly text: string }
  )[];
}
export interface StudioHistoryView {
  readonly productionId: string;
  readonly groups: readonly { readonly stage: StageLink; readonly versions: readonly { readonly version: number; readonly date: string; readonly summary: string; readonly by: string }[] }[];
}
export type StudioReviewRefusalCode = "not_found" | "view_changed" | "not_allowed" | "already_answered" | "not_open" | "not_author" | "invalid_body";
export class StudioReviewRefused extends Error {
  constructor(readonly code: StudioReviewRefusalCode) { super(code); this.name = "StudioReviewRefused"; }
}

const NOTE_ID = /^note_[A-Za-z0-9_-]{1,123}$/;

/** The only shown references are those on a current review the member's role can see. */
function shownDocuments(access: StudioAccess, review: StudioReviewState, medium: StudioMedium): readonly ArtifactRef[] {
  if (access.viewer.kind === "owner" || access.viewer.role === "delegate") return [];
  const role = access.viewer.role;
  const registry = loadStudioStageRegistry();
  const direct = studioVisibleStages(registry, access.viewer, [], medium);
  const humans = new Set(registry.inPhaseOrder.flatMap((stage) => {
    const definition = medium === "audio" ? effectiveStageDefinition(registry, stage.id, { medium, form: null, story: null }).definition : stage;
    return direct.has(stage.id) && definition.decision !== null ? [definition.decision.humanStage] : [];
  }));
  const current = new Set(Object.values(review.head?.current ?? {}));
  return review.versions.filter((record) => current.has(record.version.version) && humans.has(record.version.stage)
    && studioReviewVersionEligible(record.version, role, access.person.accountId))
    .flatMap((record) => record.version.workingDocumentsShown.filter((ref) =>
      medium !== "audio" || studioShownDocumentAllowed(record.version.stage, ref.artifactId)));
}

/** The same scope check runs on the writer's transaction snapshot. */
export async function assertStudioNoteStageAccess(reader: StudioReader, access: StudioAccess, stageId: StageId): Promise<void> {
  await assertStudioAccessCurrent(reader, access);
  if (!creativeStationSchema.safeParse(stageId).success) throw new StudioAccessRefused();
  if (access.viewer.kind === "owner" || access.viewer.role === "delegate") return;
  const [review, commission] = await Promise.all([loadStudioReviewState(reader, access.address), readStudioCommission(reader, access.address)]);
  const medium = commission?.medium ?? "picture";
  const visible = studioVisibleStages(loadStudioStageRegistry(), access.viewer, shownDocuments(access, review, medium), medium);
  if (!visible.has(stageId)) throw new StudioAccessRefused();
}

/** The scoped read and the writer compare the same underlying stage fence. */
export async function assertStudioReviewFence(reader: StudioReader, access: StudioAccess, view: StudioStageCallView): Promise<void> {
  const [calls, notes, source] = await Promise.all([
    readStageCallsHead(reader, access.address, view.stageId),
    readStageNotesHead(reader, access.address, view.stageId),
    readStageSourceFence(reader, access.address, view.fence.source.series?.id ?? null),
  ]);
  if (view.binding.digest !== studioDigest({ artifacts: view.binding.artifacts, evidence: view.binding.evidence })
    || studioDigest(stageCallFence(view.binding, calls, notes, source)) !== studioDigest(view.fence)) throw new StudioReviewRefused("view_changed");
}

/** Recheck a projected media note's eligibility against the transaction snapshot. */
export async function assertStudioMemberMediaNoteAccess(reader: StudioReader, access: StudioAccess,
  anchor: StageNoteAnchor | null, version: number | null, sourceStage: StageId | null): Promise<void> {
  if (access.viewer.kind === "owner" || !isStudioMediaAnchor(anchor)) return;
  if (version === null || sourceStage === null) throw new StudioReviewRefused("not_found");
  const [review, media] = await Promise.all([
    loadStudioReviewState(reader, access.address), studioReviewMediaFrom(reader, access.address, sourceStage, version),
  ]);
  if (media === null || media.state.state !== "finished"
    || !studioReviewMediaEligible(review, access.viewer.role, access.person.accountId, studioViewingDigests(media))) {
    throw new StudioReviewRefused("not_found");
  }
}

/** Must be called before any writes in the caller's transaction. */
export async function writeStudioNoteAnswer(tx: StateTransaction, access: StudioAccess, input: {
  readonly stageId: StageId; readonly noteId: string; readonly body: string; readonly at: string; readonly view: StudioStageCallView;
  readonly expectedEpoch: string | null;
}): Promise<{ readonly noteId: string }> {
  if (!NOTE_ID.test(input.noteId) || input.view.stageId !== input.stageId) throw new StudioReviewRefused("not_found");
  await assertStudioNoteStageAccess(tx, access, input.stageId);
  if (input.expectedEpoch === undefined) throw new StateValueIntegrityError("note work epoch is required");
  await assertStudioWorkActive(tx, access.address, input.expectedEpoch);
  await assertStudioReviewFence(tx, access, input.view);
  const head = await readStageNotesHead(tx, access.address, input.stageId);
  const entry = head?.notes.find((item) => item.id === input.noteId);
  if (head === null || entry === undefined) throw new StudioReviewRefused("not_found");
  const record = (await readStageNotes(tx, access.address, input.stageId, head)).find((item) => item.note.id === input.noteId);
  if (record === undefined) throw new StudioReviewRefused("not_found");
  if (record.note.target !== undefined && access.viewer.kind !== "owner") throw new StudioReviewRefused("not_found");
  if (record.note.target !== undefined) {
    const candidate = (await readStageAgentState(tx, access.address, input.stageId)).candidate;
    if (candidate === null || (candidate.state !== "current" && candidate.state !== "sent_back")
      || candidate.candidateId !== record.note.target.candidateId || studioCandidateTargetDigest(candidate) !== record.note.target.digest) {
      throw new StudioReviewRefused("view_changed");
    }
  }
  if (access.viewer.kind !== "owner" && access.viewer.role !== "delegate" && record.note.author.accountId !== access.person.accountId) throw new StudioReviewRefused("not_allowed");
  if (entry.withdrawal) throw new StudioReviewRefused("not_open");
  if (entry.answer) throw new StudioReviewRefused("already_answered");
  const answer = validateStageNoteAnswer({ author: access.person, body: input.body, version: null, createdAt: input.at });
  if (!answer.valid) throw new StudioReviewRefused("invalid_body");
  const next = { ...head, notes: head.notes.map((item) => item.id === input.noteId ? { ...item, answer: true } : item) };
  assertStateMutationBudget([next, answer.value]);
  tx.create(studioStageNoteAnswerPath(access.address, input.stageId, input.noteId), answer.value);
  tx.set(studioStageNotesHeadPath(access.address, input.stageId), next);
  return { noteId: input.noteId };
}

/** Withdrawal remains the author's act, including for the production owner. */
export async function writeStudioNoteWithdrawal(tx: StateTransaction, access: StudioAccess, input: {
  readonly stageId: StageId; readonly noteId: string; readonly at: string;
  readonly expectedEpoch: string | null;
  readonly visibleMedia?: { readonly sourceStage: StageId; readonly version: number; readonly anchor: StageNoteAnchor };
}): Promise<{ readonly noteId: string }> {
  if (!NOTE_ID.test(input.noteId)) throw new StudioReviewRefused("not_found");
  await assertStudioNoteStageAccess(tx, access, input.stageId);
  if (input.expectedEpoch === undefined) throw new StateValueIntegrityError("note work epoch is required");
  await assertStudioWorkActive(tx, access.address, input.expectedEpoch);
  const head = await readStageNotesHead(tx, access.address, input.stageId);
  const entry = head?.notes.find((item) => item.id === input.noteId);
  if (head === null || entry === undefined) throw new StudioReviewRefused("not_found");
  const record = (await readStageNotes(tx, access.address, input.stageId, head)).find((item) => item.note.id === input.noteId);
  if (record === undefined) throw new StudioReviewRefused("not_found");
  if (access.viewer.kind === "member" && isStudioMediaAnchor(record.note.anchor)) {
    const visible = input.visibleMedia;
    if (visible === undefined || visible.version !== record.note.madeOn.version
      || studioDigest(visible.anchor) !== studioDigest(record.note.anchor)) throw new StudioReviewRefused("not_found");
    await assertStudioMemberMediaNoteAccess(tx, access, record.note.anchor, record.note.madeOn.version, visible.sourceStage);
  }
  if (record.note.target !== undefined && access.viewer.kind !== "owner") throw new StudioReviewRefused("not_found");
  if (record.note.author.accountId !== access.person.accountId) throw new StudioReviewRefused("not_author");
  if (entry.answer || entry.withdrawal) throw new StudioReviewRefused("not_open");
  const withdrawal = validateStageNoteWithdrawal({ by: access.person, at: input.at });
  if (!withdrawal.valid) throw new StudioReviewRefused("invalid_body");
  const next = { ...head, notes: head.notes.map((item) => item.id === input.noteId ? { ...item, withdrawal: true } : item) };
  assertStateMutationBudget([next, withdrawal.value]);
  tx.create(studioStageNoteWithdrawalPath(access.address, input.stageId, input.noteId), withdrawal.value);
  tx.set(studioStageNotesHeadPath(access.address, input.stageId), next);
  return { noteId: input.noteId };
}

async function actorWords(reader: StudioReader, access: StudioAccess, actor: Principal): Promise<string> {
  if (actor.kind !== "person" || actor.accountId === access.person.accountId) return "";
  if (access.viewer.kind === "member") return " by another reviewer";
  const account = await reader.get<{ readonly format?: unknown; readonly email?: unknown }>(`studioAccounts/${actor.accountId}`);
  return ` by ${account?.format === "studio-account-v1" && typeof account.email === "string" ? account.email : "a person"}`;
}

export async function readStudioNotesCalls(rt: StudioRuntime, access: StudioAccess, reads: StudioReads,
  ownerAgentGrants: StudioOwnerAgentGrants, timeZone = "UTC"): Promise<StudioNotesCallsView> {
  const registry = loadStudioStageRegistry();
  const snapshot = await rt.db.transaction(async (tx) => {
    await assertStudioAccessCurrent(tx, access);
    const [review, commission] = await Promise.all([loadStudioReviewState(tx, access.address), readStudioCommission(tx, access.address)]);
    const medium = commission?.medium ?? "picture";
    const visible = studioVisibleStages(registry, access.viewer, shownDocuments(access, review, medium), medium);
    const stages = registry.inPhaseOrder.filter((stage) => visible.has(stage.id)
      && !(access.viewer.kind === "member" && access.viewer.role === "screener" && stage.id !== "screening"))
      .map((stage) => medium === "audio" ? effectiveStageDefinition(registry, stage.id, { medium, form: null, story: null }).definition : stage);
    const records = await Promise.all(stages.map(async (stage) => {
      const [notesHead, callsHead] = await Promise.all([readStageNotesHead(tx, access.address, stage.id), readStageCallsHead(tx, access.address, stage.id)]);
      const calls = await readStageCalls(tx, access.address, stage.id, callsHead);
      const notes = (await readStageNotes(tx, access.address, stage.id, notesHead)).filter(({ note }) => note.target === undefined);
      return { stage, notesHead, callsHead, calls, notes };
    }));
    const refusals = access.viewer.kind === "owner" ? await readStudioReviewRefusals(tx, access.address) : null;
    return { review, records, refusals };
  });
  const options: StudioStageViewOptions = { reads, hasPasskey: true, timeZone };
  const items: StudioNotesCallsView["items"][number][] = [];
  const stageFences: ((reader: StudioReader) => Promise<void>)[] = [];
  for (const record of snapshot.records) {
    const stage = { id: record.stage.id, label: record.stage.label };
    const view = record.notes.length > 0 || (access.viewer.kind === "member" && record.calls.length > 0)
      ? await readScopedStudioStageView(rt, access, stage.id, options, ownerAgentGrants, (fence) => stageFences.push(fence)) : null;
    if (view !== null && record.notes.length > 0) {
      for (const note of view.notes) {
        if (!record.notes.some((stored) => stored.note.id === note.id && stored.note.createdAt === note.createdAt)) throw new StudioReviewRefused("view_changed");
        items.push({ kind: "note", at: note.createdAt, stage, note });
      }
      if (access.viewer.kind === "owner" && view.notes.length !== record.notes.length) throw new StudioReviewRefused("view_changed");
    }
    for (const call of record.calls) {
      if (access.viewer.kind === "member" && (view === null || (call.version === null
        ? view.version === null || view.made.kind === "player"
        : !view.versions.some((version) => version.version === call.version)))) continue;
      const day = studioDayMonth(call.createdAt, timeZone);
      const who = await actorWords(rt.db, access, call.actor);
      items.push({
        kind: "call", at: call.createdAt, when: day, stage,
        text: `${stage.label}: ${call.call === "accept" ? "accepted" : "sent back"}${who}, ${day}`
      });
    }
    if (record.stage.decision !== null) {
      for (const version of snapshot.review.versions) for (const decision of version.decisions) {
        if (access.viewer.kind === "member" && !studioReviewVersionEligible(version.version, access.viewer.role, access.person.accountId)) continue;
        if (decision.stage !== record.stage.decision.humanStage || decision.decision === undefined) continue;
        const day = studioDayMonth(decision.createdAt, timeZone);
        const who = await actorWords(rt.db, access, decision.actor);
        items.push({
          kind: "call", at: decision.createdAt, when: day, stage,
          text: `${stage.label}: ${decision.decision === "approve" ? "accepted" : "sent back"} with a passkey${who}, ${day}`
        });
      }
      for (const refusal of snapshot.refusals?.refusals ?? []) {
        if (refusal.stage !== record.stage.decision.humanStage) continue;
        const day = studioDayMonth(refusal.at, timeZone);
        const who = await actorWords(rt.db, access, refusal.actor);
        const what = refusal.code === "version_superseded" ? "on an earlier version was refused" : "was refused because what it covered had changed";
        items.push({ kind: "call", at: refusal.at, when: day, stage, text: `${stage.label}: a call${who} ${what}, ${day}` });
      }
    }
  }
  await rt.db.transaction(async (tx) => {
    await assertStudioAccessCurrent(tx, access);
    const review = await loadStudioReviewState(tx, access.address);
    if (studioDigest(review) !== studioDigest(snapshot.review)) throw new StudioReviewRefused("view_changed");
    if (snapshot.refusals !== null && studioDigest(await readStudioReviewRefusals(tx, access.address)) !== studioDigest(snapshot.refusals)) throw new StudioReviewRefused("view_changed");
    for (const record of snapshot.records) {
      const [notes, calls] = await Promise.all([readStageNotesHead(tx, access.address, record.stage.id), readStageCallsHead(tx, access.address, record.stage.id)]);
      if (studioDigest(notes) !== studioDigest(record.notesHead) || studioDigest(calls) !== studioDigest(record.callsHead)) throw new StudioReviewRefused("view_changed");
    }
    for (const assertCurrent of stageFences) await assertCurrent(tx);
  });
  items.sort((a, b) => b.at.localeCompare(a.at));
  return { productionId: access.address.productionId, items };
}

export async function readStudioHistory(rt: StudioRuntime, access: StudioAccess, reads: StudioReads,
  ownerAgentGrants: StudioOwnerAgentGrants, timeZone = "UTC"): Promise<StudioHistoryView> {
  if (access.viewer.kind === "member" && access.viewer.role !== "delegate") throw new StudioAccessRefused();
  await rt.db.transaction((tx) => assertStudioAccessCurrent(tx, access));
  const options: StudioStageViewOptions = { reads, hasPasskey: true, timeZone };
  const groups: StudioHistoryView["groups"][number][] = [];
  const stageFences: ((reader: StudioReader) => Promise<void>)[] = [];
  for (const stage of loadStudioStageRegistry().inPhaseOrder) {
    if (stage.artifacts.primary === null) continue;
    const pointer = await rt.db.get(studioArtifactPointerPath(access.address.accountId, access.address.productionId, stage.artifacts.primary));
    if (pointer === null) continue;
    const view = await readScopedStudioStageView(rt, access, stage.id, options, ownerAgentGrants, (fence) => stageFences.push(fence));
    if (view.versions.length === 0) continue;
    groups.push({
      stage: { id: stage.id, label: stage.label }, versions: view.versions.map((version) => ({
        version: version.version, date: version.when, summary: version.summary, by: version.by,
      }))
    });
  }
  await rt.db.transaction(async (tx) => {
    await assertStudioAccessCurrent(tx, access);
    for (const assertCurrent of stageFences) await assertCurrent(tx);
  });
  return { productionId: access.address.productionId, groups };
}
