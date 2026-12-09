/**
 * The independent reviews of PR 322, each finding pinned by the case that was wrong.
 *
 * Third review
 * 1. One call that covers several held shots started only the first: the port carried the call while it chained free checks, then
 *    returned at the first generation, and that generation's completion was plain finished work, which covers nothing.
 * 2. A free check another invocation holds left the production waiting for an unrelated act: the next call exited at the outstanding
 *    action and reported success, so the delivery that found it was removed.
 * 3. A still held before its first result had no act that covered it: restoring the key or the cap starts nothing, and no round can
 *    name a shot that has no still to judge. The person's own Try again is that act.
 *
 * Fourth review
 * 4. An agent's read, which this driver cannot run, kept every delivery for ever, and a kept act was never rescheduled.
 * 5. The one try an act covers was used up only by finished work, though the journal delivers every act at least once.
 *
 * Fifth review
 * 6. A check a Resume left held, which the release does not name, was waited for and polled on every delivery. Nothing will run it before
 *    a later Resume, so the driver neither waits for it nor polls it; nor for generation the sweep does not run.
 * 7. The one try was read off the newest attempt only: a completion an earlier act carried covered a step a newer act had tried since.
 *
 * Sixth review
 * 8. The one try was checked on the driver's snapshot, before the queue took its own: two overlapping deliveries of one act both read the
 *    step unspent, and when the first finished it held again the second queued another try. The queue now rechecks against the run it
 *    commits on and spends the act in the transaction that queues, and admission holds an action that does not hold its act's try.
 * 9. A Try again pressed while work a Resume left held blocked the production was acknowledged and dropped. It is refused, with the
 *    reason, before anything is recorded.
 *
 * Seventh review
 * 10. A Try again named the hold but not the inputs the step would run under: a replan keeps the attempt history and moves the shot's input
 *     digest, so once its new intent was approved an old press still matched the hold and retried under inputs the person never saw.
 * 11. A Try again pressed while an agent's read or another owner's action was outstanding passed the preflight, and the driver, which stops
 *     at any such action and keeps nothing, dropped it: the route answered 200 though nothing ran.
 *
 * Eighth review
 * 12. A Try again was carried to every step its completion brought: the driver queued another shot's first try under the id the person
 *     pressed for one held step, because only a held step was checked against it. It is the authority for the shot and the kind its record
 *     names, repairs of that step included, and nothing else is queued under it.
 * 13. The blocker classified one list of outstanding actions against a second list: another owner's action that finished between the two
 *     reads was taken for held work, and the person was told to Resume though nothing was held.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { MemoryGcsStorageDriver } from "../../../core/src/gcs-driver.ts";
import { paidFetch } from "../../../core/src/spend-authority.ts";
import { BudgetRepository } from "../../src/hosted/budget-state.ts";
import { hostedActionPath, type Action, type Json, type StateDatabase } from "../../src/hosted/production-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { deriveStudioBoard } from "../../src/hosted/studio/board.ts";
import { studioCallBudgetId, studioCallBudgetPath } from "../../src/hosted/studio/call-budget.ts";
import { prepareStudioActJournal, readStudioActJournal } from "../../src/hosted/studio/act-journal-store.ts";
import { deliverStudioJournalAct } from "../../src/hosted/studio/act-journal.ts";
import { afterStudioAct } from "../../src/hosted/studio/after-act.ts";
import { studioDigest, type StudioGenerationAuthority, type StudioMediaTransport, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { loadStudioRun, outstandingStudioActions, readStudioHead, studioProduction, StudioControllerRefused } from "../../src/hosted/studio/controller-core.ts";
import { finishStudioGateAction, loadStudioBindingState, openStudioIntentReview, readStudioProductionView, recompileStudioPlan, replanStudioProduction } from "../../src/hosted/studio/controller.ts";
import { studioApprovedShotStudy, studioArtifactInputDigest } from "../../src/hosted/studio/graph.ts";
import { createStudioMediaStore } from "../../src/hosted/studio/media-store.ts";
import { enqueueFundedGeneration as enqueueStudioGeneration } from "./funding.ts";
import { StudioProductionWaiting, STUDIO_WAITING_RETRY_MS } from "../../src/hosted/studio/held-gates.ts";
import { STUDIO_GATE_ACTION_KIND, STUDIO_GENERATE_ACTION_KIND, STUDIO_INTERPRET_ACTION_FORMAT, STUDIO_INTERPRET_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import { lockStudioIntent } from "../../src/hosted/studio/lock.ts";
import { studioActPaths, studioRetryNamesHold, studioRetryOffer, type StudioRetryRecord } from "../../src/hosted/studio/production-authority.ts";
import type { StudioProductionAct } from "../../src/hosted/studio/production-ports.ts";
import { studioRetryHeldStep } from "../../src/hosted/studio/production-retry.ts";
import { advanceStudioProduction, studioProductionBlocker, type StudioProductionDeps } from "../../src/hosted/studio/production-work.ts";
import { loadStudioReviewState } from "../../src/hosted/studio/review.ts";
import { StudioStageCallRefused } from "../../src/hosted/studio/stage-calls.ts";
import { readStudioOwnerShots } from "../../src/hosted/studio/stage-view.ts";
import { armStudioActionAfterWork, readStudioAfterWork, sweepStudioWork, type StudioWorkRuntime } from "../../src/hosted/studio/work-index.ts";
import { ACCOUNT, ADDRESS, LEASE_MS, OPTIONS, OWNER, SKEW_MS, claimAction, clock, opening, person, reviewStills } from "./fixtures/produce-flow.ts";
import {
  DEPS, acceptStage, driveStudioProduction, failTechnical, leaveHeldCheck, ownedWorld, passIntentGates, payloadOf, releaseHold, runAction, runCalls, sendBackStage, served, setOperationCaps, sourcesCards, stillsHeldWorld, takesHeldWorld, type World,
} from "./fixtures/l-prod-world.ts";

function retryPrice(retry: { readonly price: { readonly kind: "priced"; readonly digest: string } | { readonly kind: "held" | "free"; readonly line: string } }): string {
  if (retry.price.kind !== "priced") throw new Error(retry.price.line);
  return retry.price.digest;
}

/**
 * The act delivered, then each generation run and its completion delivered the way the sweep does, until nothing is queued. A
 * generation's completion is finished work (`action_finished`): it goes on under the act its generation ran under.
 */
async function drive(world: World, first: StudioProductionAct, rt: StudioRuntime = served(world)) {
  const made: string[] = [];
  const under: unknown[] = [];
  await rt.production!.afterAct(rt, ADDRESS, first);
  for (let turn = 0; turn < 8; turn += 1) {
    const [open] = await outstandingStudioActions(world.db, ADDRESS);
    if (open === undefined) break;
    const payload = await payloadOf(world.db, open.id);
    under.push(payload.authority);
    made.push(`${payload.artifact}:${payload.shotId}:${(await runAction(world.db, world.runtime, open.id)).outcome.outcome}`);
    await afterStudioAct(rt, ADDRESS, { kind: "action_finished", actionId: open.id });
  }
  return { made, under };
}

/** The code a stage-call refusal carries, or the error itself when it is something else. */
async function refusal(call: () => Promise<unknown>): Promise<unknown> {
  const error = await call().then(() => null, (caught: unknown) => caught);
  return error instanceof StudioStageCallRefused ? error.code : error;
}

describe("a person's act goes on through every held shot it covers", () => {
  const NOTED = ["SH02", "SH03", "SH04"] as const;

  test("one send back that names three held takes starts each in turn, the completion of each carrying the call", async () => {
    const { world } = await takesHeldWorld();
    const act = { kind: "stage_call", stageId: "takes", callId: await sendBackStage(world.db, "takes", NOTED) } as const;
    const { made, under } = await drive(world, act);
    // Without the call carried, the completion of SH02's take is plain finished work, and SH03 and SH04 wait for another call.
    expect(made).toEqual(["take:SH02:result", "take:SH03:result", "take:SH04:result"]);
    expect(under).toEqual([act, act, act]);
  });

  test("one decision that approves several shots starts the take of each held one in turn", async () => {
    const { world } = await takesHeldWorld();
    const approvals = (await loadStudioReviewState(world.db, ADDRESS)).versions.flatMap((record) => record.decisions)
      .filter((decision) => decision.stage === "still" && decision.decision === "approve").map((decision) => decision.id);
    const act = { kind: "decision", stageId: "sources", decisionIds: approvals } as const;
    const { made, under } = await drive(world, act);
    expect(made).toEqual(["take:SH02:result", "take:SH03:result", "take:SH04:result"]);
    expect(under).toEqual([act, act, act]);
  });

  test("a carried act covers one try of a step: a step that ended held again waits for a new act, however many shots follow it", async () => {
    // The cap is still missing, so every retry is held again.
    const { world } = await takesHeldWorld({ restore: false });
    const act = { kind: "stage_call", stageId: "takes", callId: await sendBackStage(world.db, "takes", NOTED) } as const;
    const rt = served(world);
    const { made } = await drive(world, act, rt);
    // Each shot is tried once, and the first shot's held end does not bring it round again.
    expect(made).toEqual(["take:SH02:held", "take:SH03:held", "take:SH04:held"]);
    // Finished work, and the cap restored, start nothing: the carried call is used up. Restoring a key or a cap is not an act.
    await rt.production!.afterAct(rt, ADDRESS, { kind: "work_finished", covering: act });
    expect(await outstandingStudioActions(world.db, ADDRESS)).toEqual([]);
    await setOperationCaps(world.db, { "shot-still": 1_000_000, "shot-video": 8_000_000 }, 3);
    await rt.production!.afterAct(rt, ADDRESS, { kind: "work_finished", covering: act });
    await rt.production!.afterAct(rt, ADDRESS, { kind: "work_finished" });
    expect(await outstandingStudioActions(world.db, ADDRESS)).toEqual([]);
    // The person's own Try again on one shot is.
    const retry = (await sourcesCards(world)).get("SH03")!.retry!;
    await studioRetryHeldStep(rt, ADDRESS, { person: world.owner, stageId: "takes", shotId: "SH03", retryId: retry.retryId, priceDigest: retryPrice(retry) });
    const [open] = await outstandingStudioActions(world.db, ADDRESS);
    expect(await payloadOf(world.db, open!.id)).toMatchObject({ shotId: "SH03", artifact: "take", authority: { kind: "retry", stageId: "takes", retryId: retry.retryId } });
    expect((await runAction(world.db, world.runtime, open!.id)).outcome.outcome).toBe("result");
  });

  test("a call delivered again after its retry ended held covers that step no more: only a new act does", async () => {
    const { world } = await takesHeldWorld({ restore: false });
    const act = { kind: "stage_call", stageId: "takes", callId: await sendBackStage(world.db, "takes", ["SH02"]) } as const;
    const rt = served(world);
    expect((await drive(world, act, rt)).made).toEqual(["take:SH02:held"]);
    // The journal delivers at least once, and the cap is back: the same call delivered again starts nothing.
    await setOperationCaps(world.db, { "shot-still": 1_000_000, "shot-video": 8_000_000 }, 3);
    await rt.production!.afterAct(rt, ADDRESS, act);
    expect(await outstandingStudioActions(world.db, ADDRESS)).toEqual([]);
    // A new act does: the person's Try again names the new hold.
    const retry = (await sourcesCards(world)).get("SH02")!.retry!;
    await studioRetryHeldStep(rt, ADDRESS, { person: world.owner, stageId: "takes", shotId: "SH02", retryId: retry.retryId, priceDigest: retryPrice(retry) });
    const [open] = await outstandingStudioActions(world.db, ADDRESS);
    expect(await payloadOf(world.db, open!.id)).toMatchObject({ shotId: "SH02", artifact: "take", authority: { kind: "retry", retryId: retry.retryId } });
  });

  test("a completion an earlier act carried covers no step a newer act has tried since: one try per act, however the attempts interleave", async () => {
    // The cap is missing, so every try ends held.
    const { world } = await takesHeldWorld({ restore: false });
    const rt = served(world);
    const first = { kind: "stage_call", stageId: "takes", callId: await sendBackStage(world.db, "takes", ["SH02", "SH03"]) } as const;
    // The call tries SH02, which ends held, and goes on to SH03, which is then in flight.
    await rt.production!.afterAct(rt, ADDRESS, first);
    const [sh02] = await outstandingStudioActions(world.db, ADDRESS);
    expect(await payloadOf(world.db, sh02!.id)).toMatchObject({ shotId: "SH02", artifact: "take", authority: first });
    expect((await runAction(world.db, world.runtime, sh02!.id)).outcome.outcome).toBe("held");
    await afterStudioAct(rt, ADDRESS, { kind: "action_finished", actionId: sh02!.id });
    const [sh03] = await outstandingStudioActions(world.db, ADDRESS);
    expect(await payloadOf(world.db, sh03!.id)).toMatchObject({ shotId: "SH03", artifact: "take", authority: first });
    // Spec C5: the owner can press Try again only after a finite price is shown.
    await setOperationCaps(world.db, { "shot-still": 1_000_000, "shot-video": 8_000_000 }, 3);
    // The person presses Try again on SH02's new hold while SH03 is in flight: the press is kept behind it.
    const retry = (await sourcesCards(world)).get("SH02")!.retry!;
    await studioRetryHeldStep(rt, ADDRESS, { person: world.owner, stageId: "takes", shotId: "SH02", retryId: retry.retryId, priceDigest: retryPrice(retry) });
    const [kept] = await retriesKept(world);
    expect(await outstandingStudioActions(world.db, ADDRESS)).toHaveLength(1);
    await setOperationCaps(world.db, { "shot-still": 1_000_000 }, 4);
    // SH03's try ends held and its completion is delayed. The kept Try again is delivered first: it tries SH02, which ends held again.
    expect((await runAction(world.db, world.runtime, sh03!.id)).outcome.outcome).toBe("held");
    expect(await deliverStudioJournalAct({ ...rt, clock: () => clock() + 120_000 }, ADDRESS, { key: kept!.key, tokenId: kept!.tokenId }, null)).toBe("delivered");
    const [again] = await outstandingStudioActions(world.db, ADDRESS);
    expect(await payloadOf(world.db, again!.id)).toMatchObject({ shotId: "SH02", artifact: "take", authority: { kind: "retry", retryId: retry.retryId } });
    expect((await runAction(world.db, world.runtime, again!.id)).outcome.outcome).toBe("held");
    // The first call's delayed completion arrives. SH02's newest attempt is the Try again's, but the call already used its try there.
    await afterStudioAct(rt, ADDRESS, { kind: "action_finished", actionId: sh03!.id });
    expect(await outstandingStudioActions(world.db, ADDRESS)).toEqual([]);
  });
});

describe("an act covers one try of a step, however its deliveries overlap", () => {
  const queueOf = (world: World, shotId: string, artifact: "shot-still" | "take", authority: StudioGenerationAuthority) =>
    enqueueStudioGeneration(world.db, ADDRESS, { shotId, artifact, authority }, { release: world.release, clock });

  test("two overlapping deliveries of one act make one generation: the second read the step before the first had held it again", async () => {
    // The cap is missing, so the first delivery's try ends held again.
    const { world } = await takesHeldWorld({ restore: false });
    const act = { kind: "stage_call", stageId: "takes", callId: await sendBackStage(world.db, "takes", ["SH02"]) } as const;
    const callPath = studioActPaths.call(ADDRESS, "takes", act.callId);
    // The second delivery reads the call, to see what it covers, after it has read the production. That is where the first delivery runs
    // to its end: its generation is made and held again, and only then does the second reach the queue.
    let raced = false;
    const second: StateDatabase = {
      get: async <T>(path: string) => {
        const value = await world.db.get<T>(path);
        if (path === callPath && !raced) {
          raced = true;
          const first = await driveStudioProduction(world, DEPS, act);
          expect(first.enqueued).toHaveLength(1);
          expect((await runAction(world.db, world.runtime, first.enqueued[0]!)).outcome.outcome).toBe("held");
        }
        return value;
      },
      listActions: (accountKey, productionId) => world.db.listActions(accountKey, productionId),
      transaction: (body) => world.db.transaction(body),
    };
    const stepped = await advanceStudioProduction({ ...world.rt, db: second }, ADDRESS, act, DEPS);
    expect(raced).toBe(true);
    // The second found the act spent and queued nothing, and says so.
    expect(stepped.enqueued).toEqual([]);
    expect(stepped.held.find((item) => item.unit === "shot/SH02")?.detail).toContain("already tried");
    expect(await outstandingStudioActions(world.db, ADDRESS)).toEqual([]);
    const run = await loadStudioRun(world.db, ADDRESS, (await readStudioHead(world.db, ADDRESS))!);
    expect((run.attempts ?? []).filter((attempt) => attempt.unitId === "shot/SH02" && attempt.kind === "take" && attempt.by === studioDigest(act))).toHaveLength(1);
  });

  test("the queue refuses a person's act a second try of a step it already tried and held again, whoever asks", async () => {
    const { world } = await takesHeldWorld({ restore: false });
    const act = { kind: "stage_call", stageId: "takes", callId: await sendBackStage(world.db, "takes", ["SH02"]) } as const;
    const first = await queueOf(world, "SH02", "take", act);
    // The act was spent in the transaction that queued the generation: its record names that action.
    expect(await world.db.get(studioActPaths.use(ADDRESS, act, "SH02", "take"))).toMatchObject({ format: "studio-act-use-v1", shotId: "SH02", kind: "take", actionId: first.actionId });
    expect((await runAction(world.db, world.runtime, first.actionId)).outcome.outcome).toBe("held");
    // The cap is back and the act is delivered again: it covers the step no more.
    await setOperationCaps(world.db, { "shot-still": 1_000_000, "shot-video": 8_000_000 }, 3);
    await expect(queueOf(world, "SH02", "take", act)).rejects.toBeInstanceOf(StudioControllerRefused);
    expect(await outstandingStudioActions(world.db, ADDRESS)).toEqual([]);
  });

  test("a person's act that began a step which then ended held has used its try there, though the step was not held when it began", async () => {
    const world = await ownedWorld();
    await acceptStage(world.db, "references");
    await setOperationCaps(world.db, { "shot-video": 8_000_000 }, 2);
    // SH01's still is made from the board and costs nothing. Then the call starts SH02's still, which is not held when it begins.
    await runAction(world.db, world.runtime, (await driveStudioProduction(world, DEPS)).enqueued[0]!);
    const act = { kind: "stage_call", stageId: "references", callId: "call_references" } as const;
    const begun = await driveStudioProduction(world, DEPS, act);
    expect(await payloadOf(world.db, begun.enqueued[0]!)).toMatchObject({ shotId: "SH02", artifact: "shot-still", authority: act });
    expect((await runAction(world.db, world.runtime, begun.enqueued[0]!)).outcome.outcome).toBe("held");
    await expect(queueOf(world, "SH02", "shot-still", act)).rejects.toBeInstanceOf(StudioControllerRefused);
    expect(await outstandingStudioActions(world.db, ADDRESS)).toEqual([]);
  });

  test("a Try again that names a hold the step has left is refused at the queue, though it never tried the step", async () => {
    const { world } = await stillsHeldWorld({ restore: false });
    const seen = (await sourcesCards(world)).get("SH03")!.retry!;
    // Another try of the same step ends held, and the hold the person saw is gone.
    const other = await queueOf(world, "SH03", "shot-still", { kind: "work_finished" });
    expect((await runAction(world.db, world.runtime, other.actionId)).outcome.outcome).toBe("held");
    // Finished work is not a person's act: it spends nothing.
    expect(await world.db.get(studioActPaths.use(ADDRESS, { kind: "work_finished" }, "SH03", "still"))).toBeNull();
    expect((await sourcesCards(world)).get("SH03")!.retry!.retryId).not.toBe(seen.retryId);
    await expect(queueOf(world, "SH03", "shot-still", { kind: "retry", stageId: "sources", retryId: seen.retryId })).rejects.toBeInstanceOf(StudioControllerRefused);
    expect(await outstandingStudioActions(world.db, ADDRESS)).toEqual([]);
  });

  test("admission holds a second action under an act that already tried the step, even one the queue did not write", async () => {
    const { world } = await takesHeldWorld({ restore: false });
    const act = { kind: "stage_call", stageId: "takes", callId: await sendBackStage(world.db, "takes", ["SH02"]) } as const;
    const first = await queueOf(world, "SH02", "take", act);
    expect((await runAction(world.db, world.runtime, first.actionId)).outcome.outcome).toBe("held");
    await setOperationCaps(world.db, { "shot-still": 1_000_000, "shot-video": 8_000_000 }, 3);
    // A store that skipped the queue's check would hold a second action under the act: the first's own, under another id.
    const stored = (await world.db.get<Action>(hostedActionPath(ACCOUNT, first.actionId)))!;
    const second: Action = { ...stored, id: "second-under-the-act", status: "pending", epoch: 0, owner: null, claimId: null, expiresAtMs: null, result: null };
    await world.db.transaction(async (tx) => { tx.set(hostedActionPath(ACCOUNT, second.id), second); });
    const outcome = (await runAction(world.db, world.runtime, second.id)).outcome;
    expect(outcome.outcome).toBe("held");
    expect(outcome.outcome === "held" ? outcome.reason : null).toBe("spend_refused");
  });

  test("a person's act goes on to repair what it began: a take that failed its deciding check is made again under the same Try again", async () => {
    // The cap is back, so the Try again's take is made. Its technical check fails once, which buys the one repair.
    const { world } = await takesHeldWorld();
    const rt = served(world, { runGates: failTechnical("SH02", 1) });
    const retry = (await sourcesCards(world)).get("SH02")!.retry!;
    await studioRetryHeldStep(rt, ADDRESS, { person: world.owner, stageId: "takes", shotId: "SH02", retryId: retry.retryId, priceDigest: retryPrice(retry) });
    const made: string[] = [];
    for (let turn = 0; turn < 6; turn += 1) {
      const [open] = await outstandingStudioActions(world.db, ADDRESS);
      if (open === undefined) break;
      const payload = await payloadOf(world.db, open.id);
      made.push(`${payload.shotId}:${payload.artifact}:${payload.attempt}:${payload.authority?.kind}`);
      await runAction(world.db, world.runtime, open.id);
      await afterStudioAct(rt, ADDRESS, { kind: "action_finished", actionId: open.id });
    }
    // The repair is the act's second action on the step, and the step is not held, so the act's record does not stop it.
    expect(made).toEqual(["SH02:take:1:retry", "SH02:take:2:retry"]);
  });
});

describe("a Try again names the inputs it would run under, and is never answered with success when nothing started", () => {
  const queueOf = (world: World, shotId: string, artifact: "shot-still" | "take", authority: StudioGenerationAuthority) =>
    enqueueStudioGeneration(world.db, ADDRESS, { shotId, artifact, authority }, { release: world.release, clock });

  /** An action of another owner that serializes work and that no step of a delivery finishes: the interpreter's, here for a change request. */
  async function leaveInterpretation(world: World): Promise<Action> {
    const id = "interpret-left-for-the-interpreter";
    const action: Action = {
      id, productionId: ADDRESS.productionId, kind: STUDIO_INTERPRET_ACTION_KIND, paid: false,
      payload: { format: STUDIO_INTERPRET_ACTION_FORMAT, requestId: "request-left" } as Json, fingerprint: id,
      status: "pending", epoch: 0, owner: null, claimId: null, expiresAtMs: null, createdAtMs: clock(), updatedAtMs: clock(), result: null,
    };
    await world.db.transaction(async (tx) => { tx.set(hostedActionPath(ACCOUNT, id), action); });
    return action;
  }

  /** A replan that moves SH03's inputs and its new intent, approved: the contract is edited, the plan recompiled and applied, and the intent passes and locks again. */
  async function replanSH03(world: Awaited<ReturnType<typeof stillsHeldWorld>>["world"]): Promise<void> {
    const contract = (await loadStudioBindingState(world.db, ADDRESS, world.release)).artifacts.get("shot-contract/SH03")!;
    await writeStudioArtifact(world.db, { lineage: { from: "human_input" },
      ...ADDRESS, artifactId: "shot-contract/SH03", type: "shot-contract", baseRevision: contract.revision,
      content: { ...(contract.content as Record<string, Json>), prompt: "A replanned prompt." }, author: OWNER, origin: "human_edit", summary: "Replan SH03",
    }, { clock });
    expect(await recompileStudioPlan(world.db, ADDRESS, { clock })).toMatchObject({ changed: true, failures: [] });
    expect((await replanStudioProduction(world.db, ADDRESS, { clock })).replanned).toBe(true);
    const artifactId = "board-study/SH03";
    const study = await readStudioArtifact(world.db, { ...ADDRESS, artifactId });
    const input = studioArtifactInputDigest(await loadStudioBindingState(world.db, ADDRESS, world.release), artifactId);
    if (study === null || !input.ok) throw new Error("the replanned study has no current input");
    await writeStudioArtifact(world.db, { ...ADDRESS, artifactId, type: "board-study", baseRevision: study.pointer.revision, content: null,
      digest: study.pointer.digest, inputDigest: input.digest, inputs: [], author: { kind: "system", component: "retry-test" },
      origin: "transform", summary: "Study for the replanned shot", lineage: { from: "no_recording_content" },
    }, { clock });
    const store = createStudioMediaStore({ db: world.db, bucket: "retry-test", driver: new MemoryGcsStorageDriver(), cacheDir: tmpdir(), probe: async () => ({ durationSeconds: 1 }) });
    const rt = { ...world.rt, media: { store, tool: null, jobs: { async start() { return true; } }, async notify() {} } };
    if (await deriveStudioBoard(rt, ADDRESS, null) === null) throw new Error("the replanned board was not derived");
    await passIntentGates(world.db, world.release, world.owner);
    await lockStudioIntent(world.db, ADDRESS, { ...OPTIONS, release: world.release });
    expect(studioApprovedShotStudy(await readStudioProductionView(world.db, ADDRESS, world.release), "SH03").ok).toBe(true);
  }

  test("a board review that moved with the same retry id removes the offer and refuses the press without writing", async () => {
    const { world } = await stillsHeldWorld();
    await acceptStage(world.db, "shot-plan", world.release);
    const retry = (await sourcesCards(world)).get("SH03")!.retry!;
    const before = await readStudioOwnerShots(world.rt, ADDRESS, world.owner, { reads: { release: world.release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" }, { shotId: "SH03" });
    if (!("phases" in before)) throw new Error("the shot view is missing");
    expect(before.phases.find((phase) => phase.element === "still")?.waiting?.what).toBe("try_again");
    await openStudioIntentReview(world.db, ADDRESS, "board", opening(world.release, world.owner), OPTIONS);
    expect(studioApprovedShotStudy(await readStudioProductionView(world.db, ADDRESS, world.release), "SH03").ok).toBe(false);
    expect((await sourcesCards(world)).get("SH03")!.retry).toBeNull();
    const after = await readStudioOwnerShots(world.rt, ADDRESS, world.owner, { reads: { release: world.release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" }, { shotId: "SH03" });
    if (!("phases" in after)) throw new Error("the shot view is missing");
    expect(after.phases.find((phase) => phase.element === "still")?.waiting).toBeNull();
    const journal = await readStudioActJournal(world.db, ADDRESS);
    const error = await studioRetryHeldStep(served(world), ADDRESS, { person: world.owner, stageId: "sources", shotId: "SH03", retryId: retry.retryId, priceDigest: retryPrice(retry) }).then(() => null, (caught: unknown) => caught);
    expect(error).toMatchObject({ code: "not_ready", line: "Approve the current sketch on Storyboard before retrying." });
    expect(await world.db.get(studioActPaths.retry(ADDRESS, retry.retryId))).toBeNull();
    expect(await world.db.get(studioActPaths.use(ADDRESS, { kind: "retry", stageId: "sources", retryId: retry.retryId }, "SH03", "still"))).toBeNull();
    expect(await world.db.get(studioCallBudgetPath(ADDRESS, studioCallBudgetId("retry", retry.retryId)))).toBeNull();
    expect(await readStudioActJournal(world.db, ADDRESS)).toEqual(journal);
    expect(await outstandingStudioActions(world.db, ADDRESS)).toEqual([]);
  });

  test("a board review or study revision that moves after preflight refuses the retry transaction", async () => {
    for (const change of ["review", "study"] as const) {
      const { world } = await stillsHeldWorld();
      const retry = (await sourcesCards(world)).get("SH03")!.retry!;
      const driver = served(world);
      const rt: StudioRuntime = { ...driver, production: { ...driver.production!, blocker: async () => {
        if (change === "review") await openStudioIntentReview(world.db, ADDRESS, "board", opening(world.release, world.owner), OPTIONS);
        else {
          const study = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "board-study/SH03" });
          if (study === null || study.revision.inputDigest === undefined) throw new Error("missing study");
          await writeStudioArtifact(world.db, { ...ADDRESS, artifactId: "board-study/SH03", type: "board-study", baseRevision: study.pointer.revision,
            content: null, digest: study.pointer.digest, inputDigest: study.revision.inputDigest, author: OWNER, origin: "human_edit",
            summary: "Revised study", lineage: { from: "human_input" } }, { clock });
        }
        return null;
      } } };
      const journal = await readStudioActJournal(world.db, ADDRESS);
      const error = await studioRetryHeldStep(rt, ADDRESS, { person: world.owner, stageId: "sources", shotId: "SH03", retryId: retry.retryId, priceDigest: retryPrice(retry) }).then(() => null, (caught: unknown) => caught);
      expect(error).toMatchObject({ code: "view_changed" });
      expect(await world.db.get(studioActPaths.retry(ADDRESS, retry.retryId))).toBeNull();
      expect(await world.db.get(studioActPaths.use(ADDRESS, { kind: "retry", stageId: "sources", retryId: retry.retryId }, "SH03", "still"))).toBeNull();
      expect(await world.db.get(studioCallBudgetPath(ADDRESS, studioCallBudgetId("retry", retry.retryId)))).toBeNull();
      expect(await readStudioActJournal(world.db, ADDRESS)).toEqual(journal);
      expect(await outstandingStudioActions(world.db, ADDRESS)).toEqual([]);
    }
  });

  test("a take retry binds the approved still and does not send after board approval is lost", async () => {
    const { world } = await takesHeldWorld();
    const retry = (await sourcesCards(world)).get("SH02")!.retry!;
    const still = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "shot-still/SH02/1" });
    if (still === null) throw new Error("missing approved still");
    await studioRetryHeldStep(served(world), ADDRESS, { person: world.owner, stageId: "takes", shotId: "SH02", retryId: retry.retryId, priceDigest: retryPrice(retry) });
    const [action] = await outstandingStudioActions(world.db, ADDRESS);
    if (action === undefined) throw new Error("the take retry was not queued");
    expect((await payloadOf(world.db, action.id)).startFrame).toEqual({ artifactId: still.pointer.artifactId, revision: still.pointer.revision, digest: still.pointer.digest });
    await openStudioIntentReview(world.db, ADDRESS, "board", opening(world.release, world.owner), OPTIONS);
    expect((await sourcesCards(world)).get("SH02")!.retry).toBeNull();
    const sent = world.runtime.routed.takes.sent.length;
    expect((await runAction(world.db, world.runtime, action.id)).outcome).toMatchObject({ outcome: "not_submitted", operationId: null, reason: "request_changed" });
    expect(world.runtime.routed.takes.sent).toHaveLength(sent);
  });

  test("withdrawing the still approval removes a take retry and its old press records nothing", async () => {
    const { world } = await takesHeldWorld();
    const retry = (await sourcesCards(world)).get("SH02")!.retry!;
    await reviewStills(world.db, world.release, ["SH02"], { SH02: "reject" });
    expect((await sourcesCards(world)).get("SH02")!.retry).toBeNull();
    const journal = await readStudioActJournal(world.db, ADDRESS);
    const error = await studioRetryHeldStep(served(world), ADDRESS, { person: world.owner, stageId: "takes", shotId: "SH02", retryId: retry.retryId, priceDigest: retryPrice(retry) }).then(() => null, (caught: unknown) => caught);
    expect(error).toMatchObject({ code: "not_open" });
    expect(await world.db.get(studioActPaths.retry(ADDRESS, retry.retryId))).toBeNull();
    expect(await world.db.get(studioActPaths.use(ADDRESS, { kind: "retry", stageId: "takes", retryId: retry.retryId }, "SH02", "take"))).toBeNull();
    expect(await world.db.get(studioCallBudgetPath(ADDRESS, studioCallBudgetId("retry", retry.retryId)))).toBeNull();
    expect(await readStudioActJournal(world.db, ADDRESS)).toEqual(journal);
    expect(await outstandingStudioActions(world.db, ADDRESS)).toEqual([]);
  });

  test("a take retry whose board approval moves at the wire releases its reservation without a provider request", async () => {
    const { world } = await takesHeldWorld();
    const retry = (await sourcesCards(world)).get("SH02")!.retry!;
    await studioRetryHeldStep(served(world), ADDRESS, { person: world.owner, stageId: "takes", shotId: "SH02", retryId: retry.retryId, priceDigest: retryPrice(retry) });
    const [action] = await outstandingStudioActions(world.db, ADDRESS);
    if (action === undefined) throw new Error("the take retry was not queued");
    const budgets = new BudgetRepository(world.db, ADDRESS.accountId);
    const before = await budgets.getProductionBudget(ADDRESS.productionId);
    let requests = 0;
    const routes: Record<string, { endpoint: string; url: string }> = {
      kie: { endpoint: "kie.video", url: "https://api.kie.ai/api/v1/jobs/createTask" },
      atlasCloud: { endpoint: "atlas.video", url: "https://api.atlascloud.ai/api/v1/model/generateVideo" },
      oxen: { endpoint: "oxen.video", url: "https://hub.oxen.ai/api/ai/queue" },
    };
    const transport: StudioMediaTransport = {
      async prepare(request) {
        const route = routes[request.provider];
        if (route === undefined) throw new Error(`no fake route for ${request.provider}`);
        if (!("shotId" in request)) throw new Error("expected a shot generation request");
        const body = JSON.stringify({ shotId: request.shotId, startFrame: request.startFrame });
        return { operationClass: request.operationClass, transport: { endpointId: route.endpoint, url: route.url, method: "POST", bodyDigest: createHash("sha256").update(body).digest("hex") }, handle: { ...route, body } };
      },
      async send(prepared) {
        const route = prepared.handle as { endpoint: string; url: string; body: string };
        await openStudioIntentReview(world.db, ADDRESS, "board", opening(world.release, world.owner), OPTIONS);
        await paidFetch(route.endpoint, route.url, { method: "POST", body: route.body }, async () => { requests++; return Response.json({ id: "fake" }); });
        return { providerJobId: "fake", pending: true };
      },
    };
    const result = await runAction(world.db, { ...world.runtime, transport }, action.id);
    expect(result.outcome).toMatchObject({ outcome: "not_submitted", reason: "dispatch_refused" });
    expect(requests).toBe(0);
    expect((await budgets.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(before?.reservedMicros);
  });

  test("a replan that moves the shot's inputs after the press makes the press stale: refused at the queue, by the driver and at the route", async () => {
    const { world } = await stillsHeldWorld();
    const rt = served(world);
    const seen = (await sourcesCards(world)).get("SH03")!.retry!;
    // The person's press is recorded. This runtime has no driver, so it queues nothing yet.
    await studioRetryHeldStep(world.rt, ADDRESS, { person: world.owner, stageId: "sources", shotId: "SH03", retryId: seen.retryId, priceDigest: retryPrice(seen) });
    const record = await world.db.get<StudioRetryRecord>(studioActPaths.retry(ADDRESS, seen.retryId));
    expect(record?.inputDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    // The attempt history, and with it the hold, is kept by the replan.
    await replanSH03(world);
    // The press recorded before the replan reaches the queue now: refused for its inputs, not for any other reason.
    const stale = await queueOf(world, "SH03", "shot-still", { kind: "retry", stageId: "sources", retryId: seen.retryId }).then(() => null, (caught: unknown) => caught);
    expect(stale).toBeInstanceOf(StudioControllerRefused);
    expect((stale as StudioControllerRefused).message).toContain("have moved");
    // A page opened before the replan presses the old id: refused, and nothing is queued.
    expect(await refusal(() => studioRetryHeldStep(rt, ADDRESS, { person: world.owner, stageId: "sources", shotId: "SH03", retryId: seen.retryId, priceDigest: retryPrice(seen) }))).toBe("view_changed");
    expect(await outstandingStudioActions(world.db, ADDRESS)).toEqual([]);
    // The driver, delivered the old act, starts nothing under it either.
    const late = await rt.production!.afterAct(rt, ADDRESS, { kind: "retry", stageId: "sources", retryId: seen.retryId });
    const authorities = await Promise.all(late.enqueued.map(async (id) => (await payloadOf(world.db, id)).authority));
    expect(authorities.filter((authority) => authority?.kind === "retry")).toEqual([]);
  });

  test("after a replan the page offers a new Try again for the same hold, and its press is heard under the inputs the person sees", async () => {
    const { world } = await stillsHeldWorld();
    const rt = served(world);
    const seen = (await sourcesCards(world)).get("SH03")!.retry!;
    await replanSH03(world);
    const now = (await sourcesCards(world)).get("SH03")!.retry!;
    expect(now.retryId).not.toBe(seen.retryId);
    await studioRetryHeldStep(rt, ADDRESS, { person: world.owner, stageId: "sources", shotId: "SH03", retryId: now.retryId, priceDigest: retryPrice(now) });
    const open = await Promise.all((await outstandingStudioActions(world.db, ADDRESS)).map((action) => payloadOf(world.db, action.id)));
    expect(open.map((payload) => [payload.shotId, payload.artifact, payload.authority?.kind === "retry" ? payload.authority.retryId : null])).toContainEqual(["SH03", "shot-still", now.retryId]);
  });

  test("the id of a Try again names the inputs: another input context is another retry, and a hold whose inputs do not resolve offers none", async () => {
    const { world } = await stillsHeldWorld();
    const run = await loadStudioRun(world.db, ADDRESS, (await readStudioHead(world.db, ADDRESS))!);
    const inputs = studioDigest("the inputs the person saw");
    const offer = studioRetryOffer(run, "SH03", "still", inputs);
    expect(offer).toMatchObject({ stageId: "sources" });
    const act = { kind: "retry", stageId: "sources", retryId: offer!.retryId } as const;
    expect(studioRetryNamesHold(act, run, "SH03", "still", inputs)).toBe(true);
    expect(studioRetryOffer(run, "SH03", "still", studioDigest("inputs a replan moved"))!.retryId).not.toBe(offer!.retryId);
    expect(studioRetryNamesHold(act, run, "SH03", "still", studioDigest("inputs a replan moved"))).toBe(false);
    expect(studioRetryOffer(run, "SH03", "still", null)).toBeNull();
    expect(studioRetryNamesHold(act, run, "SH03", "still", null)).toBe(false);
  });

  test("a Try again pressed while an agent's read is outstanding is refused with a try-later line and records nothing", async () => {
    const { world } = await stillsHeldWorld();
    const read = await leaveHeldCheck(world, "SH01", "agent");
    const rt = served(world);
    const retry = (await sourcesCards(world)).get("SH03")!.retry!;
    const error = await studioRetryHeldStep(rt, ADDRESS, { person: world.owner, stageId: "sources", shotId: "SH03", retryId: retry.retryId, priceDigest: retryPrice(retry) }).then(() => null, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(StudioStageCallRefused);
    expect((error as StudioStageCallRefused).code).toBe("not_ready");
    expect((error as StudioStageCallRefused).line).toContain("Try again once it has finished");
    // Nothing was recorded or kept: the read is another owner's, and the driver does not wait for it.
    expect(await world.db.get(studioActPaths.retry(ADDRESS, retry.retryId))).toBeNull();
    expect(await retriesKept(world)).toEqual([]);
    expect((await outstandingStudioActions(world.db, ADDRESS)).map((action) => action.id)).toEqual([read.id]);
  });

  test("a press whose delivery found something in the way after the check is refused too: a 200 means a try was spent or is waiting", async () => {
    const { world } = await stillsHeldWorld();
    const driver = served(world);
    // The check answers as it did before another owner's request appeared, so the driver is the one that finds it when the press is delivered.
    const rt: StudioRuntime = { ...driver, production: { afterAct: driver.production!.afterAct, blocker: async () => null } };
    const request = await leaveInterpretation(world);
    const retry = (await sourcesCards(world)).get("SH03")!.retry!;
    const press = () => studioRetryHeldStep(rt, ADDRESS, { person: world.owner, stageId: "sources", shotId: "SH03", retryId: retry.retryId, priceDigest: retryPrice(retry) });
    const error = await press().then(() => null, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(StudioStageCallRefused);
    expect((error as StudioStageCallRefused).code).toBe("not_ready");
    expect((error as StudioStageCallRefused).line).toContain("Nothing started");
    // The press was delivered and dropped: nothing is kept, no try was spent, and nothing was queued beside the other owner's request.
    expect(await retriesKept(world)).toEqual([]);
    expect(await world.db.get(studioActPaths.use(ADDRESS, { kind: "retry", stageId: "sources", retryId: retry.retryId }, "SH03", "still"))).toBeNull();
    expect((await outstandingStudioActions(world.db, ADDRESS)).map((action) => action.id)).toEqual([request.id]);
    // The request ends: the same press is heard and starts that shot's still.
    await world.db.transaction(async (tx) => { tx.set(hostedActionPath(ACCOUNT, request.id), { ...request, status: "succeeded", result: {} as Json }); });
    await press();
    const [open] = await outstandingStudioActions(world.db, ADDRESS);
    expect(await payloadOf(world.db, open!.id)).toMatchObject({ shotId: "SH03", artifact: "shot-still", authority: { kind: "retry", retryId: retry.retryId } });
  });

  test("a delivery that failed is kept for the sweep and its press is still answered: a failure is not a refusal", async () => {
    const { world } = await stillsHeldWorld();
    const driver = served(world);
    const rt: StudioRuntime = { ...driver, production: { afterAct: async () => { throw new Error("the store is away"); }, blocker: async () => null } };
    const retry = (await sourcesCards(world)).get("SH03")!.retry!;
    await studioRetryHeldStep(rt, ADDRESS, { person: world.owner, stageId: "sources", shotId: "SH03", retryId: retry.retryId, priceDigest: retryPrice(retry) });
    // The call and its journal entry stay, due again after a pause with the failure counted: the sweep delivers them.
    expect(await world.db.get(studioActPaths.retry(ADDRESS, retry.retryId))).not.toBeNull();
    expect((await retriesKept(world)).map((entry) => [entry.act, entry.failures])).toEqual([[{ kind: "retry", stageId: "sources", retryId: retry.retryId }, 1]]);
  });

  test("a press kept behind the production's own work in flight is answered, not refused: it has spent nothing yet and is heard when that work ends", async () => {
    const { world } = await stillsHeldWorld();
    const rt = served(world);
    const cards = await sourcesCards(world);
    const retryOf = (shotId: string) => cards.get(shotId)!.retry!.retryId;
    const press = (shotId: string) => studioRetryHeldStep(rt, ADDRESS, { person: world.owner, stageId: "sources", shotId, retryId: retryOf(shotId), priceDigest: retryPrice(cards.get(shotId)!.retry!) });
    // SH02's still is under way.
    await press("SH02");
    const [first] = await outstandingStudioActions(world.db, ADDRESS);
    expect(await payloadOf(world.db, first!.id)).toMatchObject({ shotId: "SH02", authority: { kind: "retry", retryId: retryOf("SH02") } });
    // SH03's press waits behind it: it is answered and kept, and no try is spent for it yet.
    await press("SH03");
    expect(await world.db.get(studioActPaths.use(ADDRESS, { kind: "retry", stageId: "sources", retryId: retryOf("SH03") }, "SH03", "still"))).toBeNull();
    const [kept] = await retriesKept(world);
    expect(kept!.act).toEqual({ kind: "retry", stageId: "sources", retryId: retryOf("SH03") });
    // SH02's work ends; the kept press is delivered and starts SH03's still.
    expect((await runAction(world.db, world.runtime, first!.id)).outcome.outcome).toBe("result");
    expect(await deliverStudioJournalAct({ ...rt, clock: () => clock() + 120_000 }, ADDRESS, { key: kept!.key, tokenId: kept!.tokenId }, null)).toBe("delivered");
    const generating = (await outstandingStudioActions(world.db, ADDRESS)).filter((action) => action.kind === STUDIO_GENERATE_ACTION_KIND);
    expect(await Promise.all(generating.map((action) => payloadOf(world.db, action.id)))).toMatchObject([{ shotId: "SH03", artifact: "shot-still", authority: { kind: "retry", retryId: retryOf("SH03") } }]);
  });

  test("a person's act that the driver skips for another owner's action says why and keeps nothing, and finished work has nothing to say", async () => {
    const { world } = await stillsHeldWorld();
    await leaveHeldCheck(world, "SH01", "agent");
    const rt = served(world);
    const stepped = await rt.production!.afterAct(rt, ADDRESS, { kind: "retry", stageId: "sources", retryId: `retry_${"0".repeat(32)}` });
    expect(stepped.enqueued).toEqual([]);
    expect(stepped.waiting).toBeUndefined();
    expect(stepped.held.map((item) => [item.unit, item.reason])).toEqual([["production", "not_started"]]);
    expect(stepped.held[0]!.detail).toContain("Try again once it has finished");
    expect(await rt.production!.afterAct(rt, ADDRESS, { kind: "work_finished" })).toEqual({ enqueued: [], opened: [], held: [] });
  });

  test("the blocker classifies the one list of outstanding actions it read: another owner's action that finished since is not held work", async () => {
    const { world } = await stillsHeldWorld();
    const request = await leaveInterpretation(world);
    // The request ends the moment the list is read, before anything else can look at the production again.
    let lists = 0;
    const db: StateDatabase = {
      transaction: (body) => world.db.transaction(body),
      get: (path) => world.db.get(path),
      listActions: async (accountKey, productionId) => {
        const listed = await world.db.listActions(accountKey, productionId);
        if (lists++ === 0) await world.db.transaction(async (tx) => { tx.set(hostedActionPath(ACCOUNT, request.id), { ...request, status: "succeeded", result: {} as Json }); });
        return listed;
      },
    };
    const blocker = await studioProductionBlocker({ ...world.rt, db }, ADDRESS);
    // It was another owner's action when the list was read: the person is told to try again once it has finished, never to Resume.
    expect(blocker).toMatchObject({ code: "busy" });
    expect(blocker!.line).not.toContain("Resume");
    // That was the only list the classification read.
    expect(lists).toBe(1);
  });
});

describe("a Try again is the authority for the one step its record names, and for no other", () => {
  const queueOf = (world: World, shotId: string, artifact: "shot-still" | "take", authority: StudioGenerationAuthority) =>
    enqueueStudioGeneration(world.db, ADDRESS, { shotId, artifact, authority }, { release: world.release, clock });

  const generating = async (world: World) =>
    Promise.all((await outstandingStudioActions(world.db, ADDRESS)).filter((action) => action.kind === STUDIO_GENERATE_ACTION_KIND).map((action) => payloadOf(world.db, action.id)));

  /** SH01's still made, SH02's and SH03's held, and SH04's not tried yet: the driver was not called again after SH03's hold. The cap is back. */
  async function untriedWorld() {
    const world = await ownedWorld();
    await acceptStage(world.db, "references");
    await setOperationCaps(world.db, { "shot-video": 8_000_000 }, 2);
    const first = await runCalls(world, { kind: "stage_call", stageId: "references", callId: "call_references" }, 4);
    await setOperationCaps(world.db, { "shot-still": 1_000_000, "shot-video": 8_000_000 }, 3);
    return { world, first };
  }

  test("the completion of a Try again goes on under it for the step it names only: the next shot that is due is made as the production's own work", async () => {
    const { world, first } = await untriedWorld();
    expect(first.ended).toEqual({ "shot-still:SH01": "result", "shot-still:SH02": "held", "shot-still:SH03": "held" });
    const rt = served(world);
    const retry = (await sourcesCards(world)).get("SH03")!.retry!;
    await studioRetryHeldStep(rt, ADDRESS, { person: world.owner, stageId: "sources", shotId: "SH03", retryId: retry.retryId, priceDigest: retryPrice(retry) });
    const [open] = await outstandingStudioActions(world.db, ADDRESS);
    expect(await payloadOf(world.db, open!.id)).toMatchObject({ shotId: "SH03", artifact: "shot-still", authority: { kind: "retry", retryId: retry.retryId } });
    expect((await runAction(world.db, world.runtime, open!.id)).outcome.outcome).toBe("result");
    // The completion goes on under the Try again. SH04 was never tried and is due: it is queued, but not under an id the person pressed for SH03.
    await afterStudioAct(rt, ADDRESS, { kind: "action_finished", actionId: open!.id });
    expect((await generating(world)).map((payload) => [payload.shotId, payload.artifact, payload.authority])).toEqual([["SH04", "shot-still", { kind: "work_finished" }]]);
    // The press spent nothing on SH04, and SH02, which is held under a hold of its own, was not started by it.
    expect(await world.db.get(studioActPaths.use(ADDRESS, { kind: "retry", stageId: "sources", retryId: retry.retryId }, "SH04", "still"))).toBeNull();
    expect(await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "shot-still/SH02/1" })).toBeNull();
  });

  test("a held shot beside it is made under its own Try again only: the first one's completion starts none of it", async () => {
    const { world } = await stillsHeldWorld();
    const rt = served(world);
    const cards = await sourcesCards(world);
    const retryOf = (shotId: string) => cards.get(shotId)!.retry!.retryId;
    const press = (shotId: string) => studioRetryHeldStep(rt, ADDRESS, { person: world.owner, stageId: "sources", shotId, retryId: retryOf(shotId), priceDigest: retryPrice(cards.get(shotId)!.retry!) });
    await press("SH03");
    const [first] = await outstandingStudioActions(world.db, ADDRESS);
    // SH04's press waits behind SH03's work and is kept.
    await press("SH04");
    const [kept] = await retriesKept(world);
    expect((await runAction(world.db, world.runtime, first!.id)).outcome.outcome).toBe("result");
    // SH03's completion goes on under SH03's Try again: SH04's step is held, and that Try again names another one.
    await afterStudioAct(rt, ADDRESS, { kind: "action_finished", actionId: first!.id });
    expect(await generating(world)).toEqual([]);
    expect(await world.db.get(studioActPaths.use(ADDRESS, { kind: "retry", stageId: "sources", retryId: retryOf("SH03") }, "SH04", "still"))).toBeNull();
    // SH04's own Try again is delivered: its step is queued under it.
    expect(await deliverStudioJournalAct({ ...rt, clock: () => clock() + 120_000 }, ADDRESS, { key: kept!.key, tokenId: kept!.tokenId }, null)).toBe("delivered");
    expect((await generating(world)).map((payload) => [payload.shotId, payload.authority])).toEqual([["SH04", { kind: "retry", stageId: "sources", retryId: retryOf("SH04") }]]);
  });

  test("the queue takes a Try again for the shot and the kind its record names and for no other step, held or not", async () => {
    const { world } = await untriedWorld();
    const retry = (await sourcesCards(world)).get("SH03")!.retry!;
    // Recorded and delivered on a runtime with no driver: it queues nothing.
    await studioRetryHeldStep(world.rt, ADDRESS, { person: world.owner, stageId: "sources", shotId: "SH03", retryId: retry.retryId, priceDigest: retryPrice(retry) });
    const act = { kind: "retry", stageId: "sources", retryId: retry.retryId } as const;
    const refusedFor = async (shotId: string, artifact: "shot-still" | "take") => {
      const error = await queueOf(world, shotId, artifact, act).then(() => null, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(StudioControllerRefused);
      return (error as StudioControllerRefused).message;
    };
    // SH04 was never tried: nothing about it is held, and the press was not made for it.
    expect(await refusedFor("SH04", "shot-still")).toContain("names another step");
    // SH03's take is another kind of step than the still the press was made for.
    expect(await refusedFor("SH03", "take")).toContain("names another step");
    // SH02 is held too, under a hold of its own.
    expect(await refusedFor("SH02", "shot-still")).toContain("names another step");
    expect(await outstandingStudioActions(world.db, ADDRESS)).toEqual([]);
    // The step it names is queued.
    const covered = await queueOf(world, "SH03", "shot-still", act);
    expect(await payloadOf(world.db, covered.actionId)).toMatchObject({ shotId: "SH03", artifact: "shot-still", authority: act });
  });

  test("admission holds an action that carries a Try again for another step, even when the queue did not write it", async () => {
    const { world } = await untriedWorld();
    const retry = (await sourcesCards(world)).get("SH03")!.retry!;
    await studioRetryHeldStep(world.rt, ADDRESS, { person: world.owner, stageId: "sources", shotId: "SH03", retryId: retry.retryId, priceDigest: retryPrice(retry) });
    const act = { kind: "retry", stageId: "sources", retryId: retry.retryId } as const;
    // SH04's still is queued as the production's own work, and the request it stored is then made to carry SH03's Try again.
    const queued = await queueOf(world, "SH04", "shot-still", { kind: "work_finished" });
    const stored = (await world.db.get<Action>(hostedActionPath(ACCOUNT, queued.actionId)))!;
    await world.db.transaction(async (tx) => { tx.set(hostedActionPath(ACCOUNT, stored.id), { ...stored, payload: { ...(stored.payload as Record<string, Json>), authority: act } }); });
    expect((await runAction(world.db, world.runtime, queued.actionId)).outcome.outcome).toBe("held");
    expect(await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "shot-still/SH04/1" })).toBeNull();
  });
});

describe("a production check that is still outstanding keeps the delivery that found it", () => {
  /** The check's claim is another invocation's: nothing in this process can run it, and the driver's own run is a stand-in that cannot either. */
  const idle: NonNullable<StudioProductionDeps["runGates"]> = async () => { };

  /**
   * SH01's still made and its generation finished; then a delivery under a driver that cannot run its checks writes the still's check,
   * and another invocation claims it and holds it. `finish` is that invocation ending: the check passes.
   */
  async function held() {
    const world = await ownedWorld();
    await acceptStage(world.db, "references");
    const actionId = (await driveStudioProduction(world, DEPS)).enqueued[0]!;
    await runAction(world.db, world.runtime, actionId);
    const stuck = served(world, { runGates: idle });
    // The call that writes the check cannot run it, and the call that follows finds it outstanding and decides nothing.
    expect(await stuck.production!.afterAct(stuck, ADDRESS, { kind: "work_finished" })).toMatchObject({ opened: ["gate:shot/SH01/still"], enqueued: [], waiting: true });
    const [gate] = await outstandingStudioActions(world.db, ADDRESS);
    expect(gate?.kind).toBe(STUDIO_GATE_ACTION_KIND);
    const production = await studioProduction(world.db, ADDRESS);
    const lease = await claimAction(world.db, gate!.id, production.revision);
    const finish = () => finishStudioGateAction(world.db, ADDRESS, { lease, expectedRevision: production.revision, outcome: { result: "pass", evidenceId: gate!.id, instrumentAvailable: true, detail: "stood in" } }, OPTIONS);
    return { world, actionId, stuck, finish };
  }

  test("the finished work's delivery fails instead of reporting delivered, then goes on once the check is done", async () => {
    const { world, actionId, stuck, finish } = await held();
    await expect(afterStudioAct(stuck, ADDRESS, { kind: "action_finished", actionId })).rejects.toBeInstanceOf(StudioProductionWaiting);
    await finish();
    expect(await afterStudioAct(served(world), ADDRESS, { kind: "action_finished", actionId })).toBe("delivered");
    const [next] = await outstandingStudioActions(world.db, ADDRESS);
    expect(await payloadOf(world.db, next!.id)).toMatchObject({ shotId: "SH02", artifact: "shot-still" });
  });

  test("the journal keeps a person's act behind the check until it can be delivered", async () => {
    const { world, stuck, finish } = await held();
    const token = await world.db.transaction(async (tx) => {
      const journal = await prepareStudioActJournal(tx, ADDRESS, clock(), null);
      // A retry has no agent step, so only the driver's step stands between the act and its delivery.
      const appended = journal.append({ kind: "retry", stageId: "sources", retryId: `retry_${"0".repeat(32)}` });
      journal.write();
      return appended;
    });
    expect(await deliverStudioJournalAct(stuck, ADDRESS, token, null)).toBe("waiting");
    expect(await retriesKept(world)).toHaveLength(1);
    await finish();
    // The kept act is due again after its pause.
    expect(await deliverStudioJournalAct({ ...served(world), clock: () => clock() + 120_000 }, ADDRESS, token, null)).toBe("delivered");
    expect(await retriesKept(world)).toEqual([]);
  });

  test("the sweep keeps the finished work's obligation until the check is done, and delivers it then", async () => {
    const { world, actionId, stuck, finish } = await held();
    await armStudioActionAfterWork({ db: world.db, clock, leaseMs: LEASE_MS, maxClockSkewMs: SKEW_MS }, ADDRESS, actionId, clock() + 60_000, async () => { });
    // The obligation is armed due after the action's lease, so the sweep's clock starts past it. A kept obligation is due again after a pause, not at once.
    let now = clock() + 2 * LEASE_MS;
    const sweep = (rt: StudioRuntime) => sweepStudioWork({ ...sweepRuntime(world, rt), clock: () => now }, { budgetMs: 45_000 });
    await sweep(stuck);
    expect(Object.keys((await readStudioAfterWork(world.db, ADDRESS))?.obligations ?? {})).toEqual([actionId]);
    expect((await readStudioAfterWork(world.db, ADDRESS))?.obligations[actionId]?.dueAtMs).toBe(now + STUDIO_WAITING_RETRY_MS);
    await finish();
    now += STUDIO_WAITING_RETRY_MS;
    await sweep(served(world));
    expect(Object.keys((await readStudioAfterWork(world.db, ADDRESS))?.obligations ?? {})).not.toContain(actionId);
    const [next] = await outstandingStudioActions(world.db, ADDRESS);
    expect(await payloadOf(world.db, next!.id)).toMatchObject({ shotId: "SH02", artifact: "shot-still" });
  });

  test("an agent's read is not the driver's check: the delivery completes, and the act is not kept for it", async () => {
    const { world, actionId, stuck } = await held();
    // The outstanding action is an agent's read waiting for an assistant to connect, not a check this driver wrote.
    const [gate] = await outstandingStudioActions(world.db, ADDRESS);
    await world.db.transaction(async (tx) => {
      const path = hostedActionPath(ADDRESS.accountId, gate!.id);
      const current = await tx.get<Action>(path);
      tx.set(path, { ...current!, payload: { ...(current!.payload as Record<string, Json>), authority: "agent" } });
    });
    expect(await afterStudioAct(stuck, ADDRESS, { kind: "action_finished", actionId })).toBe("delivered");
    const token = await world.db.transaction(async (tx) => {
      const journal = await prepareStudioActJournal(tx, ADDRESS, clock(), null);
      const appended = journal.append({ kind: "retry", stageId: "sources", retryId: `retry_${"0".repeat(32)}` });
      journal.write();
      return appended;
    });
    expect(await deliverStudioJournalAct(stuck, ADDRESS, token, null)).toBe("delivered");
    expect(await retriesKept(world)).toEqual([]);
  });

  test("a check a Resume left held, which its release does not name, is not waited for or polled: the delivery completes", async () => {
    const { world } = await held();
    const [gate] = await outstandingStudioActions(world.db, ADDRESS);
    // The owner's Resume names nothing: the check, written before the hold, is held for a later Resume, and the loop will not claim it.
    const holdId = await releaseHold(world);
    let polled = 0;
    const rt = served(world, { runGates: async () => { polled += 1; } });
    expect(await rt.production!.afterAct(rt, ADDRESS, { kind: "work_finished" })).toEqual({ enqueued: [], opened: [], held: [] });
    expect(polled).toBe(0);
    // The act the journal delivers is delivered, and not kept for a check nothing will run.
    const token = await world.db.transaction(async (tx) => {
      const journal = await prepareStudioActJournal(tx, ADDRESS, clock(), holdId);
      const appended = journal.append({ kind: "retry", stageId: "sources", retryId: `retry_${"0".repeat(32)}` });
      journal.write();
      return appended;
    });
    expect(await deliverStudioJournalAct(rt, ADDRESS, token, holdId)).toBe("delivered");
    expect(await retriesKept(world)).toEqual([]);
    expect(polled).toBe(0);
    expect(await outstandingStudioActions(world.db, ADDRESS)).toEqual([gate!]);
  });

  test("the same check named by the release is the driver's again: it is run, and the delivery waits for it", async () => {
    const { world } = await held();
    const [gate] = await outstandingStudioActions(world.db, ADDRESS);
    await releaseHold(world, [{ actionId: gate!.id, fingerprint: gate!.fingerprint }]);
    let polled = 0;
    const rt = served(world, { runGates: async () => { polled += 1; } });
    expect(await rt.production!.afterAct(rt, ADDRESS, { kind: "work_finished" })).toMatchObject({ enqueued: [], waiting: true });
    // Run once at the start of the call, and once more when the first run left it outstanding.
    expect(polled).toBeGreaterThan(0);
  });

  test("generation a Resume left held is not waited for by a person's act either: the sweep will not run it, and the call says why", async () => {
    const world = await ownedWorld();
    await acceptStage(world.db, "references");
    // The driver queued SH01's still before the hold and nothing ran it.
    const queued = (await driveStudioProduction(world, DEPS)).enqueued[0]!;
    await releaseHold(world);
    const rt = served(world, DEPS);
    // Held for a later Resume, the work is not waited for, so the act is not kept for it: the call ends and names what blocks it.
    const stepped = await rt.production!.afterAct(rt, ADDRESS, { kind: "retry", stageId: "sources", retryId: `retry_${"0".repeat(32)}` });
    expect(stepped.enqueued).toEqual([]);
    expect(stepped.waiting).toBeUndefined();
    expect(stepped.held.map((item) => [item.unit, item.reason])).toEqual([["production", "not_started"]]);
    expect(stepped.held[0]!.detail).toContain("Resume");
    expect((await outstandingStudioActions(world.db, ADDRESS)).map((action) => action.id)).toEqual([queued]);
    // Finished work carries no person's act: it ends the same way and has nothing to say.
    expect(await rt.production!.afterAct(rt, ADDRESS, { kind: "work_finished" })).toEqual({ enqueued: [], opened: [], held: [] });
  });

  test("a kept act is due again after a pause with its failures as they were, and the sweep goes on past it to the next entry", async () => {
    const { world, stuck } = await held();
    await world.db.transaction(async (tx) => {
      const journal = await prepareStudioActJournal(tx, ADDRESS, clock(), null);
      for (const n of [0, 1]) journal.append({ kind: "retry", stageId: "sources", retryId: `retry_${String(n).repeat(32)}` });
      journal.write();
    });
    await sweepStudioWork({ ...sweepRuntime(world, stuck), deliverJournalAct: (address, token, epoch) => deliverStudioJournalAct(stuck, address, token, epoch) }, { budgetMs: 45_000 });
    // Both were tried in the one pass: the first being kept did not stop the sweep.
    expect((await retriesKept(world)).map((entry) => [entry.dueAtMs > clock(), entry.failures])).toEqual([[true, 0], [true, 0]]);
  });
});

/** The retry acts the journal holds. The world's own earlier decisions stay in it, delivered, so the journal is never empty here. */
async function retriesKept(world: World) {
  return Object.values((await readStudioActJournal(world.db, ADDRESS))?.entries ?? {}).filter((entry) => entry.act.kind === "retry");
}

/** The work runtime a process builds: the sweep delivers each finished action's after-work through the studio's own after-act. */
function sweepRuntime(world: World, rt: StudioRuntime): StudioWorkRuntime {
  return {
    db: world.db, clock, maxClockSkewMs: SKEW_MS, workerId: "sweeper", leaseMs: LEASE_MS, releaseKey: "l-prod-release",
    stepMedia: async () => "nothing", stepGeneration: async () => "nothing",
    afterWork: (address, actionId, expectedEpoch, scope) => afterStudioAct(rt, address, { kind: "action_finished", actionId }, expectedEpoch, scope),
    reconcileUnknown: async () => "not_applicable", settle: async () => 0,
    accountsPage: async () => [], productions: async () => [ADDRESS.productionId], log: () => { },
  };
}

describe("the person's Try again on a held step", () => {
  test("it is refused unless it names this shot's current hold on Sources or Takes, and the owner makes it; a refusal records nothing", async () => {
    const { world } = await stillsHeldWorld();
    const rt = served(world);
    const cards = await sourcesCards(world);
    const r2 = cards.get("SH02")!.retry!.retryId;
    const press = (shotId: string, retryId: string, stageId: "sources" | "takes" | "storyboard" = "sources", who = world.owner) =>
      refusal(() => studioRetryHeldStep(rt, ADDRESS, { person: who, stageId, shotId, retryId }));
    // Another shot's hold, a shot that is not held, the wrong stage for the step, and a person who does not own the production.
    expect(await press("SH02", cards.get("SH03")!.retry!.retryId)).toBe("view_changed");
    expect(await press("SH01", r2)).toBe("not_open");
    expect(await press("SH02", r2, "takes")).toBe("not_open");
    expect(await press("SH02", r2, "storyboard")).toBe("invalid_body");
    expect(await press("SH02", r2, "sources", person(`${ACCOUNT}-other`))).toBe("not_found");
    expect(await world.db.get(studioActPaths.retry(ADDRESS, r2))).toBeNull();
    expect(await retriesKept(world)).toEqual([]);
    expect(await outstandingStudioActions(world.db, ADDRESS)).toEqual([]);
  });

  test("the same hold is one retry however often it is pressed: the second press records nothing again and waits for the work in flight", async () => {
    const { world } = await stillsHeldWorld();
    const rt = served(world);
    const card = (await sourcesCards(world)).get("SH02")!.retry!;
    const r2 = card.retryId;
    const press = () => studioRetryHeldStep(rt, ADDRESS, { person: world.owner, stageId: "sources", shotId: "SH02", retryId: r2, priceDigest: retryPrice(card) });
    await press();
    const [open] = await outstandingStudioActions(world.db, ADDRESS);
    expect(await payloadOf(world.db, open!.id)).toMatchObject({ shotId: "SH02", authority: { kind: "retry", retryId: r2 } });
    expect(await retriesKept(world)).toEqual([]);
    // The step is under way: the person's second press is kept, not lost, and starts nothing a second time.
    await press();
    expect(await outstandingStudioActions(world.db, ADDRESS)).toHaveLength(1);
    const entries = await retriesKept(world);
    expect(entries.map((entry) => entry.act)).toEqual([{ kind: "retry", stageId: "sources", retryId: r2 }]);
    // The work finishes; the kept press is delivered and finds the step made.
    expect((await runAction(world.db, world.runtime, open!.id)).outcome.outcome).toBe("result");
    expect(await deliverStudioJournalAct({ ...rt, clock: () => clock() + 120_000 }, ADDRESS, { key: entries[0]!.key, tokenId: entries[0]!.tokenId }, null)).toBe("delivered");
    expect(await retriesKept(world)).toEqual([]);
    expect(await outstandingStudioActions(world.db, ADDRESS)).toEqual([]);
    // The step is not held now.
    expect(await refusal(() => press())).toBe("not_open");
  });

  test("a try that ended held again is a new hold with a new retry; the old one is used, and restoring the cap starts nothing", async () => {
    const { world } = await stillsHeldWorld({ restore: false });
    // Spend-authority spec C1: different retry budgets must not have the same act timestamp.
    let retryTime = clock();
    const rt = { ...served(world), clock: () => ++retryTime };
    // Spec C5: the press requires the finite price visible before the cap changes again.
    await setOperationCaps(world.db, { "shot-still": 1_000_000, "shot-video": 8_000_000 }, 3);
    const first = (await sourcesCards(world)).get("SH03")!.retry!;
    const press = (retry: typeof first) => studioRetryHeldStep(rt, ADDRESS, { person: world.owner, stageId: "sources", shotId: "SH03", retryId: retry.retryId, priceDigest: retryPrice(retry) });
    await press(first);
    const [open] = await outstandingStudioActions(world.db, ADDRESS);
    await setOperationCaps(world.db, { "shot-video": 8_000_000 }, 4);
    expect((await runAction(world.db, world.runtime, open!.id)).outcome.outcome).toBe("held");
    await afterStudioAct(rt, ADDRESS, { kind: "action_finished", actionId: open!.id });
    expect(await outstandingStudioActions(world.db, ADDRESS)).toEqual([]);
    const unpriced = (await sourcesCards(world)).get("SH03")!.retry!;
    expect(unpriced.retryId).not.toBe(first.retryId);
    expect(unpriced.price.kind).toBe("held");
    expect(await refusal(() => press(first))).toBe("view_changed");
    await setOperationCaps(world.db, { "shot-still": 1_000_000, "shot-video": 8_000_000 }, 5);
    expect(await outstandingStudioActions(world.db, ADDRESS)).toEqual([]);
    const again = (await sourcesCards(world)).get("SH03")!.retry!;
    expect(again.retryId).toBe(unpriced.retryId);
    await press(again);
    const [retried] = await outstandingStudioActions(world.db, ADDRESS);
    expect(await payloadOf(world.db, retried!.id)).toMatchObject({ shotId: "SH03", authority: { kind: "retry", retryId: again.retryId } });
    expect((await runAction(world.db, world.runtime, retried!.id)).outcome).toMatchObject({ outcome: "result" });
  });

  test("a Try again pressed while work a Resume left held blocks the production is refused with the reason and records nothing, and is heard once that work is cleared", async () => {
    // The cap is back, so a press that was heard would start the still.
    const { world } = await stillsHeldWorld();
    const left = await leaveHeldCheck(world);
    // The owner's Resume names nothing, so the check, made before it, is held for a later Resume and nothing will run it.
    await releaseHold(world);
    const rt = served(world);
    const retry = (await sourcesCards(world)).get("SH03")!.retry!;
    const press = () => studioRetryHeldStep(rt, ADDRESS, { person: world.owner, stageId: "sources", shotId: "SH03", retryId: retry.retryId, priceDigest: retryPrice(retry) });
    const refused = await press().then(() => null, (caught: unknown) => caught);
    expect(refused).toBeInstanceOf(StudioStageCallRefused);
    expect((refused as StudioStageCallRefused).code).toBe("not_ready");
    expect((refused as StudioStageCallRefused).line).toContain("Resume");
    // Nothing was recorded or queued: a press kept for a Resume would be dropped by it, and the person is told instead.
    expect(await world.db.get(studioActPaths.retry(ADDRESS, retry.retryId))).toBeNull();
    expect(await retriesKept(world)).toEqual([]);
    expect((await outstandingStudioActions(world.db, ADDRESS)).map((action) => action.id)).toEqual([left.id]);
    // The work is cleared: the same press is heard and starts that shot's still.
    await world.db.transaction(async (tx) => { tx.set(hostedActionPath(ACCOUNT, left.id), { ...left, status: "succeeded", result: {} as Json }); });
    await press();
    const [open] = await outstandingStudioActions(world.db, ADDRESS);
    expect(await payloadOf(world.db, open!.id)).toMatchObject({ shotId: "SH03", artifact: "shot-still", authority: { kind: "retry", stageId: "sources", retryId: retry.retryId } });
  });
});
