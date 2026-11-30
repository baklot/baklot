import { expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { productionBudgetPath, stationBudgetPath } from "../../src/hosted/budget-state.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { agentExecutorPath } from "../../src/hosted/studio/agent-records.ts";
import { assertStudioPriceFence, readStudioPreparedPrice, studioDecisionPriceUnconfirmed, studioPreparedPriceWrite, studioPriceFence } from "../../src/hosted/studio/price-fence.ts";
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

test("a station's spending limit moves the fence, and the spending on it does not", async () => {
  const db = await world();
  const before = await studioPriceFence(db, address);
  await db.transaction(async (tx) => { tx.set(stationBudgetPath(address.accountId, address.productionId, "animatic"), budget(2_000_000, 0)); });
  const limited = await studioPriceFence(db, address);
  expect(limited).not.toBe(before);
  await db.transaction(async (tx) => { tx.set(stationBudgetPath(address.accountId, address.productionId, "animatic"), budget(2_000_000, 500_000)); });
  expect(await studioPriceFence(db, address)).toBe(limited);
  await db.transaction(async (tx) => { tx.set(stationBudgetPath(address.accountId, address.productionId, "animatic"), budget(3_000_000, 500_000)); });
  expect(await studioPriceFence(db, address)).not.toBe(limited);
});

test("a prepared decision keeps the price it was prepared under for the passkey step that records it", async () => {
  const db = await world();
  expect(await readStudioPreparedPrice(db, address, "challenge-one")).toBeNull();
  const fence = await studioPriceFence(db, address);
  const write = studioPreparedPriceWrite(address, "challenge-one", { fence, ceilingMicros: 120_000 });
  await db.transaction(async (tx) => { tx.set(write.path, write.value); });
  expect(await readStudioPreparedPrice(db, address, "challenge-one")).toEqual({ fence, ceilingMicros: 120_000 });
  expect(await readStudioPreparedPrice(db, address, "challenge-two")).toBeNull();
});

test("a decision is unconfirmed when its price could not be bounded", () => {
  // Spend-authority spec C4: member decisions use a separately confirmed owner price.
  expect(studioDecisionPriceUnconfirmed({ shown: "unbounded" })).toBe(true);
  expect(studioDecisionPriceUnconfirmed({ shown: 120_000 })).toBe(false);
  expect(studioDecisionPriceUnconfirmed({ shown: null })).toBe(false);
});

test("a prepared member decision retains the owner confirmation it must consume", async () => {
  const db = await world();
  const fence = await studioPriceFence(db, address);
  // C-B: the consumed owner confirmation names its review-round identity.
  const price = { fence, ceilingMicros: 120_000, consumes: { kind: "owner_price", stageId: "sources", call: "accept", whatDigest: "start-digest", round: "round-digest" } } as const;
  const write = studioPreparedPriceWrite(address, "member-challenge", price);
  await db.transaction(async (tx) => { tx.set(write.path, write.value); });
  expect(await readStudioPreparedPrice(db, address, "member-challenge")).toEqual(price);
  expect(await readStudioPreparedPrice(db, address, "other-challenge")).toBeNull();
});
