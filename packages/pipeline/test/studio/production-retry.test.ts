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
 */
import { randomUUID } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { hostedActionPath, type Action, type Json } from "../../src/hosted/production-state.ts";
import { prepareStudioActJournal, readStudioActJournal } from "../../src/hosted/studio/act-journal-store.ts";
import { deliverStudioJournalAct } from "../../src/hosted/studio/act-journal.ts";
import { afterStudioAct } from "../../src/hosted/studio/after-act.ts";
import { studioDigest, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { outstandingStudioActions, studioProduction } from "../../src/hosted/studio/controller-core.ts";
import { finishStudioGateAction } from "../../src/hosted/studio/controller.ts";
import { StudioProductionWaiting, STUDIO_WAITING_RETRY_MS } from "../../src/hosted/studio/held-gates.ts";
import { STUDIO_GATE_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import { studioActPaths } from "../../src/hosted/studio/production-authority.ts";
import type { StudioProductionAct } from "../../src/hosted/studio/production-ports.ts";
import { studioRetryHeldStep } from "../../src/hosted/studio/production-retry.ts";
import type { StudioProductionDeps } from "../../src/hosted/studio/production-work.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeActPath, studioResumeHoldPath, type StudioResumeGate } from "../../src/hosted/studio/resume-hold.ts";
import { loadStudioReviewState } from "../../src/hosted/studio/review.ts";
import { StudioStageCallRefused } from "../../src/hosted/studio/stage-calls.ts";
import { armStudioActionAfterWork, readStudioAfterWork, sweepStudioWork, type StudioWorkRuntime } from "../../src/hosted/studio/work-index.ts";
import { ACCOUNT, ADDRESS, LEASE_MS, OPTIONS, SKEW_MS, claimAction, clock, person } from "./fixtures/produce-flow.ts";
import {
  DEPS, acceptStage, driveStudioProduction, ownedWorld, payloadOf, runAction, sendBackStage, served, setOperationCaps, sourcesCards, stillsHeldWorld, takesHeldWorld, type World,
} from "./fixtures/l-prod-world.ts";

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
    await studioRetryHeldStep(rt, ADDRESS, { person: world.owner, stageId: "takes", shotId: "SH03", retryId: retry.retryId });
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
    await studioRetryHeldStep(rt, ADDRESS, { person: world.owner, stageId: "takes", shotId: "SH02", retryId: retry.retryId });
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
    // The person presses Try again on SH02's new hold while SH03 is in flight: the press is kept behind it.
    const retry = (await sourcesCards(world)).get("SH02")!.retry!;
    await studioRetryHeldStep(rt, ADDRESS, { person: world.owner, stageId: "takes", shotId: "SH02", retryId: retry.retryId });
    const [kept] = await retriesKept(world);
    expect(await outstandingStudioActions(world.db, ADDRESS)).toHaveLength(1);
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
    const holdId = await resumed(world);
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
    await resumed(world, [{ actionId: gate!.id, fingerprint: gate!.fingerprint }]);
    let polled = 0;
    const rt = served(world, { runGates: async () => { polled += 1; } });
    expect(await rt.production!.afterAct(rt, ADDRESS, { kind: "work_finished" })).toMatchObject({ enqueued: [], waiting: true });
    // Run once at the start of the call, and once more when the first run left it outstanding.
    expect(polled).toBeGreaterThan(0);
  });

  test("generation a Resume left held is not waited for by a person's act either: the sweep will not run it", async () => {
    const world = await ownedWorld();
    await acceptStage(world.db, "references");
    // The driver queued SH01's still before the hold and nothing ran it.
    const queued = (await driveStudioProduction(world, DEPS)).enqueued[0]!;
    await resumed(world);
    const rt = served(world, DEPS);
    expect(await rt.production!.afterAct(rt, ADDRESS, { kind: "retry", stageId: "sources", retryId: `retry_${"0".repeat(32)}` })).toEqual({ enqueued: [], opened: [], held: [] });
    expect((await outstandingStudioActions(world.db, ADDRESS)).map((action) => action.id)).toEqual([queued]);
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

/** A hold the owner released with a Resume that names only `named`: the production is active under it, and an action made before it is held for a later Resume. */
async function resumed(world: World, named: readonly StudioResumeGate[] = []): Promise<string> {
  const holdId = randomUUID(), previewDigest = studioDigest(`release ${holdId}`), at = new Date(clock()).toISOString();
  const by = { kind: "person" as const, accountId: ADDRESS.accountId };
  await world.db.transaction(async (tx) => {
    tx.set(studioResumeHoldPath(ADDRESS), {
      format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: at, archivedBy: by, source: { kind: "archive_act", id: `archive-${holdId}` },
      state: "released", wake: "done", release: { previewDigest, at, by },
    });
    tx.create(studioResumeActPath(ADDRESS, holdId), {
      format: "studio-resume-act-v2", act: "resume", holdId, previewDigest, at, by, approvedHeadroomMicros: 0,
      journal: [], afterWork: [], rendererWaits: [], agentWork: [], instrumentGates: named,
    });
  });
  return holdId;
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
    const r2 = (await sourcesCards(world)).get("SH02")!.retry!.retryId;
    const press = () => studioRetryHeldStep(rt, ADDRESS, { person: world.owner, stageId: "sources", shotId: "SH02", retryId: r2 });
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
    const rt = served(world);
    const idOf = async (shotId: string) => (await sourcesCards(world)).get(shotId)!.retry!.retryId;
    const press = (shotId: string, retryId: string) => studioRetryHeldStep(rt, ADDRESS, { person: world.owner, stageId: "sources", shotId, retryId });
    const first = await idOf("SH03");
    // The cap is still missing: the person's try is held again, and nothing tries again by itself.
    await press("SH03", first);
    const [open] = await outstandingStudioActions(world.db, ADDRESS);
    expect((await runAction(world.db, world.runtime, open!.id)).outcome.outcome).toBe("held");
    await afterStudioAct(rt, ADDRESS, { kind: "action_finished", actionId: open!.id });
    expect(await outstandingStudioActions(world.db, ADDRESS)).toEqual([]);
    const again = await idOf("SH03");
    expect(again).not.toBe(first);
    expect(await refusal(() => press("SH03", first))).toBe("view_changed");
    // The cap is back. The new hold's Try again starts the still.
    await setOperationCaps(world.db, { "shot-still": 1_000_000, "shot-video": 8_000_000 }, 3);
    await press("SH03", again);
    const [retried] = await outstandingStudioActions(world.db, ADDRESS);
    expect(await payloadOf(world.db, retried!.id)).toMatchObject({ shotId: "SH03", authority: { kind: "retry", retryId: again } });
    expect((await runAction(world.db, world.runtime, retried!.id)).outcome.outcome).toBe("result");
  });
});
