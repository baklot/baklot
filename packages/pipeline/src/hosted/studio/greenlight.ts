/**
 * The greenlight of a studio production (Phase D, slice B9; decisions L55 and L56 of docs/plans/studio-application/phase-d/DISPATCH.md).
 *
 * A person greenlights the board with a passkey. The review version is a `board` version over the production, bound to the
 * live binding (L55). Prepare requires evidence from each deciding authority of the plan and board gates; an unarmed
 * optional read remains visible when it arrives but does not hold the decision. Record reads the live bindings beside the
 * artifact fence and passes them to recordStudioDecision, so a script or policy change between prepare and record refuses.
 *
 * The passkey challenge is the review challenge hashed as L56 says (studioWebAuthnChallenge). The verifier is the injected
 * StudioAssertionVerifier; this module names no WebAuthn library.
 *
 * Review writes never move the production revision, the controller head or an action (L18). Prepare writes a version and a
 * challenge; record writes the decision records, the consumption and the review head only through the review engine.
 */
import { withReviewNoticeRecord } from "./review-notice-record.ts";
import { createHash } from "node:crypto";
import type { Principal, Role, DecisionValue, ControlMedium, StudioMedium } from "../../../../core/src/studio/common.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import type { StudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import type { StudioReviewChallenge, StudioReviewDecision, StudioReviewVersion } from "../../../../core/src/studio/review.ts";
import { StateConflict, type Json, type StateDatabase } from "../production-state.ts";
import { loadProviderCatalog } from "../provider-catalog.ts";
import { canonicalStateJson } from "../state-values.ts";
import type { WorkflowBinding, WorkflowEvidence } from "../workflow-graph.ts";
import { assertStudioAccessCurrent, StudioAccessRefused, type StudioAccess } from "./access.ts";
import { candidateNotes, readStudioAgentCandidate } from "./agent-candidates.ts";
import { loadStudioArtifacts } from "./artifact-store.ts";
import { INTENT_UNIT, studioDigest, studioReviewConsumedPath, studioSubjectKey, type StudioAssertionVerifier, type StudioRunValue } from "./contract.ts";
import { loadStudioBindingState, openStudioIntentReview, readStudioLiveReviewBindings, readStudioProductionView, type StudioBindingState } from "./controller.ts";
import { loadStudioRun, readStudioHead, readStudioPlanPointer, type StudioAddress, type StudioClockOptions, type StudioReader } from "./controller-core.ts";
import { prepareStudioConsentFence } from "./audio/consent-fence.ts";
import { readStudioCommission } from "./commission-store.ts";
import { readStudioWorkFence } from "./resume-hold.ts";
import { studioEvidenceNodes, studioGateBinding } from "./graph.ts";
import { studioUnitPolicies } from "./evaluation.ts";
import { STUDIO_DEPENDENCY_GRAPH, type StudioEvidenceNode } from "./dependency-graph.ts";
import { loadStudioCheckCalls, studioAuthorityDecides, studioAuthorityUnarmed, studioCheckArming, studioInstrumentCost, type StudioConfirmedChecks, type StudioJudgeCatalogOffer } from "./control-standing.ts";
import { STUDIO_INSTRUMENTS } from "./instruments/index.ts";
import { readStudioPolicy } from "./production.ts";
import { assertStageNotesCanAccept, noteStates, readStageNotes, readStageNoteSends, readStageSourceFence, StudioStageCallRefused, type StudioStageSourceFence } from "./stage-calls.ts";
import { studioShownDocuments } from "./shown-documents.ts";
import {
 loadStudioReviewState,
 prepareStudioDecision,
 readStudioReviewChallenge,
 recordStudioDecision,
 StudioDecisionRefused,
 studioCurrentVersion,
 studioEligibility,
 type StudioDecisionWritePreparation,
 type StudioCandidateDecisionBinding,
} from "./review.ts";
import { HUMAN_CURRENCY_KEYS } from "./human-currency.ts";
import { readStudioReviewVersion } from "./review-records.ts";

/** The gates the greenlight reads: each must have evidence on its live binding before prepare (L55). */
export type StudioGreenlightGate = "plan" | "board";

/** The human stage the greenlight is decided on: the board for a picture production, the plan for a sound-only one (L-IJ 4.3). */
export function studioGreenlightStage(medium: StudioMedium): "board" | "plan" {
 return medium === "audio" ? "plan" : "board";
}

/** The gates the greenlight reads: a sound-only production has no board. */
export function studioGreenlightGates(medium: StudioMedium): readonly StudioGreenlightGate[] {
 return medium === "audio" ? ["plan"] : ["plan", "board"];
}

/** The stage a person's notes on the greenlight are pinned to: Storyboard, or the Recording plan for sound. */
function greenlightNoteStage(medium: StudioMedium): "storyboard" | "shot-plan" {
 return medium === "audio" ? "shot-plan" : "storyboard";
}

/** The refusals prepare makes before it writes anything (L55). Record refuses with the review engine's codes. */
export type StudioGreenlightRefusalCode = "not_eligible" | "not_ready" | "view_changed" | "invalid_payload";

export class StudioGreenlightRefused extends Error {
 readonly code: StudioGreenlightRefusalCode;
 readonly reasons: readonly string[];

 constructor(code: StudioGreenlightRefusalCode, message: string, reasons: readonly string[] = []) {
  super(message);
  this.name = "StudioGreenlightRefused";
  this.code = code;
  this.reasons = reasons;
 }
}

export interface StudioGreenlightEvidence {
 readonly evidenceId: string;
 readonly authority: WorkflowEvidence["authority"];
 readonly result: WorkflowEvidence["result"];
}
/** A release-named confirmation and whether its stored call verifies. */
export interface StudioGreenlightConfirmationStanding {
 readonly instrument: string;
 readonly medium: ControlMedium;
 readonly authority: StudioEvidenceNode["authority"];
 readonly confirmed: boolean;
}


export interface StudioGreenlightGateView {
 /** The gate's live binding, which the evidence below is recorded against. */
 readonly binding: WorkflowBinding;
 /** Every evidence record on that live binding, whatever its result, in evidence id order. */
 readonly evidence: readonly StudioGreenlightEvidence[];
 /** Present only when a deciding or potentially deciding node names a confirmation. */
 readonly confirmationStanding?: readonly StudioGreenlightConfirmationStanding[];
}

/** What the person is shown before deciding (L55). Its digest is the viewing digest the prepare request carries. */
export interface StudioGreenlightView {
 readonly productionId: string;
 readonly planRevision: number;
 readonly planDigest: string;
 readonly greenlight: WorkflowBinding;
 readonly plan: StudioGreenlightGateView;
 readonly board?: StudioGreenlightGateView;
}

export type StudioGreenlightViewResult =
 | { readonly ok: true; readonly view: StudioGreenlightView; readonly digest: string }
 | { readonly ok: false; readonly reasons: readonly string[] };

export interface PrepareStudioGreenlightInput {
 readonly actor: Principal;
 /** Required for an invited approver; supplied by the authenticated route, never by request data. */
 readonly access?: StudioAccess;
 readonly release: StudioGateRelease;
 /** The digest of the greenlight view the person was shown. The server recomputes it; a mismatch refuses view_changed. */
 readonly viewingDigest: string;
 /** Approve by default. A reject carries its reason. */
 readonly decision?: { readonly value: DecisionValue; readonly reason?: string };
 readonly candidateBinding?: StudioCandidateDecisionBinding;
}

export interface PreparedStudioGreenlight {
 readonly challengeId: string;
 readonly challenge: StudioReviewChallenge;
 /** The WebAuthn challenge the browser signs: studioWebAuthnChallenge(challenge) (L56). */
 readonly webAuthnChallenge: string;
 readonly version: number;
 readonly viewDigest: string;
}

export interface RecordStudioGreenlightInput {
 readonly challengeId: string;
 readonly actor: Principal;
 /** Required for an invited approver; supplied by the authenticated route, never by request data. */
 readonly access?: StudioAccess;
 /** The passkey response. The verifier decides what it must name. */
 readonly response: Json;
}

export interface RecordStudioGreenlightOptions extends StudioClockOptions {
 readonly verifier: StudioAssertionVerifier;
 readonly release: StudioGateRelease;
 readonly prepareWrites?: StudioDecisionWritePreparation;
}

const BINDING_KEYS = ["artifactDigest", "inputDigest", "rubricDigest", "configDigest", "controlDigest", "implementationDigest"] as const;


/** The WebAuthn challenge of a review challenge (L56): base64url of the sha256 of its canonical JSON. */
export function studioWebAuthnChallenge(challenge: StudioReviewChallenge): string {
 return createHash("sha256").update(canonicalStateJson(challenge)).digest("base64url");
}

/** The digest of a greenlight view. The viewing digest a person is shown is this value (L55). */
export function studioGreenlightViewDigest(view: StudioGreenlightView): string {
 return studioDigest(view);
}

type GateViewResult = { readonly ok: true; readonly view: StudioGreenlightGateView } | { readonly ok: false; readonly reasons: readonly string[] };

/**
 * One gate's live binding and evidence. Authorities whose graph nodes do not decide need no evidence to open the view.
 */
function gateViewOf(state: StudioBindingState, run: StudioRunValue, gate: StudioGreenlightGate,
 confirmed: StudioConfirmedChecks, catalog: readonly StudioJudgeCatalogOffer[]): GateViewResult {
 const bound = studioGateBinding(state, INTENT_UNIT, gate);
 if (!bound.ok) return { ok: false, reasons: bound.reasons.map((reason) => `${gate}: ${reason}`) };
 const policy = studioUnitPolicies(state.policy).find((item) => item.station === "intent" && item.unitKind === INTENT_UNIT.kind && item.gate === gate);
 if (policy === undefined) return { ok: false, reasons: [`${gate} has no gate policy`] };
 const current = run.evidence.filter((item) => {
  if (item.station !== "intent" || item.unitId !== INTENT_UNIT.id || item.gate !== gate) return false;
  const instrumentNodes = studioEvidenceNodes(state).filter((node) =>
   node.unitKind === INTENT_UNIT.kind && node.gate === gate && node.authority === "instrument");
  const costOf = (node: StudioEvidenceNode) => studioInstrumentCost({ node, state, unit: INTENT_UNIT, release: state.release, registry: STUDIO_INSTRUMENTS() });
  if (item.authority === "instrument" && item.cost === undefined && instrumentNodes.some((node) => costOf(node) === "judged")) return false;
  const group = item.authority === "instrument" && item.cost !== undefined
   ? { cost: item.cost, instruments: instrumentNodes.filter((node) => costOf(node) === item.cost).map((node) => node.instrument) } : undefined;
  const live = studioGateBinding(state, INTENT_UNIT, gate, item.authority, group);
  return live.ok && ((item.authority === "human" ? HUMAN_CURRENCY_KEYS : BINDING_KEYS).every((key) => item.binding[key] === live.binding[key])
   || (item.authority === "instrument" && item.cost === undefined && BINDING_KEYS.every((key) => item.binding[key] === bound.binding[key])));
 });
 const evidence = current.map((item): StudioGreenlightEvidence => ({ evidenceId: item.evidenceId, authority: item.authority, result: item.result }))
  .sort((a, b) => (a.evidenceId < b.evidenceId ? -1 : a.evidenceId > b.evidenceId ? 1 : 0));
 const nodes = studioEvidenceNodes(state).filter((node) =>
  node.unitKind === INTENT_UNIT.kind && node.gate === gate && node.authority !== "human" && (policy.authorities as readonly string[]).includes(node.authority));
 const brief = state.artifacts.get("brief")?.content;
 const form = brief !== null && brief !== undefined && typeof brief === "object" && !Array.isArray(brief) ? brief.form : null;
 const applicable = nodes.filter((node) => typeof form !== "string" || node.requiredFor === undefined || (node.requiredFor as readonly string[]).includes(form));
 const unarmed = applicable.filter((node) => studioAuthorityUnarmed({ nodes: [node], release: state.release, confirmed, catalog }));
 if (unarmed.length > 0) return { ok: false, reasons: unarmed.map((node) => `${gate}: ${node.instrument} is unarmed`) };
 const missing = policy.authorities.filter((authority) => (authority === "human" || studioAuthorityDecides({
  nodes: applicable.filter((node) => node.authority === authority), release: state.release, confirmed, catalog,
 })) && !current.some((item) => item.authority === authority && item.decides !== false));
 if (missing.length > 0) return { ok: false, reasons: missing.map((authority) => `${gate} has no ${authority} evidence on its live binding`) };
 if (policy.authorities.includes("instrument")) for (const cost of ["free", "judged"] as const) {
  const group = applicable.filter((node) => node.authority === "instrument"
   && studioInstrumentCost({ node, state, unit: INTENT_UNIT, release: state.release, registry: STUDIO_INSTRUMENTS() }) === cost);
  if (group.length > 0 && studioAuthorityDecides({ nodes: group, release: state.release, confirmed, catalog })
   && !current.some((item) => item.authority === "instrument" && (item.cost ?? "free") === cost && item.decides !== false && item.result === "pass" && item.instrumentAvailable)) {
   return { ok: false, reasons: [`${gate} has no ${cost} instrument evidence on its live binding`] };
  }
 }
 const confirmationStanding: StudioGreenlightConfirmationStanding[] = [];
 if (state.release !== null) for (const node of applicable) {
  if (node.decides === "never") continue;
  for (const medium of node.media) {
   if (state.release.instruments[node.instrument]?.armed?.[medium] === undefined) continue;
   confirmationStanding.push({
    instrument: node.instrument, medium, authority: node.authority,
    confirmed: studioCheckArming({ node, medium, release: state.release, confirmed, catalog }) !== null
   });
  }
 }
 return { ok: true, view: { binding: bound.binding, evidence, ...(confirmationStanding.length === 0 ? {} : { confirmationStanding }) } };
}

/**
 * The greenlight view of a production under a state and its run. Each deciding authority needs current evidence.
 */
export function studioGreenlightView(input: { readonly productionId: string; readonly state: StudioBindingState; readonly run: StudioRunValue; readonly plan: { readonly revision: number; readonly digest: string }; readonly confirmed?: StudioConfirmedChecks; readonly catalog?: readonly StudioJudgeCatalogOffer[] }): StudioGreenlightViewResult {
 const reasons: string[] = [];
 const greenlight = studioGateBinding(input.state, INTENT_UNIT, "greenlight");
 if (!greenlight.ok) reasons.push(...greenlight.reasons.map((reason) => `greenlight: ${reason}`));
 const medium = input.state.medium ?? "picture";
 const plan = gateViewOf(input.state, input.run, "plan", input.confirmed ?? new Map(), input.catalog ?? []);
 const board = studioGreenlightGates(medium).includes("board") ? gateViewOf(input.state, input.run, "board", input.confirmed ?? new Map(), input.catalog ?? []) : null;
 if (!plan.ok) reasons.push(...plan.reasons);
 if (board !== null && !board.ok) reasons.push(...board.reasons);
 if (!greenlight.ok || !plan.ok || (board !== null && !board.ok)) return { ok: false, reasons };
 const view: StudioGreenlightView = {
  productionId: input.productionId,
  planRevision: input.plan.revision,
  planDigest: input.plan.digest,
  greenlight: greenlight.binding,
  plan: plan.view,
  ...(board === null || !board.ok ? {} : { board: board.view }),
 };
 return { ok: true, view, digest: studioGreenlightViewDigest(view) };
}

/** The greenlight view of a production, read outside any transaction. Not ready while intent has not started (L55). */
export async function readStudioGreenlightView(db: StateDatabase, address: StudioAddress, release: StudioGateRelease): Promise<StudioGreenlightViewResult> {
 if (await readStudioHead(db, address) === null) return { ok: false, reasons: ["intent is not started"] };
 const production = await readStudioProductionView(db, address, release);
 if (production.head === null || production.run === null) return { ok: false, reasons: ["intent is not started"] };
 const pointer = await readStudioPlanPointer(db, address);
 if (pointer === null) return { ok: false, reasons: ["production-plan has no revision"] };
 return studioGreenlightView({
  productionId: address.productionId, state: production.state, run: production.run,
  plan: { revision: pointer.revision, digest: pointer.digest }, confirmed: production.checkCalls, catalog: production.checkCatalog
 });
}

/**
 * The eligible reviewers of each role, from the policy (L55). A membership applies when it is granted to the production's
 * account or to the production itself, and is not revoked. Only persons are reviewers (L26).
 */
function eligibleReviewersOf(policy: StudioPolicySnapshot, accountId: string): StudioReviewVersion["eligibleReviewersByRole"] {
 const byRole: Partial<Record<Role, Extract<Principal, { kind: "person" }>[]>> = {};
 for (const membership of policy.memberships) {
  const principal = membership.principal;
  if (membership.revokedAt !== undefined || principal.kind !== "person") continue;
  const applies = (membership.scope === "account" && membership.scopeId === accountId) || (membership.scope === "production" && membership.scopeId === policy.productionId);
  if (!applies) continue;
  const reviewers = byRole[membership.role] ?? [];
  if (!reviewers.some((reviewer) => canonicalStateJson(reviewer) === canonicalStateJson(principal))) reviewers.push(principal);
  byRole[membership.role] = reviewers;
 }
 return byRole;
}

/** Check the release confirmations used by this view in the same transaction as the version or decision. */
async function assertGreenlightConfirmations(reader: StudioReader, view: StudioGreenlightView, release: StudioGateRelease): Promise<void> {
 const standing = [
  ...(view.plan.confirmationStanding ?? []).map((item) => ({ ...item, gate: "plan" as const })),
  ...(view.board?.confirmationStanding ?? []).map((item) => ({ ...item, gate: "board" as const })),
 ];
 if (standing.length === 0) return;
 const catalog = loadProviderCatalog().entries;
 const instruments: Record<string, StudioGateRelease["instruments"][string]> = {};
 for (const item of standing) instruments[item.instrument] = release.instruments[item.instrument]!;
 const confirmed = await loadStudioCheckCalls(reader, { ...release, instruments }, catalog);
 const nodes = STUDIO_DEPENDENCY_GRAPH().evidence as unknown as readonly StudioEvidenceNode[];
 for (const item of standing) {
  const node = nodes.find((candidate) => candidate.unitKind === INTENT_UNIT.kind && candidate.gate === item.gate
   && candidate.instrument === item.instrument && candidate.authority === item.authority);
  if (node === undefined || (studioCheckArming({ node, medium: item.medium, release, confirmed, catalog }) !== null) !== item.confirmed) {
   throw new StudioGreenlightRefused("view_changed", "a check's confirmation changed since the greenlight was shown");
  }
 }
}

/**
 * The board version the greenlight is decided on: the current one when its currency keys equal the live binding's, otherwise
 * a new one opened over the live binding (L55). The release digests are informational for a human decision (phase C2 L23),
 * so a release change that moves only them does not open a new version.
 */
async function greenlightVersion(
 db: StateDatabase,
 address: StudioAddress,
 input: { readonly release: StudioGateRelease; readonly digest: string; readonly eligibleReviewersByRole: StudioReviewVersion["eligibleReviewersByRole"]; readonly view: StudioGreenlightView; readonly access: StudioAccess | null; readonly source: StudioStageSourceFence },
 options: StudioClockOptions & { readonly expectedEpoch: string | null },
): Promise<StudioReviewVersion> {
 const medium = (await readStudioCommission(db, address))?.medium ?? "picture";
 const stage = studioGreenlightStage(medium);
 const documents = studioShownDocuments(stage, await loadStudioArtifacts(db, address));
 const current = studioCurrentVersion(await loadStudioReviewState(db, address), stage, { kind: "production" });
 if (current !== null && HUMAN_CURRENCY_KEYS.every((key) => current.version.binding[key] === input.view.greenlight[key])
  && canonicalStateJson(current.version.workingDocumentsShown) === canonicalStateJson(documents)) return current.version;
 // The version commits with its notice record, as every opening of a production's review does: the approvers are owed the mail.
 const noticed = withReviewNoticeRecord(db, address, { stage, notice: greenlightNoteStage(medium), eligible: input.eligibleReviewersByRole, now: options.clock ?? Date.now });
 const guarded: StateDatabase = {
  get: noticed.get.bind(noticed),
  listActions: noticed.listActions.bind(noticed),
  transaction: (body) => noticed.transaction(async (tx) => {
   if (input.access !== null) await assertStudioAccessCurrent(tx, input.access);
   // The source predates readiness and the reuse check. A later read could adopt another visit's new head.
   const source = await readStageSourceFence(tx, address, input.source.series?.id ?? null);
   if (studioDigest(source) !== studioDigest(input.source)) throw new StateConflict("the greenlight changed before the review opened");
   await assertGreenlightConfirmations(tx, input.view, input.release);
   return body(tx);
  }),
 };
 return openStudioIntentReview(
  guarded,
  address,
  stage,
  { release: input.release, eligibleReviewersByRole: input.eligibleReviewersByRole, viewingDigests: [input.digest], workingDocumentsShown: documents },
  { ...options, expectedEpoch: options.expectedEpoch },
 );
}

/** A send-back signs the actual open pinned notes; acceptance waits for every unanswered note. */
async function assertGreenlightNotes(reader: StudioReader, address: StudioAddress, decision: { readonly value: DecisionValue; readonly reason?: string }, binding?: StudioCandidateDecisionBinding): Promise<void> {
 const noteStage = greenlightNoteStage((await readStudioCommission(reader, address))?.medium ?? "picture");
 const records = await readStageNotes(reader, address, noteStage);
 const candidate = binding === undefined ? null : await readStudioAgentCandidate(reader, address, binding.candidateId);
 if (binding !== undefined && (candidate === null || candidate.stageId !== noteStage || binding.stageId !== noteStage)) {
  throw new StudioStageCallRefused("view_changed", "the candidate changed");
 }
 const scoped = candidate === null ? records.filter(({ note }) => note.target === undefined) : candidateNotes(records, candidate);
 const states = noteStates(scoped, await readStageNoteSends(reader, address, noteStage));
 if (decision.value === "approve") {
  assertStageNotesCanAccept(states);
  return;
 }
 const open = states.filter((item) => item.state === "open");
 if (binding === undefined ? !open.some((item) => item.note.anchor !== null) : open.length === 0) throw new StudioStageCallRefused("note_required", binding === undefined ? "Add a pinned note first." : "Add a candidate note first.");
 if (decision.reason !== open.map((item) => item.note.body).join("\n\n")) {
  throw new StudioGreenlightRefused("view_changed", "the notes changed since the greenlight was shown");
 }
}

function withGreenlightNoteGuard(db: StateDatabase, address: StudioAddress, decision: { readonly value: DecisionValue; readonly reason?: string }, access: StudioAccess | null, binding?: StudioCandidateDecisionBinding): StateDatabase {
 return {
  get: db.get.bind(db),
  listActions: db.listActions.bind(db),
  transaction: (body) => db.transaction(async (tx) => {
   if (access !== null) await assertStudioAccessCurrent(tx, access);
   await assertGreenlightNotes(tx, address, decision, binding);
   return body(tx);
  }),
 };
}

/** Owners keep their existing path; an invited approver must bring the server's access decision. */
function greenlightMemberAccess(address: StudioAddress, actor: Principal, access: StudioAccess | undefined): StudioAccess | null {
 if (actor.kind !== "person") throw new StudioAccessRefused();
 if (actor.accountId === address.accountId) return null;
 if (access === undefined || access.address.accountId !== address.accountId || access.address.productionId !== address.productionId
  || access.person.accountId !== actor.accountId || access.viewer.kind !== "member" || access.viewer.role !== "approver"
  || access.authorization.kind !== "member") throw new StudioAccessRefused();
 return access;
}

/** Open the ready picture review for an invited approver without preparing a decision or starting work. */
export async function openStudioGreenlightForMember(
 db: StateDatabase,
 address: StudioAddress,
 input: { readonly access: StudioAccess; readonly release: StudioGateRelease; readonly source?: StudioStageSourceFence },
 options: StudioClockOptions = {},
): Promise<StudioReviewVersion | null> {
 const access = input.access;
 if (access.viewer.kind !== "member" || access.viewer.role !== "approver"
  || access.authorization.kind !== "member" || access.person.accountId === address.accountId
  || access.address.accountId !== address.accountId || access.address.productionId !== address.productionId) return null;
 greenlightMemberAccess(address, access.person, access);
 const workEpoch = options.expectedEpoch !== undefined ? options.expectedEpoch : (await readStudioWorkFence(db, address)).epoch;
 await db.transaction((tx) => assertStudioAccessCurrent(tx, access));
 const source = input.source ?? await readStageSourceFence(db, address);
 const policy = await readStudioPolicy(db, address);
 const medium = (await readStudioCommission(db, address))?.medium ?? "picture";
 if (medium !== "picture" || studioEligibility(policy, access.person, studioGreenlightStage(medium), address.accountId) === null) return null;
 const read = await readStudioGreenlightView(db, address, input.release);
 if (!read.ok) return null;
 return greenlightVersion(db, address, {
  release: input.release, digest: read.digest, eligibleReviewersByRole: eligibleReviewersOf(policy, address.accountId),
  view: read.view, source, access,
 }, { ...options, expectedEpoch: workEpoch });
}

/**
 * Prepares one person's greenlight (L55, L56). It refuses, writing nothing: an actor who may not greenlight; a prepare before
 * the plan or board gate lacks evidence for one of its authorities on the live binding; a viewing digest unequal to the live view; a reject
 * with no reason. Otherwise it opens or reuses the board version and prepares the challenge through the review engine.
 */
export async function prepareStudioGreenlight(db: StateDatabase, address: StudioAddress, input: PrepareStudioGreenlightInput, options: StudioClockOptions = {}): Promise<PreparedStudioGreenlight> {
 const workEpoch = options.expectedEpoch !== undefined ? options.expectedEpoch : (await readStudioWorkFence(db, address)).epoch;
 const decision = input.decision ?? { value: "approve" as const };
 if (decision.value === "reject" && (decision.reason ?? "").trim() === "") throw new StudioGreenlightRefused("invalid_payload", "a reject carries its reason");
 const access = greenlightMemberAccess(address, input.actor, input.access);
 if (access !== null) await db.transaction((tx) => assertStudioAccessCurrent(tx, access));
 const source = await readStageSourceFence(db, address);
 const policy = await readStudioPolicy(db, address);
 const eligibleReviewersByRole = eligibleReviewersOf(policy, address.accountId);
 const medium: StudioMedium = (await readStudioCommission(db, address))?.medium ?? "picture";
 if (studioEligibility(policy, input.actor, studioGreenlightStage(medium), address.accountId) === null) {
  if (access !== null) throw new StudioAccessRefused();
  throw new StudioGreenlightRefused("not_eligible", "the actor may not greenlight this production");
 }
 const read = await readStudioGreenlightView(db, address, input.release);
 if (!read.ok) throw new StudioGreenlightRefused("not_ready", medium === "audio" ? "the greenlight waits for the plan gate to have evidence" : "the greenlight waits for the plan and board gates to have evidence", read.reasons);
 if (read.digest !== input.viewingDigest) throw new StudioGreenlightRefused("view_changed", "the greenlight changed since the view was shown");
 await assertGreenlightNotes(db, address, decision, input.candidateBinding);

 const version = await greenlightVersion(db, address, { release: input.release, digest: read.digest, eligibleReviewersByRole, view: read.view, source, access }, { ...options, expectedEpoch: workEpoch });
 const decisionInput = decision.reason === undefined ? { value: decision.value } : { value: decision.value, reason: decision.reason };
 const prepared = await prepareStudioDecision(withGreenlightNoteGuard(db, address, decisionInput, access, input.candidateBinding), address, { actor: input.actor, version: version.version, decision: decisionInput, viewDigest: read.digest, ...(input.candidateBinding === undefined ? {} : { candidateBinding: input.candidateBinding }) }, { ...options, expectedEpoch: workEpoch });
 return {
  challengeId: prepared.challengeId,
  challenge: prepared.challenge,
  webAuthnChallenge: studioWebAuthnChallenge(prepared.challenge),
  version: version.version,
  viewDigest: read.digest,
 };
}

/**
 * Records one passkey response to a greenlight challenge (L55, L56). Before the verifier runs, the greenlight view is recomputed
 * and must equal the viewing digest the challenge was prepared on (N2). A view the person did not see refuses view_changed, and
 * the challenge is not consumed. The live bindings are read beside the artifact fence and passed to recordStudioDecision as
 * `live`, so a binding that moved since prepare refuses with nothing written there. The verifier decides whether the response
 * is a valid assertion over the challenge; a verifier that throws refuses invalid_assertion. A refusal writes no decision and
 * consumes nothing, but a passkey verifier may already have advanced its signature counter (N5).
 */
export async function recordStudioGreenlight(db: StateDatabase, address: StudioAddress, input: RecordStudioGreenlightInput, options: RecordStudioGreenlightOptions): Promise<StudioReviewDecision[]> {
 const challenge = await readStudioReviewChallenge(db, address, input.challengeId);
 if (challenge === null) throw new StudioDecisionRefused("not_found", "no challenge has that id");
 if (canonicalStateJson(challenge.actor) !== canonicalStateJson(input.actor)) throw new StudioDecisionRefused("not_found", "no challenge of this actor has that id");
 if ((await db.get(studioReviewConsumedPath(address.accountId, address.productionId, input.challengeId))) !== null) throw new StudioDecisionRefused("challenge_consumed", "the challenge was already consumed");
 const access = greenlightMemberAccess(address, input.actor, input.access);
 if (access !== null) await db.transaction((tx) => assertStudioAccessCurrent(tx, access));
 const record = await readStudioReviewVersion(db, address, challenge.challenge.version);
 const medium = (await readStudioCommission(db, address))?.medium ?? "picture";
 const stage = studioGreenlightStage(medium);
 if (record === null || record.version.stage !== stage) throw new StudioDecisionRefused("not_found", "the challenge is not a greenlight");
 // The binding distinguishes an artifact change from a changed confirmation or evidence view.
 const shown = await readStudioGreenlightView(db, address, options.release);
 const live = await readStudioLiveReviewBindings(db, address, options.release, input.challengeId);
 if (!shown.ok) {
  const binding = live.bindings[studioSubjectKey(stage, record.version.subject)];
  if (binding === undefined || !HUMAN_CURRENCY_KEYS.every((key) => binding[key] === record.version.binding[key])) {
   throw new StudioDecisionRefused("binding_moved", "the greenlight binding moved since the decision was prepared");
  }
  throw new StudioGreenlightRefused("view_changed", "the greenlight no longer has its deciding evidence", shown.reasons);
 }
 const unmoved = BINDING_KEYS.every((key) => shown.view.greenlight[key] === record.version.binding[key]);
 if (unmoved && (challenge.viewDigest === undefined || shown.digest !== challenge.viewDigest)) {
  throw new StudioGreenlightRefused("view_changed", "the greenlight changed since the view was shown");
 }
 if (challenge.challenge.decision === undefined) throw new StudioDecisionRefused("invalid_payload", "a greenlight needs a decision");
 const decision = challenge.reason === undefined ? { value: challenge.challenge.decision } : { value: challenge.challenge.decision, reason: challenge.reason };
 return recordStudioDecision(
  withGreenlightNoteGuard(db, address, decision, access, challenge.candidateBinding),
  address,
  { challengeId: input.challengeId, actor: input.actor, response: input.response },
  {
   ...(options.prepareWrites === undefined ? {} : { prepareWrites: options.prepareWrites }),
   // An audio greenlight accepts the plan and the board, which no recording feeds, so its fence covers no recording lineage. A picture greenlight
   // needs no fence: its medium mints the inert clearance.
   ...(medium === "audio" ? { consent: await prepareStudioConsentFence({ db }, address, { refs: [], digests: [] }) } : {}),
   verifier: options.verifier, live, ...(options.clock === undefined ? {} : { clock: options.clock }),
   guard: (tx) => assertGreenlightConfirmations(tx, shown.view, options.release),
  },
 );
}
