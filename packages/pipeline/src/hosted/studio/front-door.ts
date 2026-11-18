/**
 * The studio service facade: production, account and stage operations used by the server.
 * Create and proposal acceptance advance the production's intent after their writes.
 */
import { createHash } from "node:crypto";
import type { IsProvenPredicate } from "../../../../core/src/measurability.ts";
import type { StudioAgentCandidate } from "../../../../core/src/studio/agent-work.ts";
import { creativeStationSchema, type ArtifactRef } from "../../../../core/src/studio/common.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import type { StageNoteAnchor } from "../../../../core/src/studio/stage-note.ts";
import { hostedProductionPath, StateConflict, type Json, type Production, type StateDatabase } from "../production-state.ts";
import { studioDigest, type StudioAssertionVerifier, type StudioChangeInterpreter, type StudioPerson } from "./contract.ts";
import type { StudioHostedExecutor, StudioToolPort, StudioWorkDispatcher } from "./agent-ports.ts";
import type { StudioAgentReviewSourcePort } from "./agent-work.ts";
import { acceptStudioAgentCandidate, candidateNotes, prepareStudioAgentCandidateAccept, prepareStudioAgentCandidateSendBack, prepareStudioCandidateNoteTarget, readStudioAgentCandidate, readStudioAgentCandidateView, sendBackStudioAgentCandidate } from "./agent-candidates.ts";
import { readStageAgentState } from "./agent-records.ts";
import type { StudioAdvanceRuntime } from "./loop.ts";
import { readStudioArtifact } from "./artifact-store.ts";
import { changeScopeOf } from "./change-scope.ts";
import { afterStudioAct } from "./after-act.ts";
import type { StudioAddress, StudioReader } from "./controller-core.ts";
import { recompileStudioPlan } from "./controller.ts";
import { isStudioState } from "./kind.ts";
import { seedStudioStarter } from "./starter.ts";
import { acceptStudioProposal, loadStudioProposal, rejectStudioProposal, requestStudioChange, studioProposalPreview, type DecideStudioProposalInput, type RequestStudioChangeInput, type RequestStudioChangeResult } from "./change.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { assertStudioAccessCurrent, type StudioAccess } from "./access.ts";
import { assertStudioMemberDecisionCurrent, readScopedStudioStageView } from "./scope.ts";
import { assertStudioNoteStageAccess, assertStudioReviewFence, writeStudioNoteWithdrawal } from "./review-pages.ts";
import type { StudioAnchorTargets } from "./anchors.ts";
import { studioReviewMediaFor, studioReviewMediaFrom, type StudioReviewMediaRead } from "./review-media.ts";
import { prepareStudioGreenlight, recordStudioGreenlight } from "./greenlight.ts";
import { assertStageNotesCanAccept, assertStageNotesCanSendBack, noteStates, openNoteBodies, pinStageNote, readStageCalls, readStageCallsHead, readStageNoteSends, readStageNotes, readStageNotesHead, readStagePinsFence, readStageSourceFence, recordStageCall, stageCallFence, StudioStageCallRefused, withdrawStageNote, type StudioNoteState, type StudioStageCallView, type StudioStageDecisionHandler } from "./stage-calls.ts";
import { loadStudioStageRegistry } from "./stage-registry.ts";
import { readStudioHomeView, readStudioProductionFrame, readStudioStageCallView, readStudioStageView, type StageId, type StudioHomeView, type StudioProductionFrameView, type StudioStageView, type StudioStageViewOptions } from "./stage-view.ts";
import { STUDIO_STAGE_MODULES } from "./stages/index.ts";
import { readStudioReviewChallenge, type PreparedStudioDecision, type StudioCandidateDecisionBinding, type StudioDecisionWritePreparation } from "./review.ts";
import { parseStudioTitle, STUDIO_TITLE_FORMAT, studioTitlePath } from "./title.ts";
import type { StudioMediaRuntime } from "./review-media.ts";
import { parseStudioIndex, STUDIO_PRODUCTION_INDEX_FORMAT, studioIndexPath } from "./production-index.ts";
import {
 readStudioKeysView,
 readStudioLimitsView,
 studioAgentsViewOf,
 studioProductionOf,
 StudioViewRefused,
 studioProposalViewOf,
 type StudioAgentGrant,
 type StudioAgentsView,
 type StudioAgentsViewInput,
 type StudioKeysView,
 type StudioLimitsView,
 type StudioProposalView,
} from "./views.ts";

export { studioNewView } from "./views.ts";
export type { StudioAgentGrant, StudioAgentsView, StudioKeysView, StudioLimitsView, StudioNewView, StudioProposalView } from "./views.ts";
export type { StageId, StudioHomeView, StudioProductionFrameView, StudioStageView, StudioStageViewOptions } from "./stage-view.ts";
export type { PreparedStudioDecision } from "./review.ts";

/**
 * The runtime the server builds once per process (spec section 5). `interpreter` is the hosted change interpreter, or null
 * when Change is unavailable. `isProven`, the lease fields and `release` are the loop's (loop.ts): create and accept advance
 * the intent with them.
 */
export interface StudioRuntime {
 readonly db: StateDatabase;
 readonly clock?: () => number;
 readonly leaseMs: number;
 readonly maxClockSkewMs: number;
 readonly isProven: IsProvenPredicate;
 /** Null means Change is unavailable for this account. */
 readonly interpreter: StudioChangeInterpreter | null;
 /** The gate release the bindings read. Absent: the generated release (release-data.ts). */
 readonly release?: StudioGateRelease;
 readonly catalog?: NonNullable<StudioAdvanceRuntime["catalog"]>;
 readonly measure?: NonNullable<StudioAdvanceRuntime["measure"]>;
 readonly agentExecutor?: StudioHostedExecutor;
 readonly workDispatcher?: StudioWorkDispatcher;
 readonly agentReviewSource?: StudioAgentReviewSourcePort;
 readonly tools?: StudioToolPort;
 readonly media?: StudioMediaRuntime;
}


export interface CreateStudioProductionInput {
 /** The account the production belongs to. Opaque; minted by the identity layer, never read from the request body. */
 readonly accountId: string;
 /** The person who creates it. Must hold the account. */
 readonly person: StudioPerson;
 /** The title the create form carries. Trimmed; 1 to 200 bytes. */
 readonly title: string;
 /** A random value the create form carries, so a double submit replays to the same production. 1 to 200 bytes. */
 readonly createToken: string;
}

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/**
 * The production id of a create: `studio-` plus the first 26 base32 characters of sha256(accountId, newline, createToken)
 * (decision L43). The same account and token always name the same production.
 */
export function studioProductionIdOf(accountId: string, createToken: string): string {
 const digest = createHash("sha256").update(`${accountId}\n${createToken}`, "utf8").digest();
 return `studio-${base32(digest).slice(0, 26)}`;
}

/**
 * Creates the studio production from the starter (L42 to L46), or replays a create with the same account and token. Writes
 * the starter, then the title and the account's index entry; a replay writes nothing it has already written. Refuses an
 * outbox-v2 production with the same id, a title that differs from the stored one, and a person outside the account.
 */
export async function createStudioProduction(rt: StudioRuntime, input: CreateStudioProductionInput): Promise<{ readonly productionId: string }> {
 const title = input.title.trim();
 if (!boundedText(title)) throw new StudioViewRefused("invalid_input", "a title is 1 to 200 bytes");
 if (!boundedText(input.createToken)) throw new StudioViewRefused("invalid_input", "a create token is 1 to 200 bytes");
 if (input.person.accountId !== input.accountId) throw new StudioViewRefused("forbidden", "only the account's own person creates its productions");
 const productionId = studioProductionIdOf(input.accountId, input.createToken);
 const address: StudioAddress = { accountId: input.accountId, productionId };
 const existing = await rt.db.get<Production>(hostedProductionPath(input.accountId, productionId));
 if (existing !== null && !isStudioState(existing.state)) throw new StudioViewRefused("not_studio", "the production id belongs to another kind of production");
 const clock = rt.clock ?? Date.now;
 await seedStudioStarter(rt.db, address, input.person, { clock });
 const compiled = await recompileStudioPlan(rt.db, address, { clock });
 if (compiled.failures.length > 0) throw new StudioViewRefused("conflict", "the starter does not compile");
 await ensureTitle(rt.db, address, title);
 await ensureIndexEntry(rt.db, input.accountId, productionId, new Date(clock()).toISOString());
 await afterStudioAct(rt, address, { kind: "commission" });
 return { productionId };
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
 readonly candidate?: { readonly candidateId: string; readonly viewDigest: string };
}
export async function studioStageCall(rt: StudioRuntime, address: StudioAddress, input: StudioStageCallInput, options: StudioStageViewOptions): Promise<{ readonly callId: string | null }> {
 const view = await readStudioStageCallView(rt, address, input.person, input.stageId, options);
 if (view.viewDigest !== input.viewDigest) throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
 const agent = await readStageAgentState(rt.db, address, input.stageId);
 if (input.candidate === undefined && agent.candidate?.state === "current") throw new StudioStageCallRefused("not_eligible", "the current candidate must be named");
 if (input.candidate !== undefined) {
  if (view.decisionStage) throw new StudioStageCallRefused("passkey_required", "this stage needs a passkey decision");
  if (agent.candidate?.state !== "current" || agent.candidate.candidateId !== input.candidate.candidateId) throw new StudioStageCallRefused("view_changed", "the candidate changed");
  const ports = rt.agentReviewSource === undefined ? undefined : { reviewSource: rt.agentReviewSource };
  const candidate = { person: input.person, ...input.candidate, ...(ports === undefined ? {} : { ports }) };
  if (input.call === "send_back") {
   const sent = await sendBackStudioAgentCandidate(rt, address, candidate);
   await afterStudioAct(rt, address, { kind: "stage_call", stageId: input.stageId, callId: sent.callId });
   return sent;
  }
  const accepted = await acceptStudioAgentCandidate(rt, address, candidate);
  const first = accepted.revisions[0];
  if (first === undefined) throw new StateConflict("candidate acceptance returned no revisions");
  await afterStudioAct(rt, address, { kind: "version", stageId: input.stageId, artifactId: first.artifactId, revision: first.revision });
  return { callId: null };
 }
 const recorded = await recordStageCall(rt, address, {
  person: input.person, call: input.call, clientViewDigest: input.viewDigest, view,
  guard: async (tx) => {
   const current = await readStageAgentState(tx, address, input.stageId);
   if (current.candidate?.state === "current") throw new StudioStageCallRefused("view_changed", "a candidate is waiting for a call");
  },
 });
 await afterStudioAct(rt, address, { kind: "stage_call", stageId: input.stageId, callId: recorded.callId });
 return recorded;
}

export interface StudioPinStageNoteInput {
 readonly person: StudioPerson; readonly stageId: StageId; readonly viewDigest: string; readonly body: string; readonly anchor?: StageNoteAnchor;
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
  if (imageAnchor && block.type === "board") for (const card of block.board.cards) if (!card.textOnly && card.sketch !== null) addImage(card.sketch, card.shotId);
  if (lineAnchor !== null && block.type === "page" && block.artifactId === lineAnchor.artifactId && block.revision === lineAnchor.revision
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
 if (input.anchor !== undefined && (input.anchor.kind === "timeline" || input.anchor.kind === "frame" || input.anchor.kind === "time")
  && shown.made.kind === "player") {
  sourceStage = shown.made.player.stageId;
  sourceVersion = shown.made.player.current;
  const hook = STUDIO_STAGE_MODULES[sourceStage].reviewSource;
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

export async function studioWithdrawStageNote(rt: StudioRuntime, address: StudioAddress, input: { readonly person: StudioPerson; readonly stageId: StageId; readonly noteId: string; readonly access?: StudioAccess }): Promise<{ readonly noteId: string }> {
 if (input.access?.viewer.kind === "member") {
  const access = input.access;
  return rt.db.transaction((tx) => writeStudioNoteWithdrawal(tx, access, { stageId: input.stageId, noteId: input.noteId, at: new Date(rt.clock?.() ?? Date.now()).toISOString() }));
 }
 await assertStudioPerson(rt.db, address, input.person);
 return withdrawStageNote(rt, address, input);
}


function boundedText(value: string): boolean {
 return value.length > 0 && Buffer.byteLength(value, "utf8") <= 200;
}

/** Writes the production's title once. A replay with the same title writes nothing; a different one refuses. */
async function ensureTitle(db: StateDatabase, address: StudioAddress, title: string): Promise<void> {
 const path = studioTitlePath(address.accountId, address.productionId);
 await db.transaction(async (tx) => {
  const stored = await tx.get<Json>(path);
  if (stored === null) {
   tx.create(path, { format: STUDIO_TITLE_FORMAT, title });
   return;
  }
  if (parseStudioTitle(stored) !== title) throw new StudioViewRefused("conflict", "the production already has a different title");
 });
}

/** Appends the production to the account's index once, in creation order. */
async function ensureIndexEntry(db: StateDatabase, accountId: string, productionId: string, createdAt: string): Promise<void> {
 const path = studioIndexPath(accountId);
 await db.transaction(async (tx) => {
  const stored = await tx.get<Json>(path);
  const entries = stored === null ? [] : [...parseStudioIndex(stored)];
  if (entries.some((entry) => entry.productionId === productionId)) return;
  tx.set(path, { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [...entries, { productionId, createdAt }] });
 });
}

function base32(bytes: Uint8Array): string {
 let buffered = 0;
 let bits = 0;
 let out = "";
 for (const byte of bytes) {
  buffered = ((buffered << 8) | byte) & 0xffffff;
  bits += 8;
  while (bits >= 5) {
   out += BASE32_ALPHABET[(buffered >>> (bits - 5)) & 31];
   bits -= 5;
  }
 }
 if (bits > 0) out += BASE32_ALPHABET[(buffered << (5 - bits)) & 31];
 return out;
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
 const record = await loadStudioProposal(rt.db, address, input.proposalId);
 if (record === null) throw new StudioViewRefused("not_found", "proposal not found");
 const previewInput = { ...input, release: input.release ?? rt.release ?? STUDIO_GATE_RELEASE };
 const preview = await studioProposalPreview(rt, address, previewInput);
 const readings = await Promise.all((preview.clarification?.readings ?? []).map(async (reading) =>
  [reading.id, await studioProposalPreview(rt, address, { ...previewInput, readingId: reading.id })] as const));
 return studioProposalViewOf(preview, record, input.person, Object.fromEntries(readings));
}

/** Accepts a proposal (L59). A replay returns the revision it wrote. */
export async function studioAcceptProposal(rt: StudioRuntime, address: StudioAddress, input: DecideStudioProposalInput): Promise<{ readonly revision: number }> {
 if (input.person.kind !== "person" || input.person.accountId !== address.accountId) return acceptStudioProposal(rt, address, input);
 const record = await loadStudioProposal(rt.db, address, input.proposalId);
 const target = record?.request.target;
 const recordedStage = creativeStationSchema.safeParse(record?.context.items.find((item) => item.kind === "station-scope")?.id);
 const base = recordedStage.success || target === undefined ? null : await readStudioArtifact(rt.db, { ...address, artifactId: target.artifactId, revision: target.baseRevision });
 const stageId = recordedStage.success ? recordedStage.data : (base === null ? null : changeScopeOf(base.revision.type)?.stageId ?? null);
 const accepted = await acceptStudioProposal(rt, address, input);
 await afterStudioAct(rt, address, target !== undefined && stageId !== null
  ? { kind: "version", stageId, artifactId: target.artifactId, revision: accepted.revision }
  : { kind: "proposal_accepted", proposalId: input.proposalId });
 return accepted;
}

/** Rejects a proposal. It writes only the decision marker. */
export async function studioRejectProposal(rt: StudioRuntime, address: StudioAddress, input: DecideStudioProposalInput & { readonly reason?: string }): Promise<void> {
 return rejectStudioProposal(rt, address, input);
}

/** The keys screen of a signed-in person's account. Records only: no key, no digest of a key, no write. */
export async function studioKeysView(rt: StudioRuntime, person: StudioPerson): Promise<StudioKeysView> {
 return readStudioKeysView(rt.db, accountOf(person));
}

/** The limits screen of a signed-in person's account. Records only: no write. */
export async function studioLimitsView(rt: StudioRuntime, person: StudioPerson): Promise<StudioLimitsView> {
 return readStudioLimitsView(rt.db, accountOf(person));
}

/** The Connected agents screen of a signed-in person's account, built from records the server has read. */
export function studioAgentsView(person: StudioPerson, grants: readonly StudioAgentGrant[], input: StudioAgentsViewInput): StudioAgentsView {
 accountOf(person);
 return studioAgentsViewOf(grants, input);
}

function accountOf(person: StudioPerson): string {
 if (person.kind !== "person") throw new StudioViewRefused("forbidden", "only a person of the account sees its keys and limits");
 return person.accountId;
}

export interface StudioPrepareStageDecisionInput { readonly person: StudioPerson; readonly stageId: StageId; readonly call: "accept" | "send_back"; readonly viewDigest: string; readonly candidate?: { readonly candidateId: string; readonly viewDigest: string }; readonly access?: StudioAccess; readonly ownerAgentGrants?: (accountId: string) => Promise<StudioStageViewOptions["reads"]["agentGrants"]> }
export async function studioPrepareStageDecision(rt: StudioRuntime, address: StudioAddress, input: StudioPrepareStageDecisionInput, options: StudioStageViewOptions): Promise<PreparedStudioDecision & { readonly candidate?: { readonly candidateId: string; readonly viewDigest: string } }> {
 const member = input.access?.viewer.kind === "member" ? input.access : undefined;
 if (member === undefined) await assertStudioPerson(rt.db, address, input.person);
 const definition = loadStudioStageRegistry().byId[input.stageId];
 const handler = decisionHandler(input.stageId);
 if (definition.decision?.applies === "when_open" && !(await handler.view(rt, address, input.person, options.reads)).ready) {
  throw new StudioStageCallRefused("not_a_decision", "this stage has no decision open");
 }
 if (member !== undefined && input.ownerAgentGrants === undefined) throw new Error("member decision requires an owner grant reader");
 const handlerDigest = member === undefined ? null : await assertStudioMemberDecisionCurrent(rt, member, input.stageId, input.viewDigest, options, input.ownerAgentGrants!);
 const view = await readStudioStageCallView(rt, address, member === undefined ? input.person : { kind: "person", accountId: address.accountId }, input.stageId, options);
 if (!view.decisionStage) throw new StudioStageCallRefused("not_a_decision", "this stage has no decision open");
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
 let reason: string | null = null;
 if (input.call === "accept") assertStageNotesCanAccept(notes);
 else {
  assertStageNotesCanSendBack(notes);
  reason = openNoteBodies(notes).join("\n\n");
 }
 const shownDigest = handlerDigest ?? (await handler.view(rt, address, input.person, options.reads)).viewDigest;
 await assertDecisionFence(rt.db, address, view);
 if (member !== undefined && handler.id === "greenlight") {
  return prepareStudioGreenlight(rt.db, address, {
   actor: input.person, release: rt.release ?? STUDIO_GATE_RELEASE, viewingDigest: shownDigest,
   decision: input.call === "accept" ? { value: "approve" } : { value: "reject", ...(reason === null ? {} : { reason }) }, access: member
  }, rt.clock === undefined ? {} : { clock: rt.clock });
 }
 let prepared = await handler.prepare(rt, address, { person: input.person, viewDigest: shownDigest, call: input.call, reason, ...(candidateBinding === undefined ? {} : { candidateBinding }) });
 if (candidateBinding !== undefined) {
  const ports = rt.agentReviewSource === undefined ? undefined : { reviewSource: rt.agentReviewSource };
  const refresh = () => readStudioAgentCandidateView(rt, address, { person: input.person, candidateId: candidateBinding!.candidateId, ...(ports === undefined ? {} : { ports }) });
  const refreshed = await refresh();
  if (refreshed.decisionDigest !== candidateDecisionDigest || refreshed.candidate.stageId !== candidateBinding.stageId) throw new StudioStageCallRefused("view_changed", "the candidate changed while the decision was prepared");
  if (refreshed.viewDigest !== candidateBinding.viewDigest) {
   if ((await handler.view(rt, address, input.person, options.reads)).viewDigest !== shownDigest) throw new StudioStageCallRefused("view_changed", "the stage changed while the decision was prepared");
   candidateBinding = { ...candidateBinding, viewDigest: refreshed.viewDigest };
   prepared = await handler.prepare(rt, address, { person: input.person, viewDigest: shownDigest, call: input.call, reason, candidateBinding });
   const final = await refresh();
   if (final.decisionDigest !== candidateDecisionDigest || final.viewDigest !== candidateBinding.viewDigest) throw new StudioStageCallRefused("view_changed", "the candidate changed while the decision was prepared");
  }
  return { ...prepared, candidate: { candidateId: candidateBinding.candidateId, viewDigest: candidateBinding.viewDigest } };
 }
 if (member === undefined && (await readStageAgentState(rt.db, address, input.stageId)).candidate?.state === "current") throw new StudioStageCallRefused("view_changed", "a candidate appeared while the decision was prepared");
 return prepared;
}

export interface StudioRecordStageDecisionInput {
 readonly person: StudioPerson; readonly stageId: StageId; readonly challengeId: string; readonly response: Json; readonly access?: StudioAccess;
 readonly candidate?: { readonly candidateId: string; readonly viewDigest: string };
}
export async function studioRecordStageDecision(rt: StudioRuntime, address: StudioAddress, input: StudioRecordStageDecisionInput, options: { readonly verifier: StudioAssertionVerifier }): Promise<{ readonly decisionIds: readonly string[] }> {
 const member = input.access?.viewer.kind === "member" ? input.access : undefined;
 if (member === undefined) await assertStudioPerson(rt.db, address, input.person);
 const handler = decisionHandler(input.stageId);
 const prepared = await handler.prepared(rt, address, input.challengeId);
 const challenge = await readStudioReviewChallenge(rt.db, address, input.challengeId);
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
 const prepareWrites: StudioDecisionWritePreparation = async (reader, decisions) => {
  const currentChallenge = await readStudioReviewChallenge(reader, address, input.challengeId);
  if (studioDigest(currentChallenge?.candidateBinding ?? null) !== studioDigest(binding ?? null)) throw new StudioStageCallRefused("view_changed", "the candidate decision binding changed");
  if (member === undefined && input.candidate === undefined && (await readStageAgentState(reader, address, input.stageId)).candidate?.state === "current") throw new StudioStageCallRefused("view_changed", "a candidate is waiting for this decision");
  if (prepared?.call === "accept") assertStageNotesCanAccept(await decisionNotes(reader, address, input.stageId, undefined, decisionCandidate));
  return candidateWrites === undefined ? [] : candidateWrites(reader, decisions);
 };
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
 if (input.candidate !== undefined && prepared?.call === "accept") await recompileStudioPlan(rt.db, address, rt.clock === undefined ? {} : { clock: rt.clock });
 await afterStudioAct(rt, address, { kind: "decision", stageId: input.stageId, decisionIds: recorded.decisionIds });
 return recorded;
}

function decisionHandler(stageId: StageId): StudioStageDecisionHandler {
 const definition = loadStudioStageRegistry().byId[stageId];
 if (definition === undefined) throw new StudioStageCallRefused("not_found", "stage not found");
 const handler = STUDIO_STAGE_MODULES[stageId].decision;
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

