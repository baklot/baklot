import { expect, test } from "bun:test";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import { creativeStationSchema } from "../../../core/src/studio/common.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { agentWorkPath } from "../../src/hosted/studio/agent-records.ts";
import {
  isStudioEditorialStage, newStudioCallBudget, prepareStudioCallBudgetCharge, readStudioCallBudget, StudioEditorialBudgetUnconfirmed,
} from "../../src/hosted/studio/call-budget.ts";

const address = { accountId: "account_example", productionId: "production-example" };
const budgetId = "stage_call:price_gate_test";

async function checkReservation(stageId: "cut" | "pages", needsPrice: boolean): Promise<void> {
  const db = new MemoryStateDatabase();
  const work = { ...workFixture, stageId, kind: "read" };
  await db.transaction(async (tx) => { tx.set(agentWorkPath(address, work.workId), work); });
  const reserve = (withBudget: boolean) => db.transaction(async (tx) => {
    const commit = await prepareStudioCallBudgetCharge(tx, address, { studioWorkId: work.workId, ...(withBudget ? { spendBudgetId: budgetId } : {}) }, 60_000, "agent-authoring");
    commit();
  });
  if (needsPrice) await expect(reserve(false)).rejects.toBeInstanceOf(StudioEditorialBudgetUnconfirmed);
  else await expect(reserve(false)).resolves.toBeUndefined();
  const budget = newStudioCallBudget(address, budgetId, 100_000);
  await db.transaction(async (tx) => { tx.set(budget.path, budget.value); });
  await reserve(true);
  expect(await readStudioCallBudget(db, address, budgetId)).toMatchObject({ ceilingMicros: 100_000, committedMicros: 60_000 });
}

test("call budgets enforce stage prices before and after loading stage modules", async () => {
  await checkReservation("cut", true);
  await checkReservation("pages", false);
  const before = new Map(creativeStationSchema.options.map((id) => [id, isStudioEditorialStage(id)]));
  expect(isStudioEditorialStage("not-a-stage")).toBe(false);

  // This import must follow the first reservations to exercise the module-loading boundary.
  const { studioStageConfirmsHostedPrice } = await import("../../src/hosted/studio/stages/modules.ts");
  for (const id of creativeStationSchema.options) {
    expect(before.get(id), id).toBe(studioStageConfirmsHostedPrice(id));
    expect(isStudioEditorialStage(id), id).toBe(studioStageConfirmsHostedPrice(id));
  }
  await checkReservation("cut", true);
  await checkReservation("pages", false);
});
