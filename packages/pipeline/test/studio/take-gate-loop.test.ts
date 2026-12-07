import { studioGateControlsDir } from '../../src/hosted/studio/pack/load.ts';
import { expect, test } from "bun:test";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../../core/src/measurability.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedActionPath, type Action } from "../../src/hosted/production-state.ts";
import type { StudioGateOutcome } from "../../src/hosted/studio/contract.ts";
import { readStudioProductionView } from "../../src/hosted/studio/controller.ts";
import type { StudioMeasurePort, StudioMeasureRequest } from "../../src/hosted/studio/instruments/media/port.ts";
import { refreshStudioChecks } from "../../src/hosted/studio/loop.ts";
import { ADDRESS, clock, FLOW_TAKE_FRAMES, generate, judgeStillGate, lockIntent, reviewStills, runtimeOf } from "./fixtures/produce-flow.ts";
import { seedF3 } from "./fixtures/produce-production.ts";

/**
 * A shot's take gate is bound to its approved still (`shot-still/{shotId}@approved`), and a take is measured against that still.
 * The approved still exists only in the evaluation's qualified table, so the gate runs over the evaluated state, as it was
 * enqueued on it. Over the plain binding state the loop could not rebuild the gate's binding at all: every take gate it ran
 * finished env_blocked as binding_moved, and no take gate could ever decide (W2-MEASURE lane l-g).
 */

const MEASURES = { medium: "photoreal", renderStyle: "natural light", forbidText: false, clauses: [], tracks: [] };

const measured = (request: StudioMeasureRequest) => ({
 command: ["fixture"], input: request.subject.files.map((file) => file.label), sha256: request.subject.files[0]!.digest,
 values: {}, ran: "2026-11-24T00:00:00.000Z", tool: "fixture", toolVersion: "1", read: null,
});

test("a take gate the loop runs reads its approved still, so its checks decide instead of reporting the binding moved", async () => {
 const db = new MemoryStateDatabase();
 const seeded = await seedF3(db, { clock, generatedTakeFrames: FLOW_TAKE_FRAMES, generatedMeasures: MEASURES });
 const release = seeded.release;
 await lockIntent(db, release);
 const runtime = runtimeOf(release, async (run) => run());
 await generate(db, runtime, "SH02", "shot-still");
 await judgeStillGate(db, runtime, release, "SH02");
 await reviewStills(db, release, ["SH02"], { SH02: "approve" });
 await generate(db, runtime, "SH02", "take");

 const seen: StudioMeasureRequest[] = [];
 const measure: StudioMeasurePort = {
  async measure(request) {
   seen.push(request);
   return { checks: request.checks.map((check) => ({ check, result: "pass" as const, reasons: [], measured: measured(request) })) };
  },
 };
 await refreshStudioChecks(db, ADDRESS, { isProven: createIsProvenFromRegistry(loadControlsRegistry(studioGateControlsDir())), clock, leaseMs: 60_000, maxClockSkewMs: 1_000, release, measure });

 const view = await readStudioProductionView(db, ADDRESS, release);
 const evidence = view.run!.evidence.find((item) => item.unitId === "shot/SH02" && item.gate === "technical" && item.authority === "instrument");
 expect(evidence).toBeDefined();
 const action = await db.get<Action>(hostedActionPath(ADDRESS.accountId, evidence!.evidenceId));
 const outcome = action?.result as StudioGateOutcome | null | undefined;
 expect(outcome?.detail).not.toContain("binding_moved");
 expect(outcome?.result).toBe("pass");
 expect(outcome?.checks?.map((check) => check.instrument)).toContain("container-facts-ffprobe");
 const frame = seen.find((request) => request.operation === "frame_match");
 expect(frame?.subject.files.map((file) => file.role)).toEqual(["take", "still"]);
 expect(frame?.subject.files.every((file) => file.ref !== undefined)).toBe(true);
}, 120_000);
