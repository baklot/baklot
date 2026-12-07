import { describe, expect, test } from "bun:test";
import type { Principal } from "../../../core/src/studio/common.ts";
import { STUDIO_DEPENDENCY_GRAPH } from "../../src/hosted/studio/dependency-graph.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { ProductionRepository, StateConflict, hostedAccountKey, hostedActionPath, hostedProductionPath, type Json, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { INTENT_UNIT, studioHeadPath, type StudioUnitRef } from "../../src/hosted/studio/contract.ts";
import { STUDIO_GATE_ACTION_FORMAT } from "../../src/hosted/studio/kind.ts";
import { loadStudioArtifacts, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import {
  StudioControllerRefused,
  enqueueStudioGateAction,
  finishStudioGateAction,
  loadStudioBindingState,
  readStudioWorkflow,
  recompileStudioPlan,
  replanStudioProduction,
  startStudioIntent,
} from "../../src/hosted/studio/controller.ts";
import { studioGateBinding } from "../../src/hosted/studio/graph.ts";
import { F1_PRODUCTION_ID, f1Artifacts, f1Documents, f1Policy, f1Release } from "./fixtures/synthetic-production.ts";
import { placeF1Fixture } from "./fixtures/fixture-placement.ts";

/** Phase C1 slice S8: the controller's refusals, its fences and its view, on fixture F1 in MemoryStateDatabase. */

const ACCOUNT = "f1-account";
const PRODUCTION = F1_PRODUCTION_ID;
const ADDRESS = { accountId: ACCOUNT, productionId: PRODUCTION };
const BUDGET = 5_000_000;
const CLOCK_MS = Date.UTC(2026, 10, 11, 9, 0, 0);
const clock = () => CLOCK_MS;
const SKEW_MS = 1_000;
const LEASE_MS = 60_000;
const OPTIONS = { clock, maxClockSkewMs: SKEW_MS };
const RELEASE = f1Release();
const GATE = { ...OPTIONS, release: RELEASE };
const WORKFLOW = { release: RELEASE };
const PERSON: Principal = { kind: "person", accountId: "f1-owner" };

/** Commissions F1 and writes its contract documents. Nothing is compiled yet. */
async function seedF1(db: StateDatabase): Promise<void> {
  await commissionStudioProduction(db, { accountId: ACCOUNT, productionId: PRODUCTION, budgetLimitMicros: BUDGET, policy: f1Policy() }, { clock });
  await placeF1Fixture(db, ADDRESS, PERSON, clock);
  for (const doc of f1Documents()) {
    await writeStudioArtifact(
      db,
      { lineage: { from: "human_input" }, accountId: ACCOUNT, productionId: PRODUCTION, artifactId: doc.artifactId, type: doc.type, baseRevision: null, content: doc.content, author: PERSON, origin: "human_edit", summary: `F1 ${doc.artifactId}` },
      { clock },
    );
  }
  const series = f1Artifacts().find((artifact) => artifact.type === "series-state");
  await writeStudioArtifact(
    db,
    { lineage: { from: "human_input" }, accountId: ACCOUNT, productionId: PRODUCTION, artifactId: "series-state", type: "series-state", baseRevision: null, content: series!.content, author: PERSON, origin: "human_edit", summary: "F1 series state" },
    { clock },
  );
}

/** A store whose every write is counted, so a refused move can be shown to write nothing. */
function countingDb(db: StateDatabase, counter: { writes: number }): StateDatabase {
  return {
    get: db.get.bind(db),
    listActions: db.listActions.bind(db),
    transaction: <T>(body: (tx: StateTransaction) => Promise<T>) =>
      db.transaction<T>((tx) =>
        body({
          get: tx.get.bind(tx),
          create: <V>(path: string, value: V) => {
            counter.writes += 1;
            tx.create(path, value);
          },
          set: <V>(path: string, value: V) => {
            counter.writes += 1;
            tx.set(path, value);
          },
          delete: (path: string) => {
            counter.writes += 1;
            tx.delete(path);
          },
        }),
      ),
  };
}

/** The fence's documents as the store holds them: the production, the controller head and one action. */
async function fenceOf(db: StateDatabase, actionId: string): Promise<Json> {
  return {
    production: (await db.get(hostedProductionPath(ACCOUNT, PRODUCTION))) as Json,
    head: (await db.get(studioHeadPath(ACCOUNT, PRODUCTION))) as Json,
    action: (await db.get(hostedActionPath(ACCOUNT, actionId))) as Json,
  };
}

function intentGates(view: Awaited<ReturnType<typeof readStudioWorkflow>>) {
  const intent = view.graph!.stations.find((station) => station.id === "intent")!;
  return intent.units.find((unit) => unit.id === "intent")!.gates;
}

const PASS = (evidenceId: string) => ({ result: "pass" as const, evidenceId, instrumentAvailable: true, detail: "fixture pass" });

/** The refusal an attempt raised. Any other outcome fails the test, so a refused move is never mistaken for an admitted one. */
async function refusalOf(attempt: Promise<unknown>): Promise<StudioControllerRefused> {
  let caught: unknown = null;
  try {
    await attempt;
  } catch (error) {
    caught = error;
  }
  if (!(caught instanceof StudioControllerRefused)) throw new Error(`expected a refusal, got ${String(caught)}`);
  return caught;
}

describe("controller", () => {
  test("start intent refuses with no plan, and refuses twice", async () => {
    const db = new MemoryStateDatabase();
    await seedF1(db);
    await expect(startStudioIntent(db, ADDRESS, { clock })).rejects.toBeInstanceOf(StudioControllerRefused);

    await recompileStudioPlan(db, ADDRESS, { clock });
    const started = await startStudioIntent(db, ADDRESS, { clock });
    expect(started.head.planRevision).toBe(1);
    await expect(startStudioIntent(db, ADDRESS, { clock })).rejects.toBeInstanceOf(StateConflict);
  });

  test("re-plan is a no-op when current, and refuses while an action is pending or running", async () => {
    const db = new MemoryStateDatabase();
    await seedF1(db);
    await recompileStudioPlan(db, ADDRESS, { clock });
    await startStudioIntent(db, ADDRESS, { clock });
    expect((await replanStudioProduction(db, ADDRESS, { clock })).replanned).toBe(false);

    const enqueued = await enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate: "plan", authority: "instrument" }, GATE);
    // An autosave and a recompile make the head stale while the action is still pending.
    const script = (await loadStudioArtifacts(db, ADDRESS)).find((artifact) => artifact.artifactId === "script")!;
    // The script's content is the F1 fixture's own document, validated by the store when it was written.
    const scriptContent = script.content as Record<string, Json>;
    const lines = scriptContent.lines as { id: string; beatId: string; text: string }[];
    const edited = { ...scriptContent, lines: [{ ...lines[0]!, text: "The room is very bright." }, ...lines.slice(1)] };
    await writeStudioArtifact(db, { lineage: { from: "human_input" }, accountId: ACCOUNT, productionId: PRODUCTION, artifactId: "script", type: "script", baseRevision: script.revision, content: edited, author: PERSON, origin: "human_edit", summary: "Autosave" }, { clock });
    await recompileStudioPlan(db, ADDRESS, { clock });
    await expect(replanStudioProduction(db, ADDRESS, { clock })).rejects.toBeInstanceOf(StateConflict);

    const repository = new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: SKEW_MS, clock });
    const lease = await repository.claim(PRODUCTION, enqueued.action.id, enqueued.production.revision, "runner", "claim-1", LEASE_MS);
    expect(lease).not.toBeNull();
    await expect(replanStudioProduction(db, ADDRESS, { clock })).rejects.toBeInstanceOf(StateConflict);
  });

  test("enqueue refuses when re-plan is required or an action is outstanding, and its payload binds the free instrument nodes", async () => {
    const db = new MemoryStateDatabase();
    await seedF1(db);
    await recompileStudioPlan(db, ADDRESS, { clock });
    await startStudioIntent(db, ADDRESS, { clock });

    const enqueued = await enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate: "plan", authority: "instrument" }, GATE);
    const instruments = STUDIO_DEPENDENCY_GRAPH().evidence.filter((node) => node.unitKind === "intent" && node.gate === "plan" && node.authority === "instrument").map((node) => node.instrument);
    const expected = studioGateBinding(await loadStudioBindingState(db, ADDRESS, RELEASE), INTENT_UNIT, "plan", "instrument", { cost: "free", instruments });
    if (!expected.ok) throw new Error(`plan binding unavailable: ${expected.reasons.join("; ")}`);
    const payload = enqueued.action.payload as Record<string, Json>;
    expect(payload.format).toBe(STUDIO_GATE_ACTION_FORMAT);
    expect(payload.cost).toBe("free");
    expect(payload.binding).toEqual(JSON.parse(JSON.stringify(expected.binding)) as Json);

    await expect(enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate: "board", authority: "instrument" }, GATE)).rejects.toBeInstanceOf(StateConflict);

    const lease = await new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: SKEW_MS, clock }).claim(PRODUCTION, enqueued.action.id, enqueued.production.revision, "runner", "claim-1", LEASE_MS);
    await finishStudioGateAction(db, ADDRESS, { lease: lease!, expectedRevision: enqueued.production.revision, outcome: PASS("ev-plan") }, OPTIONS);

    // A contract edit and a recompile with no re-plan leave the head behind the pointer.
    const shot = f1Documents().find((doc) => doc.artifactId === "shot-contract/f1-s2")!;
    const current = (await loadStudioArtifacts(db, ADDRESS)).find((artifact) => artifact.artifactId === "shot-contract/f1-s2")!;
    await writeStudioArtifact(
      db,
      { lineage: { from: "human_input" }, accountId: ACCOUNT, productionId: PRODUCTION, artifactId: shot.artifactId, type: shot.type, baseRevision: current.revision, content: { ...(shot.content as Record<string, Json>), prompt: "Edited prompt." }, author: PERSON, origin: "human_edit", summary: "Edit" },
      { clock },
    );
    await recompileStudioPlan(db, ADDRESS, { clock });
    await expect(enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate: "board", authority: "instrument" }, GATE)).rejects.toThrow("re-plan required");
  });

  test("finish with an expired or stolen lease throws and leaves every document byte-identical", async () => {
    let now = CLOCK_MS;
    const movable = { clock: () => now, maxClockSkewMs: SKEW_MS };
    const base = new MemoryStateDatabase();
    await seedF1(base);
    await recompileStudioPlan(base, ADDRESS, { clock });
    await startStudioIntent(base, ADDRESS, { clock });
    const enqueued = await enqueueStudioGateAction(base, ADDRESS, { unit: INTENT_UNIT, gate: "plan", authority: "instrument" }, { ...movable, release: RELEASE });
    const repository = new ProductionRepository(base, ACCOUNT, { maxClockSkewMs: SKEW_MS, clock: movable.clock });
    const lease = (await repository.claim(PRODUCTION, enqueued.action.id, enqueued.production.revision, "runner", "claim-1", LEASE_MS))!;

    const counter = { writes: 0 };
    const db = countingDb(base, counter);
    const before = await fenceOf(db, enqueued.action.id);
    const writesBefore = counter.writes;

    now = CLOCK_MS + LEASE_MS + 10_000;
    await expect(finishStudioGateAction(db, ADDRESS, { lease, expectedRevision: enqueued.production.revision, outcome: PASS("ev-expired") }, movable)).rejects.toBeInstanceOf(StateConflict);
    expect(counter.writes).toBe(writesBefore);
    expect(await fenceOf(db, enqueued.action.id)).toEqual(before);

    // A second claim after expiry steals the action; the first lease is no longer the action's.
    const stolen = await repository.claim(PRODUCTION, enqueued.action.id, enqueued.production.revision, "other-runner", "claim-2", LEASE_MS);
    expect(stolen).not.toBeNull();
    const stolenBefore = await fenceOf(db, enqueued.action.id);
    const stolenWrites = counter.writes;
    await expect(finishStudioGateAction(db, ADDRESS, { lease, expectedRevision: enqueued.production.revision, outcome: PASS("ev-stolen") }, movable)).rejects.toBeInstanceOf(StateConflict);
    expect(counter.writes).toBe(stolenWrites);
    expect(await fenceOf(db, enqueued.action.id)).toEqual(stolenBefore);
  });

  test("the view reports pending for a gate that never ran and held with the reason for an unavailable binding", async () => {
    const db = new MemoryStateDatabase();
    await seedF1(db);
    await recompileStudioPlan(db, ADDRESS, { clock });
    await startStudioIntent(db, ADDRESS, { clock });

    const pending = intentGates(await readStudioWorkflow(db, ADDRESS, WORKFLOW));
    expect(pending.find((gate) => gate.id === "board")!.status).toBe("pending");
    expect(pending.find((gate) => gate.id === "plan")!.status).toBe("pending");

    // Remove the narration range that places the narrator's line. The plan no longer compiles, so every gate that binds
    // the plan has an unavailable binding.
    const shot = f1Documents().find((doc) => doc.artifactId === "shot-contract/f1-s1")!;
    const { narration: _narration, ...withoutNarration } = shot.content as Record<string, Json>;
    const current = (await loadStudioArtifacts(db, ADDRESS)).find((artifact) => artifact.artifactId === "shot-contract/f1-s1")!;
    await writeStudioArtifact(
      db,
      { lineage: { from: "human_input" }, accountId: ACCOUNT, productionId: PRODUCTION, artifactId: shot.artifactId, type: shot.type, baseRevision: current.revision, content: withoutNarration, author: PERSON, origin: "human_edit", summary: "Remove narration" },
      { clock },
    );
    const recompiled = await recompileStudioPlan(db, ADDRESS, { clock });
    expect(recompiled.changed).toBe(false);
    expect(recompiled.failures.length).toBeGreaterThan(0);

    const broken = await readStudioWorkflow(db, ADDRESS, WORKFLOW);
    expect(broken.plan.ok).toBe(false);
    const plan = intentGates(broken).find((gate) => gate.id === "plan")!;
    expect(plan.status).toBe("held");
    expect(plan.reason).toBe("Current evidence binding unavailable or invalid");
    expect(broken.unavailableBindings.plan!.length).toBeGreaterThan(0);
    expect(intentGates(broken).find((gate) => gate.id === "board")!.status).toBe("pending");
  });

  test("the controller cannot enqueue a gate on a shot unit or admit a take in C1 (still first)", async () => {
    const db = new MemoryStateDatabase();
    await seedF1(db);
    await recompileStudioPlan(db, ADDRESS, { clock });
    await startStudioIntent(db, ADDRESS, { clock });

    const shot: StudioUnitRef = { kind: "shot", id: "f1-s1", params: { shotId: "f1-s1" } };
    const state = await loadStudioBindingState(db, ADDRESS, RELEASE);
    // The still gate binds shot-still/{shotId}/{n} with no approval qualifier, so its binding resolves with no still. C1
    // refuses the shot unit itself. The gates that bind shot-still@approved (technical, review) are unavailable in C1.
    expect(studioGateBinding(state, shot, "still").ok).toBe(true);
    for (const gate of ["technical", "review"] as const) {
      const bound = studioGateBinding(state, shot, gate);
      expect(bound.ok).toBe(false);
      if (bound.ok) throw new Error(`${gate} resolved with no approved still`);
      expect(bound.reasons.some((reason) => reason.includes("@approved"))).toBe(true);
    }

    const still = await refusalOf(enqueueStudioGateAction(db, ADDRESS, { unit: shot, gate: "still", authority: "instrument" }, GATE));
    expect(still.reasons).toEqual(["unit f1-s1 is not in the run"]);
    const technical = await refusalOf(enqueueStudioGateAction(db, ADDRESS, { unit: shot, gate: "technical", authority: "instrument" }, GATE));
    expect(technical.reasons).toContain("unit f1-s1 is not in the run");
    expect(technical.reasons.some((reason) => reason.includes("@approved"))).toBe(true);
    expect(await db.listActions(hostedAccountKey(ACCOUNT), PRODUCTION)).toEqual([]);
  });

  test("readStudioWorkflow reports currency only for artifacts whose type has graph inputs", async () => {
    const db = new MemoryStateDatabase();
    await seedF1(db);
    await recompileStudioPlan(db, ADDRESS, { clock });
    await startStudioIntent(db, ADDRESS, { clock });

    const withInputs = (type: string): boolean => {
      const types = STUDIO_DEPENDENCY_GRAPH().artifactTypes as Readonly<Record<string, { readonly inputs: readonly unknown[] }>>;
      return types[type]!.inputs.length > 0;
    };
    const view = await readStudioWorkflow(db, ADDRESS, WORKFLOW);
    const expected = (await loadStudioArtifacts(db, ADDRESS)).filter((artifact) => withInputs(artifact.type)).map((artifact) => artifact.artifactId).sort();
    expect(view.currency.map((entry) => entry.artifactId)).toEqual(expected);
    expect(view.currency.some((entry) => entry.artifactId === "production-plan")).toBe(true);
    expect(view.currency.some((entry) => entry.artifactId === "brief")).toBe(false);
  });

  test("enqueue with a release missing a plan instrument is refused, names it, and writes nothing", async () => {
    const base = new MemoryStateDatabase();
    await seedF1(base);
    await recompileStudioPlan(base, ADDRESS, { clock });
    await startStudioIntent(base, ADDRESS, { clock });
    const counter = { writes: 0 };
    const db = countingDb(base, counter);
    const missing = { ...RELEASE, instruments: Object.fromEntries(Object.entries(RELEASE.instruments).filter(([id]) => id !== "plan-preflight")) };
    const refused = await refusalOf(enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate: "plan", authority: "instrument" }, { ...OPTIONS, release: missing }));
    expect(refused.reasons.some((reason) => reason.includes("plan-preflight"))).toBe(true);
    expect(counter.writes).toBe(0);
    expect(await db.listActions(hostedAccountKey(ACCOUNT), PRODUCTION)).toEqual([]);
  });
});
