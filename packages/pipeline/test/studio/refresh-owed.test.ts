import { expect, test } from "bun:test";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../../core/src/measurability.ts";
import { isRecord } from "../../../bridge/src/validation.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedActionPath, type Action } from "../../src/hosted/production-state.ts";
import { shotUnit } from "../../src/hosted/studio/contract.ts";
import { enqueueStudioGateAction } from "../../src/hosted/studio/controller.ts";
import type { StudioMeasurePort, StudioMeasureRequest } from "../../src/hosted/studio/instruments/media/port.ts";
import { owedStudioFreeChecks, refreshStudioChecks, type StudioAdvanceRuntime } from "../../src/hosted/studio/loop.ts";
import { ADDRESS, claimAction, clock, FLOW_TAKE_FRAMES, generate, lockIntent, OPTIONS, runtimeOf } from "./fixtures/produce-flow.ts";
import { seedF3 } from "./fixtures/produce-production.ts";

/**
 * `owedStudioFreeChecks` is the one predicate the refresh pass and its post-check share: it names exactly the free instrument checks one
 * `refreshStudioChecks` pass would run, and a pass past its deadline starts none of them.
 */

const MEASURES = { medium: "photoreal", renderStyle: "natural light", forbidText: false, clauses: [], tracks: [] };

const measure: StudioMeasurePort = {
 async measure(request: StudioMeasureRequest) {
  return {
   checks: request.checks.map((check) => ({
    check, result: "pass" as const, reasons: [],
    measured: { command: ["fixture"], input: request.subject.files.map((file) => file.label), sha256: request.subject.files[0]!.digest, values: {}, ran: "2026-11-24T00:00:00.000Z", tool: "fixture", toolVersion: "1", read: null },
   })),
  };
 },
};

async function stale() {
 const db = new MemoryStateDatabase();
 const seeded = await seedF3(db, { clock, generatedTakeFrames: FLOW_TAKE_FRAMES, generatedMeasures: MEASURES });
 await lockIntent(db, seeded.release);
 await generate(db, runtimeOf(seeded.release, async (run) => run()), "SH02", "shot-still");
 const runtime: StudioAdvanceRuntime = { isProven: createIsProvenFromRegistry(loadControlsRegistry()), clock, leaseMs: 60_000, maxClockSkewMs: 1_000, release: seeded.release, measure };
 return { db, runtime, release: seeded.release };
}

const idOf = (item: { readonly unitId: string; readonly gate: string }): string => `${item.unitId}/${item.gate}`;

test("the owed predicate names exactly what one pass runs, and nothing once the pass has run", async () => {
 const { db, runtime } = await stale();
 const owed = await owedStudioFreeChecks(db, ADDRESS, runtime);
 expect(owed.map(idOf)).toContain("shot/SH02/still");
 expect(owed.every((item) => !item.heldByLiveClaim)).toBe(true);
 const advance = await refreshStudioChecks(db, ADDRESS, runtime);
 expect(advance.deferred).toBeUndefined();
 const ran: string[] = [];
 for (const item of advance.actions.filter((entry) => entry.authority === "instrument" && entry.step === "finished")) {
  const action = await db.get<Action>(hostedActionPath(ADDRESS.accountId, item.actionId));
  const payload: unknown = action?.payload;
  ran.push(`${isRecord(payload) ? String(payload["unitId"]) : "none"}/${item.gate}`);
 }
 expect([...ran].sort()).toEqual(owed.map(idOf).sort());
 expect(await owedStudioFreeChecks(db, ADDRESS, runtime)).toEqual([]);
 expect((await refreshStudioChecks(db, ADDRESS, runtime)).actions).toEqual([]);
}, 120_000);

test("a deadline already passed starts no check and reports the pass as deferred", async () => {
 const { db, runtime } = await stale();
 const before = await owedStudioFreeChecks(db, ADDRESS, runtime);
 expect(before.length).toBeGreaterThan(0);
 const advance = await refreshStudioChecks(db, ADDRESS, { ...runtime, untilMs: clock() });
 expect(advance.deferred).toBe(true);
 expect(advance.actions).toEqual([]);
 expect(await owedStudioFreeChecks(db, ADDRESS, runtime)).toEqual(before);
 const later = await refreshStudioChecks(db, ADDRESS, { ...runtime, untilMs: clock() + 1 });
 expect(later.deferred).toBeUndefined();
 expect(await owedStudioFreeChecks(db, ADDRESS, runtime)).toEqual([]);
}, 120_000);

test("a check whose action another worker holds under a live lease is owed but held, and the pass does not take it", async () => {
 const { db, runtime, release } = await stale();
 const enqueued = await enqueueStudioGateAction(db, ADDRESS, { unit: shotUnit("SH02"), gate: "still", authority: "instrument", cost: "free" }, { ...OPTIONS, release });
 await claimAction(db, enqueued.action.id, enqueued.production.revision);
 const owed = await owedStudioFreeChecks(db, ADDRESS, runtime);
 expect(owed.find((item) => idOf(item) === "shot/SH02/still")?.heldByLiveClaim).toBe(true);
 const advance = await refreshStudioChecks(db, ADDRESS, runtime);
 expect(advance.actions.filter((item) => item.actionId === enqueued.action.id)).toEqual([]);
 expect((await owedStudioFreeChecks(db, ADDRESS, runtime)).find((item) => idOf(item) === "shot/SH02/still")?.heldByLiveClaim).toBe(true);
}, 120_000);
