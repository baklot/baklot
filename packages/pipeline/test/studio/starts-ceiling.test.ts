import { expect, test } from "bun:test";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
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
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { readStudioProductionSpend, studioExactMoney } from "../../src/hosted/studio/stage-view.ts";
import { studioCallStartPlans, studioCallStarts } from "../../src/hosted/studio/starts.ts";
import { seedF3 } from "./fixtures/produce-production.ts";

const STUDY_CAP = 40_000;

/** The F3 production with a cap for each study class. The runtime has a media store, which the study planner only checks is there. */
interface World {
  readonly db: MemoryStateDatabase;
  readonly rt: StudioRuntime;
  readonly address: { readonly accountId: string; readonly productionId: string };
  readonly release: StudioGateRelease;
}

async function seeded(cap: number | null): Promise<World> {
  const db = new MemoryStateDatabase();
  const clock = () => Date.UTC(2026, 10, 25);
  const { address, release } = await seedF3(db, { clock });
  const settings = await db.get<{ schemaVersion: 1; revision: number; classes: Record<string, { maxOperationMicroUsd: number }> }>(operationClassSettingsPath(address.accountId));
  if (settings === null) throw new Error("F3 has no class caps");
  const classes = { ...settings.classes };
  for (const operationClass of ["board-study", "poc-study"]) {
    if (cap === null) delete classes[operationClass]; else classes[operationClass] = { maxOperationMicroUsd: cap };
  }
  await db.transaction(async (tx) => { tx.set(operationClassSettingsPath(address.accountId), { ...settings, revision: settings.revision + 1, classes }); });
  const rt = { db, clock, release, media: {} } as unknown as StudioRuntime;
  return { db, rt, address, release };
}

const person = (world: World) => ({ kind: "person", accountId: world.address.accountId }) as const;

/** Changes every shot, so that no study is current: F3 ships a current study for each shot. */
async function rewordShots(world: World): Promise<void> {
  for (const shotId of ["SH01", "SH02", "SH03", "SH04"]) {
    const shot = await readStudioArtifact(world.db, { ...world.address, artifactId: `shot-contract/${shotId}` });
    if (shot === null || shot.content === null || typeof shot.content !== "object" || Array.isArray(shot.content)) throw new Error(`F3 ${shotId} is missing`);
    await writeStudioArtifact(world.db, { ...world.address, artifactId: `shot-contract/${shotId}`, type: "shot-contract", baseRevision: shot.revision.revision, content: { ...shot.content, prompt: `${String(shot.content.prompt)} Slowly.` }, author: person(world), origin: "human_edit", summary: "Reword" });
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

async function chooseDirection(world: World): Promise<void> {
  const author = person(world);
  await writeStudioArtifact(world.db, { ...world.address, artifactId: "premise", type: "premise", baseRevision: null, content: { schemaVersion: 1, statement: "A room changes as the day passes." }, author, origin: "human_edit", summary: "Premise" });
  await writeStudioArtifact(world.db, { ...world.address, artifactId: "directions", type: "directions", baseRevision: null, content: { schemaVersion: 1, chosen: "warm", alternatives: { warm: { text: "Warm light across a quiet room." }, cold: { text: "Blue light." } } }, author, origin: "human_edit", summary: "Directions" });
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
  expect(starts?.accept).toEqual({ line: `Accepting starts Storyboard: at most ${studioExactMoney(ceiling.maximumMicros)} on the production owner's keys.`, links: [] });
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
  await writeStudioArtifact(db, { ...address, artifactId: "board-study/SH01", type: "board-study", baseRevision: study.revision.revision, content: null, digest: study.revision.digest, author: { kind: "system", component: "fixture" }, origin: "transform", summary: "Current study", inputs: [{ artifactId: shot.revision.artifactId, revision: shot.revision.revision, digest: shot.revision.digest }], inputDigest: input.digest });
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
  expect(starts?.accept).toEqual({ line: `Accepting starts Proof of concept: at most ${studioExactMoney(ceiling.maximumMicros)} on the production owner's keys.`, links: [] });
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
  expect(starts?.sendBack).toEqual({ line: `Sending it back starts a new version: at most ${studioExactMoney(ceiling.maximumMicros)} on the production owner's keys.`, links: [] });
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
  expect((await studioCallStarts(rt, address, "shot-plan"))?.accept?.line).toBe(`Accepting starts Storyboard: at most ${studioExactMoney(room)} on the production owner's keys.`);
});

test("a cap of $0.040001 prints as $0.040001, the amount admission enforces", async () => {
  const world = await seeded(40_001);
  await rewordShots(world);
  const needed = await shotsNeedingStudies(world);
  const line = (await studioCallStarts(world.rt, world.address, "shot-plan"))?.accept?.line;
  expect(line).toBe(`Accepting starts Storyboard: at most ${studioExactMoney(40_001 * needed.length)} on the production owner's keys.`);
  expect(line).not.toContain("$0.0401");
});

test("a shot whose generated imagery is prohibited is not priced: the price is for the studies that can be made", async () => {
  const world = await seeded(STUDY_CAP);
  const { db, rt, address } = world;
  await rewordShots(world);
  const all = await shotsNeedingStudies(world);
  const shot = await readStudioArtifact(db, { ...address, artifactId: "shot-contract/SH03" });
  if (shot === null || shot.content === null || typeof shot.content !== "object" || Array.isArray(shot.content)) throw new Error("F3 SH03 is missing");
  await writeStudioArtifact(db, { ...address, artifactId: "shot-contract/SH03", type: "shot-contract", baseRevision: shot.revision.revision, content: { ...shot.content, prohibitions: [{ kind: "generated_imagery", detail: "No generated imagery." }] }, author: person(world), origin: "human_edit", summary: "Prohibit imagery" });
  const plans = await studioCallStartPlans(rt, address, "shot-plan");
  expect(all).toContain("SH03");
  expect(plans.accept.operations).toEqual([{ stageId: "storyboard", operationClass: "board-study", quantity: all.length - 1, attempts: 1 }]);
  const ceiling = await studioClassCeiling(rt, address, plans.accept.operations);
  if (ceiling.kind !== "priced") throw new Error(`expected a priced ceiling, got ${JSON.stringify(ceiling)}`);
  expect(ceiling.maximumMicros).toBe(STUDY_CAP * (all.length - 1));
  expect((await studioCallStarts(rt, address, "shot-plan"))?.accept?.line).toBe(`Accepting starts Storyboard: at most ${studioExactMoney(STUDY_CAP * (all.length - 1))} on the production owner's keys.`);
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

test("for every stage call, what is printed is admission's ceiling for what the call starts, or nothing when it starts nothing", async () => {
  const world = await seeded(STUDY_CAP);
  const { db, rt, address } = world;
  await rewordShots(world);
  await chooseDirection(world);
  await acceptStage(world, "shot-plan");
  await acceptStage(world, "directions");
  const spend = await readStudioProductionSpend(db, address);
  if (spend.budgetMicros === null) throw new Error("F3 has no production limit");
  const room = spend.budgetMicros - spend.spentMicros;
  const registry = loadStudioStageRegistry();
  const priced: string[] = [];
  for (const stage of registry.inPhaseOrder) {
    const plans = await studioCallStartPlans(rt, address, stage.id);
    const starts = await studioCallStarts(rt, address, stage.id);
    for (const [call, work, printed] of [["accept", plans.accept, starts?.accept ?? null], ["send_back", plans.sendBack, starts?.sendBack ?? null]] as const) {
      if (work.operations.length === 0) { expect({ stage: stage.id, call, printed }).toEqual({ stage: stage.id, call, printed: null }); continue; }
      const groups = new Map<string, typeof work.operations[number][]>();
      for (const item of work.operations) groups.set(`${item.stageId}/${item.operationClass}`, [...(groups.get(`${item.stageId}/${item.operationClass}`) ?? []), item]);
      let total = 0;
      for (const items of groups.values()) {
        const ceiling = await studioClassCeiling(rt, address, items);
        if (ceiling.kind !== "priced") throw new Error(`${stage.id} ${call} is not priced: ${JSON.stringify(ceiling)}`);
        total += ceiling.maximumMicros;
      }
      expect(printed?.line, `${stage.id} ${call}`).toContain(`at most ${studioExactMoney(Math.min(total, room))} on the production owner's keys.`);
      priced.push(`${stage.id}:${call}`);
    }
  }
  // The calls that start paid study work, every one of them: the three ordinary calls and the storyboard's rejection.
  expect(priced.sort()).toEqual(["directions:accept", "shot-plan:accept", "storyboard:send_back"]);
});
