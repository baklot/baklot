import { describe, expect, test } from "bun:test";
import type { ProductionPlanShotV3, ProductionPlanV3 } from "../../../core/src/production-plan-v3.ts";
import { validateStudioSourceLedger } from "../../../core/src/studio/source-ledger.ts";
import { hostedProductionPath } from "../../src/hosted/production-state.ts";
import type { StudioPerson, StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import { stillDecision } from "../../src/hosted/studio/production-handlers.ts";
import { readStudioProductionRead } from "../../src/hosted/studio/production-read.ts";
import { dayMonthOf, notedShotsOf, openStillRoundOf } from "../../src/hosted/studio/production-stage-support.ts";
import { studioEscalationStartItems, studioSourcesStartItems, studioTakesAcceptStartItems, studioTakesSendBackStartItems } from "../../src/hosted/studio/production-starts.ts";
import {
  studioShotContractRows, studioShotReviewWords, studioStartsOnStillWords, studioStillCardWords, studioStillSourceWords, studioStillsLine,
  studioStoppedLine, studioTakeMadeWithWords, studioTakeStateWords, studioTriesLine,
} from "../../src/hosted/studio/production-words.ts";
import { advanceStudioProduction } from "../../src/hosted/studio/production-work.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import type { StudioBlock } from "../../src/hosted/studio/stage-view.ts";
import type { StudioStageContext } from "../../src/hosted/studio/stages/generic.ts";
import { STUDIO_STAGE_MODULES } from "../../src/hosted/studio/stages/index.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { ACCOUNT, ADDRESS, APPROVER, CREDENTIAL, clock, decide, latestVersion, person, verifier } from "./fixtures/produce-flow.ts";
import { F3_SHOT_IDS } from "./fixtures/produce-production.ts";
import { acceptedWorld, DEPS, makeAll, stillRoundOpen, takesMade, WORK, type World } from "./fixtures/l-prod-world.ts";

type Stage = "sources" | "takes" | "shot-review";

/** The stage context the stage view builds, from the world: a media store that holds every picture as a PNG. */
async function contextOf(world: World, stageId: Stage, viewer: StudioPerson = person(ACCOUNT)): Promise<StudioStageContext> {
  const store = { stat: async (_address: unknown, digest: string) => ({ digest, bytes: 1, mediaType: "image/png", durationSeconds: null }) };
  const rt = { ...world.rt, media: { notify: async () => { }, store } } as unknown as StudioRuntime;
  return {
    rt, address: ADDRESS, person: viewer, reads: { release: world.release, agentGrants: [] }, definition: loadStudioStageRegistry().byId[stageId],
    timeZone: "UTC",
    artifacts: [], primary: null, binding: await loadStudioBindingState(world.db, ADDRESS, world.release), placement: null, effective: null, madeBy: null,
  };
}

function blocksOf(made: Awaited<ReturnType<NonNullable<(typeof STUDIO_STAGE_MODULES)["sources"]["made"]>>>): readonly StudioBlock[] {
  if (made.kind !== "table" && made.kind !== "player") throw new Error(`the stage made ${made.kind}`);
  return made.blocks;
}

function stillsOf(blocks: readonly StudioBlock[]) {
  const block = blocks.find((item) => item.type === "stills");
  if (block === undefined || block.type !== "stills") throw new Error("no stills block");
  return block;
}

const shot = (fields: Partial<ProductionPlanShotV3> = {}): ProductionPlanShotV3 => ({
  id: "SH01", narrativePurpose: "Open on the room.", requiredVisible: [], stillSource: "generated", targetFrames: 48, narrationCueId: null,
  performance: { source: { kind: "generated" }, characters: { kind: "absent" }, audio: { mode: "silent" } }, ...fields,
}) as unknown as ProductionPlanShotV3;
const planOf = (prohibitions: ProductionPlanV3["prohibitions"] = []) => ({ prohibitions }) as unknown as ProductionPlanV3;

describe("the words of the production stages", () => {
  test("a shot's contract has its rows in the mock's order, and leaves out a row with nothing in it", () => {
    expect(studioShotContractRows(shot(), planOf())).toEqual([["What it is for", "Open on the room."]]);
    const full = shot({ cameraMotion: "Slow push in.", subjectAction: "She looks up.", sound: "A fan hums.", requiredVisible: ["A lamp", "A door"] });
    const prohibitions = [
      { kind: "text", scope: "production", detail: "No words on screen." },
      { kind: "text", scope: "shot", shotId: "SH01", detail: "No brand marks." },
      { kind: "text", scope: "shot", shotId: "SH02", detail: "Another shot's rule." },
    ] as unknown as ProductionPlanV3["prohibitions"];
    expect(studioShotContractRows(full, planOf(prohibitions))).toEqual([
      ["What it is for", "Open on the room."], ["Camera", "Slow push in."], ["Action", "She looks up."], ["Sound", "A fan hums."],
      ["Must show", "A lamp\nA door"], ["Must not show", "No words on screen.\nNo brand marks."],
    ]);
  });

  test("each source of a still has its words", () => {
    expect(studioStillSourceWords("generated")).toBe("Made by a model from the shot's description.");
    expect(studioStillSourceWords("composite")).toBe("Made from set type and shapes: no model is used.");
    expect(studioStillSourceWords("source_excerpt")).toBe("The first frame of a source file.");
    expect(studioStillSourceWords("ui_capture")).toBe("A screen capture.");
    expect(studioTriesLine(2, 6)).toBe("2 of 6 tries used");
  });

  test("a still card says every state in the words of the specification", () => {
    const base = { gate: null, stillMade: false, approvedBy: null, approvedOn: null, round: null, exhausted: false, heldLine: null, failedWords: null } as const;
    const words = (patch: Partial<Parameters<typeof studioStillCardWords>[0]>) => studioStillCardWords({ ...base, ...patch });
    expect(words({})).toEqual({ stamp: "pending", word: "Not started", line: "Waits for the screening." });
    expect(words({ gate: "pending" })).toEqual({ stamp: "pending", word: "In progress", line: "Being made." });
    expect(words({ gate: "running", stillMade: true })).toEqual({ stamp: "pending", word: "In progress", line: "Being checked." });
    expect(words({ gate: "waiting_human", stillMade: true, round: 2 })).toEqual({ stamp: "waiting_human", word: "Waiting for you", line: "Checked. In round 2." });
    expect(words({ gate: "passed", approvedBy: "you", approvedOn: "12 November" })).toEqual({ stamp: "passed", word: "Approved", line: "Approved by you on 12 November." });
    expect(words({ gate: "passed", approvedBy: "a@b.test", approvedOn: "3 May" }).line).toBe("Approved by a@b.test on 3 May.");
    expect(words({ gate: "held", heldLine: "The still checks have not run." })).toEqual({ stamp: "held", word: "Held", line: "The still checks have not run." });
    expect(words({ gate: "held", exhausted: true, heldLine: "ignored" }).line).toBe("Its tries are used. The call is on Shot review.");
    expect(words({ gate: "failed", failedWords: "It is 1024 by 576; the plan asks for 1920 by 1080." })).toEqual({
      stamp: "failed", word: "Failed", line: "It is 1024 by 576; the plan asks for 1920 by 1080. A new still is being made.",
    });
    expect(words({ gate: "stale" })).toEqual({ stamp: "stale", word: "Out of date", line: "The shot list changed after this still was approved." });
  });

  test("the line over the stills says the round, the making, or that every still is approved", () => {
    expect(studioStillsLine({ round: { n: 2, count: 3 }, done: 4, total: 4, allApproved: false }))
      .toBe("Round 2: 3 stills. Pin a note to any still that is wrong, then send it back. The rest are approved.");
    expect(studioStillsLine({ round: null, done: 1, total: 4, allApproved: false })).toBe("The stills are being made: 1 of 4 ready.");
    expect(studioStillsLine({ round: null, done: 4, total: 4, allApproved: true })).toBe("Every still is approved.");
  });

  test("a take's row says what made it, whether it starts on its still, and where its checks stand", () => {
    expect(studioTakeMadeWithWords({ transform: "still_frame", generation: null, fromTake: 1 })).toBe("The approved still, held");
    expect(studioTakeMadeWithWords({ transform: "stock", generation: null, fromTake: null })).toBe("Licensed footage");
    expect(studioTakeMadeWithWords({ transform: null, generation: null, fromTake: 2 })).toBe("A tool, from take 2");
    expect(studioTakeMadeWithWords({ transform: null, generation: { modelName: "Kling", providerName: "Atlas" }, fromTake: null })).toBe("Kling on Atlas");
    expect(studioTakeMadeWithWords({ transform: null, generation: { modelName: "Kling", providerName: "Atlas" }, fromTake: 1 })).toBe("Kling on Atlas, from take 1");
    expect(studioStartsOnStillWords({ result: "pass", levels: null })).toBe("Yes");
    expect(studioStartsOnStillWords({ result: "fail", levels: 14 })).toBe("Frame 0 differs from the still by 14 levels");
    expect(studioStartsOnStillWords(null)).toBe("Not checked yet");
    expect(studioStartsOnStillWords({ result: "held", levels: null })).toBe("Not checked yet");
    const row = { stillApproved: true, takeMade: true, gate: null, exhausted: false, n: 1, failedReason: null, heldLine: null } as const;
    expect(studioTakeStateWords({ ...row, stillApproved: false, takeMade: false })).toBe("Waits for its still to be approved");
    expect(studioTakeStateWords({ ...row, takeMade: false })).toBe("Being made");
    expect(studioTakeStateWords(row)).toBe("Being checked");
    expect(studioTakeStateWords({ ...row, gate: "passed" })).toBe("Passed its checks");
    expect(studioTakeStateWords({ ...row, gate: "failed", failedReason: "It has 20 frames; the shot needs 48." })).toBe("Failed: It has 20 frames; the shot needs 48. Take 2 is being made.");
    expect(studioTakeStateWords({ ...row, gate: "failed", exhausted: true, n: 2 })).toBe("Failed twice. The call is on Shot review.");
    expect(studioTakeStateWords({ ...row, gate: "held", heldLine: "The checks have not run." })).toBe("Held: The checks have not run.");
  });

  test("a shot in the aside says its state, and says it was stopped on the day the person stopped it", () => {
    const state = { gate: null, takeMade: false, exhausted: false, heldLine: null, failedWords: null, stoppedOn: null } as const;
    expect(studioShotReviewWords(state)).toEqual({ stamp: "pending", word: "Not started", line: "Waits for its take." });
    expect(studioShotReviewWords({ ...state, gate: "pending", takeMade: true }).line).toBe("Being checked.");
    expect(studioShotReviewWords({ ...state, gate: "waiting_human" })).toMatchObject({ stamp: "waiting_human", word: "Waiting for you" });
    expect(studioShotReviewWords({ ...state, gate: "failed", failedWords: "It is blank." }).line).toBe("It is blank. A new take is being made.");
    expect(studioShotReviewWords({ ...state, gate: "stale" }).word).toBe("Out of date");
    expect(studioShotReviewWords({ ...state, gate: "held", exhausted: true }).line).toBe("Its tries are used. The call is on Shot review.");
    expect(studioShotReviewWords({ ...state, gate: "passed", stoppedOn: "3 May" })).toEqual({ stamp: "held", word: "Held", line: studioStoppedLine("3 May") });
    expect(studioStoppedLine("3 May")).toBe("You stopped this shot on 3 May. Change it or remove it on Shot list to go on.");
  });

  test("what each call starts is priced from the shot's seconds, handles included, and tries", () => {
    // 50 frames at 24 a second with two 5-frame handles is 60 frames: 2.5 seconds, which the quote bills as 3.
    const generated = shot({ id: "SH01", targetFrames: 50, requirements: { durationSeconds: 60 / 24 } } as Partial<ProductionPlanShotV3>);
    const held = shot({ id: "SH02", stillSource: "source_excerpt" });
    // Sources, Accept: a take for each shot without a passed take, from a generated still only.
    expect(studioSourcesStartItems({ call: "accept", shots: [
      { shot: generated, hasPassedTake: false, stillAttemptsRemaining: 3, note: null },
      { shot: held, hasPassedTake: false, stillAttemptsRemaining: 3, note: null },
    // C-A: the item identifies the shot being priced.
    ] })).toEqual([{ stageId: "takes", operationClass: "shot-video", subject: "SH01", quantity: 3, attempts: 2 }]);
    // Takes, Accept: a read of each take, only on the agent route.
    const shots = [{ shot: generated, hasTake: true }, { shot: held, hasTake: false }];
    expect(studioTakesAcceptStartItems({ agentReviews: true, shots })).toEqual([{ stageId: "shot-review", operationClass: "model-review", subject: "SH01", quantity: 3, attempts: 1 }]);
    expect(studioTakesAcceptStartItems({ agentReviews: false, shots })).toEqual([]);
    // Send back: a take for each noted shot, one try.
    expect(studioTakesSendBackStartItems({ shots: [{ shot: generated, noted: true }, { shot: held, noted: false }] }))
      .toEqual([{ stageId: "takes", operationClass: "shot-video", subject: "SH01", quantity: 3, attempts: 1 }]);
    // Escalation: only a model costs, two tries, a still or a take.
    expect(studioEscalationStartItems({ shot: generated, context: "take", model: true })).toEqual([{ stageId: "takes", operationClass: "shot-video", subject: "SH01", quantity: 3, attempts: 2 }]);
    expect(studioEscalationStartItems({ shot: generated, context: "still", model: true })).toEqual([{ stageId: "sources", operationClass: "shot-still", subject: "SH01", quantity: 1, attempts: 2 }]);
    expect(studioEscalationStartItems({ shot: generated, context: "take", model: false })).toEqual([]);
  });
});

describe("the stage modules read the production", () => {
  test("the stage files name the reels and the handlers the modules answer with", () => {
    const stages = loadStudioStageRegistry().byId;
    expect([stages.takes.artifacts, stages.voice.artifacts, stages.score.artifacts, stages.sound.artifacts]).toEqual([
      { patterns: ["take/*/*", "reel/takes"], primary: "reel/takes" },
      { patterns: ["voice-take/*/*", "reel/voice"], primary: "reel/voice" }, { patterns: ["score-take/*", "reel/score"], primary: "reel/score" },
      { patterns: ["sound/*/*", "reel/sound"], primary: "reel/sound" },
    ]);
    // Shot review's agent task is a read make, which the agent task validator allows only on a stage with no primary artifact, so the
    // module names the takes reel itself instead of the stage file naming it.
    expect(stages["shot-review"].artifacts).toEqual({ patterns: [], primary: null });
    expect(stages.sources.decision?.handler).toBe(STUDIO_STAGE_MODULES.sources.decision?.id);
    expect(stages["shot-review"].decision?.handler).toBe(STUDIO_STAGE_MODULES["shot-review"].decision?.id);
    expect(STUDIO_STAGE_MODULES.takes.decision).toBeUndefined();
  });

  test("Sources shows every still as not started, then as being made, before a round opens", async () => {
    const world = await acceptedWorld();
    const before = stillsOf(blocksOf(await STUDIO_STAGE_MODULES.sources.made(await contextOf(world, "sources"))));
    expect(before.round).toBeNull();
    expect(before.line).toBe(`The stills are being made: 0 of ${F3_SHOT_IDS.length} ready.`);
    expect(before.cards.map((card) => card.shotId)).toEqual([...F3_SHOT_IDS]);
    expect(before.cards.every((card) => card.word === "Not started" && card.line === "Waits for the screening." && card.still === null)).toBe(true);
    await advanceStudioProduction(world.rt, ADDRESS, WORK, DEPS);
    const locked = stillsOf(blocksOf(await STUDIO_STAGE_MODULES.sources.made(await contextOf(world, "sources"))));
    expect(locked.cards.every((card) => card.stamp === "pending" && card.word === "In progress" && card.line === "Being made.")).toBe(true);
  });

  test("Sources shows one card to a shot in the round, and the round's line", async () => {
    const world = await acceptedWorld();
    await stillRoundOpen(world);
    const ctx = await contextOf(world, "sources");
    const read = await readStudioProductionRead(ctx.rt, ADDRESS, ctx.reads);
    const round = openStillRoundOf(read.view.review);
    expect(round).toMatchObject({ n: 1, shotIds: [...F3_SHOT_IDS] });
    const block = stillsOf(blocksOf(await STUDIO_STAGE_MODULES.sources.made(ctx)));
    expect(block.round).toEqual({ version: round!.version, line: `Round 1: ${F3_SHOT_IDS.length} stills.` });
    expect(block.line).toBe(`Round 1: ${F3_SHOT_IDS.length} stills. Pin a note to any still that is wrong, then send it back. The rest are approved.`);
    expect(block.cards.map((card) => card.shotId)).toEqual([...F3_SHOT_IDS]);
    const budget = read.view.state.policy.stillAttemptBudget;
    for (const card of block.cards) {
      const item = read.shots.find((entry) => entry.shot.id === card.shotId)!;
      expect(card).toMatchObject({
        stamp: "waiting_human", word: "Waiting for you", line: "Checked. In round 1.", tries: `1 of ${budget} tries used`,
        source: studioStillSourceWords(item.shot.stillSource), earlier: [],
      });
      expect(card.contract[0]).toEqual(["What it is for", item.shot.narrativePurpose]);
      expect(card.still).toMatchObject({ kind: "image", artifactId: `shot-still/${card.shotId}/1` });
    }
  });

  test("a person's vector approves the stills, a reject sends one back, and the sent-back still is kept with its reason", async () => {
    const world = await acceptedWorld();
    await stillRoundOpen(world);
    await decide(world.db, world.release, APPROVER, await latestVersion(world.db), {
      vector: F3_SHOT_IDS.map((shotId) => shotId === "SH03" ? { shotId, decision: "reject" as const, reason: "The light is wrong." } : { shotId, decision: "approve" as const }),
    });
    expect((await makeAll(world, DEPS)).map((payload) => `${payload.artifact}:${payload.shotId}`)).toContain("shot-still:SH03");
    const ctx = await contextOf(world, "sources");
    const cards = new Map(stillsOf(blocksOf(await STUDIO_STAGE_MODULES.sources.made(ctx))).cards.map((card) => [card.shotId, card]));
    const date = dayMonthOf(new Date(clock()).toISOString());
    expect(cards.get("SH01")).toMatchObject({ stamp: "passed", word: "Approved", line: `Approved by a person on ${date}.` });
    const resent = cards.get("SH03")!;
    expect(resent.still?.artifactId).toBe("shot-still/SH03/2");
    expect(resent.earlier).toHaveLength(1);
    expect(resent.earlier[0]).toMatchObject({ reason: "The light is wrong.", date });
    expect(resent.earlier[0]!.still.artifactId).toBe("shot-still/SH03/1");
    // A try is an attempt or a reject of the shot's stills: two stills and one reject use three.
    expect(resent.tries).toBe(`3 of ${(await readStudioProductionRead(ctx.rt, ADDRESS, ctx.reads)).view.state.policy.stillAttemptBudget} tries used`);
  });

  test("the ledger shows what the film is made of and whether every file still matches its digest", async () => {
    const world = await acceptedWorld();
    await stillRoundOpen(world);
    const ctx = await contextOf(world, "sources");
    const none = blocksOf(await STUDIO_STAGE_MODULES.sources.made(ctx));
    expect(none.map((block) => block.type)).toEqual(["stills"]);
    const valid = await Bun.file(new URL("../../../../contracts/studio/source-ledger/valid-two-kinds.json", import.meta.url)).json() as Record<string, unknown>;
    const record = (matched: boolean) => {
      const checked = validateStudioSourceLedger({ ...valid, productionId: ADDRESS.productionId, files: (valid.files as Record<string, unknown>[]).map((file, at) => at === 1 ? { ...file, matched } : file) });
      if (!checked.valid) throw new Error(JSON.stringify(checked.failures));
      return checked.value;
    };
    const path = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/sourceLedger/current`;
    for (const [matched, line] of [[true, "2 media files, each matching its digest."], [false, "1 of 2 media files do not match their digest."]] as const) {
      await world.db.transaction(async (tx) => { tx.set(path, record(matched)); });
      const blocks = blocksOf(await STUDIO_STAGE_MODULES.sources.made(ctx));
      expect(blocks.slice(1)).toEqual([
        { type: "heading", text: "Every file the film is made from" },
        { type: "table", head: ["What", "How many", "Made with"], rows: [["Stills", "1", "Example model, Example provider"], ["Source files", "1", ""]] },
        { type: "rows", rows: [["Digest check", line]] },
      ]);
    }
  });

  test("the still decision is Sources' own handler: nothing open, then a person's accept, which starts the takes", async () => {
    const world = await acceptedWorld({ ownerAccountId: ACCOUNT });
    const owner = person(ACCOUNT);
    await world.db.transaction(async (tx) => {
      tx.create(`studioAccounts/${ACCOUNT}`, { format: "studio-account-v1", email: "owner@example.test" });
      tx.set(studioTitlePath(ACCOUNT, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "The stills" });
    });
    const reads = { release: world.release, agentGrants: [] };
    expect(stillDecision.id).toBe("still");
    expect(await stillDecision.view(world.rt, ADDRESS, owner, reads)).toMatchObject({ ready: false, why: "Nothing is open for your call here yet." });
    await stillRoundOpen(world);
    const shown = await stillDecision.view(world.rt, ADDRESS, owner, reads);
    expect(shown).toMatchObject({ ready: true, why: null, heading: null, choices: null, note: "Accept approves every still in this round. To send one back, pin a note to it first." });
    await expect(stillDecision.prepare(world.rt, ADDRESS, { person: owner, viewDigest: shown.viewDigest, call: "accept", reason: null, choice: "stop_shot" })).rejects.toMatchObject({ code: "invalid_body" });
    // What Accept starts is shown before the passkey: a take for every shot, two tries.
    const ctx = await contextOf(world, "sources", owner);
    const read = await readStudioProductionRead(ctx.rt, ADDRESS, ctx.reads);
    // A composed shot makes its take with the studio's own tools: only a generated shot's take is paid.
    // C-A: the preview retains each generated shot's identity.
    const expected = read.shots.filter((item) => item.shot.stillSource === "generated").map((item) => ({ stageId: "takes" as const, operationClass: "shot-video" as const, subject: item.shot.id, quantity: Math.ceil(item.shot.requirements.durationSeconds), attempts: 2 }));
    expect(expected.length).toBeGreaterThan(0);
    expect(await STUDIO_STAGE_MODULES.sources.starts!(ctx, "accept", null)).toEqual(expected);
    expect(await STUDIO_STAGE_MODULES.sources.starts!(ctx, "choose", "x")).toEqual([]);
    expect(await notedShotsOf(ctx, "sources")).toEqual(new Map());
    const prepared = await stillDecision.prepare(world.rt, ADDRESS, { person: owner, viewDigest: shown.viewDigest, call: "accept", reason: null });
    expect(await stillDecision.prepared(world.rt, ADDRESS, prepared.challengeId)).toEqual({ call: "accept" });
    const recorded = await stillDecision.record(world.rt, ADDRESS, { person: owner, challengeId: prepared.challengeId, response: { challengeId: prepared.challengeId, credentialId: CREDENTIAL } }, { verifier });
    expect(recorded.decisionIds).toHaveLength(F3_SHOT_IDS.length);
    const after = stillsOf(blocksOf(await STUDIO_STAGE_MODULES.sources.made(await contextOf(world, "sources", owner))));
    expect(after.line).toBe("Every still is approved.");
    expect(after.cards.every((card) => card.word === "Approved" && card.line.startsWith("Approved by you on "))).toBe(true);
  });

  test("Takes lists a row for every shot, with the take, what made it, and its checks, once takes exist", async () => {
    const world = await acceptedWorld();
    await takesMade(world, DEPS);
    const ctx = await contextOf(world, "takes");
    const blocks = blocksOf(await STUDIO_STAGE_MODULES.takes.made(ctx));
    // No reel has been put together yet, so the stage says so and shows what it knows.
    expect(blocks[0]).toEqual({ type: "read", text: "The takes are being put together for you to watch." });
    const list = blocks.find((block) => block.type === "list");
    expect(list?.type === "list" ? list.items.map((item) => item.split(":")[0]) : []).toEqual([...F3_SHOT_IDS]);
    const table = blocks.find((block) => block.type === "table");
    if (table === undefined || table.type !== "table") throw new Error("no table");
    expect(table.head).toEqual(["Shot", "Take", "Made with", "Starts on the still", "State"]);
    expect(table.rows.map((row) => row[0])).toEqual([...F3_SHOT_IDS]);
    const read = await readStudioProductionRead(ctx.rt, ADDRESS, ctx.reads);
    for (const row of table.rows) {
      expect(row[1]).toBe("Take 1 of 2");
      // A composed shot is made by the studio's own tools; a generated one by a model on a provider.
      const made = read.shots.find((item) => item.shot.id === row[0])!.shot.stillSource === "generated" ? / on / : /^The studio's own tools$/;
      expect(row[2]).toMatch(made);
      expect(row.slice(3)).toEqual(["Not checked yet", "Passed its checks"]);
    }
  });

  test("Shot review gives the aside everything the shot has to show, and its state beside the takes", async () => {
    const world = await acceptedWorld();
    await takesMade(world, DEPS);
    const ctx = await contextOf(world, "shot-review");
    const blocks = blocksOf(await STUDIO_STAGE_MODULES["shot-review"].made(ctx));
    expect(blocks[0]).toEqual({ type: "read", text: "The takes are being put together for you to watch." });
    const details = blocks.find((block) => block.type === "shot-details");
    if (details === undefined || details.type !== "shot-details") throw new Error("no shot details");
    expect(details.shots.map((item) => item.shotId)).toEqual([...F3_SHOT_IDS]);
    const read = await readStudioProductionRead(ctx.rt, ADDRESS, ctx.reads);
    for (const item of details.shots) {
      const planned = read.shots.find((entry) => entry.shot.id === item.shotId)!;
      expect(item.contract).toEqual(studioShotContractRows(planned.shot, read.plan!));
      expect(item.still).toMatchObject({ kind: "image", artifactId: `shot-still/${item.shotId}/1` });
      expect(item).toMatchObject({ read: null, tries: `1 of 2 tries used` });
      expect(typeof item.word).toBe("string");
    }
  });

  test("a stage with no production to read says nothing yet", async () => {
    const world = await acceptedWorld();
    const ctx = await contextOf(world, "takes");
    expect(await STUDIO_STAGE_MODULES.takes.made(ctx)).toEqual({ kind: "nothing", text: "Nothing here yet." });
    expect(await STUDIO_STAGE_MODULES["shot-review"].made(await contextOf(world, "shot-review"))).toEqual({ kind: "nothing", text: "Nothing here yet." });
    expect(await STUDIO_STAGE_MODULES.takes.starts!(ctx, "choose", null)).toEqual([]);
    expect(await STUDIO_STAGE_MODULES["shot-review"].starts!(await contextOf(world, "shot-review"), "accept", null)).toEqual([]);
  });
});
