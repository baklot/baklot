import { describe, expect, test } from "bun:test";
import { hostedActionPath, type Action } from "../../src/hosted/production-state.ts";
import { readStudioCallBudget } from "../../src/hosted/studio/call-budget.ts";
import { readStudioProductionView } from "../../src/hosted/studio/controller.ts";
import { studioDecisionPriceActs } from "../../src/hosted/studio/production-audio-read.ts";
import { stepStudioLipSync } from "../../src/hosted/studio/production-lipsync.ts";
import { readStudioProductionRead } from "../../src/hosted/studio/production-read.ts";
import { recordStudioRights } from "../../src/hosted/studio/rights-ledger.ts";
import { studioCallStartPlans } from "../../src/hosted/studio/starts.ts";
import { ACCOUNT, ADDRESS, clock } from "./fixtures/produce-flow.ts";
import { DEPS, makeAll } from "./fixtures/l-prod-world.ts";
import { mediaPayloadOf } from "./fixtures/l-prod-audio-world.ts";
import { CAP, HERO, SPOKEN_LINE, noteSources, recordHeroVoice, sourcesDecision, speakingWorld } from "./fixtures/l-prod-lipsync-world.ts";

const lipSyncs = (operations: readonly { readonly operationClass: string }[]) => operations.filter((item) => item.operationClass === "lip-sync");

describe("P5: a Sources decision prices the lip syncs of the shots it approves, through the front door", () => {
  test("an Accept prices a lip sync for the speaking shot, and the budget the decision records is the amount the page printed", async () => {
    const world = await speakingWorld();
    const plans = await studioCallStartPlans(world.rt, ADDRESS, "sources");
    expect(lipSyncs(plans.accept.operations)).toHaveLength(1);
    const { view, challengeId } = await sourcesDecision(world, "accept");
    expect(view.startsCeilings?.accept as number).toBeGreaterThanOrEqual(CAP);
    const recorded = await readStudioCallBudget(world.db, ADDRESS, `decision:${challengeId}`);
    expect(recorded?.ceilingMicros).toBe((view.startsCeilings?.accept ?? null) as number | null);
    const acts = studioDecisionPriceActs((await readStudioProductionView(world.db, ADDRESS, world.release)).review, "still", "SH02");
    expect(acts.map((act) => act.budgetId)).toEqual([`decision:${challengeId}`]);
  }, 120_000);

  test("a mixed Send back approves the unnoted shots in its round: the same vector is priced, and the approved speaking shot's lip sync draws on that decision's budget", async () => {
    const world = await speakingWorld();
    await noteSources(world, "SH01");
    const plans = await studioCallStartPlans(world.rt, ADDRESS, "sources");
    // SH02 is approved by the vector this Send back records (SH01 is rejected), so its lip sync is in the price; an Accept with an open note starts nothing.
    expect(lipSyncs(plans.sendBack.operations)).toHaveLength(1);
    expect(plans.accept.operations).toEqual([]);
    const { view, challengeId } = await sourcesDecision(world, "send_back");
    const budget = await readStudioCallBudget(world.db, ADDRESS, `decision:${challengeId}`);
    expect(budget?.ceilingMicros).toBe((view.startsCeilings?.sendBack ?? null) as number | null);
    const review = (await readStudioProductionView(world.db, ADDRESS, world.release)).review;
    expect(studioDecisionPriceActs(review, "still", "SH02").map((act) => act.budgetId)).toEqual([`decision:${challengeId}`]);
    // The rejected shot is no approval, so no price of this decision pays for its lip sync.
    expect(studioDecisionPriceActs(review, "still", "SH01")).toEqual([]);
    // The take of the approved shot is made, the voice is recorded, and the lip sync the driver then queues is charged to this decision.
    await makeAll(world, DEPS);
    await recordHeroVoice(world);
    await recordStudioRights(world.db, ACCOUNT, { kind: "production", productionId: ADDRESS.productionId }, {
      schemaVersion: 1, useId: "hero-voice-grant", kind: "voice", subject: HERO, scope: "production", evidenceDigest: `sha256:${"e".repeat(64)}`, terms: { commercialUse: "allowed" },
      recordedBy: { kind: "person", accountId: ACCOUNT }, recordedAt: new Date(clock() - 1000).toISOString(), status: "active", withdrawnAt: null, withdrawnBy: null, cites: null,
    });
    const read = await readStudioProductionRead(world.rt, ADDRESS, { release: world.release, agentGrants: [] });
    const take = read.view.state.artifacts.get("take/SH02/1");
    const voice = read.view.state.artifacts.get(`voice-take/${SPOKEN_LINE}/1`);
    expect(take).toBeDefined();
    expect(voice).toBeDefined();
    const media = { store: { async stat(_address: unknown, digest: string) { return { digest, bytes: 4096, mediaType: digest === take!.digest ? "video/mp4" : "audio/wav", durationSeconds: 5 }; } } };
    const held: [string, string, string][] = [];
    const queued = await stepStudioLipSync(
      { rt: { ...world.rt, media: media as never }, address: ADDRESS, read, epoch: null, hold: (unit, reason, detail) => held.push([unit, reason, detail]) },
      new Map([["SH02", { kind: "due" as const, take: take!, voice: voice!, lineId: SPOKEN_LINE, speakerId: HERO }]]),
    );
    expect(held).toEqual([]);
    expect((await world.db.get<Action>(hostedActionPath(ACCOUNT, queued!)))?.spendBudgetId).toBe(`decision:${challengeId}`);
    expect(await mediaPayloadOf(world, queued!)).toMatchObject({ operationClass: "lip-sync", requiresConfirmedPrice: true, voiceRights: { speakerId: HERO, lineId: SPOKEN_LINE, shotId: "SH02" } });
  }, 120_000);
});
