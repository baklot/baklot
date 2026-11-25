/**
 * The independent review of PR 322 (nine findings), each pinned by the case that was wrong: a signed ceiling that a raised cap
 * could exceed, spend not bound to the act that covers it, passing candidates stranded before their review, a still that failed a
 * deciding check waiting for a person who could not reject it, a passkey spent on a choice that moved, a take rendered twice, a
 * call that kept writing after its first outbox write, and a forecast that left the handles out. The forecast is pinned in
 * production-starts.test.ts, the render claim's release in production-work.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { studioReviewConsumedPath } from "../../src/hosted/studio/contract.ts";
import { outstandingStudioActions } from "../../src/hosted/studio/controller-core.ts";
import { studioSignedCeilingRemaining } from "../../src/hosted/studio/admission.ts";
import { readStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { readStudioEscalationApplied } from "../../src/hosted/studio/applied-escalations.ts";
import { studioEscalationChoices } from "../../src/hosted/studio/escalation.ts";
import { loadStudioReviewState } from "../../src/hosted/studio/review.ts";
import { escalationDecision } from "../../src/hosted/studio/production-handlers.ts";
import { readStudioProductionRead } from "../../src/hosted/studio/production-read.ts";
import { advanceStudioProduction, stillRoundShots, takeRoundShots } from "../../src/hosted/studio/production-work.ts";
import { ACCOUNT, ADDRESS, APPROVER, CREDENTIAL, OWNER, RoutedTransport, TAKE_PRICES, clock, decide, latestVersion, person, quotesOf, runtimeOf, seedWorld, verifier } from "./fixtures/produce-flow.ts";
import { F3_SHOT_IDS } from "./fixtures/produce-production.ts";
import {
  DEPS, SIZE_LINE, WORK, acceptStage, acceptedWorld, driveStudioProduction, exhaustedStillWorld, failStill, failTechnical, makeAll, makeNext, passIntentGates, payloadOf, runAction,
  setOperationCaps, spend, stillRounds, studioRuntime, takesMade, variedStills, type World,
} from "./fixtures/l-prod-world.ts";

const reads = (world: World) => ({ release: world.release, agentGrants: [] });

/** What each shot's generation ended as and the act it ran under, one call of the driver and one run of its action at a time. */
async function runCalls(world: World, first: Parameters<typeof advanceStudioProduction>[2], calls: number) {
  const ended: Record<string, string> = {};
  const under: Record<string, unknown> = {};
  for (let call = 0; call < calls; call += 1) {
    const stepped = await advanceStudioProduction(world.rt, ADDRESS, call === 0 ? first : WORK, DEPS);
    if (stepped.enqueued.length === 0) {
      // A call that ran a check ends there; the finished check brings the next call.
      if (stepped.opened.some((item) => item.startsWith("gate:"))) continue;
      break;
    }
    const payload = await payloadOf(world.db, stepped.enqueued[0]!);
    under[`${payload.artifact}:${payload.shotId}`] = payload.authority;
    ended[`${payload.artifact}:${payload.shotId}`] = (await runAction(world.db, world.runtime, stepped.enqueued[0]!)).outcome.outcome;
  }
  return { ended, under };
}

/** The model of another provider the passkey chooses, the choices shown with its ceiling, and the call prepared for it. */
async function chooseModel(stuck: Awaited<ReturnType<typeof exhaustedStillWorld>>, rt = stuck.rt) {
  const shown = await escalationDecision.view(rt, ADDRESS, stuck.owner, stuck.reads);
  const model = (await studioEscalationChoices(rt, ADDRESS, "SH03", stuck.reads)).find((choice) => choice.id.startsWith("model:atlasCloud/") && choice.enabled);
  if (model === undefined || model.maximumMicros === null) throw new Error("an eligible model of another provider is offered with its ceiling");
  const prepared = await escalationDecision.prepare(rt, ADDRESS, { person: stuck.owner, viewDigest: shown.viewDigest, call: "accept", reason: null, choice: model.id });
  return { shown, model, prepared };
}

const passkey = (owner: ReturnType<typeof person>, challengeId: string) => ({ person: owner, challengeId, response: { challengeId, credentialId: CREDENTIAL } });

describe("K19: a call ends after its first outbox write", () => {
  test("a call that runs a check ends there, and the finished check brings the call that makes the next still", async () => {
    const world = await acceptedWorld();
    await acceptStage(world.db, "references");
    expect(await makeNext(world)).toEqual({ shotId: "SH01", artifact: "shot-still" });
    const checked = await advanceStudioProduction(world.rt, ADDRESS, WORK, DEPS);
    // The next still is due, and none of it is queued in the call that wrote the check.
    expect(checked).toEqual({ enqueued: [], opened: ["gate:shot/SH01/still"], held: [] });
    expect(await outstandingStudioActions(world.db, ADDRESS)).toEqual([]);
    const next = await advanceStudioProduction(world.rt, ADDRESS, WORK, DEPS);
    expect(next.enqueued).toHaveLength(1);
    expect((await payloadOf(world.db, next.enqueued[0]!)).shotId).toBe("SH02");
  });
});

describe("paid work is bound to the act that covers it", () => {
  test("a held still is retried only by a call or decision on a stage that asks for it, and every generation records the act it ran under", async () => {
    const world = await acceptedWorld();
    await acceptStage(world.db, "references");
    const accepted = { kind: "stage_call", stageId: "references", callId: "call_references" } as const;
    // The still cap is taken away. SH01's still is made from the board and costs nothing, so it is made; the generated shots' are held.
    await setOperationCaps(world.db, { "shot-video": 8_000_000 }, 2);
    const first = await runCalls(world, accepted, 12);
    expect(first.ended).toEqual({ "shot-still:SH01": "result", "shot-still:SH02": "held", "shot-still:SH03": "held", "shot-still:SH04": "held" });
    expect(first.under).toEqual({ "shot-still:SH01": accepted, "shot-still:SH02": WORK, "shot-still:SH03": WORK, "shot-still:SH04": WORK });
    await setOperationCaps(world.db, { "shot-still": 1_000_000, "shot-video": 8_000_000 }, 3);
    // Finished work, an agent, and a call or decision on a stage that makes no still never spend on a held one.
    for (const other of [
      WORK,
      { kind: "stage_call", stageId: "brief", callId: "call_brief" },
      { kind: "decision", stageId: "storyboard", decisionIds: ["decision-unrelated"] },
      { kind: "stage_call", stageId: "takes", callId: "call_takes" },
      { kind: "agent_request", stageId: "sources", candidateId: "candidate-1" },
    ] as const) {
      expect(await advanceStudioProduction(world.rt, ADDRESS, other, DEPS)).toMatchObject({ enqueued: [] });
    }
    expect(await outstandingStudioActions(world.db, ADDRESS)).toEqual([]);
    // A call on Sources asks for exactly this spend: the first held shot is retried, and the request records the act.
    const sources = { kind: "stage_call", stageId: "sources", callId: "call_sources" } as const;
    const retried = await advanceStudioProduction(world.rt, ADDRESS, sources, DEPS);
    expect(retried.enqueued).toHaveLength(1);
    const payload = await payloadOf(world.db, retried.enqueued[0]!);
    expect([payload.shotId, payload.artifact, payload.authority]).toEqual(["SH02", "shot-still", sources]);
  });

  test("a held take is retried only by a call or decision on a stage that asks for it", async () => {
    const world = await acceptedWorld();
    await acceptStage(world.db, "references");
    await acceptStage(world.db, "shot-plan");
    await makeAll(world, DEPS);
    await decide(world.db, world.release, APPROVER, await latestVersion(world.db), { vector: F3_SHOT_IDS.map((shotId) => ({ shotId, decision: "approve" as const })) });
    // The take cap is taken away: SH01's take is a composite and costs nothing, the generated shots' takes are held.
    await setOperationCaps(world.db, { "shot-still": 1_000_000 }, 2);
    const first = await runCalls(world, WORK, 12);
    expect(first.ended).toEqual({ "take:SH01": "result", "take:SH02": "held", "take:SH03": "held", "take:SH04": "held" });
    await setOperationCaps(world.db, { "shot-still": 1_000_000, "shot-video": 8_000_000 }, 3);
    for (const other of [
      WORK,
      { kind: "stage_call", stageId: "brief", callId: "call_brief" },
      { kind: "decision", stageId: "storyboard", decisionIds: ["decision-unrelated"] },
      { kind: "agent_request", stageId: "takes", candidateId: "candidate-1" },
    ] as const) {
      expect(await advanceStudioProduction(world.rt, ADDRESS, other, DEPS)).toMatchObject({ enqueued: [] });
    }
    const takes = { kind: "stage_call", stageId: "takes", callId: "call_takes" } as const;
    const retried = await advanceStudioProduction(world.rt, ADDRESS, takes, DEPS);
    expect(retried.enqueued).toHaveLength(1);
    const payload = await payloadOf(world.db, retried.enqueued[0]!);
    expect([payload.shotId, payload.artifact, payload.authority]).toEqual(["SH02", "take", takes]);
  });
});

describe("a passing candidate is never stranded before its review", () => {
  test("a take that passed on its last try reaches its round, and no escalation is offered for it", async () => {
    const { db, release } = await seedWorld({ reviewRoute: "human", ownerAccountId: ACCOUNT });
    await passIntentGates(db, release, person(ACCOUNT));
    await db.transaction(async (tx) => { tx.create(`studioAccounts/${ACCOUNT}`, { format: "studio-account-v1", email: "owner@example.test" }); });
    const world: World = { db, release, rt: studioRuntime(db, release), runtime: runtimeOf(release, spend, new RoutedTransport(spend, variedStills())) };
    // SH02's first take failed its size check, and the repair is its second: the budget of two is used, and the repair passed.
    await takesMade(world, { runGates: failTechnical("SH02", 1) });
    await acceptStage(db, "takes", release);
    const read = await readStudioProductionRead(world.rt, ADDRESS, reads(world));
    const sh02 = read.shots.find((item) => item.shot.id === "SH02")!;
    expect(sh02.attempts?.take).toMatchObject({ used: 2, exhausted: true });
    expect(sh02.attempts?.escalation).toMatchObject({ required: true, stage: "take" });
    expect(sh02.gates.technical).toBe("passed");
    expect(takeRoundShots(read)).toEqual([...F3_SHOT_IDS]);
    // The shot is not owed a choice: the handler has nothing open, and the driver holds nothing for it.
    expect(await escalationDecision.view(world.rt, ADDRESS, person(ACCOUNT), reads(world))).toMatchObject({ ready: false, why: "Nothing is open for your call here yet." });
    const stepped = await advanceStudioProduction(world.rt, ADDRESS, WORK, DEPS);
    expect(stepped.held.filter((item) => item.unit === "shot/SH02" && item.reason === "decision_required")).toEqual([]);
  });
});

describe("a still that failed a deciding check", () => {
  test("is made again at once with what was measured, and a still on its last try still reaches the round", async () => {
    const world = await acceptedWorld();
    await acceptStage(world.db, "references");
    await acceptStage(world.db, "shot-plan");
    // SH02's first still fails the size check. No person is asked: nobody can send back a still that is not in a round.
    const first = await makeAll(world, { runGates: failStill("SH02", 1) });
    expect(first.map((payload) => `${payload.shotId}:${payload.attempt}`)).toEqual(["SH01:1", "SH02:1", "SH02:2", "SH03:1", "SH04:1"]);
    expect(first.find((payload) => payload.shotId === "SH02" && payload.attempt === 2)?.steering).toEqual([SIZE_LINE]);
    const rounds = stillRounds((await readStudioProductionRead(world.rt, ADDRESS, reads(world))).view);
    expect(rounds).toHaveLength(1);
    expect(rounds[0]!.version.round!.items.map((item) => item.shotId)).toEqual([...F3_SHOT_IDS]);

    // A person sends SH03's still back. Its remake fails the check too, so the remake of the remake is its last try: four used.
    await decide(world.db, world.release, APPROVER, await latestVersion(world.db), {
      vector: F3_SHOT_IDS.map((shotId) => shotId === "SH03" ? { shotId, decision: "reject" as const, reason: "The light is wrong." } : { shotId, decision: "approve" as const }),
    });
    const second = await makeAll(world, { runGates: failStill("SH03", 1) });
    expect(second.map((payload) => `${payload.artifact}:${payload.shotId}:${payload.attempt}`)).toEqual(["take:SH01:1", "take:SH02:1", "take:SH04:1", "shot-still:SH03:2", "shot-still:SH03:3"]);
    const read = await readStudioProductionRead(world.rt, ADDRESS, reads(world));
    const sh03 = read.shots.find((item) => item.shot.id === "SH03")!;
    expect(sh03.attempts?.still).toMatchObject({ used: 4, budget: 4, exhausted: true });
    expect(sh03.attempts?.escalation).toMatchObject({ required: true, stage: "still" });
    // The last try passed its checks: it is in the person's next round, not on an escalation.
    const after = stillRounds(read.view);
    expect(after).toHaveLength(2);
    expect(after[1]!.version.round!.items.map((item) => item.shotId)).toEqual(["SH03"]);
    expect((await loadStudioReviewState(world.db, ADDRESS)).versions.some((record) => record.version.stage === "escalation")).toBe(false);
    // The shot is not owed a choice: the handler has nothing open, and the driver holds nothing for it.
    expect(await escalationDecision.view(world.rt, ADDRESS, OWNER, reads(world))).toMatchObject({ ready: false, why: "Nothing is open for your call here yet." });
    expect((await advanceStudioProduction(world.rt, ADDRESS, WORK, DEPS)).held.filter((item) => item.unit === "shot/SH03" && item.reason === "decision_required")).toEqual([]);
  });

  test("never holds the other stills back from their round", async () => {
    const world = await acceptedWorld();
    await acceptStage(world.db, "references");
    const deps = { runGates: failStill("SH04", 1) };
    // Every still is made and the first three are checked, one call each.
    for (let turn = 0; turn < F3_SHOT_IDS.length; turn += 1) {
      const stepped = await driveStudioProduction(world, deps);
      await runAction(world.db, world.runtime, stepped.enqueued[0]!);
    }
    // The fourth still fails its check, and the call that ran the check ends there.
    expect(await advanceStudioProduction(world.rt, ADDRESS, WORK, deps)).toEqual({ enqueued: [], opened: ["gate:shot/SH04/still"], held: [] });
    const read = await readStudioProductionRead(world.rt, ADDRESS, reads(world));
    expect(read.shots.find((item) => item.shot.id === "SH04")?.gates.still).toBe("failed");
    // The three that passed are ready for their round: the one that failed is not waited on.
    expect(stillRoundShots(read)).toEqual({ ready: ["SH01", "SH02", "SH03"], pending: 0 });
    // The next call makes it again without a person, steered by the measurement.
    const next = await advanceStudioProduction(world.rt, ADDRESS, WORK, deps);
    expect(next.enqueued).toHaveLength(1);
    expect(await payloadOf(world.db, next.enqueued[0]!)).toMatchObject({ shotId: "SH04", artifact: "shot-still", attempt: 2, steering: [SIZE_LINE] });
  });
});

describe("the ceiling a person signed binds every try of the pinned model", () => {
  test("a cap raised after the pin cannot let the new tries cost more than was signed", async () => {
    const stuck = await exhaustedStillWorld();
    const { world, rt } = stuck;
    const { model, prepared } = await chooseModel(stuck);
    // The passkey allowed two tries at the 1,000,000 cap: 2,000,000 for both together.
    expect(model.maximumMicros).toBe(2_000_000);
    const recorded = await escalationDecision.record(rt, ADDRESS, passkey(stuck.owner, prepared.challengeId), { verifier });
    const decision = { kind: "decision", stageId: "shot-review", decisionIds: recorded.decisionIds } as const;
    const applied = await advanceStudioProduction(rt, ADDRESS, decision, DEPS);
    expect(applied.enqueued).toHaveLength(1);
    expect((await payloadOf(world.db, applied.enqueued[0]!)).authority).toEqual(decision);
    expect(await readStudioEscalationApplied(world.db, ADDRESS, recorded.decisionIds[0]!)).toMatchObject({ ceilingMicros: 2_000_000 });

    // The cap is raised after the pin. A still quoted at 2,500,000 is now under the cap and over what the passkey allowed: held, nothing sent.
    await setOperationCaps(world.db, { "shot-still": 100_000_000, "shot-video": 8_000_000 }, 2);
    const priced = (price: number) => ({ ...world.runtime, quotes: quotesOf((provider, name, request) => request.operationClass === "shot-still" ? price : TAKE_PRICES(provider, name, request)) });
    expect((await runAction(world.db, priced(2_500_000), applied.enqueued[0]!)).outcome.outcome).toBe("held");
    expect(await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "shot-still/SH03/3" })).toBeNull();

    // The same call brings the retry, and a request inside what was signed is made.
    const retried = await advanceStudioProduction(rt, ADDRESS, decision, DEPS);
    expect(retried.enqueued).toHaveLength(1);
    const made = await runAction(world.db, priced(1_500_000), retried.enqueued[0]!);
    if (made.outcome.outcome !== "result" || made.outcome.operationId === null) throw new Error(`the try inside the ceiling ended ${made.outcome.outcome}`);
    const left = await studioSignedCeilingRemaining(world.db, ADDRESS, { ceilingMicros: 2_000_000, operationIds: [made.outcome.operationId] });
    expect(left).toBeLessThan(2_000_000);

    // Its check fails, so the driver queues the next try. What the first spent is gone from the ceiling: one micro-dollar over what is left is held, and what is left is made.
    const queued = await driveStudioProduction({ ...world, rt }, { runGates: failStill("SH03", 1) });
    expect(queued.enqueued).toHaveLength(1);
    expect((await runAction(world.db, priced(left + 1), queued.enqueued[0]!)).outcome.outcome).toBe("held");
    const again = await advanceStudioProduction(rt, ADDRESS, decision, DEPS);
    expect(again.enqueued).toHaveLength(1);
    expect((await runAction(world.db, priced(left), again.enqueued[0]!)).outcome.outcome).toBe("result");
  });

  test("a cap that moved between the call and the passkey refuses the passkey unspent, and the shot is owed a fresh call", async () => {
    const stuck = await exhaustedStillWorld();
    const { world, owner, rt } = stuck;
    const { model, prepared } = await chooseModel(stuck);
    await setOperationCaps(world.db, { "shot-still": 100_000_000, "shot-video": 8_000_000 }, 2);
    await expect(escalationDecision.record(rt, ADDRESS, passkey(owner, prepared.challengeId), { verifier })).rejects.toMatchObject({ code: "view_changed" });
    // The passkey was not spent and nothing was decided: the shot is still owed a call, now at the new ceiling.
    expect(await world.db.get(studioReviewConsumedPath(ACCOUNT, ADDRESS.productionId, prepared.challengeId))).toBeNull();
    const later = { ...rt, clock: () => clock() + 5_000 };
    const fresh = await escalationDecision.view(later, ADDRESS, owner, stuck.reads);
    expect(fresh).toMatchObject({ ready: true });
    expect((await studioEscalationChoices(later, ADDRESS, "SH03", stuck.reads)).find((choice) => choice.id === model.id)?.maximumMicros).toBe(200_000_000);
    const again = await escalationDecision.prepare(later, ADDRESS, { person: owner, viewDigest: fresh.viewDigest, call: "accept", reason: null, choice: model.id });
    const recorded = await escalationDecision.record(later, ADDRESS, passkey(owner, again.challengeId), { verifier });
    expect(recorded.decisionIds).toHaveLength(1);
    expect(await readStudioEscalationApplied(world.db, ADDRESS, recorded.decisionIds[0]!)).toBeNull();
    const applied = await advanceStudioProduction(later, ADDRESS, { kind: "decision", stageId: "shot-review", decisionIds: recorded.decisionIds }, DEPS);
    expect(applied.opened).toEqual([`applied:${recorded.decisionIds[0]}`]);
    expect(await readStudioEscalationApplied(world.db, ADDRESS, recorded.decisionIds[0]!)).toMatchObject({ ceilingMicros: 200_000_000 });
  });
});
