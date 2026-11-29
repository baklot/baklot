import { describe, expect, test } from "bun:test";
import { hostedActionPath, type Action } from "../../src/hosted/production-state.ts";
import { hostedOperationPath, currentHostedOperationId } from "../../src/hosted/operation-state.ts";
import { studioReviewDecisionPath, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { outstandingStudioActions } from "../../src/hosted/studio/controller-core.ts";
import { advanceStudioMediaJob } from "../../src/hosted/studio/media-jobs.ts";
import { newStudioCallBudget, STUDIO_CONFIRMED_PRICE_REQUIRED, studioCallBudgetId } from "../../src/hosted/studio/call-budget.ts";
import { STUDIO_AUDIO_NO_PRICE } from "../../src/hosted/studio/production-audio-work.ts";
import { studioCallStartsDetailed } from "../../src/hosted/studio/starts.ts";
import { loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import { STUDIO_AUDIO_UNPRICED } from "../../src/hosted/studio/production-audio-stage.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { STUDIO_STAGE_MODULES } from "../../src/hosted/studio/stages/index.ts";
import { ACCOUNT, ADDRESS, clock, person } from "./fixtures/produce-flow.ts";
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

/** The narration jobs among the actions a call queued: the music and the beds draw on other acts' budgets. */
async function voiceJobsOf(world: World, ids: readonly string[]) {
  return (await Promise.all(ids.map((id) => mediaPayloadOf(world, id)))).filter((payload) => payload.operationClass === "final-voice");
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
    expect(await voiceJobsOf(unconfirmed, stepped.enqueued)).toEqual([]);
    expect(stepped.held).toContainEqual(expect.objectContaining({ unit: "line/l1", reason: "spend_refused", detail: STUDIO_AUDIO_NO_PRICE }));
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
    const made = await STUDIO_STAGE_MODULES.voice.made({
      rt: world.rt, address: ADDRESS, person: person(ACCOUNT), reads: { release: world.release, agentGrants: [] }, definition: loadStudioStageRegistry().byId.voice,
      artifacts: [], primary: null, binding: await loadStudioBindingState(world.db, ADDRESS, world.release), placement: null, effective: null, madeBy: null,
    });
    if (made.kind !== "table") throw new Error(`the stage made ${made.kind}`);
    expect(made.blocks.some((block) => block.type === "read" && block.text === STUDIO_AUDIO_UNPRICED)).toBe(true);
    const held = await step(world);
    expect(held.held).toContainEqual(expect.objectContaining({ reason: "spend_refused", detail: STUDIO_AUDIO_NO_PRICE }));
    // The music and beds the decisions priced are made meanwhile; the line waits.
    for (const id of held.enqueued) await finishMediaAction(world, id);
    // The way to a price: a note on the line, then Send back. Its line prints the maximum and its call's budget pays for the make.
    await noteAudioStage(world, "voice", { kind: "time", ms: 0, sourceCueId: "l1" }, "Make it.");
    expect((await studioCallStartsDetailed(world.rt, ADDRESS, "voice"))?.ceilings.sendBack).toBe(CAP);
    const sent = await pressSendBack(world, "voice");
    const stepped = await step(world);
    const voice = await voiceJobsOf(world, stepped.enqueued);
    expect(voice).toHaveLength(1);
    const id = stepped.enqueued.find((candidate) => candidate !== undefined && voice.length === 1);
    const queued = (await Promise.all(stepped.enqueued.map(async (candidate) => ({ candidate, payload: await mediaPayloadOf(world, candidate) })))).find((entry) => entry.payload.operationClass === "final-voice")!;
    expect(id).toBeDefined();
    expect((await world.db.get<Action>(hostedActionPath(ACCOUNT, queued.candidate)))?.spendBudgetId).toBe(`stage_call:${sent}`);
  });

});

describe("P5: only a finite confirmed ceiling authorizes paid audio", () => {
  const unbounded = async (world: World, callId: string) => {
    const budget = newStudioCallBudget(ADDRESS, studioCallBudgetId("stage_call", callId), 0);
    await world.db.transaction(async (tx) => { tx.set(budget.path, { ...budget.value, ceilingMicros: null }); });
  };

  test("a call that confirmed a price which could not be bounded buys nothing: the driver holds the make and nothing is queued", async () => {
    const world = await priced();
    await acceptAudioInputs(world, { confirmed: false });
    for (const stage of ["dialogue-voice", "pages", "directions", "shot-plan"]) await unbounded(world, `call_${stage}_accept`);
    const stepped = await step(world);
    expect(await voiceJobsOf(world, stepped.enqueued)).toEqual([]);
    expect(stepped.held).toContainEqual(expect.objectContaining({ unit: "line/l1", reason: "spend_refused", detail: STUDIO_AUDIO_NO_PRICE }));
  });

  test("an enqueue under a budget that limits nothing is refused before anything is written", async () => {
    const world = await priced();
    await acceptAudioInputs(world, { confirmed: false });
    await unbounded(world, "call_pages_accept");
    const { stepStudioAudio } = await import("../../src/hosted/studio/production-audio-work.ts");
    const { readStudioProductionRead } = await import("../../src/hosted/studio/production-read.ts");
    const read = await readStudioProductionRead(world.rt, ADDRESS, { release: world.release, agentGrants: [] });
    const ctx = { rt: world.rt, address: ADDRESS, read, epoch: null, accepted: async () => true, hold: () => undefined };
    expect(await voiceJobsOf(world, (await stepStudioAudio(ctx)).enqueued)).toEqual([]);
  });

  test("a budget that stops confirming a finite ceiling after the make was queued holds it at admission, with nothing reserved", async () => {
    const world = await priced();
    await acceptAudioInputs(world);
    const queued = (await step(world)).enqueued[0]!;
    const payload = await mediaPayloadOf(world, queued);
    // Spec C1: media pricing is required by operation class, not by an opt-in flag.
    expect(payload).not.toHaveProperty("requiresConfirmedPrice");
    const action = await world.db.get<Action>(hostedActionPath(ACCOUNT, queued));
    await unbounded(world, action!.spendBudgetId!.slice("stage_call:".length));
    const advanced = await advanceStudioMediaJob(world.db, ADDRESS, queued, mediaRuntime(world));
    expect(advanced.kind).toBe("held");
    const result = (await world.db.get<{ readonly result: { readonly reason?: string; readonly detail?: string } | null }>(hostedActionPath(ACCOUNT, queued)))?.result;
    expect(result).toMatchObject({ reason: "spend_refused", detail: STUDIO_CONFIRMED_PRICE_REQUIRED });
    expect(await world.db.get(hostedOperationPath(ACCOUNT, await currentHostedOperationId(world.db, ACCOUNT, ADDRESS.productionId, payload.logicalStepId)))).toBeNull();
  });
});

// The screening is decided by a screener through the review engine, not by the owner's passkey route, so the price it confirmed is recorded here
// as the front door records it (the fixture does); the Sources decision, which the owner takes through the front door, is proven in production-lipsync-routes.test.ts.
describe("P5: the screening decision's price pays for the music it unlocks", () => {
  test("a price shown at the Screening decision covers the cue work, and the driver draws on that decision's budget, never an older call's", async () => {
    const world = await priced();
    await acceptAudioInputs(world, { confirmed: false });
    const detail = await studioCallStartsDetailed(world.rt, ADDRESS, "screening");
    expect(detail?.ceilings.accept).toBe(CAP);
    // The decision of the screening, recorded with the price it was confirmed at (the world's fixture does as the front door does).
    const { studioDecisionPriceActs } = await import("../../src/hosted/studio/production-audio-read.ts");
    const { readStudioProductionView } = await import("../../src/hosted/studio/controller.ts");
    const view = await readStudioProductionView(world.db, ADDRESS, world.release);
    const acts = studioDecisionPriceActs(view.review, "screening", null);
    expect(acts.length).toBeGreaterThan(0);
    // Spend-authority spec C1: the newest covering act pays; the screening is later than the synthetic input calls.
    const screening = view.review.versions.flatMap((version) => version.decisions).find((decision) =>
      decision.stage === "screening" && decision.decision === "approve" && decision.actor.kind === "person" && decision.subject.kind === "production");
    if (screening === undefined) throw new Error("Missing screening approval");
    await world.db.transaction(async (tx) => {
      tx.set(studioReviewDecisionPath(ACCOUNT, ADDRESS.productionId, screening.id), {
        ...screening, createdAt: new Date(Math.max(clock(), Date.parse(screening.createdAt)) + 1).toISOString(),
      });
    });
    let queued: string[] = [];
    for (let turn = 0; turn < 6 && queued.length === 0; turn += 1) {
      const stepped = await step(world);
      for (const id of stepped.enqueued) {
        const payload = await mediaPayloadOf(world, id);
        if (payload.operationClass === "score") queued = [id]; else await finishMediaAction(world, id);
      }
    }
    expect(queued).toHaveLength(1);
    const action = await world.db.get<Action>(hostedActionPath(ACCOUNT, queued[0]!));
    expect(acts.map((act) => act.budgetId)).toContain(action?.spendBudgetId ?? "");
  });
});
