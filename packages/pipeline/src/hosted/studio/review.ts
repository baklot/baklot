/**
 * Review records and decisions of a studio-v1 production (Phase C3 S1; L23 to L27 of
 * docs/plans/studio-application/phase-c3-c4/DISPATCH.md).
 *
 * Review records live outside the production fence. Opening a version, preparing a challenge and recording decisions
 * never move production.revision, the controller head or an action (L18). Currency is per (stage, subject): the head
 * maps each subject key to the latest version that names it, so a later round naming other shots supersedes nothing.
 *
 * Passkey verification is the injected StudioAssertionVerifier. A decision is written once: one transaction consumes its
 * challenge and writes every record of the assertion, or none.
 */
import type { ArtifactRef, DecisionValue, HumanStage, Principal, Role } from "../../../../core/src/studio/common.ts";
import { validateStudioPolicySnapshot, type StudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import {
 validateReviewChallenge,
 validateReviewDecision,
 validateReviewVersion,
 type StudioReviewChallenge,
 type StudioReviewDecision,
 type StudioReviewOutcome,
 type StudioReviewVersion,
} from "../../../../core/src/studio/review.ts";
import { hostedProductionPath, StateConflict, type Json, type Production, type StateDatabase } from "../production-state.ts";
import { canonicalStateJson, StateValueIntegrityError } from "../state-values.ts";
import type { HumanReviewBinding, WorkflowEvidence, WorkflowHumanAuthority, WorkflowHumanReview } from "../workflow-graph.ts";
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
import { assertActive, asJson, iso, nowOf, type StudioAddress, type StudioClockOptions, type StudioReader } from "./controller-core.ts";
import { STUDIO_REVIEW_CHALLENGE_FORMAT, STUDIO_REVIEW_CONSUMED_FORMAT, STUDIO_REVIEW_HEAD_FORMAT, STUDIO_REVIEW_VERSION_STATE_FORMAT, isStudioState } from "./kind.ts";

/** A passkey challenge lives this long, as cld's native review does (L27). */
export const STUDIO_CHALLENGE_LIFETIME_MS = 300_000;

export type StudioReviewBinding = StudioReviewVersion["binding"];
/** One shot of a round of stills. `binding` is the still gate's binding for that shot (L25). */
export type StudioRoundItem = NonNullable<StudioReviewVersion["round"]>["items"][number];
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

/** The review head at `<production>/review/head`. `current` maps each subject key to the version current for it. */
export interface StudioReviewHead {
 readonly format: typeof STUDIO_REVIEW_HEAD_FORMAT;
 readonly productionId: string;
 readonly sequence: number;
 readonly nextVersion: number;
 readonly current: Readonly<Record<string, number>>;
}

/** The state of one review version at `<production>/reviewVersionStates/<pad20(v)>`. */
export interface StudioReviewVersionState {
 readonly format: typeof STUDIO_REVIEW_VERSION_STATE_FORMAT;
 readonly version: number;
 readonly openedAtProductionRevision: number;
 readonly decisionIds: readonly string[];
}

/**
 * A passkey challenge at `<production>/reviewChallenges/<b64(id)>`. `reason` is the reject reason of a single decision: the
 * challenge schema has no field for it, so the challenge id is a digest that includes it.
 */
export interface StudioReviewChallengeRecord {
 readonly format: typeof STUDIO_REVIEW_CHALLENGE_FORMAT;
 readonly challenge: StudioReviewChallenge;
 readonly actor: Principal;
 readonly subjectKeys: readonly string[];
 readonly reason?: string;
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
}

/** What a person decides. Exactly one of decision, vector or outcome is given. */
export interface StudioDecisionInput {
 readonly actor: Principal;
 /** The review version number the decision answers. */
 readonly version: number;
 /** Approve or reject, for a single-subject version other than an escalation. A reject carries its reason. */
 readonly decision?: { readonly value: DecisionValue; readonly reason?: string };
 /** One decision per item of a round, naming every item of the round. */
 readonly vector?: readonly StudioVectorItem[];
 /** The outcome of an escalation. */
 readonly outcome?: StudioReviewOutcome;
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

export interface RecordStudioDecisionOptions extends StudioClockOptions {
 readonly verifier: StudioAssertionVerifier;
 /** The binding each subject key has now. A subject whose binding differs, or is absent, refuses the assertion. */
 readonly liveBinding?: ReadonlyMap<string, StudioReviewBinding>;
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
interface ReviewTarget {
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

const BINDING_KEYS = ["artifactDigest", "inputDigest", "rubricDigest", "configDigest", "controlDigest", "implementationDigest"] as const;

async function readHead(reader: StudioReader, address: StudioAddress): Promise<StudioReviewHead | null> {
 const head = await reader.get<StudioReviewHead>(studioReviewHeadPath(address.accountId, address.productionId));
 if (head !== null && head.format !== STUDIO_REVIEW_HEAD_FORMAT) throw new StateValueIntegrityError("invalid studio review head");
 return head;
}

async function productionOf(reader: StudioReader, address: StudioAddress): Promise<Production> {
 const production = await reader.get<Production>(hostedProductionPath(address.accountId, address.productionId));
 if (production === null || !isStudioState(production.state)) throw new StateConflict("studio production not found");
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

async function readVersion(reader: StudioReader, address: StudioAddress, number: number): Promise<{ readonly version: StudioReviewVersion; readonly state: StudioReviewVersionState } | null> {
 const stored = await reader.get<unknown>(studioReviewVersionPath(address.accountId, address.productionId, number));
 const state = await reader.get<StudioReviewVersionState>(studioReviewVersionStatePath(address.accountId, address.productionId, number));
 if (stored === null || state === null) return null;
 const checked = validateReviewVersion(stored);
 if (!checked.valid) throw new StateValueIntegrityError(`invalid studio review version ${number}`);
 return { version: checked.value, state };
}

/**
 * A round's version binding (03 4.2, L24): artifactDigest is the digest of the sorted four-tuples, inputDigest the digest
 * of the sorted item bindings, and the other four digests are the still gate's, which every item shares.
 */
function checkRoundBinding(items: readonly StudioRoundItem[], binding: StudioReviewBinding): void {
 if (items.length === 0) refuse("invalid_payload", "a round carries at least one item");
 const sorted = [...items].sort((a, b) => (a.shotId < b.shotId ? -1 : a.shotId > b.shotId ? 1 : 0));
 const artifactDigest = studioDigest(sorted.map((item) => ({ shotId: item.shotId, stillDigest: item.stillDigest, contractDigest: item.contractDigest, canonRefsDigest: item.canonRefsDigest })));
 const inputDigest = studioDigest(sorted.map((item) => item.binding));
 if (binding.artifactDigest !== artifactDigest) refuse("invalid_payload", "binding.artifactDigest is not the digest of the round's sorted items");
 if (binding.inputDigest !== inputDigest) refuse("invalid_payload", "binding.inputDigest is not the digest of the round's sorted item bindings");
 for (const item of items) {
  for (const field of ["rubricDigest", "configDigest", "controlDigest", "implementationDigest"] as const) {
   if (item.binding[field] !== binding[field]) refuse("invalid_payload", `round item ${item.shotId} has a ${field} that differs from the round's`);
  }
 }
}

/**
 * Opens a review version and makes it current for every subject it names (L23, L24). One transaction writes the version,
 * its state and the head. Nothing else is written.
 */
export async function openStudioReviewVersion(db: StateDatabase, address: StudioAddress, input: OpenStudioReviewInput, options: StudioClockOptions = {}): Promise<StudioReviewVersion> {
 const createdAt = iso(nowOf(options));
 if ((input.round === undefined) === (input.subject === undefined)) refuse("invalid_payload", "a version is a round or names one subject, not both and not neither");
 if (input.round !== undefined) checkRoundBinding(input.round, input.binding);
 return db.transaction(async (tx) => {
  const production = await productionOf(tx, address);
  assertActive(production);
  if (!Number.isSafeInteger(input.openedAtProductionRevision) || input.openedAtProductionRevision < 0 || input.openedAtProductionRevision > production.revision) {
   refuse("invalid_payload", "openedAtProductionRevision is not a revision of this production");
  }
  const head: StudioReviewHead = (await readHead(tx, address)) ?? { format: STUDIO_REVIEW_HEAD_FORMAT, productionId: address.productionId, sequence: 0, nextVersion: 1, current: {} };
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
  const state: StudioReviewVersionState = { format: STUDIO_REVIEW_VERSION_STATE_FORMAT, version: number, openedAtProductionRevision: input.openedAtProductionRevision, decisionIds: [] };
  tx.create(studioReviewVersionPath(address.accountId, address.productionId, number), checked.value);
  tx.create(studioReviewVersionStatePath(address.accountId, address.productionId, number), state);
  tx.set(studioReviewHeadPath(address.accountId, address.productionId), { ...head, sequence: head.sequence + 1, nextVersion: number + 1, current });
  return checked.value;
 });
}

/** The eligibility of a person to decide a stage, read from the policy (L26). Null when they may not. */
export function studioEligibility(policy: StudioPolicySnapshot, actor: Principal, stage: HumanStage): StudioEligibility | null {
 if (actor.kind !== "person") return null;
 const grants = policy.memberships.filter(
  (membership) =>
   membership.revokedAt === undefined
   && membership.principal.kind === "person"
   && membership.principal.accountId === actor.accountId
   && ((membership.scope === "production" && membership.scopeId === policy.productionId) || (membership.scope === "account" && membership.scopeId === actor.accountId)),
 );
 const grantOf = (role: Role): StudioEligibility | null => {
  const grant = grants.find((membership) => membership.role === role);
  return grant === undefined ? null : { role, scope: grant.scope, grantedAt: grant.grantedAt };
 };
 const owner = grantOf("owner");
 const approver = grantOf("approver");
 if (stage === "screening") return owner !== null || approver !== null ? null : grantOf("screener");
 if (stage === "still" || stage === "board" || stage === "plan" || stage === "escalation" || stage === "cut" || stage === "package") return owner ?? approver;
 return null;
}

/** The subjects a decision parts set names, checked against the version. Throws invalid_payload on any mismatch. */
function targetsOf(version: StudioReviewVersion, parts: DecisionParts): DecisionTarget[] {
 const signed = [parts.decision, parts.vector, parts.outcome].filter((part) => part !== undefined).length;
 if (signed !== 1) refuse("invalid_payload", "a decision carries exactly one of decision, vector or outcome");
 if (parts.outcome !== undefined && version.stage !== "escalation") refuse("invalid_payload", "an outcome is signed only at stage escalation");
 if (version.round !== undefined) {
  if (parts.vector === undefined) refuse("invalid_payload", "a round of stills is decided by a vector naming every item of the round");
  const named = parts.vector.map((item) => item.shotId).sort();
  const expected = version.round.items.map((item) => item.shotId).sort();
  if (named.length !== expected.length || named.some((shotId, index) => shotId !== expected[index])) {
   refuse("invalid_payload", "the vector does not name exactly the items of the round");
  }
  return parts.vector.map((item): DecisionTarget => {
   const found = version.round!.items.find((round) => round.shotId === item.shotId)!;
   return {
    subject: { kind: "shot", shotId: item.shotId },
    subjectKey: studioSubjectKey("still", { kind: "shot", shotId: item.shotId }),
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
 * subject it names, and a payload the version cannot take. It writes the challenge and nothing else (L27).
 */
export async function prepareStudioDecision(db: StateDatabase, address: StudioAddress, input: StudioDecisionInput, options: StudioClockOptions = {}): Promise<PreparedStudioDecision> {
 const now = nowOf(options);
 const parts: DecisionParts = { decision: input.decision?.value, reason: input.decision?.reason, vector: input.vector, outcome: input.outcome };
 return db.transaction(async (tx) => {
  const production = await productionOf(tx, address);
  assertActive(production);
  const head = await readHead(tx, address);
  if (head === null) refuse("not_found", "the production has no review versions");
  const record = await readVersion(tx, address, input.version);
  if (record === null) refuse("not_found", `review version ${input.version} does not exist`);
  const targets = targetsOf(record.version, parts);
  for (const target of targets) {
   if (head.current[target.subjectKey] !== record.version.version) refuse("version_superseded", `version ${record.version.version} is not current for ${target.subjectKey}`);
  }
  const policy = await policyAt(tx, address, production);
  if (studioEligibility(policy, input.actor, record.version.stage) === null) refuse("not_found", "the actor is not eligible to decide this stage");

  // The payload the challenge signs. A vector is sorted by shot; a single decision carries its reason only in the id.
  const signed: Pick<StudioReviewChallenge, "decision" | "vector" | "outcome"> =
   input.vector !== undefined
    ? { vector: targets.map((target): StudioVectorItem => ({ shotId: target.subject.kind === "shot" ? target.subject.shotId : "", decision: target.decision!, ...(target.reason === undefined ? {} : { reason: target.reason }) })).sort((a, b) => (a.shotId < b.shotId ? -1 : a.shotId > b.shotId ? 1 : 0)) }
    : input.outcome !== undefined
     ? { outcome: input.outcome }
     : { decision: targets[0]!.decision! };
  const single = input.vector === undefined && input.outcome === undefined ? input.decision?.reason : undefined;
  const createdAt = iso(now);
  const challengeId = `challenge-${hex({ version: record.version.version, actor: input.actor, payload: { ...signed, ...(single === undefined ? {} : { reason: single }) }, createdAt })}`;
  const challengeValue = {
   schemaVersion: 1,
   id: challengeId,
   stage: record.version.stage,
   version: record.version.version,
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
 * throws, before anything is written. Then one transaction requires every subject current and, when a live binding is
 * given, equal to the record's binding; it consumes the challenge and writes one decision per subject (L25, L26, L27).
 */
export async function recordStudioDecision(db: StateDatabase, address: StudioAddress, input: RecordStudioDecisionInput, options: RecordStudioDecisionOptions): Promise<StudioReviewDecision[]> {
 const now = nowOf(options);
 const challengePath = studioReviewChallengePath(address.accountId, address.productionId, input.challengeId);
 const consumedPath = studioReviewConsumedPath(address.accountId, address.productionId, input.challengeId);
 const stored = await db.get<StudioReviewChallengeRecord>(challengePath);
 if (stored === null || canonicalStateJson(stored.actor) !== canonicalStateJson(input.actor)) refuse("not_found", "no challenge of this actor has that id");
 if ((await db.get(consumedPath)) !== null) refuse("challenge_consumed", "the challenge was already consumed");
 if (now > Date.parse(stored.expiresAt)) refuse("challenge_expired", "the challenge expired");

 let credentialId: string;
 try {
  credentialId = (await options.verifier.verify({ challenge: asJson(stored.challenge), response: input.response })).credentialId;
 } catch (error) {
  refuse("invalid_assertion", `passkey assertion rejected: ${error instanceof Error ? error.message : String(error)}`);
 }
 if (typeof credentialId !== "string" || credentialId.trim() === "") refuse("invalid_assertion", "the verifier named no credential");

 return db.transaction(async (tx) => {
  if ((await tx.get(consumedPath)) !== null) refuse("challenge_consumed", "the challenge was already consumed");
  const challenge = await tx.get<StudioReviewChallengeRecord>(challengePath);
  if (challenge === null) refuse("not_found", "no challenge of this actor has that id");
  const production = await productionOf(tx, address);
  assertActive(production);
  const head = await readHead(tx, address);
  if (head === null) throw new StateConflict("the review head is missing");
  const record = await readVersion(tx, address, challenge.challenge.version);
  if (record === null) throw new StateValueIntegrityError("a challenge names a review version that does not exist");
  if (record.version.stage !== challenge.challenge.stage) throw new StateValueIntegrityError("a challenge names a different stage than its version");
  for (const key of challenge.subjectKeys) {
   if (head.current[key] !== record.version.version) refuse("version_superseded", `version ${record.version.version} is no longer current for ${key}`);
  }
  const policy = await policyAt(tx, address, production);
  const eligibility = studioEligibility(policy, challenge.actor, record.version.stage);
  if (eligibility === null) refuse("not_found", "the actor is no longer eligible to decide this stage");
  const targets = targetsOf(record.version, {
   decision: challenge.challenge.decision,
   reason: challenge.reason,
   vector: challenge.challenge.vector,
   outcome: challenge.challenge.outcome,
  });
  for (const target of targets) {
   if (options.liveBinding === undefined) continue;
   const live = options.liveBinding.get(target.subjectKey);
   if (live === undefined || !BINDING_KEYS.every((key) => live[key] === target.binding[key])) {
    refuse("binding_moved", `the binding of ${target.subjectKey} moved since the decision was prepared`);
   }
  }

  const sequence = head.sequence + 1;
  const decisions: StudioReviewDecision[] = targets.map((target) => {
   const decision = {
    schemaVersion: 1,
    id: `decision-${hex({ challengeId: input.challengeId, subjectKey: target.subjectKey })}`,
    version: record.version.version,
    digests: target.binding,
    actor: challenge.actor,
    createdAt: iso(now),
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
  const consumed: StudioReviewConsumed = { format: STUDIO_REVIEW_CONSUMED_FORMAT, consumedAt: iso(now), credentialId, decisionIds };
  tx.create(consumedPath, consumed);
  for (const decision of decisions) tx.create(studioReviewDecisionPath(address.accountId, address.productionId, decision.id), decision);
  const state = record.state;
  tx.set(studioReviewVersionStatePath(address.accountId, address.productionId, record.version.version), { ...state, decisionIds: [...state.decisionIds, ...decisionIds] });
  tx.set(studioReviewHeadPath(address.accountId, address.productionId), { ...head, sequence });
  return decisions;
 });
}

/** The review records of a production, read through any reader. Versions are read by number up to the head's next. */
export async function loadStudioReviewState(reader: StudioReader, address: StudioAddress): Promise<StudioReviewState> {
 const head = await readHead(reader, address);
 if (head === null) return { head: null, versions: [] };
 const versions: StudioReviewVersionRecord[] = [];
 for (let number = 1; number < head.nextVersion; number++) {
  const record = await readVersion(reader, address, number);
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

/** The gate, unit and binding each part of a version judges. An escalation feeds no gate (L22, 0015 D6). */
function reviewTargetsOf(version: StudioReviewVersion): ReviewTarget[] {
 if (version.round !== undefined) {
  return version.round.items.map((item): ReviewTarget => ({
   subjectKey: studioSubjectKey("still", { kind: "shot", shotId: item.shotId }),
   station: "produce",
   unitId: shotUnit(item.shotId).id,
   gate: "still",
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
 * The owner is the production's own owner membership when it has one, and otherwise the account-scoped owner membership
 * the snapshot carries: the account owner who commissioned the production.
 */
export function studioHumanAuthority(state: StudioReviewState, policy: StudioPolicySnapshot, production: Production): StudioHumanAuthority {
 const owners = policy.memberships.filter(
  (membership) => membership.role === "owner" && membership.revokedAt === undefined && (membership.scope === "account" || membership.scopeId === policy.productionId),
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
     policyVersion: String(decision.policySnapshotVersion),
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
