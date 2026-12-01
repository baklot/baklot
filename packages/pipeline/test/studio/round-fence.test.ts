import { expect, test } from "bun:test";
import type { StateDatabase } from "../../src/hosted/production-state.ts";
import { readStudioProductionView } from "../../src/hosted/studio/controller.ts";
import { studioReviewHeadPath } from "../../src/hosted/studio/contract.ts";
import { loadStudioReviewState } from "../../src/hosted/studio/review.ts";
import { advanceStudioProduction } from "../../src/hosted/studio/production-work.ts";
import { F3_SHOT_IDS } from "./fixtures/produce-production.ts";
import { ADDRESS, APPROVER, decide, latestVersion, person, runtimeOf, seedWorld, RoutedTransport, ACCOUNT } from "./fixtures/produce-flow.ts";
import { DEPS, WORK, acceptStage, acceptedWorld, failTechnical, makeNext, passIntentGates, payloadOf, spend, stillRounds, studioRuntime, takesMade, variedStills, type World } from "./fixtures/l-prod-world.ts";

/**
 * Two callers decide from one readiness read. The first opens the round; the second reaches the opener with a list that is now
 * stale. `holdAtOpener` stops a runtime at the first read the opener makes (the work fence), which comes after the step has read
 * the production and decided, and before the opener loads the fences it commits against.
 */
function holdAtOpener(world: World) {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let armed = true;
  const db: StateDatabase = {
    get: async (path) => {
      if (armed && (new Error().stack ?? "").includes("openStudioRound")) {
        armed = false;
        reached.resolve();
        await release.promise;
      }
      return world.db.get(path);
    },
    listActions: (...args) => world.db.listActions(...args),
    transaction: (body) => world.db.transaction(body),
  };
  return { rt: { ...world.rt, db }, reached: reached.promise, proceed: () => release.resolve() };
}

/** Every still made, the checks run, and the next call the one that opens the round. */
async function readyToOpen(): Promise<World> {
  const world = await acceptedWorld();
  await acceptStage(world.db, "references");
  for (let turn = 0; turn < F3_SHOT_IDS.length; turn += 1) await makeNext(world);
  const first = await advanceStudioProduction(world.rt, ADDRESS, WORK, DEPS);
  expect(first.opened).toEqual(["gate:shot/SH04/still"]);
  return world;
}

const versionCount = async (world: World): Promise<number> => (await loadStudioReviewState(world.db, ADDRESS)).versions.length;

test("a stale opener opens no second version, records no hold, and the next pass decides from a fresh read", async () => {
  const world = await readyToOpen();
  const before = await versionCount(world);
  const stale = holdAtOpener(world);
  const late = advanceStudioProduction(stale.rt, ADDRESS, WORK, DEPS);
  await stale.reached;
  const first = await advanceStudioProduction(world.rt, ADDRESS, WORK, DEPS);
  expect(first.opened).toContain(`still:${F3_SHOT_IDS.join(",")}`);
  stale.proceed();
  const outcome = await late.then((result) => result, (error: unknown) => error);
  // One version for the one readiness read that was current, however the stale pass ended.
  expect(await versionCount(world)).toBe(before + 1);
  expect(stillRounds(await readStudioProductionView(world.db, ADDRESS, world.release))).toHaveLength(1);
  // The stale pass did nothing: nothing opened, nothing held. It is decided again from a fresh read on the next pass.
  expect(outcome).toEqual({ enqueued: [], opened: [], held: [] });
  const next = await advanceStudioProduction(world.rt, ADDRESS, WORK, DEPS);
  expect(next.opened.some((item) => item.startsWith("still:"))).toBe(false);
  expect(await versionCount(world)).toBe(before + 1);
});

test("a stale opener refuses when the round was decided in between, and the next pass remakes the sent-back shot", async () => {
  const world = await readyToOpen();
  const before = await versionCount(world);
  const stale = holdAtOpener(world);
  const late = advanceStudioProduction(stale.rt, ADDRESS, WORK, DEPS);
  await stale.reached;
  await advanceStudioProduction(world.rt, ADDRESS, WORK, DEPS);
  await decide(world.db, world.release, APPROVER, await latestVersion(world.db), {
    vector: F3_SHOT_IDS.map((shotId) => shotId === "SH03" ? { shotId, decision: "reject" as const, reason: "The light is wrong." } : { shotId, decision: "approve" as const }),
  });
  stale.proceed();
  const outcome = await late.then((result) => result, (error: unknown) => error);
  // The decided round is not replaced by a round of every shot.
  expect(await versionCount(world)).toBe(before + 1);
  expect(stillRounds(await readStudioProductionView(world.db, ADDRESS, world.release))).toHaveLength(1);
  expect(outcome).toEqual({ enqueued: [], opened: [], held: [] });
  const made: string[] = [];
  for (let turn = 0; turn < 4; turn += 1) {
    const next = await advanceStudioProduction(world.rt, ADDRESS, WORK, DEPS);
    for (const id of next.enqueued) made.push((await payloadOf(world.db, id)).shotId);
  }
  expect(made).toContain("SH03");
});

test("a competing opening that lands between the opener's two source reads ends the pass as stale, never as a failure", async () => {
  const world = await readyToOpen();
  const before = await versionCount(world);
  const head = studioReviewHeadPath(ADDRESS.accountId, ADDRESS.productionId);
  let armed = false;
  let reads = 0;
  const db: StateDatabase = {
    get: async (path) => {
      // Armed when the opener makes its first read. The loader then reads the production's review sequence before it projects the
      // view and again after: the second of those is the one a competing opening is committed under.
      if (!armed && (new Error().stack ?? "").includes("openStudioRound")) armed = true;
      if (armed && path === head) {
        reads += 1;
        if (reads === 2) await advanceStudioProduction(world.rt, ADDRESS, WORK, DEPS);
      }
      return world.db.get(path);
    },
    listActions: (...args) => world.db.listActions(...args),
    transaction: (body) => world.db.transaction(body),
  };
  const outcome = await advanceStudioProduction({ ...world.rt, db }, ADDRESS, WORK, DEPS).then((result) => result, (error: unknown) => error);
  expect(reads).toBeGreaterThanOrEqual(2);
  // The competing pass opened the one round; the stale pass opened nothing, held nothing and threw nothing.
  expect(await versionCount(world)).toBe(before + 1);
  expect(outcome).toEqual({ enqueued: [], opened: [], held: [] });
});

/**
 * The prerequisite read of a round step loads the production's bindings: a read of the review head, the projection, and a second
 * read of it. A competing review write committed between those two reads is as stale as one inside the opener, and ends the pass
 * the same way: nothing opened, nothing held, nothing thrown. The hook arms at the first read made from `inputsAccepted` that
 * carries its name in the stack, which is the placement read between the two fences, so the first head read after it is the
 * second fence: the competing write lands just before it.
 */
function competingBetweenSourceReads(world: World, compete: () => Promise<void> = async () => { await advanceStudioProduction(world.rt, ADDRESS, WORK, DEPS); }) {
  const head = studioReviewHeadPath(ADDRESS.accountId, ADDRESS.productionId);
  const seen = { reads: 0 };
  let armed = false;
  const db: StateDatabase = {
    get: async (path) => {
      if (!armed && (new Error().stack ?? "").includes("inputsAccepted")) armed = true;
      if (armed && path === head) {
        seen.reads += 1;
        if (seen.reads === 1) await compete();
      }
      return world.db.get(path);
    },
    listActions: (...args) => world.db.listActions(...args),
    transaction: (body) => world.db.transaction(body),
  };
  return { rt: { ...world.rt, db }, seen };
}

test("a competing opening between the prerequisite's two source reads ends the still step as stale, never as a failure", async () => {
  const world = await readyToOpen();
  const before = await versionCount(world);
  const stale = competingBetweenSourceReads(world);
  const outcome = await advanceStudioProduction(stale.rt, ADDRESS, WORK, DEPS).then((result) => result, (error: unknown) => error);
  expect(stale.seen.reads).toBeGreaterThanOrEqual(1);
  expect(await versionCount(world)).toBe(before + 1);
  expect(outcome).toEqual({ enqueued: [], opened: [], held: [] });
});

test("a competing opening between the prerequisite's two source reads ends the take step as stale, never as a failure", async () => {
  const { db, release } = await seedWorld({ reviewRoute: "human", ownerAccountId: ACCOUNT });
  await passIntentGates(db, release, person(ACCOUNT));
  await db.transaction(async (tx) => { tx.create(`studioAccounts/${ACCOUNT}`, { format: "studio-account-v1", email: "owner@example.test" }); });
  const world: World = { db, release, rt: studioRuntime(db, release), runtime: runtimeOf(release, spend, new RoutedTransport(spend, variedStills())) };
  await takesMade(world, { runGates: failTechnical("SH02", 1) });
  await acceptStage(db, "takes", release);
  const head = studioReviewHeadPath(ADDRESS.accountId, ADDRESS.productionId);
  // A review write between the two reads: the head's sequence moves, as an opening or a decision moves it. (Opening a round of takes needs the takes reel, which this fixture does not render.)
  const bump = () => world.db.transaction(async (tx) => {
    const current = await tx.get<{ readonly sequence: number }>(head);
    if (current === null) throw new Error("the fixture has a review head");
    tx.set(head, { ...current, sequence: current.sequence + 1 });
  });
  const stale = competingBetweenSourceReads(world, bump);
  const outcome = await advanceStudioProduction(stale.rt, ADDRESS, WORK, DEPS).then((result) => result, (error: unknown) => error);
  expect(stale.seen.reads).toBeGreaterThanOrEqual(1);
  // The pass ended as stale: nothing opened, nothing held, nothing thrown.
  expect(outcome).not.toBeInstanceOf(Error);
  expect(outcome).toEqual({ enqueued: [], opened: [], held: [] });
});
