import { describe, expect, test } from "bun:test";
import type { StudioGateRelease } from "../../../core/src/studio/gate-release.ts";
import type { StateDatabase } from "../../src/hosted/production-state.ts";
import { bridgeUnit, passageUnit, shotUnit } from "../../src/hosted/studio/contract.ts";
import { readStudioStageView } from "../../src/hosted/studio/stage-view.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import type { World } from "./fixtures/l-prod-world.ts";
import { runGate } from "./fixtures/produce-flow.ts";
import { loadStudioBindingState, readStudioProductionView } from "../../src/hosted/studio/controller.ts";
import { enqueueStudioJoinGateActions, studioJoinGates, studioJoinUnits, type StudioJoinGateSteps } from "../../src/hosted/studio/joins/gate-actions.ts";
import { advanceStudio } from "../../src/hosted/studio/loop.ts";
import { BRIDGE_ID, driveJoinsToPassage, joinsWorld, seedJoinsProduction } from "./fixtures/joins-world.ts";
import { studioRuntime } from "./fixtures/l-prod-world.ts";
import { ADDRESS } from "./fixtures/produce-flow.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";

/**
 * The gate actions of passages and bridges (L-IJ 3.3): the loop enqueues the instrument action of each passage and bridge gate whose
 * binding is available and holds no outcome, runs it, and enqueues the agent `review` only after the measuring gate has passed, deciding.
 * Built on fixture F3 with a generated bridge and a stitched passage; no network, no spend.
 */
/** The evidence the run holds for one unit. */
const evidenceOf = async (db: StateDatabase, release: StudioGateRelease, unitId: string) =>
  (await readStudioProductionView(db, ADDRESS, release)).run?.evidence.filter((item) => item.unitId === unitId) ?? [];

/** A recorder for the two steps: what the module asks of the loop, in order. */
function recorder(answers: { readonly instrument?: boolean; readonly agent?: boolean } = {}): { readonly steps: StudioJoinGateSteps; readonly calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    steps: {
      instrument: async (unit, gate) => { calls.push(`instrument ${unit.id} ${gate}`); return answers.instrument ?? false; },
      agent: async (unit, gate, after) => { calls.push(`agent ${unit.id} ${gate} after ${after}`); return answers.agent ?? false; },
    },
  };
}

describe("the passage and bridge gate step asks the loop for each unit's two gates", () => {
  test("a passage and a bridge each have a measuring gate and then a review, and nothing else has", () => {
    expect(studioJoinGates(passageUnit("P1"))).toEqual({ measure: "technical", review: "review" });
    expect(studioJoinGates(bridgeUnit("SH02", "SH03"))).toEqual({ measure: "bridge_continuity", review: "review" });
    expect(() => studioJoinGates(shotUnit("SH01"))).toThrow("is neither a passage nor a bridge");
  });

  test("walks the plan's passages and bridges in order, the measuring gate before the review, and says whether it wrote", async () => {
    const db = new MemoryStateDatabase();
    await seedJoinsProduction(db);
    const state = await loadStudioBindingState(db, ADDRESS);
    expect(studioJoinUnits(state).map((unit) => unit.id)).toEqual(["passage/P1", `bridge/${BRIDGE_ID}`]);
    const quiet = recorder();
    expect(await enqueueStudioJoinGateActions(quiet.steps, state)).toBe(false);
    expect(quiet.calls).toEqual([
      "instrument passage/P1 technical", "agent passage/P1 review after technical",
      `instrument bridge/${BRIDGE_ID} bridge_continuity`, `agent bridge/${BRIDGE_ID} review after bridge_continuity`,
    ]);
    expect(await enqueueStudioJoinGateActions(recorder({ instrument: true }).steps, state)).toBe(true);
    expect(await enqueueStudioJoinGateActions(recorder({ agent: true }).steps, state)).toBe(true);
  });

  test("asks for nothing in a plan that has no passage and no bridge", async () => {
    const db = new MemoryStateDatabase();
    await seedJoinsProduction(db);
    const state = await loadStudioBindingState(db, ADDRESS);
    const without = { ...state, plan: state.plan.ok ? { ...state.plan, plan: { ...state.plan.plan, passages: [], transitions: [] } } : state.plan };
    const none = recorder();
    expect(await enqueueStudioJoinGateActions(none.steps, without)).toBe(false);
    expect(none.calls).toEqual([]);
  });
});

describe("the loop enqueues and runs the gate of a passage whose takes are accepted, and a bridge's gate never passes", () => {
  test("the passage's measuring gate gets its action once its binding is available; nothing stands on it before, and a second pass adds nothing", async () => {
    const world = await joinsWorld();
    await driveJoinsToPassage(world);
    expect(await evidenceOf(world.db, world.release, "passage/P1")).toEqual([]);

    const first = await advanceStudio(world.db, ADDRESS, world.rt);
    expect(first.actions.filter((action) => action.gate === "technical" && action.authority === "instrument").map((action) => action.step)).toEqual(["enqueued", "finished"]);
    expect(first.actions.find((action) => action.gate === "technical" && action.step === "finished")?.result).toBe("pass");
    const recorded = await evidenceOf(world.db, world.release, "passage/P1");
    expect(recorded.filter((item) => item.gate === "technical" && item.authority === "instrument")).toHaveLength(1);

    // The review waits on a measuring gate that decided: the join instruments are unarmed here, so nothing was decided and no agent is asked.
    expect(first.actions.some((action) => action.authority === "agent")).toBe(false);
    expect(recorded.some((item) => item.gate === "review")).toBe(false);

    const second = await advanceStudio(world.db, ADDRESS, world.rt);
    expect(second.actions.filter((action) => action.step === "enqueued" || action.step === "finished").map((action) => action.gate)).not.toContain("technical");
    expect((await evidenceOf(world.db, world.release, "passage/P1")).filter((item) => item.gate === "technical")).toHaveLength(1);
  });

  test("a generated bridge's composite check runs with nothing to measure and is held: its gate never passes, no take is made and nothing is sent", async () => {
    const world = await joinsWorld();
    await driveJoinsToPassage(world);
    const unit = `bridge/${BRIDGE_ID}`;
    for (let pass = 0; pass < 2; pass++) {
      const advanced = await advanceStudio(world.db, ADDRESS, world.rt);
      const finished = advanced.actions.filter((action) => action.gate === "bridge_continuity" && action.step === "finished");
      if (pass === 0) expect(finished.map((action) => action.result)).toEqual(["env_blocked"]);
      else expect(finished).toEqual([]);
    }
    const recorded = await evidenceOf(world.db, world.release, unit);
    expect(recorded.map((item) => [item.gate, item.result])).toEqual([["bridge_continuity", "env_blocked"]]);
    const view = await readStudioProductionView(world.db, ADDRESS, world.release);
    expect([...view.state.artifacts.keys()].filter((id) => id.startsWith("bridge-take/"))).toEqual([]);
    expect(view.evaluation?.graph.stations.flatMap((station) => station.units).find((item) => item.id === unit)?.status).not.toBe("passed");
    expect(world.runtime.routed.takes.sent.every((request) => request.endFrame === undefined)).toBe(true);
  });

  test("before the intent is locked the run holds neither unit, and the loop asks nothing for them", async () => {
    const db = new MemoryStateDatabase();
    const release = await seedJoinsProduction(db, undefined, ADDRESS, "human");
    const advanced = await advanceStudio(db, ADDRESS, studioRuntime(db, release));
    expect(advanced.waiting.filter((wait) => wait.step.startsWith("passage/") || wait.step.startsWith("bridge/"))).toEqual([]);
    expect(advanced.actions.filter((action) => action.gate === "technical" || action.gate === "bridge_continuity")).toEqual([]);
    expect(await evidenceOf(db, release, "passage/P1")).toEqual([]);
  });
});

describe("Transitions shows a row for every measuring gate of a passage and a bridge, and the review follows a deciding pass", () => {
  const personOf = { kind: "person" as const, accountId: ADDRESS.accountId };
  const toolRows = async (world: World) => {
    await world.db.transaction(async (tx) => {
      tx.create(`studioAccounts/${ADDRESS.accountId}`, { format: "studio-account-v1", email: "owner@example.test" });
      tx.set(studioTitlePath(ADDRESS.accountId, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "Joins" });
    });
    const view = await readStudioStageView(world.rt, ADDRESS, personOf, "bridges", { reads: { release: world.release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" });
    return view.tools.map((tool) => ({ instrument: tool.detail.record.instrument, check: tool.detail.record.check, status: tool.status, value: tool.value, command: tool.detail.command }));
  };

  test("the passage's measuring rows show what the loop measured, and the bridge's row shows why it is held: nothing a person reads is missing", async () => {
    const world = await joinsWorld();
    await driveJoinsToPassage(world);
    await advanceStudio(world.db, ADDRESS, world.rt);
    const rows = await toolRows(world);
    const passage = rows.filter((row) => row.instrument === "passage-join-instruments");
    expect(passage.length).toBeGreaterThan(0);
    expect(passage.every((row) => row.status === "passed")).toBe(true);
    // The bridge's composite check ran with nothing to measure: `env_blocked`, drawn as a held row that says what it waits for.
    const bridge = rows.filter((row) => row.instrument === "bridge-continuity-composite");
    expect(bridge).toHaveLength(1);
    expect(bridge[0]).toMatchObject({ check: "measure", status: "held" });
    expect(bridge[0]?.value).toContain("no bridge take");
  });

  test("after a deciding pass of the passage's measuring gate the loop reaches the review: it asks for the join review agent, and stops only where that agent is unarmed", async () => {
    const world = await joinsWorld();
    await driveJoinsToPassage(world);
    await runGate(world.db, world.release, passageUnit("P1"), "technical", "instrument", { result: "pass", instrumentAvailable: true, detail: "measured" }, ADDRESS);
    const advanced = await advanceStudio(world.db, ADDRESS, world.rt);
    const asked = advanced.actions.some((action) => action.gate === "review" && action.authority === "agent");
    const waits = advanced.waiting.find((wait) => wait.step === "passage/P1 review agent");
    expect(asked || waits?.reasons.some((reason) => reason.startsWith("unarmed: join-review-agent")) === true).toBe(true);
    // Without the deciding pass the review is never reached: no action and no wait for it.
    const fresh = await joinsWorld();
    await driveJoinsToPassage(fresh);
    const before = await advanceStudio(fresh.db, ADDRESS, fresh.rt);
    expect(before.actions.some((action) => action.gate === "review")).toBe(false);
    expect(before.waiting.some((wait) => wait.step === "passage/P1 review agent")).toBe(false);
  });
});
