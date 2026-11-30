/**
 * The independent reviews of PR 322, each finding pinned by the case that was wrong. First review: a signed ceiling that a raised cap
 * could exceed, spend not bound to the act that covers it, passing candidates stranded before their review, a still that failed a
 * deciding check waiting for a person who could not reject it, a passkey spent on a choice that moved, a take rendered twice, a
 * call that kept writing after its first outbox write, and a forecast that left the handles out. Second review: the passkey and the
 * ceiling the page displayed, a production stranded after its first check, retries bound to the shot and the kind of spend, the
 * escalation's choices on a stage that is not waiting, a choice signed before a limit was raised, and a taken-over render claim.
 * Third review: the held steps are retried by the acts a person can really make (a still decision, a Takes send back, a Try again),
 * never by a Sources call, which the front door refuses. The forecast is pinned in production-starts.test.ts, the render claim in
 * production-work.test.ts, and the authorizing act carried through serialized retries, the check that is still outstanding and the
 * Try again in production-retry.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { studioDigest, studioReviewConsumedPath, type StudioGenerationAuthority } from "../../src/hosted/studio/contract.ts";
import { enqueueFundedGeneration as enqueueStudioGeneration, fundBudget } from "./funding.ts";
import { outstandingStudioActions, StudioControllerRefused } from "../../src/hosted/studio/controller-core.ts";
import { studioPrepareStageDecision } from "../../src/hosted/studio/front-door.ts";
import { readStudioStageCallView, readStudioStageView } from "../../src/hosted/studio/stage-view.ts";
import { STUDIO_STAGE_MODULES } from "../../src/hosted/studio/stages/index.ts";
import { studioSignedCeilingRemaining } from "../../src/hosted/studio/admission.ts";
import { readStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { readStudioEscalationApplied } from "../../src/hosted/studio/applied-escalations.ts";
import { studioEscalationChoices } from "../../src/hosted/studio/escalation.ts";
import type { StageNoteAnchor } from "../../../core/src/studio/stage-note.ts";
import { studioAnchorShot } from "../../src/hosted/studio/anchors.ts";
import { studioStageCallPath, studioStageNotePath } from "../../src/hosted/studio/stage-calls.ts";
import { studioActAnchorShot, studioActPaths } from "../../src/hosted/studio/production-authority.ts";
import { loadStudioReviewState } from "../../src/hosted/studio/review.ts";
import { escalationDecision } from "../../src/hosted/studio/production-handlers.ts";
import { readStudioProductionRead } from "../../src/hosted/studio/production-read.ts";
import { advanceStudioProduction, createStudioProductionPort, stillRoundShots, takeRoundShots } from "../../src/hosted/studio/production-work.ts";
import { studioRetryHeldStep } from "../../src/hosted/studio/production-retry.ts";
import { ACCOUNT, ADDRESS, APPROVER, CREDENTIAL, OWNER, RoutedTransport, TAKE_PRICES, clock, decide, latestVersion, person, quotesOf, runtimeOf, seedWorld, verifier } from "./fixtures/produce-flow.ts";
import { F3_SHOT_IDS } from "./fixtures/produce-production.ts";
import {
  DEPS, SIZE_LINE, WORK, acceptStage, acceptedWorld, driveStudioProduction, exhaustedStillWorld, failStill, failTechnical, makeAll, makeNext, passIntentGates, payloadOf, runAction, sendBackStage,
  setOperationCaps, served, sourcesCards, spend, stillRounds, stillsHeldWorld, studioRuntime, takesHeldWorld, takesMade, variedStills, type World,
} from "./fixtures/l-prod-world.ts";

const reads = (world: World) => ({ release: world.release, agentGrants: [] });

function retryPrice(retry: { readonly price: { readonly kind: "priced"; readonly digest: string } | { readonly kind: "held"; readonly line: string } | { readonly kind: "free"; readonly line: string } }): string | undefined {
  if (retry.price.kind === "held") throw new Error(retry.price.line);
  // A free retry (a held local transform) is pressed with no price digest.
  return retry.price.kind === "priced" ? retry.price.digest : undefined;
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

describe("a deployed production is not stranded after a free check", () => {
  test("the production port delivers the finished check as the next call, under the act it was delivered for", async () => {
    const world = await acceptedWorld();
    await acceptStage(world.db, "references");
    await makeNext(world);
    const act = { kind: "stage_call", stageId: "references", callId: "call_references" } as const;
    const delivered = await createStudioProductionPort(DEPS).afterAct(world.rt, ADDRESS, act);
    // One delivery: the check on SH01's still, then the call it brings, which makes SH02's.
    expect(delivered.opened).toEqual(["gate:shot/SH01/still"]);
    expect(delivered.enqueued).toHaveLength(1);
    expect(await payloadOf(world.db, delivered.enqueued[0]!)).toMatchObject({ shotId: "SH02", authority: act });
  });
});

describe("paid work is bound to the act that covers it: this shot and this kind of spend", () => {
  const unrelated = [
    WORK,
    { kind: "stage_call", stageId: "brief", callId: "call_brief" },
    { kind: "decision", stageId: "storyboard", decisionIds: ["decision-unrelated"] },
    { kind: "agent_request", stageId: "sources", candidateId: "candidate-1" },
    // A Try again with no record of the person's press covers nothing.
    { kind: "retry", stageId: "sources", retryId: `retry_${"0".repeat(32)}` },
  ] as const;

  test("a held still is retried only by the person's Try again that names its shot, and the request records that act", async () => {
    const { world, first, accepted } = await stillsHeldWorld();
    expect(first.ended).toEqual({ "shot-still:SH01": "result", "shot-still:SH02": "held", "shot-still:SH03": "held", "shot-still:SH04": "held" });
    expect(first.under).toEqual({ "shot-still:SH01": accepted, "shot-still:SH02": WORK, "shot-still:SH03": WORK, "shot-still:SH04": WORK });
    // Finished work, an agent, a call that names nothing, and a retry nobody pressed spend on none of them: restoring the cap starts nothing.
    for (const other of [...unrelated, { kind: "stage_call", stageId: "takes", callId: "call_takes" }] as const) {
      expect(await advanceStudioProduction(world.rt, ADDRESS, other, DEPS)).toMatchObject({ enqueued: [] });
    }
    expect(await outstandingStudioActions(world.db, ADDRESS)).toEqual([]);
    // The page offers a Try again on each held still and on no other, and says what is held.
    const cards = await sourcesCards(world);
    expect(cards.get("SH01")?.retry).toBeNull();
    for (const shotId of ["SH02", "SH03", "SH04"]) {
      const card = cards.get(shotId)!;
      expect(card).toMatchObject({ stamp: "held", word: "Held", retry: { stageId: "sources" } });
      // Read apart from the match above: an asymmetric matcher inside a match overwrites the value it matched in the received object.
      expect(card.retry!.retryId).toMatch(/^retry_[0-9a-f]{32}$/);
    }
    // The person's press on SH03 starts SH03's still and no other.
    const retry = cards.get("SH03")!.retry!;
    expect(await studioRetryHeldStep(served(world), ADDRESS, { person: world.owner, stageId: "sources", shotId: "SH03", retryId: retry.retryId, priceDigest: retryPrice(retry) })).toEqual({ retryId: retry.retryId });
    const open = await outstandingStudioActions(world.db, ADDRESS);
    expect(open).toHaveLength(1);
    expect(await payloadOf(world.db, open[0]!.id)).toMatchObject({ shotId: "SH03", artifact: "shot-still", authority: { kind: "retry", stageId: "sources", retryId: retry.retryId } });
    expect((await runAction(world.db, world.runtime, open[0]!.id)).outcome.outcome).toBe("result");
  });

  test("a held take is not retried by Accepting Takes, which reads takes and starts no video, but by the send back that names its shot, by the still round's approvals and by a Try again", async () => {
    const { world, first } = await takesHeldWorld();
    expect(first.ended).toEqual({ "take:SH01": "result", "take:SH02": "held", "take:SH03": "held", "take:SH04": "held" });
    await acceptStage(world.db, "takes");
    for (const other of [...unrelated, { kind: "stage_call", stageId: "takes", callId: "call_takes" }] as const) {
      expect(await advanceStudioProduction(world.rt, ADDRESS, other, DEPS)).toMatchObject({ enqueued: [] });
    }
    // Takes, Send back with a note on SH03 starts SH03's take and no other.
    const back = { kind: "stage_call", stageId: "takes", callId: await sendBackStage(world.db, "takes", ["SH03"]) } as const;
    const retried = await driveStudioProduction(world, DEPS, back);
    expect(retried.enqueued).toHaveLength(1);
    expect(await payloadOf(world.db, retried.enqueued[0]!)).toMatchObject({ shotId: "SH03", artifact: "take", authority: back });
    expect((await runAction(world.db, world.runtime, retried.enqueued[0]!)).outcome.outcome).toBe("result");
    // The still round's approvals are Sources' Accept: each starts the take of the shot it approved, and the first held shot's is retried.
    const approvals = (await loadStudioReviewState(world.db, ADDRESS)).versions.flatMap((record) => record.decisions)
      .filter((decision) => decision.stage === "still" && decision.decision === "approve").map((decision) => decision.id);
    expect(approvals).toHaveLength(F3_SHOT_IDS.length);
    const accept = { kind: "decision", stageId: "sources", decisionIds: approvals } as const;
    const next = await driveStudioProduction(world, DEPS, accept);
    expect(next.enqueued).toHaveLength(1);
    expect(await payloadOf(world.db, next.enqueued[0]!)).toMatchObject({ shotId: "SH02", artifact: "take", authority: accept });
    // A held take's Try again is offered on its card and made on Takes.
    expect((await runAction(world.db, world.runtime, next.enqueued[0]!)).outcome.outcome).toBe("result");
    const card = (await sourcesCards(world)).get("SH04")!;
    expect(card).toMatchObject({ stamp: "passed", word: "Approved", retry: { stageId: "takes" } });
    expect(card.line).toContain("Its take was not started.");
    await studioRetryHeldStep(served(world), ADDRESS, { person: world.owner, stageId: "takes", shotId: "SH04", retryId: card.retry!.retryId, priceDigest: retryPrice(card.retry!) });
    const [open] = await outstandingStudioActions(world.db, ADDRESS);
    expect(await payloadOf(world.db, open!.id)).toMatchObject({ shotId: "SH04", artifact: "take", authority: { kind: "retry", stageId: "takes", retryId: card.retry!.retryId } });
  });

  test("admission refuses a retry whose recorded act does not cover it, even when the driver did not queue it", async () => {
    const { world } = await stillsHeldWorld();
    // SH03's Try again is pressed on a runtime with no driver, so it is recorded and delivered and queues nothing.
    const sh03 = (await sourcesCards(world)).get("SH03")!.retry!;
    await studioRetryHeldStep(world.rt, ADDRESS, { person: world.owner, stageId: "sources", shotId: "SH03", retryId: sh03.retryId, priceDigest: retryPrice(sh03) });
    const queue = (shotId: string, authority: StudioGenerationAuthority) => enqueueStudioGeneration(world.db, ADDRESS, { shotId, artifact: "shot-still", authority }, { release: world.release, clock });
    const uncovered = await queue("SH02", { kind: "work_finished" });
    expect((await runAction(world.db, world.runtime, uncovered.actionId)).outcome.outcome).toBe("held");
    expect(await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "shot-still/SH02/1" })).toBeNull();
    // A Try again on SH03 names SH03's hold, so the queue refuses it for SH02. A call that covers no step is held at admission.
    await expect(queue("SH02", { kind: "retry", stageId: "sources", retryId: sh03.retryId })).rejects.toBeInstanceOf(StudioControllerRefused);
    const elsewhere = await queue("SH02", { kind: "stage_call", stageId: "takes", callId: "call_takes" });
    expect((await runAction(world.db, world.runtime, elsewhere.actionId)).outcome.outcome).toBe("held");
    expect(await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "shot-still/SH02/1" })).toBeNull();
    const covered = await queue("SH03", { kind: "retry", stageId: "sources", retryId: sh03.retryId });
    expect((await runAction(world.db, world.runtime, covered.actionId)).outcome.outcome).toBe("result");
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
    if (model.maximumMicros === null) throw new Error("The chosen model has no finite price");
    expect(model.maximumMicros).toBe(2_000_000);
    const recorded = await escalationDecision.record(rt, ADDRESS, passkey(stuck.owner, prepared.challengeId), { verifier });
    // Spend-authority spec C3: the front door records the chosen model's signed maximum for this challenge.
    await fundBudget(world.db, ADDRESS, prepared.challengeId, model.maximumMicros);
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

    // The decision's one try is used: delivered again it starts nothing. The person's Try again on the held still brings the retry, and a request inside what was signed is made.
    expect((await advanceStudioProduction(rt, ADDRESS, decision, DEPS)).enqueued).toEqual([]);
    const owned = { ...world, rt, owner: stuck.owner };
    // Spend-authority spec C1: separate acts with different budgets need distinct timestamps.
    let retryTime = clock();
    const retryRt = { ...rt, clock: () => ++retryTime, production: createStudioProductionPort(DEPS) };
    const again = async () => {
      const retry = (await sourcesCards(owned)).get("SH03")!.retry!;
      await studioRetryHeldStep(retryRt, ADDRESS, { person: stuck.owner, stageId: "sources", shotId: "SH03", retryId: retry.retryId, priceDigest: retryPrice(retry) });
      return (await outstandingStudioActions(world.db, ADDRESS)).map((action) => action.id);
    };
    const retried = await again();
    expect(retried).toHaveLength(1);
    const made = await runAction(world.db, priced(1_500_000), retried[0]!);
    if (made.outcome.outcome !== "result" || made.outcome.operationId === null) throw new Error(`the try inside the ceiling ended ${JSON.stringify(made.outcome)}`);
    const left = await studioSignedCeilingRemaining(world.db, ADDRESS, { ceilingMicros: 2_000_000, operationIds: [made.outcome.operationId] });
    expect(left).toBeLessThan(2_000_000);

    // Its check fails, so the driver queues the next try. What the first spent is gone from the ceiling: one micro-dollar over what is left is held, and what is left is made.
    const queued = await driveStudioProduction({ ...world, rt }, { runGates: failStill("SH03", 1) });
    expect(queued.enqueued).toHaveLength(1);
    expect((await runAction(world.db, priced(left + 1), queued.enqueued[0]!)).outcome.outcome).toBe("held");
    const last = await again();
    expect(last).toHaveLength(1);
    expect((await runAction(world.db, priced(left), last[0]!)).outcome.outcome).toBe("result");
  });

  test("a cap that moved between the call and the passkey refuses the passkey unspent, and the shot is owed a fresh call at the ceiling now shown", async () => {
    const stuck = await exhaustedStillWorld();
    const { world, owner, rt } = stuck;
    const { model, prepared } = await chooseModel(stuck);
    await setOperationCaps(world.db, { "shot-still": 100_000_000, "shot-video": 8_000_000 }, 2);
    await expect(escalationDecision.record(rt, ADDRESS, passkey(owner, prepared.challengeId), { verifier })).rejects.toMatchObject({ code: "view_changed" });
    // The passkey was not spent and nothing was decided: the shot is still owed a call, now at the new ceiling.
    expect(await world.db.get(studioReviewConsumedPath(ACCOUNT, ADDRESS.productionId, prepared.challengeId))).toBeNull();
    const fresh = await escalationDecision.view(rt, ADDRESS, owner, stuck.reads);
    expect(fresh).toMatchObject({ ready: true });
    expect((await studioEscalationChoices(rt, ADDRESS, "SH03", stuck.reads)).find((choice) => choice.id === model.id)?.maximumMicros).toBe(200_000_000);
    const again = await escalationDecision.prepare(rt, ADDRESS, { person: owner, viewDigest: fresh.viewDigest, call: "accept", reason: null, choice: model.id });
    // The challenge the passkey signs covers the ceiling: the same choice at another ceiling is another challenge, even at the same instant.
    expect(again.challengeId).not.toBe(prepared.challengeId);
    const recorded = await escalationDecision.record(rt, ADDRESS, passkey(owner, again.challengeId), { verifier });
    expect(recorded.decisionIds).toHaveLength(1);
    expect(await readStudioEscalationApplied(world.db, ADDRESS, recorded.decisionIds[0]!)).toBeNull();
    const applied = await advanceStudioProduction(rt, ADDRESS, { kind: "decision", stageId: "shot-review", decisionIds: recorded.decisionIds }, DEPS);
    expect(applied.opened).toEqual([`applied:${recorded.decisionIds[0]}`]);
    expect(await readStudioEscalationApplied(world.db, ADDRESS, recorded.decisionIds[0]!)).toMatchObject({ ceilingMicros: 200_000_000 });
  });

  test("a recorded choice is applied under the ceiling that was signed after the limit was raised, and does not spend the raised one", async () => {
    const stuck = await exhaustedStillWorld();
    const { world, owner, rt } = stuck;
    const { prepared } = await chooseModel(stuck);
    const recorded = await escalationDecision.record(rt, ADDRESS, passkey(owner, prepared.challengeId), { verifier });
    // The limit is raised after the passkey and before the driver applies the choice, which is a later transaction.
    await setOperationCaps(world.db, { "shot-still": 100_000_000, "shot-video": 8_000_000 }, 2);
    const applied = await advanceStudioProduction(rt, ADDRESS, { kind: "decision", stageId: "shot-review", decisionIds: recorded.decisionIds }, DEPS);
    expect(applied.held).toEqual([]);
    expect(applied.opened).toEqual([`applied:${recorded.decisionIds[0]}`]);
    expect(applied.enqueued).toHaveLength(1);
    expect(await readStudioEscalationApplied(world.db, ADDRESS, recorded.decisionIds[0]!)).toMatchObject({ ceilingMicros: 2_000_000 });
  });
});

describe("the passkey signs the ceiling the page displayed", () => {
  test("a limit raised between the two reads of the choices refuses the call, so the passkey never commits an amount the page did not show", async () => {
    const lookAt = async (raiseOn: number | null) => {
      const stuck = await exhaustedStillWorld();
      const { world, owner, rt, reads: shown } = stuck;
      const options = { reads: shown, hasPasskey: true, timeZone: "UTC" };
      const view = await readStudioStageCallView(rt, ADDRESS, owner, "shot-review", options);
      const model = (await studioEscalationChoices(rt, ADDRESS, "SH03", shown)).find((choice) => choice.id.startsWith("model:atlasCloud/") && choice.enabled);
      if (model === undefined) throw new Error("an eligible model of another provider is offered");
      // The handler's view is read on the way to the call: the limit is raised just before the read the call is prepared on.
      const module = STUDIO_STAGE_MODULES["shot-review"];
      const descriptor = Object.getOwnPropertyDescriptor(module, "decision")!;
      let seen = 0;
      const watched = {
        ...escalationDecision, view: async (...args: Parameters<typeof escalationDecision.view>) => {
          seen += 1;
          if (seen === raiseOn) await setOperationCaps(world.db, { "shot-still": 100_000_000, "shot-video": 8_000_000 }, 2);
          return escalationDecision.view(...args);
        }
      };
      Object.defineProperty(module, "decision", { configurable: true, get: () => watched });
      try {
        const outcome = await studioPrepareStageDecision(rt, ADDRESS, { person: owner, stageId: "shot-review", call: "choose", choice: model.id, viewDigest: view.viewDigest }, options).then((value) => ({ value }), (error: unknown) => ({ error }));
        return { seen, outcome };
      } finally {
        Object.defineProperty(module, "decision", descriptor);
      }
    };
    const calm = await lookAt(null);
    expect("value" in calm.outcome).toBe(true);
    const raced = await lookAt(calm.seen);
    expect("error" in raced.outcome ? raced.outcome.error : null).toMatchObject({ code: "view_changed" });
  });
});

describe("the escalation's choices are shown whenever the decision is ready", () => {
  test("Shot review's call offers the choices of a shot whose tries are used, whatever else the stage is doing", async () => {
    const stuck = await exhaustedStillWorld();
    const view = await readStudioStageView(stuck.rt, ADDRESS, stuck.owner, "shot-review", { reads: stuck.reads, hasPasskey: true, timeZone: "UTC" });
    // The stage's general status is not "waiting for a person" in this world, so the choices cannot ride on it.
    expect(view.status.stamp).not.toBe("waiting_human");
    expect(view.call).toMatchObject({ kind: "decide", heading: "SH03: its still was sent back 2 times." });
    if (view.call.kind !== "decide") throw new Error("Shot review shows no decision");
    expect(view.call.choices?.map((choice) => choice.id)).toContain("stop_shot");
  });
});

describe("the coverage module reads the records the stage calls write", () => {
  test("its paths and its shot rule are the stage calls' and the anchors'", () => {
    for (const stageId of ["sources", "takes", "shot-review"] as const) {
      expect(studioActPaths.call(ADDRESS, stageId, "call_x")).toBe(studioStageCallPath(ADDRESS, stageId, "call_x"));
      expect(studioActPaths.note(ADDRESS, stageId, "note_x")).toBe(studioStageNotePath(ADDRESS, stageId, "note_x"));
    }
    const digest = studioDigest({ picture: "SH03" });
    const anchors = [
      { kind: "object", objectId: "SH03", digest },
      { kind: "region", frame: 0, x: 0.1, y: 0.1, width: 0.2, height: 0.2, artifact: { artifactId: "shot-still/SH03/1", revision: 1, digest } },
      { kind: "region", frame: 0, x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      { kind: "timeline", track: "V1", item: "SH03" },
      { kind: "frame", sourceShotId: "SH03" },
      { kind: "time", sourceShotId: null },
      { kind: "line", artifactId: "script", revision: 1, path: "/lines/0/text", range: { from: 0, to: 6 } },
    ] as unknown as readonly StageNoteAnchor[];
    for (const anchor of anchors) expect(studioActAnchorShot(anchor)).toBe(studioAnchorShot(anchor));
  });
});
