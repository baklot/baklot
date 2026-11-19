import { describe, expect, test } from "bun:test";
import { legacyAccountBudgetPath, productionBudgetPath, stationBudgetPath } from "../../src/hosted/budget-state.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { loadProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { INTERPRETATION_CLASS, PAGES_STATION, studioInterpretationAvailability, type InterpretationAvailability } from "../../src/hosted/studio/interpretation-availability.ts";
import { providerProbePath } from "../../src/hosted/studio/probe-record.ts";
import { F3_ACCOUNT_ID, F3_PRODUCTION_ID, f3Policy } from "./fixtures/produce-production.ts";

const ADDRESS = { accountId: F3_ACCOUNT_ID, productionId: F3_PRODUCTION_ID };
const CAP = { schemaVersion: 1, revision: 1, classes: { [INTERPRETATION_CLASS]: { maxOperationMicroUsd: 1_000_000 } } };
const BUDGET = (limitMicros: number, extra: { breached?: boolean; spentMicros?: number } = {}) => ({
 limitMicros,
 reservedMicros: 0,
 spentMicros: extra.spentMicros ?? 0,
 breached: extra.breached ?? false,
 revision: 1,
});

/** One reachable model per provider of the interpretation class, from the real catalog, so a routing record permits it. */
function permittedModels() {
 const entries = loadProviderCatalog().forClass(INTERPRETATION_CLASS);
 const pick = (provider: string) => entries.find((entry) => entry.provider === provider);
 return ["openai", "gemini"].map((provider) => pick(provider)).filter((entry) => entry !== undefined).map((entry) => ({ provider: entry.provider, model: entry.model }));
}

function routingRecord() {
 return { schemaVersion: 1, scope: { kind: "class", operationClass: INTERPRETATION_CLASS }, rules: { permitted: permittedModels(), mode: "cheapest_eligible", fallback: false, estimates: false } };
}

async function commissioned(withRouting: boolean): Promise<MemoryStateDatabase> {
 const db = new MemoryStateDatabase();
 await commissionStudioProduction(db, {
  accountId: F3_ACCOUNT_ID,
  productionId: F3_PRODUCTION_ID,
  budgetLimitMicros: 0,
  policy: f3Policy(),
  ...(withRouting ? { classRouting: [routingRecord()] } : {}),
 }, { clock: () => 1_700_000_000_000 });
 return db;
}

async function setStore(db: MemoryStateDatabase, writes: readonly { path: string; value: unknown; create?: boolean }[]): Promise<void> {
 await db.transaction(async (tx) => {
  for (const write of writes) {
   if (write.create === true) tx.create(write.path, write.value);
   else tx.set(write.path, write.value);
  }
 });
}

function storeSnapshot(db: MemoryStateDatabase): string {
 const documents: unknown = Reflect.get(db, "documents");
 if (!(documents instanceof Map)) throw new Error("no document map");
 return JSON.stringify([...documents.entries()]);
}

function heldReason(result: InterpretationAvailability): string | undefined {
 return result.status === "held" ? result.hold.reason : undefined;
}

const KEY_RECORD = (provider: string) => ({ path: `providerCredentials/${hostedCredentialDocumentId(F3_ACCOUNT_ID, provider)}`, value: { schema: 1, revision: 1, state: "active" }, create: true });

describe("change interpretation availability (L80)", () => {
 test("with no cap set, the request is held spend_refused, links to Limits, and reads without writing", async () => {
  const db = await commissioned(true);
  const before = storeSnapshot(db);
  const result = await studioInterpretationAvailability(db, ADDRESS, PAGES_STATION);
  expect(result.status).toBe("held");
  if (result.status !== "held") throw new Error("expected a hold");
  expect(result.hold).toMatchObject({ reason: "spend_refused", link: "limits" });
  expect(result.hold.held.length).toBeGreaterThan(0);
  expect(result.hold.why.length).toBeGreaterThan(0);
  expect(result.hold.clears.length).toBeGreaterThan(0);
  expect(result.hold.who.length).toBeGreaterThan(0);
  expect(storeSnapshot(db)).toEqual(before);
 });

 test("a cap with no routing record is held route_unavailable, before any key is read", async () => {
  const db = await commissioned(false);
  await setStore(db, [{ path: operationClassSettingsPath(F3_ACCOUNT_ID), value: CAP, create: true }]);
  expect(heldReason(await studioInterpretationAvailability(db, ADDRESS, PAGES_STATION))).toBe("route_unavailable");
 });

 test("with routing and no saved key, the request is held credential_unavailable and links to Keys", async () => {
  const db = await commissioned(true);
  await setStore(db, [{ path: operationClassSettingsPath(F3_ACCOUNT_ID), value: CAP, create: true }]);
  const result = await studioInterpretationAvailability(db, ADDRESS, PAGES_STATION);
  expect(result.status === "held" ? result.hold : undefined).toMatchObject({ reason: "credential_unavailable", link: "keys" });
 });

 test("a saved key whose last probe failed holds the request as credential_unavailable with that reason", async () => {
  const db = await commissioned(true);
  await setStore(db, [
   { path: operationClassSettingsPath(F3_ACCOUNT_ID), value: CAP, create: true },
   KEY_RECORD("openai"),
   { path: providerProbePath(F3_ACCOUNT_ID, "openai"), value: { format: "provider-probe-v1", provider: "openai", credentialRevision: 1, endpointId: "openai.responses", result: "unauthorized", httpStatus: 401, checkedAt: 1 }, create: true },
  ]);
  const result = await studioInterpretationAvailability(db, ADDRESS, PAGES_STATION);
  expect(result.status === "held" ? result.hold.why : "").toBe("The saved OpenAI or Gemini key failed its last probe.");
 });

 test("a zero production budget is not set and links to Limits", async () => {
  const db = await commissioned(true);
  await setStore(db, [{ path: operationClassSettingsPath(F3_ACCOUNT_ID), value: CAP, create: true }, KEY_RECORD("openai")]);
  const result = await studioInterpretationAvailability(db, ADDRESS, PAGES_STATION);
  expect(result.status === "held" ? result.hold : undefined).toMatchObject({ reason: "spend_refused", link: "limits" });
  expect(result.status === "held" ? result.hold.why : "").toBe("No production budget is set.");
 });

 test("a breached budget is held budget_breached, and a budget with no room is held spend_refused", async () => {
  const db = await commissioned(true);
  await setStore(db, [
   { path: operationClassSettingsPath(F3_ACCOUNT_ID), value: CAP, create: true },
   KEY_RECORD("openai"),
   { path: productionBudgetPath(F3_ACCOUNT_ID, F3_PRODUCTION_ID), value: BUDGET(1000), create: false },
   { path: stationBudgetPath(F3_ACCOUNT_ID, F3_PRODUCTION_ID, PAGES_STATION), value: BUDGET(1000, { breached: true }), create: true },
  ]);
  expect(heldReason(await studioInterpretationAvailability(db, ADDRESS, PAGES_STATION))).toBe("budget_breached");

  await setStore(db, [{ path: stationBudgetPath(F3_ACCOUNT_ID, F3_PRODUCTION_ID, PAGES_STATION), value: BUDGET(1000, { spentMicros: 1000 }), create: false }]);
  expect(heldReason(await studioInterpretationAvailability(db, ADDRESS, PAGES_STATION))).toBe("spend_refused");
 });

 test("with a cap, routing, a key and budgets that have room, the request is available", async () => {
  const db = await commissioned(true);
  await setStore(db, [
   { path: operationClassSettingsPath(F3_ACCOUNT_ID), value: CAP, create: true },
   KEY_RECORD("openai"),
   { path: productionBudgetPath(F3_ACCOUNT_ID, F3_PRODUCTION_ID), value: BUDGET(1000), create: false },
   { path: stationBudgetPath(F3_ACCOUNT_ID, F3_PRODUCTION_ID, PAGES_STATION), value: BUDGET(1000), create: true },
  ]);
  const before = storeSnapshot(db);
  expect(await studioInterpretationAvailability(db, ADDRESS, PAGES_STATION)).toEqual({ status: "available" });
  expect(storeSnapshot(db)).toEqual(before);
  await setStore(db, [{ path: legacyAccountBudgetPath(F3_ACCOUNT_ID), value: BUDGET(0, { breached: true }), create: true }]);
  expect(await studioInterpretationAvailability(db, ADDRESS, PAGES_STATION)).toEqual({ status: "available" });
 });
});
