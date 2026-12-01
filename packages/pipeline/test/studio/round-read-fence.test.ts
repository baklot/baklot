import { afterAll, expect, mock, test } from "bun:test";
import { loadStudioReviewState } from "../../src/hosted/studio/review.ts";
import * as roundsModule from "../../src/hosted/studio/rounds.ts";
import { F3_SHOT_IDS } from "./fixtures/produce-production.ts";
import { ACCOUNT, ADDRESS, RoutedTransport, person, runtimeOf, seedWorld } from "./fixtures/produce-flow.ts";
import { DEPS, WORK, acceptStage, acceptedWorld, failTechnical, makeNext, passIntentGates, spend, studioRuntime, takesMade, variedStills, type World } from "./fixtures/l-prod-world.ts";

/**
 * A step that opens a round names the readiness read it decided from (`from`), so an opener that finds the production's reviews
 * moved since is refused (`view_changed`) instead of opening a second version. This pins what each step hands the opener, for the
 * still step and for the take step alike: the opener itself cannot be reached for takes without a rendered takes reel, so its
 * answer is a stale refusal the test supplies, and the step ends as the stale pass it is.
 */
const ROUNDS = "../../src/hosted/studio/rounds.ts";
type Open = typeof roundsModule.openStudioRound;
/** The real exports, copied before the module is mocked: the namespace's own bindings follow the mock. */
const real = { ...roundsModule };
const opened: { readonly stage: string; readonly from: unknown }[] = [];
const watch = { on: false };
mock.module(ROUNDS, () => ({
  ...real,
  openStudioRound: async (rt: Parameters<Open>[0], address: Parameters<Open>[1], round: Parameters<Open>[2], options: Parameters<Open>[3] = {}) => {
    // The world is built through the real opener; only the step under test is watched.
    if (!watch.on) return real.openStudioRound(rt, address, round, options);
    opened.push({ stage: round.humanStage, from: options.from });
    throw new real.StudioRoundRefused("view_changed", "The review changed while it was being opened.");
  },
}));
afterAll(() => { watch.on = false; mock.module(ROUNDS, () => real); });

const { advanceStudioProduction } = await import("../../src/hosted/studio/production-work.ts");

const readNow = async (world: World) => roundsModule.roundReadOf(await loadStudioReviewState(world.db, ADDRESS));

test("the still step hands its opener the readiness read it decided from", async () => {
  watch.on = false;
  const world = await acceptedWorld();
  await acceptStage(world.db, "references");
  for (let turn = 0; turn < F3_SHOT_IDS.length; turn += 1) await makeNext(world);
  await advanceStudioProduction(world.rt, ADDRESS, WORK, DEPS);
  opened.length = 0;
  watch.on = true;
  const outcome = await advanceStudioProduction(world.rt, ADDRESS, WORK, DEPS);
  watch.on = false;
  expect(opened).toEqual([{ stage: "still", from: await readNow(world) }]);
  expect(opened[0]!.from).toEqual({ reviewSequence: expect.anything() });
  // The opener's stale answer ends the pass with nothing opened.
  expect(outcome).toEqual({ enqueued: [], opened: [], held: [] });
});

test("the take step hands its opener the readiness read it decided from", async () => {
  watch.on = false;
  const { db, release } = await seedWorld({ reviewRoute: "human", ownerAccountId: ACCOUNT });
  await passIntentGates(db, release, person(ACCOUNT));
  await db.transaction(async (tx) => { tx.create(`studioAccounts/${ACCOUNT}`, { format: "studio-account-v1", email: "owner@example.test" }); });
  const world: World = { db, release, rt: studioRuntime(db, release), runtime: runtimeOf(release, spend, new RoutedTransport(spend, variedStills())) };
  await takesMade(world, { runGates: failTechnical("SH02", 1) });
  await acceptStage(db, "takes", release);
  opened.length = 0;
  watch.on = true;
  const outcome = await advanceStudioProduction(world.rt, ADDRESS, WORK, DEPS);
  watch.on = false;
  expect(opened).toEqual([{ stage: "take", from: await readNow(world) }]);
  expect(opened[0]!.from).toEqual({ reviewSequence: expect.anything() });
  expect(outcome).toEqual({ enqueued: [], opened: [], held: [] });
});
