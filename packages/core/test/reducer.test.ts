/**
 * Reducer guard tests.
 *
 * Each of the seven rules in `docs/backpressure.md` has a named test here.
 * Four of them (binding, inconclusive, retry budget, submission_unknown) are
 * additionally proven by `test/mutation.test.ts`, which weakens the reducer and
 * asserts these tests go red. A guard nobody has watched fail is a comment.
 */

import { describe, expect, test } from "bun:test";
import { reduce, hasMotionPredicate } from "../src/reducer.ts";
import type { Effect, ExpectedBinding, ReducerContext } from "../src/reducer.ts";
import {
  departmentId,
  type ArtifactDigest,
  type CanonVersion,
  type DepartmentId,
  type DepartmentCheck,
  type RubricVersion,
  type SceneId,
  type ShotContract,
  type ShotId,
  type ShotLineage,
  type SpendPolicy,
  type Substitution,
  type Verdict,
} from "../src/domain.ts";
import type { TechnicalReport } from "../src/ports.ts";

const SHOT = "S03" as ShotId;

const BINDING: ExpectedBinding = {
  artifactDigest: "sha256:aaaa" as ArtifactDigest,
  contextDigest: "sha256:bbbb" as ArtifactDigest,
  canonVersion: "v1" as CanonVersion,
  rubricVersion: "r1" as RubricVersion,
};

function shot(over: Partial<ShotContract> = {}): ShotContract {
  return {
    id: SHOT,
    sceneId: "SC1" as SceneId,
    ordinal: 3,
    narrativePurpose: "establish the delivery",
    requiredVisible: ["a red delivery van moves left to right"],
    prohibited: ["visible brand logos"],
    canonRefs: [],
    targetFrames: 150,
    handleFrames: 15,
    requiredDepartments: ["character", "continuity"] as DepartmentId[],
    waivedDepartments: [],
    permittedSubstitutions: [],
    narrationCueId: null,
    ...over,
  };
}

function lineage(over: Partial<ShotLineage> = {}): ShotLineage {
  return { shotId: SHOT, generationAttempts: 0, substitutionsUsed: [], escalated: false, ...over };
}

const POLICY: SpendPolicy = {
  capCents: 500,
  maxGenerationAttemptsPerShot: 3,
  maxEvaluationsPerArtifact: 2,
  maxOperations: 100,
};

function ctx(over: Partial<ReducerContext> = {}): ReducerContext {
  return { shot: shot(), lineage: lineage(), policy: POLICY, expectedBinding: BINDING, ...over };
}

function check(department: DepartmentId | string, result: DepartmentCheck["result"]): DepartmentCheck {
  return { department: departmentId(department), result, criterion: null, evidenceStart: 0, evidenceEnd: 1, reason: "t" };
}

function verdict(over: Partial<Verdict> = {}): Verdict {
  return {
    shotIds: [SHOT],
    artifactDigest: BINDING.artifactDigest,
    contextDigest: BINDING.contextDigest,
    canonVersion: BINDING.canonVersion,
    rubricVersion: BINDING.rubricVersion,
    status: "pass",
    checks: [check("character", "pass"), check("continuity", "pass")],
    evaluationOffsetFrames: 0,
    evaluationFrames: 150,
    evaluator: "test",
    evaluatorVersion: "0",
    costCents: 1,
    createdAt: "2026-01-01T00:00:00Z",
    ...over,
  };
}

const kinds = (fx: readonly Effect[]) => fx.map((e) => e.kind);

// ---------------------------------------------------------------------------

describe("rule 1: a verdict whose binding does not match is rejected", () => {
  const fields = ["artifactDigest", "contextDigest", "canonVersion", "rubricVersion"] as const;

  for (const field of fields) {
    test(`rule1: mismatched ${field} does not advance the shot`, () => {
      const bad = verdict({ [field]: "MISMATCH" } as Partial<Verdict>);
      const r = reduce("technical_pass", { type: "verdict", verdict: bad }, ctx());
      expect(r.next).toBe("technical_pass");
      expect(kinds(r.effects)).not.toContain("notify_accepted");
    });
  }

  test("rule1: a matching binding does advance, so the guard is not simply always-on", () => {
    const r = reduce("technical_pass", { type: "verdict", verdict: verdict() }, ctx());
    expect(r.next).toBe("accepted");
  });

  test("rule1: the reducer uses ctx binding, not the digest the model echoed", () => {
    // Model echoes a self-consistent but WRONG artifact. Every field agrees
    // internally, so only an independently supplied expectation catches it.
    const echoed = verdict({ artifactDigest: "sha256:evil" as ArtifactDigest });
    const r = reduce("technical_pass", { type: "verdict", verdict: echoed }, ctx());
    expect(r.next).toBe("technical_pass");
  });
});

describe("rule 2: unknown is never a pass", () => {
  test("rule2: inconclusive holds the shot", () => {
    const r = reduce("technical_pass", { type: "verdict", verdict: verdict({ status: "inconclusive" }) }, ctx());
    expect(r.next).toBe("reviewing");
    expect(kinds(r.effects)).not.toContain("notify_accepted");
  });

  test("rule2: a missing required department holds the shot", () => {
    const partial = verdict({ checks: [check("character", "pass")] }); // continuity absent
    const r = reduce("technical_pass", { type: "verdict", verdict: partial }, ctx());
    expect(r.next).toBe("reviewing");
  });

  test("rule2: a required department returning unknown holds the shot", () => {
    const unk = verdict({ checks: [check("character", "pass"), check("continuity", "unknown")] });
    const r = reduce("technical_pass", { type: "verdict", verdict: unk }, ctx());
    expect(r.next).toBe("reviewing");
  });
});

describe("rule 3: a verdict is only admissible after technical_pass", () => {
  for (const state of ["planned", "submitted", "generated", "technical_fail"] as const) {
    test(`rule3: verdict in state ${state} is ignored`, () => {
      const r = reduce(state, { type: "verdict", verdict: verdict() }, ctx());
      expect(r.next).toBe(state);
      expect(kinds(r.effects)).not.toContain("notify_accepted");
    });
  }

  test("rule3: a passing technical report hands the REAL digest to the semantic gate", () => {
    // Regression. This branch read `report.artifactDigest`, which does not
    // exist on TechnicalReport (the field is `digest`), so the semantic gate
    // was handed undefined. Every state-transition test still passed, because
    // none of them looked inside the effect payload. Assert payloads, not just
    // the next state.
    const report: TechnicalReport = {
      digest: BINDING.artifactDigest,
      ok: true,
      durationFrames: 150,
      fps: 30,
      width: 1920,
      height: 1080,
      hasAudio: true,
      meanLuma: 40,
      loudness: null,
      failures: [],
    };
    const r = reduce("generated", { type: "technical_report", report }, ctx());
    expect(r.next).toBe("technical_pass");
    const gate = r.effects.find((e) => e.kind === "run_semantic_gate");
    expect(gate).toBeDefined();
    expect(gate && "candidateDigest" in gate ? gate.candidateDigest : null).toBe(BINDING.artifactDigest);
  });
});

describe("rule 4: retry budget is keyed to the shot and a prompt change does not reset it", () => {
  test("rule4: repair_requested increments generationAttempts", () => {
    const r = reduce("rejected", { type: "repair_requested" }, ctx());
    expect(r.lineage?.generationAttempts).toBe(1);
  });

  test("rule4: a different amended prompt does NOT reset the counter", () => {
    // Three repairs, each with a different prompt and a different fingerprint.
    // If prompt identity reset the budget, this would sit at 1 forever and the
    // loop would be unbounded. That is the whole rule.
    let l = lineage({ generationAttempts: 0 });
    for (const prompt of ["take one", "take two, wider", "take three, golden hour"]) {
      const r = reduce("rejected", { type: "repair_requested", amendedPrompt: prompt }, ctx({ lineage: l }));
      l = r.lineage ?? l;
    }
    expect(l.generationAttempts).toBe(3);
  });

  test("rule4: a rejecting verdict does not itself dispatch a repair", () => {
    // The reject branch may only SIGNAL. If it dispatched, a shot could be
    // regenerated without spending budget.
    const rejected = verdict({ status: "reject", checks: [check("character", "fail"), check("continuity", "pass")] });
    const r = reduce("technical_pass", { type: "verdict", verdict: rejected }, ctx());
    expect(r.next).toBe("rejected");
    expect(kinds(r.effects)).toContain("request_repair");
    expect(kinds(r.effects)).not.toContain("dispatch_repair");
    expect(r.lineage).toBeUndefined();
  });

  test("rule4: a failing technical report does not itself dispatch a repair", () => {
    const report: TechnicalReport = {
      digest: BINDING.artifactDigest,
      ok: false,
      durationFrames: 10,
      fps: 30,
      width: 1920,
      height: 1080,
      hasAudio: false,
      meanLuma: 0,
      loudness: null,
      failures: ["duration_mismatch"],
    };
    const r = reduce("generated", { type: "technical_report", report }, ctx());
    expect(r.next).toBe("technical_fail");
    expect(kinds(r.effects)).not.toContain("dispatch_repair");
    expect(r.lineage).toBeUndefined();
  });
});

describe("rule 5: budget exhaustion walks the substitution ladder then stops", () => {
  test("rule5: at the cap with no substitutions the shot is exhausted, never accepted", () => {
    const r = reduce("rejected", { type: "repair_requested" }, ctx({ lineage: lineage({ generationAttempts: 2 }) }));
    expect(r.next).toBe("exhausted");
    expect(kinds(r.effects)).toContain("escalate_human");
  });

  test("rule5: substitutions are consumed in declared order", () => {
    const subs: Substitution[] = [
      { kind: "alternate_model", model: "wan-2.5" },
      { kind: "human_escalation" },
    ];
    const r = reduce(
      "rejected",
      { type: "repair_requested" },
      ctx({ shot: shot({ permittedSubstitutions: subs }), lineage: lineage({ generationAttempts: 2 }) }),
    );
    const applied = r.effects.find((e) => e.kind === "apply_substitution");
    expect(applied).toBeDefined();
    expect(r.lineage?.substitutionsUsed).toEqual(["alternate_model"]);
  });
});

describe("rule 6: a still frame cannot satisfy a motion requirement", () => {
  test("rule6: motion predicates are detected in requirement prose", () => {
    expect(hasMotionPredicate(["a red delivery van moves left to right"])).toBe(true);
    expect(hasMotionPredicate(["a still bowl of fruit on a table"])).toBe(false);
  });

  test("rule6: still_frame is skipped for a shot requiring motion", () => {
    const subs: Substitution[] = [
      { kind: "still_frame", note: "hold on the establishing plate" },
      { kind: "human_escalation" },
    ];
    const r = reduce(
      "rejected",
      { type: "repair_requested" },
      ctx({ shot: shot({ permittedSubstitutions: subs }), lineage: lineage({ generationAttempts: 2 }) }),
    );
    // still_frame refused, ladder falls through to human escalation
    expect(r.next).toBe("exhausted");
    expect(r.lineage?.substitutionsUsed).toEqual(["human_escalation"]);
  });

  test("rule6: still_frame IS allowed when nothing in the contract moves", () => {
    const subs: Substitution[] = [{ kind: "still_frame", note: "hold" }];
    const r = reduce(
      "rejected",
      { type: "repair_requested" },
      ctx({
        shot: shot({ requiredVisible: ["a bowl of fruit on a wooden table"], permittedSubstitutions: subs }),
        lineage: lineage({ generationAttempts: 2 }),
      }),
    );
    expect(r.lineage?.substitutionsUsed).toEqual(["still_frame"]);
  });
});

describe("rule 7: submission_unknown reconciles and never resubmits", () => {
  const everyEvent = [
    { type: "submitted", providerJobId: "j1" },
    { type: "bytes_stored", artifactDigest: BINDING.artifactDigest },
    { type: "repair_requested" },
    { type: "substitution_applied", substitution: { kind: "human_escalation" } },
    { type: "submission_lost" },
  ] as const;

  for (const ev of everyEvent) {
    test(`rule7: ${ev.type} from submission_unknown yields reconcile only`, () => {
      const r = reduce("submission_unknown", ev as never, ctx());
      expect(r.next).toBe("submission_unknown");
      expect(kinds(r.effects)).toEqual(["reconcile"]);
      expect(kinds(r.effects)).not.toContain("submit_generation");
      expect(kinds(r.effects)).not.toContain("dispatch_repair");
    });
  }

  test("rule7: a human can still stop a shot stuck in submission_unknown", () => {
    const r = reduce("submission_unknown", { type: "human_blocked", reason: "stop" }, ctx());
    expect(r.next).toBe("blocked");
  });
});

describe("purity", () => {
  test("the reducer does not mutate the context it was given", () => {
    const c = ctx({ lineage: lineage({ generationAttempts: 1 }) });
    const before = JSON.stringify(c);
    reduce("rejected", { type: "repair_requested", amendedPrompt: "x" }, c);
    expect(JSON.stringify(c)).toBe(before);
  });

  test("the same input twice gives the same output", () => {
    const a = reduce("technical_pass", { type: "verdict", verdict: verdict() }, ctx());
    const b = reduce("technical_pass", { type: "verdict", verdict: verdict() }, ctx());
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});
