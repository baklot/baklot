import { describe, expect, test } from "bun:test";
import shot from "../../../../contracts/studio/documents/shot-contract/valid-sample-ep01-in01.json";
import {
  studioDigest,
  type StudioArtifactSnapshot,
  type StudioBindingState,
  type StudioCompiledShotContract,
  type StudioPlanResolution,
  type StudioQualifiedEntry,
  type StudioQualifiedTable,
  type StudioQualifier,
  type StudioSubject,
} from "../../src/hosted/studio/contract.ts";
import { resolveStudioSelector, studioArtifactInputDigest, studioDecisionBinding } from "../../src/hosted/studio/graph.ts";
import { compiledShotContract } from "../../src/hosted/studio/plan-compile.ts";
import type { StudioPolicySnapshot } from "../../../core/src/studio/policy.ts";
import type { WorkflowBinding } from "../../src/hosted/workflow-graph.ts";

/** Phase C3 and C4 slice P0b: the qualified lookup and the decision binding, proven on hand-built binding states. */

const CREATED = "2026-11-12T00:00:00.000Z";

const SHOT_REVIEW: StudioPolicySnapshot["gates"][number] = {
  station: "produce",
  unitKind: "shot",
  gate: "review",
  authorities: ["instrument"],
  instruments: [{ id: "review_check", marking: "required" }],
  rubricDigest: studioDigest({ rubric: "shot-review" }),
  configDigest: studioDigest({ config: "shot-review" }),
};

const BASE_POLICY: StudioPolicySnapshot = {
  schemaVersion: 1,
  productionId: "film",
  version: 1,
  createdAt: CREATED,
  createdBy: { kind: "system", component: "test" },
  memberships: [],
  gates: [SHOT_REVIEW],
  minimumScreeners: 1,
  reviewMode: "connected-agent",
  stillAttemptBudget: 3,
  qualitySampleMinimum: 10,
  maxEvaluationsPerArtifact: 3,
  animaticSound: { music: {}, effects: [], ambientBeds: [] },
};

const PLAN: StudioPlanResolution = { ok: false, failures: [{ field: "/", reason: "the plan is not read by these tests" }] };

/** A still or a take of a shot. The digest names the id and a variant, so a new variant moves it. */
const still = (shotId: string, n: number, variant = "a"): StudioArtifactSnapshot => ({
  artifactId: `shot-still/${shotId}/${n}`,
  type: "shot-still",
  revision: 1,
  digest: studioDigest({ artifactId: `shot-still/${shotId}/${n}`, variant }),
  content: null,
  inputDigest: null,
});
const take = (shotId: string, n: number, variant = "a"): StudioArtifactSnapshot => ({
  artifactId: `take/${shotId}/${n}`,
  type: "take",
  revision: 1,
  digest: studioDigest({ artifactId: `take/${shotId}/${n}`, variant }),
  content: null,
  inputDigest: null,
});

/** A compiled shot contract. Its digest is the digest of its content, so a changed content moves it. */
function contract(shotId: string, version: number): StudioCompiledShotContract {
  const content = { id: shotId, version };
  return { shotId, digest: studioDigest(content), content };
}

interface StateOptions {
  artifacts?: StudioArtifactSnapshot[];
  shots?: Record<string, StudioCompiledShotContract>;
  policy?: StudioPolicySnapshot;
  qualified?: StudioQualifiedTable;
}

function stateOf(options: StateOptions = {}): StudioBindingState {
  const shots = options.shots ?? { SH01: contract("SH01", 1), SH02: contract("SH02", 1) };
  return {
    productionId: "film",
    artifacts: new Map((options.artifacts ?? []).map((artifact) => [artifact.artifactId, artifact] as const)),
    policy: options.policy ?? BASE_POLICY,
    release: null,
    plan: PLAN,
    shotContracts: new Map(Object.entries(shots)),
    ...(options.qualified === undefined ? {} : { qualified: options.qualified }),
  };
}

/** A qualified table from plain records: qualifier, then unit id, then entry. */
function qualifiedTable(entries: Partial<Record<StudioQualifier, Record<string, StudioQualifiedEntry>>>): StudioQualifiedTable {
  const table = new Map<StudioQualifier, ReadonlyMap<string, StudioQualifiedEntry>>();
  for (const [qualifier, units] of Object.entries(entries) as [StudioQualifier, Record<string, StudioQualifiedEntry>][]) {
    table.set(qualifier, new Map(Object.entries(units)));
  }
  return table;
}

function unavailableReason(result: unknown): string {
  if (typeof result !== "object" || result === null || !("unavailable" in result)) {
    throw new Error(`expected an unavailable result, got ${JSON.stringify(result)}`);
  }
  return String(result.unavailable);
}

describe("qualified selectors resolve from the qualified table (L20)", () => {
  test("a per-shot qualifier resolves to its unit's table entry", () => {
    const state = stateOf({
      qualified: qualifiedTable({ approved: { "shot/SH02": { artifactId: "shot-still/SH02/1", digest: "digest-still-2" } } }),
    });
    expect(resolveStudioSelector(state, "shot-still/{shotId}@approved", { shotId: "SH02" })).toEqual({
      selector: "shot-still/SH02@approved",
      entries: [{ id: "shot-still/SH02/1", digest: "digest-still-2" }],
    });
  });

  test("a bare qualifier on a per-shot kind resolves to every shot unit's entry, sorted", () => {
    const state = stateOf({
      qualified: qualifiedTable({
        accepted: {
          "shot/SH02": { artifactId: "take/SH02/2", digest: "digest-take-sh02" },
          "shot/SH01": { artifactId: "take/SH01/1", digest: "digest-take-sh01" },
        },
      }),
    });
    expect(resolveStudioSelector(state, "take@accepted", {})).toEqual({
      selector: "take@accepted",
      entries: [
        { id: "take/SH01/1", digest: "digest-take-sh01" },
        { id: "take/SH02/2", digest: "digest-take-sh02" },
      ],
    });
  });

  test("a bare qualifier is unavailable when any shot unit's entry is, and the reason names the qualifier and the unit", () => {
    const state = stateOf({
      qualified: qualifiedTable({
        accepted: {
          "shot/SH01": { artifactId: "take/SH01/1", digest: "digest-take-sh01" },
          "shot/SH02": { unavailable: "the technical gate is not passed" },
        },
      }),
    });
    const reason = unavailableReason(resolveStudioSelector(state, "take@accepted", {}));
    expect(reason).toContain("@accepted");
    expect(reason).toContain("shot/SH02");
    expect(reason).toContain("the technical gate is not passed");
  });

  test("an absent table is unavailable, with a reason naming the qualifier and the unit, for a named unit and for a bare kind", () => {
    const state = stateOf({ artifacts: [still("SH02", 1)] });
    const named = unavailableReason(resolveStudioSelector(state, "shot-still/{shotId}@approved", { shotId: "SH02" }));
    expect(named).toContain("@approved");
    expect(named).toContain("shot/SH02");
    const bare = unavailableReason(resolveStudioSelector(state, "take@accepted", {}));
    expect(bare).toContain("@accepted");
    expect(bare).toContain("shot");
  });

  test("an absent entry is unavailable, naming the qualifier and the unit", () => {
    const state = stateOf({
      qualified: qualifiedTable({ approved: { "shot/SH01": { artifactId: "shot-still/SH01/1", digest: "digest-sh01" } } }),
    });
    const reason = unavailableReason(resolveStudioSelector(state, "shot-still/{shotId}@approved", { shotId: "SH02" }));
    expect(reason).toContain("@approved");
    expect(reason).toContain("shot/SH02");
  });

  test("edit-decision@locked reads the unit cut, the kind's fixed id", () => {
    const state = stateOf({
      qualified: qualifiedTable({ locked: { cut: { artifactId: "edit-decision", digest: "digest-edit-decision" } } }),
    });
    expect(resolveStudioSelector(state, "edit-decision@locked", {})).toEqual({
      selector: "edit-decision@locked",
      entries: [{ id: "edit-decision", digest: "digest-edit-decision" }],
    });
    const absent = stateOf({ qualified: qualifiedTable({ locked: {} }) });
    const reason = unavailableReason(resolveStudioSelector(absent, "edit-decision@locked", {}));
    expect(reason).toContain("@locked");
    expect(reason).toContain("cut");
  });

  test("a type and qualifier with no resolving gate are unavailable, with a reason naming the qualifier and no resolving gate", () => {
    const state = stateOf({
      qualified: qualifiedTable({ locked: { "shot/SH01": { artifactId: "take/SH01/1", digest: "digest-take" } } }),
    });
    const locked = unavailableReason(resolveStudioSelector(state, "take/{shotId}/{n}@locked", { shotId: "SH01" }));
    expect(locked).toContain("@locked");
    expect(locked).toContain("no resolving gate");
    const approvedTake = unavailableReason(resolveStudioSelector(state, "take@approved", {}));
    expect(approvedTake).toContain("@approved");
    expect(approvedTake).toContain("no resolving gate");
  });

  test("a per-shot qualified selector whose placeholder is unbound names no unit, and says so", () => {
    const state = stateOf({ qualified: qualifiedTable({ approved: {} }) });
    const reason = unavailableReason(resolveStudioSelector(state, "shot-still/{shotId}@approved", {}));
    expect(reason).toContain("@approved");
    expect(reason).toContain("{shotId} is unbound");
  });
});

describe("studioDecisionBinding: the escalation of a shot (L22)", () => {
  const SH02: StudioSubject = { kind: "shot", shotId: "SH02" };

  function baseArtifacts(): StudioArtifactSnapshot[] {
    return [still("SH02", 1), take("SH02", 1), still("SH01", 1), take("SH01", 1)];
  }

  function bindingOf(state: StudioBindingState, shot: StudioSubject = SH02): WorkflowBinding {
    const result = studioDecisionBinding(state, "escalation", shot);
    if (!result.ok) throw new Error(`escalation binding unavailable: ${result.reasons.join("; ")}`);
    return result.binding;
  }

  const base = bindingOf(stateOf({ artifacts: baseArtifacts() }));

  test("the escalation binds the shot's contract, its stills and its takes, under the shot review record's policy digests", () => {
    const result = studioDecisionBinding(stateOf({ artifacts: baseArtifacts() }), "escalation", SH02);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.resolutions.map((resolution) => resolution.selector)).toEqual([
      "shot-contract/SH02",
      "shot-still/SH02/{n}",
      "take/SH02/{n}",
    ]);
    expect(result.binding.rubricDigest).toBe(SHOT_REVIEW.rubricDigest);
    expect(result.binding.configDigest).toBe(SHOT_REVIEW.configDigest);
  });

  test("the binding moves with the shot's contract", () => {
    const amended = stateOf({
      artifacts: baseArtifacts(),
      shots: { SH01: contract("SH01", 1), SH02: contract("SH02", 2) },
    });
    const moved = bindingOf(amended);
    expect(moved.inputDigest).not.toBe(base.inputDigest);
  });

  test("the binding moves with a new still of the shot", () => {
    const moved = bindingOf(stateOf({ artifacts: [...baseArtifacts(), still("SH02", 2)] }));
    expect(moved.inputDigest).not.toBe(base.inputDigest);
  });

  test("the binding moves with a new take of the shot", () => {
    const moved = bindingOf(stateOf({ artifacts: [...baseArtifacts(), take("SH02", 2)] }));
    expect(moved.inputDigest).not.toBe(base.inputDigest);
  });

  test("the binding does not move with another shot's new still or take", () => {
    const otherShot = bindingOf(stateOf({ artifacts: [...baseArtifacts(), still("SH01", 2), take("SH01", 2)] }));
    expect(otherShot).toEqual(base);
  });

  test("an escalation with no shot review record is refused, naming the missing record", () => {
    const result = studioDecisionBinding(stateOf({ artifacts: baseArtifacts(), policy: { ...BASE_POLICY, gates: [] } }), "escalation", SH02);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.join(";")).toContain("no policy record for produce shot review");
  });

  test("a stage with no decision node is refused", () => {
    const result = studioDecisionBinding(stateOf({ artifacts: baseArtifacts() }), "no-such-stage", SH02);
    expect(result.ok).toBe(false);
  });
});

describe("per-shot design and study bindings", () => {
  function designState(size: string, reason: string, secondSize = "wide", studyRevision = 1, studyDigest = studioDigest("study-one")): StudioBindingState {
    const first = { ...shot, design: { elements: [{ element: "camera", reason, params: { size } }] } };
    const second = { ...shot, id: "in02", design: { elements: [{ element: "camera", reason: "Frame the second shot.", params: { size: secondSize } }] } };
    const firstCompiled = compiledShotContract(first);
    const secondCompiled = compiledShotContract(second);
    if ("unavailable" in firstCompiled || "unavailable" in secondCompiled) throw new Error("fixture contract did not compile");
    const snapshot = (artifactId: string, type: StudioArtifactSnapshot["type"], content: StudioArtifactSnapshot["content"]): StudioArtifactSnapshot =>
      ({ artifactId, type, content, revision: 1, digest: studioDigest(content), inputDigest: null });
    return stateOf({
      shots: { in01: firstCompiled, in02: secondCompiled },
      artifacts: [
        snapshot("shot-contract/in01", "shot-contract", first),
        snapshot("shot-contract/in02", "shot-contract", second),
        snapshot("canon", "canon", { entries: [{ key: "prop:lantern" }] }),
        { artifactId: "board-study/in01", type: "board-study", revision: studyRevision, digest: studyDigest, content: null, inputDigest: null },
        { artifactId: "board-study/in02", type: "board-study", revision: 1, digest: studioDigest("study-two"), content: null, inputDigest: null },
      ],
    });
  }

  test("binds camera parameters, not the owner's reason or another shot's design", () => {
    const original = designState("close", "Keep the lantern in frame.");
    const reasonOnly = designState("close", "Hold the lantern in frame.");
    const otherShot = designState("close", "Keep the lantern in frame.", "close");
    const changed = designState("medium", "Keep the lantern in frame.");
    for (const reader of ["board-study", "shot-still", "take"]) {
      const selector = `shot-contract#design-for-${reader}(shot-contract/{shotId})`;
      const resolve = (state: StudioBindingState) => resolveStudioSelector(state, selector, { shotId: "in01" });
      expect(resolve(reasonOnly)).toEqual(resolve(original));
      expect(resolve(otherShot)).toEqual(resolve(original));
      expect(resolve(changed)).not.toEqual(resolve(original));
    }
    expect(studioArtifactInputDigest(reasonOnly, "board-study/in01")).toEqual(studioArtifactInputDigest(original, "board-study/in01"));
    expect(studioArtifactInputDigest(changed, "board-study/in01")).not.toEqual(studioArtifactInputDigest(original, "board-study/in01"));
  });

  test("still identity follows its study digest and revision, not another shot's study", () => {
    const original = designState("close", "Keep the lantern in frame.");
    const revised = designState("close", "Keep the lantern in frame.", "wide", 2);
    const replaced = designState("close", "Keep the lantern in frame.", "wide", 1, studioDigest("other-bytes"));
    const first = studioArtifactInputDigest(original, "shot-still/in01/1");
    expect(first.ok).toBe(true);
    expect(studioArtifactInputDigest(revised, "shot-still/in01/1")).not.toEqual(first);
    expect(studioArtifactInputDigest(replaced, "shot-still/in01/1")).not.toEqual(first);
    expect(studioArtifactInputDigest(revised, "shot-still/in02/1")).toEqual(studioArtifactInputDigest(original, "shot-still/in02/1"));
  });
});
