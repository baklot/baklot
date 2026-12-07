import { studioGateControlsDir } from '../../src/hosted/studio/pack/load.ts';
import { randomUUID } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../../core/src/measurability.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../src/hosted/artifact-grants.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { ProductionRepository, hostedAccountKey, hostedActionPath, hostedProductionPath, type Action, type Json, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { INTENT_UNIT, studioDigest, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { loadStudioArtifacts, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { gateStatusOf, enqueueStudioGateAction, loadStudioBindingState, readStudioWorkflow, recompileStudioPlan, replanStudioProduction, startStudioIntent, StudioControllerRefused, StudioIntentBindingChanged } from "../../src/hosted/studio/controller.ts";
import { loadStudioRun, outstandingStudioActions, readStudioHead, readStudioPlanPointer } from "../../src/hosted/studio/controller-core.ts";
import { studioArtifactInputDigest, studioGateBinding } from "../../src/hosted/studio/graph.ts";
import { advanceStudio, prepareStudioIntentContinuation, refreshStudioChecks, resumeStudioInstrumentGates, runStudioGate, type StudioAdvance, type StudioAdvancedAction, type StudioAdvanceRuntime } from "../../src/hosted/studio/loop.ts";
import { readStudioLayerArtifact, SERIES_BIBLE_ID, writeStudioLayerArtifacts } from "../../src/hosted/studio/scope-store.ts";
import { STUDIO_STARTER, seedStudioStarter, studioStarterPolicy } from "../../src/hosted/studio/starter.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { completeStudioPlanAssessment, readStudioPlanBound } from "../../src/hosted/studio/plan-assessment.ts";
import { prepareStudioGreenlight, readStudioGreenlightView, recordStudioGreenlight } from "../../src/hosted/studio/greenlight.ts";
import { loadStudioReviewState } from "../../src/hosted/studio/review.ts";
import { STUDIO_RESUME_HOLD_FORMAT, readStudioReviewedRelease, studioResumeActPath, studioResumeHoldPath, type StudioResumeHold } from "../../src/hosted/studio/resume-hold.ts";
import { deliverStudioJournalAct } from "../../src/hosted/studio/act-journal.ts";
import { prepareStudioActJournal, readStudioActJournal, studioActJournalPath } from "../../src/hosted/studio/act-journal-store.ts";
import { nudgeStudioWork, readStudioOpenWork, type StudioWorkRuntime } from "../../src/hosted/studio/work-index.ts";
import { markStudioOpenWork } from "../../src/hosted/studio/open-work-index.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { noteStates, readStageBinding, readStageCalls, readStageCallsHead, readStageNoteSends, readStageNotes, readStageNotesHead, recordStageCall, stageCallFence, stageCallState, stageViewDigest } from "../../src/hosted/studio/stage-calls.ts";
import { fixedAgentReadiness } from "./fixtures/readiness-port.ts";
import { STUDIO_INSTRUMENTS, type StudioInstrumentEntry } from "../../src/hosted/studio/instruments/index.ts";

/**
 * Phase D slice B6: the studio loop and its executor, on the starter (the production the create screen makes) in
 * MemoryStateDatabase. The instruments run for real: the plan's measures and the generated release are the ones the
 * process ships. No network, no spend, and no agent: the plan assessment is left pending unless a test completes it.
 */

const ACCOUNT = "acct_loop_owner";
const PRODUCTION = "studio-loop-starter";
const ADDRESS = { accountId: ACCOUNT, productionId: PRODUCTION };
const SERIES_ID = STUDIO_STARTER.series.seriesId;
const PERSON = { kind: "person" as const, accountId: ACCOUNT };
const SKEW_MS = 1_000;
const LEASE_MS = 60_000;
const START_MS = Date.UTC(2026, 10, 12, 9, 0, 0);
const isProven = createIsProvenFromRegistry(loadControlsRegistry(studioGateControlsDir()));

/** The clock every test reads. A test moves it forward to expire a lease. */
let now = START_MS;
const clock = () => now;
const RUNTIME: StudioAdvanceRuntime = { isProven, clock, leaseMs: LEASE_MS, maxClockSkewMs: SKEW_MS };
const OPTIONS = { release: STUDIO_GATE_RELEASE(), clock, maxClockSkewMs: SKEW_MS };

/** A store that records every create and set by path, so a test can show what a call wrote and in what order. */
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

/** The starter, commissioned and seeded, and nothing else: no plan revision, no intent. */
async function seededStarter(): Promise<MemoryStateDatabase> {
  const db = new MemoryStateDatabase();
  await seedStudioStarter(db, ADDRESS, PERSON, { clock });
  return db;
}

/** One pending or finished action of the production, by gate and authority, from the store. */
async function actionOf(db: StateDatabase, actionId: string): Promise<Action> {
  const action = await db.get<Action>(hostedActionPath(ACCOUNT, actionId));
  if (action === null) throw new Error(`action ${actionId} is absent`);
  return action;
}

/** The action stored at one path. */
async function actionAt(db: StateDatabase, path: string): Promise<Action> {
  const action = await db.get<Action>(path);
  if (action === null) throw new Error(`no action at `);
  return action;
}

/** Every outstanding action of the production, read from the store. */
async function outstanding(db: StateDatabase): Promise<Action[]> {
  return outstandingStudioActions(db, ADDRESS);
}

/** The result a finished gate action stored, typed as the test reads it. */
function resultOf(action: Action): OutcomeView {
  return action.result as unknown as OutcomeView;
}

/** A finished instrument action's stored outcome, as the executor records it. */
interface OutcomeView {
  result: string;
  detail: string;
  instrumentAvailable: boolean;
  checks: { instrument: string; check: string; result: string; reasons: string[] }[];
  notRequired: { instrument: string; form: string }[];
}

/** The step of the call's action list that matches, or undefined. */
function stepOf(result: StudioAdvance, gate: string, authority: string, step: string): StudioAdvancedAction | undefined {
  return result.actions.find((item) => item.gate === gate && item.authority === authority && item.step === step);
}

/** Replaces the script's first line text, the way a person's edit does (the starter script is authored by the starter). */
async function reviseScript(db: StateDatabase, note: string): Promise<void> {
  const script = (await loadStudioArtifacts(db, ADDRESS)).find((artifact) => artifact.artifactId === "script")!;
  const content = script.content as Record<string, Json>;
  const lines = content.lines as { id: string; beatId: string; text: string }[];
  const edited = { ...content, lines: [{ ...lines[0]!, text: `${lines[0]!.text} ${note}` }, ...lines.slice(1)] };
  await writeStudioArtifact(db, { lineage: { from: "human_input" }, accountId: ACCOUNT, productionId: PRODUCTION, artifactId: "script", type: "script", baseRevision: script.revision, content: edited, author: PERSON, origin: "human_edit", summary: note }, { clock });
}

/** The series bible with one description changed: the same bible, a different revision. */
function revisedBible(): Json {
  return JSON.parse(JSON.stringify(STUDIO_STARTER.series.bible).replace("Track laid from the foot", "Track laid, revised, from the foot")) as Json;
}

describe("advanceStudio on a new production", () => {
  test("on a new production the plan and board instruments decide, while one agent action remains pending", async () => {
    const db = await seededStarter();
    const writes: string[] = [];
    const result = await advanceStudio(recording(db, writes), ADDRESS, RUNTIME);

    expect(result.intentStarted).toBe(true);
    expect(result.planRevision).toBe(1);
    expect(result.waiting).toEqual([]);
    expect(result.actions.map((item) => `${item.gate}:${item.authority}:${item.step}`)).toEqual([
      "plan:instrument:enqueued",
      "plan:instrument:finished",
      "board:instrument:enqueued",
      "board:instrument:finished",
      "plan:agent:enqueued",
    ]);
    expect(stepOf(result, "plan", "instrument", "finished")?.result).toBe("pass");
    expect(stepOf(result, "board", "instrument", "finished")?.result).toBe("pass");

    // The agent action is created after the plan instrument's finish: the instruments were not blocked by it.
    const planFinish = writes.indexOf(`set ${hostedActionPath(ACCOUNT, stepOf(result, "plan", "instrument", "enqueued")!.actionId)}`);
    const agentCreate = writes.indexOf(`create ${hostedActionPath(ACCOUNT, stepOf(result, "plan", "agent", "enqueued")!.actionId)}`);
    expect(planFinish).toBeGreaterThan(-1);
    expect(agentCreate).toBeGreaterThan(planFinish);

    const view = await readStudioWorkflow(db, ADDRESS, { release: STUDIO_GATE_RELEASE() });
    expect(gateStatusOf(view.graph!, "intent", "plan")).toBe("passed");
    expect(gateStatusOf(view.graph!, "intent", "board")).toBe("passed");

    // One agent action, pending and unclaimed, bound to the plan gate's live binding (L87: the loop never claims it).
    const pending = await outstanding(db);
    expect(pending.length).toBe(1);
    const agent = pending[0]!;
    expect(agent.status).toBe("pending");
    expect(agent.owner).toBeNull();
    const payload = agent.payload as unknown as { gate: string; authority: string; binding: unknown };
    expect(payload.gate).toBe("plan");
    expect(payload.authority).toBe("agent");
    const bound = studioGateBinding(await loadStudioBindingState(db, ADDRESS, STUDIO_GATE_RELEASE()), INTENT_UNIT, "plan", "agent");
    expect(bound.ok).toBe(true);
    if (!bound.ok) throw new Error(bound.reasons.join("; "));
    expect(payload.binding).toEqual(bound.binding);
  });

  test("on the starter, the plan action runs its applicable instruments, lists claim-integrity not required for episodic, and never runs it", async () => {
    const db = await seededStarter();
    const result = await advanceStudio(db, ADDRESS, RUNTIME);
    const planAction = await actionOf(db, stepOf(result, "plan", "instrument", "finished")!.actionId);
    const outcome = resultOf(planAction);

    expect(outcome.result).toBe("pass");
    expect(outcome.instrumentAvailable).toBe(true);
    expect([...new Set(outcome.checks.map((check) => check.instrument))].sort()).toEqual(["authoring-checks", "canon-guard", "intro-conformance", "plan-preflight", "plan-preflight-new-checks", "series-inheritance-digest", "shared-inheritance-digest"]);
    expect(outcome.checks.every((check) => check.result === "pass")).toBe(true);
    expect(outcome.notRequired).toEqual([{ instrument: "claim-integrity", form: "episodic" }]);
    expect(outcome.checks.some((check) => check.instrument === "claim-integrity")).toBe(false);
  });

  test("a second call writes nothing", async () => {
    const db = await seededStarter();
    await advanceStudio(db, ADDRESS, RUNTIME);
    const writes: string[] = [];
    const second = await advanceStudio(recording(db, writes), ADDRESS, RUNTIME);

    expect(writes).toEqual([]);
    expect(second.passes).toBe(1);
    expect(second.actions).toEqual([]);
    expect(second.waiting).toEqual([]);
  });

  test("the plan assessment is never claimed by the loop, and the agent action of a live binding stays pending across calls", async () => {
    const db = await seededStarter();
    const first = await advanceStudio(db, ADDRESS, RUNTIME);
    const agentId = stepOf(first, "plan", "agent", "enqueued")!.actionId;
    await advanceStudio(db, ADDRESS, RUNTIME);
    const agent = await actionOf(db, agentId);
    expect(agent.status).toBe("pending");
    expect(agent.owner).toBeNull();
    expect(agent.epoch).toBe(0);
  });
});

describe("advanceStudio after a change", () => {
  test("after a script revision, the pending agent action finishes binding_moved, instruments rerun, and one new agent action is enqueued", async () => {
    const db = await seededStarter();
    const first = await advanceStudio(db, ADDRESS, RUNTIME);
    const oldAgent = stepOf(first, "plan", "agent", "enqueued")!.actionId;
    const boardBefore = (await readStudioWorkflow(db, ADDRESS, { release: STUDIO_GATE_RELEASE() })).bindings.board;

    await reviseScript(db, "The room is very bright.");
    const second = await advanceStudio(db, ADDRESS, RUNTIME);

    expect(second.planRevision).toBe(2);
    expect(second.waiting).toEqual([]);
    expect(stepOf(second, "plan", "agent", "finished")).toEqual({ actionId: oldAgent, gate: "plan", authority: "agent", step: "finished", result: "env_blocked" });
    const finished = await actionOf(db, oldAgent);
    expect(finished.status).toBe("succeeded");
    expect(resultOf(finished).detail.startsWith("binding_moved")).toBe(true);

    expect(stepOf(second, "plan", "instrument", "finished")?.result).toBe("pass");
    const newAgents = second.actions.filter((item) => item.gate === "plan" && item.authority === "agent" && item.step === "enqueued");
    expect(newAgents.length).toBe(1);
    expect(newAgents[0]!.actionId).not.toBe(oldAgent);

    const view = await readStudioWorkflow(db, ADDRESS, { release: STUDIO_GATE_RELEASE() });
    expect(gateStatusOf(view.graph!, "intent", "plan")).toBe("passed");
    // The board binding did not move, so its evidence is current and no board action runs again.
    expect(studioDigest(view.bindings.board)).toBe(studioDigest(boardBefore));
    expect(second.actions.some((item) => item.gate === "board")).toBe(false);
  });

  test("a write to the production's series after a plan instrument action was bound leaves that evidence stale, and the next pass reruns the instruments", async () => {
    const db = await seededStarter();
    const first = await advanceStudio(db, ADDRESS, RUNTIME);
    const planRun = stepOf(first, "plan", "instrument", "enqueued")!.actionId;
    const bible = (await readStudioLayerArtifact(db, ACCOUNT, { kind: "project", projectId: SERIES_ID }, SERIES_BIBLE_ID))!;
    await writeStudioLayerArtifacts(db, ACCOUNT, [{ lineage: { from: "human_input" }, layer: { kind: "project", projectId: SERIES_ID }, artifactId: SERIES_BIBLE_ID, type: "series-state", baseRevision: bible.pointer.revision, content: revisedBible(), author: PERSON, origin: "human_edit", summary: "Revise the bible" }], { clock });

    const stale = await readStudioWorkflow(db, ADDRESS, { release: STUDIO_GATE_RELEASE() });
    expect(gateStatusOf(stale.graph!, "intent", "plan")).toBe("stale");

    const second = await advanceStudio(db, ADDRESS, RUNTIME);
    expect(second.waiting).toEqual([]);
    const rerun = stepOf(second, "plan", "instrument", "enqueued");
    expect(rerun).toBeDefined();
    expect(rerun!.actionId).not.toBe(planRun);
    expect(stepOf(second, "plan", "instrument", "finished")?.result).toBe("pass");
    const view = await readStudioWorkflow(db, ADDRESS, { release: STUDIO_GATE_RELEASE() });
    expect(gateStatusOf(view.graph!, "intent", "plan")).toBe("passed");
  });

  test("an action whose binding moved finishes binding_moved, and the live binding runs next", async () => {
    const db = new MemoryStateDatabase();
    await seedStudioStarter(db, ADDRESS, PERSON, { clock });
    await recompileStudioPlan(db, ADDRESS, { clock });
    await startStudioIntent(db, ADDRESS, { clock });
    const queued = await enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate: "plan", authority: "instrument" }, OPTIONS);

    await reviseScript(db, "Revised before the instrument ran.");
    const result = await advanceStudio(db, ADDRESS, RUNTIME);

    const moved = await actionOf(db, queued.action.id);
    expect(moved.status).toBe("succeeded");
    expect(resultOf(moved).detail.startsWith("binding_moved")).toBe(true);
    expect(stepOf(result, "plan", "instrument", "finished")).toEqual({ actionId: queued.action.id, gate: "plan", authority: "instrument", step: "finished", result: "env_blocked" });
    const live = result.actions.filter((item) => item.gate === "plan" && item.authority === "instrument" && item.step === "enqueued");
    expect(live.length).toBe(1);
    expect(live[0]!.actionId).not.toBe(queued.action.id);
    expect((await actionOf(db, live[0]!.actionId)).status).toBe("succeeded");
  });

  test("an action left running with an expired lease is claimed and finished by the next call", async () => {
    const db = new MemoryStateDatabase();
    await seedStudioStarter(db, ADDRESS, PERSON, { clock });
    await recompileStudioPlan(db, ADDRESS, { clock });
    await startStudioIntent(db, ADDRESS, { clock });
    const queued = await enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate: "plan", authority: "instrument" }, OPTIONS);
    const lease = await new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: SKEW_MS, clock }).claim(PRODUCTION, queued.action.id, queued.production.revision, "crashed-runner", "crashed-1", 10_000);
    expect(lease).not.toBeNull();
    now += 60_000;

    const result = await advanceStudio(db, ADDRESS, RUNTIME);
    expect(stepOf(result, "plan", "instrument", "finished")).toEqual({ actionId: queued.action.id, gate: "plan", authority: "instrument", step: "finished", result: "pass" });
    expect((await actionOf(db, queued.action.id)).status).toBe("succeeded");
  });
});

describe("advanceStudio's scope", () => {
  test("advanceStudio writes no run status for a gate whose policy lists only the human authority", async () => {
    const db = await seededStarter();
    await advanceStudio(db, ADDRESS, RUNTIME);

    const head = (await readStudioHead(db, ADDRESS))!;
    const run = await loadStudioRun(db, ADDRESS, head);
    const gates = run.run.stations.flatMap((station) => station.units.flatMap((unit) => Object.keys(unit.gates)));
    expect(gates).not.toContain("greenlight");
    expect(gates.sort()).toEqual(["board", "plan"]);

    const view = await readStudioWorkflow(db, ADDRESS, { release: STUDIO_GATE_RELEASE() });
    expect(gateStatusOf(view.graph!, "intent", "greenlight")).toBe("pending");
  });

  test("animatic and screening stay pending with no action", async () => {
    const db = await seededStarter();
    const writes: string[] = [];
    await advanceStudio(recording(db, writes), ADDRESS, RUNTIME);
    const created = await Promise.all(writes.filter((write) => write.startsWith("create ") && write.includes("/actions/")).map((write) => actionAt(db, write.slice("create ".length))));
    expect([...new Set(created.map((action) => (action.payload as unknown as { gate: string }).gate))].sort()).toEqual(["board", "plan"]);
    expect(created.some((action) => action.kind === "studio.generate")).toBe(false);
  });

  test("animatic checks become due only after their input is current", async () => {
    for (const current of [false, true]) {
      const db = await seededStarter();
      await recompileStudioPlan(db, ADDRESS, { clock });
      const binding = await loadStudioBindingState(db, ADDRESS, STUDIO_GATE_RELEASE());
      const inputs = studioArtifactInputDigest(binding, "animatic");
      if (!inputs.ok) throw new Error(inputs.reasons.join("; "));
      const digest = studioDigest({ sample: "animatic" });
      await db.transaction(async (tx) => {
        tx.create(hostedArtifactPath(ACCOUNT, digest), { digest, mediaType: "video/mp4", bytes: 10, verifiedAtMs: now });
        tx.create(hostedArtifactProductionGrantPath(ACCOUNT, digest, PRODUCTION), { digest, productionId: PRODUCTION });
      });
      await writeStudioArtifact(db, { lineage: { from: "no_recording_content" },
        ...ADDRESS, artifactId: "animatic", type: "animatic", baseRevision: null, content: null,
        digest, author: { kind: "system", component: "studio.compose" }, origin: "transform",
        inputs: [], inputDigest: current ? inputs.digest : studioDigest("outdated inputs"), summary: "Animatic fixture"
      }, { clock });
      const result = await advanceStudio(db, ADDRESS, RUNTIME);
      const gates = result.actions.filter((action) => action.step === "enqueued").map((action) => action.gate);
      expect(gates.includes("animatic")).toBe(current);
      expect(gates.includes("screening")).toBe(current);
      expect(gates).toContain("plan");
      expect(gates).toContain("board");
    }
  });

  test("an outbox-v2 production is refused and nothing is written", async () => {
    const db = new MemoryStateDatabase();
    const outbox = new ProductionRepository(db, "acct_outbox", { maxClockSkewMs: SKEW_MS, clock });
    await outbox.create("outbox-production", { stateFormat: "immutable-pages-v1", controllerConfig: {} });
    const writes: string[] = [];
    let refused: unknown = null;
    try {
      await advanceStudio(recording(db, writes), { accountId: "acct_outbox", productionId: "outbox-production" }, RUNTIME);
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(StudioControllerRefused);
    expect(writes).toEqual([]);
  });

  test("no write goes under operations/, operationAdmissions/ or reservations/, and no studio.generate action is created", async () => {
    const db = await seededStarter();
    const writes: string[] = [];
    await advanceStudio(recording(db, writes), ADDRESS, RUNTIME);
    expect(writes.length).toBeGreaterThan(0);
    for (const write of writes) {
      expect(write).not.toMatch(/\/(operations|operationAdmissions|reservations)\//);
    }
    const created = writes.filter((write) => write.startsWith("create ") && write.includes("/actions/"));
    expect(created.length).toBe(3);
  });
});

describe("refreshStudioChecks", () => {
  test("a release change reruns stale free instruments once and leaves the person's decision current", async () => {
    const db = await seededStarter();
    await advanceStudio(db, ADDRESS, RUNTIME);
    const principal = { kind: "agent" as const, clientId: "refresh-reader", onBehalfOf: ACCOUNT };
    const bound = await readStudioPlanBound(db, ADDRESS, { productionId: PRODUCTION, principal });
    await completeStudioPlanAssessment(db, ADDRESS, {
      productionId: PRODUCTION, actionId: bound.actionId, challengeId: bound.challengeId,
      outcome: "pass", summary: "The plan was read.", evidence: [{ id: "plan", digest: studioDigest(bound.binding) }], principal
    },
      { clock, leaseMs: LEASE_MS, maxClockSkewMs: SKEW_MS });
    const view = await readStudioGreenlightView(db, ADDRESS, STUDIO_GATE_RELEASE());
    if (!view.ok) throw new Error(view.reasons.join("; "));
    const prepared = await prepareStudioGreenlight(db, ADDRESS, { actor: PERSON, release: STUDIO_GATE_RELEASE(), viewingDigest: view.digest }, { clock });
    const decisions = await recordStudioGreenlight(db, ADDRESS, { challengeId: prepared.challengeId, actor: PERSON, response: null },
      { verifier: { async verify() { return { credentialId: "refresh-credential" }; } }, release: STUDIO_GATE_RELEASE(), clock });
    const beforeReviews = await loadStudioReviewState(db, ADDRESS);
    const board = STUDIO_GATE_RELEASE().instruments["board-index"]!;
    const release = {
      ...STUDIO_GATE_RELEASE(), instruments: {
        ...STUDIO_GATE_RELEASE().instruments, "board-index": {
          ...board, implementationDigest: studioDigest("new implementation"), controls: { ...board.controls, document: studioDigest("new controls") },
        }
      }
    };
    const refreshed = await refreshStudioChecks(db, ADDRESS, { ...RUNTIME, release });
    expect(refreshed.actions.map((item) => `${item.gate}:${item.authority}:${item.step}`)).toEqual(["board:instrument:enqueued", "board:instrument:finished"]);
    expect(await loadStudioReviewState(db, ADDRESS)).toEqual(beforeReviews);
    expect(decisions[0]?.decision).toBe("approve");
    const afterView = await readStudioWorkflow(db, ADDRESS, { release });
    expect(gateStatusOf(afterView.graph!, "intent", "greenlight")).toBe("passed");
    const beforeHead = await readStudioHead(db, ADDRESS);
    const beforeProduction = await db.get(hostedProductionPath(ACCOUNT, PRODUCTION));
    const again = await refreshStudioChecks(db, ADDRESS, { ...RUNTIME, release });
    expect(again.actions).toEqual([]);
    expect(await readStudioHead(db, ADDRESS)).toEqual(beforeHead);
    expect(await db.get(hostedProductionPath(ACCOUNT, PRODUCTION))).toEqual(beforeProduction);
    expect(await outstanding(db)).toEqual([]);
  });
});

describe("intent continuation preview", () => {
  test("a production without an engine, existing plan, or compilable plan cannot create intent gates", async () => {
    now = START_MS;
    const db = new MemoryStateDatabase();
    await commissionStudioProduction(db, { ...ADDRESS, budgetLimitMicros: 0, policy: studioStarterPolicy(PRODUCTION, PERSON, new Date(now).toISOString()) }, { clock });
    const writes: string[] = [];
    let measurements = 0;
    const runtime: StudioRuntime = {
      db: recording(db, writes), clock, leaseMs: LEASE_MS, maxClockSkewMs: SKEW_MS,
      isProven, interpreter: null, agentReadiness: fixedAgentReadiness(),
      measure: { async measure() { measurements++; return { unavailable: "not called" }; } },
    };
    const preview = await prepareStudioIntentContinuation(runtime, ADDRESS);
    expect(preview.state).toBe("none");
    expect(preview.compiler).toMatchObject({ compiledDigest: null, effectiveDigest: null, pointer: null, willChange: false });
    expect(preview.gates).toEqual([]);
    expect(measurements).toBe(0);
    expect(writes).toEqual([]);
    expect(await preview.revalidate(db)).toBe(true);
    await db.transaction(async (tx) => {
      const path = hostedProductionPath(ACCOUNT, PRODUCTION), production = await tx.get<Production>(path);
      if (!production) throw new Error("missing production");
      tx.set(path, { ...production, revision: production.revision + 1 });
    });
    expect(await preview.revalidate(db)).toBe(false);
  });

  for (const compileFirst of [false, true]) {
    test(`the ${compileFirst ? "existing" : "prospective"} compiled plan identifies the actual agent gate scope`, async () => {
      now = START_MS;
      const db = await seededStarter();
      if (compileFirst) {
        await recompileStudioPlan(db, ADDRESS, { clock });
        await startStudioIntent(db, ADDRESS, { clock });
      }
      const writes: string[] = [];
      const runtime: StudioRuntime = {
        db: recording(db, writes), clock, leaseMs: LEASE_MS, maxClockSkewMs: SKEW_MS, release: STUDIO_GATE_RELEASE(),
        isProven, interpreter: null, agentReadiness: fixedAgentReadiness(),
      };
      const preview = await prepareStudioIntentContinuation(runtime, ADDRESS);
      expect(preview.state).toBe("possible");
      expect(preview.compiler?.willChange).toBe(!compileFirst);
      expect(preview.gates).toContainEqual({ gate: "plan", stationId: "script-review", role: "story-editor", operationClass: "model-review" });
      expect(writes).toEqual([]);
      expect(await preview.revalidate(db)).toBe(true);
      await reviseScript(db, "The compiler input changed after the preview.");
      expect(await preview.revalidate(db)).toBe(false);
    });
  }

  /** The starter with its plan compiled and intent started, and a process that has a measure port, as the server has. */
  async function measuringRuntime(measure: () => void): Promise<StudioRuntime> {
    now = START_MS;
    const db = await seededStarter();
    await recompileStudioPlan(db, ADDRESS, { clock });
    await startStudioIntent(db, ADDRESS, { clock });
    return {
      db, clock, leaseMs: LEASE_MS, maxClockSkewMs: SKEW_MS, release: STUDIO_GATE_RELEASE(),
      isProven, interpreter: null, agentReadiness: fixedAgentReadiness(),
      measure: { async measure() { measure(); return { unavailable: "not called" }; } },
    };
  }

  test("a media instrument on an intent gate with nothing to measure yet leaves the preview resolvable", async () => {
    let measurements = 0;
    const runtime = await measuringRuntime(() => { measurements++; });
    // The shipped registry puts the narration check, a media instrument, on the intent animatic gate of every production. It has no cue
    // file to measure before the animatic exists, so Resume has no measurement to bound: the preview was unresolved for every production.
    expect(STUDIO_INSTRUMENTS()["narration-overlap"]?.kind).toBe("media");
    const preview = await prepareStudioIntentContinuation(runtime, ADDRESS);
    expect(preview.state).toBe("possible");
    expect(measurements).toBe(0);
  });

  test("a media instrument on an intent gate that has a file to measure still makes the preview unresolved", async () => {
    const runtime = await measuringRuntime(() => undefined);
    const registry = STUDIO_INSTRUMENTS() as Record<string, StudioInstrumentEntry>;
    const original = registry["plan-preflight"]!;
    registry["plan-preflight"] = { kind: "media", name: "Fixture", labels: { shape: "Shape" }, judged: [],
      subject: () => ({ subjects: [{ medium: "document", files: [], input: null, documents: [] }] }),
      operation: async () => ({ unavailable: "not called" }) };
    try {
      expect((await prepareStudioIntentContinuation(runtime, ADDRESS)).state).toBe("unresolved");
    } finally {
      registry["plan-preflight"] = original;
    }
  });
});

describe("reviewed Resume wake", () => {
  test("work completion journals require an explicit origin, including legacy empty origins", async () => {
    const db = await seededStarter();
    await db.transaction(async (tx) => {
      const journal = await prepareStudioActJournal(tx, ADDRESS, START_MS, null);
      expect(() => journal.append({ kind: "work_finished", workId: "legacy-work" })).toThrow("work completion needs its work origin");
    });
    const token = await db.transaction(async (tx) => {
      const journal = await prepareStudioActJournal(tx, ADDRESS, START_MS, null, {});
      const saved = journal.append({ kind: "work_finished", workId: "legacy-work" });
      journal.write();
      return saved;
    });
    expect((await readStudioActJournal(db, ADDRESS))?.entries[token.key]).toMatchObject({ tokenId: token.tokenId, act: { kind: "work_finished", workId: "legacy-work" } });
  });

  test("a live gate stays pending, then runs after expiry without running an unreviewed judged gate", async () => {
    now = START_MS;
    const db = await seededStarter();
    await recompileStudioPlan(db, ADDRESS, { clock });
    await startStudioIntent(db, ADDRESS, { clock });
    const reviewed = await enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate: "plan", authority: "instrument", cost: "free" }, OPTIONS);
    const studio: StudioRuntime = { db, clock, leaseMs: LEASE_MS, maxClockSkewMs: SKEW_MS, isProven, interpreter: null, agentReadiness: fixedAgentReadiness(), release: STUDIO_GATE_RELEASE() };
    const stage = loadStudioStageRegistry().byId.brief;
    const { binding, source } = await readStageBinding(db, ADDRESS, stage);
    const callsHead = await readStageCallsHead(db, ADDRESS, stage.id), notesHead = await readStageNotesHead(db, ADDRESS, stage.id);
    const calls = await readStageCalls(db, ADDRESS, stage.id, callsHead);
    const notes = noteStates(await readStageNotes(db, ADDRESS, stage.id, notesHead), await readStageNoteSends(db, ADDRESS, stage.id, calls));
    const current = stageCallState(calls, binding.digest);
    const status = { stamp: "waiting_human" as const, word: "Waiting for you" };
    const view = {
      stageId: stage.id, decisionStage: false, waiting: current === null, version: binding.artifacts.find((item) => item.artifactId === "brief")?.revision ?? null,
      binding, viewDigest: stageViewDigest({ binding, status, notes, current, decisionViewDigest: null }), fence: stageCallFence(binding, callsHead, notesHead, source)
    };
    const { continuation: token } = await recordStageCall(studio, ADDRESS, { person: PERSON, call: "accept", clientViewDigest: view.viewDigest, view });
    const otherId = `${reviewed.action.id}-unreviewed`;
    const other: Action = {
      ...reviewed.action, id: otherId, fingerprint: "unreviewed-judged-fingerprint",
      payload: { ...(reviewed.action.payload as Record<string, Json>), cost: "judged" },
    };
    const holdId = randomUUID(), previewDigest = studioDigest("reviewed wake");
    const person = { kind: "person" as const, accountId: ACCOUNT }, at = new Date(clock()).toISOString();
    await db.transaction(async (tx) => {
      await markStudioOpenWork(tx, ADDRESS, clock());
      // The additional judged action appears after the owner reviews this release.
      tx.set(studioResumeHoldPath(ADDRESS), {
        format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: at, archivedBy: person,
        source: { kind: "archive_act", id: `archive-${holdId}` }, state: "released",
        release: { previewDigest, at, by: person }, wake: "pending",
      });
      tx.create(studioResumeActPath(ADDRESS, holdId), {
        format: "studio-resume-act-v2", act: "resume", holdId, previewDigest, at, by: person,
        approvedHeadroomMicros: 500_000, journal: [token], afterWork: [], rendererWaits: [], agentWork: [],
        instrumentGates: [{ actionId: reviewed.action.id, fingerprint: reviewed.action.fingerprint }],
      });
    });
    await db.transaction(async (tx) => { tx.create(hostedActionPath(ACCOUNT, otherId), other); });
    const beforeHead = await readStudioHead(db, ADDRESS);
    expect((await db.listActions(hostedAccountKey(ACCOUNT), PRODUCTION)).map((item) => item.id).sort()).toEqual([reviewed.action.id, otherId].sort());
    const runner = new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: SKEW_MS, clock });
    expect(await runner.claim(PRODUCTION, otherId, reviewed.production.revision, "unreviewed", "unreviewed-claim", LEASE_MS, holdId)).toBeNull();
    expect(await actionOf(db, otherId)).toEqual(other);
    const lease = await runner.claim(PRODUCTION, reviewed.action.id, reviewed.production.revision, "busy-gate", "busy-claim", LEASE_MS, holdId);
    expect(lease).not.toBeNull();
    const rt: StudioWorkRuntime = {
      db, clock, maxClockSkewMs: SKEW_MS, workerId: "wake-sweep", leaseMs: LEASE_MS,
      releaseKey: studioDigest(STUDIO_GATE_RELEASE()),
      async stepMedia() { return "nothing"; },
      async stepGeneration() { return "nothing"; },
      async afterWork() { return "delivered"; },
      async reconcileUnknown() { return "held"; },
      async settle() { return 0; },
      async deliverJournalAct(address, saved, expectedEpoch) {
        return deliverStudioJournalAct(studio, address, saved, expectedEpoch);
      },
      async resumeGates(address, gates, expectedEpoch, untilMs) {
        await resumeStudioInstrumentGates(db, address, gates, { ...RUNTIME, expectedEpoch, untilMs });
      },
      async productions() { return []; },
      log() { },
    };
    await nudgeStudioWork(rt, ADDRESS, { budgetMs: 10_000 });
    expect(await db.get<StudioResumeHold>(studioResumeHoldPath(ADDRESS))).toMatchObject({ wake: "pending" });
    expect((await actionOf(db, reviewed.action.id)).status).toBe("running");
    expect(await readStudioOpenWork(db)).toHaveLength(1);
    const rearmed = (await readStudioActJournal(db, ADDRESS))?.entries[token.key];
    expect(rearmed?.tokenId).not.toBe(token.tokenId);
    expect(rearmed).toMatchObject({ act: { kind: "stage_call" }, authorizedEpoch: null, failures: 0 });
    now = lease!.expiresAtMs + SKEW_MS;
    await nudgeStudioWork(rt, ADDRESS, { budgetMs: 10_000 });
    expect((await actionOf(db, reviewed.action.id)).status).toBe("succeeded");
    expect(await actionOf(db, otherId)).toEqual(other);
    expect(await db.get<StudioResumeHold>(studioResumeHoldPath(ADDRESS))).toMatchObject({ wake: "done" });
    expect((await db.listActions(hostedAccountKey(ACCOUNT), PRODUCTION)).map((item) => item.id)).toEqual([otherId]);
    const afterHead = await readStudioHead(db, ADDRESS);
    expect({ revision: afterHead?.planRevision, digest: afterHead?.planDigest }).toEqual({ revision: beforeHead?.planRevision, digest: beforeHead?.planDigest });
    const completed = await actionOf(db, reviewed.action.id);
    now += 120_000;
    await nudgeStudioWork({ ...rt, workerId: "restarted-sweep" }, ADDRESS, { budgetMs: 10_000 });
    expect(await actionOf(db, reviewed.action.id)).toEqual(completed);
    expect(await actionOf(db, otherId)).toEqual(other);
    expect((await readStudioActJournal(db, ADDRESS))?.entries[token.key]).toEqual(rearmed);
  });

  test("a derived gate is held until a later release names its exact fingerprint", async () => {
    now = START_MS;
    const db = await seededStarter();
    await recompileStudioPlan(db, ADDRESS, { clock });
    await startStudioIntent(db, ADDRESS, { clock });
    const token = await db.transaction(async (tx) => {
      const journal = await prepareStudioActJournal(tx, ADDRESS, now, null);
      const saved = journal.append({ kind: "plan_assessed", actionId: "accepted-assessment" });
      journal.write();
      return saved;
    });
    const holdId = randomUUID(), digest = studioDigest("first review"), at = new Date(clock()).toISOString();
    await db.transaction(async (tx) => {
      tx.set(studioResumeHoldPath(ADDRESS), {
        format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: at, archivedBy: PERSON,
        source: { kind: "archive_act", id: `archive-${holdId}` }, state: "released", wake: "done", release: { previewDigest: digest, at, by: PERSON }
      });
      tx.create(studioResumeActPath(ADDRESS, holdId), {
        format: "studio-resume-act-v2", act: "resume", holdId, previewDigest: digest, at, by: PERSON,
        approvedHeadroomMicros: 0, journal: [token], afterWork: [], rendererWaits: [], agentWork: [], instrumentGates: []
      });
    });
    const release = await readStudioReviewedRelease(db, ADDRESS, holdId);
    if (release === null) throw new Error("reviewed release missing");
    const scope = { release, source: { kind: "journal" as const, ...token } };
    const result = await advanceStudio(db, ADDRESS, { ...RUNTIME, expectedEpoch: holdId, scope });
    const held = result.actions.find((item) => item.gate === "plan" && item.authority === "instrument" && item.step === "held");
    expect(held).toBeDefined();
    const gate = await actionOf(db, held!.actionId);
    expect(gate).toMatchObject({ status: "pending", authorizedEpoch: holdId, releaseHoldId: holdId, owner: null, claimId: null });
    const repo = new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: SKEW_MS, clock });
    const production = await repo.getProduction(PRODUCTION);
    expect(await repo.claim(PRODUCTION, gate.id, production!.revision, "unreviewed", "unreviewed", LEASE_MS, holdId)).toBeNull();
    await advanceStudio(db, ADDRESS, { ...RUNTIME, expectedEpoch: holdId });
    expect(await actionOf(db, gate.id)).toEqual(gate);

    const later = randomUUID(), laterDigest = studioDigest("second review");
    await db.transaction(async (tx) => {
      tx.set(studioResumeHoldPath(ADDRESS), {
        format: STUDIO_RESUME_HOLD_FORMAT, holdId: later, archivedAt: at, archivedBy: PERSON,
        source: { kind: "archive_act", id: `archive-${later}` }, state: "released", wake: "pending", release: { previewDigest: laterDigest, at, by: PERSON }
      });
      tx.create(studioResumeActPath(ADDRESS, later), {
        format: "studio-resume-act-v2", act: "resume", holdId: later, previewDigest: laterDigest, at, by: PERSON,
        approvedHeadroomMicros: 0, journal: [token], afterWork: [], rendererWaits: [], agentWork: [], instrumentGates: [{ actionId: gate.id, fingerprint: gate.fingerprint }]
      });
    });
    const laterProduction = await repo.getProduction(PRODUCTION);
    expect(await repo.claim(PRODUCTION, gate.id, laterProduction!.revision, "reviewed", "reviewed", LEASE_MS, later)).not.toBeNull();
  });

  test("a post-release continuation holds a new free gate until another owner release", async () => {
    now = START_MS;
    const db = await seededStarter();
    await recompileStudioPlan(db, ADDRESS, { clock });
    await startStudioIntent(db, ADDRESS, { clock });
    const first = randomUUID(), digest = studioDigest("post-release root"), at = new Date(clock()).toISOString();
    await db.transaction(async (tx) => {
      tx.set(studioResumeHoldPath(ADDRESS), {
        format: STUDIO_RESUME_HOLD_FORMAT, holdId: first, archivedAt: at, archivedBy: PERSON,
        source: { kind: "archive_act", id: `archive-${first}` }, state: "released", wake: "done", release: { previewDigest: digest, at, by: PERSON },
      });
      tx.create(studioResumeActPath(ADDRESS, first), {
        format: "studio-resume-act-v2", act: "resume", holdId: first, previewDigest: digest, at, by: PERSON,
        approvedHeadroomMicros: 0, journal: [], afterWork: [], rendererWaits: [], agentWork: [], instrumentGates: [],
      });
    });
    const token = await db.transaction(async (tx) => {
      const journal = await prepareStudioActJournal(tx, ADDRESS, now, first);
      const saved = journal.append({ kind: "plan_assessed", actionId: "independent-owner-act" });
      journal.write();
      return saved;
    });
    const rt: StudioRuntime = { db, clock, leaseMs: LEASE_MS, maxClockSkewMs: SKEW_MS, isProven, interpreter: null, agentReadiness: fixedAgentReadiness() };
    expect(await deliverStudioJournalAct(rt, ADDRESS, token, first)).toBe("held");
    const saved = (await readStudioActJournal(db, ADDRESS))?.entries[token.key];
    expect(saved).toMatchObject({ authorizedEpoch: first, releaseHoldId: first, failures: 0 });
    expect(saved?.tokenId).not.toBe(token.tokenId);
    const gates = (await db.listActions(hostedAccountKey(ACCOUNT), PRODUCTION)).filter((item) =>
      item.kind === "studio.gate" && (item.payload as { authority?: string; cost?: string } | null)?.authority === "instrument"
      && (item.payload as { cost?: string } | null)?.cost === "free");
    expect(gates).toHaveLength(1);
    const gate = gates[0]!;
    expect(gate).toMatchObject({ status: "pending", authorizedEpoch: first, releaseHoldId: first, owner: null });
    const repo = new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: SKEW_MS, clock });
    const production = await repo.getProduction(PRODUCTION);
    expect(await repo.claim(PRODUCTION, gate.id, production!.revision, "unreviewed", "unreviewed", LEASE_MS, first)).toBeNull();
    expect(await deliverStudioJournalAct(rt, ADDRESS, { key: token.key, tokenId: saved!.tokenId }, first)).toBe("held");

    const second = randomUUID(), nextDigest = studioDigest("gate approved");
    await db.transaction(async (tx) => {
      tx.set(studioResumeHoldPath(ADDRESS), {
        format: STUDIO_RESUME_HOLD_FORMAT, holdId: second, archivedAt: at, archivedBy: PERSON,
        source: { kind: "archive_act", id: `archive-${second}` }, state: "released", wake: "pending", release: { previewDigest: nextDigest, at, by: PERSON },
      });
      tx.create(studioResumeActPath(ADDRESS, second), {
        format: "studio-resume-act-v2", act: "resume", holdId: second, previewDigest: nextDigest, at, by: PERSON,
        approvedHeadroomMicros: 0, journal: [{ key: token.key, tokenId: saved!.tokenId }], afterWork: [], rendererWaits: [], agentWork: [],
        instrumentGates: [{ actionId: gate.id, fingerprint: gate.fingerprint }],
      });
    });
    await resumeStudioInstrumentGates(db, ADDRESS, [{ actionId: gate.id, fingerprint: gate.fingerprint }], { ...RUNTIME, expectedEpoch: second, untilMs: now + 10_000 });
    expect((await actionOf(db, gate.id)).status).toBe("succeeded");
  });

  test("an independently accepted post-Resume gate runs under its creation epoch", async () => {
    now = START_MS;
    const db = await seededStarter();
    await recompileStudioPlan(db, ADDRESS, { clock });
    await startStudioIntent(db, ADDRESS, { clock });
    const holdId = randomUUID(), previewDigest = studioDigest("empty review"), at = new Date(clock()).toISOString();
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
    const fresh = await enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate: "plan", authority: "instrument", cost: "free" }, OPTIONS);
    expect(fresh.action.authorizedEpoch).toBe(holdId);
    const repo = new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: SKEW_MS, clock });
    const lease = await repo.claim(PRODUCTION, fresh.action.id, fresh.production.revision, "new-owner", "new-claim", LEASE_MS, holdId);
    expect(lease).not.toBeNull();
    await runStudioGate(db, ADDRESS, lease!, fresh.production.revision, { ...RUNTIME, expectedEpoch: holdId });
    expect((await actionOf(db, fresh.action.id)).status).toBe("succeeded");
  });

  test("a moved binding finishes without advancing a newer compiled plan", async () => {
    now = START_MS;
    const db = await seededStarter();
    await recompileStudioPlan(db, ADDRESS, { clock });
    await startStudioIntent(db, ADDRESS, { clock });
    const reviewed = await enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate: "plan", authority: "instrument", cost: "free" }, OPTIONS);
    await reviseScript(db, "The input moved before the reviewed gate could run.");
    expect((await recompileStudioPlan(db, ADDRESS, { clock })).changed).toBe(true);
    const before = await readStudioHead(db, ADDRESS);
    const holdId = randomUUID(), previewDigest = studioDigest("changed binding"), at = new Date(clock()).toISOString();
    const person = { kind: "person" as const, accountId: ACCOUNT };
    await db.transaction(async (tx) => {
      tx.set(studioResumeHoldPath(ADDRESS), {
        format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: at, archivedBy: person,
        source: { kind: "archive_act", id: `archive-${holdId}` }, state: "released",
        release: { previewDigest, at, by: person }, wake: "pending",
      });
      tx.create(studioResumeActPath(ADDRESS, holdId), {
        format: "studio-resume-act-v2", act: "resume", holdId, previewDigest, at, by: person,
        approvedHeadroomMicros: 500_000, journal: [], afterWork: [], rendererWaits: [], agentWork: [],
        instrumentGates: [{ actionId: reviewed.action.id, fingerprint: reviewed.action.fingerprint }],
      });
    });
    await resumeStudioInstrumentGates(db, ADDRESS, [{ actionId: reviewed.action.id, fingerprint: reviewed.action.fingerprint }],
      { ...RUNTIME, expectedEpoch: holdId, untilMs: now + 10_000 });
    const done = await actionOf(db, reviewed.action.id);
    expect(done.status).toBe("succeeded");
    expect(resultOf(done).detail.startsWith("binding_moved")).toBe(true);
    const after = await readStudioHead(db, ADDRESS);
    expect({ revision: after?.planRevision, digest: after?.planDigest }).toEqual({ revision: before?.planRevision, digest: before?.planDigest });
  });

  test("a stale wake cannot claim a reviewed gate after another hold cycle", async () => {
    now = START_MS;
    const db = await seededStarter();
    await recompileStudioPlan(db, ADDRESS, { clock });
    await startStudioIntent(db, ADDRESS, { clock });
    const reviewed = await enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate: "plan", authority: "instrument" }, OPTIONS);
    const oldEpoch = randomUUID(), newEpoch = randomUUID(), at = new Date(clock()).toISOString();
    const person = { kind: "person" as const, accountId: ACCOUNT };
    await db.transaction(async (tx) => tx.set(studioResumeHoldPath(ADDRESS), {
      format: STUDIO_RESUME_HOLD_FORMAT, holdId: newEpoch, archivedAt: at, archivedBy: person,
      source: { kind: "archive_act", id: `archive-${newEpoch}` }, state: "released",
      release: { previewDigest: studioDigest("new release"), at, by: person }, wake: "pending",
    }));
    await expect(resumeStudioInstrumentGates(db, ADDRESS,
      [{ actionId: reviewed.action.id, fingerprint: reviewed.action.fingerprint }],
      { ...RUNTIME, expectedEpoch: oldEpoch, untilMs: now + 10_000 },
    )).rejects.toThrow();
    expect(await actionOf(db, reviewed.action.id)).toEqual(reviewed.action);
  });
});

describe("reviewed free intent bindings", () => {
  for (const mode of ["matching", "changed-input", "changed-output", "unnamed"] as const) {
    test(`a retained assessment with ${mode} compile authority preserves the reviewed boundary`, async () => {
      now = START_MS;
      const db = await seededStarter();
      await recompileStudioPlan(db, ADDRESS, { clock });
      await reviseScript(db, "A reviewed contract change.");
      const rt: StudioRuntime = { db, clock, leaseMs: LEASE_MS, maxClockSkewMs: SKEW_MS, isProven, interpreter: null, agentReadiness: fixedAgentReadiness() };
      const compiler = (await prepareStudioIntentContinuation(rt, ADDRESS)).compiler;
      if (!compiler?.willChange || !compiler.pointer || !compiler.inputDigest || !compiler.compiledDigest) throw new Error("compile fixture is not prospective");
      const token = await db.transaction(async (tx) => {
        const journal = await prepareStudioActJournal(tx, ADDRESS, now, null);
        const saved = journal.append({ kind: "plan_assessed", actionId: "reviewed-assessment" });
        journal.write();
        return saved;
      });
      const holdId = randomUUID(), previewDigest = studioDigest(`reviewed assessment ${mode}`), at = new Date(clock()).toISOString();
      const intent = {
        compile: {
          base: compiler.pointer, inputDigest: compiler.inputDigest,
          compiledDigest: mode === "changed-output" ? studioDigest("different compiler output") : compiler.compiledDigest
        }, start: null, replan: null
      };
      await db.transaction(async (tx) => {
        tx.set(studioResumeHoldPath(ADDRESS), {
          format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: at, archivedBy: PERSON, source: { kind: "archive_act", id: `archive-${holdId}` },
          state: "released", wake: "pending", release: { previewDigest, at, by: PERSON },
        });
        tx.create(studioResumeActPath(ADDRESS, holdId), {
          format: "studio-resume-act-v2", act: "resume", holdId, previewDigest, at, by: PERSON, approvedHeadroomMicros: 0,
          journal: [token], afterWork: [], rendererWaits: [], agentWork: [], instrumentGates: [], ...(mode === "unnamed" ? {} : { intent }),
        });
      });
      if (mode === "changed-input") await reviseScript(db, "The input changed after Resume.");
      const before = await readStudioPlanPointer(db, ADDRESS), writes: string[] = [];
      const outcome = await deliverStudioJournalAct({ ...rt, db: recording(db, writes) }, ADDRESS, token, holdId);
      expect(outcome).toBe("held");
      const saved = (await readStudioActJournal(db, ADDRESS))?.entries[token.key];
      expect(saved?.tokenId).not.toBe(token.tokenId);
      expect(saved).toMatchObject({ act: { kind: "plan_assessed", actionId: "reviewed-assessment" }, authorizedEpoch: null, failures: 0 });
      expect(saved?.releaseHoldId).toBeUndefined();
      if (mode === "matching") {
        expect(await readStudioPlanPointer(db, ADDRESS)).toMatchObject({ revision: compiler.pointer.revision + 1, digest: compiler.compiledDigest });
        const replayWrites: string[] = [];
        expect(await deliverStudioJournalAct({ ...rt, db: recording(db, replayWrites) }, ADDRESS, token, holdId)).toBe("delivered");
        expect(replayWrites).toEqual([]);
      } else {
        expect(await readStudioPlanPointer(db, ADDRESS)).toEqual(before);
        expect(writes).toEqual([`set ${studioActJournalPath(ADDRESS)}`]);
      }
    });
  }

  for (const mismatch of ["missing", "base", "input", "compiled"] as const) {
    test(`${mismatch} compile authority writes no plan`, async () => {
      now = START_MS;
      const db = await seededStarter();
      await recompileStudioPlan(db, ADDRESS, { clock });
      await reviseScript(db, "A changed contract to compile.");
      const runtime: StudioRuntime = { db, clock, leaseMs: LEASE_MS, maxClockSkewMs: SKEW_MS, isProven, interpreter: null, agentReadiness: fixedAgentReadiness() };
      const projection = await prepareStudioIntentContinuation(runtime, ADDRESS);
      const compiler = projection.compiler;
      if (!compiler?.willChange || !compiler.pointer || !compiler.inputDigest || !compiler.compiledDigest) throw new Error("compile fixture is not prospective");
      const reviewed = { base: compiler.pointer, inputDigest: compiler.inputDigest, compiledDigest: compiler.compiledDigest };
      if (mismatch === "input") await reviseScript(db, "A second change after review.");
      const supplied = mismatch === "missing" ? null : mismatch === "base"
        ? { ...reviewed, base: { ...reviewed.base, revision: reviewed.base.revision + 1 } }
        : mismatch === "compiled" ? { ...reviewed, compiledDigest: studioDigest("different compiler") } : reviewed;
      const before = await readStudioPlanPointer(db, ADDRESS), writes: string[] = [];
      await expect(recompileStudioPlan(recording(db, writes), ADDRESS, { clock, reviewedCompile: supplied })).rejects.toBeInstanceOf(StudioIntentBindingChanged);
      expect(await readStudioPlanPointer(db, ADDRESS)).toEqual(before);
      expect(writes).toEqual([]);
    });
  }

  test("the exact compile binding tolerates a later unrelated still and writes once", async () => {
    now = START_MS;
    const db = await seededStarter();
    await recompileStudioPlan(db, ADDRESS, { clock });
    await reviseScript(db, "The reviewed contract change.");
    const runtime: StudioRuntime = { db, clock, leaseMs: LEASE_MS, maxClockSkewMs: SKEW_MS, isProven, interpreter: null, agentReadiness: fixedAgentReadiness() };
    const compiler = (await prepareStudioIntentContinuation(runtime, ADDRESS)).compiler;
    if (!compiler?.willChange || !compiler.pointer || !compiler.inputDigest || !compiler.compiledDigest) throw new Error("compile fixture is not prospective");
    const reviewed = { base: compiler.pointer, inputDigest: compiler.inputDigest, compiledDigest: compiler.compiledDigest };
    const stillDigest = studioDigest("independent still");
    await db.transaction(async (tx) => {
      tx.create(hostedArtifactPath(ACCOUNT, stillDigest), { digest: stillDigest, mediaType: "image/png", bytes: 10, verifiedAtMs: now });
      tx.create(hostedArtifactProductionGrantPath(ACCOUNT, stillDigest, PRODUCTION), { digest: stillDigest, productionId: PRODUCTION });
    });
    await writeStudioArtifact(db, { lineage: { from: "no_recording_content" },
      ...ADDRESS, artifactId: "shot-still/independent/1", type: "shot-still", baseRevision: null, content: null,
      digest: stillDigest, author: { kind: "system", component: "test" }, origin: "transform",
      inputs: [], inputDigest: studioDigest("unrelated still input"), summary: "Independent still",
    }, { clock });
    expect(await recompileStudioPlan(db, ADDRESS, { clock, reviewedCompile: reviewed })).toMatchObject({
      changed: true, pointer: { revision: compiler.pointer.revision + 1, digest: compiler.compiledDigest },
    });
    const writes: string[] = [];
    expect(await recompileStudioPlan(recording(db, writes), ADDRESS, { clock, reviewedCompile: reviewed })).toMatchObject({ changed: false });
    expect(writes).toEqual([]);
  });

  test("start and replan recheck their named pointers and reject mismatches", async () => {
    now = START_MS;
    const db = await seededStarter();
    const initial = (await recompileStudioPlan(db, ADDRESS, { clock })).pointer!;
    const writes: string[] = [];
    await expect(startStudioIntent(recording(db, writes), ADDRESS, { clock, reviewedPlan: { ...initial, digest: studioDigest("wrong") } })).rejects.toBeInstanceOf(StudioIntentBindingChanged);
    expect(writes).toEqual([]);
    await startStudioIntent(db, ADDRESS, { clock, reviewedPlan: initial });
    const head = await readStudioHead(db, ADDRESS);
    await reviseScript(db, "A new plan for the reviewed replan.");
    const target = (await recompileStudioPlan(db, ADDRESS, { clock })).pointer!;
    const reviewed = { from: { planRevision: head!.planRevision, planDigest: head!.planDigest }, to: target };
    await expect(replanStudioProduction(recording(db, writes), ADDRESS, { clock, reviewedReplan: { ...reviewed, from: { ...reviewed.from, planDigest: studioDigest("wrong") } } })).rejects.toBeInstanceOf(StudioIntentBindingChanged);
    expect(writes).toEqual([]);
    expect((await replanStudioProduction(db, ADDRESS, { clock, reviewedReplan: reviewed })).head).toMatchObject({ planRevision: target.revision, planDigest: target.digest });
  });

  test("a reviewed gate can finish before the named replan and a second root sees it satisfied", async () => {
    now = START_MS;
    const db = await seededStarter();
    await recompileStudioPlan(db, ADDRESS, { clock });
    await startStudioIntent(db, ADDRESS, { clock });
    const head = await readStudioHead(db, ADDRESS);
    const gate = await enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate: "plan", authority: "instrument", cost: "free" }, OPTIONS);
    await reviseScript(db, "A contract change after the earlier plan gate.");
    const runtime: StudioRuntime = { db, clock, leaseMs: LEASE_MS, maxClockSkewMs: SKEW_MS, isProven, interpreter: null, agentReadiness: fixedAgentReadiness() };
    const compiler = (await prepareStudioIntentContinuation(runtime, ADDRESS)).compiler;
    if (!head || !compiler?.willChange || !compiler.pointer || !compiler.inputDigest || !compiler.compiledDigest) throw new Error("replan fixture is not prospective");
    const target = { revision: compiler.pointer.revision + 1, digest: compiler.compiledDigest };
    const roots = await db.transaction(async (tx) => {
      const journal = await prepareStudioActJournal(tx, ADDRESS, now, null);
      const first = journal.append({ kind: "plan_assessed", actionId: "first-root" });
      const second = journal.append({ kind: "plan_assessed", actionId: "second-root" });
      journal.write();
      return [first, second].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    });
    const holdId = randomUUID(), previewDigest = studioDigest("two reviewed roots"), at = new Date(clock()).toISOString();
    await db.transaction(async (tx) => {
      tx.set(studioResumeHoldPath(ADDRESS), {
        format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: at, archivedBy: PERSON, source: { kind: "archive_act", id: `archive-${holdId}` },
        state: "released", wake: "pending", release: { previewDigest, at, by: PERSON },
      });
      tx.create(studioResumeActPath(ADDRESS, holdId), {
        format: "studio-resume-act-v2", act: "resume", holdId, previewDigest, at, by: PERSON, approvedHeadroomMicros: 0,
        journal: roots, afterWork: [], rendererWaits: [], agentWork: [],
        instrumentGates: [{ actionId: gate.action.id, fingerprint: gate.action.fingerprint }],
        intent: {
          compile: { base: compiler.pointer, inputDigest: compiler.inputDigest, compiledDigest: compiler.compiledDigest },
          start: null, replan: { from: { planRevision: head.planRevision, planDigest: head.planDigest }, to: target },
        },
      });
    });
    const release = await readStudioReviewedRelease(db, ADDRESS, holdId);
    if (!release) throw new Error("release missing");
    const first = await advanceStudio(db, ADDRESS, { ...RUNTIME, expectedEpoch: holdId, scope: { release, source: { kind: "journal", ...roots[0]! } } });
    expect(first.actions).toContainEqual(expect.objectContaining({ actionId: gate.action.id, step: "finished" }));
    expect(await readStudioHead(db, ADDRESS)).toMatchObject({ planRevision: target.revision, planDigest: target.digest });
    const writes: string[] = [];
    await advanceStudio(recording(db, writes), ADDRESS, { ...RUNTIME, expectedEpoch: holdId, scope: { release, source: { kind: "journal", ...roots[1]! } } });
    expect(writes).toEqual([]);
  });
});
