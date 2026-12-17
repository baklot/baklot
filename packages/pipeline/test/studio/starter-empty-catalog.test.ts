import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defaultClassRoutingRecords } from "../../../core/src/default-class-routing.ts";
import { STUDIO_KINDS } from "../../../core/src/kinds-of-work.ts";
import { OPERATION_CLASS_IDS } from "../../../core/src/operation-classes.ts";
import { loadStudioPack } from "../../src/hosted/studio/pack/load.ts";
import { PROVIDER_STANDING, studioRouteHoldOf } from "../../../../apps/studio/server/route-holds.ts";
import { studioReferenceQuotes } from "../../../../apps/studio/server/reference-quotes.ts";
import { testDeps } from "../../../../apps/studio/test/support.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { checkProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { studioClassReadiness } from "../../src/hosted/studio/class-readiness.ts";
import { studioPriceIndexView } from "../../src/hosted/studio/price-index.ts";
import { studioCapabilityMatrix, studioCoverage } from "../../src/hosted/studio/provider-coverage.ts";
import { studioSetupView } from "../../src/hosted/studio/provider-setup.ts";

/**
 * The public starter pack ships no provider. These tests run the engine surfaces that read the catalog (selection,
 * routing, the capability matrix, the price index and class readiness) over exactly the catalog the starter's lock
 * pins, and prove none of them offers a route, a model or a price. The starter's own lock and files are asserted first.
 */

const starter = resolve(import.meta.dir, "../../../../packs/starter");
const account = "starter-empty";
const now = Date.UTC(2026, 11, 4);
const lock = JSON.parse(readFileSync(resolve(starter, "catalog/catalog-lock.json"), "utf8")) as { catalogRevision: string; files: Record<string, string> };
const catalog = checkProviderCatalog({});

test("the starter's catalog is an empty state its lock states, with no provider file and no invented route", () => {
  expect(lock.files).toEqual({});
  expect(catalog.revision).toBe(lock.catalogRevision);
  expect(catalog.entries).toEqual([]);
  for (const operationClass of OPERATION_CLASS_IDS) expect(catalog.forClass(operationClass)).toEqual([]);
  expect(catalog.entry("sampleImage", "sample-image-1")).toBeUndefined();
  expect(catalog.entry("sampleVoice", "sample-voice-1")).toBeUndefined();
});

test("default routing makes no record and leaves every priced class unrouted", () => {
  const routing = defaultClassRoutingRecords({ productionId: "starter-production", catalog: (operationClass) => catalog.forClass(operationClass) });
  expect(routing.records).toEqual([]);
  expect(routing.unrouted.length).toBeGreaterThan(0);
});

test("class readiness is no route for every class, even with a cap set", async () => {
  const db = new MemoryStateDatabase();
  await db.transaction(async (tx) => {
    tx.set(operationClassSettingsPath(account), { schemaVersion: 1, revision: 1, classes: Object.fromEntries(OPERATION_CLASS_IDS.map((id) => [id, { maxOperationMicroUsd: 1_000_000 }])) });
  });
  for (const operationClass of OPERATION_CLASS_IDS) {
    const readiness = await studioClassReadiness(db, account, operationClass, { commercial: true, pin: null, draft: "any", catalog, now });
    expect(readiness.kind).toBe("no_route");
  }
});

test("the capability matrix offers nothing and the coverage reports no kind of work", async () => {
  const db = new MemoryStateDatabase();
  const options = { use: "commercial" as const, now, holdOf: studioRouteHoldOf, standingOf: PROVIDER_STANDING, quotes: studioReferenceQuotes(testDeps({ clock: { now: () => now } }), account), catalog };
  const matrix = await studioCapabilityMatrix(db, account, options);
  expect(matrix.rows.map((row) => row.provider)).toEqual(Object.keys(loadStudioPack().code.providerData.records));
  for (const row of matrix.rows) for (const cell of row.cells) expect(cell.state).toBe("not_offered");
  const coverage = await studioCoverage(db, account, { ...options, matrix });
  expect(coverage.headline).toBe(`This studio can make 0 of ${STUDIO_KINDS.length} kinds of work.`);
  expect(coverage.kinds.every((kind) => kind.state === "not_offered" && !kind.ready && kind.reason.includes("no provider offers it"))).toBe(true);
  const setup = await studioSetupView(db, account, { ...options, matrix, coverage, priceOf: () => null });
  expect(setup.keyProviders).toEqual([]);
  expect(setup.steps).toEqual([]);
});

test("the price index lists no offer and picks nothing for any kind of work", async () => {
  const db = new MemoryStateDatabase();
  const quotes = studioReferenceQuotes(testDeps({ clock: { now: () => now } }), account);
  for (const kind of STUDIO_KINDS) {
    const view = await studioPriceIndexView(db, account, kind.id, "commercial", { catalog, quotes, holdOf: studioRouteHoldOf, now });
    expect(view.groups).toEqual([]);
    expect(view.fallbackOrder).toEqual([]);
    expect(view.unmatchedCount).toBe(0);
    expect(view.pick).not.toContain("The estimate picks");
  }
});
