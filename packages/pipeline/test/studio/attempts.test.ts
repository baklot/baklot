import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import shotContract from "../../../../contracts/studio/documents/shot-contract/valid-sample-ep01-in01.json";
import type { ArtifactType } from "../../../core/src/studio/common.ts";
import type { StudioEscalationApplied } from "../../../core/src/studio/escalation-applied.ts";
import type { StudioPolicySnapshot } from "../../../core/src/studio/policy.ts";
import { validateProductionPlanV3, type ProductionPlanV3 } from "../../../core/src/production-plan-v3.ts";
import {
  shotUnit,
  studioDigest,
  type StudioArtifactSnapshot,
  type StudioAttempt,
  type StudioBindingState,
  type StudioCompiledShotContract,
  type StudioPlanResolution,
  type StudioQualifiedTable,
  type StudioQualifier,
  type StudioQualifiedEntry,
  type StudioRunValue,
} from "../../src/hosted/studio/contract.ts";
import { studioArtifactInputDigest } from "../../src/hosted/studio/graph.ts";
import { studioShotAttempts } from "../../src/hosted/studio/attempts.ts";
import type { StudioReviewState } from "../../src/hosted/studio/review.ts";
import { STUDIO_REVIEW_HEAD_FORMAT, STUDIO_REVIEW_VERSION_STATE_FORMAT, STUDIO_RUN_FORMAT } from "../../src/hosted/studio/kind.ts";
import type { Json } from "../../src/hosted/production-state.ts";

/** Phase C3 and C4 slice S2: attempt budgets per input context, proven on hand-built binding states. No storage. */

const FIXTURE = new URL("../../../../contracts/production-plan-v3/valid-feature-coverage.json", import.meta.url);
const CREATED = "2026-11-12T00:00:00.000Z";
const DIGEST = `sha256:${"0".repeat(64)}`;
const BINDING = { artifactDigest: DIGEST, inputDigest: DIGEST, rubricDigest: DIGEST, configDigest: DIGEST, controlDigest: DIGEST, implementationDigest: DIGEST };
/** The plan's generated shot is `s01`. The fixture's production prohibition is replaced so the plan states no generator ban. */
const RAW_PLAN = JSON.parse(readFileSync(FIXTURE, "utf8")) as { prohibitions: { kind: string; detail: string }[] };
RAW_PLAN.prohibitions = RAW_PLAN.prohibitions.map((item) => (item.kind === "generated_imagery" ? { ...item, kind: "text", detail: "No legible text in frame." } : item));
const planCheck = validateProductionPlanV3(RAW_PLAN);
if (!planCheck.valid || planCheck.plan === undefined) throw new Error(`plan fixture does not validate: ${JSON.stringify(planCheck.failures)}`);
const PLAN: ProductionPlanV3 = planCheck.plan;
const PLAN_RESOLUTION: StudioPlanResolution = { ok: true, digest: studioDigest(PLAN), plan: PLAN };

const CONSTRAINTS: Json = {
  schemaVersion: 1,
  timebase: { kind: "picture", aspect: "16:9", resolution: { width: 1920, height: 1080 }, fps: 24, envelope: { minFrames: 24, maxFrames: 240 } },
  prohibitions: [],
  rightsRequirements: [],
};
const CAST: Json = {
  schemaVersion: 1,
  members: [
    { id: "host", role: "character", name: "Host", visualIdentity: "a host in a red coat" },
    { id: "guest", role: "character", name: "Guest", visualIdentity: "a guest in grey" },
  ],
};
const CANON: Json = {
  schemaVersion: 1,
  scope: "production",
  entries: [
    { key: "look", domain: "style", body: { palette: "warm" } },
    { key: "hall", domain: "environment", body: { name: "the hall" } },
  ],
};
const SHOT_S01: Json = { ...shotContract, id: "s01", canonKeys: ["look", "hall"], performance: { source: { kind: "generated" }, characters: { kind: "present", ids: ["host"] }, audio: { mode: "native_joint", sceneIntent: "The host speaks.", dialogue: [] } } };
const POLICY: StudioPolicySnapshot = {
  schemaVersion: 1,
  productionId: "film",
  version: 1,
  createdAt: CREATED,
  createdBy: { kind: "system", component: "test" },
  memberships: [],
  gates: [],
  minimumScreeners: 1,
  reviewMode: "connected-agent",
  stillAttemptBudget: 3,
  qualitySampleMinimum: 10,
  maxEvaluationsPerArtifact: 3,
  animaticSound: { music: {}, effects: [], ambientBeds: [] },
};

function snapshot(artifactId: string, type: ArtifactType, content: Json | null, options: { digest?: string; inputDigest?: string | null } = {}): StudioArtifactSnapshot {
  return {
    artifactId,
    type,
    revision: 1,
    digest: options.digest ?? (content === null ? studioDigest({ artifactId }) : studioDigest(content)),
    content,
    inputDigest: options.inputDigest ?? null,
  };
}

/** The still and take inputs of shot s01: its contract, its cast, its canon references and the picture constraints. */
function standardArtifacts(options: { contract?: Json; canon?: Json; cast?: Json } = {}): StudioArtifactSnapshot[] {
  return [
    snapshot("constraints", "constraints", CONSTRAINTS),
    snapshot("cast", "cast", options.cast ?? CAST),
    snapshot("canon", "canon", options.canon ?? CANON),
    snapshot("shot-contract/s01", "shot-contract", options.contract ?? SHOT_S01),
  ];
}

/** The compiled contract of each shot, taken from its shot-contract artifact: the projection reads this map. */
function compiledContractsOf(artifacts: readonly StudioArtifactSnapshot[]): Map<string, StudioCompiledShotContract> {
  const contracts = new Map<string, StudioCompiledShotContract>();
  for (const item of artifacts) {
    if (item.type !== "shot-contract" || item.content === null) continue;
    const shotId = item.artifactId.replace("shot-contract/", "");
    contracts.set(shotId, { shotId, digest: item.digest, content: item.content });
  }
  return contracts;
}

function stateOf(options: { artifacts: StudioArtifactSnapshot[]; qualified?: StudioQualifiedTable; policy?: StudioPolicySnapshot }): StudioBindingState {
  return {
    productionId: "film",
    artifacts: new Map(options.artifacts.map((item) => [item.artifactId, item])),
    policy: options.policy ?? POLICY,
    release: null,
    plan: PLAN_RESOLUTION,
    shotContracts: compiledContractsOf(options.artifacts),
    ...(options.qualified === undefined ? {} : { qualified: options.qualified }),
  };
}

/** A qualified table holding one qualifier entry for shot s01. */
function qualifiedOf(qualifier: StudioQualifier, artifactId: string, digest: string): StudioQualifiedTable {
  const entry: StudioQualifiedEntry = { artifactId, digest };
  return new Map<StudioQualifier, ReadonlyMap<string, StudioQualifiedEntry>>([[qualifier, new Map([[shotUnit("s01").id, entry]])]]);
}

function digestOf(state: StudioBindingState, artifactId: string): string {
  const computed = studioArtifactInputDigest(state, artifactId);
  if (!computed.ok) throw new Error(`no input digest for ${artifactId}: ${computed.reasons.join("; ")}`);
  return computed.digest;
}

function attempt(kind: "still" | "take", inputDigest: string, outcome: StudioAttempt["outcome"], n = 1): StudioAttempt {
  return { unitId: shotUnit("s01").id, kind, n, mode: "generation", inputDigest, operationId: null, artifactId: null, outcome, at: CREATED };
}

function runOf(attempts: readonly StudioAttempt[]): StudioRunValue {
  return { format: STUDIO_RUN_FORMAT, run: {} as never, evidence: [], attempts: [...attempts] } as unknown as StudioRunValue;
}

const NO_REVIEW: StudioReviewState = { head: null, versions: [] };

/** A still round of one shot, with one reject on the still whose digest is given. */
function rejectReview(stillDigest: string, reason = "the hand is wrong", candidates?: Readonly<Record<string, string>>): StudioReviewState {
  const decision = { id: "decision-1", stage: "still", subject: { kind: "shot", shotId: "s01" }, version: 1, decision: "reject", reason, committedSequence: 1, digests: BINDING };
  const version = {
    schemaVersion: 1,
    productionId: "film",
    stage: "still",
    subject: { kind: "production" },
    version: 1,
    binding: BINDING,
    eligibleReviewersByRole: {},
    viewingDigests: [],
    workingDocumentsShown: [],
    policySnapshotVersion: 1,
    createdAt: CREATED,
    round: { items: [{ shotId: "s01", stillDigest, contractDigest: DIGEST, canonRefsDigest: DIGEST, binding: BINDING }] },
  };
  const state = { format: STUDIO_REVIEW_VERSION_STATE_FORMAT, version: 1, openedAtProductionRevision: 1, decisionIds: ["decision-1"], ...(candidates === undefined ? {} : { candidates }) };
  const head = { format: STUDIO_REVIEW_HEAD_FORMAT, productionId: "film", sequence: 2, nextVersion: 2, current: { "still|production": 1 } };
  return { head, versions: [{ version, state, decisions: [decision] }] } as unknown as StudioReviewState;
}

function modelApplication(route: StudioArtifactSnapshot, context: "still" | "take", afterAttempt: number, decisionId = "decision-model"): StudioEscalationApplied {
  return {
    schemaVersion: 1,
    format: "studio-escalation-applied-v1",
    decisionId,
    shotId: "s01",
    context,
    afterAttempt,
    outcome: { kind: "execute_substitution", substitution: "alternate_model", model: { provider: "fal", model: "alternate" } },
    routing: { artifactId: route.artifactId, revision: route.revision, digest: route.digest },
    appliedAt: CREATED,
  };
}

function combinedReviews(...reviews: StudioReviewState[]): StudioReviewState {
  return {
    head: reviews[0]?.head ?? null,
    versions: reviews.flatMap((review, index) => review.versions.map((record) => ({
      ...record,
      version: { ...record.version, version: index + 1 },
      state: { ...record.state, version: index + 1 },
      decisions: record.decisions.map((decision) => ({ ...decision, id: `decision-${index + 1}`, version: index + 1, committedSequence: index + 1 })),
    }))),
  };
}

describe("studioShotAttempts: the still context", () => {
  test("results and failures under the context count, not_submitted does not, and another context does not", () => {
    const state = stateOf({ artifacts: standardArtifacts() });
    const digest = digestOf(state, "shot-still/s01/1");
    const attempts = [attempt("still", digest, "result"), attempt("still", digest, "failed", 2), attempt("still", digest, "not_submitted", 3), attempt("still", "sha256:other", "result", 4)];
    const result = studioShotAttempts({ state, run: runOf(attempts), review: NO_REVIEW, policy: POLICY, shotId: "s01" });
    expect(result.still.inputDigest).toBe(digest);
    expect(result.still.attempts.length).toBe(2);
    expect(result.still.used).toBe(2);
    expect(result.still.budget).toBe(3);
    expect(result.still.exhausted).toBe(false);
  });

  test("a reject on a still of the context counts against the budget, in decision order", () => {
    const artifacts = [...standardArtifacts(), snapshot("shot-still/s01/1", "shot-still", null, { digest: "sha256:stillone", inputDigest: "" })];
    const state0 = stateOf({ artifacts });
    const digest = digestOf(state0, "shot-still/s01/1");
    const withInput = stateOf({ artifacts: [...standardArtifacts(), snapshot("shot-still/s01/1", "shot-still", null, { digest: "sha256:stillone", inputDigest: digest })] });
    const attempts = [attempt("still", digest, "result")];
    const result = studioShotAttempts({ state: withInput, run: runOf(attempts), review: rejectReview("sha256:stillone"), policy: POLICY, shotId: "s01" });
    expect(result.still.rejects.map((item) => item.reason)).toEqual(["the hand is wrong"]);
    expect(result.still.used).toBe(2);
  });

  test("a reject on a still made under another input digest is not counted in this context", () => {
    const artifacts = [...standardArtifacts(), snapshot("shot-still/s01/2", "shot-still", null, { digest: "sha256:stilltwo", inputDigest: "sha256:older" })];
    const state = stateOf({ artifacts });
    const digest = digestOf(state, "shot-still/s01/1");
    const older = { ...attempt("still", "sha256:older", "result", 2), artifactId: "shot-still/s01/2" };
    const result = studioShotAttempts({ state, run: runOf([attempt("still", digest, "result"), older]), review: rejectReview("sha256:stilltwo"), policy: POLICY, shotId: "s01" });
    expect(result.still.rejects).toEqual([]);
    expect(result.still.used).toBe(1);
  });

  test("a reject is attributed to the highest still of its digest that existed when its version opened", () => {
    const judgedDigest = "sha256:judgedstill";
    const artifacts = [...standardArtifacts(), snapshot("shot-still/s01/1", "shot-still", null, { digest: judgedDigest }), snapshot("shot-still/s01/2", "shot-still", null, { digest: judgedDigest })];
    const state = stateOf({ artifacts });
    const current = digestOf(state, "shot-still/s01/1");
    // Still 1 existed when the version opened (CREATED); still 2 was made after it, so the reject judged still 1, under the older context.
    const older = { ...attempt("still", "sha256:older", "result", 1), artifactId: "shot-still/s01/1", at: "2026-11-11T00:00:00.000Z" };
    const later = { ...attempt("still", current, "result", 2), artifactId: "shot-still/s01/2", at: "2026-11-13T00:00:00.000Z" };
    const result = studioShotAttempts({ state, run: runOf([older, later]), review: rejectReview(judgedDigest), policy: POLICY, shotId: "s01" });
    expect(result.still.rejects).toEqual([]);
    expect(result.still.used).toBe(1);
  });

  test("a reject is counted in the context of the still its version recorded, however late that still's attempt finished", () => {
    // Two stills with identical bytes under two input contexts. The round judged still 2 and opened while still 2's action ran, so
    // still 2's attempt finished after the version opened. Only the candidate the version recorded names the still it judged.
    const judgedDigest = "sha256:identicalbytes";
    const current = digestOf(stateOf({ artifacts: standardArtifacts() }), "shot-still/s01/1");
    const artifacts = [
      ...standardArtifacts(),
      snapshot("shot-still/s01/1", "shot-still", null, { digest: judgedDigest, inputDigest: "sha256:older" }),
      snapshot("shot-still/s01/2", "shot-still", null, { digest: judgedDigest, inputDigest: current }),
    ];
    const state = stateOf({ artifacts });
    const older = { ...attempt("still", "sha256:older", "result", 1), artifactId: "shot-still/s01/1", at: "2026-11-11T00:00:00.000Z" };
    const newer = { ...attempt("still", current, "result", 2), artifactId: "shot-still/s01/2", at: "2026-11-13T00:00:00.000Z" };
    const review = rejectReview(judgedDigest, "the hand is wrong", { s01: "shot-still/s01/2" });
    const result = studioShotAttempts({ state, run: runOf([older, newer]), review, policy: POLICY, shotId: "s01" });
    expect(result.still.inputDigest).toBe(current);
    expect(result.still.rejects).toHaveLength(1);
    expect(result.still.used).toBe(2);
  });

  test("a contract leaf, a referenced canon entry or a present cast member starts a new context", () => {
    const base = stateOf({ artifacts: standardArtifacts() });
    const digest = digestOf(base, "shot-still/s01/1");
    const attempts = runOf([attempt("still", digest, "failed"), attempt("still", digest, "failed", 2)]);
    const variants = [
      stateOf({ artifacts: standardArtifacts({ contract: { ...(SHOT_S01 as Record<string, Json>), prompt: "a changed leaf" } }) }),
      stateOf({ artifacts: standardArtifacts({ canon: { ...(CANON as Record<string, Json>), entries: [{ key: "look", domain: "style", body: { palette: "cold" } }, { key: "hall", domain: "environment", body: { name: "the hall" } }] } }) }),
      stateOf({ artifacts: standardArtifacts({ cast: { ...(CAST as Record<string, Json>), members: [{ id: "host", role: "character", name: "Host", visualIdentity: "a host in blue" }, { id: "guest", role: "character", name: "Guest", visualIdentity: "a guest in grey" }] } }) }),
    ];
    for (const variant of variants) {
      const result = studioShotAttempts({ state: variant, run: attempts, review: NO_REVIEW, policy: POLICY, shotId: "s01" });
      expect(result.still.inputDigest).not.toBe(digest);
      expect(result.still.used).toBe(0);
      expect(result.still.exhausted).toBe(false);
    }
  });

  test("the still budget is the policy's own field, and a policy without it is refused", () => {
    const state = stateOf({ artifacts: standardArtifacts() });
    const policy = { ...POLICY, stillAttemptBudget: undefined } as unknown as StudioPolicySnapshot;
    expect(() => studioShotAttempts({ state, run: runOf([]), review: NO_REVIEW, policy, shotId: "s01" })).toThrow("stillAttemptBudget");
  });

  test("an exhausted still context with no approved still raises an escalation; an approved one does not", () => {
    const base = stateOf({ artifacts: standardArtifacts() });
    const digest = digestOf(base, "shot-still/s01/1");
    const attempts = runOf([attempt("still", digest, "failed"), attempt("still", digest, "failed", 2), attempt("still", digest, "result", 3)]);
    const open = studioShotAttempts({ state: base, run: attempts, review: NO_REVIEW, policy: POLICY, shotId: "s01" });
    expect(open.still.exhausted).toBe(true);
    expect(open.escalation).toEqual({ required: true, stage: "still", version: null });

    const approved = stateOf({ artifacts: standardArtifacts(), qualified: qualifiedOf("approved", "shot-still/s01/3", "sha256:approved") });
    const closed = studioShotAttempts({ state: approved, run: attempts, review: NO_REVIEW, policy: POLICY, shotId: "s01" });
    expect(closed.still.exhausted).toBe(true);
    expect(closed.escalation.required).toBe(false);
  });
});

describe("studioShotAttempts: the take context", () => {
  test("a take has no input digest without an approved still, and the reason names the qualifier", () => {
    const state = stateOf({ artifacts: standardArtifacts() });
    const result = studioShotAttempts({ state, run: runOf([]), review: NO_REVIEW, policy: POLICY, shotId: "s01" });
    expect(result.take.inputDigest).toBeNull();
    expect(result.take.reasons.join(" ")).toContain("@approved");
    expect(result.take.exhausted).toBe(false);
  });

  test("the take budget is 2 per take context, and a newly approved still starts a fresh one", () => {
    const first = stateOf({ artifacts: standardArtifacts(), qualified: qualifiedOf("approved", "shot-still/s01/1", "sha256:first") });
    const takeDigest = digestOf(first, "take/s01/1");
    const failed = runOf([attempt("take", takeDigest, "failed"), attempt("take", takeDigest, "result", 2)]);
    const spent = studioShotAttempts({ state: first, run: failed, review: NO_REVIEW, policy: POLICY, shotId: "s01" });
    expect(spent.take.budget).toBe(2);
    expect(spent.take.used).toBe(2);
    expect(spent.take.exhausted).toBe(true);
    expect(spent.escalation).toEqual({ required: true, stage: "take", version: null });

    const second = stateOf({ artifacts: standardArtifacts(), qualified: qualifiedOf("approved", "shot-still/s01/2", "sha256:second") });
    const fresh = studioShotAttempts({ state: second, run: failed, review: NO_REVIEW, policy: POLICY, shotId: "s01" });
    expect(fresh.take.inputDigest).not.toBe(takeDigest);
    expect(fresh.take.used).toBe(0);
    expect(fresh.take.exhausted).toBe(false);
    expect(fresh.escalation.required).toBe(false);
  });
});

describe("applied model escalation boundaries", () => {
  test("a matching application opens a budget and counts the first retry at the same clock", () => {
    const route = snapshot("routing/shot/s01", "routing", null);
    const state = stateOf({ artifacts: [...standardArtifacts(), route] });
    const digest = digestOf(state, "shot-still/s01/1");
    const previous = [attempt("still", digest, "failed", 1), attempt("still", digest, "failed", 2), attempt("still", digest, "result", 3)];
    const marker = modelApplication(route, "still", 3);
    const before = studioShotAttempts({ state, run: runOf(previous), review: NO_REVIEW, policy: POLICY, shotId: "s01" });
    expect(before.still.used).toBe(3);
    expect(before.still.applied).toBeNull();
    expect(before.escalation.required).toBe(true);

    const applied = studioShotAttempts({ state, run: runOf(previous), review: NO_REVIEW, policy: POLICY, shotId: "s01", applied: [marker] });
    expect(applied.still.applied).toEqual({ decisionId: marker.decisionId, afterAttempt: 3 });
    expect(applied.still.used).toBe(0);
    expect(applied.still.budget).toBe(2);
    expect(applied.still.attempts).toEqual(previous);
    expect(applied.escalation.required).toBe(false);

    const retry = attempt("still", digest, "failed", 4);
    expect(retry.at).toBe(marker.appliedAt);
    const next = studioShotAttempts({ state, run: runOf([...previous, retry]), review: NO_REVIEW, policy: POLICY, shotId: "s01", applied: [marker] });
    expect(next.still.used).toBe(1);
    expect(next.still.attempts).toEqual([...previous, retry]);
    const secondRetry = attempt("still", digest, "failed", 5);
    const exhausted = studioShotAttempts({ state, run: runOf([...previous, retry, secondRetry]), review: NO_REVIEW, policy: POLICY, shotId: "s01", applied: [marker] });
    expect(exhausted.still.used).toBe(2);
    expect(exhausted.still.exhausted).toBe(true);
    expect(exhausted.escalation.required).toBe(true);
  });

  test("both route revision and digest must match; missing routing and other shots do not reset a budget", () => {
    const route = snapshot("routing/shot/s01", "routing", null);
    const state = stateOf({ artifacts: [...standardArtifacts(), route] });
    const digest = digestOf(state, "shot-still/s01/1");
    const run = runOf([attempt("still", digest, "failed", 1), attempt("still", digest, "failed", 2), attempt("still", digest, "failed", 3)]);
    const marker = modelApplication(route, "still", 3);
    const check = (current: StudioBindingState, applied: readonly StudioEscalationApplied[]) =>
      studioShotAttempts({ state: current, run, review: NO_REVIEW, policy: POLICY, shotId: "s01", applied });
    expect(check(state, [marker]).still.used).toBe(0);
    const changedRevision = stateOf({ artifacts: [...standardArtifacts(), { ...route, revision: 2 }] });
    const changedDigest = stateOf({ artifacts: [...standardArtifacts(), { ...route, digest: studioDigest("changed") }] });
    const noRoute = stateOf({ artifacts: standardArtifacts() });
    const noMarkerRoute = { ...marker, routing: undefined } as unknown as StudioEscalationApplied;
    for (const result of [check(changedRevision, [marker]), check(changedDigest, [marker]), check(noRoute, [marker]), check(state, [noMarkerRoute]), check(state, [{ ...marker, shotId: "s02" }])]) {
      expect(result.still.used).toBe(3);
      expect(result.still.applied).toBeNull();
      expect(result.escalation.required).toBe(true);
    }
  });

  test("prior rejected stills stay available for steering, and unknown judged numbers count conservatively", () => {
    const route = snapshot("routing/shot/s01", "routing", null);
    const digest = digestOf(stateOf({ artifacts: [...standardArtifacts(), route] }), "shot-still/s01/1");
    const oldStill = snapshot("shot-still/s01/1", "shot-still", null, { digest: studioDigest("old still"), inputDigest: digest });
    const newStill = snapshot("shot-still/s01/3", "shot-still", null, { digest: studioDigest("new still"), inputDigest: digest });
    const state = stateOf({ artifacts: [...standardArtifacts(), route, oldStill, newStill] });
    const previous = { ...attempt("still", digest, "result", 1), artifactId: oldStill.artifactId };
    const retry = { ...attempt("still", digest, "result", 3), artifactId: newStill.artifactId };
    const review = combinedReviews(
      rejectReview(oldStill.digest, "old candidate", { s01: oldStill.artifactId }),
      rejectReview(newStill.digest, "new candidate", { s01: newStill.artifactId }),
      rejectReview(studioDigest("unknown"), "unknown candidate", {}),
      rejectReview(oldStill.digest, "old ledger"),
    );
    const result = studioShotAttempts({ state, run: runOf([previous, retry]), review, policy: POLICY, shotId: "s01", applied: [modelApplication(route, "still", 1)] });
    expect(result.still.used).toBe(3);
    expect(result.still.rejects.map((reject) => reject.reason)).toEqual(["old candidate", "new candidate", "unknown candidate", "old ledger"]);
    expect(result.still.attempts).toEqual([previous, retry]);
  });

  test("take and still boundaries stay separate and a changed input context keeps its own attempts", () => {
    const route = snapshot("routing/shot/s01", "routing", null);
    const qualified = qualifiedOf("approved", "shot-still/s01/1", "sha256:approved");
    const state = stateOf({ artifacts: [...standardArtifacts(), route], qualified });
    const stillDigest = digestOf(state, "shot-still/s01/1");
    const takeDigest = digestOf(state, "take/s01/1");
    const run = runOf([attempt("still", stillDigest, "failed", 1), attempt("still", stillDigest, "failed", 2), attempt("still", stillDigest, "failed", 3), attempt("take", takeDigest, "failed", 1), attempt("take", takeDigest, "failed", 2)]);
    const marker = modelApplication(route, "take", 2);
    const result = studioShotAttempts({ state, run, review: NO_REVIEW, policy: POLICY, shotId: "s01", applied: [marker] });
    expect(result.still.used).toBe(3);
    expect(result.still.applied).toBeNull();
    expect(result.take.used).toBe(0);
    expect(result.take.applied?.decisionId).toBe(marker.decisionId);
    expect(result.escalation.required).toBe(false);
    const next = studioShotAttempts({ state, run: runOf([...run.attempts!, attempt("take", takeDigest, "failed", 3)]), review: NO_REVIEW, policy: POLICY, shotId: "s01", applied: [marker] });
    expect(next.take.used).toBe(1);

    const changed = stateOf({ artifacts: [...standardArtifacts(), route], qualified: qualifiedOf("approved", "shot-still/s01/2", "sha256:another") });
    const fresh = studioShotAttempts({ state: changed, run, review: NO_REVIEW, policy: POLICY, shotId: "s01", applied: [marker] });
    expect(fresh.take.inputDigest).not.toBe(takeDigest);
    expect(fresh.take.used).toBe(0);
  });

  test("only the application matching the current route survives multiple substitutions", () => {
    const firstRoute = snapshot("routing/shot/s01", "routing", null);
    const secondRoute = { ...firstRoute, revision: 2, digest: studioDigest("second route") };
    const state = stateOf({ artifacts: [...standardArtifacts(), secondRoute] });
    const digest = digestOf(state, "shot-still/s01/1");
    const run = runOf([attempt("still", digest, "failed", 1), attempt("still", digest, "failed", 2), attempt("still", digest, "failed", 3)]);
    const first = modelApplication(firstRoute, "still", 1, "decision-first");
    const second = modelApplication(secondRoute, "still", 2, "decision-second");
    const input = { state, run, review: NO_REVIEW, policy: POLICY, shotId: "s01" };
    const result = studioShotAttempts({ ...input, applied: [first, second] });
    expect(result.still.applied).toEqual({ decisionId: "decision-second", afterAttempt: 2 });
    expect(result.still.used).toBe(1);
    expect(() => studioShotAttempts({ ...input, applied: [second, { ...second, decisionId: "decision-duplicate" }] })).toThrow("multiple escalation applications");
  });
});
