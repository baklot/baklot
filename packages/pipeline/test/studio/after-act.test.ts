import { fixedAgentReadiness } from "./fixtures/readiness-port.ts";
import { describe, expect, test } from "bun:test";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../../core/src/measurability.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedActionPath, type Action } from "../../src/hosted/production-state.ts";
import { STUDIO_AFTER_ACT_ORDER, STUDIO_AFTER_ACT_STEPS, afterStudioAct } from "../../src/hosted/studio/after-act.ts";
import { outstandingStudioActions, readStudioHead, StudioControllerRefused } from "../../src/hosted/studio/controller-core.ts";
import { StudioRendererWaiting } from "../../src/hosted/studio/renderer-wait.ts";
import { advanceStudio } from "../../src/hosted/studio/loop.ts";
import { ensureStudioLibrary, studioLibraryAddress } from "../../src/hosted/studio/library.ts";
import { seedStudioStarter } from "../../src/hosted/studio/starter.ts";

const address = { accountId: "acct_after_act", productionId: "studio-after-act" };
const person = { kind: "person" as const, accountId: address.accountId };
const clock = () => Date.UTC(2026, 10, 12, 9);
const options = { isProven: createIsProvenFromRegistry(loadControlsRegistry()), clock, leaseMs: 60_000, maxClockSkewMs: 1_000 };

describe("afterStudioAct", () => {
  test("installed advancers follow the fixed production turn order", () => {
    expect(STUDIO_AFTER_ACT_ORDER).toEqual(["intent", "agent", "production", "editorial", "delivery"]);
    const names = STUDIO_AFTER_ACT_STEPS.map((step) => step.name);
    expect(names).toContain("intent");
    const positions = names.map((name) => STUDIO_AFTER_ACT_ORDER.indexOf(name));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...new Set(positions)].sort((a, b) => a - b));
  });

  test("commission advances the same starter intent as the original loop", async () => {
    const direct = new MemoryStateDatabase();
    const throughAct = new MemoryStateDatabase();
    await seedStudioStarter(direct, address, person, { clock });
    await seedStudioStarter(throughAct, address, person, { clock });
    await advanceStudio(direct, address, options);
    await afterStudioAct({ db: throughAct, agentReadiness: fixedAgentReadiness(), interpreter: null, ...options }, address, { kind: "commission" });
    const directHead = await readStudioHead(direct, address);
    const actHead = await readStudioHead(throughAct, address);
    expect(actHead?.planRevision).toBe(directHead?.planRevision);
    expect(actHead?.planDigest).toBe(directHead?.planDigest);
    expect(actHead?.planRevision).toBe(1);
    const summary = async (db: MemoryStateDatabase) => (await outstandingStudioActions(db, address)).map((action) => ({ kind: action.kind, status: action.status, payload: action.payload }));
    expect(await summary(throughAct)).toEqual(await summary(direct));
    expect((await summary(throughAct)).length).toBeGreaterThan(0);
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
