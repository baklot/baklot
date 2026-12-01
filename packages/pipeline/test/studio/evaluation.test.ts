import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import type { EngineGate } from "../../../core/src/studio/common.ts";
import { validateStudioPolicySnapshot, type StudioPolicySnapshot } from "../../../core/src/studio/policy.ts";
import { buildStudioBindingState } from "../../src/hosted/studio/binding-state.ts";
import {
  UNIT_KIND_STATION,
  studioDigest,
  studioUnitOf,
  type StudioArtifactSnapshot,
  type StudioBindingState,
  type StudioQualifiedEntry,
  type StudioQualifiedTable,
  type StudioRunValue,
  type StudioQualifier,
  type StudioUnitRef,
} from "../../src/hosted/studio/contract.ts";
import { STUDIO_RUN_FORMAT } from "../../src/hosted/studio/kind.ts";
import { evaluateStudio, studioCandidate, studioUnitPolicies, type StudioEvaluation } from "../../src/hosted/studio/evaluation.ts";
import { studioArtifactInputDigest, studioDecisionBinding, studioGateBinding } from "../../src/hosted/studio/graph.ts";
import type { StudioHumanAuthority } from "../../src/hosted/studio/review.ts";
import type { Json } from "../../src/hosted/production-state.ts";
import { loadPipeline } from "../../src/load.ts";
import type { BacklotRunState, RunGateStatus } from "../../src/run.ts";
import type { WorkflowBinding, WorkflowEvidence, WorkflowGraphView, WorkflowHumanReview } from "../../src/hosted/workflow-graph.ts";
import { F1_PRODUCTION_ID, confirmedProduceRelease, f1Artifacts, f1Policy, f1Release, mediaSnapshot } from "./fixtures/synthetic-production.ts";
import { declareArtifact, selectorsDeclaring } from "./parity/oracle.ts";
import { ORACLE_COMPILE_MAP, ORACLE_GRAPH } from "./parity/harness.ts";

/**
 * Phase C3 and C4 slice S3: the evaluation and the qualifiers, proven on fixture F1 with hand-built revisions, recorded
 * input digests, run gate statuses, human reviews and instrument evidence. No storage, no vendor call.
 */

const F1 = F1_PRODUCTION_ID;
const OWNER = "f1-owner";
const REVIEWER = "reviewer-1";
const AT = "2026-11-12T00:00:00.000Z";
const SHOTS = ["f1-s1", "f1-s2", "f1-s3"] as const;
const INTENT_GATES = ["plan", "board", "greenlight", "animatic", "screening"] as const;
const STILL = "shot-still/f1-s2/1";

const loaded = loadPipeline(resolve(import.meta.dir, "../../../../factories/film"));
if (!loaded.ok) throw new Error(JSON.stringify(loaded.problems));
const pipeline = loaded.spec;

/** F1's policy with the audio, cut and assembly gate records the produce and deliver units need. */
const POLICY: StudioPolicySnapshot = (() => {
  const base = f1Policy();
  const record = (unitKind: "audio" | "cut", gate: EngineGate, authorities: string[], extra: Record<string, unknown> = {}) => ({
    station: "produce",
    unitKind,
    gate,
    authorities,
    instruments: [{ id: `${gate}_checks`, marking: "required" }],
    rubricDigest: studioDigest({ rubric: `${unitKind}-${gate}` }),
    configDigest: studioDigest({ config: `${unitKind}-${gate}` }),
    ...extra,
  });
  const gates = [
    ...base.gates,
    record("audio", "technical", ["instrument"]),
    record("audio", "review", ["agent"]),
    record("cut", "cut_lock", ["instrument", "human"], { humanStage: "cut", minimumHumanApprovals: 1 }),
    record("cut", "assembly", ["instrument"]),
  ];
  const parsed = validateStudioPolicySnapshot({ ...base, gates });
  if (!parsed.valid) throw new Error(`policy does not validate: ${JSON.stringify(parsed.failures)}`);
  return parsed.value;
})();

const DOCUMENTS = f1Artifacts();
/** The F1 documents without a passage or a transition: a plan with no join, so a run holding only the cut has nothing else to wait on. */
const CUT_ALONE_DOCUMENTS = DOCUMENTS.filter((doc) => doc.type !== "passage" && doc.type !== "transition");
const CONFIRMED_PRODUCE = confirmedProduceRelease(f1Release());

type Content = Record<string, Json>;
type Approved = Readonly<Record<string, StudioQualifiedEntry>>;

/** A person's approval of one gate: the review record and the human evidence, both bound to the given binding. */
interface Approval {
  readonly review: WorkflowHumanReview;
  readonly evidence: WorkflowEvidence;
}

function passState(artifacts: readonly StudioArtifactSnapshot[]): StudioBindingState {
  return buildStudioBindingState({ productionId: F1, artifacts, policy: POLICY, release: CONFIRMED_PRODUCE.release });
}

function tableOf(approved: Approved): StudioQualifiedTable {
  return new Map<StudioQualifier, ReadonlyMap<string, StudioQualifiedEntry>>([
    ["approved", new Map(Object.entries(approved))],
    ["accepted", new Map()],
    ["locked", new Map()],
  ]);
}

/** Media revisions with the input digest each has under the documents and the approvals given. */
function recorded(documents: readonly StudioArtifactSnapshot[], media: readonly StudioArtifactSnapshot[], approved: Approved): StudioArtifactSnapshot[] {
  const plain: StudioBindingState = { ...passState([...documents, ...media]), qualified: tableOf(approved) };
  return media.map((item) => {
    const input = studioArtifactInputDigest(plain, item.artifactId);
    return { ...item, inputDigest: input.ok ? input.digest : null };
  });
}

/** A binding state whose media revisions were recorded under the documents and approvals given. */
function stateOf(documents: readonly StudioArtifactSnapshot[], media: readonly StudioArtifactSnapshot[], approved: Approved): StudioBindingState {
  return passState([...documents, ...recorded(documents, media, approved)]);
}

/**
 * The state after documents changed while the revisions in `kept` were not re-recorded: each kept revision keeps the digest
 * and recorded input digest it had in `before`, so a change to what it reads shows as stale.
 */
function afterChange(before: StudioBindingState, documents: readonly StudioArtifactSnapshot[], kept: readonly string[]): StudioBindingState {
  return passState([...documents, ...kept.map((id) => before.artifacts.get(id)!)]);
}

/** The documents with one artifact's content edited. Its digest follows the new content. */
function edited(documents: readonly StudioArtifactSnapshot[], artifactId: string, edit: (content: Content) => Content): StudioArtifactSnapshot[] {
  return documents.map((doc) => {
    if (doc.artifactId !== artifactId) return doc;
    const content = edit(doc.content as Content);
    return { ...doc, content, digest: studioDigest(content) };
  });
}

const still = (shot: string, n: number | string): StudioArtifactSnapshot => mediaSnapshot(`shot-still/${shot}/${n}`, "shot-still");
const take = (shot: string, n: number | string): StudioArtifactSnapshot => mediaSnapshot(`take/${shot}/${n}`, "take");

function approvedOf(state: StudioBindingState, artifactId: string): StudioQualifiedEntry {
  return { artifactId, digest: state.artifacts.get(artifactId)!.digest };
}

function refOf(unitId: string): StudioUnitRef {
  const ref = studioUnitOf(unitId);
  if (ref === null) throw new Error(`no studio unit ${unitId}`);
  return ref;
}

/** The binding a gate has under the state, with the approvals the qualified table of the evaluator would hold. */
function bindingOf(state: StudioBindingState, unitId: string, gate: EngineGate, approved: Approved = {}, authority?: "instrument" | "agent"): WorkflowBinding {
  const result = studioGateBinding({ ...state, qualified: tableOf(approved) }, refOf(unitId), gate, authority);
  if (!result.ok) throw new Error(`${unitId} ${gate} has no binding: ${result.reasons.join("; ")}`);
  return result.binding;
}

const stationOf = (unitId: string): WorkflowEvidence["station"] => UNIT_KIND_STATION[refOf(unitId).kind] as WorkflowEvidence["station"];

/** An instrument or agent that passed a gate, with its evidence bound to the live binding. */
function passed(state: StudioBindingState, unitId: string, gate: EngineGate, authority: "instrument" | "agent", approved: Approved = {}): WorkflowEvidence {
  return {
    station: stationOf(unitId),
    unitId,
    gate,
    binding: bindingOf(state, unitId, gate, approved, authority),
    evidenceId: `${unitId}:${gate}:${authority}`,
    instrumentAvailable: true,
    result: "pass",
    authority,
    recordedAt: AT,
  };
}

function approval(state: StudioBindingState, unitId: string, gate: EngineGate, stage: string, approved: Approved = {}): Approval {
  const decision = stage === "cut" ? studioDecisionBinding({ ...state, qualified: tableOf(approved) }, "cut", { kind: "production" }) : null;
  if (decision !== null && !decision.ok) throw new Error(decision.reasons.join("; "));
  const binding = decision?.ok ? decision.binding : bindingOf(state, unitId, gate, approved);
  const station = stationOf(unitId);
  return {
    review: {
      station,
      unitId,
      gate,
      binding: {
        stageId: stage,
        artifactDigest: binding.artifactDigest,
        inputDigest: binding.inputDigest,
        rubricDigest: binding.rubricDigest,
        configDigest: binding.configDigest,
        eligibleReviewers: [REVIEWER],
        ownerId: OWNER,
        policyVersion: "1",
      },
      productionId: F1,
      productionRevision: 1,
      reviewVersion: "1",
      currentReviewVersion: "1",
    },
    evidence: {
      station,
      unitId,
      gate,
      binding,
      evidenceId: `${unitId}:${gate}:approval`,
      instrumentAvailable: true,
      result: "pass",
      authority: "human",
      reviewerId: REVIEWER,
      policyVersion: "1",
      productionId: F1,
      productionRevision: 1,
      reviewVersion: "1",
      recordedAt: AT,
    },
  };
}

function humanOf(approvals: readonly Approval[], evidence: readonly WorkflowEvidence[]): StudioHumanAuthority {
  return {
    humanAuthority: { production: { id: F1, revision: 1, ownerId: OWNER }, reviews: approvals.map((item) => item.review) },
    evidence: [...evidence, ...approvals.map((item) => item.evidence)],
  };
}

const NO_HUMAN = humanOf([], []);

/** The run with the gate statuses given per unit id. Every produce unit of F1 is declared. */
function runOf(statuses: Readonly<Record<string, Readonly<Record<string, RunGateStatus>>>> = {}): BacklotRunState {
  const unit = (id: string, requiredGates: readonly string[]) => ({
    id,
    outputs: [] as string[],
    requiredGates: [...requiredGates],
    beats: [],
    gates: Object.fromEntries(Object.entries(statuses[id] ?? {}).map(([gate, status]) => [gate, { status, detail: "fixture" }])),
  });
  return {
    schemaVersion: 1,
    id: "run-f1",
    pipelineId: pipeline.id,
    status: "active",
    activeStationIndex: 0,
    stations: [
      { slug: "intent", status: "active", lockedAt: null, units: [unit("intent", INTENT_GATES)] },
      {
        slug: "produce",
        status: "pending",
        lockedAt: null,
        units: [
          ...SHOTS.map((id) => unit(`shot/${id}`, ["still", "technical", "review"])),
          unit("audio", ["technical", "review"]),
          unit("cut", ["cut_lock", "assembly"]),
        ],
      },
      { slug: "deliver", status: "pending", lockedAt: null, units: [unit("deliver", ["package"])] },
    ],
    createdAt: AT,
    updatedAt: AT,
  };
}

function evaluate(state: StudioBindingState, run: BacklotRunState, human: StudioHumanAuthority, evidence: readonly WorkflowEvidence[] = []): StudioEvaluation {
  return evaluateStudio({ state, run: { format: STUDIO_RUN_FORMAT, run, evidence: [...evidence] }, human, policy: POLICY, pipeline, productionId: F1, confirmed: CONFIRMED_PRODUCE.confirmed });
}

function gateOf(view: WorkflowGraphView, unitId: string, gate: string) {
  for (const station of view.stations) {
    const unit = station.units.find((item) => item.id === unitId);
    if (unit !== undefined) return unit.gates.find((item) => item.id === gate)!;
  }
  throw new Error(`no gate ${gate} on ${unitId}`);
}

function entryOf(result: StudioEvaluation, qualifier: StudioQualifier, unitId: string): StudioQualifiedEntry {
  const entry = result.qualified.get(qualifier)?.get(unitId);
  if (entry === undefined) throw new Error(`no ${qualifier} entry for ${unitId}`);
  return entry;
}

function waitingOf(result: StudioEvaluation, unitId: string): Readonly<Record<string, string>> {
  const unit = result.units.find((item) => item.unit.id === unitId);
  if (unit === undefined) throw new Error(`no unit ${unitId}`);
  return unit.waiting;
}

/** A still approved for shot f1-s2 from `state`, and the instrument pass that makes the still gate's evidence current. */
function stillApprovedFor(state: StudioBindingState): { human: StudioHumanAuthority; approved: Approved } {
  const human = humanOf([approval(state, "shot/f1-s2", "still", "still")], [passed(state, "shot/f1-s2", "still", "instrument")]);
  return { human, approved: { "shot/f1-s2": approvedOf(state, STILL) } };
}

describe("@approved resolves from a current human approval, never from an instrument alone (L20)", () => {
  test("instrument evidence alone leaves @approved unavailable, and the still gate waits for a person", () => {
    const state = stateOf(DOCUMENTS, [still("f1-s2", 1)], {});
    const human = humanOf([], [passed(state, "shot/f1-s2", "still", "instrument")]);
    const result = evaluate(state, runOf({ "shot/f1-s2": { still: "pass" } }), human);
    expect(gateOf(result.graph, "shot/f1-s2", "still").status).toBe("waiting_human");
    expect(entryOf(result, "approved", "shot/f1-s2")).toEqual({ unavailable: "@approved for shot/f1-s2: still is waiting_human, not passed" });
  });

  test("a current approval makes @approved the candidate still, with its digest", () => {
    const state = stateOf(DOCUMENTS, [still("f1-s2", 1)], {});
    const { human } = stillApprovedFor(state);
    const result = evaluate(state, runOf({ "shot/f1-s2": { still: "pass" } }), human);
    expect(gateOf(result.graph, "shot/f1-s2", "still").status).toBe("passed");
    expect(entryOf(result, "approved", "shot/f1-s2")).toEqual(approvedOf(state, STILL));
    expect(result.candidates["shot/f1-s2"]?.still).toMatchObject({ ok: true, artifactId: STILL, current: true });
    expect(result.candidates["shot/f1-s2"]?.take).toEqual({ ok: false, reasons: ["no take of f1-s2 exists"] });
  });

  test("@approved is unavailable again once still n+1 exists: the approval's binding no longer matches", () => {
    const before = stateOf(DOCUMENTS, [still("f1-s2", 1)], {});
    const { human } = stillApprovedFor(before);
    const after = stateOf(DOCUMENTS, [still("f1-s2", 1), still("f1-s2", 2)], {});
    const result = evaluate(after, runOf({ "shot/f1-s2": { still: "pass" } }), human);
    expect(gateOf(result.graph, "shot/f1-s2", "still").status).toBe("stale");
    expect(entryOf(result, "approved", "shot/f1-s2")).toEqual({ unavailable: "@approved for shot/f1-s2: still is stale, not passed" });
  });

  test("@approved is unavailable after a contract leaf changes: the still's binding moves", () => {
    const before = stateOf(DOCUMENTS, [still("f1-s2", 1)], {});
    const { human } = stillApprovedFor(before);
    const documents = edited(DOCUMENTS, "shot-contract/f1-s2", (content) => ({ ...content, prompt: "The host speaks in a different room." }));
    const result = evaluate(afterChange(before, documents, [STILL]), runOf({ "shot/f1-s2": { still: "pass" } }), human);
    expect(gateOf(result.graph, "shot/f1-s2", "still").status).toBe("stale");
    expect(entryOf(result, "approved", "shot/f1-s2")).toEqual({ unavailable: `@approved for shot/f1-s2: candidate_stale: ${STILL}` });
  });

  test("@approved is unavailable after a referenced canon entry changes: the still's canon#refs input moves", () => {
    const before = stateOf(DOCUMENTS, [still("f1-s2", 1)], {});
    const { human } = stillApprovedFor(before);
    const documents = edited(DOCUMENTS, "canon", (content) => ({
      ...content,
      entries: (content.entries as Content[]).map((entry) => (entry.key === "look" ? { ...entry, body: { palette: "cold blue" } } : entry)) as Json,
    }));
    const result = evaluate(afterChange(before, documents, [STILL]), runOf({ "shot/f1-s2": { still: "pass" } }), human);
    expect(gateOf(result.graph, "shot/f1-s2", "still").status).toBe("stale");
    expect(entryOf(result, "approved", "shot/f1-s2")).toEqual({ unavailable: `@approved for shot/f1-s2: candidate_stale: ${STILL}` });
  });

  test("@approved is unavailable when the candidate is stale: an edited cast member, reported as candidate_stale", () => {
    const before = stateOf(DOCUMENTS, [still("f1-s2", 1)], {});
    const { human } = stillApprovedFor(before);
    const documents = edited(DOCUMENTS, "cast", (content) => ({
      ...content,
      members: (content.members as Content[]).map((member) => (member.id === "host" ? { ...member, visualIdentity: "a host in a blue coat" } : member)) as Json,
    }));
    const result = evaluate(afterChange(before, documents, [STILL]), runOf({ "shot/f1-s2": { still: "pass" } }), human);
    expect(entryOf(result, "approved", "shot/f1-s2")).toEqual({ unavailable: `@approved for shot/f1-s2: candidate_stale: ${STILL}` });
    expect(waitingOf(result, "shot/f1-s2")).toEqual({ technical: `candidate_stale: ${STILL}`, review: `candidate_stale: ${STILL}` });
  });

  test("another shot's change leaves this shot's @approved unchanged", () => {
    const before = stateOf(DOCUMENTS, [still("f1-s2", 1)], {});
    const { human } = stillApprovedFor(before);
    const documents = edited(DOCUMENTS, "shot-contract/f1-s3", (content) => ({ ...content, prompt: "The guest answers, quietly." }));
    const result = evaluate(afterChange(before, documents, [STILL]), runOf({ "shot/f1-s2": { still: "pass" } }), human);
    expect(gateOf(result.graph, "shot/f1-s2", "still").status).toBe("passed");
    expect(entryOf(result, "approved", "shot/f1-s2")).toEqual(approvedOf(before, STILL));
  });

  test("a routing record change leaves @approved unchanged", () => {
    const before = stateOf(DOCUMENTS, [still("f1-s2", 1)], {});
    const { human } = stillApprovedFor(before);
    const routing = mediaSnapshot("routing/class/shot-still", "routing");
    const result = evaluate(passState([...afterChange(before, DOCUMENTS, [STILL]).artifacts.values(), routing]), runOf({ "shot/f1-s2": { still: "pass" } }), human);
    expect(entryOf(result, "approved", "shot/f1-s2")).toEqual(approvedOf(before, STILL));
  });

  test("the candidate is the highest numeric n, and a non-canonical n makes it unavailable with the reason", () => {
    const state = stateOf(DOCUMENTS, [still("f1-s2", 1), still("f1-s2", 2), still("f1-s2", 10)], {});
    expect(studioCandidate(state, "shot-still", "f1-s2")).toMatchObject({ ok: true, artifactId: "shot-still/f1-s2/10", current: true });
    const odd = stateOf(DOCUMENTS, [still("f1-s2", 1), still("f1-s2", "01")], {});
    expect(studioCandidate(odd, "shot-still", "f1-s2")).toEqual({ ok: false, reasons: ["shot-still/f1-s2/01 has a non-canonical n"] });
    const zero = stateOf(DOCUMENTS, [still("f1-s2", 1), still("f1-s2", 0)], {});
    expect(studioCandidate(zero, "shot-still", "f1-s2")).toEqual({ ok: false, reasons: ["shot-still/f1-s2/0 has a non-canonical n"] });
  });
});

describe("@accepted and the candidate take (L19, L20)", () => {
  /** A state whose still of f1-s2 is approved, with the takes recorded under that approval. */
  function takeState(takes: readonly StudioArtifactSnapshot[]): { state: StudioBindingState; approved: Approved } {
    const stills = stateOf(DOCUMENTS, [still("f1-s2", 1)], {});
    const approved: Approved = { "shot/f1-s2": approvedOf(stills, STILL) };
    return { state: stateOf(DOCUMENTS, [still("f1-s2", 1), ...takes], approved), approved };
  }

  test("@accepted resolves only when still, technical and review all pass on the current take", () => {
    const { state, approved } = takeState([take("f1-s2", 1)]);
    const stillApproval = approval(state, "shot/f1-s2", "still", "still");
    const technical = passed(state, "shot/f1-s2", "technical", "instrument", approved);
    const run = runOf({ "shot/f1-s2": { still: "pass", technical: "pass", review: "pass" } });

    const withoutReview = evaluate(state, run, humanOf([stillApproval], [passed(state, "shot/f1-s2", "still", "instrument"), technical]));
    expect(entryOf(withoutReview, "accepted", "shot/f1-s2")).toEqual({ unavailable: "@accepted for shot/f1-s2: review is held, not passed" });

    const withReview = evaluate(state, run, humanOf([stillApproval], [
      passed(state, "shot/f1-s2", "still", "instrument"),
      technical,
      passed(state, "shot/f1-s2", "review", "agent", approved),
    ]));
    expect(entryOf(withReview, "accepted", "shot/f1-s2")).toEqual(approvedOf(state, "take/f1-s2/1"));
  });

  test("a required picture read without its confirmation holds even with passing agent evidence", () => {
    const { state, approved } = takeState([take("f1-s2", 1)]);
    const stillApproval = approval(state, "shot/f1-s2", "still", "still");
    const evidence = [passed(state, "shot/f1-s2", "still", "instrument"),
    passed(state, "shot/f1-s2", "technical", "instrument", approved),
    passed(state, "shot/f1-s2", "review", "agent", approved)];
    const run = runOf({ "shot/f1-s2": { still: "pass", technical: "pass", review: "pass" } });
    const result = evaluateStudio({
      state, run: { format: STUDIO_RUN_FORMAT, run, evidence: [] }, human: humanOf([stillApproval], evidence),
      policy: POLICY, pipeline, productionId: F1, confirmed: new Map([...CONFIRMED_PRODUCE.confirmed].filter(([key]) => !key.startsWith("produce-assessment\u0000")))
    });
    expect(gateOf(result.graph, "shot/f1-s2", "review").status).toBe("held");
    expect(entryOf(result, "accepted", "shot/f1-s2")).toEqual({ unavailable: "@accepted for shot/f1-s2: review is held, not passed" });
  });

  test("an unarmed picture read does not hold a person-routed take decision", () => {
    const { state: before, approved } = takeState([take("f1-s2", 1)]);
    const gates = POLICY.gates.map((gate) => gate.unitKind === "shot" && gate.gate === "review"
      ? { ...gate, authorities: ["human"], humanStage: "take", minimumHumanApprovals: 1, instruments: [] } : gate);
    const parsed = validateStudioPolicySnapshot({ ...POLICY, gates });
    if (!parsed.valid) throw new Error(JSON.stringify(parsed.failures));
    const reader = before.release!.instruments["produce-assessment"]!;
    const { armed: _armed, ...unarmedReader } = reader;
    const release = { ...before.release!, instruments: { ...before.release!.instruments, "produce-assessment": unarmedReader } };
    const state = { ...before, policy: parsed.value, release };
    const stillApproval = approval(state, "shot/f1-s2", "still", "still");
    const takeApproval = approval(state, "shot/f1-s2", "review", "take", approved);
    const evidence = [passed(state, "shot/f1-s2", "still", "instrument"),
    passed(state, "shot/f1-s2", "technical", "instrument", approved)];
    const run = runOf({ "shot/f1-s2": { still: "pass", technical: "pass" } });
    const result = evaluateStudio({
      state, run: { format: STUDIO_RUN_FORMAT, run, evidence: [] },
      human: humanOf([stillApproval, takeApproval], evidence), policy: parsed.value, pipeline, productionId: F1,
      confirmed: new Map([...CONFIRMED_PRODUCE.confirmed].filter(([key]) => !key.startsWith("produce-assessment\u0000")))
    });
    expect(gateOf(result.graph, "shot/f1-s2", "review").status).toBe("passed");
    expect(entryOf(result, "accepted", "shot/f1-s2")).toEqual(approvedOf(state, "take/f1-s2/1"));
  });

  test("take/f1-s2/10 is the candidate over take/f1-s2/9", () => {
    const { state, approved } = takeState([take("f1-s2", 9), take("f1-s2", 10)]);
    expect(studioCandidate({ ...state, qualified: tableOf(approved) }, "take", "f1-s2")).toMatchObject({ ok: true, artifactId: "take/f1-s2/10", current: true });
  });

  test("a take whose n is not canonical is not a candidate, and the reason names it", () => {
    const { state, approved } = takeState([take("f1-s2", 2), take("f1-s2", "02")]);
    expect(studioCandidate({ ...state, qualified: tableOf(approved) }, "take", "f1-s2")).toEqual({ ok: false, reasons: ["take/f1-s2/02 has a non-canonical n"] });
  });
});

describe("stitched passage qualifiers", () => {
  test("accepted predecessor takes unlock later stills in passage order even when run units are reversed", () => {
    const documents = edited(DOCUMENTS, "passage/p1", (content) => ({
      ...content, construction: "stitched", segments: ["f1-s1", "f1-s2", "f1-s3"],
    }));
    const media = SHOTS.flatMap((shot) => [still(shot, 1), take(shot, 1)]);
    const raw = passState([...documents, ...media]);
    expect(raw.plan.ok).toBe(true);
    const approved = Object.fromEntries(SHOTS.map((shot) => [`shot/${shot}`, approvedOf(raw, `shot-still/${shot}/1`)]));
    const accepted = new Map(SHOTS.map((shot) => [`shot/${shot}`, approvedOf(raw, `take/${shot}/1`)]));
    const qualified = new Map(tableOf(approved));
    qualified.set("accepted", accepted);
    const withQualified = { ...raw, qualified };
    const recordedMedia = media.map((item) => {
      const input = studioArtifactInputDigest(withQualified, item.artifactId);
      if (!input.ok) throw new Error(`${item.artifactId}: ${input.reasons.join("; ")}`);
      return { ...item, inputDigest: input.digest };
    });
    const state = passState([...documents, ...recordedMedia]);
    const approvals = SHOTS.map((shot) => approval(state, `shot/${shot}`, "still", "still"));
    const evidence = SHOTS.flatMap((shot) => [
      passed(state, `shot/${shot}`, "still", "instrument"),
      passed(state, `shot/${shot}`, "technical", "instrument", approved),
      passed(state, `shot/${shot}`, "review", "agent", approved),
    ]);
    const original = runOf(Object.fromEntries(SHOTS.map((shot) => [`shot/${shot}`, { still: "pass", technical: "pass", review: "pass" }])));
    const run = {
      ...original, stations: original.stations.map((station) =>
        station.slug === "produce" ? { ...station, units: [...station.units].reverse() } : station)
    };
    const result = evaluate(state, run, humanOf(approvals, evidence));
    for (const shot of SHOTS) {
      expect(entryOf(result, "approved", `shot/${shot}`)).toEqual(approvedOf(state, `shot-still/${shot}/1`));
      expect(entryOf(result, "accepted", `shot/${shot}`)).toEqual(approvedOf(state, `take/${shot}/1`));
    }
    const withoutFirstTake = evaluate(state, run, humanOf(approvals, evidence.filter((item) => item.evidenceId !== "shot/f1-s1:technical:instrument")));
    expect(entryOf(withoutFirstTake, "accepted", "shot/f1-s1")).toHaveProperty("unavailable");
    expect(entryOf(withoutFirstTake, "approved", "shot/f1-s2")).toHaveProperty("unavailable");
    expect(entryOf(withoutFirstTake, "accepted", "shot/f1-s3")).toHaveProperty("unavailable");
  });

  test("stitched predecessor parity declares construction and segment changes and detects an order-blind resolver", () => {
    const documents = edited(DOCUMENTS, "passage/p1", (content) => ({
      ...content, construction: "stitched", segments: ["f1-s1", "f1-s2"],
    }));
    const media = [still("f1-s2", 1), take("f1-s1", 1), take("f1-s3", 1)];
    const raw = passState([...documents, ...media]);
    expect(raw.plan.ok).toBe(true);
    const qualified = new Map(tableOf({}));
    qualified.set("accepted", new Map([
      ["shot/f1-s1", approvedOf(raw, "take/f1-s1/1")],
      ["shot/f1-s3", approvedOf(raw, "take/f1-s3/1")],
    ]));
    const state = { ...raw, qualified };
    const oracle = declareArtifact({
      graph: ORACLE_GRAPH, compileMap: ORACLE_COMPILE_MAP,
      artifacts: [...state.artifacts.values()].map(({ artifactId, type, content }) => ({ artifactId, type, content })),
      policy: POLICY, release: f1Release(),
    }, "shot-still/f1-s2/1");
    const cases = [
      { pointer: "/construction", documents: edited(documents, "passage/p1", (content) => ({ ...content, construction: "bridged" })) },
      { pointer: "/segments/0", documents: edited(documents, "passage/p1", (content) => ({ ...content, segments: ["f1-s3", "f1-s2"] })) },
      { pointer: "/segments/1", documents: edited(documents, "passage/p1", (content) => ({ ...content, segments: ["f1-s1", "f1-s3"] })) },
    ];
    const read = (value: StudioBindingState) => {
      const result = studioArtifactInputDigest(value, "shot-still/f1-s2/1");
      if (!result.ok) throw new Error(result.reasons.join("; "));
      return result.digest;
    };
    const baseline = read(state);
    const mismatches = (measure: (value: StudioBindingState) => string) => cases.flatMap(({ pointer, documents: changed }) => {
      const next = { ...passState([...changed, ...media]), qualified };
      const declared = selectorsDeclaring(oracle, "passage/p1", pointer, next.artifacts.get("passage/p1")).length > 0;
      return declared === (measure(next) !== measure(state)) ? [] : [pointer];
    });
    expect(cases.map(({ pointer, documents: changed }) => selectorsDeclaring(oracle, "passage/p1", pointer, changed.find((item) => item.artifactId === "passage/p1")).length > 0)).toEqual([true, true, true]);
    expect(mismatches(read)).toEqual([]);
    expect(mismatches(() => baseline)).toEqual(["/construction", "/segments/0", "/segments/1"]);
  });

  test("a shot entering a stitched passage declares its newly selected predecessor", () => {
    const documents = edited(DOCUMENTS, "passage/p1", (content) => ({
      ...content, construction: "stitched", segments: ["f1-s2", "f1-s3"],
    }));
    const changed = edited(documents, "passage/p1", (content) => ({ ...content, segments: ["f1-s2", "f1-s1"] }));
    const media = [still("f1-s1", 1), take("f1-s2", 1)];
    const before = passState([...documents, ...media]);
    const after = passState([...changed, ...media]);
    expect(before.plan.ok).toBe(true);
    expect(after.plan.ok).toBe(true);
    const qualified = new Map(tableOf({}));
    qualified.set("accepted", new Map([["shot/f1-s2", approvedOf(before, "take/f1-s2/1")]]));
    const original = studioArtifactInputDigest({ ...before, qualified }, "shot-still/f1-s1/1");
    const next = studioArtifactInputDigest({ ...after, qualified }, "shot-still/f1-s1/1");
    expect(original.ok).toBe(true);
    expect(next.ok).toBe(true);
    expect(next).not.toEqual(original);
    const oracle = declareArtifact({
      graph: ORACLE_GRAPH, compileMap: ORACLE_COMPILE_MAP,
      artifacts: [...before.artifacts.values()].map(({ artifactId, type, content }) => ({ artifactId, type, content })),
      policy: POLICY, release: f1Release(),
    }, "shot-still/f1-s1/1");
    expect(selectorsDeclaring(oracle, "passage/p1", "/segments/1", after.artifacts.get("passage/p1"))).toContain("passage#previous(shot-contract/f1-s1)");
  });

  // A passage mutation matters when the target's selection changes between no predecessor, a predecessor shot,
  // or conflicting stitched passages. Compare both passage states: membership, position, predecessor and construction
  // can change that selection; a first segment's successor and unrelated passages cannot unless they create a conflict.
  const selectionCases = [
    { name: "the target enters", before: ["f1-s2", "f1-s3"], after: ["f1-s2", "f1-s1"], pointer: "/segments/1", moves: true },
    { name: "the target leaves", before: ["f1-s2", "f1-s1"], after: ["f1-s2", "f1-s3"], pointer: "/segments/1", moves: true },
    { name: "the target changes position and predecessor", before: ["f1-s2", "f1-s1", "f1-s3"], after: ["f1-s2", "f1-s3", "f1-s1"], pointer: "/segments", moves: true },
    { name: "the predecessor changes", before: ["f1-s2", "f1-s1"], after: ["f1-s3", "f1-s1"], pointer: "/segments/0", moves: true },
    { name: "stitched becomes bridged", before: ["f1-s2", "f1-s1"], after: ["f1-s2", "f1-s1"], pointer: "/construction", moves: true, nextConstruction: "bridged" },
    { name: "bridged becomes stitched", before: ["f1-s2", "f1-s1"], after: ["f1-s2", "f1-s1"], pointer: "/construction", moves: true, construction: "bridged", nextConstruction: "stitched" },
    { name: "a first segment changes its successor", before: ["f1-s1", "f1-s2"], after: ["f1-s1", "f1-s3"], pointer: "/segments/1", moves: false },
    { name: "an absent target enters first", before: ["f1-s2", "f1-s3"], after: ["f1-s1", "f1-s3"], pointer: "/segments/0", moves: false },
    { name: "a first segment leaves", before: ["f1-s1", "f1-s3"], after: ["f1-s2", "f1-s3"], pointer: "/segments/0", moves: false },
    { name: "the target moves with the same predecessor", before: ["f1-s2", "f1-s1", "f1-s3"], after: ["f1-s3", "f1-s2", "f1-s1"], pointer: "/segments", moves: false },
    { name: "a second passage contains the target", before: ["f1-s2", "f1-s3"], after: ["f1-s2", "f1-s1"], pointer: "/segments/1", moves: true, secondPassage: true, conflict: true },
    { name: "a second passage contains the target first", before: ["f1-s2", "f1-s3"], after: ["f1-s1", "f1-s3"], pointer: "/segments/0", moves: true, secondPassage: true, conflict: true },
    { name: "the target leaves a conflicting second passage", before: ["f1-s2", "f1-s1"], after: ["f1-s2", "f1-s3"], pointer: "/segments/1", moves: true, secondPassage: true, conflictBefore: true },
    { name: "a conflicting second passage becomes bridged", before: ["f1-s2", "f1-s1"], after: ["f1-s2", "f1-s1"], pointer: "/construction", moves: true, secondPassage: true, conflictBefore: true, nextConstruction: "bridged" },
    { name: "an unrelated passage changes", before: ["f1-s2", "f1-s3"], after: ["f1-s3", "f1-s2"], pointer: "/segments", moves: false, secondPassage: true },
  ] as const;

  for (const item of selectionCases) {
    test(`predecessor selection: ${item.name}`, () => {
      const first = edited(DOCUMENTS, "passage/p1", (content) => ({
        ...content, construction: "stitched", segments: ["f1-s3", "f1-s1"],
      }));
      const source = first.find((artifact) => artifact.artifactId === "passage/p1")!;
      const second = "secondPassage" in item;
      const artifactId = second ? "passage/p2" : "passage/p1";
      const content = {
        ...(source.content as Content), id: second ? "p2" : "p1",
        construction: "construction" in item ? item.construction : "stitched", segments: [...item.before]
      };
      const documents = second
        ? [...first, { ...source, artifactId, content, digest: studioDigest(content) }]
        : edited(first, artifactId, () => content);
      const changed = edited(documents, artifactId, (value) => ({
        ...value, construction: "nextConstruction" in item && typeof item.nextConstruction === "string" ? item.nextConstruction : "construction" in item && typeof item.construction === "string" ? item.construction : "stitched",
        segments: [...item.after],
      }));
      const media = [still("f1-s1", 1), take("f1-s2", 1), take("f1-s3", 1)];
      const before = passState([...documents, ...media]);
      const after = passState([...changed, ...media]);
      expect(before.plan.ok).toBe(true);
      expect(after.plan.ok).toBe(true);
      const qualified = new Map(tableOf({}));
      qualified.set("accepted", new Map([
        ["shot/f1-s2", approvedOf(before, "take/f1-s2/1")],
        ["shot/f1-s3", approvedOf(before, "take/f1-s3/1")],
      ]));
      const original = studioArtifactInputDigest({ ...before, qualified }, "shot-still/f1-s1/1");
      const next = studioArtifactInputDigest({ ...after, qualified }, "shot-still/f1-s1/1");
      if ("conflictBefore" in item) {
        expect(original.ok).toBe(false);
        if (original.ok) throw new Error("expected the original two-passage conflict");
        expect(original.reasons.join("; ")).toContain("more than one stitched passage");
        expect(next.ok).toBe(true);
      } else if ("conflict" in item) {
        expect(original.ok).toBe(true);
        expect(next.ok).toBe(false);
        if (next.ok) throw new Error("expected the two-passage conflict");
        expect(next.reasons.join("; ")).toContain("more than one stitched passage");
      } else {
        expect(original.ok).toBe(true);
        expect(next.ok).toBe(true);
        expect(JSON.stringify(next) !== JSON.stringify(original)).toBe(item.moves);
      }
      const oracle = declareArtifact({
        graph: ORACLE_GRAPH, compileMap: ORACLE_COMPILE_MAP,
        artifacts: [...before.artifacts.values()].map(({ artifactId: id, type, content: body }) => ({ artifactId: id, type, content: body })),
        policy: POLICY, release: f1Release(),
      }, "shot-still/f1-s1/1");
      const replacement = after.artifacts.get(artifactId);
      if (replacement === undefined) throw new Error("the changed passage is missing");
      expect(selectorsDeclaring(oracle, artifactId, item.pointer, replacement).includes("passage#previous(shot-contract/f1-s1)")).toBe(item.moves);
    });
  }

  test("changing the successor of a first segment leaves its still input and oracle declaration unchanged", () => {
    const documents = edited(DOCUMENTS, "passage/p1", (content) => ({
      ...content, construction: "stitched", segments: ["f1-s1", "f1-s2"],
    }));
    const changed = edited(documents, "passage/p1", (content) => ({ ...content, segments: ["f1-s1", "f1-s3"] }));
    const media = [still("f1-s1", 1)];
    const before = passState([...documents, ...media]);
    const after = passState([...changed, ...media]);
    expect(before.plan.ok).toBe(true);
    expect(after.plan.ok).toBe(true);
    const initial = studioArtifactInputDigest(before, "shot-still/f1-s1/1");
    const next = studioArtifactInputDigest(after, "shot-still/f1-s1/1");
    expect(initial.ok).toBe(true);
    expect(next).toEqual(initial);
    const oracle = declareArtifact({
      graph: ORACLE_GRAPH, compileMap: ORACLE_COMPILE_MAP,
      artifacts: [...before.artifacts.values()].map(({ artifactId, type, content }) => ({ artifactId, type, content })),
      policy: POLICY, release: f1Release(),
    }, "shot-still/f1-s1/1");
    expect(selectorsDeclaring(oracle, "passage/p1", "/segments/1", after.artifacts.get("passage/p1"))).toEqual([]);
  });

  test("changing an unrelated passage leaves a still input and oracle declaration unchanged", () => {
    const first = edited(DOCUMENTS, "passage/p1", (content) => ({
      ...content, construction: "stitched", segments: ["f1-s1", "f1-s2"],
    }));
    const source = first.find((item) => item.artifactId === "passage/p1")!;
    const content = { ...(source.content as Content), id: "p2", construction: "stitched", segments: ["f1-s2", "f1-s3"] };
    const documents = [...first, { ...source, artifactId: "passage/p2", content, digest: studioDigest(content) }];
    const changed = edited(documents, "passage/p2", (value) => ({ ...value, construction: "bridged" }));
    const media = [still("f1-s1", 1)];
    const before = passState([...documents, ...media]);
    const after = passState([...changed, ...media]);
    expect(before.plan.ok).toBe(true);
    expect(after.plan.ok).toBe(true);
    const initial = studioArtifactInputDigest(before, "shot-still/f1-s1/1");
    const next = studioArtifactInputDigest(after, "shot-still/f1-s1/1");
    expect(initial.ok).toBe(true);
    expect(next).toEqual(initial);
    const oracle = declareArtifact({
      graph: ORACLE_GRAPH, compileMap: ORACLE_COMPILE_MAP,
      artifacts: [...before.artifacts.values()].map(({ artifactId, type, content }) => ({ artifactId, type, content })),
      policy: POLICY, release: f1Release(),
    }, "shot-still/f1-s1/1");
    expect(selectorsDeclaring(oracle, "passage/p2", "/construction", after.artifacts.get("passage/p2"))).toEqual([]);
  });

  test("a cyclic stitched dependency remains unavailable instead of inventing accepted takes", () => {
    const first = edited(DOCUMENTS, "passage/p1", (content) => ({ ...content, construction: "stitched", segments: ["f1-s1", "f1-s2"] }));
    const source = first.find((item) => item.artifactId === "passage/p1")!;
    const content = { ...(source.content as Content), id: "p2", segments: ["f1-s2", "f1-s1"] };
    const documents = [...first, { ...source, artifactId: "passage/p2", content, digest: studioDigest(content) }];
    const state = passState([...documents, still("f1-s1", 1), still("f1-s2", 1), take("f1-s1", 1), take("f1-s2", 1)]);
    expect(state.plan.ok).toBe(true);
    const result = evaluate(state, runOf(), NO_HUMAN);
    for (const shot of ["f1-s1", "f1-s2"]) {
      expect(entryOf(result, "approved", `shot/${shot}`)).toHaveProperty("unavailable");
      expect(entryOf(result, "accepted", `shot/${shot}`)).toHaveProperty("unavailable");
    }
  });
});

describe("statuses of the produce gates before and after a still (02 section 5)", () => {
  test("with no still, the still gate has not run, and technical and review wait on @approved, not held", () => {
    const state = stateOf(DOCUMENTS, [], {});
    const result = evaluate(state, runOf(), NO_HUMAN);
    expect(gateOf(result.graph, "shot/f1-s2", "still")).toMatchObject({ status: "pending", reason: "Gate has not run" });
    for (const gate of ["technical", "review"]) {
      expect(gateOf(result.graph, "shot/f1-s2", gate)).toMatchObject({ status: "pending", reason: "upstream_not_passed: shot-still/f1-s2@approved" });
    }
    expect(waitingOf(result, "shot/f1-s2")).toEqual({ technical: "upstream_not_passed: shot-still/f1-s2@approved", review: "upstream_not_passed: shot-still/f1-s2@approved" });
    expect(entryOf(result, "approved", "shot/f1-s2")).toEqual({ unavailable: "@approved for shot/f1-s2: no shot-still of f1-s2 exists" });
  });

  test("an inspected still awaiting a decision is waiting_human, and technical and review still wait, not held", () => {
    const state = stateOf(DOCUMENTS, [still("f1-s2", 1)], {});
    const result = evaluate(state, runOf({ "shot/f1-s2": { still: "pass" } }), humanOf([], [passed(state, "shot/f1-s2", "still", "instrument")]));
    expect(gateOf(result.graph, "shot/f1-s2", "still").status).toBe("waiting_human");
    expect(gateOf(result.graph, "shot/f1-s2", "technical")).toMatchObject({ status: "pending", reason: "upstream_not_passed: shot-still/f1-s2@approved" });
    expect(gateOf(result.graph, "shot/f1-s2", "review")).toMatchObject({ status: "pending", reason: "upstream_not_passed: shot-still/f1-s2@approved" });
  });
});

describe("@locked and the cut lock (L20, L32)", () => {
  test("the cut-lock binding changes when the cut proxy, timeline or cast changes", () => {
    const base = passState([...DOCUMENTS, mediaSnapshot("cut-proxy", "cut-proxy"), mediaSnapshot("timeline", "timeline")]);
    const original = bindingOf(base, "cut", "cut_lock");
    for (const artifactId of ["cut-proxy", "timeline", "cast"]) {
      const artifact = base.artifacts.get(artifactId);
      if (artifact === undefined) throw new Error(`missing ${artifactId}`);
      const artifacts = new Map(base.artifacts);
      artifacts.set(artifactId, { ...artifact, digest: studioDigest({ changed: artifactId }) });
      expect(bindingOf({ ...base, artifacts }, "cut", "cut_lock").inputDigest).not.toBe(original.inputDigest);
    }
  });

  test("@locked is unavailable before the cut decision, and a master's input is unavailable until the lock", () => {
    const before = stateOf(DOCUMENTS, [], {});
    const unlocked = evaluate(before, runOf({ cut: { cut_lock: "pass" } }), NO_HUMAN);
    expect(entryOf(unlocked, "locked", "cut")).toEqual({ unavailable: "@locked for cut: no current edit-decision" });
    expect(studioArtifactInputDigest({ ...before, qualified: unlocked.qualified }, "master/film-picture").ok).toBe(false);

    const decided = stateOf(CUT_ALONE_DOCUMENTS, [mediaSnapshot("edit-decision", "edit-decision")], {});
    const human = humanOf([approval(decided, "cut", "cut_lock", "cut")], [passed(decided, "cut", "cut_lock", "instrument")]);
    const locked = evaluate(decided, cutOnlyRun({ cut: { cut_lock: "pass" } }), human);
    expect(gateOf(locked.graph, "cut", "cut_lock").status).toBe("passed");
    expect(entryOf(locked, "locked", "cut")).toEqual(approvedOf(decided, "edit-decision"));
    expect(studioArtifactInputDigest({ ...decided, qualified: locked.qualified }, "master/film-picture").ok).toBe(true);
  });
});

describe("the policy table (L41)", () => {
  test("every gate record keeps its unit kind, so two kinds that share a gate name stay apart", () => {
    const policies = studioUnitPolicies(POLICY);
    expect(policies).toHaveLength(POLICY.gates.length);
    expect(policies.filter((policy) => policy.gate === "technical").map((policy) => policy.unitKind).sort()).toEqual(["audio", "shot"]);
  });
});

describe("instrument evidence persisted in the run counts for the gates it judges", () => {
  test("a still's instrument evidence in the run, with the approval from the human authority, makes the still passed and @approved available", () => {
    const state = stateOf(DOCUMENTS, [still("f1-s2", 1)], {});
    const human = humanOf([approval(state, "shot/f1-s2", "still", "still")], []);
    const run = runOf({ "shot/f1-s2": { still: "pass" } });

    const withoutRunEvidence = evaluate(state, run, human);
    expect(gateOf(withoutRunEvidence.graph, "shot/f1-s2", "still").status).not.toBe("passed");
    expect(entryOf(withoutRunEvidence, "approved", "shot/f1-s2")).toEqual({ unavailable: expect.stringContaining("@approved for shot/f1-s2") });

    const withRunEvidence = evaluate(state, run, human, [passed(state, "shot/f1-s2", "still", "instrument")]);
    expect(gateOf(withRunEvidence.graph, "shot/f1-s2", "still").status).toBe("passed");
    expect(entryOf(withRunEvidence, "approved", "shot/f1-s2")).toEqual(approvedOf(state, STILL));
  });
});

/**
 * A run whose only produce unit is the cut. A cut waits on its shots and audio (S8 decision 3), so a test of the cut alone
 * takes them out of the run.
 */
function cutOnlyRun(statuses: Readonly<Record<string, Readonly<Record<string, RunGateStatus>>>>): BacklotRunState {
  const run = runOf(statuses);
  return { ...run, stations: run.stations.map((station) => (station.slug === "produce" ? { ...station, units: station.units.filter((unit) => unit.id === "cut") } : station)) };
}

describe("the cut's prerequisites and the gates of an accepted take (S3 #2, #6; S8 decision 3)", () => {
  test("cut_lock waits on the first shot that has not passed, and passes once the cut is the only unit", () => {
    const decided = stateOf(DOCUMENTS, [mediaSnapshot("edit-decision", "edit-decision")], {});
    const human = humanOf([approval(decided, "cut", "cut_lock", "cut")], [passed(decided, "cut", "cut_lock", "instrument")]);

    const held = evaluate(decided, runOf({ cut: { cut_lock: "pass" } }), human);
    expect(gateOf(held.graph, "cut", "cut_lock").status).toBe("pending");
    expect(gateOf(held.graph, "cut", "cut_lock").reason).toContain("upstream_not_passed: shot/f1-s1 is ");
    expect(entryOf(held, "locked", "cut")).toEqual({ unavailable: "@locked for cut: cut_lock is pending, not passed" });

    // The run holds the cut alone, so the plan names no passage or bridge for it to wait on (a plan that does would hold the cut: L-IJ 3.3).
    const lone = stateOf(CUT_ALONE_DOCUMENTS, [mediaSnapshot("edit-decision", "edit-decision")], {});
    const loneHuman = humanOf([approval(lone, "cut", "cut_lock", "cut")], [passed(lone, "cut", "cut_lock", "instrument")]);
    const alone = evaluate(lone, cutOnlyRun({ cut: { cut_lock: "pass" } }), loneHuman);
    expect(gateOf(alone.graph, "cut", "cut_lock").status).toBe("passed");
  });

  test("@locked is unavailable with a current edit decision and passing instrument evidence, when no human cut decision exists", () => {
    const decided = stateOf(CUT_ALONE_DOCUMENTS, [mediaSnapshot("edit-decision", "edit-decision")], {});
    const result = evaluate(decided, cutOnlyRun({ cut: { cut_lock: "pass" } }), NO_HUMAN, [passed(decided, "cut", "cut_lock", "instrument")]);
    expect(gateOf(result.graph, "cut", "cut_lock").status).toBe("waiting_human");
    expect(entryOf(result, "locked", "cut")).toEqual({ unavailable: "@locked for cut: cut_lock is waiting_human, not passed" });
  });

  test("@accepted is unavailable when the still has no instrument evidence: the take is not current under an approval that is not in force", () => {
    const { state, approved } = takeStateFor();
    const stillApproval = approval(state, "shot/f1-s2", "still", "still");
    const run = runOf({ "shot/f1-s2": { still: "pass", technical: "pass", review: "pass" } });
    const result = evaluate(state, run, humanOf([stillApproval], [passed(state, "shot/f1-s2", "technical", "instrument", approved)]));
    expect(entryOf(result, "accepted", "shot/f1-s2")).toEqual({ unavailable: "@accepted for shot/f1-s2: candidate_stale: take/f1-s2/1" });
  });

  test("@accepted is unavailable when technical has no instrument evidence, even with the still and review passed", () => {
    const { state, approved } = takeStateFor();
    const stillApproval = approval(state, "shot/f1-s2", "still", "still");
    const run = runOf({ "shot/f1-s2": { still: "pass", technical: "pass", review: "pass" } });
    const result = evaluate(state, run, humanOf([stillApproval], [passed(state, "shot/f1-s2", "still", "instrument"), passed(state, "shot/f1-s2", "review", "agent", approved)]));
    expect(entryOf(result, "accepted", "shot/f1-s2")).toEqual({ unavailable: "@accepted for shot/f1-s2: technical is held, not passed" });
  });

  test("@accepted is unavailable when the candidate take is stale, though every gate passed on it", () => {
    const stills = stateOf(DOCUMENTS, [still("f1-s2", 1)], {});
    const approved: Approved = { "shot/f1-s2": approvedOf(stills, STILL) };
    const base = stateOf(DOCUMENTS, [still("f1-s2", 1), take("f1-s2", 1)], approved);
    const stale = passState([...DOCUMENTS, base.artifacts.get(STILL)!, { ...base.artifacts.get("take/f1-s2/1")!, inputDigest: studioDigest({ older: true }) }]);
    const stillApproval = approval(stale, "shot/f1-s2", "still", "still");
    const run = runOf({ "shot/f1-s2": { still: "pass", technical: "pass", review: "pass" } });
    const result = evaluate(stale, run, humanOf([stillApproval], [
      passed(stale, "shot/f1-s2", "still", "instrument"),
      passed(stale, "shot/f1-s2", "technical", "instrument", approved),
      passed(stale, "shot/f1-s2", "review", "agent", approved),
    ]));
    expect(entryOf(result, "accepted", "shot/f1-s2")).toEqual({ unavailable: "@accepted for shot/f1-s2: candidate_stale: take/f1-s2/1" });
  });
});

/** A state whose still of f1-s2 is approved, with no takes: the base the accepted tests above build on. */
function takeStateFor(): { state: StudioBindingState; approved: Approved } {
  const stills = stateOf(DOCUMENTS, [still("f1-s2", 1)], {});
  const approved: Approved = { "shot/f1-s2": approvedOf(stills, STILL) };
  return { state: stateOf(DOCUMENTS, [still("f1-s2", 1), take("f1-s2", 1)], approved), approved };
}
