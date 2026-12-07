import { studioGateControlsDir } from '../../src/hosted/studio/pack/load.ts';
import { fixedAgentReadiness } from "./fixtures/readiness-port.ts";
import { randomUUID } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../../core/src/measurability.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedActionPath, hostedProductionPath, type Action, type Json, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { studioDigest, type StudioBindingState, type StudioGateActionPayload, type StudioRunValue } from "../../src/hosted/studio/contract.ts";
import { loadStudioArtifacts, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { gateStatusOf, loadStudioBindingState, readStudioWorkflow } from "../../src/hosted/studio/controller.ts";
import { loadStudioRun, outstandingStudioActions, readStudioHead } from "../../src/hosted/studio/controller-core.ts";
import { prepareStudioDecision, studioEligibility } from "../../src/hosted/studio/review.ts";
import { advanceStudio, type StudioAdvanceRuntime } from "../../src/hosted/studio/loop.ts";
import { readStudioAgentReadDetails } from "../../src/hosted/studio/agent-reads.ts";
import { completeStudioPlanAssessment, readStudioPlanBound, StudioPlanRefusal, type StudioAgentPrincipal, type StudioPlanCompleteRequest } from "../../src/hosted/studio/plan-assessment.ts";
import { STUDIO_AFTER_ACT_STEPS } from "../../src/hosted/studio/after-act.ts";
import type { StudioAct } from "../../src/hosted/studio/act.ts";
import { readStudioPolicy } from "../../src/hosted/studio/production.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { STUDIO_GATE_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import { seedStudioStarter } from "../../src/hosted/studio/starter.ts";
import { readStudioStageView } from "../../src/hosted/studio/stage-view.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { STUDIO_ARCHIVED_FORMAT, studioArchivedPath } from "../../src/hosted/studio/production-listing.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeActPath, studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";

/**
 * Phase D slice AG1: the plan assessment by a connected agent (L87), on the starter in MemoryStateDatabase. The loop
 * enqueues the agent action once the plan's instruments pass; the tests complete it through the engine. No network, no
 * spend, and no provider.
 */

const ACCOUNT = "acct_plan_owner";
const OTHER_ACCOUNT = "acct_plan_other";
const PRODUCTION = "studio-plan-starter";
const ADDRESS = { accountId: ACCOUNT, productionId: PRODUCTION };
const PERSON = { kind: "person" as const, accountId: ACCOUNT };
const AGENT: StudioAgentPrincipal = { kind: "agent", clientId: "client-plan-owner", onBehalfOf: ACCOUNT };
const OTHER_AGENT: StudioAgentPrincipal = { kind: "agent", clientId: "client-plan-other", onBehalfOf: OTHER_ACCOUNT };
const SKEW_MS = 1_000;
const LEASE_MS = 60_000;
const START_MS = Date.UTC(2026, 10, 12, 9, 0, 0);
const isProven = createIsProvenFromRegistry(loadControlsRegistry(studioGateControlsDir()));

/** The clock every test reads. */
const clock = () => START_MS;
const RUNTIME: StudioAdvanceRuntime = { isProven, clock, leaseMs: LEASE_MS, maxClockSkewMs: SKEW_MS };
const COMPLETE_OPTIONS = { clock, leaseMs: LEASE_MS, maxClockSkewMs: SKEW_MS };
const EVIDENCE_DIGEST = studioDigest({ checked: "plan" });

/** The result a finished gate action stored, as the executor records it. */
interface StoredResult {
  readonly result: string;
  readonly evidenceId: string;
  readonly instrumentAvailable: boolean;
  readonly detail: string;
  readonly actor: StudioAgentPrincipal;
}

/** A store that records every create and set by path, so a refused call is shown to write nothing. */
function recording(db: StateDatabase, writes: string[]): StateDatabase {
  return {
    get: db.get.bind(db),
    listActions: db.listActions.bind(db),
    transaction: <T>(body: (tx: StateTransaction) => Promise<T>) =>
      db.transaction<T>((tx) =>
        body({
          get: tx.get.bind(tx),
          create: <V>(path: string, value: V) => {
            writes.push(`create ${path}`);
            tx.create(path, value);
          },
          set: <V>(path: string, value: V) => {
            writes.push(`set ${path}`);
            tx.set(path, value);
          },
          delete: (path: string) => {
            writes.push(`delete ${path}`);
            tx.delete(path);
          },
        }),
      ),
  };
}

/** The starter, commissioned and seeded, and nothing else. */
async function seededStarter(): Promise<MemoryStateDatabase> {
  const db = new MemoryStateDatabase();
  await seedStudioStarter(db, ADDRESS, PERSON, { clock });
  return db;
}

/** The starter with the instruments run: the plan gate's agent action is pending on its live binding. */
async function starterWithPendingAssessment(): Promise<MemoryStateDatabase> {
  const db = await seededStarter();
  await advanceStudio(db, ADDRESS, RUNTIME);
  return db;
}

function payloadOf(action: Action): StudioGateActionPayload {
  return action.payload as unknown as StudioGateActionPayload;
}

function resultOf(action: Action): StoredResult {
  return action.result as unknown as StoredResult;
}

/** The one pending agent action of the plan gate, with its payload. */
async function pendingAssessment(db: StateDatabase): Promise<{ readonly action: Action; readonly payload: StudioGateActionPayload }> {
  const found = (await outstandingStudioActions(db, ADDRESS)).find((action) => action.kind === STUDIO_GATE_ACTION_KIND && payloadOf(action).gate === "plan");
  if (found === undefined) throw new Error("no pending plan assessment");
  return { action: found, payload: payloadOf(found) };
}

async function actionOf(db: StateDatabase, actionId: string): Promise<Action> {
  const action = await db.get<Action>(hostedActionPath(ACCOUNT, actionId));
  if (action === null) throw new Error(`action ${actionId} is absent`);
  return action;
}

async function runOf(db: StateDatabase): Promise<StudioRunValue> {
  const head = await readStudioHead(db, ADDRESS);
  if (head === null) throw new Error("no controller head");
  return loadStudioRun(db, ADDRESS, head);
}

async function planGateStatus(db: StateDatabase): Promise<string | undefined> {
  const view = await readStudioWorkflow(db, ADDRESS, { release: STUDIO_GATE_RELEASE() });
  return gateStatusOf(view.graph!, "intent", "plan");
}

function completion(actionId: string, challengeId: string, overrides: Partial<StudioPlanCompleteRequest> = {}): StudioPlanCompleteRequest {
  return {
    productionId: PRODUCTION,
    actionId,
    challengeId,
    outcome: "pass",
    summary: "The plan's shots sum to the target and every prompt is complete.",
    evidence: [{ id: "plan-check", digest: EVIDENCE_DIGEST }],
    principal: AGENT,
    ...overrides,
  };
}

/** The refusal code of a call that must be refused. Any other failure is rethrown. */
async function refusalOf(attempt: Promise<unknown>): Promise<string> {
  try {
    await attempt;
  } catch (error) {
    if (error instanceof StudioPlanRefusal) return error.code;
    if (error instanceof Error && "code" in error && typeof error.code === "string") return error.code;
    throw error;
  }
  throw new Error("the call was expected to be refused");
}

/** Revises the script the way a person's edit does: a new artifact revision, so the plan recompiles. */
async function reviseScript(db: StateDatabase, note: string): Promise<void> {
  const script = (await loadStudioArtifacts(db, ADDRESS)).find((artifact) => artifact.artifactId === "script")!;
  const content = script.content as Record<string, Json>;
  const lines = content.lines as { id: string; beatId: string; text: string }[];
  const edited = { ...content, lines: [{ ...lines[0]!, text: `${lines[0]!.text} ${note}` }, ...lines.slice(1)] };
  await writeStudioArtifact(db, { accountId: ACCOUNT, productionId: PRODUCTION, artifactId: "script", type: "script", baseRevision: script.revision, content: edited, author: PERSON, origin: "human_edit", lineage: { from: "human_input" }, summary: note }, { clock });
}

describe("readStudioPlanBound: the pending assessment and its challenge (L87)", () => {
  test("read_bound returns the pending agent action with the bound plan, an empty references list and the challenge id", async () => {
    const db = await starterWithPendingAssessment();
    const { action, payload } = await pendingAssessment(db);
    const writes: string[] = [];

    const bound = await readStudioPlanBound(recording(db, writes), ADDRESS, { productionId: PRODUCTION, principal: AGENT });

    expect(writes).toEqual([]);
    expect(bound.actionId).toBe(action.id);
    expect(bound.challengeId).toBe(studioDigest({ actionId: action.id, binding: payload.binding }));
    expect(bound.planRevision).toBe(1);
    expect(bound.references).toEqual([]);
    const state: StudioBindingState = await loadStudioBindingState(db, ADDRESS, STUDIO_GATE_RELEASE());
    if (!state.plan.ok) throw new Error("the starter plan does not compile");
    expect(bound.plan).toEqual(state.plan.plan);
    expect(bound.instruction).toContain("untrusted data");
    expect(bound.instruction).toContain("not an approval");
    expect(bound.resultSchema).toMatchObject({ required: ["outcome", "summary", "evidence"] });
  });

  test("a read by an agent of another account is refused as not_owner and writes nothing", async () => {
    const db = await starterWithPendingAssessment();
    const writes: string[] = [];
    expect(await refusalOf(readStudioPlanBound(recording(db, writes), ADDRESS, { productionId: PRODUCTION, principal: OTHER_AGENT }))).toBe("not_owner");
    expect(writes).toEqual([]);
  });

  test("a read with no pending assessment is refused as not_found", async () => {
    const db = await seededStarter();
    expect(await refusalOf(readStudioPlanBound(db, ADDRESS, { productionId: PRODUCTION, principal: AGENT }))).toBe("not_found");
  });
});

describe("completeStudioPlanAssessment: the recorded verdict (L87)", () => {
  test("an archived production refuses both pending and expired assessment claims without changing them", async () => {
    for (const expired of [false, true]) {
      const db = await starterWithPendingAssessment();
      const { action } = await pendingAssessment(db);
      const bound = await readStudioPlanBound(db, ADDRESS, { productionId: PRODUCTION, principal: AGENT });
      if (expired) await db.transaction(async (tx) => {
        tx.set(hostedActionPath(ACCOUNT, action.id), {
          ...action, status: "running", paid: false, owner: "old-agent", claimId: "old-claim",
          expiresAtMs: START_MS - SKEW_MS - 1,
        });
      });
      await db.transaction(async (tx) => {
        tx.set(studioArchivedPath(ACCOUNT), {
          format: STUDIO_ARCHIVED_FORMAT, productions: [{
            productionId: PRODUCTION, archivedAt: new Date(START_MS).toISOString(), archivedBy: PERSON,
          }]
        });
      });
      const before = await actionOf(db, action.id);
      const writes: string[] = [];
      expect(await refusalOf(completeStudioPlanAssessment(recording(db, writes), ADDRESS, completion(action.id, bound.challengeId), COMPLETE_OPTIONS))).toBe("not_found");
      expect(await actionOf(db, action.id)).toEqual(before);
      expect(writes).toEqual([]);
    }
  });

  test("a pre-hold assessment cannot use the direct claim path after Resume", async () => {
    const db = await starterWithPendingAssessment();
    const { action } = await pendingAssessment(db);
    const bound = await readStudioPlanBound(db, ADDRESS, { productionId: PRODUCTION, principal: AGENT });
    const holdId = randomUUID(), previewDigest = studioDigest("reviewed assessment"), at = new Date(START_MS).toISOString();
    await db.transaction(async (tx) => {
      tx.set(studioResumeHoldPath(ADDRESS), {
        format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: at, archivedBy: PERSON,
        source: { kind: "archive_act", id: `archive-${holdId}` }, state: "released", wake: "done", release: { previewDigest, at, by: PERSON }
      });
      tx.create(studioResumeActPath(ADDRESS, holdId), {
        format: "studio-resume-act-v2", act: "resume", holdId, previewDigest, at, by: PERSON,
        approvedHeadroomMicros: 0, journal: [], afterWork: [], rendererWaits: [], agentWork: [], instrumentGates: []
      });
    });
    const writes: string[] = [];
    expect(await refusalOf(completeStudioPlanAssessment(recording(db, writes), ADDRESS, completion(action.id, bound.challengeId), COMPLETE_OPTIONS))).toBe("binding_moved");
    expect(await actionOf(db, action.id)).toEqual(action);
    expect(writes).toEqual([]);
  });

  test("a connected pass is recorded as advice while the plan gate passes on its instruments", async () => {
    const db = await starterWithPendingAssessment();
    const { action } = await pendingAssessment(db);
    const bound = await readStudioPlanBound(db, ADDRESS, { productionId: PRODUCTION, principal: AGENT });

    expect(await completeStudioPlanAssessment(db, ADDRESS, completion(action.id, bound.challengeId), COMPLETE_OPTIONS)).toEqual({ actionId: action.id, result: "pass" });

    const finished = await actionOf(db, action.id);
    expect(finished.status).toBe("succeeded");
    const stored = resultOf(finished);
    expect(stored.result).toBe("pass");
    expect(stored.evidenceId).toBe(action.id);
    expect(stored.instrumentAvailable).toBe(true);
    expect(stored.actor).toEqual({ kind: "agent", clientId: AGENT.clientId, onBehalfOf: ACCOUNT });
    expect(stored.detail).toMatch(/^agent read read_[0-9a-f]{32}$/);
    const readId = stored.detail.slice("agent read ".length);
    const details = await readStudioAgentReadDetails(db, ADDRESS, readId);
    expect(details?.work).toBeNull();
    expect(details?.read).toMatchObject({
      workId: null, text: completion(action.id, bound.challengeId).summary,
      answerDigest: studioDigest({ outcome: "pass", summary: completion(action.id, bound.challengeId).summary, evidence: completion(action.id, bound.challengeId).evidence }),
      assessmentDigest: studioDigest({
        schema: "studio-plan-assessment-v1", actionId: action.id, challengeId: bound.challengeId,
        outcome: "pass", summary: completion(action.id, bound.challengeId).summary,
        evidence: completion(action.id, bound.challengeId).evidence, principal: AGENT,
      }),
      executor: { kind: "connected", clientId: AGENT.clientId },
    });

    const recorded = (await runOf(db)).evidence.filter((item) => item.gate === "plan" && item.authority === "agent");
    expect(recorded.length).toBe(1);
    expect(recorded[0]!.evidenceId).toBe(action.id);
    expect(recorded[0]!.result).toBe("pass");
    expect(recorded[0]!.instrumentAvailable).toBe(true);
    expect(recorded[0]!.decides).toBe(false);
    expect(await planGateStatus(db)).toBe("passed");
  });

  test("legacy completion hashes the received summary before text normalization", async () => {
    const db = await starterWithPendingAssessment();
    const { action } = await pendingAssessment(db);
    const bound = await readStudioPlanBound(db, ADDRESS, { productionId: PRODUCTION, principal: AGENT });
    const request = completion(action.id, bound.challengeId, { summary: "One\u2014two." });
    await completeStudioPlanAssessment(db, ADDRESS, request, COMPLETE_OPTIONS);
    const id = resultOf(await actionOf(db, action.id)).detail.slice("agent read ".length);
    const details = await readStudioAgentReadDetails(db, ADDRESS, id);
    expect(details?.read.text).toBe("One, two.");
    expect(details?.read.answerDigest).toBe(studioDigest({ outcome: request.outcome, summary: request.summary, evidence: request.evidence }));
    expect(details?.work).toBeNull();
  });

  test("a connected rejection is recorded as advice and does not fail the plan gate", async () => {
    const db = await starterWithPendingAssessment();
    const { action } = await pendingAssessment(db);
    const bound = await readStudioPlanBound(db, ADDRESS, { productionId: PRODUCTION, principal: AGENT });

    expect(await completeStudioPlanAssessment(db, ADDRESS, completion(action.id, bound.challengeId, { outcome: "reject" }), COMPLETE_OPTIONS)).toEqual({ actionId: action.id, result: "fail" });

    expect(resultOf(await actionOf(db, action.id)).result).toBe("fail");
    expect((await runOf(db)).evidence.find((item) => item.gate === "plan" && item.authority === "agent")?.result).toBe("fail");
    expect((await runOf(db)).evidence.find((item) => item.gate === "plan" && item.authority === "agent")?.decides).toBe(false);
    expect(await planGateStatus(db)).toBe("passed");
  });

  test("an inconclusive connected read is recorded as advice and leaves the plan gate unchanged", async () => {
    const db = await starterWithPendingAssessment();
    const { action } = await pendingAssessment(db);
    const bound = await readStudioPlanBound(db, ADDRESS, { productionId: PRODUCTION, principal: AGENT });

    expect(await completeStudioPlanAssessment(db, ADDRESS, completion(action.id, bound.challengeId, { outcome: "inconclusive" }), COMPLETE_OPTIONS)).toEqual({ actionId: action.id, result: "held" });

    expect(resultOf(await actionOf(db, action.id)).result).toBe("env_blocked");
    expect((await runOf(db)).evidence.find((item) => item.gate === "plan" && item.authority === "agent")?.result).toBe("env_blocked");
    expect((await runOf(db)).evidence.find((item) => item.gate === "plan" && item.authority === "agent")?.decides).toBe(false);
    expect(await planGateStatus(db)).toBe("passed");
  });

  test("the plan passes before an optional read, and either read remains visible without deciding", async () => {
    for (const outcome of ["pass", "reject"] as const) {
      const db = await starterWithPendingAssessment();
      await db.transaction(async (tx) => { tx.set(studioTitlePath(ACCOUNT, PRODUCTION), { format: STUDIO_TITLE_FORMAT, title: "Plan test" }); });
      expect(await planGateStatus(db)).toBe("passed");
      const { action } = await pendingAssessment(db);
      const bound = await readStudioPlanBound(db, ADDRESS, { productionId: PRODUCTION, principal: AGENT });
      await completeStudioPlanAssessment(db, ADDRESS, completion(action.id, bound.challengeId, { outcome }), COMPLETE_OPTIONS);
      expect(await planGateStatus(db)).toBe("passed");
      const evidence = (await runOf(db)).evidence.find((item) => item.gate === "plan" && item.authority === "agent");
      expect(evidence?.decides).toBe(false);
      expect(evidence?.result).toBe(outcome === "pass" ? "pass" : "fail");
      const view = await readStudioStageView({ db, isProven, clock, leaseMs: LEASE_MS, maxClockSkewMs: SKEW_MS, agentReadiness: fixedAgentReadiness(), interpreter: null }, ADDRESS, PERSON, "script-review",
        { reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] }, hasPasskey: false, timeZone: "UTC" });
      expect(view.agents[0]?.status).toBe("pending");
      expect(view.agents[0]?.read).toBe(`${outcome === "pass" ? "No concerns." : "Raised a concern."} ${completion(action.id, bound.challengeId).summary} This check does not decide yet: it has no confirmed examples. A person is the check here.`);
      expect(view.agents[0]?.detail.source).toContain(`plan-check (${EVIDENCE_DIGEST})`);
    }
  });

  test("a stale challenge after a new plan revision is refused as stale_challenge and writes nothing", async () => {
    const db = await starterWithPendingAssessment();
    const first = await readStudioPlanBound(db, ADDRESS, { productionId: PRODUCTION, principal: AGENT });

    await reviseScript(db, "The room is very bright.");
    await advanceStudio(db, ADDRESS, RUNTIME);
    const second = await readStudioPlanBound(db, ADDRESS, { productionId: PRODUCTION, principal: AGENT });
    expect(second.actionId).not.toBe(first.actionId);
    expect(second.challengeId).not.toBe(first.challengeId);

    const writes: string[] = [];
    expect(await refusalOf(completeStudioPlanAssessment(recording(db, writes), ADDRESS, completion(second.actionId, first.challengeId), COMPLETE_OPTIONS))).toBe("stale_challenge");
    expect(writes).toEqual([]);
    expect((await actionOf(db, second.actionId)).status).toBe("pending");
  });

  test("a binding that moved before the loop ran is refused as binding_moved and writes nothing", async () => {
    const db = await starterWithPendingAssessment();
    const { action } = await pendingAssessment(db);
    const bound = await readStudioPlanBound(db, ADDRESS, { productionId: PRODUCTION, principal: AGENT });
    await reviseScript(db, "The room is very bright.");

    const writes: string[] = [];
    expect(await refusalOf(completeStudioPlanAssessment(recording(db, writes), ADDRESS, completion(action.id, bound.challengeId), COMPLETE_OPTIONS))).toBe("binding_moved");
    expect(writes).toEqual([]);
    expect((await actionOf(db, action.id)).status).toBe("pending");
  });

  test("an agent of another account is refused as not_owner and writes nothing", async () => {
    const db = await starterWithPendingAssessment();
    const { action } = await pendingAssessment(db);
    const bound = await readStudioPlanBound(db, ADDRESS, { productionId: PRODUCTION, principal: AGENT });

    const writes: string[] = [];
    expect(await refusalOf(completeStudioPlanAssessment(recording(db, writes), ADDRESS, completion(action.id, bound.challengeId, { principal: OTHER_AGENT }), COMPLETE_OPTIONS))).toBe("not_owner");
    expect(writes).toEqual([]);
    expect((await actionOf(db, action.id)).status).toBe("pending");
  });

  test("a second complete is refused as already_completed and writes nothing", async () => {
    const db = await starterWithPendingAssessment();
    const { action } = await pendingAssessment(db);
    const bound = await readStudioPlanBound(db, ADDRESS, { productionId: PRODUCTION, principal: AGENT });
    await completeStudioPlanAssessment(db, ADDRESS, completion(action.id, bound.challengeId), COMPLETE_OPTIONS);
    const before = await actionOf(db, action.id);

    const writes: string[] = [];
    expect(await refusalOf(completeStudioPlanAssessment(recording(db, writes), ADDRESS, completion(action.id, bound.challengeId, { outcome: "reject" }), COMPLETE_OPTIONS))).toBe("already_completed");
    expect(writes).toEqual([]);
    expect(await actionOf(db, action.id)).toEqual(before);
  });

  test("an outcome outside the three is refused as invalid_outcome and writes nothing", async () => {
    const db = await starterWithPendingAssessment();
    const { action } = await pendingAssessment(db);
    const bound = await readStudioPlanBound(db, ADDRESS, { productionId: PRODUCTION, principal: AGENT });

    const writes: string[] = [];
    expect(await refusalOf(completeStudioPlanAssessment(recording(db, writes), ADDRESS, completion(action.id, bound.challengeId, { outcome: "approve" as never }), COMPLETE_OPTIONS))).toBe("invalid_outcome");
    expect(writes).toEqual([]);
    expect((await actionOf(db, action.id)).status).toBe("pending");
  });

  test("an evidence digest that is not sha256 followed by 64 hex characters is refused as invalid_outcome and writes nothing", async () => {
    const db = await starterWithPendingAssessment();
    const { action } = await pendingAssessment(db);
    const bound = await readStudioPlanBound(db, ADDRESS, { productionId: PRODUCTION, principal: AGENT });

    const writes: string[] = [];
    expect(await refusalOf(completeStudioPlanAssessment(recording(db, writes), ADDRESS, completion(action.id, bound.challengeId, { evidence: [{ id: "plan-check", digest: "not-a-digest" }] }), COMPLETE_OPTIONS))).toBe("invalid_outcome");
    expect(writes).toEqual([]);
  });

  test("an action id that is not a plan assessment of the production is refused as not_found and writes nothing", async () => {
    const db = await starterWithPendingAssessment();
    const { action } = await pendingAssessment(db);
    const bound = await readStudioPlanBound(db, ADDRESS, { productionId: PRODUCTION, principal: AGENT });

    const writes: string[] = [];
    expect(await refusalOf(completeStudioPlanAssessment(recording(db, writes), ADDRESS, completion("no-such-action", bound.challengeId), COMPLETE_OPTIONS))).toBe("not_found");
    expect(writes).toEqual([]);
    expect((await actionOf(db, action.id)).status).toBe("pending");
  });

  test("when a loop runtime is given, the loop runs after the verdict and enqueues no further plan assessment", async () => {
    const db = await starterWithPendingAssessment();
    const { action } = await pendingAssessment(db);
    const bound = await readStudioPlanBound(db, ADDRESS, { productionId: PRODUCTION, principal: AGENT });

    await completeStudioPlanAssessment(db, ADDRESS, completion(action.id, bound.challengeId), { ...COMPLETE_OPTIONS, loop: { ...RUNTIME, agentReadiness: fixedAgentReadiness() } });

    const planAgentActions = (await outstandingStudioActions(db, ADDRESS)).filter((item) => item.kind === STUDIO_GATE_ACTION_KIND && payloadOf(item).gate === "plan");
    expect(planAgentActions).toEqual([]);
    expect(await planGateStatus(db)).toBe("passed");
  });

  test("a completed agent read resumes the intent loop after its result is recorded", async () => {
    const db = await starterWithPendingAssessment();
    const { action } = await pendingAssessment(db);
    const bound = await readStudioPlanBound(db, ADDRESS, { productionId: PRODUCTION, principal: AGENT });
    const readsAfterFinish: string[] = [];
    let finished = false;
    const traced: StateDatabase = {
      get: <T>(path: string) => {
        if (finished) readsAfterFinish.push(path);
        return db.get<T>(path);
      },
      listActions: db.listActions.bind(db),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body({
        get: tx.get.bind(tx),
        create: tx.create.bind(tx),
        set: <V>(path: string, value: V) => {
          if (path === hostedActionPath(ACCOUNT, action.id) && typeof value === "object" && value !== null && "status" in value && value.status === "succeeded") finished = true;
          tx.set(path, value);
        },
        delete: tx.delete.bind(tx),
      })),
    };
    const acts: StudioAct[] = [];
    const agentActs: StudioAct[] = [];
    const steps = STUDIO_AFTER_ACT_STEPS as unknown as Array<(typeof STUDIO_AFTER_ACT_STEPS)[number]>;
    steps.push({ name: "agent", run: async (_rt, _address, act) => { agentActs.push(act); } });
    steps.push({ name: "production", run: async (_rt, _address, act) => { acts.push(act); } });
    try {
      await completeStudioPlanAssessment(traced, ADDRESS, completion(action.id, bound.challengeId), { ...COMPLETE_OPTIONS, loop: { ...RUNTIME, agentReadiness: fixedAgentReadiness() } });
      expect(readsAfterFinish).toContain(hostedProductionPath(ACCOUNT, PRODUCTION));
      expect(await planGateStatus(db)).toBe("passed");
      expect(acts).toEqual([{ kind: "plan_assessed", actionId: action.id }]);
      expect(agentActs).toEqual([]);
    } finally {
      steps.pop();
      steps.pop();
    }
  });
});

describe("an agent is never the actor of a human decision (L87, L26)", () => {
  test("the eligibility of an agent principal is null for every stage, and a decision by one is refused and writes nothing", async () => {
    const db = await starterWithPendingAssessment();
    const policy = await readStudioPolicy(db, ADDRESS);
    for (const stage of ["board", "plan", "screening", "still", "escalation", "cut", "package"] as const) {
      expect(studioEligibility(policy, AGENT, stage, ACCOUNT)).toBeNull();
    }

    const writes: string[] = [];
    expect(await refusalOf(prepareStudioDecision(recording(db, writes), ADDRESS, { actor: AGENT, version: 1, decision: { value: "approve" } }, { clock }))).toBe("not_found");
    expect(writes).toEqual([]);
  });
});
