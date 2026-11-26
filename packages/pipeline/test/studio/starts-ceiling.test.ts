import { expect, test } from "bun:test";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import { studioClassCeiling } from "../../src/hosted/studio/spend.ts";
import { readStudioProductionSpend, studioMoney } from "../../src/hosted/studio/stage-view.ts";
import { studioCallStartPlans, studioCallStarts } from "../../src/hosted/studio/starts.ts";
import { seedF3 } from "./fixtures/produce-production.ts";

const STUDY_CAP = 40_000;

async function seeded(cap: number | null, operationClass: "board-study" | "poc-study" = "board-study") {
  const db = new MemoryStateDatabase();
  const clock = () => Date.UTC(2026, 10, 25);
  const { address, release } = await seedF3(db, { clock });
  const settings = await db.get<{ schemaVersion: 1; revision: number; classes: Record<string, { maxOperationMicroUsd: number }> }>(operationClassSettingsPath(address.accountId));
  if (settings === null) throw new Error("F3 has no class caps");
  const classes = { ...settings.classes };
  if (cap === null) delete classes[operationClass]; else classes[operationClass] = { maxOperationMicroUsd: cap };
  await db.transaction(async (tx) => { tx.set(operationClassSettingsPath(address.accountId), { ...settings, revision: settings.revision + 1, classes }); });
  const rt = { db, clock, release } as unknown as StudioRuntime;
  return { db, rt, address, release };
}

test("accepting the shot list prints the most its storyboard studies can cost: admission's ceiling for the same work", async () => {
  const { db, rt, address, release } = await seeded(STUDY_CAP);
  // The work, derived on its own from the compiled plan: one study for every shot that may be sketched.
  const state = await loadStudioBindingState(db, address, release);
  if (!state.plan.ok) throw new Error("F3 plan does not compile");
  const plan = state.plan.plan;
  const sketched = plan.shots.filter((shot) => !plan.prohibitions.some((item) => item.kind === "generated_imagery" && (item.scope === "production" || item.shotId === shot.id))).length;
  expect(sketched).toBeGreaterThan(1);
  const plans = await studioCallStartPlans(rt, address, "shot-plan");
  expect(plans.accept.operations).toEqual([{ stageId: "storyboard", operationClass: "board-study", quantity: sketched, attempts: 1 }]);
  expect(plans.sendBack.operations).toEqual([]);
  // Admission's bound for that work: each study at most the class cap, all of it at most the production's headroom.
  const ceiling = await studioClassCeiling(rt, address, plans.accept.operations);
  if (ceiling.kind !== "priced") throw new Error(`expected a priced ceiling, got ${JSON.stringify(ceiling)}`);
  const spend = await readStudioProductionSpend(db, address);
  if (spend.budgetMicros === null) throw new Error("F3 has no production limit");
  expect(ceiling.maximumMicros).toBe(Math.min(STUDY_CAP * sketched, spend.budgetMicros - spend.spentMicros));
  const starts = await studioCallStarts(rt, address, "shot-plan");
  expect(starts?.sendBack).toBeNull();
  expect(starts?.accept).toEqual({ line: `Accepting starts Storyboard: at most ${studioMoney(ceiling.maximumMicros)} on the production owner's keys.`, links: [] });
});

test("accepting the chosen direction prints the most its proof-of-concept study can cost: admission's ceiling for that other kind of study", async () => {
  const { db, rt, address } = await seeded(STUDY_CAP, "poc-study");
  const plans = await studioCallStartPlans(rt, address, "directions");
  expect(plans.accept.operations).toEqual([{ stageId: "proof-of-concept", operationClass: "poc-study", quantity: 1, attempts: 1 }]);
  expect(plans.sendBack.operations).toEqual([]);
  const ceiling = await studioClassCeiling(rt, address, plans.accept.operations);
  if (ceiling.kind !== "priced") throw new Error(`expected a priced ceiling, got ${JSON.stringify(ceiling)}`);
  const spend = await readStudioProductionSpend(db, address);
  if (spend.budgetMicros === null) throw new Error("F3 has no production limit");
  expect(ceiling.maximumMicros).toBe(Math.min(STUDY_CAP, spend.budgetMicros - spend.spentMicros));
  const starts = await studioCallStarts(rt, address, "directions");
  expect(starts?.accept).toEqual({ line: `Accepting starts Proof of concept: at most ${studioMoney(ceiling.maximumMicros)} on the production owner's keys.`, links: [] });
  // Sending the proof of concept back starts a new study, priced the same way.
  const back = await studioCallStarts(rt, address, "proof-of-concept");
  expect(back?.accept).toBeNull();
  expect(back?.sendBack).toEqual({ line: `Sending it back starts a new version: at most ${studioMoney(ceiling.maximumMicros)} on the production owner's keys.`, links: [] });
});

test("when the limit has less room than the studies' caps allow, the printed amount is the room, as admission's ceiling is", async () => {
  const { db, rt, address } = await seeded(50_000_000);
  const spend = await readStudioProductionSpend(db, address);
  if (spend.budgetMicros === null) throw new Error("F3 has no production limit");
  const room = spend.budgetMicros - spend.spentMicros;
  const plans = await studioCallStartPlans(rt, address, "shot-plan");
  const ceiling = await studioClassCeiling(rt, address, plans.accept.operations);
  if (ceiling.kind !== "priced") throw new Error(`expected a priced ceiling, got ${JSON.stringify(ceiling)}`);
  expect(ceiling.maximumMicros).toBe(room);
  expect((await studioCallStarts(rt, address, "shot-plan"))?.accept?.line).toBe(`Accepting starts Storyboard: at most ${studioMoney(room)} on the production owner's keys.`);
});

test("a shot whose generated imagery is prohibited is not priced: the price is for the studies that can be made", async () => {
  const { db, rt, address, release } = await seeded(STUDY_CAP);
  const before = await loadStudioBindingState(db, address, release);
  if (!before.plan.ok) throw new Error("F3 plan does not compile");
  const all = before.plan.plan.shots.length;
  const shot = await readStudioArtifact(db, { ...address, artifactId: "shot-contract/SH03" });
  if (shot === null || shot.content === null || typeof shot.content !== "object" || Array.isArray(shot.content)) throw new Error("F3 SH03 is missing");
  await writeStudioArtifact(db, { ...address, artifactId: "shot-contract/SH03", type: "shot-contract", baseRevision: shot.revision.revision, content: { ...shot.content, prohibitions: [{ kind: "generated_imagery", detail: "No generated imagery." }] }, author: { kind: "person", accountId: address.accountId }, origin: "human_edit", summary: "Prohibit imagery" });
  const plans = await studioCallStartPlans(rt, address, "shot-plan");
  expect(plans.accept.operations).toEqual([{ stageId: "storyboard", operationClass: "board-study", quantity: all - 1, attempts: 1 }]);
  const ceiling = await studioClassCeiling(rt, address, plans.accept.operations);
  if (ceiling.kind !== "priced") throw new Error(`expected a priced ceiling, got ${JSON.stringify(ceiling)}`);
  expect(ceiling.maximumMicros).toBe(STUDY_CAP * (all - 1));
  expect((await studioCallStarts(rt, address, "shot-plan"))?.accept?.line).toBe(`Accepting starts Storyboard: at most ${studioMoney(STUDY_CAP * (all - 1))} on the production owner's keys.`);
});

test("a call that starts no study prints nothing, and an unset cap is never shown as a price", async () => {
  const { rt, address } = await seeded(null);
  expect(await studioCallStarts(rt, address, "premise")).toBeNull();
  const starts = await studioCallStarts(rt, address, "shot-plan");
  expect(starts?.accept?.line).toBe("Accepting starts Storyboard. It cannot start yet: This would go over a spending limit.");
  expect(starts?.accept?.line).not.toContain("at most");
});
