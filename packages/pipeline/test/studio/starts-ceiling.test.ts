import { STUDIO_PRICE_COVERS, STUDIO_PRICE_SCOPE } from "../../src/hosted/studio/starts.ts";
import { expect, test } from "bun:test";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { isStudioEditorialStage } from "../../src/hosted/studio/call-budget.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import type { StudioGateRelease } from "../../../core/src/studio/gate-release.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import { studioArtifactCurrency, studioArtifactInputDigest } from "../../src/hosted/studio/graph.ts";
import { planStudioStudies } from "../../src/hosted/studio/intent-generation.ts";
import { STUDIO_STAGE_CALL_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import { studioClassCeiling } from "../../src/hosted/studio/spend.ts";
import { readStageBinding, studioStageCallPath, studioStageCallsHeadPath } from "../../src/hosted/studio/stage-calls.ts";
import { AGENT_WORK_ATTEMPT_LIMIT } from "../../src/hosted/studio/agent-answers.ts";
import { setAgentExecutor } from "../../src/hosted/studio/agent-executor.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { readStudioProductionSpend, readStudioStageView, studioExactMoney } from "../../src/hosted/studio/stage-view.ts";
import { studioCallStartPlans, studioCallStarts } from "../../src/hosted/studio/starts.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { seedF3 } from "./fixtures/produce-production.ts";

const STUDY_CAP = 40_000;

/** The F3 production with a cap for each class a call can start. The runtime has a media store, which the study planner only checks is there. */
interface World {
  readonly db: MemoryStateDatabase;
  readonly rt: StudioRuntime;
  readonly address: { readonly accountId: string; readonly productionId: string };
  readonly release: StudioGateRelease;
}

async function seeded(cap: number | null, options: { readonly editorial?: true } = {}): Promise<World> {
  const db = new MemoryStateDatabase();
  const clock = () => Date.UTC(2026, 10, 25);
  const { address, release } = await seedF3(db, { clock });
  const settings = await db.get<{ schemaVersion: 1; revision: number; classes: Record<string, { maxOperationMicroUsd: number }> }>(operationClassSettingsPath(address.accountId));
  if (settings === null) throw new Error("F3 has no class caps");
  const classes = { ...settings.classes };
  for (const operationClass of ["board-study", "poc-study", "scratch-narration", "temp-score", "model-review", "agent-authoring"]) {
    if (cap === null) delete classes[operationClass]; else classes[operationClass] = { maxOperationMicroUsd: cap };
  }
  await db.transaction(async (tx) => { tx.set(operationClassSettingsPath(address.accountId), { ...settings, revision: settings.revision + 1, classes }); });
  // The media store and the editorial renderer are only checked to be there: the preview reads state and starts nothing.
  const rt = { db, clock, release, leaseMs: 60_000, maxClockSkewMs: 1_000, isProven: () => false, media: {}, ...(options.editorial === undefined ? {} : { editorial: {} }) } as unknown as StudioRuntime;
  return { db, rt, address, release };
}

const person = (world: World) => ({ kind: "person", accountId: world.address.accountId }) as const;

/** Changes every shot, so that no study is current: F3 ships a current study for each shot. */
async function rewordShots(world: World): Promise<void> {
  for (const shotId of ["SH01", "SH02", "SH03", "SH04"]) {
    const shot = await readStudioArtifact(world.db, { ...world.address, artifactId: `shot-contract/${shotId}` });
    if (shot === null || shot.content === null || typeof shot.content !== "object" || Array.isArray(shot.content)) throw new Error(`F3 ${shotId} is missing`);
    await writeStudioArtifact(world.db, { lineage: { from: "human_input" }, ...world.address, artifactId: `shot-contract/${shotId}`, type: "shot-contract", baseRevision: shot.revision.revision, content: { ...shot.content, prompt: `${String(shot.content.prompt)} Slowly.` }, author: person(world), origin: "human_edit", summary: "Reword" });
  }
}

/** The shots a storyboard would sketch that have no current study: the studies the planner has left to make. */
async function shotsNeedingStudies(world: World): Promise<readonly string[]> {
  const state = await loadStudioBindingState(world.db, world.address, world.release);
  if (!state.plan.ok) throw new Error("F3 plan does not compile");
  const plan = state.plan.plan;
  return plan.shots
    .filter((shot) => !plan.prohibitions.some((item) => item.kind === "generated_imagery" && (item.scope === "production" || item.shotId === shot.id)))
    .filter((shot) => !studioArtifactCurrency(state, `board-study/${shot.id}`).current)
    .map((shot) => shot.id);
}

/** Records the owner's acceptance of a stage, as the owner's accept call would. */
async function acceptStage(world: World, stageId: "shot-plan" | "directions"): Promise<void> {
  const { binding } = await readStageBinding(world.db, world.address, loadStudioStageRegistry().byId[stageId], world.release);
  const headPath = studioStageCallsHeadPath(world.address, stageId);
  await world.db.transaction(async (tx) => {
    const head = await tx.get<{ callIds: string[] }>(headPath);
    const call = { schemaVersion: 1, id: "call_seeded", productionId: world.address.productionId, stageId, call: "accept", binding, version: 1, noteIds: [], actor: person(world), createdAt: new Date(world.rt.clock!()).toISOString() };
    tx.set(studioStageCallPath(world.address, stageId, "call_seeded"), call);
    tx.set(headPath, { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: world.address.productionId, stageId, callIds: [...(head?.callIds ?? []), "call_seeded"] });
  });
}

/** F3's narrator has a voice id but names no provider; the speech route needs both. */
async function giveNarratorVoice(world: World): Promise<void> {
  const cast = await readStudioArtifact(world.db, { ...world.address, artifactId: "cast" });
  if (cast === null || cast.content === null || typeof cast.content !== "object" || Array.isArray(cast.content) || !Array.isArray(cast.content.members)) throw new Error("F3 cast is missing");
  const members = cast.content.members.map((member) => ({ ...(member as object), provider: "elevenLabs" }));
  await writeStudioArtifact(world.db, { lineage: { from: "human_input" }, ...world.address, artifactId: "cast", type: "cast", baseRevision: cast.revision.revision, content: { ...cast.content, members }, author: person(world), origin: "human_edit", summary: "Narrator voice" });
}

async function chooseDirection(world: World): Promise<void> {
  const author = person(world);
  await writeStudioArtifact(world.db, { lineage: { from: "human_input" }, ...world.address, artifactId: "premise", type: "premise", baseRevision: null, content: { schemaVersion: 1, statement: "A room changes as the day passes." }, author, origin: "human_edit", summary: "Premise" });
  await writeStudioArtifact(world.db, { lineage: { from: "human_input" }, ...world.address, artifactId: "directions", type: "directions", baseRevision: null, content: { schemaVersion: 1, chosen: "warm", alternatives: { warm: { text: "Warm light across a quiet room." }, cold: { text: "Blue light." } } }, author, origin: "human_edit", summary: "Directions" });
}

test("accepting the shot list prints the most its storyboard studies can cost: admission's ceiling for the studies the planner would make", async () => {
  const world = await seeded(STUDY_CAP);
  const { db, rt, address } = world;
  await rewordShots(world);
  const needed = await shotsNeedingStudies(world);
  expect(needed.length).toBeGreaterThan(1);
  const plans = await studioCallStartPlans(rt, address, "shot-plan");
  expect(plans.accept.operations).toEqual([{ stageId: "storyboard", operationClass: "board-study", quantity: needed.length, attempts: 1 }]);
  expect(plans.sendBack.operations).toEqual([]);
  // Admission's bound for that work: each study at most the class cap, all of it at most the production's headroom.
  const ceiling = await studioClassCeiling(rt, address, plans.accept.operations);
  if (ceiling.kind !== "priced") throw new Error(`expected a priced ceiling, got ${JSON.stringify(ceiling)}`);
  const spend = await readStudioProductionSpend(db, address);
  if (spend.budgetMicros === null) throw new Error("F3 has no production limit");
  expect(ceiling.maximumMicros).toBe(Math.min(STUDY_CAP * needed.length, spend.budgetMicros - spend.spentMicros));
  const starts = await studioCallStarts(rt, address, "shot-plan");
  expect(starts?.sendBack).toBeNull();
  expect(starts?.accept).toEqual({ line: `Accepting starts Storyboard: at most ${studioExactMoney(ceiling.maximumMicros)} on the production owner's keys. ${STUDIO_PRICE_SCOPE}`, links: [] });
  // The preview names the studies the engine then makes: accept for real and ask the planner.
  await acceptStage(world, "shot-plan");
  const real = await planStudioStudies(rt, address, "storyboard");
  if (real.kind !== "jobs") throw new Error(`expected jobs, got ${real.kind}`);
  expect(real.jobs.map((job) => job.input.result.artifactId).sort()).toEqual(needed.map((id) => `board-study/${id}`).sort());
});

test("a shot whose study is current is not priced: accepting starts no study for it", async () => {
  const world = await seeded(STUDY_CAP);
  const { db, rt, address } = world;
  await rewordShots(world);
  const before = await shotsNeedingStudies(world);
  const study = await readStudioArtifact(db, { ...address, artifactId: "board-study/SH01" });
  const shot = await readStudioArtifact(db, { ...address, artifactId: "shot-contract/SH01" });
  const input = studioArtifactInputDigest(await loadStudioBindingState(db, address, world.release), "board-study/SH01");
  if (!study || !shot || !input.ok) throw new Error("F3 SH01 study inputs missing");
  await writeStudioArtifact(db, { lineage: { from: "sources", refs: [{ artifactId: shot.revision.artifactId, revision: shot.revision.revision, digest: shot.revision.digest }] }, ...address, artifactId: "board-study/SH01", type: "board-study", baseRevision: study.revision.revision, content: null, digest: study.revision.digest, author: { kind: "system", component: "fixture" }, origin: "transform", summary: "Current study", inputs: [{ artifactId: shot.revision.artifactId, revision: shot.revision.revision, digest: shot.revision.digest }], inputDigest: input.digest });
  expect(before).toContain("SH01");
  const after = await shotsNeedingStudies(world);
  expect(after).toEqual(before.filter((id) => id !== "SH01"));
  const plans = await studioCallStartPlans(rt, address, "shot-plan");
  expect(plans.accept.operations).toEqual([{ stageId: "storyboard", operationClass: "board-study", quantity: after.length, attempts: 1 }]);
});

test("accepting the chosen direction prints the most its proof-of-concept study can cost: admission's ceiling for that other kind of study", async () => {
  const world = await seeded(STUDY_CAP);
  const { db, rt, address } = world;
  await chooseDirection(world);
  const plans = await studioCallStartPlans(rt, address, "directions");
  expect(plans.accept.operations).toEqual([{ stageId: "proof-of-concept", operationClass: "poc-study", quantity: 1, attempts: 1 }]);
  expect(plans.sendBack.operations).toEqual([]);
  const ceiling = await studioClassCeiling(rt, address, plans.accept.operations);
  if (ceiling.kind !== "priced") throw new Error(`expected a priced ceiling, got ${JSON.stringify(ceiling)}`);
  const spend = await readStudioProductionSpend(db, address);
  if (spend.budgetMicros === null) throw new Error("F3 has no production limit");
  expect(ceiling.maximumMicros).toBe(Math.min(STUDY_CAP, spend.budgetMicros - spend.spentMicros));
  const starts = await studioCallStarts(rt, address, "directions");
  expect(starts?.accept).toEqual({ line: `Accepting starts Proof of concept: at most ${studioExactMoney(ceiling.maximumMicros)} on the production owner's keys. ${STUDIO_PRICE_SCOPE}`, links: [] });
  // Sending the proof of concept back starts nothing until the directions are accepted, and nothing starts without a note.
  expect((await studioCallStarts(rt, address, "proof-of-concept"))?.sendBack ?? null).toBeNull();
  await acceptStage(world, "directions");
  const real = await planStudioStudies(rt, address, "proof-of-concept");
  if (real.kind !== "jobs") throw new Error(`expected a job, got ${real.kind}`);
  expect(real.jobs).toHaveLength(plans.accept.operations[0]!.quantity);
});

test("the storyboard's Send back is priced: its rejection starts a study request, which makes the studies still to make", async () => {
  const world = await seeded(STUDY_CAP);
  const { rt, address } = world;
  await rewordShots(world);
  // Nothing to reject before the shot list is accepted.
  expect((await studioCallStartPlans(rt, address, "storyboard")).sendBack.operations).toEqual([]);
  await acceptStage(world, "shot-plan");
  const needed = await shotsNeedingStudies(world);
  const plans = await studioCallStartPlans(rt, address, "storyboard");
  expect(plans.accept.operations).toEqual([]);
  expect(plans.sendBack.operations).toEqual([{ stageId: "storyboard", operationClass: "board-study", quantity: needed.length, attempts: 1 }]);
  const ceiling = await studioClassCeiling(rt, address, plans.sendBack.operations);
  if (ceiling.kind !== "priced") throw new Error(`expected a priced ceiling, got ${JSON.stringify(ceiling)}`);
  const starts = await studioCallStarts(rt, address, "storyboard");
  expect(starts?.accept).toBeNull();
  expect(starts?.sendBack).toEqual({ line: `Sending it back starts a new version: at most ${studioExactMoney(ceiling.maximumMicros)} on the production owner's keys. ${STUDIO_PRICE_SCOPE}`, links: [] });
});

test("when the limit has less room than the studies' caps allow, the printed amount is the room, as admission's ceiling is", async () => {
  const world = await seeded(50_000_000);
  const { db, rt, address } = world;
  await rewordShots(world);
  const spend = await readStudioProductionSpend(db, address);
  if (spend.budgetMicros === null) throw new Error("F3 has no production limit");
  const room = spend.budgetMicros - spend.spentMicros;
  const plans = await studioCallStartPlans(rt, address, "shot-plan");
  const ceiling = await studioClassCeiling(rt, address, plans.accept.operations);
  if (ceiling.kind !== "priced") throw new Error(`expected a priced ceiling, got ${JSON.stringify(ceiling)}`);
  expect(ceiling.maximumMicros).toBe(room);
  expect((await studioCallStarts(rt, address, "shot-plan"))?.accept?.line).toBe(`Accepting starts Storyboard: at most ${studioExactMoney(room)} on the production owner's keys. ${STUDIO_PRICE_SCOPE}`);
});

test("a cap of $0.040001 prints as $0.040001, the amount admission enforces", async () => {
  const world = await seeded(40_001);
  await rewordShots(world);
  const needed = await shotsNeedingStudies(world);
  const line = (await studioCallStarts(world.rt, world.address, "shot-plan"))?.accept?.line;
  expect(line).toBe(`Accepting starts Storyboard: at most ${studioExactMoney(40_001 * needed.length)} on the production owner's keys. ${STUDIO_PRICE_SCOPE}`);
  expect(line).not.toContain("$0.0401");
});

test("a shot whose generated imagery is prohibited is not priced: the price is for the studies that can be made", async () => {
  const world = await seeded(STUDY_CAP);
  const { db, rt, address } = world;
  await rewordShots(world);
  const all = await shotsNeedingStudies(world);
  const shot = await readStudioArtifact(db, { ...address, artifactId: "shot-contract/SH03" });
  if (shot === null || shot.content === null || typeof shot.content !== "object" || Array.isArray(shot.content)) throw new Error("F3 SH03 is missing");
  await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...address, artifactId: "shot-contract/SH03", type: "shot-contract", baseRevision: shot.revision.revision, content: { ...shot.content, prohibitions: [{ kind: "generated_imagery", detail: "No generated imagery." }] }, author: person(world), origin: "human_edit", summary: "Prohibit imagery" });
  const plans = await studioCallStartPlans(rt, address, "shot-plan");
  expect(all).toContain("SH03");
  expect(plans.accept.operations).toEqual([{ stageId: "storyboard", operationClass: "board-study", quantity: all.length - 1, attempts: 1 }]);
  const ceiling = await studioClassCeiling(rt, address, plans.accept.operations);
  if (ceiling.kind !== "priced") throw new Error(`expected a priced ceiling, got ${JSON.stringify(ceiling)}`);
  expect(ceiling.maximumMicros).toBe(STUDY_CAP * (all.length - 1));
  expect((await studioCallStarts(rt, address, "shot-plan"))?.accept?.line).toBe(`Accepting starts Storyboard: at most ${studioExactMoney(STUDY_CAP * (all.length - 1))} on the production owner's keys. ${STUDIO_PRICE_SCOPE}`);
});

test("a call that starts nothing prints nothing, and an unset cap is never shown as a price", async () => {
  const world = await seeded(null);
  const { rt, address } = world;
  await rewordShots(world);
  expect(await studioCallStarts(rt, address, "premise")).toBeNull();
  const starts = await studioCallStarts(rt, address, "shot-plan");
  expect(starts?.accept?.line).toBe("Accepting starts Storyboard. It cannot start yet: This would go over a spending limit.");
  expect(starts?.accept?.line).not.toContain("at most");
});

/**
 * Every stage of the registry with both calls: the call prints nothing when it starts nothing, and otherwise the amount
 * admission's ceiling gives for exactly the items the enumerator names (groups that cannot start are said to be held, and the
 * rest are summed and held to the production's room). Returns the calls that start something that spends.
 */
async function walkStageCalls(world: World): Promise<string[]> {
  const { db, rt, address } = world;
  const spend = await readStudioProductionSpend(db, address);
  if (spend.budgetMicros === null) throw new Error("F3 has no production limit");
  const room = spend.budgetMicros - spend.spentMicros;
  const spends: string[] = [];
  for (const stage of loadStudioStageRegistry().inPhaseOrder) {
    const plans = await studioCallStartPlans(rt, address, stage.id);
    const starts = await studioCallStarts(rt, address, stage.id);
    for (const [call, work, printed] of [["accept", plans.accept, starts?.accept ?? null], ["send_back", plans.sendBack, starts?.sendBack ?? null]] as const) {
      if (work.operations.length === 0 && work.withheld.length === 0 && work.uncapped.length === 0 && work.agentCeilings.length === 0) {
        expect(printed, `${stage.id} ${call}`).toEqual(isStudioEditorialStage(stage.id) && call === "send_back"
          ? { line: "Sending it back starts no hosted work.", links: [] } : null);
        continue;
      }
      expect(work.operations.every((item) => item.quantity > 0 && item.attempts >= 1), `${stage.id} ${call}`).toBe(true);
      const groups = new Map<string, (typeof work.operations)[number][]>();
      for (const item of work.operations) groups.set(`${item.stageId}/${item.operationClass}`, [...(groups.get(`${item.stageId}/${item.operationClass}`) ?? []), item]);
      let total = 0;
      let priced = 0;
      let held = 0;
      for (const items of groups.values()) {
        const ceiling = await studioClassCeiling(rt, address, items);
        if (ceiling.kind === "priced") { total += ceiling.maximumMicros; priced += 1; } else held += 1;
      }
      if (work.withheld.length > 0) expect(printed?.line, `${stage.id} ${call}`).not.toContain("at most");
      // A group that cannot start (Narration, Music or Sound effects with no cap of its own set here) is said to be held after the amount of the rest.
      else if (priced > 0 && held > 0) {
        expect(printed?.line, `${stage.id} ${call}`).toContain(`at most ${studioExactMoney(Math.min(total, room))} on the production owner's keys. Some work cannot start yet:`);
      } else if (priced > 0) expect(printed?.line, `${stage.id} ${call}`).toContain(`at most ${studioExactMoney(Math.min(total, room))} on the production owner's keys. ${STUDIO_PRICE_SCOPE}`);
      else expect(printed?.line, `${stage.id} ${call}`).toContain("It cannot start yet");
      spends.push(`${stage.id}:${call}`);
    }
  }
  return spends.sort();
}

test("for every stage call, what is printed is admission's ceiling for what the call starts, or nothing when it starts nothing", async () => {
  const world = await seeded(STUDY_CAP);
  await rewordShots(world);
  await chooseDirection(world);
  await acceptStage(world, "shot-plan");
  await acceptStage(world, "directions");
  // The calls that start paid work, every one of them: the three ordinary calls, the storyboard's rejection, and the screening, whose
  // decision prices the music cues it unlocks (the audio is made under the price that decision confirms).
  expect(await walkStageCalls(world)).toEqual(["directions:accept", "screening:accept", "shot-plan:accept", "storyboard:send_back"]);
});

test("with the studio running the agent work and an animatic to buy for, every stage call still prints exactly the ceiling of what it starts", async () => {
  const world = await seeded(STUDY_CAP, { editorial: true });
  await hosted(world);
  await rewordShots(world);
  await chooseDirection(world);
  await giveNarratorVoice(world);
  await acceptStage(world, "shot-plan");
  await acceptStage(world, "directions");
  const spends = await walkStageCalls(world);
  // The study calls and the greenlight, which now also buys the animatic's sources and reads the studies it starts.
  expect(spends).toEqual(expect.arrayContaining(["directions:accept", "shot-plan:accept", "storyboard:accept", "storyboard:send_back"]));
});

async function hosted(world: World): Promise<void> {
  await setAgentExecutor(world.rt, world.address, { person: person(world), executor: "studio", expectedRevision: 0 });
}

test("a call that starts studies is priced for the reads of those studies, which the engine queues when each study finishes", async () => {
  const world = await seeded(STUDY_CAP);
  await hosted(world);
  await rewordShots(world);
  const needed = await shotsNeedingStudies(world);
  // Accepting the shot list: one read of each new storyboard study, at every attempt a read is allowed.
  const board = await studioCallStartPlans(world.rt, world.address, "shot-plan");
  expect(board.accept.operations).toEqual(expect.arrayContaining([
    { stageId: "storyboard", operationClass: "board-study", quantity: needed.length, attempts: 1 },
    { stageId: "storyboard", operationClass: "model-review", quantity: needed.length, attempts: AGENT_WORK_ATTEMPT_LIMIT },
  ]));
  // Accepting the directions: the one proof-of-concept study and its read.
  await chooseDirection(world);
  const concept = await studioCallStartPlans(world.rt, world.address, "directions");
  expect(concept.accept.operations).toEqual(expect.arrayContaining([
    { stageId: "proof-of-concept", operationClass: "poc-study", quantity: 1, attempts: 1 },
    { stageId: "proof-of-concept", operationClass: "model-review", quantity: 1, attempts: AGENT_WORK_ATTEMPT_LIMIT },
  ]));
  // With a connected assistant as executor no read spends.
  await setAgentExecutor(world.rt, world.address, { person: person(world), executor: "assistant", expectedRevision: 1 });
  const free = await studioCallStartPlans(world.rt, world.address, "shot-plan");
  expect(free.accept.operations.some((item) => item.operationClass === "model-review")).toBe(false);
});

test("the storyboard's greenlight is priced for the scratch narration and temporary score the animatic then buys, and no call is while the greenlight does not stand", async () => {
  const world = await seeded(STUDY_CAP, { editorial: true });
  await chooseDirection(world);
  await giveNarratorVoice(world);
  // F3's script has one line with a start frame, and no scratch audio: one narration and the score.
  const accepted = await studioCallStartPlans(world.rt, world.address, "storyboard");
  expect(accepted.accept.operations).toEqual(expect.arrayContaining([
    { stageId: "animatic", operationClass: "scratch-narration", quantity: 1, attempts: 1 },
    { stageId: "animatic", operationClass: "temp-score", quantity: 1, attempts: 1 },
  ]));
  // The rejection stands the greenlight down: it buys no audio. Another stage's call starts none while no greenlight stands.
  expect(accepted.sendBack.operations.some((item) => item.stageId === "animatic")).toBe(false);
  expect((await studioCallStartPlans(world.rt, world.address, "premise")).accept.operations.some((item) => item.stageId === "animatic")).toBe(false);
  // Without a renderer there is no animatic to buy sources for.
  const bare = await seeded(STUDY_CAP);
  await chooseDirection(bare);
  await giveNarratorVoice(bare);
  expect((await studioCallStartPlans(bare.rt, bare.address, "storyboard")).accept.operations.some((item) => item.stageId === "animatic")).toBe(false);
});

test("the stage view's call data carries the same plain words about what the price does not cover as the starts line", async () => {
  const world = await seeded(STUDY_CAP);
  await rewordShots(world);
  await world.db.transaction(async (tx) => { tx.set(studioTitlePath(world.address.accountId, world.address.productionId), { format: STUDIO_TITLE_FORMAT, title: "Test production" }); });
  const view = await readStudioStageView(world.rt, world.address, { kind: "person", accountId: world.address.accountId }, "shot-plan", { reads: { release: world.release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" });
  if (view.call.kind !== "decide") throw new Error(`expected a call to decide, got ${view.call.kind}`);
  const line = view.call.starts?.accept?.line ?? "";
  expect(line).toContain("at most");
  expect(line).toEndWith(STUDIO_PRICE_SCOPE);
  expect(line).toContain(STUDIO_PRICE_COVERS);
  // The sentence names only separately authorized work: Resume keeps the budget of the call that requested a study, so it is not named.
  expect(line).toContain("It does not cap work you authorize separately");
  expect(line).not.toMatch(/resume/i);
  // The same line is what the call's price digest binds, so the words cannot differ from what a call was confirmed on.
  expect(view.call.startsDigest).toBeDefined();
});
