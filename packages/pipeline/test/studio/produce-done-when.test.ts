import { describe, expect, test } from "bun:test";
import type { StudioGateRelease } from "../../../core/src/studio/gate-release.ts";
import type { StateDatabase } from "../../src/hosted/production-state.ts";
import { AUDIO_UNIT, CUT_UNIT, shotUnit } from "../../src/hosted/studio/contract.ts";
import { enqueueStudioGateAction, finishStudioGateAction, openStudioStillRound } from "../../src/hosted/studio/controller.ts";
import { enqueueFundedGeneration as enqueueStudioGeneration } from "./funding.ts";
import { lockStudioProduce, resolveStudioUnits } from "../../src/hosted/studio/lock.ts";
import { F3_SHOT_IDS } from "./fixtures/produce-production.ts";
import {
  ADDRESS,
  OPTIONS,
  RoutedTransport,
  claimAction,
  clock,
  generate,
  judgeStillGate,
  lockIntent,
  passAssembly,
  passAudio,
  passCutLock,
  produceUnitViews,
  requireGenerated,
  refusalOf,
  revisionOf,
  reviewStills,
  runGate,
  runtimeOf,
  seedWorld,
  shotGateStatuses,
  stillOpening,
  takeRefs,
  writeCut,
  type Runtime,
} from "./fixtures/produce-flow.ts";
import { grantTestSpend, withSpendGrant } from "../../../core/src/spend-authority.ts";
import type { Spend } from "./fixtures/produce-flow.ts";

/** A still send needs a spend grant. The grant is made here, in the test file, never in the shared fixture (paid-endpoints rule f). */
const spend: Spend = (run) => withSpendGrant(grantTestSpend(), run);

/**
 * The C3 done-when of DISPATCH slice S10 (section 7): the produce units of fixture F3, driven through the real functions.
 * Stills go through the still transport and the wire fakes; takes through the recording transport; composite stills and
 * takes through the test renderer. No network, no spend.
 */

/** Generates one shot's still and judges it with the still instrument. */
async function stillOf(db: StateDatabase, runtime: Runtime, release: StudioGateRelease, shotId: string): Promise<void> {
  await requireGenerated(db, runtime, shotId, "shot-still");
  await judgeStillGate(db, runtime, release, shotId);
}

/** Drives every shot to a passed produce unit: a judged still, one approval round, then its take and its two gates, then resolves. */
async function passAllShots(db: StateDatabase, runtime: Runtime, release: StudioGateRelease): Promise<void> {
  for (const shotId of F3_SHOT_IDS) await stillOf(db, runtime, release, shotId);
  await reviewStills(db, release, F3_SHOT_IDS, Object.fromEntries(F3_SHOT_IDS.map((shotId) => [shotId, "approve" as const])));
  for (const shotId of F3_SHOT_IDS) {
    await requireGenerated(db, runtime, shotId, "take");
    await runGate(db, release, shotUnit(shotId), "technical", "instrument");
    await runGate(db, release, shotUnit(shotId), "review", "agent");
  }
  await resolveStudioUnits(db, ADDRESS, { ...OPTIONS, release });
}

/** The POST requests a wire fake has received, for telling which provider a still went to. */
function postsOf(routed: RoutedTransport): { readonly fal: number; readonly atlas: number } {
  return {
    fal: routed.stills.fal.requests.filter((request) => request.method === "POST").length,
    atlas: routed.stills.atlas.requests.filter((request) => request.method === "POST").length,
  };
}

describe("C3: the produce units of fixture F3", () => {
  test("produce with four shot units locks only when every unit has passed: refused before, naming each unit that has not passed", async () => {
    const { db, release } = await seedWorld();
    await lockIntent(db, release);
    const runtime = runtimeOf(release, spend);

    const before = await refusalOf(lockStudioProduce(db, ADDRESS, { ...OPTIONS, release }));
    for (const shotId of F3_SHOT_IDS) expect(before.reasons.some((reason) => reason.startsWith(`shot/${shotId} is `))).toBe(true);
    expect(before.reasons.some((reason) => reason.startsWith(`${AUDIO_UNIT.id} is `))).toBe(true);
    expect(before.reasons.some((reason) => reason.startsWith(`${CUT_UNIT.id} is `))).toBe(true);

    await passAllShots(db, runtime, release);
    const after = await refusalOf(lockStudioProduce(db, ADDRESS, { ...OPTIONS, release }));
    for (const shotId of F3_SHOT_IDS) expect(after.reasons.some((reason) => reason.startsWith(`shot/${shotId} is `))).toBe(false);
    expect(after.reasons.some((reason) => reason.startsWith(`${AUDIO_UNIT.id} is `))).toBe(true);
  });

  test("with every shot, audio and cut unit passed, the produce lock is admitted once and moves the revision by one", async () => {
    const { db, release } = await seedWorld();
    await lockIntent(db, release);
    const runtime = runtimeOf(release, spend);
    await passAllShots(db, runtime, release);
    await passAudio(db, release);
    const takes = await takeRefs(db, ["SH02", "SH03", "SH04"]);
    await writeCut(db, takes);
    await passCutLock(db, release, takes);
    await passAssembly(db, release);
    await resolveStudioUnits(db, ADDRESS, { ...OPTIONS, release });

    const before = await revisionOf(db);
    await lockStudioProduce(db, ADDRESS, { ...OPTIONS, release });
    expect(await revisionOf(db)).toBe(before + 1);
  });

  test("SH03's failed technical holds SH03 and no other: the other units' views deep-equal before and after, and their admissions are still allowed", async () => {
    const { db, release } = await seedWorld();
    await lockIntent(db, release);
    const runtime = runtimeOf(release, spend);
    for (const shotId of F3_SHOT_IDS) await stillOf(db, runtime, release, shotId);
    await reviewStills(db, release, F3_SHOT_IDS, Object.fromEntries(F3_SHOT_IDS.map((shotId) => [shotId, "approve" as const])));
    for (const shotId of F3_SHOT_IDS) await generate(db, runtime, shotId, "take");

    const beforeViews = await produceUnitViews(db, release);
    await runGate(db, release, shotUnit("SH03"), "technical", "instrument", { result: "fail", detail: "the take is out of frame" });
    const afterViews = await produceUnitViews(db, release);

    expect((await shotGateStatuses(db, release, "SH03")).technical).toBe("failed");
    for (const unit of ["shot/SH01", "shot/SH02", "shot/SH04"]) expect(afterViews[unit]).toEqual(beforeViews[unit]);
    for (const shotId of ["SH01", "SH02", "SH04"] as const) {
      const review = await enqueueStudioGateAction(db, ADDRESS, { unit: shotUnit(shotId), gate: "review", authority: "agent" }, { ...OPTIONS, release });
      expect(review.action.id).toBeTruthy();
      const lease = await claimAction(db, review.action.id, review.production.revision);
      await finishStudioGateAction(db, ADDRESS, { lease, expectedRevision: review.production.revision, outcome: { result: "pass", evidenceId: `ev-${shotId}-review`, instrumentAvailable: true, detail: "agent verdict" } }, OPTIONS);
    }
  });

  test("a still round open on SH03 leaves SH02's and SH04's views deep-equal, and SH02's take admissible", async () => {
    const { db, release } = await seedWorld();
    await lockIntent(db, release);
    const runtime = runtimeOf(release, spend);
    for (const shotId of F3_SHOT_IDS) await stillOf(db, runtime, release, shotId);
    await reviewStills(db, release, ["SH01", "SH02", "SH04"], { SH01: "approve", SH02: "approve", SH04: "approve" });

    const before = await produceUnitViews(db, release);
    await openStudioStillRound(db, ADDRESS, stillOpening(release, ["SH03"]), { clock });
    const after = await produceUnitViews(db, release);

    expect(after["shot/SH02"]).toEqual(before["shot/SH02"]);
    expect(after["shot/SH04"]).toEqual(before["shot/SH04"]);
    const take = await enqueueStudioGeneration(db, ADDRESS, { shotId: "SH02", artifact: "take" }, { release, clock });
    expect(take.payload.logicalStepId).toBe("shot/SH02/take/1");
  });
});

describe("selection end to end under the test quotes", () => {
  test("SH02's still goes to fal, SH04's still goes to Atlas flux-dev because its quote is lowest, and SH02's take goes to Oxen, the cheapest of KIE, Atlas and Oxen", async () => {
    const { db, release } = await seedWorld();
    await lockIntent(db, release);
    const routed = new RoutedTransport(spend);
    const runtime = runtimeOf(release, spend, routed);

    const before02 = postsOf(routed);
    await generate(db, runtime, "SH02", "shot-still");
    expect(postsOf(routed)).toEqual({ fal: before02.fal + 1, atlas: before02.atlas });

    const before04 = postsOf(routed);
    await generate(db, runtime, "SH04", "shot-still");
    expect(postsOf(routed)).toEqual({ fal: before04.fal, atlas: before04.atlas + 1 });
    expect(routed.stills.atlas.requests.filter((request) => request.method === "POST").at(-1)?.json).toMatchObject({ model: "black-forest-labs/flux-dev", size: "320*180" });

    await judgeStillGate(db, runtime, release, "SH02");
    await judgeStillGate(db, runtime, release, "SH04");
    await reviewStills(db, release, ["SH02", "SH04"], { SH02: "approve", SH04: "approve" });
    const preparedBefore = routed.takes.prepared.length;
    const sentBefore = routed.takes.sent.length;
    const take = await generate(db, runtime, "SH02", "take");
    expect(take.finished.outcome.outcome).toBe("result");
    expect([...new Set(routed.takes.prepared.slice(preparedBefore).map((request) => request.provider))].sort()).toEqual(["atlasCloud", "kie", "oxen"]);
    expect(routed.takes.sent).toHaveLength(sentBefore + 1);
    expect(routed.takes.sent.at(-1)?.provider).toBe("oxen");
  });
});
