import { expect, test } from "bun:test";
import { advanceStudioProduction } from "../../src/hosted/studio/production-work.ts";
import { ADDRESS } from "./fixtures/produce-flow.ts";
import { acceptedWorld, DEPS, takesMade } from "./fixtures/l-prod-world.ts";

test("finished work asks for both takes and shot review copies", async () => {
  const world = await acceptedWorld();
  await takesMade(world, DEPS);
  const requests: Array<string | undefined> = [];
  const rt = { ...world.rt, tools: {} as NonNullable<typeof world.rt.tools>, media: {} as NonNullable<typeof world.rt.media> };
  await advanceStudioProduction(rt, ADDRESS, { kind: "work_finished" }, {
    ...DEPS, maxSteps: 1,
    reels: {
      render: async () => ({ kind: "current" }),
      review: async (_rt, _address, _stage, _epoch, reviewStage) => { requests.push(reviewStage); return { started: reviewStage === "shot-review" }; },
      ledger: async () => { },
    },
  });
  expect(requests).toEqual([undefined, "shot-review"]);
}, 75_000);
