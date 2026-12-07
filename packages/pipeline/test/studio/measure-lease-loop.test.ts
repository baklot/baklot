import { studioGateControlsDir } from '../../src/hosted/studio/pack/load.ts';
import { expect, test } from "bun:test";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../../core/src/measurability.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedActionPath, type Action } from "../../src/hosted/production-state.ts";
import type { StudioGateOutcome } from "../../src/hosted/studio/contract.ts";
import { readStudioProductionView } from "../../src/hosted/studio/controller.ts";
import type { StudioMeasurePort, StudioMeasureRequest } from "../../src/hosted/studio/instruments/media/port.ts";
import { refreshStudioChecks } from "../../src/hosted/studio/loop.ts";
import { ADDRESS, CLOCK_MS, FLOW_TAKE_FRAMES, generate, judgeStillGate, lockIntent, reviewStills, runtimeOf } from "./fixtures/produce-flow.ts";
import { seedF3 } from "./fixtures/produce-production.ts";

/**
 * A gate action's lease is 30 seconds on the server, and a media measurement can run for minutes. The result of a measurement
 * commits under the lease that claimed the action, so a lease the measurement outlasts would discard a finished measurement and
 * run it again for ever. A port that declares its deadline gets a claim sized for it, and the measurement is stopped at that deadline.
 */

const MEASURES = { medium: "photoreal", renderStyle: "natural light", forbidText: false, clauses: [], tracks: [] };
const LEASE_MS = 30_000;
/** Each measurement takes twice the lease the server grants a gate action, on a clock the measurement itself advances. */
const MEASUREMENT_MS = 60_000;

const measured = (request: StudioMeasureRequest) => ({
  command: ["fixture"], input: request.subject.files.map((file) => file.label), sha256: request.subject.files[0]!.digest,
  values: {}, ran: "2026-11-24T00:00:00.000Z", tool: "fixture", toolVersion: "1", read: null,
});

async function runTakeGates(deadlineMs: number | undefined) {
  const db = new MemoryStateDatabase();
  const seeded = await seedF3(db, { clock: () => CLOCK_MS, generatedTakeFrames: FLOW_TAKE_FRAMES, generatedMeasures: MEASURES });
  const release = seeded.release;
  await lockIntent(db, release);
  const runtime = runtimeOf(release, async (run) => run());
  await generate(db, runtime, "SH02", "shot-still");
  await judgeStillGate(db, runtime, release, "SH02");
  await reviewStills(db, release, ["SH02"], { SH02: "approve" });
  await generate(db, runtime, "SH02", "take");

  let now = CLOCK_MS;
  const measure: StudioMeasurePort = {
    ...(deadlineMs === undefined ? {} : { deadlineMs }),
    async measure(request) {
      now += MEASUREMENT_MS;
      return { checks: request.checks.map((check) => ({ check, result: "pass" as const, reasons: [], measured: measured(request) })) };
    },
  };
  await refreshStudioChecks(db, ADDRESS, { isProven: createIsProvenFromRegistry(loadControlsRegistry(studioGateControlsDir())), clock: () => now, leaseMs: LEASE_MS, maxClockSkewMs: 1_000, release, measure }).catch(() => undefined);
  const view = await readStudioProductionView(db, ADDRESS, release);
  const evidence = view.run!.evidence.find((item) => item.unitId === "shot/SH02" && item.gate === "technical" && item.authority === "instrument");
  const action = evidence === undefined ? null : await db.get<Action>(hostedActionPath(ADDRESS.accountId, evidence.evidenceId));
  return { evidence, outcome: action?.result as StudioGateOutcome | null | undefined };
}

test("a measurement that outlasts the 30 second lease still commits when the port declares its deadline, because the claim is sized for it", async () => {
  const { evidence, outcome } = await runTakeGates(600_000);
  expect(evidence).toBeDefined();
  expect(outcome?.result).toBe("pass");
}, 300_000);

test("with no declared deadline the same measurement cannot commit under the 30 second lease, so nothing is recorded", async () => {
  const { evidence } = await runTakeGates(undefined);
  expect(evidence).toBeUndefined();
}, 300_000);
