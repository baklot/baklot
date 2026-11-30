import { randomUUID } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../../packages/core/src/measurability.ts";
import type { StudioGateRelease } from "../../../packages/core/src/studio/gate-release.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { readOperationLedger } from "../../../packages/pipeline/src/hosted/operation-ledger.ts";
import { shotUnit, type StudioRuntime } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { enqueueStudioGateAction } from "../../../packages/pipeline/src/hosted/studio/controller.ts";
import type { StudioMeasurePort, StudioMeasureRequest } from "../../../packages/pipeline/src/hosted/studio/instruments/media/port.ts";
import { owedStudioFreeChecks } from "../../../packages/pipeline/src/hosted/studio/loop.ts";
import { StudioWorkStopped } from "../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { StudioRefreshDeferred, StudioRefreshIncomplete } from "../../../packages/pipeline/src/hosted/studio/work-index.ts";
import { resumedHold } from "../../../packages/pipeline/test/studio/fixtures/hold.ts";
import { ADDRESS, claimAction, clock, FLOW_TAKE_FRAMES, generate, lockIntent, OPTIONS, runtimeOf } from "../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { seedF3 } from "../../../packages/pipeline/test/studio/fixtures/produce-production.ts";
import { fixedAgentReadiness } from "../../../packages/pipeline/test/studio/fixtures/readiness-port.ts";
import { studioRefreshChecksOf } from "../server/refresh-checks.ts";

/**
 * The sweep's refresh executor over a real production: it re-runs the stale free checks, never starts anything metered, and resolves only
 * when none is owed. Each refusal is the error the sweep records it as (work-index.ts): incomplete is a failure with a backoff, deferred is
 * pending with no marker, and a stopped work epoch is pending.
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

function studioOf(db: MemoryStateDatabase, release: StudioGateRelease): StudioRuntime {
  return { db, clock, leaseMs: 60_000, maxClockSkewMs: 1_000, isProven: createIsProvenFromRegistry(loadControlsRegistry()), interpreter: null, agentReadiness: fixedAgentReadiness(), release, measure };
}

/** F3 with its intent locked and one still made: the still's and the audio's free checks are owed, as after a pin moved. */
async function stale() {
  const db = new MemoryStateDatabase();
  const seeded = await seedF3(db, { clock, generatedTakeFrames: FLOW_TAKE_FRAMES, generatedMeasures: MEASURES });
  await lockIntent(db, seeded.release);
  await generate(db, runtimeOf(seeded.release, async (run) => run()), "SH02", "shot-still");
  const studio = studioOf(db, seeded.release);
  return { db, studio, release: seeded.release, refresh: studioRefreshChecksOf(studio) };
}

const owedOf = async (db: MemoryStateDatabase, studio: StudioRuntime) => owedStudioFreeChecks(db, ADDRESS, {
  isProven: studio.isProven, clock, leaseMs: 60_000, maxClockSkewMs: 1_000, release: studio.release, measure,
});
const options = { untilMs: clock() + 60_000, expectedEpoch: null } as const;

describe("the release refresh executor", () => {
  test("re-runs the stale free checks and resolves once none is owed, starting nothing metered", async () => {
    const { db, studio, refresh } = await stale();
    expect((await owedOf(db, studio)).length).toBeGreaterThan(0);
    const operations = (await readOperationLedger(db, ADDRESS.accountId, ADDRESS.productionId)).length;
    await refresh(db, ADDRESS, options);
    expect(await owedOf(db, studio)).toEqual([]);
    expect((await readOperationLedger(db, ADDRESS.accountId, ADDRESS.productionId)).length).toBe(operations);
    // A second pass finds nothing owed and does nothing.
    await refresh(db, ADDRESS, options);
  }, 120_000);

  test("rejects a pass that leaves a check owed: under a work epoch no check can be enqueued, so the sweep records a failure", async () => {
    const { db, studio, refresh } = await stale();
    const epoch = await resumedHold(db, ADDRESS);
    const owed = await owedOf(db, studio);
    expect(owed.length).toBeGreaterThan(0);
    await expect(refresh(db, ADDRESS, { untilMs: clock() + 60_000, expectedEpoch: epoch })).rejects.toBeInstanceOf(StudioRefreshIncomplete);
    // Nothing ran: the same checks are still owed.
    expect(await owedOf(db, studio)).toEqual(owed);
  }, 120_000);

  test("defers a pass whose deadline has passed, starting nothing", async () => {
    const { db, studio, refresh } = await stale();
    const before = await owedOf(db, studio);
    expect(before.length).toBeGreaterThan(0);
    await expect(refresh(db, ADDRESS, { untilMs: clock(), expectedEpoch: null })).rejects.toBeInstanceOf(StudioRefreshDeferred);
    expect(await owedOf(db, studio)).toEqual(before);
  }, 120_000);

  test("defers when a live claim holds the production, so no owed check can start, and does not take the claim", async () => {
    const { db, studio, release, refresh } = await stale();
    // Another worker's claim on the still's action is running under a live lease; nothing else can be enqueued while it runs.
    const enqueued = await enqueueStudioGateAction(db, ADDRESS, { unit: shotUnit("SH02"), gate: "still", authority: "instrument", cost: "free" }, { ...OPTIONS, release });
    await claimAction(db, enqueued.action.id, enqueued.production.revision);
    await expect(refresh(db, ADDRESS, options)).rejects.toBeInstanceOf(StudioRefreshDeferred);
    expect((await owedOf(db, studio)).map((item) => `${item.unitId}/${item.gate}/${item.heldByLiveClaim}`)).toEqual(["shot/SH02/still/true", "audio/technical/true"]);
  }, 120_000);

  test("refuses work under a superseded epoch before any check runs", async () => {
    const { db, studio, refresh } = await stale();
    const before = await owedOf(db, studio);
    await expect(refresh(db, ADDRESS, { untilMs: clock() + 60_000, expectedEpoch: randomUUID() })).rejects.toBeInstanceOf(StudioWorkStopped);
    expect(await owedOf(db, studio)).toEqual(before);
  }, 120_000);
});
