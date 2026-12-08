/**
 * Review records and decisions of a studio-v1 production (Phase C3 S1; L23 to L27 of docs/plans/studio-application/phase-c3-c4/DISPATCH.md).
 *
 * Review records live outside the production fence. Opening a version, preparing a challenge and recording decisions
 * never move production.revision, the controller head or an action (L18). Currency is per (stage, subject): the head
 * maps each subject key to the latest version that names it, so a later round naming other shots supersedes nothing.
 *
 * Passkey verification is the injected StudioAssertionVerifier. A decision is written once: one transaction consumes its
 * challenge and writes every record of the assertion, or none.
 *
 * Human currency. A decision is current on the four digests that judge the bytes and their inputs: artifactDigest,
 * inputDigest, rubricDigest and configDigest. The release digests (controlDigest, implementationDigest) are informational
 * for a human decision, so a release that changes only instruments does not make a person decide again (phase C2 L23).
 *
 * Live bindings. The bindings a decision reads are supplied with the artifact fence and the policy version they were read
 * under. Recording recomputes that fence inside its transaction, so an artifact, a policy or a binding that moved while
 * the verifier ran refuses the decision (phase C3 L25).
 */
import { creativeStationSchema, digestSchema, type ArtifactRef, type CreativeStation, type DecisionValue, type HumanStage, type Principal, type Role } from "../../../../core/src/studio/common.ts";
import { HUMAN_CURRENCY_KEYS } from "./human-currency.ts";
import { studioAgentCandidateHeadSchema, studioAgentCandidateIdSchema, studioAgentCandidateSchema } from "../../../../core/src/studio/agent-work.ts";
import { validateStudioPolicySnapshot, type StudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import {
 validateReviewChallenge,
 validateReviewDecision,
 validateReviewVersion,
 type StudioReviewChallenge,
 type StudioReviewDecision,
 type StudioReviewOutcome,
 type StudioStillRoundItem,
 type StudioTakeRoundItem,
 type StudioReviewVersion,
} from "../../../../core/src/studio/review.ts";
import { hostedProductionPath, StateConflict, type Json, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget, canonicalStateJson, StateValueIntegrityError } from "../state-values.ts";
import type { HumanReviewBinding, WorkflowBinding, WorkflowEvidence, WorkflowHumanAuthority, WorkflowHumanReview } from "../workflow-graph.ts";
import type { StationSlug } from "../../schema.ts";
import {
 CUT_UNIT,
 DELIVER_UNIT,
 INTENT_UNIT,
 shotUnit,
 studioDigest,
 studioPolicyPath,
 studioReviewChallengePath,
 studioReviewConsumedPath,
 studioReviewDecisionPath,
 studioReviewHeadPath,
 studioReviewVersionPath,
 studioReviewVersionStatePath,
 studioSubjectKey,
 type StudioAssertionVerifier,
 type StudioSubject,
} from "./contract.ts";
import { studioArtifactFence } from "./artifact-store.ts";
import { readStudioConsentIdentity, withInertStudioConsentClearance, withStudioConsentClearance, writeStudioDecision, type StudioConsentFence } from "./audio/consent-fence.ts";
import { prepareStudioStudyRequest, studioStudyForRejection } from "./study-request.ts";
import { assertActive, asJson, iso, nowOf, type StudioAddress, type StudioClockOptions, type StudioReader } from "./controller-core.ts";
import { STUDIO_REVIEW_CHALLENGE_EPOCH_FORMAT, STUDIO_REVIEW_CHALLENGE_FORMAT, STUDIO_REVIEW_CONSUMED_FORMAT, STUDIO_REVIEW_HEAD_FORMAT, STUDIO_REVIEW_VERSION_STATE_FORMAT, isStudioState } from "./kind.ts";
import { agentCandidateHeadPath, agentCandidatePath } from "./agent-records.ts";
import { isStudioProductionArchived } from "./production-listing.ts";
import { prepareStudioActJournal } from "./act-journal-store.ts";
import { assertStudioWorkActive } from "./resume-hold.ts";
import { effectiveStageDefinition, loadStudioStageRegistry } from "./stage-registry.ts";
import { readStudioReviewVersion, type StudioReviewHead, type StudioReviewVersionState } from "./review-records.ts";

/** A passkey challenge lives this long, as cld's native review does (L27). */
export const STUDIO_CHALLENGE_LIFETIME_MS = 300_000;

export type StudioReviewBinding = StudioReviewVersion["binding"];
/** One shot of a round: of stills (the still's media digest and the still gate's binding, L25) or of takes (the take's media digest and the review gate's binding). */
export type StudioRoundItem = StudioStillRoundItem | StudioTakeRoundItem;
/** One item of a decision vector: a decision for one shot of the round, and its reason when it is a reject. */
export type StudioVectorItem = NonNullable<StudioReviewChallenge["vector"]>[number];
type MembershipPrincipal = StudioPolicySnapshot["memberships"][number]["principal"];

export type StudioDecisionRefusalCode =
 | "not_found"
 | "version_superseded"
 | "invalid_payload"
 | "invalid_assertion"
 | "binding_moved"
 | "challenge_expired"
 | "challenge_consumed";

/** A review write refused with a code. Nothing was written. */
export class StudioDecisionRefused extends Error {
 constructor(readonly code: StudioDecisionRefusalCode, message: string) {
  super(message);
  this.name = "StudioDecisionRefused";
 }
}

/**
 * A passkey challenge at `<production>/reviewChallenges/<b64(id)>`. `reason` is the reject reason of a single decision: the
 * challenge schema has no field for it, so the challenge id is a digest that includes it.
 */
export interface StudioCandidateDecisionBinding {
 readonly stageId: CreativeStation;
 readonly candidateId: string;
 readonly viewDigest: string;
}

export interface StudioReviewChallengeRecord {
 readonly format: typeof STUDIO_REVIEW_CHALLENGE_FORMAT;
 readonly challenge: StudioReviewChallenge;
 readonly actor: Principal;
 readonly subjectKeys: readonly string[];
 readonly reason?: string;
 /** The viewing digest a greenlight challenge was prepared on (N2). Record recomputes the view and refuses view_changed on a mismatch. */
 readonly viewDigest?: string;
 readonly candidateBinding?: StudioCandidateDecisionBinding;
 /** Missing on historical records, which remain readable but cannot authorize a decision. */
 readonly preparedWorkEpoch?: { readonly format: typeof STUDIO_REVIEW_CHALLENGE_EPOCH_FORMAT; readonly epoch: string | null };
 readonly createdAt: string;
 readonly expiresAt: string;
}

/** A challenge's consumption at `<challenge>/consumed/current`, created once in the decision transaction. */
export interface StudioReviewConsumed {
 readonly format: typeof STUDIO_REVIEW_CONSUMED_FORMAT;
 readonly consumedAt: string;
 readonly credentialId: string;
 readonly decisionIds: readonly string[];
}

/** One review version with its state and the decisions recorded against it. */
export interface StudioReviewVersionRecord {
 readonly version: StudioReviewVersion;
 readonly state: StudioReviewVersionState;
 readonly decisions: readonly StudioReviewDecision[];
}

/** Every review record of a production. `versions` is in ascending version order. */
export interface StudioReviewState {
 readonly head: StudioReviewHead | null;
 readonly versions: readonly StudioReviewVersionRecord[];
}

export interface OpenStudioReviewInput {
 readonly stage: HumanStage;
 /** The subject of a single-subject version. Omitted for a round, whose subject is the production. */
 readonly subject?: StudioSubject;
 /** The items of a round of shot stills (stage still). Omitted otherwise. */
 readonly round?: readonly StudioRoundItem[];
 readonly binding: StudioReviewBinding;
 readonly eligibleReviewersByRole: StudioReviewVersion["eligibleReviewersByRole"];
 readonly viewingDigests: readonly string[];
 readonly workingDocumentsShown: readonly ArtifactRef[];
 readonly openedAtProductionRevision: number;
 /** The artifact fence the items and bindings were computed under. The opening is refused, writing nothing, when the artifacts moved since (S8 decision 6). */
 readonly artifactFence?: string;
 /** The review head's sequence the items and bindings were computed under. Refused, writing nothing, when it moved (S8 decision 4). */
 readonly reviewSequence?: number | null;
 /** Rounds only: the current candidate artifact of each judged shot, by shot id: its still, or its take (S8 decision 3). */
 readonly candidates?: Readonly<Record<string, string>>;
}

/** What a person decides. Exactly one of decision, vector or outcome is given. */
export interface StudioDecisionInput {
 readonly actor: Principal;
 /** The review version number the decision answers. */
 readonly version: number;
 /** Approve or reject, for a single-subject version other than an escalation. A reject carries its reason. */
 readonly decision?: { readonly value: DecisionValue; readonly reason?: string };
 /** One decision per current item of a round, naming every current item of the round. */
 readonly vector?: readonly StudioVectorItem[];
 /** The outcome of an escalation. */
 readonly outcome?: StudioReviewOutcome;
 /** A greenlight's viewing digest, bound into the challenge id and stored with it (N2). Omitted for every other decision. */
 readonly viewDigest?: string;
 readonly candidateBinding?: StudioCandidateDecisionBinding;
}

export interface PreparedStudioDecision {
 readonly challengeId: string;
 readonly challenge: StudioReviewChallenge;
}

export interface RecordStudioDecisionInput {
 readonly challengeId: string;
 readonly actor: Principal;
 /** The passkey response. The verifier decides what it must name. */
 readonly response: Json;
}

/**
 * The live bindings of a decision's subjects, keyed by subject key, and the fence they were read under: the artifact fence
 * and the policy version (studioLiveFence). A subject with no live binding refuses the decision.
 */
export interface StudioLiveReview {
 readonly bindings: Readonly<Record<string, WorkflowBinding>>;
 readonly artifactFence: string;
}

export type StudioDecisionExtraWrite =
 | { readonly path: string; readonly value: Json; readonly create: boolean }
 /** Deletes a record in the decision's transaction: the owner's confirmed price a member's decision spends. */
 | { readonly path: string; readonly remove: true };

/** Reads and prepares companion records after decision validation, before the first write. */
export type StudioDecisionWritePreparation = ((reader: StudioReader, decisions: readonly StudioReviewDecision[]) => Promise<readonly StudioDecisionExtraWrite[]>) & { readonly stageId?: CreativeStation };

export interface RecordStudioDecisionOptions extends StudioClockOptions {
 readonly verifier: StudioAssertionVerifier;
 /** Read inside the decision transaction against the fence. Omitted, the decision checks its record bindings only. */
 readonly live?: StudioLiveReview;
 /** Read-only guard in the decision transaction, before any write. */
 readonly guard?: (tx: StateTransaction) => Promise<void>;
 readonly prepareWrites?: StudioDecisionWritePreparation;
  readonly alongside?: (tx: StateTransaction, decisions: readonly StudioReviewDecision[]) => Promise<void>;
  /** The fence of the recorded material an accepting decision accepts. Its writes run only under the clearance it mints; a send-back accepts nothing and needs none. */
  readonly consent?: StudioConsentFence;
}

/** An eligibility grant that held when a decision was recorded (L26). */
export interface StudioEligibility {
 readonly role: Role;
 readonly scope: "account" | "production";
 readonly grantedAt: string;
}

/** A reject decided on a still of a shot. Attempt budgets read these (L21). */
export interface StudioStillReject {
 readonly shotId: string;
 readonly decisionId: string;
 readonly version: number;
 readonly committedSequence: number;
 readonly binding: StudioReviewBinding;
 readonly reason: string;
 /** True when the version is still current for the shot. */
 readonly current: boolean;
}

export interface StudioHumanAuthority {
 readonly humanAuthority: WorkflowHumanAuthority;
 readonly evidence: readonly WorkflowEvidence[];
}

/** The parts a decision carries, as the challenge signs them, plus the reject reason of a single decision. */
interface DecisionParts {
 readonly decision?: DecisionValue | undefined;
 readonly reason?: string | undefined;
 readonly vector?: readonly StudioVectorItem[] | undefined;
 readonly outcome?: StudioReviewOutcome | undefined;
}

/** One subject a decision is recorded against: a shot of a round, or the version's own subject. */
interface DecisionTarget {
 readonly subject: StudioSubject;
 readonly subjectKey: string;
 readonly binding: StudioReviewBinding;
 readonly decision?: DecisionValue;
 readonly reason?: string;
 readonly outcome?: StudioReviewOutcome;
}

/** The gate and unit a current review feeds, and the binding it judges. */
export interface StudioReviewTarget {
 readonly subjectKey: string;
 readonly station: StationSlug;
 readonly unitId: string;
 readonly gate: string;
 readonly binding: StudioReviewBinding;
}

function refuse(code: StudioDecisionRefusalCode, message: string): never {
 throw new StudioDecisionRefused(code, message);
}

const hex = (value: unknown): string => studioDigest(value).slice("sha256:".length);

export function challengeIdOf(address: StudioAddress, version: number, actor: Principal, payload: unknown, createdAt: string,
 preparedWorkEpoch: NonNullable<StudioReviewChallengeRecord["preparedWorkEpoch"]>): string {
 return `challenge-${hex({ accountId: address.accountId, productionId: address.productionId, version, actor, payload, createdAt, preparedWorkEpoch })}`;
}

function assertChallengeBinding(address: StudioAddress, id: string, record: StudioReviewChallengeRecord): string | null {
 const prepared = record.preparedWorkEpoch;
 if (typeof prepared !== "object" || prepared === null || Array.isArray(prepared)
  || Object.keys(prepared).sort().join(",") !== "epoch,format" || prepared.format !== STUDIO_REVIEW_CHALLENGE_EPOCH_FORMAT
  || (prepared.epoch !== null && (typeof prepared.epoch !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(prepared.epoch)))) {
  refuse("binding_moved", "the challenge has no valid work epoch binding");
 }
 const challenge = record.challenge;
 const signed = challenge.vector !== undefined ? { vector: challenge.vector }
  : challenge.outcome !== undefined ? { outcome: challenge.outcome } : { decision: challenge.decision };
 const viewBound = record.viewDigest === undefined ? {} : { viewDigest: record.viewDigest };
 const payload = { ...signed, ...(record.reason === undefined ? {} : { reason: record.reason }), ...viewBound, ...(record.candidateBinding === undefined ? {} : { candidateBinding: record.candidateBinding }) };
 const expected = challengeIdOf(address, challenge.version, record.actor, payload, record.createdAt, prepared);
 if (challenge.id !== id || expected !== id) refuse("binding_moved", "the challenge binding changed");
 return prepared.epoch;
}


async function readHead(reader: StudioReader, address: StudioAddress): Promise<StudioReviewHead | null> {
 const head = await reader.get<StudioReviewHead>(studioReviewHeadPath(address.accountId, address.productionId));
 if (head !== null && head.format !== STUDIO_REVIEW_HEAD_FORMAT) throw new StateValueIntegrityError("invalid studio review head");
 return head;
}

async function productionOf(reader: StudioReader, address: StudioAddress): Promise<Production> {
 const production = await reader.get<Production>(hostedProductionPath(address.accountId, address.productionId));
 if (production === null || !isStudioState(production.state)) throw new StateConflict("studio production not found");
 if (await isStudioProductionArchived(reader, address)) refuse("not_found", "studio production not found");
 return production;
}

/** The policy snapshot at the production's current policy version, read through the given reader (L26). */
async function policyAt(reader: StudioReader, address: StudioAddress, production: Production): Promise<StudioPolicySnapshot> {
 const state = production.state;
 const version = typeof state === "object" && state !== null && !Array.isArray(state) ? state["policyVersion"] : undefined;
 if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) throw new StateValueIntegrityError("invalid studio production state");
 const stored = await reader.get<Json>(studioPolicyPath(address.accountId, address.productionId, version));
 const checked = stored === null ? null : validateStudioPolicySnapshot(stored);
 if (checked === null || !checked.valid || checked.value.productionId !== address.productionId || checked.value.version !== version) {
  throw new StateValueIntegrityError("missing or invalid studio policy snapshot");
 }
 return checked.value;
}

/** One challenge record by id, read through any reader. Null when no such challenge exists in this production. */
export async function readStudioReviewChallenge(reader: StudioReader, address: StudioAddress, challengeId: string): Promise<StudioReviewChallengeRecord | null> {
 return reader.get<StudioReviewChallengeRecord>(studioReviewChallengePath(address.accountId, address.productionId, challengeId));
}

/**
 * The artifact digest of a round: the digest of its items' sorted tuples (03 4.2, L24). A round of stills digests each
 * shot's still, contract and canon references; a round of takes digests each shot's take, contract and the approved still
 * the take was made from.
 */
export function studioRoundArtifactDigest(items: readonly StudioRoundItem[]): string {
 const sorted = [...items].sort((a, b) => (a.shotId < b.shotId ? -1 : a.shotId > b.shotId ? 1 : 0));
 return studioDigest(sorted.map((item) => "takeDigest" in item
  ? { shotId: item.shotId, takeDigest: item.takeDigest, contractDigest: item.contractDigest, stillDigest: item.stillDigest }
  : { shotId: item.shotId, stillDigest: item.stillDigest, contractDigest: item.contractDigest, canonRefsDigest: item.canonRefsDigest }));
}

/**
 * A round's version binding (03 4.2, L24): artifactDigest is the digest of the sorted tuples, inputDigest the digest of the
 * sorted item bindings, and the other four digests are the gate's, which every item shares.
 */
function checkRoundBinding(items: readonly StudioRoundItem[], binding: StudioReviewBinding): void {
 if (items.length === 0) refuse("invalid_payload", "a round carries at least one item");
 const sorted = [...items].sort((a, b) => (a.shotId < b.shotId ? -1 : a.shotId > b.shotId ? 1 : 0));
 const inputDigest = studioDigest(sorted.map((item) => item.binding));
 if (binding.artifactDigest !== studioRoundArtifactDigest(items)) refuse("invalid_payload", "binding.artifactDigest is not the digest of the round's sorted items");
 if (binding.inputDigest !== inputDigest) refuse("invalid_payload", "binding.inputDigest is not the digest of the round's sorted item bindings");
 for (const item of items) {
  for (const field of ["rubricDigest", "configDigest", "controlDigest", "implementationDigest"] as const) {
   if (item.binding[field] !== binding[field]) refuse("invalid_payload", `round item ${item.shotId} has a ${field} that differs from the round's`);
  }
 }
}

/** The clock, and the work epoch the caller began under. Omitted: the epoch current at the first read. */
export interface StudioWorkFenceOptions extends StudioClockOptions {
 readonly expectedEpoch?: string | null;
}
/**
 * Opens a review version and makes it current for every subject it names (L23, L24). One transaction writes the version,
 * its state and the head. Nothing else is written.
 */
export async function openStudioReviewVersion(db: StateDatabase, address: StudioAddress, input: OpenStudioReviewInput, options: StudioWorkFenceOptions = {}): Promise<StudioReviewVersion> {
 const createdAt = iso(nowOf(options));
 if (input.stage === "take" && input.round === undefined) refuse("invalid_payload", "a take version is a round");
 if ((input.round === undefined) === (input.subject === undefined)) refuse("invalid_payload", "a version is a round or names one subject, not both and not neither");
 for (const item of input.round ?? []) {
  if ((input.stage === "take") !== ("takeDigest" in item)) refuse("invalid_payload", `round item ${item.shotId} does not match the ${input.stage} stage`);
 }
 if (input.round !== undefined) checkRoundBinding(input.round, input.binding);
 if (input.candidates !== undefined && input.round === undefined) refuse("invalid_payload", "candidates name the current artifact of each shot of a round");
 if (await isStudioProductionArchived(db, address)) refuse("not_found", "studio production not found");
 const workFence = await assertStudioWorkActive(db, address, options.expectedEpoch);
 return db.transaction(async (tx) => {
  const production = await productionOf(tx, address);
  await assertStudioWorkActive(tx, address, workFence.epoch);
  assertActive(production);
  if (!Number.isSafeInteger(input.openedAtProductionRevision) || input.openedAtProductionRevision < 0 || input.openedAtProductionRevision > production.revision) {
   refuse("invalid_payload", "openedAtProductionRevision is not a revision of this production");
  }
  const existing = await readHead(tx, address);
  if (input.reviewSequence !== undefined && (existing?.sequence ?? null) !== input.reviewSequence) {
   throw new StateConflict("the reviews moved since the opening was evaluated");
  }
  const head: StudioReviewHead = existing ?? { format: STUDIO_REVIEW_HEAD_FORMAT, productionId: address.productionId, sequence: 0, nextVersion: 1, current: {} };
  if (input.artifactFence !== undefined && (await studioArtifactFence(tx, address)) !== input.artifactFence) {
   throw new StateConflict("the artifacts moved since the review's items and bindings were computed");
  }
  const policy = await policyAt(tx, address, production);
  const number = head.nextVersion;
  const candidate = {
   schemaVersion: 1,
   productionId: address.productionId,
   stage: input.stage,
   subject: input.round === undefined ? input.subject : { kind: "production" },
   version: number,
   binding: input.binding,
   eligibleReviewersByRole: input.eligibleReviewersByRole,
   viewingDigests: [...input.viewingDigests],
   workingDocumentsShown: [...input.workingDocumentsShown],
   policySnapshotVersion: policy.version,
   createdAt,
   ...(input.round === undefined ? {} : { round: { items: [...input.round] } }),
  };
  const checked = validateReviewVersion(candidate);
  if (!checked.valid) refuse("invalid_payload", `review version does not validate: ${JSON.stringify(checked.failures)}`);
  // The subject keys the version is current under: one per shot of a round, otherwise its own subject (L24).
  const keys =
   checked.value.round === undefined
    ? [studioSubjectKey(checked.value.stage, checked.value.subject)]
    : checked.value.round.items.map((item) => studioSubjectKey(checked.value.stage, { kind: "shot", shotId: item.shotId }));
  const current: Record<string, number> = { ...head.current };
  for (const key of keys) current[key] = number;
  const state: StudioReviewVersionState = {
   format: STUDIO_REVIEW_VERSION_STATE_FORMAT,
   version: number,
   openedAtProductionRevision: input.openedAtProductionRevision,
   decisionIds: [],
   ...(input.candidates === undefined ? {} : { candidates: { ...input.candidates } }),
  };
  tx.create(studioReviewVersionPath(address.accountId, address.productionId, number), checked.value);
  tx.create(studioReviewVersionStatePath(address.accountId, address.productionId, number), state);
  tx.set(studioReviewHeadPath(address.accountId, address.productionId), { ...head, sequence: head.sequence + 1, nextVersion: number + 1, current });
  return checked.value;
 });
}

/** The review head's sequence, or null while no review has opened: the fence a review opening reads beside the artifacts (S8 decision 4). */
export async function studioReviewSequence(reader: StudioReader, address: StudioAddress): Promise<number | null> {
 return (await readHead(reader, address))?.sequence ?? null;
}

/**
 * The eligibility of a person to decide a stage, read from the policy (L26). Null when they may not. An account-scoped
 * grant applies when its scopeId is the account that owns the production, whoever the person is; a production-scoped grant
 * applies when its scopeId is the production. An account owner is never a screener.
 */
export function studioEligibility(policy: StudioPolicySnapshot, actor: Principal, stage: HumanStage, accountId: string): StudioEligibility | null {
 if (actor.kind !== "person") return null;
 const grants = policy.memberships.filter(
  (membership) =>
   membership.revokedAt === undefined
   && membership.principal.kind === "person"
   && membership.principal.accountId === actor.accountId
   && ((membership.scope === "production" && membership.scopeId === policy.productionId) || (membership.scope === "account" && membership.scopeId === accountId)),
 );
 const grantOf = (role: Role): StudioEligibility | null => {
  const grant = grants.find((membership) => membership.role === role);
  return grant === undefined ? null : { role, scope: grant.scope, grantedAt: grant.grantedAt };
 };
 const owner = grantOf("owner");
 const approver = grantOf("approver");
 if (stage === "screening") return owner !== null || approver !== null ? null : grantOf("screener");
 if (stage === "still" || stage === "take" || stage === "board" || stage === "plan" || stage === "escalation" || stage === "cut" || stage === "package") return owner ?? approver;
 return null;
}

/**
 * The subjects a decision parts set names, checked against the version. A round is decided by a vector naming exactly the
 * `currentShotIds` (the round items still current for this version, frozen into the challenge). Throws invalid_payload on
 * any mismatch.
 */
function targetsOf(version: StudioReviewVersion, parts: DecisionParts, currentShotIds: readonly string[]): DecisionTarget[] {
 const signed = [parts.decision, parts.vector, parts.outcome].filter((part) => part !== undefined).length;
 if (signed !== 1) refuse("invalid_payload", "a decision carries exactly one of decision, vector or outcome");
 if (parts.outcome !== undefined && version.stage !== "escalation") refuse("invalid_payload", "an outcome is signed only at stage escalation");
 if (version.round !== undefined) {
  if (parts.vector === undefined) refuse("invalid_payload", "a round of stills is decided by a vector naming every current item of the round");
  const named = parts.vector.map((item) => item.shotId).sort();
  const expected = [...currentShotIds].sort();
  if (named.length !== expected.length || named.some((shotId, index) => shotId !== expected[index])) {
   refuse("invalid_payload", "the vector does not name exactly the current items of the round");
  }
  return parts.vector.map((item): DecisionTarget => {
   const found = version.round!.items.find((round) => round.shotId === item.shotId);
   if (found === undefined) refuse("invalid_payload", `${item.shotId} is not an item of the round`);
   return {
    subject: { kind: "shot", shotId: item.shotId },
    subjectKey: studioSubjectKey(version.stage, { kind: "shot", shotId: item.shotId }),
    binding: found.binding,
    decision: item.decision,
    ...(item.reason === undefined ? {} : { reason: item.reason }),
   };
  });
 }
 const subjectKey = studioSubjectKey(version.stage, version.subject);
 if (version.stage === "escalation") {
  if (parts.outcome === undefined) refuse("invalid_payload", "an escalation is decided by an outcome, never by a decision or a vector");
  return [{ subject: version.subject, subjectKey, binding: version.binding, outcome: parts.outcome }];
 }
 if (parts.vector !== undefined) refuse("invalid_payload", "a vector is decided only on a round of stills");
 if (parts.decision === undefined) refuse("invalid_payload", "a decision is approve or reject");
 if (parts.decision === "reject" && parts.reason === undefined) refuse("invalid_payload", "a reject carries its reason");
 return [{ subject: version.subject, subjectKey, binding: version.binding, decision: parts.decision, ...(parts.reason === undefined ? {} : { reason: parts.reason }) }];
}

/**
 * Prepares a passkey challenge for one person's decision. It refuses an ineligible actor, a version not current for a
 * subject it names, and a payload the version cannot take. A round is decided over the items still current for this
 * version (L25): that subset is frozen into the challenge. It writes the challenge and nothing else (L27).
 */
export async function prepareStudioDecision(db: StateDatabase, address: StudioAddress, input: StudioDecisionInput, options: StudioWorkFenceOptions = {}): Promise<PreparedStudioDecision> {
 const now = nowOf(options);
 if (input.outcome?.kind === "execute_substitution" && (input.outcome.substitution === "same_family" || input.outcome.substitution === "alternate_model")
  && !("model" in input.outcome && input.outcome.model !== undefined)) {
  refuse("invalid_payload", "a model substitution names its model");
 }
 if (input.candidateBinding !== undefined && (!creativeStationSchema.safeParse(input.candidateBinding.stageId).success ||
  !studioAgentCandidateIdSchema.safeParse(input.candidateBinding.candidateId).success || !digestSchema.safeParse(input.candidateBinding.viewDigest).success)) {
  refuse("invalid_payload", "invalid candidate decision binding");
 }
 const parts: DecisionParts = { decision: input.decision?.value, reason: input.decision?.reason, vector: input.vector, outcome: input.outcome };
 if (await isStudioProductionArchived(db, address)) refuse("not_found", "studio production not found");
 const workFence = await assertStudioWorkActive(db, address, options.expectedEpoch);
 return db.transaction(async (tx) => {
  const production = await productionOf(tx, address);
  await assertStudioWorkActive(tx, address, workFence.epoch);
  assertActive(production);
  if (input.candidateBinding !== undefined) {
   const binding = input.candidateBinding;
   const [rawHead, rawCandidate] = await Promise.all([
    tx.get(agentCandidateHeadPath(address, binding.stageId)), tx.get(agentCandidatePath(address, binding.candidateId)),
   ]);
   const candidateHead = studioAgentCandidateHeadSchema.safeParse(rawHead);
   const candidate = studioAgentCandidateSchema.safeParse(rawCandidate);
   if (!candidateHead.success || candidateHead.data.candidateId !== binding.candidateId || !candidate.success ||
    candidate.data.candidateId !== binding.candidateId || candidate.data.stageId !== binding.stageId ||
    candidate.data.productionId !== address.productionId || candidate.data.state !== "current") refuse("binding_moved", "the candidate changed before the decision was prepared");
  }
  const head = await readHead(tx, address);
  if (head === null) refuse("not_found", "the production has no review versions");
  const record = await readStudioReviewVersion(tx, address, input.version);
  if (record === null) refuse("not_found", `review version ${input.version} does not exist`);
  const number = record.version.version;
  const round = record.version.round;
  // A named item of a round that is no longer current refuses the whole vector (L24, L25).
  if (round !== undefined && input.vector !== undefined) {
   for (const item of input.vector) {
    if (round.items.some((entry) => entry.shotId === item.shotId) && !(head.current[studioSubjectKey(record.version.stage, { kind: "shot", shotId: item.shotId })] === number)) {
     refuse("version_superseded", `version ${number} is not current for shot ${item.shotId}`);
    }
   }
  }
  const currentShotIds = round === undefined ? [] : round.items.map((item) => item.shotId).filter((shotId) => head.current[studioSubjectKey(record.version.stage, { kind: "shot", shotId })] === number);
  const targets = targetsOf(record.version, parts, currentShotIds);
  for (const target of targets) {
   if (head.current[target.subjectKey] !== number) refuse("version_superseded", `version ${number} is not current for ${target.subjectKey}`);
  }
  const policy = await policyAt(tx, address, production);
  if (studioEligibility(policy, input.actor, record.version.stage, address.accountId) === null) refuse("not_found", "the actor is not eligible to decide this stage");

  // The payload the challenge signs. A vector is sorted by shot; a single decision carries its reason only in the id.
  const signed: Pick<StudioReviewChallenge, "decision" | "vector" | "outcome"> =
   input.vector !== undefined
    ? { vector: targets.map((target): StudioVectorItem => ({ shotId: target.subject.kind === "shot" ? target.subject.shotId : "", decision: target.decision!, ...(target.reason === undefined ? {} : { reason: target.reason }) })).sort((a, b) => (a.shotId < b.shotId ? -1 : a.shotId > b.shotId ? 1 : 0)) }
    : input.outcome !== undefined
     ? { outcome: input.outcome }
     : { decision: targets[0]!.decision! };
  const single = input.vector === undefined && input.outcome === undefined ? input.decision?.reason : undefined;
  const createdAt = iso(now);
  // A greenlight's viewing digest is part of the challenge it signs for: a different view is a different challenge (N2).
  const viewBound = input.viewDigest === undefined ? {} : { viewDigest: input.viewDigest };
  const candidateBound = input.candidateBinding === undefined ? {} : { candidateBinding: input.candidateBinding };
  const preparedWorkEpoch = { format: STUDIO_REVIEW_CHALLENGE_EPOCH_FORMAT, epoch: workFence.epoch } as const;
  const challengeId = challengeIdOf(address, number, input.actor, { ...signed, ...(single === undefined ? {} : { reason: single }), ...viewBound, ...candidateBound }, createdAt, preparedWorkEpoch);
  const challengeValue = {
   schemaVersion: 1,
   id: challengeId,
   stage: record.version.stage,
   version: number,
   digests: record.version.binding,
   ...signed,
  };
  const checked = validateReviewChallenge(challengeValue);
  if (!checked.valid) refuse("invalid_payload", `challenge does not validate: ${JSON.stringify(checked.failures)}`);
  const stored: StudioReviewChallengeRecord = {
   format: STUDIO_REVIEW_CHALLENGE_FORMAT,
   challenge: checked.value,
   actor: input.actor,
   subjectKeys: [...new Set(targets.map((target) => target.subjectKey))].sort(),
   ...(single === undefined ? {} : { reason: single }),
   ...viewBound,
   ...candidateBound,
   preparedWorkEpoch,
   createdAt,
   expiresAt: iso(now + STUDIO_CHALLENGE_LIFETIME_MS),
  };
  const path = studioReviewChallengePath(address.accountId, address.productionId, challengeId);
  const existing = await tx.get<StudioReviewChallengeRecord>(path);
  if (existing === null) tx.create(path, stored);
  else if (canonicalStateJson(existing) !== canonicalStateJson(stored)) throw new StateConflict("challenge id names a different challenge");
  return { challengeId, challenge: checked.value };
 });
}

/**
 * Records one assertion's decisions. It refuses an unknown, other-actor, consumed or expired challenge, and a verifier that
 * throws, before anything is written. The transaction then reads the clock again (an expired challenge is refused there
 * too), requires every subject current, recomputes the artifact fence and the live bindings when `live` is given (a moved
 * binding refuses with nothing written), consumes the challenge and writes one decision per subject (L25, L26, L27).
 */
export async function recordStudioDecision(db: StateDatabase, address: StudioAddress, input: RecordStudioDecisionInput, options: RecordStudioDecisionOptions): Promise<StudioReviewDecision[]> {
 const challengePath = studioReviewChallengePath(address.accountId, address.productionId, input.challengeId);
 const consumedPath = studioReviewConsumedPath(address.accountId, address.productionId, input.challengeId);
 const stored = await db.get<StudioReviewChallengeRecord>(challengePath);
 if (stored === null || canonicalStateJson(stored.actor) !== canonicalStateJson(input.actor)) refuse("not_found", "no challenge of this actor has that id");
 const preparedEpoch = assertChallengeBinding(address, input.challengeId, stored);
 if ((await db.get(consumedPath)) !== null) refuse("challenge_consumed", "the challenge was already consumed");
 if (nowOf(options) >= Date.parse(stored.expiresAt)) refuse("challenge_expired", "the challenge expired");
 if (await isStudioProductionArchived(db, address)) refuse("not_found", "studio production not found");
 const workFence = await assertStudioWorkActive(db, address, preparedEpoch);

 let credentialId: string;
 try {
  credentialId = (await options.verifier.verify({ challenge: asJson(stored.challenge), response: input.response })).credentialId;
 } catch (error) {
  refuse("invalid_assertion", `passkey assertion rejected: ${error instanceof Error ? error.message : String(error)}`);
 }
 if (typeof credentialId !== "string" || credentialId.trim() === "") refuse("invalid_assertion", "the verifier named no credential");

 return db.transaction(async (rawTx) => {
  const tx = rawTx;
  if ((await tx.get(consumedPath)) !== null) refuse("challenge_consumed", "the challenge was already consumed");
  const challenge = await tx.get<StudioReviewChallengeRecord>(challengePath);
  if (challenge === null) refuse("not_found", "no challenge of this actor has that id");
  if (canonicalStateJson(challenge) !== canonicalStateJson(stored)) refuse("binding_moved", "the challenge changed");
  if (assertChallengeBinding(address, input.challengeId, challenge) !== preparedEpoch) refuse("binding_moved", "the challenge work epoch changed");
  if (await isStudioProductionArchived(tx, address)) refuse("not_found", "studio production not found");
  await assertStudioWorkActive(tx, address, preparedEpoch);
  // The clock is read again here: a challenge that expired while the verifier ran writes nothing (L27).
  const at = nowOf(options);
  if (at >= Date.parse(challenge.expiresAt)) refuse("challenge_expired", "the challenge expired");
  const identity = await readStudioConsentIdentity(tx, address);
  const production = identity.production;
  if (production === null || !isStudioState(production.state)) throw new StateConflict("studio production not found");
  if (await isStudioProductionArchived(tx, address)) refuse("not_found", "studio production not found");
  assertActive(production);
  const head = await readHead(tx, address);
  if (head === null) throw new StateConflict("the review head is missing");
  const record = await readStudioReviewVersion(tx, address, challenge.challenge.version);
  if (record === null) throw new StateValueIntegrityError("a challenge names a review version that does not exist");
  if (record.version.stage !== challenge.challenge.stage) throw new StateValueIntegrityError("a challenge names a different stage than its version");
  for (const key of challenge.subjectKeys) {
   if (head.current[key] !== record.version.version) refuse("version_superseded", `version ${record.version.version} is no longer current for ${key}`);
  }
  const policy = await policyAt(tx, address, production);
  const eligibility = studioEligibility(policy, challenge.actor, record.version.stage, address.accountId);
  if (eligibility === null) refuse("not_found", "the actor is no longer eligible to decide this stage");
  const targets = targetsOf(
   record.version,
   { decision: challenge.challenge.decision, reason: challenge.reason, vector: challenge.challenge.vector, outcome: challenge.challenge.outcome },
   challenge.challenge.vector?.map((item) => item.shotId) ?? [],
  );
  if (options.live !== undefined) {
   const fence = await studioLiveFence(tx, address, policy.version);
   if (fence !== options.live.artifactFence) refuse("binding_moved", "the artifacts or the policy moved since the bindings were read");
   for (const target of targets) {
    const live = options.live.bindings[target.subjectKey];
    if (live === undefined || !HUMAN_CURRENCY_KEYS.every((key) => live[key] === target.binding[key])) {
     refuse("binding_moved", `the binding of ${target.subjectKey} moved since the decision was prepared`);
    }
   }
  }
  if (options.guard !== undefined) await options.guard(tx);

  const sequence = head.sequence + 1;
  const decisions: StudioReviewDecision[] = targets.map((target) => {
   const decision = {
    schemaVersion: 1,
    id: `decision-${hex({ challengeId: input.challengeId, subjectKey: target.subjectKey })}`,
    version: record.version.version,
    digests: target.binding,
    actor: challenge.actor,
    createdAt: iso(at),
    committedSequence: sequence,
    subject: target.subject,
    stage: record.version.stage,
    policySnapshotVersion: policy.version,
    eligibilityAtDecision: { role: eligibility.role, scope: eligibility.scope, grantedAt: eligibility.grantedAt },
    credentialId,
    challengeId: input.challengeId,
    ...(target.outcome === undefined ? { decision: target.decision, ...(target.reason === undefined ? {} : { reason: target.reason }) } : { outcome: target.outcome }),
   };
   const checked = validateReviewDecision(decision);
   if (!checked.valid) refuse("invalid_payload", `decision does not validate: ${JSON.stringify(checked.failures)}`);
   return checked.value;
  });
  const decisionIds = decisions.map((decision) => decision.id);
  // A person's rejection of the storyboard, while every binding is the live one just verified, starts its study request.
  // The owner's starts it at once. An approver's, in a production that has ever been held, waits for the next Resume: it is
  // stamped with the hold id and released by it, so no sweep starts it unless a Resume names it. The owner check is the one
  // recordStageCall applies: the deciding person belongs to the production's own account.
  const rejected = options.live !== undefined && record.version.stage === "board" ? decisions.find((decision) => decision.decision === "reject" && decision.actor.kind === "person") : undefined;
  const ownerRejected = rejected !== undefined && rejected.actor.kind === "person" && rejected.actor.accountId === address.accountId;
  const approverHoldId = ownerRejected ? null : workFence.epoch;
  const studyWrite = rejected === undefined ? null
   : await prepareStudioStudyRequest(tx, address, { ...studioStudyForRejection(rejected.id), callStageId: "shot-plan", authorizedEpoch: workFence.epoch, ...(approverHoldId === null ? {} : { releaseHoldId: approverHoldId }) });
  const consumed: StudioReviewConsumed = { format: STUDIO_REVIEW_CONSUMED_FORMAT, consumedAt: iso(at), credentialId, decisionIds };
  const writes: StudioDecisionExtraWrite[] = [
   { path: consumedPath, value: asJson(consumed), create: true },
   ...decisions.map((decision) => ({ path: studioReviewDecisionPath(address.accountId, address.productionId, decision.id), value: asJson(decision), create: true })),
   { path: studioReviewVersionStatePath(address.accountId, address.productionId, record.version.version), value: asJson({ ...record.state, decisionIds: [...record.state.decisionIds, ...decisionIds] }), create: false },
   { path: studioReviewHeadPath(address.accountId, address.productionId), value: asJson({ ...head, sequence }), create: false },
  ];
  if (options.prepareWrites !== undefined) {
   const reader: StudioReader = Object.freeze({ get: tx.get.bind(tx) });
   writes.push(...await options.prepareWrites(reader, decisions));
  }
  const commission = identity.commission;
  const scope = { medium: commission?.medium ?? "picture", form: commission?.form ?? null, story: commission?.story ?? null } as const;
  const registry = loadStudioStageRegistry();
  // The take round is decided on Shot review, whose stage record names the escalation as its decision.
  const stages = registry.inPhaseOrder.filter((stage) => effectiveStageDefinition(registry, stage.id, scope).definition.decision?.humanStage === record.version.stage
   || (record.version.stage === "take" && stage.id === "shot-review"));
  const stageId = options.prepareWrites?.stageId ?? challenge.candidateBinding?.stageId ?? (stages.length === 1 ? stages[0]!.id : undefined);
  if (stageId === undefined || !stages.some((stage) => stage.id === stageId)) throw new StateConflict("decision has no unambiguous creative stage");
  const journalWrites: ({ readonly path: string; readonly value: unknown; readonly create: boolean } | { readonly path: string; readonly remove: true })[] = [];
  const journalTx: StateTransaction = {
   get: <T>(path: string) => tx.get<T>(path),
   create: (path, value) => { journalWrites.push({ path, value, create: true }); },
   set: (path, value) => { journalWrites.push({ path, value, create: false }); },
   delete: (path) => { journalWrites.push({ path, remove: true }); },
  };
  const journal = await prepareStudioActJournal(journalTx, address, at, workFence.epoch);
  journal.append({ kind: "decision", stageId, decisionIds });
  journal.write();
  const paths = new Set<string>();
  for (const write of [...writes, ...journalWrites]) {
   if (paths.has(write.path)) throw new StateValueIntegrityError("decision writes repeat a document path");
   paths.add(write.path);
  }
  // A delete writes no value: it counts as one (empty) document against the budget.
  assertStateMutationBudget([...writes.map((write) => "remove" in write ? {} : write.value), ...journalWrites.map((write) => "remove" in write ? {} : write.value), ...(studyWrite?.documents ?? [])]);
  const applyWrites = (target: StateTransaction): void => {
   for (const write of [...writes, ...journalWrites]) {
    if ("remove" in write) target.delete(write.path);
    else if (write.create) target.create(write.path, write.value);
    else target.set(write.path, write.value);
   }
   studyWrite?.write(target);
  };
  // A send-back accepts nothing and writes unfenced. An accepting decision writes under the clearance of the consent fence its caller supplies (an
  // audio production's recording lineage). Without one, the medium this transaction read mints the inert clearance: a picture production needs no
  // fence, and an audio production is refused.
  // What goes beside the decision (a Release's shared freeze) runs inside the clearance, after the fence's reads and before the decision's writes: a transaction reads everything before it writes.
  const alongside = async (): Promise<void> => { if (options.alongside !== undefined) await options.alongside(tx, decisions); };
  if (decisions.every((decision) => "decision" in decision && decision.decision === "reject")) { await alongside(); applyWrites(tx); }
  else if (options.consent === undefined) await withInertStudioConsentClearance(tx, address, identity, async (clearance, cleared) => { await alongside(); writeStudioDecision(cleared, address, clearance, applyWrites); });
  else {
   const consent = options.consent;
   await withStudioConsentClearance(tx, address, iso(at), consent, async (clearance, cleared) => { await alongside(); writeStudioDecision(cleared, address, clearance, applyWrites); });
  }
  return decisions;
 });
}

/**
 * The live fence of the bindings a decision reads: the artifact fence (artifact-store.ts) and the policy version. A caller
 * computes it beside the bindings, and recordStudioDecision recomputes it inside its transaction (decision 8).
 */
export async function studioLiveFence(reader: StudioReader, address: StudioAddress, policyVersion: number): Promise<string> {
 return studioLiveFenceOf(await studioArtifactFence(reader, address), policyVersion);
}

/** The live fence from an artifact fence already read, and the policy version it was read under (decision 2). Pure. */
export function studioLiveFenceOf(artifacts: string, policyVersion: number): string {
 return studioDigest({ artifacts, policyVersion });
}

/** The review records of a production, read through any reader. Versions are read by number up to the head's next. */
export async function loadStudioReviewState(reader: StudioReader, address: StudioAddress): Promise<StudioReviewState> {
 const head = await readHead(reader, address);
 if (head === null) return { head: null, versions: [] };
 const versions: StudioReviewVersionRecord[] = [];
 for (let number = 1; number < head.nextVersion; number++) {
  const record = await readStudioReviewVersion(reader, address, number);
  if (record === null) throw new StateValueIntegrityError(`review version ${number} is missing`);
  const decisions: StudioReviewDecision[] = [];
  for (const decisionId of record.state.decisionIds) {
   const stored = await reader.get<unknown>(studioReviewDecisionPath(address.accountId, address.productionId, decisionId));
   const checked = stored === null ? null : validateReviewDecision(stored);
   if (checked === null || !checked.valid) throw new StateValueIntegrityError(`review decision ${decisionId} is missing or invalid`);
   decisions.push(checked.value);
  }
  versions.push({ version: record.version, state: record.state, decisions });
 }
 return { head, versions };
}

/** The version current for one stage and subject, or null when none is. */
export function studioCurrentVersion(state: StudioReviewState, stage: HumanStage, subject: StudioSubject): StudioReviewVersionRecord | null {
 const number = state.head?.current[studioSubjectKey(stage, subject)];
 if (number === undefined) return null;
 return state.versions.find((record) => record.version.version === number) ?? null;
}

/** The principal id a membership or an ownership record names. */
export function principalIdOf(principal: MembershipPrincipal | Principal): string {
 switch (principal.kind) {
  case "person":
   return principal.accountId;
  case "agent":
   return `agent:${principal.clientId}:${principal.onBehalfOf}`;
  case "system":
   return `system:${principal.component}`;
  case "invitee":
   return `invitee:${principal.email}`;
 }
}

/** The reject decisions made on stills, in decision order (L21, L36). */
export function studioStillRejects(state: StudioReviewState): StudioStillReject[] {
 const rejects: StudioStillReject[] = [];
 for (const record of state.versions) {
  for (const decision of record.decisions) {
   if (decision.stage !== "still" || decision.decision !== "reject" || decision.reason === undefined || decision.subject.kind !== "shot") continue;
   const key = studioSubjectKey("still", decision.subject);
   rejects.push({
    shotId: decision.subject.shotId,
    decisionId: decision.id,
    version: decision.version,
    committedSequence: decision.committedSequence,
    binding: decision.digests,
    reason: decision.reason,
    current: state.head?.current[key] === decision.version,
   });
  }
 }
 return rejects.sort((a, b) => a.committedSequence - b.committedSequence);
}

/**
 * The gate, unit and binding each part of a version judges. An escalation feeds no gate (L22, 0015 D6). A round yields every
 * item; the caller reads the subjects a challenge froze.
 */
export function reviewTargetsOf(version: StudioReviewVersion): StudioReviewTarget[] {
 if (version.round !== undefined) {
  return version.round.items.map((item): StudioReviewTarget => ({
   subjectKey: studioSubjectKey(version.stage, { kind: "shot", shotId: item.shotId }),
   station: "produce",
   unitId: shotUnit(item.shotId).id,
   gate: version.stage === "take" ? "review" : "still",
   binding: item.binding,
  }));
 }
 const subjectKey = studioSubjectKey(version.stage, version.subject);
 const binding = version.binding;
 switch (version.stage) {
  case "board":
  case "plan":
   return [{ subjectKey, station: "intent", unitId: INTENT_UNIT.id, gate: "greenlight", binding }];
  case "screening":
   return [{ subjectKey, station: "intent", unitId: INTENT_UNIT.id, gate: "screening", binding }];
  case "still":
   if (version.subject.kind !== "shot") return [];
   return [{ subjectKey, station: "produce", unitId: shotUnit(version.subject.shotId).id, gate: "still", binding }];
  case "take":
   return [];
  case "cut":
   return [{ subjectKey, station: "produce", unitId: CUT_UNIT.id, gate: "cut_lock", binding }];
  case "package":
   return [{ subjectKey, station: "deliver", unitId: DELIVER_UNIT.id, gate: "package", binding }];
  case "escalation":
   return [];
 }
}

const personIdOf = (principal: Principal): string | null => (principal.kind === "person" ? principal.accountId : null);

/** Every version current for at least one subject, once each, in version order. */
function currentRecords(state: StudioReviewState): StudioReviewVersionRecord[] {
 if (state.head === null) return [];
 const numbers = [...new Set(Object.values(state.head.current))].sort((a, b) => a - b);
 return numbers.flatMap((number) => {
  const record = state.versions.find((item) => item.version.version === number);
  return record === undefined ? [] : [record];
 });
}

/**
 * The human review and evidence that the policy and the review records give for each gate (L22; S1). Reads review records
 * and the policy only: no release value, no production.humanReview. A subject is reviewed only by the version current for
 * it, so a superseded version's decision feeds nothing. An escalation yields nothing.
 *
 * The owner is the account owner the policy names for the production's owning account (an account-scoped owner grant whose
 * scopeId is `accountId`), or a production-scoped owner grant when the policy holds one.
 *
 * Evidence carries the review version's policy token, not the policy version each decision was recorded under. A decision
 * keeps its own policySnapshotVersion for audit; a policy amendment that leaves the binding unchanged does not split one
 * version's reviewers.
 */
export function studioHumanAuthority(state: StudioReviewState, policy: StudioPolicySnapshot, production: Production, accountId: string): StudioHumanAuthority {
 const owners = policy.memberships.filter(
  (membership) =>
   membership.role === "owner"
   && membership.revokedAt === undefined
   && ((membership.scope === "account" && membership.scopeId === accountId) || (membership.scope === "production" && membership.scopeId === policy.productionId)),
 );
 const owner = owners.find((membership) => membership.scope === "production") ?? owners[0];
 const ownerId = owner === undefined ? "" : principalIdOf(owner.principal);
 const reviews: WorkflowHumanReview[] = [];
 const evidence: WorkflowEvidence[] = [];
 for (const record of currentRecords(state)) {
  const version = record.version;
  const eligiblePersons = Object.values(version.eligibleReviewersByRole).flatMap((reviewers) => (reviewers ?? []).map(personIdOf).filter((id): id is string => id !== null));
  for (const target of reviewTargetsOf(version)) {
   if (state.head?.current[target.subjectKey] !== version.version) continue;
   const decisions = record.decisions.filter((decision) => studioSubjectKey(decision.stage, decision.subject) === target.subjectKey);
   const reviewers = [...new Set([...eligiblePersons, ...decisions.flatMap((decision) => personIdOf(decision.actor) ?? [])])].sort();
   const binding: HumanReviewBinding = {
    stageId: version.stage,
    artifactDigest: target.binding.artifactDigest,
    inputDigest: target.binding.inputDigest,
    rubricDigest: target.binding.rubricDigest,
    configDigest: target.binding.configDigest,
    eligibleReviewers: reviewers,
    ownerId,
    policyVersion: String(version.policySnapshotVersion),
   };
   reviews.push({
    station: target.station,
    unitId: target.unitId,
    gate: target.gate,
    binding,
    productionId: production.id,
    productionRevision: record.state.openedAtProductionRevision,
    reviewVersion: String(version.version),
    currentReviewVersion: String(version.version),
   });
   const latest = new Map<string, StudioReviewDecision>();
   for (const decision of decisions) {
    const reviewer = personIdOf(decision.actor);
    if (reviewer === null || decision.decision === undefined) continue;
    const held = latest.get(reviewer);
    if (held === undefined || decision.committedSequence > held.committedSequence) latest.set(reviewer, decision);
   }
   for (const [reviewerId, decision] of latest) {
    evidence.push({
     station: target.station,
     unitId: target.unitId,
     gate: target.gate,
     binding: decision.digests,
     evidenceId: decision.id,
     instrumentAvailable: true,
     result: decision.decision === "approve" ? "pass" : "fail",
     authority: "human",
     reviewerId,
     policyVersion: String(version.policySnapshotVersion),
     productionId: production.id,
     productionRevision: record.state.openedAtProductionRevision,
     reviewVersion: String(version.version),
     recordedAt: decision.createdAt,
    });
   }
  }
 }
 return {
  humanAuthority: { production: { id: production.id, revision: production.revision, ownerId }, reviews },
  evidence: evidence.sort((a, b) => (a.evidenceId < b.evidenceId ? -1 : a.evidenceId > b.evidenceId ? 1 : 0)),
 };
}
