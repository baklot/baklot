import { expect, test } from "bun:test";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../../core/src/measurability.ts";
import { isRecord } from "../../../bridge/src/validation.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedActionPath, type Action } from "../../src/hosted/production-state.ts";
import { CUT_UNIT, shotUnit } from "../../src/hosted/studio/contract.ts";
import { enqueueStudioGateAction, StudioControllerRefused } from "../../src/hosted/studio/controller.ts";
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

test("a gate that may not run yet is not owed, in step with the controller's own refusal of it", async () => {
 const { db, runtime, release } = await stale();
 const owed = (await owedStudioFreeChecks(db, ADDRESS, runtime)).map(idOf);
 const enqueue = (unit: typeof CUT_UNIT, gate: string) =>
  enqueueStudioGateAction(db, ADDRESS, { unit, gate: gate as "still", authority: "instrument", cost: "free" }, { ...OPTIONS, release });
 // A shot with no still, a cut with no edit decision and an assembly before the cut lock passed: the controller refuses each, and none is owed.
 for (const [unit, gate, reason] of [[shotUnit("SH01"), "still", "no still of SH01"], [CUT_UNIT, "cut_lock", "the edit decision is not current"], [CUT_UNIT, "assembly", "assembly waits for cut_lock to pass"]] as const) {
  expect(owed).not.toContain(`${unit.id}/${gate}`);
  const refused: unknown = await enqueue(unit, gate).then(() => null, (error: unknown) => error);
  expect(refused).toBeInstanceOf(StudioControllerRefused);
  if (refused instanceof StudioControllerRefused) expect(refused.reasons.join(" | ")).toContain(reason);
 }
 // The shot whose still exists is owed, and the controller admits it.
 expect(owed).toContain("shot/SH02/still");
 await expect(enqueue(shotUnit("SH02"), "still")).resolves.toBeDefined();
}, 120_000);

test("an outstanding action whose claim lapsed runs first, so the checks behind it are not refused as blocked", async () => {
 const { db, runtime, release } = await stale();
 const enqueued = await enqueueStudioGateAction(db, ADDRESS, { unit: shotUnit("SH02"), gate: "still", authority: "instrument", cost: "free" }, { ...OPTIONS, release });
 await claimAction(db, enqueued.action.id, enqueued.production.revision);
 const later: StudioAdvanceRuntime = { ...runtime, clock: () => clock() + 10 * 60_000 };
 expect((await owedStudioFreeChecks(db, ADDRESS, later)).every((item) => !item.heldByLiveClaim)).toBe(true);
 const advance = await refreshStudioChecks(db, ADDRESS, later);
 expect(advance.waiting).toEqual([]);
 expect(advance.actions.some((item) => item.actionId === enqueued.action.id && item.step === "finished")).toBe(true);
 expect(await owedStudioFreeChecks(db, ADDRESS, later)).toEqual([]);
}, 120_000);
