import { studioGateControlsDir } from '../../src/hosted/studio/pack/load.ts';
import { fixedAgentReadiness } from "./fixtures/readiness-port.ts";
import { describe, expect, test } from "bun:test";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../../core/src/measurability.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedActionPath, hostedProductionPath, type Action, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { STUDIO_AFTER_ACT_ORDER, STUDIO_AFTER_ACT_STEPS, afterStudioAct } from "../../src/hosted/studio/after-act.ts";
import { commitStudioTransition, outstandingStudioActions, readStudioHead, StudioControllerRefused } from "../../src/hosted/studio/controller-core.ts";
import { StudioRendererWaiting } from "../../src/hosted/studio/renderer-wait.ts";
import { advanceStudio, refreshStudioChecks, runStudioGate } from "../../src/hosted/studio/loop.ts";
import { ensureStudioLibrary, studioLibraryAddress } from "../../src/hosted/studio/library.ts";
import { seedStudioStarter } from "../../src/hosted/studio/starter.ts";
import { enqueueStudioGateAction, finishStudioGateAction, openStudioCutReview, openStudioEscalation, openStudioIntentReview, openStudioStillRound, recompileStudioPlan, replanStudioProduction, startStudioIntent } from "../../src/hosted/studio/controller.ts";
import { INTENT_UNIT } from "../../src/hosted/studio/contract.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeHoldPath, type StudioResumeHold } from "../../src/hosted/studio/resume-hold.ts";
import { STUDIO_ARCHIVED_FORMAT, studioArchivedPath } from "../../src/hosted/studio/production-listing.ts";

const address = { accountId: "acct_after_act", productionId: "studio-after-act" };
const person = { kind: "person" as const, accountId: address.accountId };
const clock = () => Date.UTC(2026, 10, 12, 9);
const options = { isProven: createIsProvenFromRegistry(loadControlsRegistry(studioGateControlsDir())), clock, leaseMs: 60_000, maxClockSkewMs: 1_000 };
const holdId = "03f16684-cb07-4897-82d8-0dbba29f369c";
const held: StudioResumeHold = {
  format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: new Date(clock()).toISOString(), archivedBy: person,
  source: { kind: "archive_act", id: "archive-test" }, state: "held",
};
const released: StudioResumeHold = {
  ...held, state: "released", release: { previewDigest: `sha256:${"a".repeat(64)}`, at: new Date(clock()).toISOString(), by: person }, wake: "done",
};

function observeDb(base: StateDatabase, observed: { writes: number; discoveries: number }): StateDatabase {
  return {
    get: async <T>(path: string) => {
      if (path === hostedProductionPath(address.accountId, address.productionId)) observed.discoveries++;
      return base.get<T>(path);
    },
    listActions: async (accountKey, productionId) => {
      observed.discoveries++;
      return base.listActions(accountKey, productionId);
    },
    transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => base.transaction((tx) => body({
      get: tx.get.bind(tx),
      create: (path, value) => { observed.writes++; tx.create(path, value); },
      set: (path, value) => { observed.writes++; tx.set(path, value); },
      delete: (path) => { observed.writes++; tx.delete(path); },
    })),
  };
}

describe("afterStudioAct", () => {
  test("installed advancers follow the fixed production turn order", () => {
    expect(STUDIO_AFTER_ACT_ORDER).toEqual(["intent", "study", "agent", "production", "editorial", "delivery"]);
    const names = STUDIO_AFTER_ACT_STEPS.map((step) => step.name);
    expect(names).toEqual(["intent", "study", "agent", "production", "editorial", "delivery"]);
    const positions = names.map((name) => STUDIO_AFTER_ACT_ORDER.indexOf(name));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...new Set(positions)].sort((a, b) => a - b));
  });

  test("an ordinary retry still follows the normal production turn", async () => {
    const db = new MemoryStateDatabase();
    const runtime = { db, agentReadiness: fixedAgentReadiness(), interpreter: null, ...options };
    const steps = STUDIO_AFTER_ACT_STEPS as unknown as Array<(typeof STUDIO_AFTER_ACT_STEPS)[number]>;
    const before = steps.splice(0);
    const seen: string[] = [];
    for (const entry of before) steps.push({ name: entry.name, run: async () => { seen.push(entry.name); } });
    try {
      expect(await afterStudioAct(runtime, address, { kind: "retry", stageId: "takes", retryId: "retry_ordinary" }, null)).toBe("delivered");
      expect(seen).toEqual(["intent", "study", "production", "editorial", "delivery"]);
    } finally {
      steps.splice(0, steps.length, ...before);
    }
  });

  test("commission advances the same starter intent as the original loop", async () => {
    const direct = new MemoryStateDatabase();
    const throughAct = new MemoryStateDatabase();
    await seedStudioStarter(direct, address, person, { clock });
    await seedStudioStarter(throughAct, address, person, { clock });
    await advanceStudio(direct, address, options);
    expect(await afterStudioAct({ db: throughAct, agentReadiness: fixedAgentReadiness(), interpreter: null, ...options }, address, { kind: "commission" })).toBe("delivered");
    const directHead = await readStudioHead(direct, address);
    const actHead = await readStudioHead(throughAct, address);
    expect(actHead?.planRevision).toBe(directHead?.planRevision);
    expect(actHead?.planDigest).toBe(directHead?.planDigest);
    expect(actHead?.planRevision).toBe(1);
    const summary = async (db: MemoryStateDatabase) => (await outstandingStudioActions(db, address)).map((action) => ({ kind: action.kind, status: action.status, payload: action.payload }));
    expect(await summary(throughAct)).toEqual(await summary(direct));
    expect((await summary(throughAct)).length).toBeGreaterThan(0);
  });

  test("held, archived and old-epoch turns stop before discovery or writes across direct advancement", async () => {
    const lease = { actionId: "gate", productionId: address.productionId, owner: "runner", claimId: "claim", epoch: 1, workEpoch: null, expiresAtMs: clock() + 60_000 };
    const finish = { lease, expectedRevision: 0, outcome: { result: "pass" as const, evidenceId: "gate", instrumentAvailable: true, detail: "pass" } };
    const opening = { release: STUDIO_GATE_RELEASE(), eligibleReviewersByRole: {}, viewingDigests: [], workingDocumentsShown: [] };
    for (const mode of ["paused", "archived", "old_epoch"] as const) {
      const base = new MemoryStateDatabase();
      await base.transaction(async (tx) => {
        tx.set(studioResumeHoldPath(address), mode === "old_epoch" ? released : held);
        if (mode === "archived") tx.set(studioArchivedPath(address.accountId), {
          format: STUDIO_ARCHIVED_FORMAT, productions: [{ productionId: address.productionId, archivedAt: held.archivedAt, archivedBy: person, holdId }],
        });
      });
      const observed = { writes: 0, discoveries: 0 };
      const db = observeDb(base, observed);
      const runtime = { db, agentReadiness: fixedAgentReadiness(), interpreter: null, ...options };
      const reason = mode === "paused" ? "production_paused" : mode === "archived" ? "production_archived" : "work_epoch_changed";
      expect(await afterStudioAct(runtime, address, { kind: "commission" }, null)).toBe("stopped");
      expect(await afterStudioAct(runtime, address, { kind: "action_finished", actionId: "missing" }, null)).toBe("stopped");
      const attempts = [
        () => advanceStudio(db, address, { ...options, expectedEpoch: null }),
        () => refreshStudioChecks(db, address, { ...options, expectedEpoch: null }),
        () => recompileStudioPlan(db, address, { clock, expectedEpoch: null }),
        () => startStudioIntent(db, address, { clock, expectedEpoch: null }),
        () => replanStudioProduction(db, address, { clock, expectedEpoch: null }),
        () => enqueueStudioGateAction(db, address, { unit: INTENT_UNIT, gate: "plan", authority: "instrument" }, { clock, maxClockSkewMs: 1_000, release: STUDIO_GATE_RELEASE(), expectedEpoch: null }),
        () => runStudioGate(db, address, lease, 0, { ...options, expectedEpoch: null }),
        () => finishStudioGateAction(db, address, finish, { clock, maxClockSkewMs: 1_000, expectedEpoch: null }),
        () => commitStudioTransition(db, address, { expectedRevision: 0, eventId: "test", kind: "test", payload: {} }, { clock, maxClockSkewMs: 1_000, expectedEpoch: null }),
        () => openStudioStillRound(db, address, { ...opening, shotIds: ["shot"] }, { clock, expectedEpoch: null }),
        () => openStudioCutReview(db, address, opening, { clock, expectedEpoch: null }),
        () => openStudioIntentReview(db, address, "plan", opening, { clock, expectedEpoch: null }),
        () => openStudioEscalation(db, address, "shot", opening, { clock, expectedEpoch: null }),
      ];
      for (const attempt of attempts) await expect(attempt()).rejects.toThrow(reason);
      expect(observed).toEqual({ writes: 0, discoveries: 0 });
    }
  });

  test("a pre-hold gate lease is stale after release even without a caller epoch", async () => {
    const base = new MemoryStateDatabase();
    await base.transaction(async (tx) => { tx.set(studioResumeHoldPath(address), released); });
    const observed = { writes: 0, discoveries: 0 };
    const db = observeDb(base, observed);
    const lease = { actionId: "gate", productionId: address.productionId, owner: "runner", claimId: "claim", epoch: 1, expiresAtMs: clock() + 60_000 };
    const finish = { lease, expectedRevision: 0, outcome: { result: "pass" as const, evidenceId: "gate", instrumentAvailable: true, detail: "pass" } };
    await expect(runStudioGate(db, address, lease, 0, options)).rejects.toThrow("work_epoch_changed");
    await expect(finishStudioGateAction(db, address, finish, { clock, maxClockSkewMs: 1_000 })).rejects.toThrow("work_epoch_changed");
    await expect(commitStudioTransition(db, address, {
      expectedRevision: 0, eventId: "test", kind: "test", payload: {}, lease, action: { result: {} },
    }, { clock, maxClockSkewMs: 1_000 })).rejects.toThrow("work_epoch_changed");
    expect(observed).toEqual({ writes: 0, discoveries: 0 });
  });

  test("a later released epoch stops an old turn between advancers, while the current epoch delivers", async () => {
    const base = new MemoryStateDatabase();
    const runtime = { db: base, agentReadiness: fixedAgentReadiness(), interpreter: null, ...options };
    const steps = STUDIO_AFTER_ACT_STEPS as unknown as Array<(typeof STUDIO_AFTER_ACT_STEPS)[number]>;
    const before = steps.splice(0);
    const seen: string[] = [];
    steps.push(
      {
        name: "intent", run: async () => {
          seen.push("intent");
          await base.transaction(async (tx) => { tx.set(studioResumeHoldPath(address), released); });
        }
      },
      { name: "agent", run: async () => { seen.push("agent"); } },
    );
    try {
      expect(await afterStudioAct(runtime, address, { kind: "commission" }, null)).toBe("stopped");
      expect(seen.splice(0)).toEqual(["intent"]);
      steps[0] = { name: "intent", run: async () => { seen.push("intent"); } };
      expect(await afterStudioAct(runtime, address, { kind: "commission" }, holdId)).toBe("delivered");
      expect(seen).toEqual(["intent", "agent"]);
    } finally {
      steps.splice(0, steps.length, ...before);
    }
  });

  test("a turn that crosses a hold and release cannot publish its old intent", async () => {
    const base = new MemoryStateDatabase();
    await seedStudioStarter(base, address, person, { clock });
    await recompileStudioPlan(base, address, { clock });
    const observed = { writes: 0, discoveries: 0 };
    const counted = observeDb(base, observed);
    let moved = false;
    const db: StateDatabase = {
      get: counted.get.bind(counted),
      listActions: counted.listActions.bind(counted),
      transaction: async <T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> => {
        if (!moved) {
          moved = true;
          await base.transaction(async (tx) => { tx.set(studioResumeHoldPath(address), released); });
        }
        return counted.transaction(body);
      },
    };
    await expect(startStudioIntent(db, address, { clock, expectedEpoch: null })).rejects.toThrow("work_epoch_changed");
    expect(moved).toBe(true);
    expect(observed.writes).toBe(0);
    expect(await readStudioHead(base, address)).toBeNull();
  });

  test("a finished production action advances pending intent through the real loop", async () => {
    const db = new MemoryStateDatabase();
    await seedStudioStarter(db, address, person, { clock });
    const action: Action = {
      id: "finished-production-media", productionId: address.productionId, kind: "studio.media", paid: false,
      payload: null, fingerprint: "finished-production-media", status: "succeeded", epoch: 1, owner: null,
      claimId: null, expiresAtMs: null, createdAtMs: clock(), updatedAtMs: clock(), result: null,
    };
    await db.transaction(async (tx) => { tx.create(hostedActionPath(address.accountId, action.id), action); });
    expect(await readStudioHead(db, address)).toBeNull();
    await afterStudioAct({ db, agentReadiness: fixedAgentReadiness(), interpreter: null, ...options }, address, { kind: "action_finished", actionId: action.id });
    expect((await readStudioHead(db, address))?.planRevision).toBe(1);
    expect((await outstandingStudioActions(db, address)).length).toBeGreaterThan(0);
  });

  test("only a terminal media action at an actual library address uses library completion", async () => {
    const db = new MemoryStateDatabase();
    const library = studioLibraryAddress(address.accountId);
    const action: Action = {
      id: "library-held", productionId: library.productionId, kind: "studio.media", paid: false,
      payload: null, fingerprint: "library-held", status: "succeeded", epoch: 1, owner: null,
      claimId: null, expiresAtMs: null, createdAtMs: clock(), updatedAtMs: clock(),
      result: { outcome: "held", reason: "spend_refused" },
    };
    const runtime = { db, agentReadiness: fixedAgentReadiness(), interpreter: null, ...options };
    await db.transaction(async (tx) => { tx.create(hostedActionPath(library.accountId, action.id), action); });
    await expect(afterStudioAct(runtime, library, { kind: "action_finished", actionId: action.id })).rejects.toThrow("finished library action unavailable");
    await ensureStudioLibrary(db, library.accountId);
    await afterStudioAct(runtime, library, { kind: "action_finished", actionId: action.id });
    await db.transaction(async (tx) => { tx.set(hostedActionPath(library.accountId, action.id), { ...action, kind: "studio.generate" }); });
    await expect(afterStudioAct(runtime, library, { kind: "action_finished", actionId: action.id })).rejects.toThrow("finished library action unavailable");
    await db.transaction(async (tx) => { tx.set(hostedActionPath(library.accountId, action.id), { ...action, status: "pending" }); });
    await expect(afterStudioAct(runtime, library, { kind: "action_finished", actionId: action.id })).rejects.toThrow("finished action unavailable");
  });

  test("only a terminal provider action of this production advances, skipping the agent step", async () => {
    const db = new MemoryStateDatabase();
    const runtime = { db, agentReadiness: fixedAgentReadiness(), interpreter: null, ...options };
    const steps = STUDIO_AFTER_ACT_STEPS as unknown as Array<(typeof STUDIO_AFTER_ACT_STEPS)[number]>;
    const before = steps.splice(0);
    const seen: string[] = [];
    steps.push(
      { name: "intent", run: async () => { seen.push("intent"); } },
      { name: "agent", run: async () => { seen.push("agent"); } },
      { name: "production", run: async () => { seen.push("production"); } },
    );
    const make = (id: string, kind: string, status: Action["status"], productionId = address.productionId): Action => ({
      id, productionId, kind, paid: false, payload: null, fingerprint: id, status, epoch: 1,
      owner: null, claimId: null, expiresAtMs: null, createdAtMs: 1, updatedAtMs: 1, result: null,
    });
    try {
      for (const kind of ["studio.media", "studio.generate", "studio.interpret"]) {
        for (const status of ["succeeded", "failed"] as const) {
          const id = `${kind}-${status}`;
          await db.transaction(async (tx) => { tx.create(hostedActionPath(address.accountId, id), make(id, kind, status)); });
          await afterStudioAct(runtime, address, { kind: "action_finished", actionId: id });
          expect(seen.splice(0)).toEqual(["intent", "production"]);
        }
      }
      for (const invalid of [
        make("pending", "studio.media", "pending"),
        make("running", "studio.generate", "running"),
        make("wrong-kind", "studio.gate", "succeeded"),
        make("wrong-production", "studio.media", "succeeded", "other-production"),
      ]) {
        await db.transaction(async (tx) => { tx.create(hostedActionPath(address.accountId, invalid.id), invalid); });
        await expect(afterStudioAct(runtime, address, { kind: "action_finished", actionId: invalid.id })).rejects.toThrow("finished action unavailable");
        expect(seen).toEqual([]);
      }
      await expect(afterStudioAct(runtime, address, { kind: "action_finished", actionId: "missing" })).rejects.toThrow("finished action unavailable");
      await afterStudioAct(runtime, address, { kind: "work_finished", workId: "finished-work" });
      expect(seen).toEqual(["intent", "agent", "production"]);
    } finally {
      steps.splice(0, steps.length, ...before);
    }
  });

  test("only the typed renderer-wait exception on action completion defers and continues", async () => {
    const db = new MemoryStateDatabase();
    const runtime = { db, agentReadiness: fixedAgentReadiness(), interpreter: null, ...options };
    const finished: Action = {
      id: "finished", productionId: address.productionId, kind: "studio.generate", paid: false,
      payload: null, fingerprint: "finished", status: "succeeded", epoch: 1, owner: null,
      claimId: null, expiresAtMs: null, createdAtMs: 1, updatedAtMs: 1, result: null,
    };
    await db.transaction(async (tx) => { tx.create(hostedActionPath(address.accountId, finished.id), finished); });
    const steps = STUDIO_AFTER_ACT_STEPS as unknown as Array<(typeof STUDIO_AFTER_ACT_STEPS)[number]>;
    const before = steps.splice(0);
    const seen: string[] = [];
    let failure: unknown = new StudioRendererWaiting("step-id");
    steps.push(
      { name: "production", run: async () => { seen.push("production"); throw failure; } },
      { name: "editorial", run: async () => { seen.push("editorial"); } },
    );
    try {
      await afterStudioAct(runtime, address, { kind: "action_finished", actionId: finished.id });
      expect(seen.splice(0)).toEqual(["production", "editorial"]);
      failure = new StudioControllerRefused("other", ["not_renderer_wait"]);
      await expect(afterStudioAct(runtime, address, { kind: "action_finished", actionId: finished.id })).rejects.toThrow("other");
      expect(seen.splice(0)).toEqual(["production"]);
      failure = new StudioControllerRefused("generic wait", ["renderer_wait", "step-id"]);
      await expect(afterStudioAct(runtime, address, { kind: "action_finished", actionId: finished.id })).rejects.toThrow("generic wait");
      expect(seen.splice(0)).toEqual(["production"]);
      failure = new Error("renderer_wait");
      await expect(afterStudioAct(runtime, address, { kind: "action_finished", actionId: finished.id })).rejects.toThrow("renderer_wait");
      expect(seen.splice(0)).toEqual(["production"]);
      failure = new StudioRendererWaiting("step-id");
      await expect(afterStudioAct(runtime, address, { kind: "work_finished", workId: "finished-work" })).rejects.toThrow("the renderer wait resumes this step");
      expect(seen).toEqual(["production"]);
    } finally {
      steps.splice(0, steps.length, ...before);
    }
  });
});
