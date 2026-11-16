/**
 * Attempt budgets per input context (DISPATCH.md L21, 03 section 4.4). A still context is one still input digest:
 * the attempts made on it, and the rejects made on its stills. A take context is one take input digest, which
 * includes the approved still, so a newly approved still starts a fresh take context. A `not_submitted` attempt and
 * a held check use no budget. Any change to an input (a contract leaf, a referenced canon entry, a present cast
 * member) moves the digest and so starts a fresh context.
 */
import { shotUnit, STUDIO_VIDEO_ATTEMPT_BUDGET, type StudioAttempt, type StudioBindingState, type StudioRunValue } from "./contract.ts";
import { studioArtifactInputDigest } from "./graph.ts";
import { graphStateOf } from "./evaluation.ts";
import { studioCurrentVersion, studioStillRejects, type StudioReviewState, type StudioStillReject } from "./review.ts";
import type { StudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import type { StudioReviewDecision } from "../../../../core/src/studio/review.ts";

export interface StudioAttemptContext {
 /** The digest that names the context, or null when an input of it does not resolve (`reasons` says which). */
 readonly inputDigest: string | null;
 readonly reasons: readonly string[];
 readonly budget: number;
 /** Attempts that count in this context, plus (still contexts) the rejects made on its stills. */
 readonly used: number;
 readonly exhausted: boolean;
 /** The attempts of this context that count: outcome `result` or `failed` under this input digest. */
 readonly attempts: readonly StudioAttempt[];
 /** Still contexts only: the rejects made on this context's stills, in decision order. Empty for a take. */
 readonly rejects: readonly StudioStillReject[];
}

export interface StudioShotAttempts {
 readonly still: StudioAttemptContext;
 readonly take: StudioAttemptContext;
 /** An escalation is required when a context's budget is used and its gate has not passed (L22). */
 readonly escalation: { readonly required: boolean; readonly stage: "still" | "take" | null; readonly version: number | null };
}

export interface StudioAttemptsInput {
 readonly state: StudioBindingState;
 readonly run: StudioRunValue;
 readonly review: StudioReviewState;
 readonly policy: StudioPolicySnapshot;
 readonly shotId: string;
}

/** The still budget is the policy's own field. A policy that carries none is refused, never defaulted (L21). */
function stillBudget(policy: StudioPolicySnapshot): number {
 const budget: unknown = policy.stillAttemptBudget;
 if (typeof budget !== "number" || !Number.isSafeInteger(budget) || budget < 1) {
  throw new Error("policy.stillAttemptBudget is missing or not a positive integer");
 }
 return budget;
}

function contextDigest(state: StudioBindingState, artifactId: string): { readonly digest: string | null; readonly reasons: readonly string[] } {
 const computed = studioArtifactInputDigest(graphStateOf(state), artifactId);
 return computed.ok ? { digest: computed.digest, reasons: [] } : { digest: null, reasons: computed.reasons };
}

/**
 * The input digest of the still a reject judged. A version that recorded its candidate still (S8 decision 3) names it by
 * artifact, so a reject counts in the context of that still however late its attempt finished. A version with no recorded
 * candidate falls back to the ledger: the highest-numbered still of the shot with the judged media digest whose attempt
 * finished before the version opened. Null when neither names a still: the caller counts the reject in the current context.
 */
function rejectedStillInputDigest(state: StudioBindingState, review: StudioReviewState, run: StudioRunValue, reject: StudioStillReject): string | null {
 const record = review.versions.find((item) => item.version.version === reject.version);
 const item = record?.version.round?.items.find((entry) => entry.shotId === reject.shotId);
 if (record === undefined || item === undefined) return null;
 const candidates = record.state.candidates;
 if (candidates !== undefined) {
  const artifactId = candidates[reject.shotId];
  return artifactId === undefined ? null : (state.artifacts.get(artifactId)?.inputDigest ?? null);
 }
 const openedAt = Date.parse(record.version.createdAt);
 const unit = shotUnit(reject.shotId).id;
 let judged: StudioAttempt | null = null;
 for (const attempt of run.attempts ?? []) {
  if (attempt.unitId !== unit || attempt.kind !== "still" || attempt.outcome !== "result" || attempt.artifactId === null) continue;
  if (state.artifacts.get(attempt.artifactId)?.digest !== item.stillDigest) continue;
  if (!(Date.parse(attempt.at) <= openedAt)) continue;
  if (judged === null || attempt.n > judged.n) judged = attempt;
 }
 return judged?.inputDigest ?? null;
}

function approvedOf(state: StudioBindingState, shotId: string): boolean {
 const entry = state.qualified?.get("approved")?.get(shotUnit(shotId).id);
 return entry !== undefined && "artifactId" in entry;
}

function acceptedOf(state: StudioBindingState, shotId: string): boolean {
 const entry = state.qualified?.get("accepted")?.get(shotUnit(shotId).id);
 return entry !== undefined && "artifactId" in entry;
}
/** The latest recorded model choice for this shot. Older outcomes may omit their model and do not reset a budget. */
function latestModelSubstitution(review: StudioReviewState, shotId: string): StudioReviewDecision | null {
 let latest: StudioReviewDecision | null = null;
 for (const record of review.versions) {
  for (const decision of record.decisions) {
   if (decision.stage !== "escalation" || decision.subject.kind !== "shot" || decision.subject.shotId !== shotId) continue;
   const outcome = decision.outcome;
   if (outcome?.kind !== "execute_substitution" || !("model" in outcome) || outcome.model === undefined) continue;
   if (latest === null || decision.committedSequence > latest.committedSequence) latest = decision;
  }
 }
 return latest;
}


/**
 * The attempts and escalation of one shot. A context with no resolvable input digest has no attempts: it is not
 * exhausted, and the admission that needs it refuses with the reasons.
 */
export function studioShotAttempts(input: StudioAttemptsInput): StudioShotAttempts {
 const { state, run, review, policy, shotId } = input;
 const unit = shotUnit(shotId).id;
 const attempts = run.attempts ?? [];
 const budget = stillBudget(policy);

 const substitution = latestModelSubstitution(review, shotId);
 const substitutionAt = substitution === null ? null : Date.parse(substitution.createdAt);
 if (substitutionAt !== null && !Number.isFinite(substitutionAt)) {
  throw new Error(`invalid escalation decision ${substitution!.id}: createdAt`);
 }
 const afterSubstitution = (item: StudioAttempt): boolean => {
  if (substitutionAt === null) return true;
  const at = Date.parse(item.at);
  if (!Number.isFinite(at)) throw new Error(`invalid ${item.kind} attempt ${item.n}: at`);
  return at > substitutionAt;
 };
 const still = contextDigest(state, `shot-still/${shotId}/1`);
 const stillAttempts = still.digest === null ? [] : attempts.filter((item) => item.unitId === unit && item.kind === "still" && item.inputDigest === still.digest && (item.outcome === "result" || item.outcome === "failed") && afterSubstitution(item));
 // A reject counts in the context of the still it judged. One whose still cannot be found counts in the current
 // context: over-counting escalates early, which is safer than letting a rejected still go uncounted.
 const stillRejects = still.digest === null ? [] : studioStillRejects(review).filter((reject) => {
  if (reject.shotId !== shotId || (substitution !== null && reject.committedSequence <= substitution.committedSequence)) return false;
  const digest = rejectedStillInputDigest(state, review, run, reject);
  return digest === null || digest === still.digest;
 });
 const stillUsed = stillAttempts.length + stillRejects.length;
 const stillContext: StudioAttemptContext = {
  inputDigest: still.digest,
  reasons: still.reasons,
  budget,
  used: stillUsed,
  exhausted: stillUsed >= budget,
  attempts: stillAttempts,
  rejects: stillRejects,
 };

 const take = contextDigest(state, `take/${shotId}/1`);
 const takeAttempts = take.digest === null ? [] : attempts.filter((item) => item.unitId === unit && item.kind === "take" && item.inputDigest === take.digest && (item.outcome === "result" || item.outcome === "failed") && afterSubstitution(item));
 const takeContext: StudioAttemptContext = {
  inputDigest: take.digest,
  reasons: take.reasons,
  budget: STUDIO_VIDEO_ATTEMPT_BUDGET,
  used: takeAttempts.length,
  exhausted: takeAttempts.length >= STUDIO_VIDEO_ATTEMPT_BUDGET,
  attempts: takeAttempts,
  rejects: [],
 };

 const stage: "still" | "take" | null =
  stillContext.exhausted && !approvedOf(state, shotId) ? "still" : takeContext.exhausted && !acceptedOf(state, shotId) ? "take" : null;
 const current = studioCurrentVersion(review, "escalation", { kind: "shot", shotId });
 return {
  still: stillContext,
  take: takeContext,
  escalation: { required: stage !== null, stage, version: current?.version.version ?? null },
 };
}
