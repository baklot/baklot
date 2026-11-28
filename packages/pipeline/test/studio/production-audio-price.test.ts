import { describe, expect, test } from "bun:test";
import { hostedActionPath, type Action } from "../../src/hosted/production-state.ts";
import { hostedOperationPath, currentHostedOperationId } from "../../src/hosted/operation-state.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { outstandingStudioActions } from "../../src/hosted/studio/controller-core.ts";
import { advanceStudioMediaJob } from "../../src/hosted/studio/media-jobs.ts";
import { STUDIO_AUDIO_NO_PRICE } from "../../src/hosted/studio/production-audio-work.ts";
import { studioCallStartsDetailed } from "../../src/hosted/studio/starts.ts";
import { loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import { STUDIO_AUDIO_UNPRICED } from "../../src/hosted/studio/production-audio-stage.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { STUDIO_STAGE_MODULES } from "../../src/hosted/studio/stages/index.ts";
import { ACCOUNT, ADDRESS, person } from "./fixtures/produce-flow.ts";
import type { World } from "./fixtures/l-prod-world.ts";
import { acceptAudioInputs, audioWorld, finishMediaAction, mediaPayloadOf, noteAudioStage, pressSendBack } from "./fixtures/l-prod-audio-world.ts";
import { audioCatalog, mediaRuntime, setCaps, step } from "./fixtures/l-prod-audio-spend.ts";

const CAP = 5_000_000;

/** F3 with the keys and caps set and a media runtime, as a stage page is read in a running studio. The audio is not made yet. */
async function priced(): Promise<World> {
  const world = await audioWorld({ sound: true });
  const rt: StudioRuntime = { ...world.rt, catalog: audioCatalog().entries, media: {} as never };
  const armed: World = { ...world, rt };
  await setCaps(armed, { "final-voice": CAP, score: CAP, "sound-effect": CAP });
  return armed;
}

describe("P5: the price the stage prints is the confirmed price the call carries", () => {
  test("a Send back on Narration prints the most it can cost, one operation under the class cap, and an Accept of Narration prints none", async () => {
    const world = await priced();
    await acceptAudioInputs(world);
    for (let turn = 0; turn < 8; turn += 1) {
      const stepped = await step(world);
      if (stepped.enqueued[0] === undefined) break;
      await finishMediaAction(world, stepped.enqueued[0]);
    }
    expect(await studioCallStartsDetailed(world.rt, ADDRESS, "voice")).toBeNull();
    await noteAudioStage(world, "voice", { kind: "time", ms: 0, sourceCueId: "l1" }, "Warmer.");
    const detail = await studioCallStartsDetailed(world.rt, ADDRESS, "voice");
    expect(detail?.ceilings).toEqual({ accept: null, sendBack: CAP });
    expect(detail?.starts.sendBack?.line).toContain("at most $5.00");
    expect(detail?.starts.accept).toBeNull();
  });

  test("an Accept of an input stage prints what the stages that wait for it will make, and an unrelated stage prints none", async () => {
    const world = await priced();
    for (const [stage, operations] of [["pages", 1], ["dialogue-voice", 1], ["directions", 1], ["shot-plan", 1]] as const) {
      expect({ stage, ceiling: (await studioCallStartsDetailed(world.rt, ADDRESS, stage))?.ceilings.accept }).toEqual({ stage, ceiling: CAP * operations });
    }
    expect(await studioCallStartsDetailed(world.rt, ADDRESS, "treatment")).toBeNull();
  });

  test("with no media runtime the driver makes no audio, so nothing is priced for it", async () => {
    const world = await priced();
    const bare: StudioRuntime = { ...world.rt };
    delete (bare as { media?: unknown }).media;
    expect(await studioCallStartsDetailed(bare, ADDRESS, "pages")).toBeNull();
  });

  test("a make draws on the call that confirmed its price, and nothing is queued where no call did", async () => {
    const confirmed = await priced();
    await acceptAudioInputs(confirmed);
    const queued = (await step(confirmed)).enqueued;
    expect(queued).toHaveLength(1);
    const action = await confirmed.db.get<Action>(hostedActionPath(ACCOUNT, queued[0]!));
    expect(action?.spendBudgetId).toMatch(/^stage_call:call_(dialogue-voice|pages)_accept$/);

    const unconfirmed = await priced();
    await acceptAudioInputs(unconfirmed, { confirmed: false });
    const stepped = await step(unconfirmed);
    expect(stepped.enqueued).toEqual([]);
    expect(stepped.held).toContainEqual(expect.objectContaining({ unit: "line/l1", reason: "spend_refused", detail: STUDIO_AUDIO_NO_PRICE }));
    expect(await outstandingStudioActions(unconfirmed.db, ADDRESS)).toEqual([]);
  });

  test("a Send back's make draws on that Send back's price, and on none when the call carried none", async () => {
    const world = await priced();
    await acceptAudioInputs(world);
    for (let turn = 0; turn < 8; turn += 1) {
      const stepped = await step(world);
      if (stepped.enqueued[0] === undefined) break;
      await finishMediaAction(world, stepped.enqueued[0]);
    }
    await noteAudioStage(world, "voice", { kind: "time", ms: 0, sourceCueId: "l1" }, "Warmer.");
    await pressSendBack(world, "voice", { confirmed: false });
    const held = await step(world);
    expect(held.enqueued).toEqual([]);
    expect(held.held).toContainEqual(expect.objectContaining({ unit: "line/l1", reason: "spend_refused" }));
    // The same Send back carrying a confirmed price: the make is queued under it.
    const confirmed = await priced();
    await acceptAudioInputs(confirmed);
    for (let turn = 0; turn < 8; turn += 1) {
      const stepped = await step(confirmed);
      if (stepped.enqueued[0] === undefined) break;
      await finishMediaAction(confirmed, stepped.enqueued[0]);
    }
    await noteAudioStage(confirmed, "voice", { kind: "time", ms: 0, sourceCueId: "l1" }, "Warmer.");
    const sent = await pressSendBack(confirmed, "voice");
    const stepped = await step(confirmed);
    const action = await confirmed.db.get<Action>(hostedActionPath(ACCOUNT, stepped.enqueued[0]!));
    expect(action?.spendBudgetId).toBe(`stage_call:${sent}`);
  });

  test("a call whose confirmed price has no room holds the make at admission: nothing is reserved", async () => {
    const world = await priced();
    await acceptAudioInputs(world, { ceilingMicros: 1 });
    const queued = (await step(world)).enqueued[0]!;
    const payload = await mediaPayloadOf(world, queued);
    const advanced = await advanceStudioMediaJob(world.db, ADDRESS, queued, mediaRuntime(world));
    expect(advanced.kind).toBe("held");
    const result = (await world.db.get<{ readonly result: { readonly reason?: string; readonly detail?: string } | null }>(hostedActionPath(ACCOUNT, queued)))?.result;
    expect(result?.reason).toBe("spend_refused");
    expect(result?.detail).toContain("has no room");
    expect(await world.db.get(hostedOperationPath(ACCOUNT, await currentHostedOperationId(world.db, ACCOUNT, ADDRESS.productionId, payload.logicalStepId)))).toBeNull();
  });
});

describe("P5: music the animatic's timing unlocks after the call that priced the stage", () => {
  test("with no confirmed price behind what is left to make, the page says so, the driver holds it, and a Send back with a note carries the price that lets it be made", async () => {
    const world = await priced();
    await acceptAudioInputs(world, { confirmed: false });
    const made = await STUDIO_STAGE_MODULES.score.made({
      rt: world.rt, address: ADDRESS, person: person(ACCOUNT), reads: { release: world.release, agentGrants: [] }, definition: loadStudioStageRegistry().byId.score,
      artifacts: [], primary: null, binding: await loadStudioBindingState(world.db, ADDRESS, world.release), placement: null, effective: null, madeBy: null,
    });
    if (made.kind !== "table") throw new Error(`the stage made ${made.kind}`);
    expect(made.blocks.some((block) => block.type === "read" && block.text === STUDIO_AUDIO_UNPRICED)).toBe(true);
    const held = await step(world);
    expect(held.held).toContainEqual(expect.objectContaining({ reason: "spend_refused", detail: STUDIO_AUDIO_NO_PRICE }));
    // The way to a price: a note on the cue, then Send back. Its line prints the maximum and its call's budget pays for the make.
    for (const stage of ["voice", "score", "sound"] as const) await noteAudioStage(world, stage, stage === "voice" ? { kind: "time", ms: 0, sourceCueId: "l1" } : null, "Make it.");
    expect((await studioCallStartsDetailed(world.rt, ADDRESS, "score"))?.ceilings.sendBack).toBe(CAP);
    const sent = await pressSendBack(world, "score");
    const stepped = await step(world);
    const jobs = await Promise.all(stepped.enqueued.map((id) => mediaPayloadOf(world, id)));
    const scoreJob = stepped.enqueued.find((_, index) => jobs[index]!.operationClass === "score");
    expect(scoreJob).toBeDefined();
    expect((await world.db.get<Action>(hostedActionPath(ACCOUNT, scoreJob!)))?.spendBudgetId).toBe(`stage_call:${sent}`);
  });
});
