import { beforeAll, describe, expect, test } from "bun:test";
import type { StudioPolicySnapshot } from "../../../core/src/studio/policy.ts";
import type { StudioReviewOutcome } from "../../../core/src/studio/review.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import {
 shotUnit,
 studioDigest,
 studioReviewDecisionPath,
 studioReviewHeadPath,
 studioReviewVersionPath,
 studioReviewVersionStatePath,
 studioSubjectKey,
 type StudioAttempt,
 type StudioBindingState,
 type StudioRunValue,
} from "../../src/hosted/studio/contract.ts";
import { studioShotAttempts } from "../../src/hosted/studio/attempts.ts";
import { loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import { studioArtifactInputDigest } from "../../src/hosted/studio/graph.ts";
import { STUDIO_REVIEW_HEAD_FORMAT, STUDIO_REVIEW_VERSION_STATE_FORMAT, STUDIO_RUN_FORMAT } from "../../src/hosted/studio/kind.ts";
import { loadStudioReviewState, type StudioReviewState } from "../../src/hosted/studio/review.ts";
import { F3_ACCOUNT_ID, F3_PRODUCTION_ID, seedF3 } from "./fixtures/produce-production.ts";

const ADDRESS = { accountId: F3_ACCOUNT_ID, productionId: F3_PRODUCTION_ID };
const SHOT = "SH02";
const DIGEST = studioDigest({ fixture: "review-binding" });
const BINDING = { artifactDigest: DIGEST, inputDigest: DIGEST, rubricDigest: DIGEST, configDigest: DIGEST, controlDigest: DIGEST, implementationDigest: DIGEST };
const MODEL = { provider: "kie", model: "kling-3.0/video" };
const SECOND_MODEL = { provider: "atlasCloud", model: "kwaivgi/kling-v3.0-pro/image-to-video" };
const clock = () => Date.UTC(2026, 10, 12);
const at = (second: number) => `2026-11-12T00:00:${String(second).padStart(2, "0")}.000Z`;
let state: StudioBindingState;
let approved: StudioBindingState;

beforeAll(async () => {
 const db = new MemoryStateDatabase();
 const seeded = await seedF3(db, { clock });
 state = await loadStudioBindingState(db, ADDRESS, seeded.release);
 approved = { ...state, qualified: new Map([["approved", new Map([[shotUnit(SHOT).id, { artifactId: `shot-still/${SHOT}/1`, digest: DIGEST }]])]]) };
});

type ReviewEntry = {
 readonly stage: "still" | "escalation";
 readonly second: number;
 readonly shotId?: string;
 readonly outcome?: StudioReviewOutcome;
};

/** Store schema-valid review records and read them through the same validator as the engine. */
async function storedReview(entries: readonly ReviewEntry[]): Promise<StudioReviewState> {
 const db = new MemoryStateDatabase();
 const current: Record<string, number> = {};
 await db.transaction(async (tx) => {
  entries.forEach((entry, index) => {
   const version = index + 1;
   const subject = { kind: "shot" as const, shotId: entry.shotId ?? SHOT };
   const id = `decision-${version}`;
   current[studioSubjectKey(entry.stage, subject)] = version;
   tx.create(studioReviewVersionPath(ADDRESS.accountId, ADDRESS.productionId, version), {
    schemaVersion: 1, productionId: ADDRESS.productionId, stage: entry.stage, subject, version, binding: BINDING,
    eligibleReviewersByRole: {}, viewingDigests: [], workingDocumentsShown: [], policySnapshotVersion: 1, createdAt: at(entry.second),
   });
   tx.create(studioReviewVersionStatePath(ADDRESS.accountId, ADDRESS.productionId, version), {
    format: STUDIO_REVIEW_VERSION_STATE_FORMAT, version, openedAtProductionRevision: 1, decisionIds: [id],
   });
   tx.create(studioReviewDecisionPath(ADDRESS.accountId, ADDRESS.productionId, id), {
    schemaVersion: 1, id, version, digests: BINDING, actor: { kind: "person", accountId: "reviewer" }, createdAt: at(entry.second),
    committedSequence: version, subject, stage: entry.stage, policySnapshotVersion: 1,
    eligibilityAtDecision: { role: "owner", scope: "production", grantedAt: at(0) }, credentialId: "credential", challengeId: `challenge-${version}`,
    ...(entry.stage === "still" ? { decision: "reject", reason: "change the light" } : { outcome: entry.outcome }),
   });
  });
  tx.create(studioReviewHeadPath(ADDRESS.accountId, ADDRESS.productionId), {
   format: STUDIO_REVIEW_HEAD_FORMAT, productionId: ADDRESS.productionId, sequence: entries.length + 1, nextVersion: entries.length + 1, current,
  });
 });
 return loadStudioReviewState(db, ADDRESS);
}

function digestFor(binding: StudioBindingState, kind: "still" | "take"): string {
 const result = studioArtifactInputDigest(binding, kind === "still" ? `shot-still/${SHOT}/1` : `take/${SHOT}/1`);
 if (!result.ok) throw new Error(`fixture ${kind} inputs unavailable: ${result.reasons.join("; ")}`);
 return result.digest;
}

function attempt(kind: "still" | "take", digest: string, second: number, n: number, outcome: StudioAttempt["outcome"] = "failed"): StudioAttempt {
 return { unitId: shotUnit(SHOT).id, kind, n, mode: "generation", inputDigest: digest, operationId: null, artifactId: null, outcome, at: at(second) };
}

function runOf(attempts: readonly StudioAttempt[]): StudioRunValue {
 return { format: STUDIO_RUN_FORMAT, run: {} as never, evidence: [], attempts: [...attempts] } as unknown as StudioRunValue;
}

describe("attempts after a model substitution", () => {
 test("a pinned model starts at zero and its first take is 1 of 2 for both display and escalation", async () => {
  const digest = digestFor(approved, "take");
  const review = await storedReview([{ stage: "escalation", second: 3, outcome: { kind: "execute_substitution", substitution: "alternate_model", model: MODEL } }]);
  const before = [attempt("take", digest, 1, 1), attempt("take", digest, 2, 2)];
  const initial = studioShotAttempts({ state: approved, run: runOf(before), review, policy: approved.policy, shotId: SHOT });
  expect(initial.take.used).toBe(0);
  expect(initial.escalation.required).toBe(false);
  const later = [attempt("take", digest, 3, 3), attempt("take", digest, 4, 4), attempt("take", digest, 5, 5, "held"), attempt("take", digest, 6, 6, "not_submitted")];
  const first = studioShotAttempts({ state: approved, run: runOf([...before, ...later]), review, policy: approved.policy, shotId: SHOT });
  expect([first.take.used, first.take.budget]).toEqual([1, 2]);
  expect(first.take.attempts.map((item) => item.n)).toEqual([4]);
  expect(first.escalation.required).toBe(false);
  const second = studioShotAttempts({ state: approved, run: runOf([...before, ...later, attempt("take", digest, 7, 7)]), review, policy: approved.policy, shotId: SHOT });
  expect(second.take.used).toBe(2);
  expect(second.take.exhausted).toBe(true);
  expect(second.escalation.stage).toBe("take");
 });

 test("only the newest model substitution for this shot resets the context", async () => {
  const digest = digestFor(approved, "take");
  const review = await storedReview([
   { stage: "escalation", second: 2, outcome: { kind: "execute_substitution", substitution: "same_family", model: MODEL } },
   { stage: "escalation", second: 4, outcome: { kind: "execute_substitution", substitution: "alternate_model", model: SECOND_MODEL } },
   { stage: "escalation", second: 7, shotId: "SH03", outcome: { kind: "execute_substitution", substitution: "alternate_model", model: MODEL } },
  ]);
  const run = runOf([attempt("take", digest, 1, 1), attempt("take", digest, 3, 2), attempt("take", digest, 6, 3)]);
  const result = studioShotAttempts({ state: approved, run, review, policy: approved.policy, shotId: SHOT });
  expect(result.take.attempts.map((item) => item.n)).toEqual([3]);
  expect(result.take.used).toBe(1);
  expect(result.escalation.required).toBe(false);
 });

 test("a still substitution excludes earlier attempts and earlier rejected stills", async () => {
  const digest = digestFor(state, "still");
  const review = await storedReview([
   { stage: "still", second: 2 },
   { stage: "escalation", second: 3, outcome: { kind: "execute_substitution", substitution: "same_family", model: MODEL } },
   { stage: "still", second: 5 },
  ]);
  const run = runOf([attempt("still", digest, 1, 1, "result"), attempt("still", digest, 4, 2, "result")]);
  const result = studioShotAttempts({ state, run, review, policy: state.policy, shotId: SHOT });
  expect(result.still.attempts.map((item) => item.n)).toEqual([2]);
  expect(result.still.rejects.map((item) => item.decisionId)).toEqual(["decision-3"]);
  expect(result.still.used).toBe(2);
  expect(result.escalation.required).toBe(false);
 });

 test("a stored legacy model substitution without a model does not erase attempts", async () => {
  const digest = digestFor(approved, "take");
  const review = await storedReview([{ stage: "escalation", second: 2, outcome: { kind: "execute_substitution", substitution: "alternate_model" } }]);
  const result = studioShotAttempts({ state: approved, run: runOf([attempt("take", digest, 1, 1), attempt("take", digest, 3, 2)]), review, policy: approved.policy, shotId: SHOT });
  expect(result.take.used).toBe(2);
  expect(result.escalation.stage).toBe("take");
 });

 test("a newer legacy outcome does not supersede the last model-bearing substitution", async () => {
  const digest = digestFor(approved, "take");
  const review = await storedReview([
   { stage: "escalation", second: 2, outcome: { kind: "execute_substitution", substitution: "same_family", model: MODEL } },
   { stage: "escalation", second: 4, outcome: { kind: "execute_substitution", substitution: "alternate_model" } },
  ]);
  const run = runOf([attempt("take", digest, 1, 1), attempt("take", digest, 3, 2), attempt("take", digest, 5, 3)]);
  const result = studioShotAttempts({ state: approved, run, review, policy: approved.policy, shotId: SHOT });
  expect(result.take.attempts.map((item) => item.n)).toEqual([2, 3]);
  expect(result.take.used).toBe(2);
  expect(result.escalation.stage).toBe("take");
 });

 test("stock and non-substitution outcomes do not reset a model budget", async () => {
  const digest = digestFor(approved, "take");
  const review = await storedReview([
   { stage: "escalation", second: 2, outcome: { kind: "execute_substitution", substitution: "stock" } },
   { stage: "escalation", second: 4, outcome: { kind: "amend_contract" } },
   { stage: "escalation", second: 6, outcome: { kind: "stop_shot" } },
  ]);
  const result = studioShotAttempts({ state: approved, run: runOf([attempt("take", digest, 1, 1), attempt("take", digest, 5, 2)]), review, policy: approved.policy, shotId: SHOT });
  expect(result.take.used).toBe(2);
  expect(result.escalation.required).toBe(true);
 });

 test("invalid decision or attempt timestamps cannot erase a spent budget", async () => {
  const digest = digestFor(approved, "take");
  const invalidDecision = await storedReview([{ stage: "escalation", second: 99, outcome: { kind: "execute_substitution", substitution: "alternate_model", model: MODEL } }]);
  const run = runOf([attempt("take", digest, 1, 1)]);
  expect(() => studioShotAttempts({ state: approved, run, review: invalidDecision, policy: approved.policy, shotId: SHOT })).toThrow("invalid escalation decision decision-1: createdAt");
  const review = await storedReview([{ stage: "escalation", second: 2, outcome: { kind: "execute_substitution", substitution: "alternate_model", model: MODEL } }]);
  const invalidAttempt = runOf([attempt("take", digest, 99, 1)]);
  expect(() => studioShotAttempts({ state: approved, run: invalidAttempt, review, policy: approved.policy, shotId: SHOT })).toThrow("invalid take attempt 1: at");
 });

 test("the stored still budget is used and an invalid or missing field is refused by name", async () => {
  const digest = digestFor(state, "still");
  const review = await storedReview([]);
  const run = runOf([attempt("still", digest, 1, 1)]);
  expect(studioShotAttempts({ state, run, review, policy: { ...state.policy, stillAttemptBudget: 1 }, shotId: SHOT }).still.exhausted).toBe(true);
  expect(studioShotAttempts({ state, run, review, policy: { ...state.policy, stillAttemptBudget: 6 }, shotId: SHOT }).still.exhausted).toBe(false);
  for (const value of [undefined, 0, -1, 1.5, Number.NaN]) {
   const policy = { ...state.policy, stillAttemptBudget: value } as unknown as StudioPolicySnapshot;
   expect(() => studioShotAttempts({ state, run, review, policy, shotId: SHOT })).toThrow("policy.stillAttemptBudget");
  }
 });
});
