import { describe, expect, test } from "bun:test";
import type { StudioGateRelease } from "../../../core/src/studio/gate-release.ts";
import type { StateDatabase } from "../../src/hosted/production-state.ts";
import { studioSubjectKey } from "../../src/hosted/studio/contract.ts";
import { openStudioEscalation } from "../../src/hosted/studio/controller.ts";
import { enqueueStudioGeneration } from "../../src/hosted/studio/generation.ts";
import { lockStudioProduce } from "../../src/hosted/studio/lock.ts";
import { F3_SHOT_IDS } from "./fixtures/produce-production.ts";
import {
  ADDRESS,
  OPTIONS,
  OWNER,
  clock,
  decide,
  generate,
  judgeStillGate,
  lockIntent,
  opening,
  refusalOf,
  reviewStills,
  runtimeOf,
  seedWorld,
  shotGateStatuses,
  viewOf,
  type Runtime,
} from "./fixtures/produce-flow.ts";
import { grantTestSpend, withSpendGrant } from "../../../core/src/spend-authority.ts";
import type { Spend } from "./fixtures/produce-flow.ts";

/** A still send needs a spend grant. The grant is made here, in the test file, never in the shared fixture (paid-endpoints rule f). */
const spend: Spend = (run) => withSpendGrant(grantTestSpend(), run);

/**
 * The C4 done-when of DISPATCH slice S10 (section 7): still first, rounds, the budget and the escalation, on fixture F3
 * through the real functions. Stills go through the still transport and the wire fakes; takes through the recording
 * transport. No network, no spend.
 */

/** Generates each named shot's still and judges it with the still instrument. */
async function judgedStills(db: StateDatabase, runtime: Runtime, release: StudioGateRelease, shotIds: readonly string[] = F3_SHOT_IDS): Promise<void> {
  for (const shotId of shotIds) {
    await generate(db, runtime, shotId, "shot-still");
    await judgeStillGate(db, runtime, release, shotId);
  }
}

describe("C4: still first", () => {
  test("video admission for a shot with no approved still is refused, and names the approval", async () => {
    const { db, release } = await seedWorld();
    await lockIntent(db, release);
    const refusal = await refusalOf(enqueueStudioGeneration(db, ADDRESS, { shotId: "SH03", artifact: "take" }, { release, clock }));
    expect(refusal.reasons.some((reason) => reason.startsWith("shot-still/SH03@approved"))).toBe(true);
  });

  test("one round approves SH01, SH02 and SH04 and rejects SH03: the approved takes are admitted, and SH03's second still waits for its round", async () => {
    const { db, release } = await seedWorld();
    await lockIntent(db, release);
    const runtime = runtimeOf(release, spend);
    await judgedStills(db, runtime, release);
    await reviewStills(db, release, F3_SHOT_IDS, { SH01: "approve", SH02: "approve", SH03: "reject", SH04: "approve" });

    expect((await viewOf(db, release)).attempts["SH03"]!.still.rejects).toHaveLength(1);
    await generate(db, runtime, "SH02", "take");
    await generate(db, runtime, "SH04", "take");

    await generate(db, runtime, "SH03", "shot-still");
    await judgeStillGate(db, runtime, release, "SH03");
    expect((await shotGateStatuses(db, release, "SH03")).still).toBe("waiting_human");
    const refusal = await refusalOf(enqueueStudioGeneration(db, ADDRESS, { shotId: "SH03", artifact: "take" }, { release, clock }));
    expect(refusal.reasons.some((reason) => reason.startsWith("shot-still/SH03@approved"))).toBe(true);
  });

  test("a second round approves SH03 without touching the first round's currency: SH01, SH02 and SH04 keep their approvals and their round's current version", async () => {
    const { db, release } = await seedWorld();
    await lockIntent(db, release);
    const runtime = runtimeOf(release, spend);
    await judgedStills(db, runtime, release);
    const firstRound = await reviewStills(db, release, F3_SHOT_IDS, { SH01: "approve", SH02: "approve", SH03: "reject", SH04: "approve" });
    const before = await viewOf(db, release);
    const approvedBefore = ["SH01", "SH02", "SH04"].map((shotId) => before.qualified.get("approved")!.get(`shot/${shotId}`));

    await generate(db, runtime, "SH03", "shot-still");
    await judgeStillGate(db, runtime, release, "SH03");
    await reviewStills(db, release, ["SH03"], { SH03: "approve" });

    const after = await viewOf(db, release);
    expect(["SH01", "SH02", "SH04"].map((shotId) => after.qualified.get("approved")!.get(`shot/${shotId}`))).toEqual(approvedBefore);
    expect(after.qualified.get("approved")!.get("shot/SH03")).toMatchObject({ artifactId: "shot-still/SH03/2" });
    for (const shotId of ["SH01", "SH02", "SH04"]) expect(after.reviews.head!.current[studioSubjectKey("still", { kind: "shot", shotId })]).toBe(firstRound);
  });
});

describe("the budget and the escalation (03 section 4.4, L21, L22)", () => {
  test("two generated and rejected stills use SH03's budget of 4; a third still is refused; an escalation opens; stop_shot is recorded; produce cannot lock while the shot stands", async () => {
    const { db, release } = await seedWorld();
    await lockIntent(db, release);
    const runtime = runtimeOf(release, spend);

    for (const reason of ["the hand is wrong", "the light is wrong"]) {
      await generate(db, runtime, "SH03", "shot-still");
      await judgeStillGate(db, runtime, release, "SH03");
      await reviewStills(db, release, ["SH03"], { SH03: "reject" }, reason);
    }
    expect((await viewOf(db, release)).attempts["SH03"]!.still.used).toBe(4);

    const refusal = await refusalOf(enqueueStudioGeneration(db, ADDRESS, { shotId: "SH03", artifact: "shot-still" }, { release, clock }));
    expect(refusal.message).toContain("escalation is required");

    const escalation = await openStudioEscalation(db, ADDRESS, "SH03", opening(release), OPTIONS);
    const version = escalation.version;
    expect((await viewOf(db, release)).escalations["SH03"]).toMatchObject({ required: true, stage: "still", version });
    await decide(db, release, OWNER, version, { outcome: { kind: "stop_shot" } });
    const after = await viewOf(db, release);
    expect(after.reviews.versions.find((record) => record.version.version === version)!.decisions).toHaveLength(1);
    expect(after.attempts["SH03"]!.still.used).toBe(4);

    const lock = await refusalOf(lockStudioProduce(db, ADDRESS, { ...OPTIONS, release }));
    expect(lock.reasons.some((reason) => reason.startsWith("shot/SH03 is "))).toBe(true);
  });
});
