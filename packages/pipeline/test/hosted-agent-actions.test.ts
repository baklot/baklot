import { describe, expect, test } from "bun:test";
import { deriveNextReview, validateReviewCompletion, type ReviewSnapshot } from "../src/hosted/agent-actions/index.ts";

const digest = (digit: string) => `sha256:${digit.repeat(64)}`;
function snapshot(): ReviewSnapshot {
  return {
    productionId: "film-1", productionVersion: 8, stageId: "screening",
    stageStatus: "ready_for_review", reviewStatus: "pending", feedbackStatus: "clear",
    artifactDigest: digest("a"), inputDigest: digest("b"), contextDigest: digest("c"),
    rubricDigest: digest("d"), policyDigest: digest("e"), implementationDigest: digest("f"),
    controlEvidenceDigest: digest("1"), requiredGateIds: ["technical"],
    gates: [{
      id: "technical", status: "pass", artifactDigest: digest("a"), inputDigest: digest("b"),
      policyDigest: digest("e"), evidenceId: "gate-evidence", evidenceDigest: digest("2")
    }],
    evidence: [{ id: "gate-evidence", digest: digest("2"), required: true },
    { id: "control", digest: digest("1"), required: true }],
  };
}
function completion(state: ReviewSnapshot, outcome: "pass" | "reject" | "inconclusive" = "pass") {
  const next = deriveNextReview(state);
  if (next.status !== "ready") throw new Error("fixture held");
  return {
    actionId: next.action.id, productionVersion: state.productionVersion, outcome,
    summary: "Reviewed the bound evidence", evidence: state.evidence.map(({ id, digest }) => ({ id, digest }))
  };
}

describe("persisted agent review actions", () => {
  test("derives identical local and hosted instructions from the same snapshot", () => {
    const state = snapshot();
    const local = deriveNextReview(state);
    const hosted = deriveNextReview(structuredClone(state));
    expect(local).toEqual(hosted);
    if (local.status !== "ready") throw new Error("expected review");
    expect(local.action.expectedProductionVersion).toBe(8);
    expect(local.action.bindings.rubricDigest).toBe(digest("d"));
    expect(local.action.bindings.implementationDigest).toBe(digest("f"));
    expect(local.action.bindings.controlEvidenceDigest).toBe(digest("1"));
    expect(local.action.permittedTools).toContain("read_bound_rubric");
    expect(local.action.resultSchema.additionalProperties).toBe(false);
  });

  test("fails closed for absent, failed, inconclusive, stale and unsubstantiated gates", () => {
    const state = snapshot();
    const gate = state.gates[0]!;
    for (const gates of [[], [{ ...gate, status: "fail" as const }],
    [{ ...gate, status: "inconclusive" as const }], [{ ...gate, artifactDigest: digest("3") }],
    [{ ...gate, evidenceDigest: digest("3") }]]) {
      expect(deriveNextReview({ ...state, gates })).toEqual({ status: "held", reason: "gate_not_passed" });
    }
    expect(deriveNextReview({ ...state, requiredGateIds: [] })).toEqual({ status: "held", reason: "invalid_snapshot" });
    expect(deriveNextReview({ ...state, feedbackStatus: "open" })).toEqual({ status: "held", reason: "feedback_unresolved" });
    expect(deriveNextReview({ ...state, feedbackStatus: "unknown" })).toEqual({ status: "held", reason: "feedback_unresolved" });
  });

  test("refuses stale production versions and every changed source or policy binding", () => {
    const state = snapshot();
    const result = completion(state);
    expect(validateReviewCompletion({ ...state, productionVersion: 9 }, result).status).toBe("refused");
    for (const key of ["contextDigest", "rubricDigest", "implementationDigest", "controlEvidenceDigest"] as const) {
      expect(validateReviewCompletion({ ...state, [key]: digest("3") }, result).status).toBe("refused");
    }
    expect(validateReviewCompletion(state, { ...result, productionVersion: 7 }).status).toBe("refused");
    expect(validateReviewCompletion(state, { ...result, actionId: digest("3") }).status).toBe("refused");
  });

  test("rejects invented evidence, changed digests, omissions and forged approvals", () => {
    const state = snapshot();
    const result = completion(state);
    for (const evidence of [[{ id: "invented", digest: digest("1") }],
    [{ id: "control", digest: digest("3") }], [], [result.evidence[0]!],
    [...result.evidence, result.evidence[0]!]]) {
      expect(validateReviewCompletion(state, { ...result, evidence }).status).toBe("refused");
    }
    expect(validateReviewCompletion(state, { ...result, humanApproval: true }).status).toBe("refused");
    expect(validateReviewCompletion(state, { ...result, outcome: "approved" }).status).toBe("refused");
  });

  test("preserves outcomes without authorizing any stage advancement", () => {
    const state = snapshot();
    for (const outcome of ["pass", "reject", "inconclusive"] as const) {
      const result = completion(state, outcome);
      const validated = validateReviewCompletion(state, outcome === "inconclusive" ? { ...result, evidence: [] } : result);
      expect(validated.status).toBe("accepted");
      if (validated.status !== "accepted") throw new Error("expected acceptance");
      expect(validated.review.outcome).toBe(outcome);
      expect(validated.advance).toBe(false);
    }
    for (const reviewStatus of ["pass", "reject", "inconclusive"] as const) {
      expect(deriveNextReview({ ...state, reviewStatus })).toEqual({ status: "held", reason: "review_not_pending" });
    }
  });
});
