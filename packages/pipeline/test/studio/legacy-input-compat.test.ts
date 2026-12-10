import { describe, expect, test } from "bun:test";
import { createSyntheticFactory } from "../../../core/test/synthetic-factory.ts";
import type { EngineGate } from "../../../core/src/studio/common.ts";
import { validateReviewDecision, validateReviewVersion } from "../../../core/src/studio/review.ts";
import { loadPipeline } from "../../src/load.ts";
import type { BacklotRunState } from "../../src/run.ts";
import { buildStudioBindingState } from "../../src/hosted/studio/binding-state.ts";
import { studioShotAttempts } from "../../src/hosted/studio/attempts.ts";
import { studioStepInputs } from "../../src/hosted/studio/admission.ts";
import { INTENT_UNIT, shotUnit, studioDigest, studioSubjectKey, type StudioArtifactSnapshot, type StudioAttempt, type StudioBindingState, type StudioQualifiedEntry, type StudioQualifiedTable, type StudioQualifier, type StudioRunValue } from "../../src/hosted/studio/contract.ts";
import { STUDIO_DEPENDENCY_GRAPH } from "../../src/hosted/studio/dependency-graph.ts";
import { studioBoardIndexSchema } from "../../src/hosted/studio/board-index-record.ts";
import { evaluateStudio } from "../../src/hosted/studio/evaluation.ts";
import { resolveStudioSelector, studioApprovedShotStudy, studioArtifactCurrency, studioArtifactInputDigest, studioGateBinding, studioRecordedDecisionBinding } from "../../src/hosted/studio/graph.ts";
import { STUDIO_REVIEW_HEAD_FORMAT, STUDIO_REVIEW_VERSION_STATE_FORMAT, STUDIO_RUN_FORMAT } from "../../src/hosted/studio/kind.ts";
import { studioLipSyncInputDigest } from "../../src/hosted/studio/production-lipsync-binding.ts";
import { studioHumanAuthority, type StudioReviewState } from "../../src/hosted/studio/review.ts";
import type { Json, Production } from "../../src/hosted/production-state.ts";
import type { WorkflowBinding, WorkflowEvidence } from "../../src/hosted/workflow-graph.ts";
import { F1_PRODUCTION_ID, confirmedProduceRelease, f1Artifacts, f1Policy, f1Release, mediaSnapshot } from "./fixtures/synthetic-production.ts";

// Main 05a5c55e05f876baa3f1c3931ac71d960ed3cf04, run with bun test's fixture-pack preload:
// f1Artifacts(), a shot-still/f1-s2/1, a take/f1-s2/1, and that still in @approved.
const LEGACY = {
  study: "sha256:1f118584bdb201b9dbc03a66c67c42b8ec2c7935d274e3133e5d1ebf20ff114d",
  still: "sha256:0225f5c411162ee138772aa07985abb29ddb66c0cf778d4da0f0cbc965794658",
  take: "sha256:5df032ce40eb22cb7c79e3f51073839243ffe0260119f85746b3b88fe3d2e539",
} as const;
// These gate bindings came from the same main snapshot and fixture, using studioGateBinding.
const LEGACY_STILL_HUMAN: WorkflowBinding = {
  artifactDigest: "sha256:5563b76c381ddc86d39b9cacfc2fee926fd68f12cca8fad986b1d8d59b95886f",
  inputDigest: "sha256:b9bff8e1cc2c020d440f99fcbeef85e05371e872e3d9861630b9bbd9c0510231",
  rubricDigest: `sha256:${"1".repeat(64)}`,
  configDigest: `sha256:${"2".repeat(64)}`,
  controlDigest: "sha256:b08fc46f9ca5435ab5d083ac4df81e745d48177c4fe5bb46a27cc011ed9e6469",
  implementationDigest: "sha256:3619a9c9f293ae3ab7581e81bb30180c2c6a89e751c5f4f311eed89c88d39a77",
};
const LEGACY_STILL_INSTRUMENT: WorkflowBinding = {
  ...LEGACY_STILL_HUMAN,
  controlDigest: "sha256:06c6d6cd9e051b36d9468f0554d56ab50f50895b09367d05e866693ae8c5e206",
  implementationDigest: "sha256:b6390993196a1568d9b6a247c2df398e879fa4effebdacc0d019e310ac14711b",
};
const LEGACY_TAKE_TECHNICAL: WorkflowBinding = {
  artifactDigest: "sha256:bfc217864b6cfefe35d26936ae783bd919956ff64cfe3f64df94916b7b22b2a3",
  inputDigest: "sha256:6f47e72205d87edea38a367e00a3769250a3468df9dcf07f6bab848645e31507",
  rubricDigest: `sha256:${"6".repeat(64)}`,
  configDigest: `sha256:${"7".repeat(64)}`,
  controlDigest: "sha256:ea04f7555814cd9ec336ec5d4266fb309610d616e40c0042bcc4b633185d2fcb",
  implementationDigest: "sha256:f2f6999dd05c9746b9bbd493f37bc84284d393a302b4dfbde0a70a066169c17e",
};
const LEGACY_TAKE_REVIEW: WorkflowBinding = {
  artifactDigest: "sha256:fab877bead73e318b4ccecaf738dc0b7376b25d379d9d5e7f35007859f635f0a",
  inputDigest: "sha256:7dd15b39dd4db3e25f9ed551be997115b79b2099c1b3e3cf25abf6e821461b81",
  rubricDigest: `sha256:${"6".repeat(64)}`,
  configDigest: `sha256:${"7".repeat(64)}`,
  controlDigest: "sha256:f6dae68fefe858ef1af5f65b1f73d1d8b030b97d5313bb0094b333ca14a66a9a",
  implementationDigest: "sha256:870390174bef1d59962498ffb867b190cc19b1abedadf74e88d0e0548ca2d09e",
};
const AT = "2026-11-12T00:00:00.000Z";
const SHOT = "f1-s2";
const STILL = `shot-still/${SHOT}/1`;
const TAKE = `take/${SHOT}/1`;
const STUDY = `board-study/${SHOT}`;
const POLICY = f1Policy();
const RELEASE = confirmedProduceRelease(f1Release());
const still = { ...mediaSnapshot(STILL, "shot-still"), inputDigest: LEGACY.still };
const take = { ...mediaSnapshot(TAKE, "take"), inputDigest: LEGACY.take };
const entry = (artifact: StudioArtifactSnapshot): StudioQualifiedEntry => ({ artifactId: artifact.artifactId, digest: artifact.digest });

function qualified(): StudioQualifiedTable {
  return new Map<StudioQualifier, ReadonlyMap<string, StudioQualifiedEntry>>([
    ["approved", new Map([[`shot/${SHOT}`, entry(still)]])],
    ["accepted", new Map([[`shot/${SHOT}`, entry(take)]])],
    ["locked", new Map()],
  ]);
}

function artifacts(): StudioArtifactSnapshot[] {
  return [...f1Artifacts().map((item) => item.artifactId === STUDY ? { ...item, inputDigest: LEGACY.study } : item), still, take];
}

function stateOf(items = artifacts(), table: StudioQualifiedTable = qualified()): StudioBindingState {
  return { ...buildStudioBindingState({ productionId: F1_PRODUCTION_ID, artifacts: items, policy: POLICY, release: RELEASE.release }), qualified: table };
}

function inputDigest(state: StudioBindingState, id: string): string {
  const result = studioArtifactInputDigest(state, id);
  if (!result.ok) throw new Error(result.reasons.join("; "));
  return result.digest;
}

function withDesign(items: StudioArtifactSnapshot[]): StudioArtifactSnapshot[] {
  return items.map((item) => {
    if (item.artifactId !== `shot-contract/${SHOT}`) return item;
    const content = { ...(item.content as Record<string, Json>), design: { elements: [{ element: "camera", reason: "Keep the host in frame.", params: { size: "close" } }] } };
    return { ...item, content, digest: studioDigest(content) };
  });
}

function attempt(kind: "still" | "take", input: string, outcome: StudioAttempt["outcome"], n: number, artifactId: string | null = null): StudioAttempt {
  return { unitId: `shot/${SHOT}`, kind, n, mode: "generation", inputDigest: input, operationId: null, artifactId, outcome, at: AT };
}

function runOf(attempts: StudioAttempt[]): StudioRunValue {
  return { format: STUDIO_RUN_FORMAT, run: {} as never, evidence: [], attempts } as StudioRunValue;
}

function rejectedStill(): StudioReviewState {
  const decision = { id: "decision-1", stage: "still", subject: { kind: "shot", shotId: SHOT }, version: 1, decision: "reject", reason: "The hand is wrong", committedSequence: 1, digests: {} };
  return {
    head: { format: STUDIO_REVIEW_HEAD_FORMAT, productionId: F1_PRODUCTION_ID, sequence: 2, nextVersion: 2, current: {} },
    versions: [{
      version: { version: 1, createdAt: AT, round: { items: [{ shotId: SHOT, stillDigest: still.digest }] } },
      state: { format: STUDIO_REVIEW_VERSION_STATE_FORMAT, version: 1, candidates: { [SHOT]: STILL } },
      decisions: [decision],
    }],
  } as unknown as StudioReviewState;
}

const NO_REVIEW: StudioReviewState = { head: null, versions: [] };

function attempts(state: StudioBindingState, ledger: StudioAttempt[], review: StudioReviewState = NO_REVIEW) {
  return studioShotAttempts({ state, run: runOf(ledger), review, policy: POLICY, shotId: SHOT });
}

describe("main-written media bindings after the design upgrade", () => {
  for (const [label, id] of [["study", STUDY], ["still", STILL], ["take", TAKE]] as const) {
    test(`an unchanged legacy ${label} is current while recomputed remains the v2 digest`, () => {
      const state = stateOf();
      const currency = studioArtifactCurrency(state, id);
      expect(currency.current).toBe(true);
      expect(currency.reasons).toEqual([]);
      expect(currency.recomputed).toBe(inputDigest(state, id));
      expect(currency.recomputed).not.toBe(currency.recorded);
    });
  }

  test("a design change invalidates each legacy artifact", () => {
    const state = stateOf(withDesign(artifacts()));
    for (const id of [STUDY, STILL, TAKE]) expect(studioArtifactCurrency(state, id).current).toBe(false);
  });

  test("a legacy still ignores a study revision while a new still tracks it", () => {
    const old = stateOf();
    const newDigest = inputDigest(old, STILL);
    const current = stateOf(artifacts().map((item) => item.artifactId === STILL ? { ...item, inputDigest: newDigest } : item));
    const revised = (state: StudioBindingState): StudioBindingState => ({
      ...state,
      artifacts: new Map([...state.artifacts].map(([id, item]) => [id, id === STUDY ? { ...item, revision: item.revision + 1 } : item])),
    });
    expect(studioArtifactCurrency(current, STILL).current).toBe(true);
    expect(studioArtifactCurrency(revised(current), STILL).current).toBe(false);
    expect(studioArtifactCurrency(revised(old), STILL).current).toBe(true);
  });

  test("the compatibility selector list still names declared graph inputs", () => {
    const added = {
      "board-study": ["shot-contract#design-for-board-study(shot-contract/{shotId})"],
      "shot-still": ["board-study/{shotId}", "board-study#revision(board-study/{shotId})", "shot-contract#design-for-shot-still(shot-contract/{shotId})"],
      take: ["shot-contract#design-for-take(shot-contract/{shotId})"],
    };
    for (const type of ["board-study", "shot-still", "take"] as const) {
      const inputs: readonly string[] = STUDIO_DEPENDENCY_GRAPH().artifactTypes[type]!.inputs.map((item) => item.selector);
      for (const selector of added[type]) expect(inputs).toContain(selector);
    }
  });

  test("a legacy lip-sync take remains current only while its joined inputs remain current", () => {
    const source = take;
    const voice = mediaSnapshot("voice-take/line1/1", "voice-take");
    const joined = [source, voice].map(({ artifactId, revision, digest }) => ({ artifactId, revision, digest }));
    const lip = { ...mediaSnapshot(`take/${SHOT}/2`, "take"), joined, inputDigest: studioLipSyncInputDigest(LEGACY.take, joined) };
    const state = stateOf([...artifacts(), voice, lip]);
    expect(studioArtifactCurrency(state, lip.artifactId).current).toBe(true);
    const newerVoice = stateOf([...artifacts(), voice, lip, mediaSnapshot("voice-take/line1/2", "voice-take")]);
    expect(studioArtifactCurrency(newerVoice, lip.artifactId)).toMatchObject({ current: false, reasons: ["a newer voice take of this line exists"] });
  });

  test("legacy digests are read-only compatibility and cannot admit a new take", () => {
    const state = stateOf();
    const startFrame = { artifactId: STILL, digest: still.digest, revision: still.revision };
    const payload = {
      format: "studio-generate-action-v1", unitId: `shot/${SHOT}`, shotId: SHOT, artifact: "take", mode: "generation",
      operationClass: "shot-video", attempt: 1, logicalStepId: "step-1", expectedOrdinal: 1,
      planRevision: 1, planDigest: "fixture", inputDigest: LEGACY.take, contextDigest: LEGACY.take, startFrame,
    } as const;
    const context = { state, run: runOf([]), review: NO_REVIEW };
    expect(() => studioStepInputs(context, payload)).toThrow("the input of this action moved after it was queued");
    const current = inputDigest(state, TAKE);
    expect(studioStepInputs(context, { ...payload, inputDigest: current, contextDigest: current })).toEqual({ startFrame, steering: [] });
  });

  test("a missing or ambiguous graph input never receives legacy currency", () => {
    const missing = stateOf(artifacts().filter((item) => item.artifactId !== `shot-contract/${SHOT}`));
    expect(studioArtifactCurrency(missing, STILL).current).toBe(false);
    const passage = { ...mediaSnapshot("passage/ambiguous-one", "passage"), content: { construction: "stitched", segments: [SHOT] } };
    const other = { ...passage, artifactId: "passage/ambiguous-two" };
    const ambiguous = stateOf([...artifacts(), passage, other]);
    expect(studioArtifactCurrency(ambiguous, STILL)).toMatchObject({ current: false });
    expect(attempts(ambiguous, [attempt("still", LEGACY.still, "failed", 1)]).still.inputDigest).toBeNull();
  });
});

describe("main-written attempts remain charged after upgrade", () => {
  test("legacy and v2 still attempts and a rejection all count against the same limit", () => {
    const state = stateOf();
    const current = inputDigest(state, STILL);
    const ledger = [attempt("still", LEGACY.still, "result", 1, STILL), attempt("still", current, "failed", 2), attempt("still", LEGACY.still, "not_submitted", 3)];
    const result = attempts(state, ledger, rejectedStill());
    expect(result.still.inputDigest).toBe(current);
    expect(result.still.attempts.map((item) => item.n)).toEqual([1, 2]);
    expect(result.still.rejects.map((item) => item.reason)).toEqual(["The hand is wrong"]);
    expect(result.still.used).toBe(3);
    expect(result.still.exhausted).toBe(true);
  });

  test("legacy and v2 take attempts share their limit", () => {
    const state = stateOf();
    const current = inputDigest(state, TAKE);
    const result = attempts(state, [attempt("take", LEGACY.take, "result", 1), attempt("take", current, "failed", 2), attempt("take", LEGACY.take, "not_submitted", 3)]);
    expect(result.take.inputDigest).toBe(current);
    expect(result.take.attempts.map((item) => item.n)).toEqual([1, 2]);
    expect(result.take.used).toBe(2);
    expect(result.take.exhausted).toBe(true);
  });

  test("a new study revision resets v2 attempts but not the equivalent legacy attempts", () => {
    const before = stateOf();
    const ledger = [attempt("still", LEGACY.still, "failed", 1), attempt("still", inputDigest(before, STILL), "failed", 2)];
    const after = stateOf(artifacts().map((item) => item.artifactId === STUDY ? { ...item, revision: item.revision + 1 } : item));
    expect(attempts(after, ledger).still.attempts.map((item) => item.n)).toEqual([1]);
    expect(attempts(after, ledger).still.used).toBe(1);
  });

  test("a newly approved still does not inherit the old take budget", () => {
    const replacement = mediaSnapshot(`shot-still/${SHOT}/2`, "shot-still");
    const table = new Map(qualified());
    table.set("approved", new Map([[`shot/${SHOT}`, entry(replacement)]]));
    const state = stateOf([...artifacts(), replacement], table);
    const result = attempts(state, [attempt("take", LEGACY.take, "failed", 1), attempt("take", LEGACY.take, "failed", 2)]);
    expect(result.take.used).toBe(0);
    expect(result.take.exhausted).toBe(false);
  });

  test("legacy rejects without a recorded candidate are matched through the attempt ledger", () => {
    const review = rejectedStill();
    const record = review.versions[0]!;
    const { candidates: _candidates, ...versionState } = record.state;
    const legacyReview = { ...review, versions: [{ ...record, state: versionState }] };
    const result = attempts(stateOf(), [attempt("still", LEGACY.still, "result", 1, STILL)], legacyReview);
    expect(result.still.rejects.map((item) => item.reason)).toEqual(["The hand is wrong"]);
    expect(result.still.used).toBe(2);
  });

  test("a new design starts new still and take budgets and does not inherit old rejects", () => {
    const state = stateOf(withDesign(artifacts()));
    const result = attempts(state, [attempt("still", LEGACY.still, "result", 1, STILL), attempt("take", LEGACY.take, "failed", 1)], rejectedStill());
    expect(result.still.used).toBe(0);
    expect(result.still.rejects).toEqual([]);
    expect(result.take.used).toBe(0);
  });
});

function withReapprovedBoard(state: StudioBindingState): StudioBindingState {
  const study = state.artifacts.get(STUDY);
  const board = state.artifacts.get("board");
  if (study === undefined || board === undefined) throw new Error("board fixture is incomplete");
  const boardIndex = studioBoardIndexSchema.parse({
    format: "studio-board-index-v1",
    entries: [{ shotId: SHOT, textOnly: false, study: { artifactId: STUDY, revision: study.revision, digest: study.digest } }],
    retiredStudies: [],
  });
  const current = stateOf([...state.artifacts.values()].map((item) => item.artifactId === "board" ? {
    ...board, revision: board.revision + 1, digest: studioDigest(boardIndex), inputDigest: inputDigest(state, "board"), boardIndex,
  } : item));
  const subject = { kind: "production" } as const;
  const binding = studioRecordedDecisionBinding(current, "board", subject);
  if (!binding.ok) throw new Error(binding.reasons.join("; "));
  const actor = { kind: "person", accountId: "reviewer-1" } as const;
  const version = validateReviewVersion({
    schemaVersion: 1, productionId: F1_PRODUCTION_ID, stage: "board", subject, version: 1, binding: binding.binding,
    eligibleReviewersByRole: { approver: [actor] }, viewingDigests: [], workingDocumentsShown: [], policySnapshotVersion: 1, createdAt: AT,
  });
  const decision = validateReviewDecision({
    schemaVersion: 1, id: "board-approval", version: 1, digests: binding.binding, actor, createdAt: AT, committedSequence: 2,
    subject, stage: "board", policySnapshotVersion: 1, eligibilityAtDecision: { role: "approver", scope: "production", grantedAt: AT },
    credentialId: "fixture-credential", challengeId: "challenge-1", decision: "approve",
  });
  if (!version.valid || !decision.valid) throw new Error("invalid board review fixture");
  const review: StudioReviewState = {
    head: { format: STUDIO_REVIEW_HEAD_FORMAT, productionId: F1_PRODUCTION_ID, sequence: 2, nextVersion: 2, current: { [studioSubjectKey("board", subject)]: 1 } },
    versions: [{ version: version.value, state: { format: STUDIO_REVIEW_VERSION_STATE_FORMAT, version: 1, openedAtProductionRevision: 1, decisionIds: ["board-approval"] }, decisions: [decision.value] }],
  };
  const instrument = studioGateBinding(current, INTENT_UNIT, "greenlight", "instrument");
  if (!instrument.ok) throw new Error(instrument.reasons.join("; "));
  const factory = createSyntheticFactory();
  const loaded = loadPipeline(factory.path);
  factory.cleanup();
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.problems));
  const run = { schemaVersion: 1, id: "board-run", pipelineId: loaded.spec.id, status: "active", activeStationIndex: 0, stations: [
    { slug: "intent", status: "active", lockedAt: null, units: [{ id: INTENT_UNIT.id, outputs: [], requiredGates: ["greenlight"], beats: [], gates: { greenlight: { status: "pass", detail: "fixture" } } }] },
    { slug: "produce", status: "pending", lockedAt: null, units: [] },
    { slug: "deliver", status: "pending", lockedAt: null, units: [] },
  ], createdAt: AT, updatedAt: AT } as BacklotRunState;
  const policyWithOwner = { ...POLICY, memberships: [...POLICY.memberships, { ...POLICY.memberships[0]!, role: "owner" as const }] };
  const human = studioHumanAuthority(review, policyWithOwner, { id: F1_PRODUCTION_ID, revision: 1 } as Production, "fixture-account");
  const evidence: WorkflowEvidence = { station: "intent", unitId: INTENT_UNIT.id, gate: "greenlight", binding: instrument.binding, evidenceId: "board-instrument", instrumentAvailable: true, result: "pass", authority: "instrument", recordedAt: AT };
  const evaluation = evaluateStudio({ state: current, run: { format: STUDIO_RUN_FORMAT, run, evidence: [evidence] }, human, policy: POLICY, pipeline: loaded.spec, productionId: F1_PRODUCTION_ID, confirmed: RELEASE.confirmed });
  expect(studioArtifactCurrency(current, "board")).toMatchObject({ current: true, reasons: [] });
  const greenlight = evaluation.graph.stations.flatMap((station) => station.units).find((unit) => unit.id === INTENT_UNIT.id)?.gates.find((gate) => gate.id === "greenlight");
  expect(greenlight).toMatchObject({ status: "passed" });
  expect(studioApprovedShotStudy({ state: current, review, evaluation }, SHOT)).toEqual({
    ok: true, study: { artifactId: STUDY, revision: study.revision, digest: study.digest },
  });
  return current;
}

// Exercise the real evaluator, not only a hand-populated qualified table.
function evaluateLegacyShot(state: StudioBindingState) {
  const factory = createSyntheticFactory();
  const loaded = loadPipeline(factory.path);
  factory.cleanup();
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.problems));
  const pipeline = loaded.spec;
  const graphBinding = (gate: EngineGate, authority?: "instrument" | "agent"): WorkflowBinding => {
    const bound = studioGateBinding(state, shotUnit(SHOT), gate, authority);
    if (!bound.ok) throw new Error(bound.reasons.join("; "));
    return bound.binding;
  };
  const evidence = (gate: EngineGate, authority: "instrument" | "agent"): WorkflowEvidence => ({
    station: "produce", unitId: `shot/${SHOT}`, gate, binding: graphBinding(gate, authority),
    evidenceId: `${gate}-${authority}`, instrumentAvailable: true, result: "pass", authority, recordedAt: AT,
  });
  const binding = graphBinding("still");
  const review = { station: "produce", unitId: `shot/${SHOT}`, gate: "still", binding: { stageId: "still", artifactDigest: binding.artifactDigest, inputDigest: binding.inputDigest, rubricDigest: binding.rubricDigest, configDigest: binding.configDigest, eligibleReviewers: ["reviewer-1"], ownerId: "f1-owner", policyVersion: "1" }, productionId: F1_PRODUCTION_ID, productionRevision: 1, reviewVersion: "1", currentReviewVersion: "1" } as const;
  const approval: WorkflowEvidence = { station: "produce", unitId: `shot/${SHOT}`, gate: "still", binding, evidenceId: "human-approval", instrumentAvailable: true, result: "pass", authority: "human", reviewerId: "reviewer-1", policyVersion: "1", productionId: F1_PRODUCTION_ID, productionRevision: 1, reviewVersion: "1", recordedAt: AT };
  const unit = { id: `shot/${SHOT}`, outputs: [], requiredGates: ["still", "technical", "review"], beats: [], gates: { still: { status: "pass", detail: "fixture" }, technical: { status: "pass", detail: "fixture" }, review: { status: "pass", detail: "fixture" } } };
  const run = { schemaVersion: 1, id: "legacy-run", pipelineId: pipeline.id, status: "active", activeStationIndex: 0, stations: [{ slug: "intent", status: "active", lockedAt: null, units: [] }, { slug: "produce", status: "pending", lockedAt: null, units: [unit] }, { slug: "deliver", status: "pending", lockedAt: null, units: [] }], createdAt: AT, updatedAt: AT } as BacklotRunState;
  const result = evaluateStudio({ state, run: { format: STUDIO_RUN_FORMAT, run, evidence: [] }, human: { humanAuthority: { production: { id: F1_PRODUCTION_ID, revision: 1, ownerId: "f1-owner" }, reviews: [review] }, evidence: [approval, evidence("still", "instrument"), evidence("technical", "instrument"), evidence("review", "agent")] }, policy: POLICY, pipeline, productionId: F1_PRODUCTION_ID, confirmed: RELEASE.confirmed });
  return { result, graphBinding };
}

test("unchanged main-written still and take remain approved and accepted", () => {
  const state = stateOf();
  const { result, graphBinding } = evaluateLegacyShot(state);
  expect(graphBinding("still")).toEqual(LEGACY_STILL_HUMAN);
  expect(graphBinding("still", "instrument")).toEqual(LEGACY_STILL_INSTRUMENT);
  expect(graphBinding("technical", "instrument")).toEqual(LEGACY_TAKE_TECHNICAL);
  expect(graphBinding("review", "agent")).toEqual(LEGACY_TAKE_REVIEW);
  expect(result.qualified.get("approved")?.get(`shot/${SHOT}`)).toEqual(entry(still));
  expect(result.qualified.get("accepted")?.get(`shot/${SHOT}`)).toEqual(entry(take));
  const live = { ...state, qualified: result.qualified };
  expect(resolveStudioSelector(live, "shot-still/{shotId}@approved", { shotId: SHOT })).toMatchObject({ entries: [{ id: STILL, digest: still.digest }] });
  expect(resolveStudioSelector(live, "take/{shotId}@accepted", { shotId: SHOT })).toMatchObject({ entries: [{ id: TAKE, digest: take.digest }] });
});

for (const bytes of ["same", "different"] as const) {
  test(`a post-upgrade sketch with ${bytes} bytes withdraws the legacy still and take`, () => {
    const before = stateOf();
    const currentStudyInput = inputDigest(before, STUDY);
    expect(currentStudyInput).not.toBe(LEGACY.study);
    const after = withReapprovedBoard(stateOf(artifacts().map((item) => item.artifactId === STUDY ? {
      ...item,
      revision: item.revision + 1,
      digest: bytes === "same" ? item.digest : `sha256:${"e".repeat(64)}`,
      inputDigest: currentStudyInput,
    } : item)));
    expect(studioArtifactCurrency(after, STUDY)).toMatchObject({ current: true, reasons: [] });
    expect(attempts(after, [attempt("still", LEGACY.still, "result", 1, STILL)]).still.used).toBe(1);
    const currentStillInput = inputDigest(after, STILL);
    const newStillState = stateOf([...after.artifacts.values()].map((item) => item.artifactId === STILL ? { ...item, inputDigest: currentStillInput } : item));
    expect(studioArtifactCurrency(newStillState, STILL)).toMatchObject({ current: true, reasons: [] });

    // A main-written sketch with the same revision and bytes leaves the rebound still gate passed.
    const legacySketchState = stateOf([...after.artifacts.values()].map((item) => item.artifactId === STUDY ? { ...item, inputDigest: LEGACY.study } : item));
    const control = evaluateLegacyShot(legacySketchState).result;
    const controlStillGate = control.graph.stations.flatMap((station) => station.units).find((unit) => unit.id === `shot/${SHOT}`)?.gates.find((gate) => gate.id === "still");
    expect(controlStillGate?.status).toBe("passed");
    expect(control.qualified.get("approved")?.get(`shot/${SHOT}`)).toEqual(entry(still));

    // Rebind the gate evidence to the replacement state so only candidate currency can withdraw the approval.
    const { result } = evaluateLegacyShot(after);
    expect(result.candidates[`shot/${SHOT}`]?.still).toMatchObject({
      ok: true, artifactId: STILL, current: false, reasons: ["recorded input digest differs from the current inputs"],
    });
    expect(result.qualified.get("approved")?.get(`shot/${SHOT}`)).toEqual({
      unavailable: `@approved for shot/${SHOT}: candidate_stale: ${STILL}`,
    });
    const live = { ...after, qualified: result.qualified };
    expect(resolveStudioSelector(live, "shot-still/{shotId}@approved", { shotId: SHOT })).toMatchObject({ unavailable: expect.stringContaining("candidate_stale") });
    expect(resolveStudioSelector(live, "take/{shotId}@accepted", { shotId: SHOT })).toMatchObject({ unavailable: expect.any(String) });
  });
}

test("an unidentifiable current sketch cannot grant legacy still currency", () => {
  for (const inputDigest of [null, `sha256:${"f".repeat(64)}`]) {
    const state = stateOf(artifacts().map((item) => item.artifactId === STUDY ? { ...item, inputDigest } : item));
    expect(studioArtifactCurrency(state, STILL)).toMatchObject({ current: false });
  }
  const missing = stateOf(artifacts().filter((item) => item.artifactId !== STUDY));
  expect(studioArtifactCurrency(missing, STILL)).toMatchObject({ current: false });
  const wrongType = stateOf(artifacts().map((item) => item.artifactId === STUDY ? { ...item, type: "shot-still" as const } : item));
  expect(studioArtifactCurrency(wrongType, STILL)).toMatchObject({ current: false });
});
