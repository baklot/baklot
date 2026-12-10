/**
 * Attempt budgets per input context (DISPATCH.md L21, 03 section 4.4). A still context is one still input digest:
 * the attempts made on it, and the rejects made on its stills. A take context is one take input digest, which
 * includes the approved still, so a newly approved still starts a fresh take context. A `not_submitted` attempt and
 * a held check use no budget. Any change to an input (a contract leaf, a referenced canon entry, a present cast
 * member) moves the digest and so starts a fresh context.
 */
import type { StudioEscalationApplied } from "../../../../core/src/studio/escalation-applied.ts";
import { StateConflict } from "../production-state.ts";
import { shotUnit, STUDIO_VIDEO_ATTEMPT_BUDGET, type StudioAttempt, type StudioBindingState, type StudioRunValue } from "./contract.ts";
import { studioArtifactInputDigests } from "./graph.ts";
import { graphStateOf } from "./evaluation.ts";
import { studioCurrentVersion, studioStillRejects, type StudioReviewState, type StudioStillReject } from "./review.ts";
import type { StudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";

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
 /** The applied model substitution governing this context, if its routing is still current. */
 readonly applied: { readonly decisionId: string; readonly afterAttempt: number } | null;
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
 readonly applied?: readonly StudioEscalationApplied[] | undefined;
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

function contextDigest(state: StudioBindingState, artifactId: string): { readonly digest: string | null; readonly legacyDigest: string | null; readonly reasons: readonly string[] } {
 const computed = studioArtifactInputDigests(graphStateOf(state), artifactId);
 return computed.ok ? { digest: computed.digest, legacyDigest: computed.legacyDigest, reasons: [] } : { digest: null, legacyDigest: null, reasons: computed.reasons };
}

function inContext(digest: string, context: { readonly digest: string | null; readonly legacyDigest: string | null }): boolean {
 return context.digest !== null && (digest === context.digest || digest === context.legacyDigest);
}

/**
 * The input digest of the still a reject judged. A version that recorded its candidate still (S8 decision 3) names it by
 * artifact, so a reject counts in the context of that still however late its attempt finished. A version with no recorded
 * candidate falls back to the ledger: the highest-numbered still of the shot with the judged media digest whose attempt
 * finished before the version opened. Null when neither names a still: the caller counts the reject in the current context.
 */
function rejectedStill(state: StudioBindingState, review: StudioReviewState, run: StudioRunValue, reject: StudioStillReject): { readonly inputDigest: string | null; readonly attempt: number | null } {
 const unknown = { inputDigest: null, attempt: null };
 const record = review.versions.find((item) => item.version.version === reject.version);
 const item = record?.version.round?.items.find((entry) => entry.shotId === reject.shotId);
 if (record === undefined || item === undefined) return unknown;
 const candidates = record.state.candidates;
 if (candidates !== undefined) {
  const artifactId = candidates[reject.shotId];
  if (artifactId === undefined) return unknown;
  const prefix = `shot-still/${reject.shotId}/`;
  const suffix = artifactId.startsWith(prefix) ? artifactId.slice(prefix.length) : "";
  const n = /^[1-9][0-9]*$/.test(suffix) ? Number(suffix) : NaN;
  return { inputDigest: state.artifacts.get(artifactId)?.inputDigest ?? null, attempt: Number.isSafeInteger(n) ? n : null };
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
 return { inputDigest: judged?.inputDigest ?? null, attempt: judged?.n ?? null };
}

function appliedBoundary(state: StudioBindingState, shotId: string, context: "still" | "take", applied: readonly StudioEscalationApplied[] | undefined): StudioAttemptContext["applied"] {
 const route = state.artifacts.get(`routing/shot/${shotId}`);
 if (route === undefined) return null;
 let match: StudioAttemptContext["applied"] = null;
 for (const marker of applied ?? []) {
  if (marker.shotId !== shotId || marker.context !== context || marker.outcome.kind !== "execute_substitution" || !("model" in marker.outcome) || marker.outcome.model === undefined || marker.routing === undefined) continue;
  if (marker.routing.artifactId !== route.artifactId || marker.routing.revision !== route.revision || marker.routing.digest !== route.digest) continue;
  if (match !== null) throw new StateConflict("multiple escalation applications match the current route");
  match = { decisionId: marker.decisionId, afterAttempt: marker.afterAttempt };
 }
 return match;
}

function approvedOf(state: StudioBindingState, shotId: string): boolean {
 const entry = state.qualified?.get("approved")?.get(shotUnit(shotId).id);
 return entry !== undefined && "artifactId" in entry;
}

function acceptedOf(state: StudioBindingState, shotId: string): boolean {
 const entry = state.qualified?.get("accepted")?.get(shotUnit(shotId).id);
 return entry !== undefined && "artifactId" in entry;
}

/**
 * The attempts and escalation of one shot. A context with no resolvable input digest has no attempts: it is not
 * exhausted, and the admission that needs it refuses with the reasons.
 */
export function studioShotAttempts(input: StudioAttemptsInput): StudioShotAttempts {
 const { state, run, review, policy, shotId, applied } = input;
 const unit = shotUnit(shotId).id;
 const attempts = run.attempts ?? [];
 const budget = stillBudget(policy);

 const still = contextDigest(state, `shot-still/${shotId}/1`);
 const stillAttempts = still.digest === null ? [] : attempts.filter((item) => item.unitId === unit && item.kind === "still" && inContext(item.inputDigest, still) && (item.outcome === "result" || item.outcome === "failed"));
 const stillApplied = appliedBoundary(state, shotId, "still", applied);
 // The model choice is presented and priced as two tries, including for a still escalation.
 const stillLimit = stillApplied === null ? budget : STUDIO_VIDEO_ATTEMPT_BUDGET;
 // Unknown judged stills count in the current context and after the boundary.
 const stillRejects: StudioStillReject[] = [];
 let countedRejects = 0;
 if (still.digest !== null) for (const reject of studioStillRejects(review)) {
  if (reject.shotId !== shotId) continue;
  const judged = rejectedStill(state, review, run, reject);
  if (judged.inputDigest !== null && !inContext(judged.inputDigest, still)) continue;
  stillRejects.push(reject);
  if (stillApplied === null || judged.attempt === null || judged.attempt > stillApplied.afterAttempt) countedRejects++;
 }
 const stillUsed = stillAttempts.filter((attempt) => stillApplied === null || attempt.n > stillApplied.afterAttempt).length + countedRejects;
 const stillContext: StudioAttemptContext = {
  inputDigest: still.digest,
  reasons: still.reasons,
  budget: stillLimit,
  used: stillUsed,
  exhausted: stillUsed >= stillLimit,
  attempts: stillAttempts,
  rejects: stillRejects,
  applied: stillApplied,
 };

 const take = contextDigest(state, `take/${shotId}/1`);
 const takeAttempts = take.digest === null ? [] : attempts.filter((item) => item.unitId === unit && item.kind === "take" && inContext(item.inputDigest, take) && (item.outcome === "result" || item.outcome === "failed"));
 const takeApplied = appliedBoundary(state, shotId, "take", applied);
 const takeUsed = takeAttempts.filter((attempt) => takeApplied === null || attempt.n > takeApplied.afterAttempt).length;
 const takeContext: StudioAttemptContext = {
  inputDigest: take.digest,
  reasons: take.reasons,
  budget: STUDIO_VIDEO_ATTEMPT_BUDGET,
  used: takeUsed,
  exhausted: takeUsed >= STUDIO_VIDEO_ATTEMPT_BUDGET,
  attempts: takeAttempts,
  rejects: [],
  applied: takeApplied,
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
