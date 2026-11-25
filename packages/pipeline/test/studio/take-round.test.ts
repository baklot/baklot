import { describe, expect, test } from "bun:test";
import { grantTestSpend, withSpendGrant } from "../../../core/src/spend-authority.ts";
import { shotUnit } from "../../src/hosted/studio/contract.ts";
import { gateStatusOf, openStudioTakeRound, readStudioProductionView } from "../../src/hosted/studio/controller.ts";
import { studioCandidate } from "../../src/hosted/studio/evaluation.ts";
import { enqueueStudioGeneration, loadStudioGenerationContext } from "../../src/hosted/studio/generation.ts";
import { loadStudioReviewState, prepareStudioDecision } from "../../src/hosted/studio/review.ts";
import { ADDRESS, APPROVER, OPTIONS, SCREENER, clock, decide, generate, judgeStillGate, lockIntent, opening, refusalOf, reviewStills, runGate, runtimeOf, seedWorld, type Spend } from "./fixtures/produce-flow.ts";

/** A production on the person route: the review gate asks a person, because no judge is confirmed. SH01 is made by a tool, SH02 by a model. */
async function takeWorld(shots: readonly string[] = ["SH01", "SH02"]) {
  const { db, release } = await seedWorld({ reviewRoute: "human" });
  const spend: Spend = (run) => withSpendGrant(grantTestSpend(), run);
  await lockIntent(db, release);
  const runtime = runtimeOf(release, spend);
  for (const shotId of shots) {
    await generate(db, runtime, shotId, "shot-still");
    await judgeStillGate(db, runtime, release, shotId);
  }
  await reviewStills(db, release, shots, Object.fromEntries(shots.map((shotId) => [shotId, "approve" as const])));
  for (const shotId of shots) {
    await generate(db, runtime, shotId, "take");
    await runGate(db, release, shotUnit(shotId), "technical", "instrument");
  }
  return { db, release, runtime };
}

const takeOpening = (release: Parameters<typeof opening>[0], shotIds: readonly string[]) => ({ ...opening(release), shotIds: [...shotIds] });

describe("the take round: a person is the check while no confirmed judge decides the review gate", () => {
  test("one version over the takes that passed their checks, bound to each take, its contract and the still it was made from; a vector of approvals passes each review gate", async () => {
    const w = await takeWorld();
    const before = await readStudioProductionView(w.db, ADDRESS, w.release);
    expect(gateStatusOf(before.evaluation!.graph, shotUnit("SH02").id, "review")).toBe("waiting_human");

    const version = await openStudioTakeRound(w.db, ADDRESS, takeOpening(w.release, ["SH02", "SH01"]), OPTIONS);
    expect(version.stage).toBe("take");
    expect(version.round!.items.map((item) => item.shotId)).toEqual(["SH01", "SH02"]);
    const context = await loadStudioGenerationContext(w.db, ADDRESS, w.release);
    for (const item of version.round!.items) {
      if (!("takeDigest" in item)) throw new Error("a take round carries take items");
      const take = studioCandidate(context.state, "take", item.shotId);
      const approved = context.state.qualified?.get("approved")?.get(shotUnit(item.shotId).id);
      if (!take.ok || approved === undefined || !("artifactId" in approved)) throw new Error("fixture has no take or no approved still");
      expect(item.takeDigest).toBe(take.digest);
      expect(item.stillDigest).toBe(approved.digest);
    }
    const state = await loadStudioReviewState(w.db, ADDRESS);
    expect(state.head?.current).toMatchObject({ "take|shot:SH01": version.version, "take|shot:SH02": version.version });

    await decide(w.db, w.release, APPROVER, version.version, { vector: [{ shotId: "SH01", decision: "approve" }, { shotId: "SH02", decision: "approve" }] });
    const after = await readStudioProductionView(w.db, ADDRESS, w.release);
    for (const shotId of ["SH01", "SH02"]) expect(gateStatusOf(after.evaluation!.graph, shotUnit(shotId).id, "review")).toBe("passed");
  });

  test("a screener cannot decide it, and a vector must name every current shot", async () => {
    const w = await takeWorld();
    const version = await openStudioTakeRound(w.db, ADDRESS, takeOpening(w.release, ["SH01", "SH02"]), OPTIONS);
    const vector = [{ shotId: "SH01", decision: "approve" as const }, { shotId: "SH02", decision: "approve" as const }];
    await expect(prepareStudioDecision(w.db, ADDRESS, { actor: SCREENER, version: version.version, vector }, { clock })).rejects.toMatchObject({ code: "not_found" });
    await expect(prepareStudioDecision(w.db, ADDRESS, { actor: APPROVER, version: version.version, vector: vector.slice(0, 1) }, { clock })).rejects.toMatchObject({ code: "invalid_payload" });
  });

  test("a shot with no current take is refused, and nothing is written", async () => {
    const w = await takeWorld(["SH01", "SH02"]);
    const before = await loadStudioReviewState(w.db, ADDRESS);
    const refusal = await refusalOf(openStudioTakeRound(w.db, ADDRESS, takeOpening(w.release, ["SH03"]), OPTIONS));
    expect(refusal.message).toContain("no current take to review");
    expect(await loadStudioReviewState(w.db, ADDRESS)).toEqual(before);
  });

  test("a person's reject makes the next take due, steered by the note, and never makes a still due", async () => {
    const w = await takeWorld();
    const version = await openStudioTakeRound(w.db, ADDRESS, takeOpening(w.release, ["SH01", "SH02"]), OPTIONS);
    const note = "The camera should hold still.";
    await decide(w.db, w.release, APPROVER, version.version, { vector: [{ shotId: "SH01", decision: "approve" }, { shotId: "SH02", decision: "reject", reason: note }] });

    await expect(enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.release, clock })).rejects.toThrow("the still gate of shot/SH02 has passed");
    const next = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "take", steering: [note] }, { release: w.release, clock });
    expect(next.payload.steering).toEqual([note]);
    expect(next.payload.startFrame).not.toBeNull();
    expect(next.payload.logicalStepId).toBe("shot/SH02/take/2");
  });

  test("a take nobody rejected and no check failed is not due again, with or without steering", async () => {
    const w = await takeWorld();
    const version = await openStudioTakeRound(w.db, ADDRESS, takeOpening(w.release, ["SH02"]), OPTIONS);
    await decide(w.db, w.release, APPROVER, version.version, { vector: [{ shotId: "SH02", decision: "approve" }] });
    await expect(enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "take", steering: ["Make it brighter."] }, { release: w.release, clock })).rejects.toThrow("no new take attempt is due");
  });

  test("currency is per take and shot: a later round over one shot leaves the other's decision current", async () => {
    const w = await takeWorld();
    const first = await openStudioTakeRound(w.db, ADDRESS, takeOpening(w.release, ["SH01", "SH02"]), OPTIONS);
    await decide(w.db, w.release, APPROVER, first.version, { vector: [{ shotId: "SH01", decision: "approve" }, { shotId: "SH02", decision: "reject", reason: "Too dark." }] });
    const remade = await generate(w.db, w.runtime, "SH02", "take");
    expect(remade.finished.outcome.outcome).toBe("result");
    await runGate(w.db, w.release, shotUnit("SH02"), "technical", "instrument");
    const second = await openStudioTakeRound(w.db, ADDRESS, takeOpening(w.release, ["SH02"]), OPTIONS);
    expect(second.version).toBeGreaterThan(first.version);
    const state = await loadStudioReviewState(w.db, ADDRESS);
    expect(state.head?.current["take|shot:SH01"]).toBe(first.version);
    expect(state.head?.current["take|shot:SH02"]).toBe(second.version);
    const view = await readStudioProductionView(w.db, ADDRESS, w.release);
    expect(gateStatusOf(view.evaluation!.graph, shotUnit("SH01").id, "review")).toBe("passed");
    expect(gateStatusOf(view.evaluation!.graph, shotUnit("SH02").id, "review")).toBe("waiting_human");
  });
});
