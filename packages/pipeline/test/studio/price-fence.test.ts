import { expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { productionBudgetPath } from "../../src/hosted/budget-state.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { agentExecutorPath } from "../../src/hosted/studio/agent-records.ts";
import { assertStudioPriceFence, readStudioPriceFence, studioPriceFence, studioPriceFencePath } from "../../src/hosted/studio/price-fence.ts";
import { StudioStageCallRefused } from "../../src/hosted/studio/stage-calls.ts";

const address = { accountId: "account-one", productionId: "production-one" };
const caps = (cap: number) => ({ schemaVersion: 1, revision: 1, classes: { "board-study": { maxOperationMicroUsd: cap } } });
const budget = (limitMicros: number, spentMicros: number) => ({ limitMicros, spentMicros, reservedMicros: 0, breached: false });

async function world(): Promise<MemoryStateDatabase> {
  const db = new MemoryStateDatabase();
  await db.transaction(async (tx) => {
    tx.set(operationClassSettingsPath(address.accountId), caps(40_000));
    tx.set(productionBudgetPath(address.accountId, address.productionId), budget(20_000_000, 0));
  });
  return db;
}

async function refusal(promise: Promise<unknown>): Promise<string | null> {
  try { await promise; return null; } catch (error) { return error instanceof StudioStageCallRefused ? error.code : "other"; }
}

test("a cap, the production's limit or who runs the agent work moves the fence, and spending does not", async () => {
  const db = await world();
  const before = await studioPriceFence(db, address);
  await db.transaction(async (tx) => { tx.set(productionBudgetPath(address.accountId, address.productionId), budget(20_000_000, 3_000_000)); });
  expect(await studioPriceFence(db, address)).toBe(before);
  await db.transaction(async (tx) => { tx.set(operationClassSettingsPath(address.accountId), caps(50_000)); });
  const raised = await studioPriceFence(db, address);
  expect(raised).not.toBe(before);
  await db.transaction(async (tx) => { tx.set(productionBudgetPath(address.accountId, address.productionId), budget(30_000_000, 3_000_000)); });
  const limited = await studioPriceFence(db, address);
  expect(limited).not.toBe(raised);
  await db.transaction(async (tx) => { tx.set(agentExecutorPath(address.accountId), { executor: "studio" }); });
  expect(await studioPriceFence(db, address)).not.toBe(limited);
});

test("a call that commits after the price moved is refused as a price change, and one that commits on the same price is not", async () => {
  const db = await world();
  const fence = await studioPriceFence(db, address);
  expect(await refusal(db.transaction((tx) => assertStudioPriceFence(tx, address, fence)))).toBeNull();
  await db.transaction(async (tx) => { tx.set(operationClassSettingsPath(address.accountId), caps(80_000)); });
  expect(await refusal(db.transaction((tx) => assertStudioPriceFence(tx, address, fence)))).toBe("price_changed");
});

test("a prepared decision keeps its fence for the passkey step that records it", async () => {
  const db = await world();
  expect(await readStudioPriceFence(db, address, "challenge-one")).toBeNull();
  const fence = await studioPriceFence(db, address);
  await db.transaction(async (tx) => { tx.set(studioPriceFencePath(address, "challenge-one"), { format: "studio-price-fence-v1", fence }); });
  expect(await readStudioPriceFence(db, address, "challenge-one")).toBe(fence);
  expect(await readStudioPriceFence(db, address, "challenge-two")).toBeNull();
});
