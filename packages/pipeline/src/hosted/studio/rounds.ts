import type { HumanStage, Role, StudioMedium } from "../../../../core/src/studio/common.ts";
import type { StudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import type { StudioReviewOutcome, StudioReviewVersion } from "../../../../core/src/studio/review.ts";
import type { Json, StateDatabase, StateTransaction } from "../production-state.ts";
import { canonicalStateJson } from "../state-values.ts";
import { assertStudioAccessCurrent, studioAccessFrom, StudioAccessRefused, type StudioAccess } from "./access.ts";
import { studioAnchorShot } from "./anchors.ts";
import { CUT_UNIT, DELIVER_UNIT, INTENT_UNIT, shotUnit, studioDigest, studioReviewConsumedPath, studioSubjectKey, studioUnitOf, type StudioAssertionVerifier, type StudioPerson, type StudioRuntime, type StudioSubject, type StudioUnitRef } from "./contract.ts";
import { readStudioWorkFence } from "./resume-hold.ts";
import { readStudioLiveReviewBindings, type StudioOpeningInput, type StudioProductionView } from "./controller.ts";
import type { StudioAddress, StudioClockOptions } from "./controller-core.ts";
import { resolveStudioSelector, studioBoundInputs, studioDecisionBinding, studioGateBinding } from "./graph.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { studioReviewMediaFor, studioViewingDigests, type StudioReviewMediaRead } from "./review-media.ts";
import { loadStudioReviewState, prepareStudioDecision, readStudioReviewChallenge, recordStudioDecision, reviewTargetsOf, StudioDecisionRefused, studioCurrentVersion, studioEligibility, studioReviewSequence, type PreparedStudioDecision, type StudioDecisionWritePreparation, type StudioReviewState, type StudioReviewVersionRecord, type StudioVectorItem } from "./review.ts";
import { HUMAN_CURRENCY_KEYS } from "./human-currency.ts";
import type { RecordStudioDecisionOptions } from "./review.ts";
import { deliverReviewNotices, reviewNoticeSenderOf, withReviewNoticeRecord } from "./review-notices.ts";
import { currentBinding, currentItems, snapshotDatabase } from "./round-currency.ts";
import { assertStageNotesCanAccept, loadStageBindingSource, noteStates, readStageCalls, readStageCallsHead, readStageNoteSends, readStageNotes, readStageNotesHead, readStageSourceFence, StudioStageCallRefused, type StageId, type StudioDecisionCall, type StudioNoteState, type StudioStageCallsHead, type StudioStageNotesHead, type StudioStageSourceFence } from "./stage-calls.ts";
import { studioDecisionConsentError, studioDecisionReviewSource } from "./stage-calls.ts";
import { assertStudioConsentFence, prepareStudioDecisionConsent, type StudioConsentFence } from "./audio/consent-fence.ts";
import { STUDIO_DEPENDENCY_GRAPH } from "./dependency-graph.ts";
import { loadStudioStageRegistry } from "./stage-registry.ts";
import { studioVisibleStages } from "./scope.ts";
import type { StudioLineLink } from "./stage-view.ts";
import { studioShownDocuments } from "./shown-documents.ts";
import type { StudioReads } from "./views.ts";

export { STUDIO_SHOWN_DOCUMENTS, studioShownDocuments } from "./shown-documents.ts";

/** The opener is always given the work epoch the opening is bound to: a version never opens under an epoch it was not asked under. */
export type StudioRoundOpener = (db: StateDatabase, address: StudioAddress, input: StudioOpeningInput, options: { readonly clock?: () => number; readonly expectedEpoch: string | null }) => Promise<StudioReviewVersion>;
export interface StudioRoundStage {
  readonly stageId: StageId;
  readonly humanStage: HumanStage;
  readonly subject: StudioSubject;
  readonly open: StudioRoundOpener;
  readonly opensAtCall: boolean;
  /** When the page shows another stage's timed media, name its stage and current version artifact. */
  readonly reviewMedia?: { readonly stageId: StageId; readonly artifactId: string };
  readonly priorReviewMedia?: { readonly stageId: StageId; readonly artifactId: string };
  /** A digest of what the caller shows beside the round (the escalation's choices and their ceilings). The round's view digest covers it, so a call is prepared and recorded only on the same one. */
  readonly binds?: string;
  /**
   * Reviewers who stand apart from the work. Nobody who decided another stage of this production decides this one, whatever
   * grant they hold today (an approver who approved and was withdrawn is not a screener), and only a person the opened
   * version names may decide it: a person added after it opened cannot play its media, so they could not have watched it.
   */
  readonly independent?: true;
}
export interface StudioRoundView {
  readonly ready: boolean;
  readonly why: string | null;
  readonly viewDigest: string;
  readonly current: StudioDecisionCall | null;
  readonly version: StudioReviewVersion | null;
  readonly decided: { readonly count: number; readonly of: number; readonly line: string } | null;
  readonly invite: StudioLineLink | null;
}
export class StudioRoundRefused extends Error {
  constructor(readonly code: "not_found" | "not_ready" | "view_changed" | "note_required" | "note_unpinned" | "invalid_payload", message: string) {
    super(message); this.name = "StudioRoundRefused";
  }
}

/**
 * Eligibility is the live policy's decision, including the exclusion of owners and approvers from screening. `apart` names
 * accounts that are never listed, whatever they hold: an independent round passes everyone who decided another stage.
 */
export function studioEligibleReviewers(policy: StudioPolicySnapshot, humanStage: HumanStage, accountId: string, apart: ReadonlySet<string> = new Set()): StudioReviewVersion["eligibleReviewersByRole"] {
  const reviewers: Partial<Record<Role, StudioPerson[]>> = {};
  for (const membership of policy.memberships) {
    const person = membership.principal;
    if (person.kind !== "person" || apart.has(person.accountId)) continue;
    const eligibility = studioEligibility(policy, person, humanStage, accountId);
    if (eligibility === null || eligibility.role !== membership.role) continue;
    const list = reviewers[eligibility.role] ?? [];
    if (!list.some((item) => item.accountId === person.accountId)) list.push(person);
    reviewers[eligibility.role] = list;
  }
  return reviewers;
}

/** The accounts that decided any stage of this production other than `humanStage`. */
function decidersOutside(review: StudioReviewState, humanStage: HumanStage): ReadonlySet<string> {
  return new Set(review.versions.filter((record) => record.version.stage !== humanStage)
    .flatMap((record) => record.decisions.filter((decision) => decision.decision !== undefined).map((decision) => decision.actor.accountId)));
}

/** The accounts a version names, sorted. */
function rosterOf(reviewers: StudioReviewVersion["eligibleReviewersByRole"]): readonly string[] {
  return [...new Set(Object.values(reviewers).flatMap((list) => (list ?? []).flatMap((person) => person.kind === "person" ? [person.accountId] : [])))].sort();
}

/** The people the round's version names: the live policy's, less (for an independent round) anyone who decided another stage of this production. */
function reviewersOf(round: StudioRoundStage, policy: StudioPolicySnapshot, review: StudioReviewState, accountId: string): StudioReviewVersion["eligibleReviewersByRole"] {
  return studioEligibleReviewers(policy, round.humanStage, accountId, round.independent === true ? decidersOutside(review, round.humanStage) : undefined);
}

/**
 * An independent round is decided only by a person its opened version names who is also named now. The version names the live
 * policy's people less anyone who decided another stage of this production (`reviewersOf`), so a person who approved, was
 * withdrawn and was invited again is not named, and a person added after it opened is not named until it opens again. The
 * frozen version alone is not enough: a person it names who has since decided another stage (the only named screener, withdrawn,
 * who approved as an approver and came back as a screener) or been withdrawn is not named now, so they never sign it.
 */
function independentReviewer(round: StudioRoundStage, record: StudioReviewVersionRecord | null, person: StudioPerson, live: readonly string[]): boolean {
  if (round.independent !== true || person.kind !== "person") return true;
  return live.includes(person.accountId) && (record === null || rosterOf(record.version.eligibleReviewersByRole).includes(person.accountId));
}
export function studioStillVector(input: {
  readonly currentShotIds: readonly string[];
  readonly notes: readonly { readonly id: string; readonly body: string; readonly shotId: string | null; readonly open: boolean }[];
  readonly call: "accept" | "send_back";
}): { readonly vector: readonly StudioVectorItem[]; readonly sentNoteIds: readonly string[] } | { readonly refused: "note_unpinned" | "note_required" } {
  const open = input.notes.filter((note) => note.open);
  const ids = [...new Set(input.currentShotIds)].sort();
  if (input.call === "accept") {
    if (open.length !== 0) throw new StudioStageCallRefused("notes_open", "Each open note needs an answer, or withdraw it, before you accept.");
    return { vector: ids.map((shotId) => ({ shotId, decision: "approve" })), sentNoteIds: [] };
  }
  if (open.length === 0) return { refused: "note_required" };
  if (open.some((note) => note.shotId === null || !ids.includes(note.shotId))) return { refused: "note_unpinned" };
  return {
    vector: ids.map((shotId): StudioVectorItem => {
      const notes = open.filter((note) => note.shotId === shotId);
      return notes.length === 0 ? { shotId, decision: "approve" } : { shotId, decision: "reject", reason: notes.map((note) => note.body).join("\n\n") };
    }),
    sentNoteIds: open.map((note) => note.id),
  };
}

async function accessFor(tx: StateTransaction, address: StudioAddress, person: StudioPerson): Promise<StudioAccess> {
  if (person.kind !== "person") throw new StudioAccessRefused();
  const account = await tx.get<{ readonly format?: unknown; readonly email?: unknown }>(`studioAccounts/${person.accountId}`);
  if (account?.format !== "studio-account-v1" || typeof account.email !== "string") throw new StudioAccessRefused();
  const access = await studioAccessFrom(tx, { accountId: person.accountId, email: account.email }, address.productionId);
  if (access.address.accountId !== address.accountId || access.address.productionId !== address.productionId) throw new StudioAccessRefused();
  await assertStudioAccessCurrent(tx, access);
  return access;
}

function canDecide(access: StudioAccess, policy: StudioPolicySnapshot, round: StudioRoundStage, medium: StudioMedium): boolean {
  if (studioEligibility(policy, access.person, round.humanStage, access.address.accountId) === null) return false;
  if (access.viewer.kind === "owner") return true;
  if (access.viewer.role === "delegate") return false;
  const direct = studioVisibleStages(loadStudioStageRegistry(), access.viewer, [], medium);
  return direct.has(round.stageId) && (access.viewer.role !== "screener" || round.humanStage === "screening");
}

/** The media target is the copy the person is shown for this medium. */
export function studioRoundMediaTarget(round: StudioRoundStage, medium: StudioMedium): { readonly stageId: StageId; readonly artifactId: string } | null {
  if (round.reviewMedia !== undefined) return round.reviewMedia;
  if (round.humanStage === "screening") return { stageId: medium === "audio" ? "screening" : "animatic", artifactId: "animatic" };
  if (round.humanStage === "take") return { stageId: "takes", artifactId: "reel/takes" };
  if (round.humanStage === "cut") return { stageId: "cut", artifactId: "edit-decision" };
  return null;
}

interface RoundMediaSnapshot {
  readonly required: boolean;
  readonly target: { readonly stageId: StageId; readonly version: number } | null;
  readonly read: StudioReviewMediaRead | null;
}
async function mediaOf(db: StateDatabase, address: StudioAddress, round: StudioRoundStage, production: StudioProductionView, bound: readonly string[] | null = null): Promise<RoundMediaSnapshot> {
  const target = studioRoundMediaTarget(round, production.state.medium ?? "picture");
  if (target === null) return { required: false, target: null, read: null };
  const artifact = production.state.artifacts.get(target.artifactId);
  if (artifact === undefined) return { required: true, target: null, read: null };
  const resolved = { stageId: target.stageId, version: artifact.revision };
  const read = await studioReviewMediaFor(db, address, resolved.stageId, resolved.version);
  if (bound !== null && round.priorReviewMedia?.artifactId === target.artifactId
    && canonicalStateJson(read === null ? [] : studioViewingDigests(read)) !== canonicalStateJson(bound)) {
    const prior = { stageId: round.priorReviewMedia.stageId, version: artifact.revision };
    const previous = await studioReviewMediaFor(db, address, prior.stageId, prior.version);
    if (previous !== null && canonicalStateJson(studioViewingDigests(previous)) === canonicalStateJson(bound)) {
      return { required: true, target: prior, read: previous };
    }
  }
  return { required: true, target: resolved, read };
}

function currentRound(review: StudioReviewState, round: StudioRoundStage): StudioReviewVersionRecord | null {
  if (round.humanStage !== "still" && round.humanStage !== "take") return studioCurrentVersion(review, round.humanStage, round.subject);
  if (round.subject.kind === "shot") return studioCurrentVersion(review, round.humanStage, round.subject);
  const candidates = review.versions.filter((record) => record.version.stage === round.humanStage && record.version.round !== undefined && currentItems(review, record).length > 0);
  return candidates.find((record) => currentItems(review, record).some((shotId) => !record.decisions.some((decision) => decision.subject.kind === "shot" && decision.subject.shotId === shotId)))
    ?? candidates.at(-1) ?? null;
}

/** The opener's binding and resolved inputs, including revisions when content bytes did not change. */
function liveRoundInputs(production: StudioProductionView, round: StudioRoundStage, record: StudioReviewVersionRecord | null, items: readonly string[]) {
  const state = production.state;
  const targets: readonly StudioSubject[] = record?.version.round === undefined
    ? [round.subject] : items.map((shotId) => ({ kind: "shot", shotId }));
  return targets.map((subject) => {
    const stage = round.humanStage;
    let unit: StudioUnitRef | null = null;
    let gate: "greenlight" | "screening" | "still" | "review" | "cut_lock" | "package" | null = null;
    if (stage === "board" || stage === "plan") { unit = INTENT_UNIT; gate = "greenlight"; }
    else if (stage === "screening") { unit = INTENT_UNIT; gate = "screening"; }
    else if (stage === "cut") { unit = CUT_UNIT; gate = "cut_lock"; }
    else if (stage === "package") { unit = DELIVER_UNIT; gate = "package"; }
    else if ((stage === "still" || stage === "take") && subject.kind === "shot") {
      unit = shotUnit(subject.shotId); gate = stage === "still" ? "still" : "review";
    }
    const binding = stage === "escalation" || stage === "cut" || stage === "package" ? studioDecisionBinding(state, stage, subject)
      : unit === null || gate === null ? null : studioGateBinding(state, unit, gate);
    const selectors: string[] = stage === "escalation"
      ? STUDIO_DEPENDENCY_GRAPH().decisions.filter((item) => item.stage === stage && item.subject === subject.kind)
        .flatMap((item) => studioBoundInputs(state, item).map((input) => input.selector))
      : STUDIO_DEPENDENCY_GRAPH().evidence.filter((item) => unit !== null && item.unitKind === unit.kind && item.gate === gate)
        .flatMap((item) => studioBoundInputs(state, item).map((input) => input.selector));
    const params = unit?.params ?? (subject.kind === "shot" ? { shotId: subject.shotId } : {});
    const inputs = [...new Set(selectors)].sort().map((selector) => {
      const resolved = resolveStudioSelector(state, selector, params);
      if ("unavailable" in resolved) return { selector, unavailable: resolved.unavailable };
      return {
        selector, entries: resolved.entries.map((entry) => ({
          ...entry, revision: state.artifacts.get(entry.id)?.revision ?? state.series?.artifacts.get(entry.id)?.revision ?? null,
        }))
      };
    });
    return { subject, binding: binding === null ? null : binding.ok ? binding.binding : { unavailable: binding.reasons }, inputs };
  });
}

/**
 * What stands for a round, read in the same snapshot as its view: the people the live policy names (`live`) and the version
 * names (`frozen`), the version and how many decisions it holds (a signature stands whoever signed it, named now or not), and
 * whether that version is current for the production as it is now.
 */
export interface StudioRoundStanding {
  readonly live: readonly string[];
  readonly frozen: readonly string[] | null;
  readonly current: StudioRoundCurrent;
  readonly versionCurrent: boolean;
}

interface RoundSnapshot {
  readonly view: StudioRoundView;
  readonly access: StudioAccess;
  readonly eligible: boolean;
  readonly notes: readonly StudioNoteState[];
  readonly items: readonly string[];
  readonly fence: string;
  readonly source: StudioStageSourceFence;
  readonly noteHead: StudioStageNotesHead | null;
  readonly callHead: StudioStageCallsHead | null;
  readonly stageId: StageId;
  readonly media: RoundMediaSnapshot;
  readonly standing: StudioRoundStanding;
  readonly consent: StudioConsentFence;
}

async function assertRoundFence(tx: StateTransaction, address: StudioAddress, source: StudioStageSourceFence, media: RoundMediaSnapshot): Promise<void> {
  const current = await readStageSourceFence(tx, address, source.series?.id ?? null);
  if (studioDigest(current) !== studioDigest(source)) throw new StudioRoundRefused("view_changed", "The review changed since it was shown.");
  if (media.target !== null) {
    const currentMedia = await studioReviewMediaFor(snapshotDatabase(tx), address, media.target.stageId, media.target.version);
    if (studioDigest(currentMedia) !== studioDigest(media.read)) throw new StudioRoundRefused("view_changed", "The review copy changed since it was shown.");
  }
}

async function assertRoundSnapshot(tx: StateTransaction, address: StudioAddress, snapshot: RoundSnapshot, approve = false, clock: () => number = Date.now): Promise<void> {
  if (approve) {
    try { await assertStudioConsentFence(tx, address, new Date(clock()).toISOString(), snapshot.consent); }
    catch (error) { studioDecisionConsentError(error); }
  }
  await assertStudioAccessCurrent(tx, snapshot.access);
  await assertRoundFence(tx, address, snapshot.source, snapshot.media);
  const [notes, calls] = await Promise.all([readStageNotesHead(tx, address, snapshot.stageId), readStageCallsHead(tx, address, snapshot.stageId)]);
  if (studioDigest(notes) !== studioDigest(snapshot.noteHead) || studioDigest(calls) !== studioDigest(snapshot.callHead)) {
    throw new StudioRoundRefused("view_changed", "The notes changed since the review was shown.");
  }
}

async function roundSnapshot(rt: StudioRuntime, address: StudioAddress, person: StudioPerson, round: StudioRoundStage, reads: StudioReads): Promise<RoundSnapshot> {
  const db = rt.db;
  const access = await db.transaction((tx) => accessFor(tx, address, person));
  const loaded = await loadStageBindingSource(db, address, reads.release);
  const production = await loaded.productionView();
  const review = production.review;
  const record = currentRound(review, round);
  const [noteHead, callHead, media] = await Promise.all([
    readStageNotesHead(db, address, round.stageId), readStageCallsHead(db, address, round.stageId),
    mediaOf(db, address, round, production, record?.version.viewingDigests ?? null),
  ]);
  const [records, calls] = await Promise.all([readStageNotes(db, address, round.stageId, noteHead), readStageCalls(db, address, round.stageId, callHead)]);
  const notes = noteStates(records.filter(({ note }) => note.target === undefined), await readStageNoteSends(db, address, round.stageId, calls));
  const items = record === null ? [] : currentItems(review, record);
  const version = record?.version ?? null;
  const live = rosterOf(reviewersOf(round, production.state.policy, review, address.accountId));
  const eligible = canDecide(access, production.state.policy, round, production.state.medium ?? "picture") && independentReviewer(round, record, person, live);
  const eligibleScreeners = reviewersOf(round, production.state.policy, review, address.accountId).screener ?? [];
  const decisions = record?.decisions.filter((decision) => decision.decision !== undefined
    && (version?.round === undefined || decision.subject.kind === "shot" && items.includes(decision.subject.shotId))) ?? [];
  const latestSequence = Math.max(0, ...decisions.map((decision) => decision.committedSequence));
  const latest = decisions.filter((decision) => decision.committedSequence === latestSequence);
  const last = latest.at(-1);
  const own = decisions.filter((decision) => decision.actor.accountId === person.accountId);
  const ownSequence = Math.max(0, ...own.map((decision) => decision.committedSequence));
  const ownDecision = own.filter((decision) => decision.committedSequence === ownSequence);
  const current: StudioDecisionCall | null = last === undefined ? null : {
    outcome: latest.some((decision) => decision.decision === "reject") ? "sent_back" : "accepted",
    by: last.actor.accountId === person.accountId ? "you" : "a person", at: last.createdAt,
  };
  const mediaDigests = media.read === null ? [] : studioViewingDigests(media.read);
  const mediaReady = !media.required || mediaDigests.length > 0;
  const versionCurrent = record !== null && currentBinding(production, record, review)
    && (!media.required || canonicalStateJson(version!.viewingDigests) === canonicalStateJson(mediaDigests));
  const currentCall = versionCurrent ? current : null;
  const decidedCount = round.humanStage === "screening" && versionCurrent ? new Set((record?.decisions ?? []).filter((decision) =>
    eligibleScreeners.some((screener) => screener.accountId === decision.actor.accountId)).map((decision) => decision.actor.accountId)).size : 0;
  const decided = round.humanStage === "screening" ? {
    count: decidedCount, of: eligibleScreeners.length,
    line: `${decidedCount} of ${eligibleScreeners.length} screeners have decided.`
  } : null;
  const invite = round.humanStage === "screening" && access.viewer.kind === "owner" && eligibleScreeners.length === 0
    ? { text: "Invite a screener", path: `/studio/${encodeURIComponent(address.productionId)}/invite?role=screener` } : null;
  const why = !eligible ? (round.humanStage === "screening" && access.viewer.kind === "owner"
    ? production.state.medium === "audio"
      ? "A screener makes this call: someone who did not make the episode. Invite one to listen straight through."
      : "A screener makes this call: someone who did not make the film. Invite one to watch it straight through."
    : "You are not asked to make this call.")
    : !mediaReady ? "The review copy is still being prepared."
      : !versionCurrent && !round.opensAtCall ? "Nothing is open for your call here yet." : null;
  const openNoteIds = notes.filter((note) => note.state === "open" || note.state === "sent").map((note) => note.note.id).sort();
  // The roster can change between prepare and record without changing this invitation.
  // Each transaction still checks the current policy, eligibility and complete access snapshot.
  const authorization = access.authorization.kind === "member" && access.viewer.kind === "member"
    ? { kind: "member", email: access.authorization.email, invitationId: access.authorization.invitationId, role: access.viewer.role }
    : access.authorization;
  const digest = studioDigest({
    person, authorization, eligible, version: version?.version ?? null,
    binding: version?.binding ?? null, liveInputs: liveRoundInputs(production, round, record, items),
    shownDocuments: !versionCurrent && round.opensAtCall ? studioShownDocuments(round.humanStage, [...production.state.artifacts.values()]) : version?.workingDocumentsShown ?? [],
    currentItems: items, viewingDigests: version?.viewingDigests ?? [], mediaDigests, media,
    openNoteIds, current: currentCall, ownDecision, decided: access.viewer.kind === "owner" ? decided : null,
    ...(round.binds === undefined ? {} : { binds: round.binds })
  });
  const target = studioRoundMediaTarget(round, production.state.medium ?? "picture");
  const artifact = target === null ? undefined : production.state.artifacts.get(target.artifactId);
  const refs = artifact ? [{ artifactId: artifact.artifactId, revision: artifact.revision, digest: artifact.digest }] : [];
  const reviewSource = production.state.medium === "audio" && media.target && media.read
    ? await studioDecisionReviewSource(rt, address, media.target.stageId, media.target.version, media.read.record.id) : null;
  const consent: StudioConsentFence = production.state.medium === "audio"
    ? await prepareStudioDecisionConsent(rt, address, { refs, reviewSource }) : { medium: "picture" };
  const snapshot: RoundSnapshot = {
    access, eligible, notes, items, source: loaded.source, noteHead, callHead, stageId: round.stageId, media, consent,
    standing: { live, frozen: record === null ? null : rosterOf(record.version.eligibleReviewersByRole), current: roundCurrentOf(review, round), versionCurrent },
    fence: studioDigest({ artifacts: loaded.source.artifacts, noteHead, callHead, policyVersion: production.state.policy.version, media }),
    view: { ready: why === null, why, viewDigest: digest, current: currentCall, version: versionCurrent ? version : null, decided, invite }
  };
  await db.transaction((tx) => assertRoundSnapshot(tx, address, snapshot));
  return snapshot;
}

export async function studioRoundView(rt: StudioRuntime, address: StudioAddress, person: StudioPerson, round: StudioRoundStage, reads: StudioReads): Promise<StudioRoundView> {
  return (await roundSnapshot(rt, address, person, round, reads)).view;
}

/** The round's view and what stands for it, read as one snapshot: a decision that lands between two reads cannot be seen by one and missed by the other. */
export async function studioRoundStanding(rt: StudioRuntime, address: StudioAddress, person: StudioPerson, round: StudioRoundStage, reads: StudioReads): Promise<{ readonly view: StudioRoundView; readonly standing: StudioRoundStanding }> {
  const snapshot = await roundSnapshot(rt, address, person, round, reads);
  return { view: snapshot.view, standing: snapshot.standing };
}

/** A round's current version: its number (null when none) and how many decisions it holds. */
export interface StudioRoundCurrent { readonly version: number | null; readonly decisions: number }

export function roundCurrentOf(review: StudioReviewState, round: StudioRoundStage): StudioRoundCurrent {
  const record = currentRound(review, round);
  return { version: record?.version.version ?? null, decisions: record?.decisions.length ?? 0 };
}

/** An opening that replaces what stands names what it saw: inside its own transaction it is refused when that version moved or was decided since. */
async function assertRoundReplaces(tx: StateTransaction, address: StudioAddress, round: StudioRoundStage, expected: StudioRoundCurrent): Promise<void> {
  const current = roundCurrentOf(await loadStudioReviewState(snapshotDatabase(tx), address), round);
  if (current.version !== expected.version || current.decisions !== expected.decisions) throw new StudioRoundRefused("view_changed", "The review changed while it was being opened.");
}

/**
 * What the readiness read saw of the production's reviews: the head's sequence, which every opening and every decision advances.
 * An opening decided from that read names it: inside its own transaction it is refused, writing nothing, when anything in the
 * production's reviews moved since, whatever shots that was about. A round that stays open for other shots moves it too.
 */
export interface StudioRoundRead { readonly reviewSequence: number | null }

export function roundReadOf(review: StudioReviewState): StudioRoundRead {
  return { reviewSequence: review.head?.sequence ?? null };
}

async function assertRoundRead(tx: StateTransaction, address: StudioAddress, expected: StudioRoundRead): Promise<void> {
  if (await studioReviewSequence(tx, address) !== expected.reviewSequence) throw new StudioRoundRefused("view_changed", "The review changed while it was being opened.");
}

/** A refusal that says the readiness read the caller decided from is out of date: the pass ends, and the next one reads again. */
export function isStaleRoundRead(error: unknown): boolean {
  return (error instanceof StudioRoundRefused || error instanceof StudioStageCallRefused) && error.code === "view_changed";
}

/** How long the opener waits for the first send of its mail before it returns: the rest continues, and a sweep finishes what it leaves. */
export const STUDIO_ROUND_MAIL_WAIT_MS = 5_000;

/**
 * Opening is fenced to the artifacts, policy, review head and review copy it showed. `expectedEpoch` is the work epoch the
 * caller began under: an opening for a production that was paused or resumed since is refused, never adopted. `replaces` is the
 * round the caller decided from: refused with `view_changed` when that round moved or was decided since. `from` is the readiness
 * read the caller decided from: refused with `view_changed` when anything in the production's reviews moved since.
 *
 * The "review is open" mail commits with the version, one entry per person it names (`review-notice-record.ts`). The opener tries
 * to send it once, waits at most `STUDIO_ROUND_MAIL_WAIT_MS` for that, and a send that fails, is late, or never happens is
 * retried from the record by the sweep, so the open itself never waits on mail.
 */
export async function openStudioRound(rt: StudioRuntime, address: StudioAddress, round: StudioRoundStage, options: {
  readonly expectedEpoch?: string | null;
  readonly replaces?: StudioRoundCurrent;
  readonly from?: StudioRoundRead;
  /** How long to wait for the first send of the mail before returning. Default `STUDIO_ROUND_MAIL_WAIT_MS`. */
  readonly mailWaitMs?: number;
  /** The runtime the mail is sent through, when `rt.db` is a fence that holds for the opening only. */
  readonly deliveryRuntime?: StudioRuntime;
  /** False opens the round with no mail owed and none sent (preparing Release): no notice record is written. Default true. */
  readonly notify?: boolean;
} = {}): Promise<StudioReviewVersion> {
  // The caller's epoch, or the one now in force when it names none; the opening is bound to it either way.
  const epoch = options.expectedEpoch !== undefined ? options.expectedEpoch : (await readStudioWorkFence(rt.db, address)).epoch;
  if (rt.media === undefined) throw new StudioRoundRefused("not_ready", "The review service is not available.");
  const release = rt.release ?? STUDIO_GATE_RELEASE();
  const loaded = await loadStageBindingSource(rt.db, address, release);
  const production = await loaded.productionView();
  const mediaRead = await mediaOf(rt.db, address, round, production);
  const viewingDigests = mediaRead.read === null ? [] : studioViewingDigests(mediaRead.read);
  if (mediaRead.required && viewingDigests.length === 0) throw new StudioRoundRefused("not_ready", "The review copy is still being prepared.");
  const source = {
    policy: production.state.policy, viewingDigests,
    documents: studioShownDocuments(round.humanStage, [...production.state.artifacts.values()])
  };
  const eligibleReviewersByRole = reviewersOf(round, source.policy, production.review, address.accountId);
  // The version commits with its notice record, one entry per person it names other than the owner. A silent opening writes none, so nothing is owed for the sweep to send.
  const notifies = options.notify !== false;
  const noticed = notifies ? withReviewNoticeRecord(rt.db, address, { stage: round.humanStage, notice: round.stageId, eligible: eligibleReviewersByRole, now: rt.clock ?? Date.now }) : rt.db;
  const guarded: StateDatabase = {
    get: noticed.get.bind(noticed), listActions: noticed.listActions.bind(noticed),
    transaction: (body) => noticed.transaction(async (tx) => {
      await assertRoundFence(tx, address, loaded.source, mediaRead);
      if (options.replaces !== undefined) await assertRoundReplaces(tx, address, round, options.replaces);
      if (options.from !== undefined) await assertRoundRead(tx, address, options.from);
      return body(tx);
    }),
  };
  const version = await round.open(guarded, address, {
    release, eligibleReviewersByRole,
    viewingDigests: source.viewingDigests, workingDocumentsShown: source.documents,
  }, { ...(rt.clock === undefined ? {} : { clock: rt.clock }), expectedEpoch: epoch });
  if (version.stage !== round.humanStage || canonicalStateJson(version.subject) !== canonicalStateJson(round.subject)) {
    throw new StudioRoundRefused("invalid_payload", "The opener returned a different review.");
  }
  if (notifies) await sendOpeningNotices(options.deliveryRuntime ?? rt, address, version.version, epoch, options.mailWaitMs ?? STUDIO_ROUND_MAIL_WAIT_MS);
  return version;
}

/** The inline try at the mail of a version just opened. A process with no mail leaves every entry owed; a slow send is left running. */
async function sendOpeningNotices(delivery: StudioRuntime, address: StudioAddress, version: number, epoch: string | null, waitMs: number): Promise<void> {
  const send = reviewNoticeSenderOf(delivery);
  if (send === null) return;
  const now = delivery.clock ?? Date.now;
  const drain = deliverReviewNotices(delivery, address, send, { only: version, epoch, startBy: now() + waitMs })
    .then(() => undefined, (error: unknown) => {
      console.log(JSON.stringify({ event: "review_notice_deferred", productionId: address.productionId, version, reason: error instanceof Error ? error.name : "unknown" }));
    });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); });
  try { await Promise.race([drain, wait]); } finally { clearTimeout(timer); }
}

/**
 * The people the round's open version names (`frozen`, null when none is open) and the people the live policy would name
 * now (`live`), each sorted by account. They differ once someone is invited or withdrawn after the version opened.
 */
export async function studioRoundRoster(rt: StudioRuntime, address: StudioAddress, round: StudioRoundStage, reads: StudioReads): Promise<{ readonly live: readonly string[]; readonly frozen: readonly string[] | null; readonly current: StudioRoundCurrent }> {
  const production = await (await loadStageBindingSource(rt.db, address, reads.release)).productionView();
  const record = currentRound(production.review, round);
  return {
    live: rosterOf(reviewersOf(round, production.state.policy, production.review, address.accountId)),
    frozen: record === null ? null : rosterOf(record.version.eligibleReviewersByRole),
    current: roundCurrentOf(production.review, round),
  };
}

/** Whether the round's open version names other people than the live policy would name now: a person invited or withdrawn since it opened. */
export async function studioRoundRosterChanged(rt: StudioRuntime, address: StudioAddress, round: StudioRoundStage, reads: StudioReads): Promise<boolean> {
  const { live, frozen } = await studioRoundRoster(rt, address, round, reads);
  return frozen !== null && (frozen.length !== live.length || frozen.some((id, index) => id !== live[index]));
}

function decisionParts(snapshot: RoundSnapshot, call: "accept" | "send_back", round: StudioRoundStage, outcome?: StudioReviewOutcome): { readonly decision?: { readonly value: "approve" | "reject"; readonly reason?: string }; readonly vector?: readonly StudioVectorItem[]; readonly outcome?: StudioReviewOutcome } {
  if (snapshot.view.version?.stage === "escalation") {
    if (outcome === undefined) throw new StudioRoundRefused("invalid_payload", "The escalation needs an outcome.");
    assertStageNotesCanAccept(snapshot.notes);
    return { outcome };
  }
  if (outcome !== undefined) throw new StudioRoundRefused("invalid_payload", "Only an escalation takes an outcome.");
  if (call === "accept") assertStageNotesCanAccept(snapshot.notes);
  if (snapshot.view.version?.round !== undefined) {
    const vector = studioStillVector({
      currentShotIds: snapshot.items, call, notes: snapshot.notes.map(({ note, state }) => ({
        id: note.id, body: note.body, shotId: note.anchor === null ? null : studioAnchorShot(note.anchor), open: state === "open",
      }))
    });
    if ("refused" in vector) throw new StudioRoundRefused(vector.refused, vector.refused === "note_required" ? "Add a pinned note first." : "Pin each note to a current shot.");
    const accepted = new Set(vector.vector.filter((item) => item.decision === "approve").map((item) => item.shotId));
    if (snapshot.notes.some(({ note, state }) => state === "sent" && (note.anchor === null || accepted.has(studioAnchorShot(note.anchor) ?? "")))) {
      throw new StudioStageCallRefused("notes_open", "Each open note needs an answer, or withdraw it, before you accept.");
    }
    return { vector: vector.vector };
  }
  if (call === "accept") return { decision: { value: "approve" } };
  const open = snapshot.notes.filter((note) => note.state === "open");
  if (round.humanStage === "package" ? open.length === 0 : !open.some((note) => note.note.anchor !== null)) throw new StudioRoundRefused("note_required", round.humanStage === "package" ? "Add a note first." : "Add a pinned note first.");
  return { decision: { value: "reject", reason: open.map((note) => note.note.body).join("\n\n") } };
}

export async function prepareStudioRoundCall(rt: StudioRuntime, address: StudioAddress, round: StudioRoundStage, input: {
  readonly person: StudioPerson; readonly viewDigest: string; readonly call: "accept" | "send_back"; readonly reason: string | null; readonly outcome?: StudioReviewOutcome; readonly expectedEpoch?: string | null; readonly notifyOnOpen?: boolean;
}): Promise<PreparedStudioDecision> {
  const reads: StudioReads = { release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants: [] };
  const workEpoch = input.expectedEpoch !== undefined ? input.expectedEpoch : (await readStudioWorkFence(rt.db, address)).epoch;
  let snapshot = await roundSnapshot(rt, address, input.person, round, reads);
  if (!snapshot.eligible) throw new StudioDecisionRefused("not_found", "the actor is not eligible to decide this stage");
  if (snapshot.view.viewDigest !== input.viewDigest) throw new StudioRoundRefused("view_changed", "The review changed since it was shown.");
  if (input.call === "accept" || round.humanStage === "escalation") assertStageNotesCanAccept(snapshot.notes);
  else if (!snapshot.notes.some((note) => note.state === "open")) throw new StudioRoundRefused("note_required", "Add a pinned note first.");
  if (!snapshot.view.ready) throw new StudioRoundRefused("not_ready", snapshot.view.why ?? "The review is not ready.");
  if (snapshot.view.version === null) {
    if (!round.opensAtCall) throw new StudioRoundRefused("not_ready", "Nothing is open for your call here yet.");
    const fence = snapshot.fence;
    const guardedOpening: StateDatabase = {
      get: rt.db.get.bind(rt.db), listActions: rt.db.listActions.bind(rt.db),
      transaction: (body) => rt.db.transaction(async (tx) => {
        await assertRoundSnapshot(tx, address, snapshot, input.call === "accept", rt.clock);
        return body(tx);
      }),
    };
    await openStudioRound({ ...rt, db: guardedOpening }, address, round, { deliveryRuntime: rt, notify: input.notifyOnOpen !== false });
    snapshot = await roundSnapshot(rt, address, input.person, round, reads);
    if (snapshot.fence !== fence) throw new StudioRoundRefused("view_changed", "The review changed while it opened.");
    if (!snapshot.view.ready || snapshot.view.version === null) throw new StudioRoundRefused("not_ready", snapshot.view.why ?? "The review is not ready.");
  }
  const parts = decisionParts(snapshot, input.call, round, input.outcome);
  const expected = snapshot.view.viewDigest;
  const guarded: StateDatabase = {
    get: rt.db.get.bind(rt.db), listActions: rt.db.listActions.bind(rt.db),
    transaction: (body) => rt.db.transaction(async (tx) => {
      await assertRoundSnapshot(tx, address, snapshot, input.call === "accept", rt.clock);
      decisionParts(snapshot, input.call, round, input.outcome);
      return body(tx);
    }),
  };
  const version = snapshot.view.version;
  if (version === null) throw new StudioRoundRefused("not_ready", "Nothing is open for your call here yet.");
  return prepareStudioDecision(guarded, address, { actor: input.person, version: version.version, ...parts, viewDigest: expected }, { ...(rt.clock === undefined ? {} : { clock: rt.clock }), expectedEpoch: workEpoch });
}

export async function recordStudioRoundCall(rt: StudioRuntime, address: StudioAddress, round: StudioRoundStage, input: {
  readonly person: StudioPerson; readonly challengeId: string; readonly response: Json;
}, options: { readonly verifier: StudioAssertionVerifier; readonly prepareWrites?: StudioDecisionWritePreparation; readonly alongside?: RecordStudioDecisionOptions["alongside"] }): Promise<{ readonly decisionIds: readonly string[] }> {
  const challenge = await readStudioReviewChallenge(rt.db, address, input.challengeId);
  if (challenge === null || challenge.challenge.stage !== round.humanStage || canonicalStateJson(challenge.actor) !== canonicalStateJson(input.person)) {
    throw new StudioDecisionRefused("not_found", "no challenge of this actor has that id");
  }
  if (await rt.db.get(studioReviewConsumedPath(address.accountId, address.productionId, input.challengeId)) !== null) throw new StudioDecisionRefused("challenge_consumed", "the challenge was already consumed");
  const reads: StudioReads = { release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants: [] };
  const live = await readStudioLiveReviewBindings(rt.db, address, reads.release, input.challengeId);
  const snapshot = await roundSnapshot(rt, address, input.person, round, reads);
  if (!snapshot.eligible) throw new StudioDecisionRefused("not_found", "the actor is not eligible to decide this stage");
  if (!snapshot.view.ready || snapshot.view.version?.version !== challenge.challenge.version || challenge.viewDigest !== snapshot.view.viewDigest) {
    throw new StudioRoundRefused("view_changed", "The review changed since it was shown.");
  }
  const call = challenge.challenge.vector?.some((item) => item.decision === "reject") || challenge.challenge.decision === "reject" ? "send_back" : "accept";
  const parts = decisionParts(snapshot, call, round, challenge.challenge.outcome);
  if (canonicalStateJson(parts.vector ?? null) !== canonicalStateJson(challenge.challenge.vector ?? null)
    || canonicalStateJson(parts.decision?.value ?? null) !== canonicalStateJson(challenge.challenge.decision ?? null)
    || canonicalStateJson(parts.decision?.reason ?? null) !== canonicalStateJson(challenge.reason ?? null)) {
    throw new StudioRoundRefused("view_changed", "The notes changed since the call was prepared.");
  }
  const guarded: StateDatabase = {
    get: rt.db.get.bind(rt.db), listActions: rt.db.listActions.bind(rt.db),
    transaction: (body) => rt.db.transaction(async (tx) => {
      if (await tx.get(studioReviewConsumedPath(address.accountId, address.productionId, input.challengeId)) !== null) {
        throw new StudioDecisionRefused("challenge_consumed", "the challenge was already consumed");
      }
      await assertRoundSnapshot(tx, address, snapshot, call === "accept", rt.clock);
      return body(tx);
    }),
  };
  const decisions = await recordStudioDecision(guarded, address, { challengeId: input.challengeId, actor: input.person, response: input.response }, {
    verifier: options.verifier, live, ...(rt.clock === undefined ? {} : { clock: rt.clock }),
    ...(options.prepareWrites === undefined ? {} : { prepareWrites: options.prepareWrites }),
    ...(options.alongside === undefined ? {} : { alongside: options.alongside }),
    ...(snapshot.consent.medium === "audio" ? { consent: snapshot.consent } : {}),
  });
  return { decisionIds: decisions.map((decision) => decision.id) };
}
