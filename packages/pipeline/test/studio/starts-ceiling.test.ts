import { expect, test } from "bun:test";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import { studioClassCeiling } from "../../src/hosted/studio/spend.ts";
import { readStudioProductionSpend, studioMoney } from "../../src/hosted/studio/stage-view.ts";
import { studioCallStartPlans, studioCallStarts } from "../../src/hosted/studio/starts.ts";
import { seedF3 } from "./fixtures/produce-production.ts";

const STUDY_CAP = 40_000;

async function seeded(cap: number | null) {
  const db = new MemoryStateDatabase();
  const clock = () => Date.UTC(2026, 10, 25);
  const { address, release } = await seedF3(db, { clock });
  const settings = await db.get<{ schemaVersion: 1; revision: number; classes: Record<string, { maxOperationMicroUsd: number }> }>(operationClassSettingsPath(address.accountId));
  if (settings === null) throw new Error("F3 has no class caps");
  const classes = { ...settings.classes };
  if (cap === null) delete classes["board-study"]; else classes["board-study"] = { maxOperationMicroUsd: cap };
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

test("a call that starts no study prints nothing, and an unset cap is never shown as a price", async () => {
  const { rt, address } = await seeded(null);
  expect(await studioCallStarts(rt, address, "script")).toBeNull();
  const starts = await studioCallStarts(rt, address, "shot-plan");
  expect(starts?.accept?.line).toBe("Accepting starts Storyboard. It cannot start yet: This would go over a spending limit.");
  expect(starts?.accept?.line).not.toContain("at most");
});
