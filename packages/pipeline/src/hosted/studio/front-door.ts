/**
 * The studio service facade: production, account and stage operations used by the server.
 * Create and proposal acceptance advance the production's intent after their writes.
 */
import type { StudioAgentCandidate } from "../../../../core/src/studio/agent-work.ts";
import type { ArtifactRef } from "../../../../core/src/studio/common.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import type { StageNoteAnchor } from "../../../../core/src/studio/stage-note.ts";
import { StateConflict, type Json, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { canonicalStateJson } from "../state-values.ts";
import { studioDigest, type StudioAssertionVerifier, type StudioPerson, type StudioRuntime } from "./contract.ts";
import { acceptStudioAgentCandidate, candidateNotes, prepareStudioAgentCandidateAccept, prepareStudioAgentCandidateSendBack, prepareStudioCandidateNoteTarget, readStudioAgentCandidate, readStudioAgentCandidateView, sendBackStudioAgentCandidate } from "./agent-candidates.ts";
import { readStageAgentState } from "./agent-records.ts";
import { readStudioArtifact } from "./artifact-store.ts";
import { prepareStudioListeningAcceptance } from "./audio/acceptance-order.ts";
import { productionMedium } from "./commission-store.ts";
import { createStudioCommission, type CreateStudioCommissionInput } from "./commission.ts";
import { deliverStudioJournalAct } from "./act-journal.ts";
import { readStudioActJournal, type StudioActToken } from "./act-journal-store.ts";
import { assertStudioWorkActive } from "./resume-hold.ts";
import { fenceStudioWorkDatabase, type StudioAddress, type StudioReader } from "./controller-core.ts";
import { acceptStudioProposal, loadStudioProposal, rejectStudioProposal, requestStudioChange, studioProposalPreview, type DecideStudioProposalInput, type RequestStudioChangeInput, type RequestStudioChangeResult } from "./change.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { assertStudioAccessCurrent, type StudioAccess } from "./access.ts";
import { memberFencedDatabase } from "./member-fence.ts";
import { STUDIO_MEMBER_DECISION_HANDLERS } from "./member-decision.ts";
import type { StudioReviewChallengeRecord } from "./review.ts";
import { assertStudioMemberDecisionCurrent, readScopedStudioStageView, type StudioOwnerAgentGrants } from "./scope.ts";
import { assertStudioNoteStageAccess, assertStudioReviewFence, StudioReviewRefused, writeStudioNoteWithdrawal } from "./review-pages.ts";
import { isStudioMediaAnchor, type StudioAnchorTargets } from "./anchors.ts";
import { studioReviewMediaFor, studioReviewMediaFrom, type StudioReviewMediaRead } from "./review-media.ts";
import { prepareStudioGreenlight, recordStudioGreenlight } from "./greenlight.ts";
import { assertStageCallReady, assertStageCallReviewMediaCurrent, assertStageNotesCanAccept, assertStageNotesCanSendBack, assertTransitionsRevisionAllowed, noteStates, openNoteBodies, pinStageNote, readStageCalls, readStageCallsHead, readStageNoteSends, readStageNotes, readStageNotesHead, readStagePinsFence, readStageSourceFence, recordImportedStageCall, recordStageCall, stageCallFence, StudioStageCallRefused, withdrawStageNote, type StudioNoteState, type StudioStageCallView, type StudioStageDecisionHandler } from "./stage-calls.ts";
import { effectiveStageDefinition, loadStudioStageRegistry } from "./stage-registry.ts";
import { readStudioHomeView, readStudioProductionFrame, readStudioStageCallView, readStudioStageView, type StageId, type StudioHomeView, type StudioProductionFrameView, type StudioStageView, type StudioStageViewOptions } from "./stage-view.ts";
import { studioStageModuleFor } from "./stages/modules.ts";
import { isStudioEditorialStage, newStudioCallBudget, STUDIO_EDITORIAL_PRICE_LINE, studioCallBudgetId } from "./call-budget.ts";
import { studioCallStartsDetailed } from "./starts.ts";
import { readAgentExecutor } from "./agent-executor.ts";
import { assertStudioPriceFence, readStudioPreparedPrice, studioDecisionPriceUnconfirmed, studioPreparedPriceWrite, studioPriceFence } from "./price-fence.ts";
import { readStudioReviewChallenge, type PreparedStudioDecision, type StudioCandidateDecisionBinding, type StudioDecisionWritePreparation } from "./review.ts";
import { recordStaleDecisionRefusal } from "./review-refusals.ts";
import {
 assertStudioProposalConsent,
 studioAgentsViewOf,
 studioProductionOf,
 StudioViewRefused,
 studioProposalViewOf,
 type StudioAgentGrant,
 type StudioAgentsView,
 type StudioAgentsViewInput,
 type StudioProposalView,
} from "./views.ts";

export { studioNewProductionChoices, studioProductionIdOf } from "./commission.ts";
export type { StudioAgentGrant, StudioAgentsView, StudioProposalView } from "./views.ts";
export type { StageId, StudioHomeView, StudioProductionFrameView, StudioStageView, StudioStageViewOptions } from "./stage-view.ts";
export type { PreparedStudioDecision } from "./review.ts";

/** The runtime the server builds once per process (spec section 5). Its contract is in contract.ts. */
export type { StudioRuntime };

async function deliverAcceptedAct(rt: StudioRuntime, address: StudioAddress, token: StudioActToken, epoch: string | null): Promise<void> {
 try { await deliverStudioJournalAct(rt, address, token, epoch); }
 catch (error) { console.error("Studio continuation delivery failed", error instanceof Error ? error.name : typeof error); }
}


export type CreateStudioProductionInput = CreateStudioCommissionInput & { readonly from: "brief" };

/** Creates a production from the person's commission. */
export async function createStudioProduction(rt: StudioRuntime, input: CreateStudioProductionInput): Promise<{ readonly productionId: string }> {
 if (input.from !== "brief") throw new StudioViewRefused("invalid_input", "a commission is required");
 return createStudioCommission(rt, input);
}

export function studioHomeView(rt: StudioRuntime, accountId: string, person: StudioPerson, options: StudioStageViewOptions): Promise<StudioHomeView> {
 return readStudioHomeView(rt, accountId, person, options);
}

export async function studioProductionFrame(rt: StudioRuntime, address: StudioAddress, person: StudioPerson, options: StudioStageViewOptions): Promise<StudioProductionFrameView> {
 await assertStudioPerson(rt.db, address, person);
 return readStudioProductionFrame(rt, address, person, options);
}

export async function studioStageView(rt: StudioRuntime, address: StudioAddress, person: StudioPerson, stageId: StageId, options: StudioStageViewOptions): Promise<StudioStageView> {
 await assertStudioPerson(rt.db, address, person);
 return readStudioStageView(rt, address, person, stageId, options);
}

export interface StudioStageCallInput {
 readonly person: StudioPerson; readonly stageId: StageId; readonly call: "accept" | "send_back"; readonly viewDigest: string;
 /** The digest of the starts lines the page showed. A price that changed since is refused as `price_changed`. */
 readonly startsDigest?: string;
 readonly candidate?: { readonly candidateId: string; readonly viewDigest: string };
 readonly expectedEpoch?: string | null;
}
export async function studioStageCall(rt: StudioRuntime, address: StudioAddress, input: StudioStageCallInput, options: StudioStageViewOptions): Promise<{ readonly callId: string | null }> {
 if (input.person.kind !== "person" || input.person.accountId !== address.accountId) throw new StudioViewRefused("not_found", "studio production not found");
 const expectedEpoch = (await assertStudioWorkActive(rt.db, address, input.expectedEpoch)).epoch;
 // The settings the price stands on, read before the view and again where the call commits.
 const priceFence = await studioPriceFence(rt.db, address);
 const view = await readStudioStageCallView(rt, address, input.person, input.stageId, options);
 if (input.startsDigest !== undefined && input.startsDigest !== (view.startsDigest ?? null)) throw new StudioStageCallRefused("price_changed", "the price this call showed has changed");
 if (view.viewDigest !== input.viewDigest) throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
 const agent = await readStageAgentState(rt.db, address, input.stageId);
 if (input.call === "send_back" && isStudioEditorialStage(input.stageId)
  && (await readAgentExecutor(rt.db, address.accountId)).choice === "studio") {
  const ceiling = view.startsCeilings?.sendBack;
  if (view.startsPaidWork?.sendBack !== false && (typeof ceiling !== "number" || !Number.isSafeInteger(ceiling) || ceiling < 0 || view.startsDigest === undefined || input.startsDigest !== view.startsDigest))
   throw new StudioStageCallRefused("price_unconfirmed", STUDIO_EDITORIAL_PRICE_LINE, STUDIO_EDITORIAL_PRICE_LINE);
 }
 if (input.candidate === undefined && agent.candidate?.state === "current") throw new StudioStageCallRefused("not_eligible", "the current candidate must be named");
 if (input.candidate !== undefined) {
  if (view.decisionStage) throw new StudioStageCallRefused("passkey_required", "this stage needs a passkey decision");
  if (agent.candidate?.state !== "current" || agent.candidate.candidateId !== input.candidate.candidateId) throw new StudioStageCallRefused("view_changed", "the candidate changed");
  const editorial = isStudioEditorialStage(input.stageId);
  if (editorial && input.call === "accept" && view.startsDigest !== undefined && input.startsDigest !== view.startsDigest)
   throw new StudioStageCallRefused("price_unconfirmed", "Confirm the price shown before accepting.");
  if (input.call === "accept" || input.stageId !== "bridges") assertStageCallReady(view);
  const ports = rt.agentReviewSource === undefined ? undefined : { reviewSource: rt.agentReviewSource };
  const ceiling = input.call === "accept" ? view.startsCeilings?.accept : view.startsCeilings?.sendBack;
  const candidate = { person: input.person, ...input.candidate, expectedEpoch,
   ...(editorial ? { ceilingMicros: typeof ceiling === "number" ? ceiling : null } : {}),
   guard: async (reader: StudioReader) => {
    if (input.call === "accept" || input.stageId !== "bridges") await assertStageCallReviewMediaCurrent(reader, address, view);
    if (input.stageId === "bridges" && input.call === "send_back") await assertTransitionsRevisionAllowed(reader, rt.db, address);
    if (editorial) await assertStudioPriceFence(reader, address, priceFence);
   },
   ...(ports === undefined ? {} : { ports }) };
  if (input.call === "send_back") {
   const sent = await sendBackStudioAgentCandidate(rt, address, candidate);
   await deliverAcceptedAct(rt, address, sent.token, sent.epoch);
   return { callId: sent.callId };
  }
  const accepted = await acceptStudioAgentCandidate(rt, address, candidate);
  if (accepted.revisions[0] === undefined) throw new StateConflict("candidate acceptance returned no revisions");
  await deliverAcceptedAct(rt, address, accepted.token, accepted.epoch);
  return { callId: null };
 }
 const callInput = {
  person: input.person, call: input.call, clientViewDigest: input.viewDigest, view, expectedEpoch,
  // The amount the page showed is the price the call is confirmed at: the work it starts counts against it.
  ceilingMicros: (input.call === "accept" ? view.startsCeilings?.accept : view.startsCeilings?.sendBack) ?? null,
  guard: async (tx: StateTransaction) => {
   await assertStudioPriceFence(tx, address, priceFence);
   const current = await readStageAgentState(tx, address, input.stageId);
   if (current.candidate?.state === "current") throw new StudioStageCallRefused("view_changed", "a candidate is waiting for a call");
  },
 };
 // A call on an import records a review and has no continuation to deliver (K3, 08 row 9).
 if (view.imported === true) return { callId: (await recordImportedStageCall(rt, address, callInput)).callId };
 const recorded = await recordStageCall(rt, address, callInput);
 await deliverAcceptedAct(rt, address, recorded.continuation, recorded.epoch);
 return { callId: recorded.callId };
}

export interface StudioPinStageNoteInput {
 readonly person: StudioPerson; readonly stageId: StageId; readonly viewDigest: string; readonly body: string; readonly anchor?: StageNoteAnchor;
 readonly expectedEpoch: string | null;
 readonly candidate?: { readonly candidateId: string; readonly viewDigest: string };
 readonly access?: StudioAccess; readonly ownerAgentGrants?: (accountId: string) => Promise<StudioStageViewOptions["reads"]["agentGrants"]>;
}
export async function studioPinStageNote(rt: StudioRuntime, address: StudioAddress, input: StudioPinStageNoteInput, options: StudioStageViewOptions): Promise<{ readonly noteId: string }> {
 const access = input.access;
 if (access !== undefined && (access.address.accountId !== address.accountId || access.address.productionId !== address.productionId
  || access.person.accountId !== input.person.accountId)) throw new StudioStageCallRefused("not_found", "studio production not found");
 const member = access?.viewer.kind === "member" ? access : undefined;
 if (member === undefined && input.person.accountId !== address.accountId) throw new StudioStageCallRefused("not_found", "studio production not found");
 if (member !== undefined && input.ownerAgentGrants === undefined) throw new Error("member pin requires an owner grant reader");
 const ownerGrants = member === undefined ? null : await input.ownerAgentGrants!(address.accountId);
 const ownerOptions = ownerGrants === null ? options : { ...options, reads: { ...options.reads, agentGrants: ownerGrants } };
 const owner = { kind: "person" as const, accountId: address.accountId };
 const before = await readStudioStageCallView(rt, address, owner, input.stageId, ownerOptions);
 if (input.candidate !== undefined) {
  if (member !== undefined) throw new StudioStageCallRefused("not_eligible", "the candidate is not available to this member");
  if (input.anchor !== undefined) throw new StudioStageCallRefused("invalid_body", "a candidate note cannot use an ordinary-version anchor");
  if (input.viewDigest !== input.candidate.viewDigest) throw new StudioStageCallRefused("view_changed", "the candidate changed while it was being read");
  const ports = rt.agentReviewSource === undefined ? undefined : { reviewSource: rt.agentReviewSource };
  const candidate = await prepareStudioCandidateNoteTarget(rt, address, {
   person: owner, stageId: input.stageId, ...input.candidate, ...(ports === undefined ? {} : { ports }),
  });
  return pinStageNote(rt, address, {
   person: input.person, clientViewDigest: before.viewDigest, view: before, body: input.body, candidateTarget: candidate.target,
   expectedEpoch: input.expectedEpoch,
   ...(access === undefined ? {} : { access }),
   authorize: async (tx) => {
    if (access !== undefined) {
     await assertStudioNoteStageAccess(tx, access, input.stageId);
     await assertStudioReviewFence(tx, access, before);
    }
    await candidate.guard(tx);
   }
  });
 }
 const shown = member === undefined
  ? await readStudioStageView(rt, address, input.person, input.stageId, ownerOptions)
  : await readScopedStudioStageView(rt, member, input.stageId, ownerOptions, async () => ownerGrants!);
 if (shown.viewDigest !== input.viewDigest) throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
 const images: { ref: ArtifactRef; objectId: string }[] = [];
 const pageRefs: ArtifactRef[] = [];
 const lineAnchor = input.anchor?.kind === "line" ? input.anchor : null;
 const imageAnchor = input.anchor?.kind === "region" || input.anchor?.kind === "object";
 const addImage = (ref: ArtifactRef, objectId: string): void => {
  images.push({ ref: { artifactId: ref.artifactId, revision: ref.revision, digest: ref.digest }, objectId });
 };
 const blocks = shown.made.kind === "document" || shown.made.kind === "table" || shown.made.kind === "checks" || shown.made.kind === "player" ? shown.made.blocks : [];
 for (const block of blocks) {
  if (imageAnchor && block.type === "sketch") addImage(block.media, block.shotId);
  if (imageAnchor && block.type === "stills") for (const card of block.cards) if (card.still !== null) addImage(card.still, card.shotId);
  if (imageAnchor && block.type === "board") for (const card of block.board.cards) if (!card.textOnly && card.sketch !== null) addImage(card.sketch, card.shotId);
  if (lineAnchor !== null && block.type === "page" && block.artifactId !== null && block.revision !== null
   && block.artifactId === lineAnchor.artifactId && block.revision === lineAnchor.revision
   && block.scenes.some((scene) => scene.lines.some((line) => line.path === lineAnchor.path))) {
   const ref = before.binding.artifacts.find((item) => item.artifactId === block.artifactId && item.revision === block.revision);
   if (ref !== undefined) pageRefs.push(ref);
  }
 }
 if (imageAnchor && shown.made.kind === "board") for (const card of shown.made.board.cards) if (!card.textOnly && card.sketch !== null) addImage(card.sketch, card.shotId);
 const documents = (await Promise.all(pageRefs.map(async (ref) => {
  const artifact = await readStudioArtifact(rt.db, { ...address, artifactId: ref.artifactId, revision: ref.revision });
  return artifact?.content != null && artifact.revision.digest === ref.digest ? { ref, content: artifact.content } : null;
 }))).filter((document) => document !== null);
 let source: StudioAnchorTargets["source"] = null;
 let media: StudioReviewMediaRead | null = null;
 let sourceStage = input.stageId;
 let sourceVersion = before.version;
 if (isStudioMediaAnchor(input.anchor) && shown.made.kind === "player") {
  sourceStage = shown.made.player.stageId;
  sourceVersion = shown.made.player.current;
  const hook = studioStageModuleFor(sourceStage, await productionMedium(rt.db, address)).reviewSource;
  const timeline = shown.made.player.timelines.find((item) => item.version === sourceVersion);
  if (hook !== undefined && timeline !== undefined) {
   const [candidate, record] = await Promise.all([hook(rt, address, sourceVersion, sourceStage), studioReviewMediaFor(rt.db, address, sourceStage, sourceVersion)]);
   if (candidate === null || record?.state.state !== "finished" || record.state.outputs === null
    || record.record.sourceDigest !== studioDigest(candidate) || timeline.otio.artifactId !== record.record.id
    || timeline.otio.revision !== sourceVersion || timeline.otio.digest !== record.state.outputs.timeline.digest) {
    throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
   }
   source = candidate;
   media = record;
  }
 }
 const targets: StudioAnchorTargets = {
  stageId: sourceStage, version: sourceVersion, source, images, documents,
  ...(media?.state.outputs == null ? {} : { measured: { rate: media.state.outputs.rate, frames: media.state.outputs.frames } })
 };
 const view = await readStudioStageCallView(rt, address, owner, input.stageId, ownerOptions);
 if (studioDigest(before.fence) !== studioDigest(view.fence) || before.viewDigest !== view.viewDigest) throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
 return pinStageNote(rt, address, {
  person: input.person, clientViewDigest: view.viewDigest, view, body: input.body, targets,
  expectedEpoch: input.expectedEpoch,
  ...(input.anchor === undefined ? {} : { anchor: input.anchor }), ...(access === undefined ? {} : { access }),
  authorize: async (tx) => {
   if (access !== undefined) {
    await assertStudioNoteStageAccess(tx, access, input.stageId);
    await assertStudioReviewFence(tx, access, view);
   }
   if (view.pins !== undefined && studioDigest(await readStagePinsFence(tx, address, view.pins.stageId)) !== studioDigest(view.pins)) {
    throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
   }
   if (media !== null && sourceVersion !== null
    && studioDigest(await studioReviewMediaFrom(tx, address, sourceStage, sourceVersion)) !== studioDigest(media)) {
    throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
   }
  }
 });
}

export async function studioWithdrawStageNote(rt: StudioRuntime, address: StudioAddress, input: {
 readonly person: StudioPerson; readonly stageId: StageId; readonly noteId: string; readonly access?: StudioAccess;
 readonly expectedEpoch: string | null;
 readonly options?: StudioStageViewOptions; readonly ownerAgentGrants?: StudioOwnerAgentGrants;
}): Promise<{ readonly noteId: string }> {
 if (input.access?.viewer.kind === "member") {
  const access = input.access;
  if (input.options === undefined || input.ownerAgentGrants === undefined) throw new Error("member withdrawal requires a scoped reader");
  const view = await readScopedStudioStageView(rt, access, input.stageId, input.options, input.ownerAgentGrants);
  const note = view.notes.find((item) => item.id === input.noteId);
  if (note === undefined) throw new StudioReviewRefused("not_found");
  const mediaAnchor = isStudioMediaAnchor(note.anchor);
  if (mediaAnchor && (view.made.kind !== "player" || note.madeOn === null)) throw new StudioReviewRefused("not_found");
  const visibleMedia = mediaAnchor && view.made.kind === "player" && note.madeOn !== null
   ? { sourceStage: view.made.player.stageId, version: note.madeOn, anchor: note.anchor } : undefined;
  return rt.db.transaction(async (tx) => {
   return writeStudioNoteWithdrawal(tx, access, {
    stageId: input.stageId, noteId: input.noteId, at: new Date(rt.clock?.() ?? Date.now()).toISOString(),
    expectedEpoch: input.expectedEpoch, ...(visibleMedia === undefined ? {} : { visibleMedia })
   });
  });
 }
 await assertStudioPerson(rt.db, address, input.person);
 return withdrawStageNote(rt, address, input);
}




/** Requests a change to the script at a revision the person saw (L78 to L82). A held interpretation returns its hold and writes nothing. */
export async function studioRequestChange(rt: StudioRuntime, address: StudioAddress, input: RequestStudioChangeInput): Promise<RequestStudioChangeResult> {
 return requestStudioChange(rt, address, input);
}

/** The proposal screen (screen 8) for a signed-in person. Reads the record, the current revisions and the operations; writes nothing. */
export async function studioProposalView(
 rt: StudioRuntime,
 address: StudioAddress,
 input: { readonly person: StudioPerson; readonly proposalId: string; readonly readingId?: string; readonly release?: StudioGateRelease | null },
): Promise<StudioProposalView> {
 const previewInput = { ...input, release: input.release ?? rt.release ?? STUDIO_GATE_RELEASE };
 for (let attempt = 0; attempt < 2; attempt++) {
  const record = await loadStudioProposal(rt.db, address, input.proposalId);
  if (record === null) throw new StudioViewRefused("not_found", "proposal not found");
  const preview = await studioProposalPreview(rt, address, previewInput);
  const readings = await Promise.all((preview.clarification?.readings ?? []).map(async (reading) =>
   [reading.id, await studioProposalPreview(rt, address, { ...previewInput, readingId: reading.id })] as const));
  // An applied revision can make a reading preview fall back to the selected reading. Never label that diff as another.
  if (!preview.validation.ok || readings.every(([id, reading]) => reading.readingId === id)) {
   await assertStudioProposalConsent(rt.db, address, record, rt.clock);
   return studioProposalViewOf(preview, record, input.person, Object.fromEntries(readings));
  }
 }
 throw new StateConflict("the proposal changed while it was being read");
}

/** Accepts a proposal (L59). A replay returns the revision it wrote. */
export async function studioAcceptProposal(rt: StudioRuntime, address: StudioAddress, input: DecideStudioProposalInput): Promise<{ readonly revision: number }> {
 return acceptStudioProposal(rt, address, input);
}

/** Rejects a proposal. It writes only the decision marker. */
export async function studioRejectProposal(rt: StudioRuntime, address: StudioAddress, input: DecideStudioProposalInput & { readonly reason?: string }): Promise<void> {
 return rejectStudioProposal(rt, address, input);
}

/** The Connected agents screen, built from records the server has read. */
export function studioAgentsView(person: StudioPerson, grants: readonly StudioAgentGrant[], input: StudioAgentsViewInput): StudioAgentsView {
 accountOf(person);
 return studioAgentsViewOf(grants, input);
}

function accountOf(person: StudioPerson): string {
 if (person.kind !== "person") throw new StudioViewRefused("forbidden", "only a person of the account sees its keys and limits");
 return person.accountId;
}

/** What an approver is told when a decision would start paid work with no price shown to them, or one that cannot be bounded. */
const PRICE_UNCONFIRMED = "This decision starts paid work with no price shown. The owner must confirm the price.";
export interface StudioPrepareStageDecisionInput { readonly person: StudioPerson; readonly stageId: StageId; readonly call: "accept" | "send_back" | "choose"; readonly choice?: string | null; readonly viewDigest: string; readonly startsDigest?: string; readonly candidate?: { readonly candidateId: string; readonly viewDigest: string }; readonly access?: StudioAccess; readonly ownerAgentGrants?: (accountId: string) => Promise<StudioStageViewOptions["reads"]["agentGrants"]>; readonly expectedEpoch?: string | null }
export async function studioPrepareStageDecision(rt: StudioRuntime, address: StudioAddress, input: StudioPrepareStageDecisionInput, options: StudioStageViewOptions): Promise<PreparedStudioDecision & { readonly candidate?: { readonly candidateId: string; readonly viewDigest: string } }> {
 const member = input.access?.viewer.kind === "member" ? input.access : undefined;
 if (member === undefined) await assertStudioPerson(rt.db, address, input.person);
 const fenced = await fenceStudioWorkDatabase(rt.db, address, input.expectedEpoch);
 const fencedDb: StateDatabase = member === undefined ? fenced.db : memberFencedDatabase(fenced.db, member);
 const fencedRuntime = { ...rt, db: fencedDb };
 const medium = await productionMedium(rt.db, address);
 const definition = effectiveStageDefinition(loadStudioStageRegistry(), input.stageId, { medium, form: null, story: null }).definition;
 const handler = decisionHandler(input.stageId, medium);
 if (member !== undefined) assertMemberMayPrepare(handler.id, input.call);
 if (definition.decision?.applies === "when_open" && !(await handler.view(rt, address, input.person, options.reads)).ready) {
  throw new StudioStageCallRefused("not_a_decision", "this stage has no decision open");
 }
 if (member !== undefined && input.ownerAgentGrants === undefined) throw new Error("member decision requires an owner grant reader");
 const handlerDigest = member === undefined ? null : await assertStudioMemberDecisionCurrent(rt, member, input.stageId, input.viewDigest, options, input.ownerAgentGrants!);
 const priceFence = await studioPriceFence(rt.db, address);
 const view = await readStudioStageCallView(rt, address, member === undefined ? input.person : { kind: "person", accountId: address.accountId }, input.stageId, options);
 if (!view.decisionStage) throw new StudioStageCallRefused("not_a_decision", "this stage has no decision open");
 if (member === undefined && input.startsDigest !== undefined && input.startsDigest !== (view.startsDigest ?? null)) throw new StudioStageCallRefused("price_changed", "the price this call showed has changed");
 if (member === undefined && view.viewDigest !== input.viewDigest) throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
 const agent = await readStageAgentState(rt.db, address, input.stageId);
 if (member === undefined && agent.candidate?.state === "current" && input.candidate === undefined) throw new StudioStageCallRefused("not_eligible", "the current candidate must be named");
 let candidateBinding: StudioCandidateDecisionBinding | undefined;
 let candidateDecisionDigest: string | undefined;
 let decisionCandidate: StudioAgentCandidate | undefined;
 if (input.candidate !== undefined) {
  if (member !== undefined || agent.candidate?.state !== "current" || agent.candidate.candidateId !== input.candidate.candidateId) throw new StudioStageCallRefused("not_eligible", "the candidate is not available for this decision");
  const ports = rt.agentReviewSource === undefined ? undefined : { reviewSource: rt.agentReviewSource };
  const shown = await readStudioAgentCandidateView(rt, address, { person: input.person, candidateId: input.candidate.candidateId, ...(ports === undefined ? {} : { ports }) });
  if (shown.viewDigest !== input.candidate.viewDigest || shown.candidate.stageId !== input.stageId) throw new StudioStageCallRefused("view_changed", "the candidate changed while it was being read");
  decisionCandidate = shown.candidate;
  if (input.call === "accept" && shown.candidate.kind !== "made") throw new StudioStageCallRefused("not_ready", "a generation request cannot be accepted as a document");
  candidateDecisionDigest = shown.decisionDigest;
  candidateBinding = { stageId: input.stageId, ...input.candidate };
 }
 const notes = await decisionNotes(rt.db, address, input.stageId, view, decisionCandidate);
 // A choice is the call of a decision with choices: it is decided like an accept, and never carries a candidate.
 if (input.call === "choose" && (typeof input.choice !== "string" || input.choice.length === 0 || input.candidate !== undefined || handler.id !== "escalation")) throw new StudioStageCallRefused("invalid_body", "choose names one of the choices this stage offers");
 if (input.call !== "choose" && input.choice !== undefined && input.choice !== null) throw new StudioStageCallRefused("invalid_body", "only a choose call names a choice");
 const handlerCall: "accept" | "send_back" = input.call === "send_back" ? "send_back" : "accept";
 const choice = input.call === "choose" ? input.choice! : null;
 let reason: string | null = null;
 if (handlerCall === "accept") assertStageNotesCanAccept(notes);
 else {
  assertStageNotesCanSendBack(notes);
  reason = openNoteBodies(notes).join("\n\n");
 }
 const freshDigest = (await handler.view(rt, address, input.person, options.reads)).viewDigest;
 // What the person was shown is what the call is prepared on: a handler digest that moved since this view was read (a limit raised, a choice closed) is a different call, so the passkey never commits an amount they did not see.
 if (member === undefined && view.decisionViewDigest != null && freshDigest !== view.decisionViewDigest) throw new StudioStageCallRefused("view_changed", "the stage changed while the decision was prepared");
 const shownDigest = handlerDigest ?? freshDigest;
 await assertDecisionFence(rt.db, address, view);
 // The price this decision was prepared under travels with its challenge to the passkey step that records it: the fence of the
 // settings it stood on, and the amount the page showed, which the work the decision starts then counts against. It is written
 // through the work-fenced database, so a pause or archive that commits first refuses the write and leaves nothing under the production.
 const shownCeiling = (input.call === "accept" ? view.startsCeilings?.accept : view.startsCeilings?.sendBack) ?? null;
 // A person may only record a decision whose price they were shown, and a price that could not be bounded is no price: an
 // approver's page hides prices, and the owner's preview of one is not theirs to confirm.
 // What an approver would start is read from the enumerator itself, not from a page they never saw: every paid start, priced or not.
 const approverStartsPaid = member === undefined ? false : (await studioCallStartsDetailed(rt, address, input.stageId))?.startsPaidWork[input.call === "accept" ? "accept" : "sendBack"] ?? false;
 if (isStudioEditorialStage(input.stageId) && handlerCall === "send_back"
  && (await readAgentExecutor(rt.db, address.accountId)).choice === "studio" && view.startsPaidWork?.sendBack !== false
  && (member !== undefined || typeof shownCeiling !== "number" || view.startsDigest === undefined || input.startsDigest !== view.startsDigest))
  throw new StudioStageCallRefused("price_unconfirmed", STUDIO_EDITORIAL_PRICE_LINE, STUDIO_EDITORIAL_PRICE_LINE);
 if (studioDecisionPriceUnconfirmed({ shown: shownCeiling, approverStartsPaidWork: approverStartsPaid })) throw new StudioStageCallRefused("price_unconfirmed", PRICE_UNCONFIRMED);
 const remember = async <T extends PreparedStudioDecision>(decision: T): Promise<T> => {
  const write = studioPreparedPriceWrite(address, decision.challengeId, { fence: priceFence, ceilingMicros: shownCeiling });
  await fencedDb.transaction(async (tx) => { tx.set(write.path, write.value); });
  return decision;
 };
 if (member !== undefined && handler.id === "greenlight") {
  return remember(await prepareStudioGreenlight(fencedDb, address, {
   actor: input.person, release: rt.release ?? STUDIO_GATE_RELEASE, viewingDigest: shownDigest,
   decision: input.call === "accept" ? { value: "approve" } : { value: "reject", ...(reason === null ? {} : { reason }) }, access: member
  }, { ...(rt.clock === undefined ? {} : { clock: rt.clock }), expectedEpoch: fenced.epoch }));
 }
 let prepared = await handler.prepare(fencedRuntime, address, { person: input.person, viewDigest: shownDigest, call: handlerCall, reason, choice, ...(candidateBinding === undefined ? {} : { candidateBinding }) });
 if (candidateBinding !== undefined) {
  const ports = rt.agentReviewSource === undefined ? undefined : { reviewSource: rt.agentReviewSource };
  const refresh = () => readStudioAgentCandidateView(rt, address, { person: input.person, candidateId: candidateBinding!.candidateId, ...(ports === undefined ? {} : { ports }) });
  const refreshed = await refresh();
  if (refreshed.decisionDigest !== candidateDecisionDigest || refreshed.candidate.stageId !== candidateBinding.stageId) throw new StudioStageCallRefused("view_changed", "the candidate changed while the decision was prepared");
  if (refreshed.viewDigest !== candidateBinding.viewDigest) {
   if ((await handler.view(rt, address, input.person, options.reads)).viewDigest !== shownDigest) throw new StudioStageCallRefused("view_changed", "the stage changed while the decision was prepared");
   candidateBinding = { ...candidateBinding, viewDigest: refreshed.viewDigest };
   prepared = await handler.prepare(fencedRuntime, address, { person: input.person, viewDigest: shownDigest, call: handlerCall, reason, choice, candidateBinding });
   const final = await refresh();
   if (final.decisionDigest !== candidateDecisionDigest || final.viewDigest !== candidateBinding.viewDigest) throw new StudioStageCallRefused("view_changed", "the candidate changed while the decision was prepared");
  }
  return { ...await remember(prepared), candidate: { candidateId: candidateBinding.candidateId, viewDigest: candidateBinding.viewDigest } };
 }
 if (member === undefined && (await readStageAgentState(rt.db, address, input.stageId)).candidate?.state === "current") throw new StudioStageCallRefused("view_changed", "a candidate appeared while the decision was prepared");
 return remember(prepared);
}

export interface StudioRecordStageDecisionInput {
 readonly person: StudioPerson; readonly stageId: StageId; readonly challengeId: string; readonly response: Json; readonly access?: StudioAccess;
 readonly candidate?: { readonly candidateId: string; readonly viewDigest: string };
}
/**
 * Records a decision. A call that is refused because the version it was prepared on is no longer current is kept as history
 * for the owner (08 section 8 row 1); the refusal is rethrown unchanged and never gives the call any authority.
 */
export async function studioRecordStageDecision(rt: StudioRuntime, address: StudioAddress, input: StudioRecordStageDecisionInput, options: { readonly verifier: StudioAssertionVerifier }): Promise<{ readonly decisionIds: readonly string[] }> {
 try {
  return await recordStageDecision(rt, address, input, options);
 } catch (error) {
  await recordStaleDecisionRefusal(rt, address, { challengeId: input.challengeId, actor: input.person, error });
  throw error;
 }
}

async function recordStageDecision(rt: StudioRuntime, address: StudioAddress, input: StudioRecordStageDecisionInput, options: { readonly verifier: StudioAssertionVerifier }): Promise<{ readonly decisionIds: readonly string[] }> {
 const member = input.access?.viewer.kind === "member" ? input.access : undefined;
 if (member === undefined) await assertStudioPerson(rt.db, address, input.person);
 const handler = decisionHandler(input.stageId, await productionMedium(rt.db, address));
 const challenge = await readStudioReviewChallenge(rt.db, address, input.challengeId);
 if (member !== undefined) assertMemberMayRecord(handler.id, challenge, input.person);
 const prepared = await handler.prepared(rt, address, input.challengeId);
 const binding = challenge?.candidateBinding;
 if (input.candidate === undefined ? binding !== undefined : binding?.stageId !== input.stageId ||
  binding?.candidateId !== input.candidate.candidateId || binding?.viewDigest !== input.candidate.viewDigest) {
  throw new StudioStageCallRefused("view_changed", "the decision was prepared for a different candidate");
 }
 let candidateWrites: StudioDecisionWritePreparation | undefined;
 let decisionCandidate: StudioAgentCandidate | undefined;
 if (input.candidate !== undefined) {
  if (member !== undefined || prepared === null) throw new StudioStageCallRefused("not_eligible", "the candidate is not available for this decision");
  const candidate = await readStudioAgentCandidate(rt.db, address, input.candidate.candidateId);
  if (!candidate || candidate.stageId !== input.stageId) throw new StudioStageCallRefused("not_found", "candidate not found on this stage");
  decisionCandidate = candidate;
  const ports = rt.agentReviewSource === undefined ? undefined : { reviewSource: rt.agentReviewSource };
  const candidateInput = { person: input.person, ...input.candidate, ...(ports === undefined ? {} : { ports }) };
  candidateWrites = prepared.call === "accept" ? await prepareStudioAgentCandidateAccept(rt, address, candidateInput)
   : await prepareStudioAgentCandidateSendBack(rt, address, candidateInput);
 }
 if (prepared?.call === "accept") assertStageNotesCanAccept(await decisionNotes(rt.db, address, input.stageId, undefined, decisionCandidate));
 let decisionEpoch: string | null | undefined;
 const prepareDecisionWrites: StudioDecisionWritePreparation = async (reader, decisions) => {
  decisionEpoch = (await assertStudioWorkActive(reader, address)).epoch;
  // A price that moved while the passkey step was open: the person confirmed another amount.
  const preparedPrice = await readStudioPreparedPrice(reader, address, input.challengeId);
  if (preparedPrice?.ceilingMicros === "unbounded") throw new StudioStageCallRefused("price_unconfirmed", PRICE_UNCONFIRMED);
  if (isStudioEditorialStage(input.stageId) && prepared?.call === "send_back"
   && (await readAgentExecutor(reader, address.accountId)).choice === "studio"
   && typeof preparedPrice?.ceilingMicros !== "number")
   throw new StudioStageCallRefused("price_unconfirmed", STUDIO_EDITORIAL_PRICE_LINE, STUDIO_EDITORIAL_PRICE_LINE);
  if (preparedPrice !== null) await assertStudioPriceFence(reader, address, preparedPrice.fence);
  const currentChallenge = await readStudioReviewChallenge(reader, address, input.challengeId);
  if (studioDigest(currentChallenge?.candidateBinding ?? null) !== studioDigest(binding ?? null)) throw new StudioStageCallRefused("view_changed", "the candidate decision binding changed");
  if (member === undefined && input.candidate === undefined && (await readStageAgentState(reader, address, input.stageId)).candidate?.state === "current") throw new StudioStageCallRefused("view_changed", "a candidate is waiting for this decision");
  if (prepared?.call === "accept") assertStageNotesCanAccept(await decisionNotes(reader, address, input.stageId, undefined, decisionCandidate));
  const own = candidateWrites === undefined ? [] : await candidateWrites(reader, decisions);
  // The work this decision starts counts against the amount it was confirmed at, one budget for the challenge however many decisions it records.
  const budget = preparedPrice?.ceilingMicros == null ? null : newStudioCallBudget(address, studioCallBudgetId("decision", input.challengeId), preparedPrice.ceilingMicros);
  const approval = input.stageId === "shot-plan" && prepared?.call === "accept"
   ? decisions.find((decision) => decision.stage === "plan" && decision.subject.kind === "production" && decision.decision === "approve") : undefined;
  const listening = approval === undefined ? null : await prepareStudioListeningAcceptance(reader, address, {
   kind: "decision", stageId: "shot-plan", id: approval.id, budgetId: budget?.value.budgetId ?? null,
  });
  return [...own, ...(budget === null ? [] : [{ path: budget.path, value: { ...budget.value }, create: true }]),
   ...(listening === null ? [] : [{ path: listening.path, value: { ...listening.value }, create: false }])];
 };
 const prepareWrites = Object.assign(prepareDecisionWrites, { stageId: input.stageId });
 const recordOptions = { ...options, prepareWrites };
 let recorded: { readonly decisionIds: readonly string[] };
 if (member === undefined) {
  recorded = await handler.record(rt, address, { person: input.person, challengeId: input.challengeId, response: input.response }, recordOptions);
 } else {
  const db: StateDatabase = {
   get: rt.db.get.bind(rt.db), listActions: rt.db.listActions.bind(rt.db),
   transaction: (body) => rt.db.transaction(async (tx) => { await assertStudioAccessCurrent(tx, member); return body(tx); })
  };
  if (handler.id === "greenlight") {
   const decisions = await recordStudioGreenlight(db, address, { challengeId: input.challengeId, actor: input.person, response: input.response, access: member },
    { verifier: options.verifier, release: rt.release ?? STUDIO_GATE_RELEASE, ...(rt.clock === undefined ? {} : { clock: rt.clock }), ...(prepareWrites === undefined ? {} : { prepareWrites }) });
   recorded = { decisionIds: decisions.map((decision) => decision.id) };
  } else {
   recorded = await handler.record({ ...rt, db }, address, { person: input.person, challengeId: input.challengeId, response: input.response }, recordOptions);
  }
 }
 try {
  const act = { kind: "decision" as const, stageId: input.stageId, decisionIds: recorded.decisionIds };
  const entry = (await readStudioActJournal(rt.db, address))?.entries[studioDigest(act)];
  if (entry !== undefined && decisionEpoch !== undefined) await deliverAcceptedAct(rt, address, entry, decisionEpoch);
 } catch (error) {
  console.error("Studio continuation lookup failed", error instanceof Error ? error.name : typeof error);
 }
 return recorded;
}

/**
 * A member (an invited approver or screener) decides only the calls the owner delegates by handler: a handler outside the allowlist
 * is the owner's alone, and so is an escalation, which spends money on a model the owner chooses. Both refuse before the handler runs.
 */
const OWNER_DECIDES = "This decision is the owner's to make.";
const OWNER_CHOOSES = "The owner chooses how this shot goes on.";

function assertMemberMayPrepare(handlerId: StudioStageDecisionHandler["id"], call: "accept" | "send_back" | "choose"): void {
 if (!STUDIO_MEMBER_DECISION_HANDLERS.has(handlerId)) throw new StudioStageCallRefused("not_eligible", OWNER_DECIDES);
 if (call === "choose") throw new StudioStageCallRefused("not_eligible", OWNER_CHOOSES);
}

/**
 * A challenge is classified only when it is this member's own. A missing challenge and another person's get what they got before:
 * the engine's not_found, so a member learns nothing about what someone else prepared.
 */
function assertMemberMayRecord(handlerId: StudioStageDecisionHandler["id"], challenge: StudioReviewChallengeRecord | null, person: StudioPerson): void {
 if (!STUDIO_MEMBER_DECISION_HANDLERS.has(handlerId)) throw new StudioStageCallRefused("not_eligible", OWNER_DECIDES);
 if (challenge === null || canonicalStateJson(challenge.actor) !== canonicalStateJson(person)) return;
 if (challenge.challenge.stage === "escalation" || challenge.challenge.outcome !== undefined) throw new StudioStageCallRefused("not_eligible", OWNER_CHOOSES);
}

function decisionHandler(stageId: StageId, medium: "picture" | "audio"): StudioStageDecisionHandler {
 const registry = loadStudioStageRegistry();
 if (registry.byId[stageId] === undefined) throw new StudioStageCallRefused("not_found", "stage not found");
 const definition = effectiveStageDefinition(registry, stageId, { medium, form: null, story: null }).definition;
 const handler = studioStageModuleFor(stageId, medium).decision;
 if (definition.decision === null || handler === undefined || handler.id !== definition.decision.handler) {
  throw new StudioStageCallRefused("not_a_decision", "this stage has no decision handler");
 }
 return handler;
}


async function decisionNotes(db: StudioReader, address: StudioAddress, stageId: StageId, view?: StudioStageCallView, candidate?: StudioAgentCandidate): Promise<readonly StudioNoteState[]> {
 if (view !== undefined) await assertDecisionFence(db, address, view);
 const [callsHead, notesHead] = await Promise.all([readStageCallsHead(db, address, stageId), readStageNotesHead(db, address, stageId)]);
 const [calls, records] = await Promise.all([readStageCalls(db, address, stageId, callsHead), readStageNotes(db, address, stageId, notesHead)]);
 const sends = await readStageNoteSends(db, address, stageId, calls);
 if (view !== undefined) await assertDecisionFence(db, address, view);
 return noteStates(candidate === undefined ? records.filter(({ note }) => note.target === undefined) : candidateNotes(records, candidate), sends);
}

async function assertDecisionFence(db: StudioReader, address: StudioAddress, view: StudioStageCallView): Promise<void> {
 const [calls, notes, source] = await Promise.all([
  readStageCallsHead(db, address, view.stageId), readStageNotesHead(db, address, view.stageId),
  readStageSourceFence(db, address, view.fence.source.series?.id ?? null),
 ]);
 if (studioDigest(stageCallFence(view.binding, calls, notes, source)) !== studioDigest(view.fence)) {
  throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
 }
}

/** Refuses another account before reading the production. */
async function assertStudioPerson(db: StateDatabase, address: StudioAddress, person: StudioPerson): Promise<void> {
 if (person.kind !== "person" || person.accountId !== address.accountId) throw new StudioStageCallRefused("not_found", "studio production not found");
 await studioProductionOf(db, address);
}

