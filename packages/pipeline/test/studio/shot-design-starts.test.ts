import { expect, test } from "bun:test";
import { readStudioProductionRead } from "../../src/hosted/studio/production-read.ts";
import { studioBoundShotStarts } from "../../src/hosted/studio/shot-starts.ts";
import { studioEscalationStartItems, studioFirstStillStartItems, studioSourcesStartItems, studioTakesSendBackStartItems } from "../../src/hosted/studio/production-starts.ts";
import { ACCOUNT, ADDRESS, seedWorld } from "./fixtures/produce-flow.ts";
import { studioRuntime } from "./fixtures/l-prod-world.ts";

test("current shot contracts price first stills, Sources and take retries once with the same attempt limits", async () => {
 const world = await seedWorld({ ownerAccountId: ACCOUNT });
 const read = await readStudioProductionRead(studioRuntime(world.db, world.release), ADDRESS, { release: world.release, agentGrants: [] });
 if (read.plan === null) throw new Error("missing plan");
 const shots = read.shots.map((item, index) => ({ shot: item.shot, hasPassedTake: index === 2, stillAttemptsRemaining: index === 1 ? 0 : 2, note: index < 2 ? "still" as const : null }));
 const planned = shots.map((item) => ({ ...item, planned: studioBoundShotStarts(read, item.shot.id, { stillAttemptsRemaining: item.stillAttemptsRemaining }) }));
 expect(planned.every((item) => item.planned !== undefined)).toBe(true);
 expect(studioSourcesStartItems({ call: "send_back", shots: planned })).toEqual(studioSourcesStartItems({ call: "send_back", shots }));
 const first = shots.map((item, index) => ({ shot: item.shot, approvedStill: index === 2, stillAttemptsRemaining: item.stillAttemptsRemaining }));
 expect(studioFirstStillStartItems({ shots: first.map((item) => ({ ...item, planned: studioBoundShotStarts(read, item.shot.id, { stillAttemptsRemaining: item.stillAttemptsRemaining }) })) })).toEqual(studioFirstStillStartItems({ shots: first }));
 const retries = shots.map((item, index) => ({ shot: item.shot, noted: index !== 2 }));
 const starts = studioTakesSendBackStartItems({ shots: retries.map((item) => ({ ...item, planned: studioBoundShotStarts(read, item.shot.id, { takeAttempts: 1 }) })) });
 expect(starts).toEqual(studioTakesSendBackStartItems({ shots: retries }));
 expect(new Set(starts.map((item) => `${item.subject}:${item.operationClass}`)).size).toBe(starts.length);
 const generated = shots.find((item) => item.shot.stillSource === "generated")!.shot;
 const escalation = studioBoundShotStarts(read, generated.id, { stillAttemptsRemaining: 2, takeAttempts: 2 });
 for (const context of ["still", "take"] as const) {
  expect(studioEscalationStartItems({ shot: generated, context, model: true, planned: escalation })).toEqual(studioEscalationStartItems({ shot: generated, context, model: true }));
  expect(studioEscalationStartItems({ shot: generated, context, model: false, planned: escalation })).toEqual([]);
 }
});
