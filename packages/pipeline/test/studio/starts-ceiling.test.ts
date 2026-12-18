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
import { planStudioAnimaticSources, planStudioStudies } from "../../src/hosted/studio/intent-generation.ts";
import { STUDIO_STAGE_CALL_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import { studioClassCeiling } from "../../src/hosted/studio/spend.ts";
import { readStageBinding, studioStageCallPath, studioStageCallsHeadPath } from "../../src/hosted/studio/stage-calls.ts";
import { AGENT_WORK_ATTEMPT_LIMIT } from "../../src/hosted/studio/agent-answers.ts";
import { setAgentExecutor } from "../../src/hosted/studio/agent-executor.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { readStudioProductionSpend, readStudioStageView, studioExactMoney } from "../../src/hosted/studio/stage-view.ts";
import { studioCallStartPlans, studioCallStarts, studioCallStartsDetailed } from "../../src/hosted/studio/starts.ts";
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
async function giveNarratorVoice(world: World, model?: string): Promise<void> {
  const cast = await readStudioArtifact(world.db, { ...world.address, artifactId: "cast" });
  if (cast === null || cast.content === null || typeof cast.content !== "object" || Array.isArray(cast.content) || !Array.isArray(cast.content.members)) throw new Error("F3 cast is missing");
  const members = cast.content.members.map((member) => ({ ...(member as object), provider: "elevenLabs", ...(model === undefined ? {} : { model }) }));
  await writeStudioArtifact(world.db, { lineage: { from: "human_input" }, ...world.address, artifactId: "cast", type: "cast", baseRevision: cast.revision.revision, content: { ...cast.content, members }, author: person(world), origin: "human_edit", summary: "Narrator voice" });
}

async function chooseDirection(world: World): Promise<void> {
  const author = person(world);
  await writeStudioArtifact(world.db, { lineage: { from: "human_input" }, ...world.address, artifactId: "premise", type: "premise", baseRevision: null, content: { schemaVersion: 1, statement: "A room changes as the day passes." }, author, origin: "human_edit", summary: "Premise" });
  await writeStudioArtifact(world.db, { lineage: { from: "human_input" }, ...world.address, artifactId: "directions", type: "directions", baseRevision: null, content: { schemaVersion: 1, chosen: "warm", alternatives: { warm: { text: "Warm light across a quiet room." }, cold: { text: "Blue light." } } }, author, origin: "human_edit", summary: "Directions" });
}

test("prospective judged requests appear once each in the accepted price", async () => {
  const { rt, address } = await seeded(STUDY_CAP);
  const priced = [
    { stageId: "shot-plan", operationClass: "gate-instrument", subject: "request/one", quantity: 1, attempts: 2, state: "priced", maximumMicros: 100 },
    { stageId: "shot-plan", operationClass: "gate-instrument", subject: "request/two", quantity: 1, attempts: 2, state: "priced", maximumMicros: 200 },
  ] as const;
  const detail = await studioCallStartsDetailed(rt, address, "shot-plan", undefined, { kind: "complete" }, undefined, priced);
  expect(detail?.pricedWork?.accept.items.filter((item) => item.operationClass === "gate-instrument")).toEqual([...priced]);
  expect(detail?.ceilings.accept).toBe(300);
  expect(detail?.starts.accept?.line).toContain(studioExactMoney(300));
  await expect(studioCallStartsDetailed(rt, address, "shot-plan", undefined, { kind: "complete" }, undefined, [priced[0], priced[0]])).rejects.toThrow("duplicate prospective gate price");
});

test("accepting the shot list prints the most its storyboard studies can cost: admission's ceiling for the studies the planner would make", async () => {
  const world = await seeded(STUDY_CAP);
  const { db, rt, address } = world;
  await rewordShots(world);
  const needed = await shotsNeedingStudies(world);
  expect(needed.length).toBeGreaterThan(1);
  const plans = await studioCallStartPlans(rt, address, "shot-plan");
  // C-A: one identified item per study, rather than one grouped count.
  expect(plans.accept.operations).toEqual(needed.map((id) => ({ stageId: "storyboard", operationClass: "board-study", subject: `board-study/${id}`, quantity: 1, attempts: 1 })));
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
  // C-A: the remaining study items retain their subjects.
  expect(plans.accept.operations).toEqual(after.map((id) => ({ stageId: "storyboard", operationClass: "board-study", subject: `board-study/${id}`, quantity: 1, attempts: 1 })));
});

test("accepting the chosen direction prints the most its proof-of-concept study can cost: admission's ceiling for that other kind of study", async () => {
  const world = await seeded(STUDY_CAP);
  const { db, rt, address } = world;
  await chooseDirection(world);
  const plans = await studioCallStartPlans(rt, address, "directions");
  // C-A: the proof-of-concept item names the study.
  expect(plans.accept.operations).toEqual([{ stageId: "proof-of-concept", operationClass: "poc-study", subject: "poc-study/1", quantity: 1, attempts: 1 }]);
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
  // C-A: each replacement study has its own subject.
  expect(plans.sendBack.operations).toEqual(needed.map((id) => ({ stageId: "storyboard", operationClass: "board-study", subject: `board-study/${id}`, quantity: 1, attempts: 1 })));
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
  // C-A: the prohibited subject is absent from the individual study items.
  expect(plans.accept.operations).toEqual(all.filter((id) => id !== "SH03").map((id) => ({ stageId: "storyboard", operationClass: "board-study", subject: `board-study/${id}`, quantity: 1, attempts: 1 })));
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
  // C-A: each study is itemised; the read forecast retains its independent count.
  expect(board.accept.operations).toEqual(expect.arrayContaining([
    ...needed.map((id) => ({ stageId: "storyboard", operationClass: "board-study", subject: `board-study/${id}`, quantity: 1, attempts: 1 })),
    { stageId: "storyboard", operationClass: "model-review", quantity: needed.length, attempts: AGENT_WORK_ATTEMPT_LIMIT },
  ]));
  // Accepting the directions: the one proof-of-concept study and its read.
  await chooseDirection(world);
  const concept = await studioCallStartPlans(world.rt, world.address, "directions");
  expect(concept.accept.operations).toEqual(expect.arrayContaining([
    { stageId: "proof-of-concept", operationClass: "poc-study", subject: "poc-study/1", quantity: 1, attempts: 1 },
    { stageId: "proof-of-concept", operationClass: "model-review", quantity: 1, attempts: AGENT_WORK_ATTEMPT_LIMIT },
  ]));
  // With a connected assistant as executor no read spends.
  await setAgentExecutor(world.rt, world.address, { person: person(world), executor: "assistant", expectedRevision: 1 });
  const free = await studioCallStartPlans(world.rt, world.address, "shot-plan");
  expect(free.accept.operations.some((item) => item.operationClass === "model-review")).toBe(false);
});

test("the scratch narration priced for the storyboard uses the model shown on People", async () => {
  const world = await seeded(STUDY_CAP, { editorial: true });
  await chooseDirection(world);
  await giveNarratorVoice(world, "eleven_v4");
  await world.db.transaction(async (tx) => { tx.set(studioTitlePath(world.address.accountId, world.address.productionId), { format: STUDIO_TITLE_FORMAT, title: "Harbor reading" }); });
  const people = await readStudioStageView(world.rt, world.address, person(world), "people", { reads: { release: world.release, agentGrants: [] }, hasPasskey: false, timeZone: "UTC" });
  expect(JSON.stringify(people.made)).toContain("eleven_v4");
  const made = await planStudioAnimaticSources(world.rt, world.address, { pricing: true });
  if (made.kind !== "jobs") throw new Error(`expected pending narration, got ${made.kind}`);
  expect(made.jobs.find(({ input }) => input.operationClass === "scratch-narration")?.input.pin).toEqual({ provider: "elevenLabs", model: "eleven_v4" });
  expect(made.jobs.find(({ input }) => input.operationClass === "temp-score")?.input.pin).toBeNull();
});

test("the storyboard's greenlight is priced for the scratch narration and temporary score the animatic then buys, and no call is while the greenlight does not stand", async () => {
  const world = await seeded(STUDY_CAP, { editorial: true });
  await chooseDirection(world);
  await giveNarratorVoice(world);
  // F3's script has one line with a start frame, and no scratch audio: one narration and the score.
  const accepted = await studioCallStartPlans(world.rt, world.address, "storyboard");
  expect(accepted.accept.operations).toEqual(expect.arrayContaining([
    expect.objectContaining({ stageId: "animatic", operationClass: "scratch-narration", subject: expect.stringMatching(/^scratch-narration\//), quantity: 1, attempts: 1 }),
    { stageId: "animatic", operationClass: "temp-score", subject: "temp-score", quantity: 1, attempts: 1 },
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

import { hostedActionPath, hostedProductionPath, type Production } from "../../src/hosted/production-state.ts";
import { newStudioCallBudget, readStudioCallBudget, studioCallBudgetId, studioCallBudgetRoom } from "../../src/hosted/studio/call-budget.ts";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import { STUDIO_STAGE_NOTE_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import { openStudioReviewVersion, studioRoundArtifactDigest } from "../../src/hosted/studio/review.ts";
import { studioStageNotePath, studioStageNotesHeadPath } from "../../src/hosted/studio/stage-calls.ts";

test("picture stage prices match their saved ceiling and the room admission reads", async () => {
  const world = await seeded(STUDY_CAP);
  const { db, rt, address } = world;
  const generated = ["SH02", "SH03", "SH04"];
  const gate = { rubricDigest: studioDigest("rubric"), configDigest: studioDigest("config"), controlDigest: studioDigest("control"), implementationDigest: studioDigest("implementation") };
  const items = generated.map((shotId) => {
    const binding = { artifactDigest: studioDigest({ still: shotId }), inputDigest: studioDigest({ input: shotId }), ...gate };
    return { shotId, stillDigest: binding.artifactDigest, contractDigest: studioDigest({ contract: shotId }), canonRefsDigest: studioDigest({ canon: shotId }), binding };
  });
  const binding = { artifactDigest: studioRoundArtifactDigest(items), inputDigest: studioDigest(items.map((item) => item.binding)), ...gate };
  const production = await db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  if (!production) throw new Error("F3 production missing");
  await openStudioReviewVersion(db, address, { stage: "still", round: items, binding, eligibleReviewersByRole: {}, viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: production.revision }, { clock: rt.clock! });
  const references = await readStageBinding(db, address, loadStudioStageRegistry().byId.references, world.release);
  await db.transaction(async (tx) => {
    const callId = "call_picture_references";
    tx.set(studioStageCallPath(address, "references", callId), { schemaVersion: 1, id: callId, productionId: address.productionId, stageId: "references", call: "accept", binding: references.binding, version: 1, noteIds: [], actor: person(world), createdAt: new Date(rt.clock!()).toISOString() });
    tx.set(studioStageCallsHeadPath(address, "references"), { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: address.productionId, stageId: "references", callIds: [callId] });
  });
  for (const stageId of ["takes", "shot-review"] as const) {
    const before = await studioCallStartPlans(rt, address, stageId);
    expect(before.sendBack.operations.some((item) => item.operationClass === "shot-video")).toBe(false);
    const shotId = "SH02", id = `note_${stageId}_${shotId}`;
    await db.transaction(async (tx) => {
      tx.set(studioStageNotePath(address, stageId, id), { schemaVersion: 1, id, productionId: address.productionId, stageId, madeOn: { version: 1, bindingDigest: studioDigest({ stageId }) }, anchor: { kind: "object", objectId: shotId, digest: studioDigest({ shotId }) }, author: person(world), body: `Change ${shotId}.`, createdAt: new Date(rt.clock!()).toISOString() });
      tx.set(studioStageNotesHeadPath(address, stageId), { format: STUDIO_STAGE_NOTE_HEAD_FORMAT, productionId: address.productionId, stageId, notes: [{ id, answer: false, withdrawal: false }] });
    });
  }
  for (const [stageId, call, klass] of [
    ["sources", "accept", "shot-video"], ["takes", "sendBack", "shot-video"],
    ["shot-review", "sendBack", "shot-video"], ["screening", "accept", "shot-still"],
  ] as const) {
    const plans = await studioCallStartPlans(rt, address, stageId);
    const work = plans[call];
    expect(work.operations.some((item) => item.operationClass === klass), `${stageId} names picture work`).toBe(true);
    const detail = await studioCallStartsDetailed(rt, address, stageId);
    const printed = detail?.ceilings[call];
    if (typeof printed !== "number") throw new Error(`${stageId} has no finite printed price`);
    expect(detail?.starts[call]?.line).toContain(`at most ${studioExactMoney(printed)}`);
    const groups = new Map<string, typeof work.operations[number][]>();
    for (const item of work.operations) {
      const key = `${item.stageId}/${item.operationClass}`;
      groups.set(key, [...(groups.get(key) ?? []), item]);
    }
    let expected = 0;
    for (const group of groups.values()) {
      const price = await studioClassCeiling(rt, address, group);
      if (price.kind === "priced") expected += price.maximumMicros;
    }
    const spend = await readStudioProductionSpend(db, address);
    if (spend.budgetMicros === null) throw new Error("F3 production has no budget");
    expect(printed).toBe(Math.min(expected, spend.budgetMicros - spend.spentMicros));
    // Seed the value an owner act records, then exercise the same budget lookup admission uses.
    const budgetId = studioCallBudgetId(stageId === "takes" ? "stage_call" : "decision", `picture_${stageId}`);
    const saved = newStudioCallBudget(address, budgetId, printed), actionId = `picture_${stageId}`;
    await db.transaction(async (tx) => { tx.create(saved.path, saved.value); tx.create(hostedActionPath(address.accountId, actionId), { spendBudgetId: budgetId }); });
    expect((await readStudioCallBudget(db, address, budgetId))?.ceilingMicros).toBe(printed);
    expect(await studioCallBudgetRoom(db, address, actionId)).toEqual({ budgetId, ceilingMicros: printed, remainingMicros: printed });
  }
});

import { noteStates, readStageCalls, readStageCallsHead, readStageNotes, readStageNotesHead, readStageNoteSends, recordStageCall, stageCallFence, stageCallState, stageViewDigest } from "../../src/hosted/studio/stage-calls.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../src/hosted/artifact-grants.ts";

test("a Takes send-back records the printed amount for the room admission reads", async () => {
  const world = await seeded(STUDY_CAP);
  const { db, rt, address } = world;
  const digest = studioDigest("takes-reel");
  await db.transaction(async (tx) => {
    tx.create(hostedArtifactPath(address.accountId, digest), { digest, mediaType: "video/mp4", bytes: 1, verifiedAtMs: rt.clock!() });
    tx.create(hostedArtifactProductionGrantPath(address.accountId, digest, address.productionId), { digest, productionId: address.productionId });
  });
  await writeStudioArtifact(db, {
    lineage: { from: "no_recording_content" }, ...address, artifactId: "reel/takes", type: "takes-reel", baseRevision: null, content: null,
    digest, inputs: [], inputDigest: studioDigest("takes-input"),
    author: { kind: "system", component: "test" }, origin: "transform", summary: "Takes reel"
  }, { clock: rt.clock! });
  const stage = loadStudioStageRegistry().byId.takes;
  const { binding, source } = await readStageBinding(db, address, stage, world.release);
  const noteId = "note_takes_SH02";
  await db.transaction(async (tx) => {
    tx.set(studioStageNotePath(address, "takes", noteId), {
      schemaVersion: 1, id: noteId, productionId: address.productionId, stageId: "takes",
      madeOn: { version: 1, bindingDigest: binding.digest }, anchor: { kind: "object", objectId: "SH02", digest: studioDigest("SH02") },
      author: person(world), body: "Change SH02.", createdAt: new Date(rt.clock!()).toISOString()
    });
    tx.set(studioStageNotesHeadPath(address, "takes"), { format: STUDIO_STAGE_NOTE_HEAD_FORMAT, productionId: address.productionId, stageId: "takes", notes: [{ id: noteId, answer: false, withdrawal: false }] });
  });
  const callsHead = await readStageCallsHead(db, address, "takes"), notesHead = await readStageNotesHead(db, address, "takes");
  const calls = await readStageCalls(db, address, "takes", callsHead), records = await readStageNotes(db, address, "takes", notesHead);
  const notes = noteStates(records, await readStageNoteSends(db, address, "takes", calls));
  const current = stageCallState(calls, binding.digest);
  const status = { stamp: "waiting_human", word: "Waiting for you" };
  const view = {
    stageId: "takes" as const, decisionStage: false, waiting: true, version: 1, binding,
    viewDigest: stageViewDigest({ binding, status, notes, current, decisionViewDigest: null }),
    fence: stageCallFence(binding, callsHead, notesHead, source)
  };
  const detail = await studioCallStartsDetailed(rt, address, "takes");
  const amount = detail?.ceilings.sendBack;
  if (typeof amount !== "number") throw new Error("Takes send-back has no finite price");
  expect(detail?.starts.sendBack?.line).toContain(`at most ${studioExactMoney(amount)}`);
  // C-C: a call records the itemised work the owner priced.
  const { callId } = await recordStageCall(rt, address, { person: person(world), call: "send_back", view, clientViewDigest: view.viewDigest, ceilingMicros: amount, pricedItems: detail?.pricedWork?.sendBack.items ?? [] });
  const budgetId = studioCallBudgetId("stage_call", callId);
  expect((await readStudioCallBudget(db, address, budgetId))?.ceilingMicros).toBe(amount);
  // C-C: the stage-call writer preserves the priced shot and its operation count.
  expect(await readStudioCallBudget(db, address, budgetId)).toMatchObject({
    items: detail?.pricedWork?.sendBack.items,
    allowance: [{ operationClass: "shot-video", operations: 1, used: 0 }],
  });
  await db.transaction(async (tx) => tx.create(hostedActionPath(address.accountId, "take-started-by-call"), { spendBudgetId: budgetId }));
  expect(await studioCallBudgetRoom(db, address, "take-started-by-call")).toEqual({ budgetId, ceilingMicros: amount, remainingMicros: amount });
});

import { studioPrepareStageDecision, studioRecordStageDecision } from "../../src/hosted/studio/front-door.ts";
import { advanceStudioProduction } from "../../src/hosted/studio/production-work.ts";
import { readStudioStageCallView } from "../../src/hosted/studio/stage-view.ts";
import { ACCOUNT as F3_ACCOUNT, ADDRESS as F3_ADDRESS, CREDENTIAL, verifier } from "./fixtures/produce-flow.ts";
import { acceptStage as acceptProductionStage, DEPS, driveStudioProduction, makeAll, ownedWorld, runAction } from "./fixtures/l-prod-world.ts";

test("a Sources decision records its printed ceiling and the take action inherits its admission room", async () => {
  const world = await ownedWorld();
  const { db, rt, owner, release } = world;
  await acceptProductionStage(db, "references");
  await acceptProductionStage(db, "shot-plan");
  const stills = await makeAll(world, DEPS);
  expect(stills.filter((item) => item.artifact === "shot-still")).toHaveLength(4);
  const options = { reads: { release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" };
  const detail = await studioCallStartsDetailed(rt, F3_ADDRESS, "sources");
  const amount = detail?.ceilings.accept;
  if (typeof amount !== "number") throw new Error("Sources has no finite price");
  expect(detail?.starts.accept?.line).toContain(`at most ${studioExactMoney(amount)}`);
  const view = await readStudioStageCallView(rt, F3_ADDRESS, owner, "sources", options);
  const prepared = await studioPrepareStageDecision(rt, F3_ADDRESS, { person: owner, stageId: "sources", call: "accept", viewDigest: view.viewDigest, ...(view.startsDigest === undefined ? {} : { startsDigest: view.startsDigest }) }, options);
  const recorded = await studioRecordStageDecision(rt, F3_ADDRESS, { person: owner, stageId: "sources", challengeId: prepared.challengeId, response: { challengeId: prepared.challengeId, credentialId: CREDENTIAL } }, { verifier });
  const budgetId = studioCallBudgetId("decision", prepared.challengeId);
  expect((await readStudioCallBudget(db, F3_ADDRESS, budgetId))?.ceilingMicros).toBe(amount);
  const act = { kind: "decision" as const, stageId: "sources" as const, decisionIds: recorded.decisionIds };
  const first = await advanceStudioProduction(rt, F3_ADDRESS, act, DEPS);
  expect(first.enqueued).toHaveLength(1);
  const free = await db.get<{ id: string; spendBudgetId?: string; payload: { artifact: string; mode: string } }>(hostedActionPath(F3_ACCOUNT, first.enqueued[0]!));
  expect(free?.payload).toMatchObject({ artifact: "take", mode: "transform" });
  expect(free?.spendBudgetId).toBeUndefined();
  expect((await runAction(db, world.runtime, first.enqueued[0]!)).outcome.outcome).toBe("result");
  const stepped = await driveStudioProduction(world, DEPS, act);
  const actions = await Promise.all(stepped.enqueued.map((id) => db.get<{ id: string; spendBudgetId?: string }>(hostedActionPath(F3_ACCOUNT, id))));
  const action = actions.find((item) => item?.spendBudgetId === budgetId);
  if (!action) throw new Error(`Sources decision did not enqueue a generated take under its price: ${JSON.stringify(stepped)}`);
  expect(await studioCallBudgetRoom(db, F3_ADDRESS, action.id)).toEqual({ budgetId, ceilingMicros: amount, remainingMicros: amount });
});

import type { StudioPolicySnapshot } from "../../../core/src/studio/policy.ts";
import { studioAccessOf, studioInvitationPath, studioMemberIndexPath } from "../../src/hosted/studio/access.ts";
import { INTENT_UNIT, studioPolicyPath } from "../../src/hosted/studio/contract.ts";
import { openStudioIntentReview } from "../../src/hosted/studio/controller.ts";
import { openStudioScreening } from "../../src/hosted/studio/screening.ts";
import { confirmStudioDecisionPrice } from "../../src/hosted/studio/decision-price.ts";
import { planStudioInvitation, studioInvitationIndexPath, studioInviteeIndexPath } from "../../src/hosted/studio/invitations.ts";
import { readScopedStudioStageView } from "../../src/hosted/studio/scope.ts";
import { APPROVER, OPTIONS as F3_OPTIONS, RoutedTransport, SCREENER, clock as f3Clock, decide, opening, runGate, runtimeOf, seedWorld } from "./fixtures/produce-flow.ts";
import { spend, studioRuntime, variedStills } from "./fixtures/l-prod-world.ts";
import { createHash } from "node:crypto";

test("a screening decision records its printed ceiling and the still action inherits its admission room", async () => {
  const { db, release } = await seedWorld({ ownerAccountId: F3_ACCOUNT });
  const owner = { kind: "person", accountId: F3_ACCOUNT } as const, ownerEmail = "owner@example.test", memberEmail = "screener@example.test";
  await db.transaction(async (tx) => {
    tx.set(`studioAccounts/${F3_ACCOUNT}`, { format: "studio-account-v1", email: ownerEmail });
    tx.set(studioTitlePath(F3_ACCOUNT, F3_ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "Screening price" });
  });
  const production = await db.get<Production>(hostedProductionPath(F3_ACCOUNT, F3_ADDRESS.productionId));
  const state = production?.state;
  if (state === null || typeof state !== "object" || Array.isArray(state) || typeof state.policyVersion !== "number") throw new Error("policy version missing");
  const policyPath = studioPolicyPath(F3_ACCOUNT, F3_ADDRESS.productionId, state.policyVersion);
  const original = await db.get<StudioPolicySnapshot>(policyPath);
  if (original === null) throw new Error("policy missing");
  const policy = { ...original, memberships: original.memberships.filter((grant) => grant.principal.kind !== "person" || grant.principal.accountId !== SCREENER.accountId) };
  const invitationId = "inv_screening_ceiling";
  const invitation = planStudioInvitation({ address: F3_ADDRESS, owner, ownerEmail, email: memberEmail, role: "screener", accountId: SCREENER.accountId, invitationId, policy, invitations: [], createdAt: new Date(f3Clock()).toISOString() });
  await db.transaction(async (tx) => {
    tx.set(policyPath, { ...policy, memberships: invitation.memberships });
    tx.set(studioInvitationPath(F3_ADDRESS, invitationId), invitation.invitation);
    tx.set(studioInvitationIndexPath(F3_ADDRESS), { ids: [invitationId] });
    tx.set(studioMemberIndexPath(SCREENER.accountId), { format: "studio-member-v1", productions: [{ ownerAccountId: F3_ACCOUNT, productionId: F3_ADDRESS.productionId, invitationId, role: "screener" }] });
    tx.set(studioInviteeIndexPath(memberEmail), { format: "studio-invitee-v1", entries: [{ ownerAccountId: F3_ACCOUNT, productionId: F3_ADDRESS.productionId, invitationId }] });
    tx.set(`studioAccounts/${SCREENER.accountId}`, { format: "studio-account-v1", email: memberEmail });
  });
  const access = await studioAccessOf(db, { accountId: SCREENER.accountId, email: memberEmail }, F3_ADDRESS.productionId);
  const animatic = await readStudioArtifact(db, { ...F3_ADDRESS, artifactId: "animatic" });
  if (!animatic) throw new Error("animatic missing");
  const source = {
    schemaVersion: 1, productionId: F3_ADDRESS.productionId, stageId: "animatic", version: 1, label: "Version 1", title: "Animatic",
    rate: 30, frames: 30, programs: [{ key: "DEFAULT_MEDIA", digest: animatic.revision.digest, mediaType: "video/mp4" }], tracks: [], markers: [], joins: null
  };
  const sourceBytes = Buffer.from(JSON.stringify(source)), sourceDigest = `sha256:${createHash("sha256").update(sourceBytes).digest("hex")}`;
  const base = studioRuntime(db, release);
  const rt = {
    ...base, media: {
      ...base.media, store: {
        stat: async (_address: unknown, digest: string) => digest === sourceDigest ? { digest, bytes: sourceBytes.length, mediaType: "application/json", durationSeconds: null } : null,
        readRange: async (_address: unknown, digest: string, range: { start: number; end: number }) => digest === sourceDigest ? sourceBytes.subarray(range.start, range.end + 1) : null,
      }
    }
  } as unknown as StudioRuntime;
  const options = { reads: { release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" };
  for (const [gate, authority] of [["plan", "instrument"], ["plan", "agent"], ["board", "instrument"], ["animatic", "instrument"], ["greenlight", "instrument"]] as const) await runGate(db, release, INTENT_UNIT, gate, authority);
  const board = await openStudioIntentReview(db, F3_ADDRESS, "board", opening(release, owner), F3_OPTIONS);
  await decide(db, release, APPROVER, board.version, { decision: { value: "approve" } });
  await runGate(db, release, INTENT_UNIT, "screening", "instrument");
  await acceptProductionStage(db, "references");
  const copy = studioDigest("screening review copy");
  const mediaId = `rm_${createHash("sha256").update(`review-h264-v1\n${sourceDigest}`).digest("hex").slice(0, 40)}`;
  const root = hostedProductionPath(F3_ACCOUNT, F3_ADDRESS.productionId), at = new Date(f3Clock()).toISOString();
  await db.transaction(async (tx) => {
    tx.set(`${root}/reviewMedia/${mediaId}`, { schemaVersion: 1, id: mediaId, productionId: F3_ADDRESS.productionId, stageId: "animatic", version: 1, sourceDigest, profile: "review-h264-v1", requestedAt: at, requestedBy: null });
    tx.set(`${root}/reviewMedia/${mediaId}/state/current`, {
      schemaVersion: 1, state: "finished", attempt: 1, runner: null, leaseUntil: null, updatedAt: at, failure: null,
      outputs: { rate: 30, frames: 30, timeline: { digest: studioDigest("screening timeline"), bytes: 50 }, proxies: [{ key: "DEFAULT_MEDIA", digest: copy, bytes: 50, mediaType: "video/mp4", frames: 30, width: 320, height: 180, audio: true, keyframeInterval: 15, bFrames: 0, moovFirst: true }], windows: [], tool: { name: "ffmpeg", version: "fixture" }, preview: null, strip: null }
    });
    tx.set(`${root}/reviewMediaIndex/animatic/versions/${String(1).padStart(20, "0")}`, { schemaVersion: 1, id: mediaId });
  });
  await openStudioScreening(rt, F3_ADDRESS);
  const detail = await studioCallStartsDetailed(rt, F3_ADDRESS, "screening"), amount = detail?.ceilings.accept;
  if (typeof amount !== "number") throw new Error("screening has no finite price");
  expect(detail?.starts.accept?.line).toContain(`at most ${studioExactMoney(amount)}`);
  const grants = async () => [];
  const before = await readScopedStudioStageView(rt, access, "screening", options, grants);
  expect(before.call).toMatchObject({ kind: "decide", accept: { enabled: true } });
  await expect(studioPrepareStageDecision(rt, F3_ADDRESS, { person: SCREENER, stageId: "screening", call: "accept", viewDigest: before.viewDigest, access, ownerAgentGrants: grants }, options)).rejects.toMatchObject({ code: "price_unconfirmed" });
  const shown = await readStudioStageCallView(rt, F3_ADDRESS, owner, "screening", options);
  if (shown.startsDigest === undefined) throw new Error("screening starts digest missing");
  const confirmed = await confirmStudioDecisionPrice(rt, F3_ADDRESS, { person: owner, stageId: "screening", call: "accept", choice: null, viewDigest: shown.viewDigest, startsDigest: shown.startsDigest, options });
  expect(confirmed.ceilingMicros).toBe(amount);
  const member = await readScopedStudioStageView(rt, access, "screening", options, grants);
  const prepared = await studioPrepareStageDecision(rt, F3_ADDRESS, { person: SCREENER, stageId: "screening", call: "accept", viewDigest: member.viewDigest, access, ownerAgentGrants: grants }, options);
  const recorded = await studioRecordStageDecision(rt, F3_ADDRESS, { person: SCREENER, stageId: "screening", challengeId: prepared.challengeId, response: { challengeId: prepared.challengeId, credentialId: CREDENTIAL }, access }, { verifier });
  const budgetId = studioCallBudgetId("decision", prepared.challengeId);
  expect((await readStudioCallBudget(db, F3_ADDRESS, budgetId))?.ceilingMicros).toBe(amount);
  const runtime = runtimeOf(release, spend, new RoutedTransport(spend, variedStills()));
  let actionId: string | undefined;
  for (let turn = 0; turn < 12 && actionId === undefined; turn += 1) {
    const act = turn === 0 ? { kind: "decision" as const, stageId: "screening" as const, decisionIds: recorded.decisionIds } : { kind: "work_finished" as const };
    const stepped = await advanceStudioProduction(rt, F3_ADDRESS, act, DEPS);
    for (const id of stepped.enqueued) {
      const action = await db.get<{ readonly spendBudgetId?: string }>(hostedActionPath(F3_ACCOUNT, id));
      if (action?.spendBudgetId === budgetId) { actionId = id; break; }
      expect((await runAction(db, runtime, id)).outcome.outcome).toBe("result");
    }
  }
  if (actionId === undefined) throw new Error("screening did not enqueue a still under its price");
  expect(await studioCallBudgetRoom(db, F3_ADDRESS, actionId)).toEqual({ budgetId, ceilingMicros: amount, remainingMicros: amount });
});

import { studioEscalationChoices, studioEscalationConsentMaximum } from "../../src/hosted/studio/escalation.ts";
import { exhaustedStillWorld } from "./fixtures/l-prod-world.ts";

test("a Shot review choice records the displayed maximum and gives that room to the new attempt", async () => {
  const stuck = await exhaustedStillWorld();
  const { world, owner, rt, reads } = stuck;
  const options = { reads, hasPasskey: true, timeZone: "UTC" };
  const choices = await studioEscalationChoices(rt, F3_ADDRESS, "SH03", reads);
  const model = choices.find((item) => item.id.startsWith("model:atlasCloud/") && item.enabled);
  if (!model || model.maximumMicros === null) throw new Error("no alternate model with a finite price");
  expect(model.line).toContain(studioExactMoney(model.maximumMicros));
  const view = await readStudioStageCallView(rt, F3_ADDRESS, owner, "shot-review", options);
  await expect(studioPrepareStageDecision(rt, F3_ADDRESS, { person: owner, stageId: "shot-review", call: "choose", choice: "model:atlasCloud/not-offered", viewDigest: view.viewDigest }, options)).rejects.toMatchObject({ code: "choice_unavailable" });
  const prepared = await studioPrepareStageDecision(rt, F3_ADDRESS, { person: owner, stageId: "shot-review", call: "choose", choice: model.id, viewDigest: view.viewDigest }, options);
  const amount = await studioEscalationConsentMaximum(world.db, F3_ADDRESS, prepared.challengeId);
  if (amount === null) throw new Error("the selected model's consent has no finite maximum");
  expect(amount).toBe(model.maximumMicros);
  const recorded = await studioRecordStageDecision(rt, F3_ADDRESS, { person: owner, stageId: "shot-review", challengeId: prepared.challengeId, response: { challengeId: prepared.challengeId, credentialId: CREDENTIAL } }, { verifier });
  const budgetId = studioCallBudgetId("decision", prepared.challengeId);
  expect((await readStudioCallBudget(world.db, F3_ADDRESS, budgetId))?.ceilingMicros).toBe(amount);
  const step = await driveStudioProduction({ ...world, rt }, DEPS, { kind: "decision", stageId: "shot-review", decisionIds: recorded.decisionIds });
  const actions = await Promise.all(step.enqueued.map((id) => world.db.get<{ id: string; spendBudgetId?: string }>(hostedActionPath(F3_ACCOUNT, id))));
  const action = actions.find((item) => item?.spendBudgetId === budgetId);
  if (!action) throw new Error("Shot review did not enqueue an attempt under its price");
  expect(await studioCallBudgetRoom(world.db, F3_ADDRESS, action.id)).toEqual({ budgetId, ceilingMicros: amount, remainingMicros: amount });
});
