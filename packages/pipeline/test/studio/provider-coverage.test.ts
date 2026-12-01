import { expect, test } from "bun:test";
import { OPERATION_CLASS_IDS, type OperationClass } from "../../../core/src/operation-classes.ts";
import { PROVIDER_RECORDS } from "../../../core/src/provider-records.ts";
import type { CatalogEntry } from "../../../core/src/provider-catalog-entry.ts";
import { PROVIDER_STANDING, studioRouteHoldOf } from "../../../../apps/studio/server/route-holds.ts";
import { studioReferenceQuotes } from "../../../../apps/studio/server/reference-quotes.ts";
import { testDeps } from "../../../../apps/studio/test/support.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { studioCapabilityMatrix, studioCoverage, type StudioCoverageOptions } from "../../src/hosted/studio/provider-coverage.ts";
import { PROVIDER_PROBE_FORMAT, providerProbePath } from "../../src/hosted/studio/probe-record.ts";

const account = "coverage";
const now = Date.UTC(2026, 10, 30);
const options: StudioCoverageOptions = { use: "commercial", now, holdOf: studioRouteHoldOf, standingOf: PROVIDER_STANDING, quotes: studioReferenceQuotes(testDeps({ clock: { now: () => now } }), account) };
const source = { kind: "provider_document" as const, observedAt: "2026-11-16", url: "https://example.org/terms" };

function catalogOf(entries: readonly CatalogEntry[]): ProviderCatalog {
 return { revision: "test", entries, entry: (provider, model) => entries.find((entry) => entry.provider === provider && entry.model === model), forClass: (operationClass) => entries.filter((entry) => entry.operationClasses.includes(operationClass)) };
}
async function saveKey(db: MemoryStateDatabase, provider: string) {
 await db.transaction(async (tx) => { tx.set(`providerCredentials/${hostedCredentialDocumentId(account, provider)}`, { schema: 1, revision: 1, state: "active" }); });
}
async function caps(db: MemoryStateDatabase, classes: readonly OperationClass[]) {
 await db.transaction(async (tx) => { tx.set(operationClassSettingsPath(account), { schemaVersion: 1, revision: 1, classes: Object.fromEntries(classes.map((id) => [id, { maxOperationMicroUsd: 1_000_000 }])) }); });
}

function still(licence: CatalogEntry["licence"]): CatalogEntry {
 const base = loadProviderCatalog().forClass("shot-still").find((entry) => entry.provider === "fal")!;
 return { ...base, operationClasses: ["poc-study", "board-study", "shot-still"], quoteRate: { value: { amountMicroUsd: 20_000, unit: "per_image", tier: "fixture" }, source }, licence, deprecation: { value: { status: "active" }, source } };
}

test("the matrix presents the catalog, holds and the owner's saved keys", async () => {
 const db = new MemoryStateDatabase();
 for (const provider of ["kie", "elevenLabs", "openai", "gemini"]) await saveKey(db, provider);
 await caps(db, OPERATION_CLASS_IDS);
 const matrix = await studioCapabilityMatrix(db, account, options);
 const coverage = await studioCoverage(db, account, { ...options, matrix });
 expect(matrix.rows.map((row) => row.provider)).toEqual(Object.keys(PROVIDER_RECORDS));
 expect(matrix.columns).toHaveLength(12);
 expect(matrix.rows).toHaveLength(17);
 expect(matrix.rows.every((row) => row.cells.length === 12)).toBe(true);
 expect(coverage.kinds.every((kind) => kind.reason.length > 0)).toBe(true);
 expect(matrix.rows.map((row) => [row.provider, row.cells.map((cell) => cell.state)])).toEqual([
  ["openai", ["not_offered", "not_offered", "not_capable", "not_offered", "not_offered", "not_capable", "not_offered", "not_offered", "not_offered", "ready", "ready", "ready"]],
  ["gemini", ["not_capable", "not_offered", "not_capable", "not_offered", "not_offered", "not_capable", "not_offered", "not_offered", "not_capable", "ready", "ready", "ready"]],
  ["fal", ["not_capable", "not_offered", "held", "needs_key", "held", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered"]],
  ["atlasCloud", ["held", "held", "held", "held", "held", "held", "not_offered", "not_capable", "held", "not_capable", "not_capable", "not_capable"]],
  ["kie", ["held", "held", "not_capable", "not_offered", "not_offered", "not_capable", "not_offered", "held", "held", "not_offered", "not_offered", "not_offered"]],
  ["oxen", ["held", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_capable", "not_capable", "not_capable"]],
  ["elevenLabs", ["not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "ready", "held", "not_offered", "not_capable", "not_offered", "not_offered", "not_offered"]],
  ["luma", ["listed", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered"]],
  ["minimax", ["listed", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered"]],
  ["replicate", ["listed", "not_offered", "listed", "not_offered", "not_offered", "listed", "not_offered", "not_offered", "listed", "not_offered", "not_offered", "not_offered"]],
  ["runway", ["listed", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered"]],
  ["pexels", ["listed", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered"]],
  ["twelveLabs", ["not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "listed", "listed", "not_offered"]],
  ["meshy", ["not_offered", "not_offered", "not_offered", "not_offered", "listed", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered"]],
  ["tripo", ["not_offered", "not_offered", "listed", "not_offered", "listed", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered"]],
  ["hyper3d", ["not_offered", "not_offered", "not_offered", "not_offered", "listed", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered"]],
  ["stability", ["not_offered", "not_offered", "listed", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered", "not_offered"]],
 ]);
 expect(coverage.headline).toBe("This studio can make 4 of 12 kinds of work.");
 expect(matrix.rows.find((row) => row.provider === "oxen")!.cells.find((cell) => cell.kind === "shots")!.text).toContain("deferred by the owner");
});

test("a refused key, uncertain terms and a missing class cap give different remedies", async () => {
 const db = new MemoryStateDatabase();
 await saveKey(db, "fal");
 const entry = still({ commercialUse: { value: "allowed", source } });
 const local = { ...options, holdOf: () => null, standingOf: {}, catalog: catalogOf([entry]) };
 await caps(db, ["poc-study", "board-study"]);
 let matrix = await studioCapabilityMatrix(db, account, local);
 let cell = matrix.rows.find((row) => row.provider === "fal")!.cells.find((item) => item.kind === "stills")!;
 expect(cell.state).toBe("ready");
 expect(cell.requestDependent).toBe(true);
 let coverage = await studioCoverage(db, account, { ...local, matrix });
 expect(coverage.kinds.find((item) => item.id === "stills")).toMatchObject({ ready: false, reason: "Set the making cap", path: "/account/limits", missingCaps: [{ operationClass: "shot-still" }] });
 await db.transaction(async (tx) => { tx.set(providerProbePath(account, "fal"), { format: PROVIDER_PROBE_FORMAT, provider: "fal", credentialRevision: 1, endpointId: "fal.flux", result: "forbidden", httpStatus: 403, checkedAt: now }); });
 matrix = await studioCapabilityMatrix(db, account, local);
 cell = matrix.rows.find((row) => row.provider === "fal")!.cells.find((item) => item.kind === "stills")!;
 expect(cell.state).toBe("key_failing");
 expect(cell.text).toBe("Your key was refused");
 await db.transaction(async (tx) => { tx.set(providerProbePath(account, "fal"), { format: PROVIDER_PROBE_FORMAT, provider: "fal", credentialRevision: 1, endpointId: "fal.flux", result: "unreachable", httpStatus: null, checkedAt: now }); });
 matrix = await studioCapabilityMatrix(db, account, local);
 expect(matrix.rows.find((row) => row.provider === "fal")!.cells.find((item) => item.kind === "stills")!.text).toBe("Ready. The key test did not get an answer.");
 const unknown = { ...local, catalog: catalogOf([still({ commercialUse: { unknown: true } })]) };
 matrix = await studioCapabilityMatrix(db, account, unknown);
 expect(matrix.rows.find((row) => row.provider === "fal")!.cells.find((item) => item.kind === "stills")!.state).toBe("non_commercial_only");
 matrix = await studioCapabilityMatrix(db, account, { ...unknown, use: "non_commercial" });
 expect(matrix.rows.find((row) => row.provider === "fal")!.cells.find((item) => item.kind === "stills")!.state).toBe("ready");
 const prohibited = { ...local, catalog: catalogOf([still({ commercialUse: { value: "prohibited", source } })]) };
 matrix = await studioCapabilityMatrix(db, account, prohibited);
 expect(matrix.rows.find((row) => row.provider === "fal")!.cells.find((item) => item.kind === "stills")!.text).toBe("Non-commercial work only: its terms prohibit commercial use");
});

test("mixed classes show the worst state and name the difference", async () => {
 const db = new MemoryStateDatabase();
 await saveKey(db, "fal");
 const entry = { ...still({ commercialUse: { value: "allowed", source } }), operationClasses: ["poc-study", "board-study"] as OperationClass[] };
 const matrix = await studioCapabilityMatrix(db, account, { ...options, holdOf: () => null, standingOf: {}, catalog: catalogOf([entry]) });
 const cell = matrix.rows.find((row) => row.provider === "fal")!.cells.find((item) => item.kind === "stills")!;
 expect(cell.state).toBe("not_capable");
 expect(cell.detail).toContain("Proof-of-concept sketches: Ready");
 expect(cell.detail).toContain("Shot stills: Its models are not confirmed");
 expect(cell.detail).not.toContain("..");
 expect(cell.classes.find((item) => item.operationClass === "shot-still")!.state).toBe("not_capable");
});

test("rows carry the key stamp and a short state, the legend explains the marks, and coverage names who fixes a kind", async () => {
 const db = new MemoryStateDatabase();
 const probe = (provider: string, endpointId: string, result: "ok" | "forbidden" | "unreachable") => db.transaction(async (tx) => {
  tx.set(providerProbePath(account, provider), { format: PROVIDER_PROBE_FORMAT, provider, credentialRevision: 1, endpointId, result, httpStatus: result === "ok" ? 200 : result === "forbidden" ? 403 : null, checkedAt: now });
 });
 const fresh = await studioCapabilityMatrix(db, account, options);
 const freshCoverage = await studioCoverage(db, account, { ...options, matrix: fresh });
 const kind = (id: string) => freshCoverage.kinds.find((item) => item.id === id)!;
 expect(kind("review").reason).toBe("Needs your key for OpenAI and Gemini");
 expect(kind("speech").reason).toBe("Needs your key for ElevenLabs");
 expect(kind("models-3d").reason).toBe("The studio cannot make this yet. The studio holds this route: 3D models are held until the render worker can receive a model without the studio server reading it.");
 expect(kind("sound-effects").reason).toBe("The studio cannot make this yet. No bound price is confirmed for this work.");
 expect(freshCoverage.setupLine).toBe("You can add change a still, speech, review, checks and reading and writing in setup.");

 for (const provider of ["kie", "openai", "gemini", "elevenLabs"]) await saveKey(db, provider);
 await probe("openai", "openai.models", "ok");
 await probe("gemini", "gemini.models", "forbidden");
 await probe("elevenLabs", "elevenlabs.user", "unreachable");
 const matrix = await studioCapabilityMatrix(db, account, options);
 const row = (provider: string) => matrix.rows.find((item) => item.provider === provider)!;
 expect(["openai", "gemini", "fal", "kie", "elevenLabs", "luma"].map((provider) => [provider, row(provider).routed, row(provider).key])).toEqual([
  ["openai", true, { stamp: "Working", status: "passed" }],
  ["gemini", true, { stamp: "Not working", status: "failed" }],
  ["fal", true, { stamp: "Not saved", status: "pending" }],
  ["kie", true, { stamp: "Saved", status: "pending" }],
  ["elevenLabs", true, { stamp: "Not checked", status: "held" }],
  ["luma", false, { stamp: "Takes no key", status: null }],
 ]);
 expect(matrix.listedLine).toBe("10 providers the studio lists but cannot use yet");
 expect(row("luma").notOfferedLine).toBe("Does not offer change a shot, sketches and stills, change a still, 3D models, speech, sound effects, lip sync, music, review, checks and reading and writing.");
 expect(row("atlasCloud").cells.find((cell) => cell.kind === "models-3d")!.short).toBe("Held: 3D delivery");
 expect(row("oxen").cells.find((cell) => cell.kind === "shots")!.short).toBe("Held: deferred by the owner");
 expect(row("elevenLabs").cells.find((cell) => cell.kind === "speech")!.short).toBe("Ready, its key test did not answer");
 // The dot beside a tick: an unanswered key test is noted, a working key is not.
 expect([row("elevenLabs").cells.find((cell) => cell.kind === "speech")!.noted, row("openai").cells.find((cell) => cell.kind === "review")!.noted]).toEqual([true, false]);
 expect(row("gemini").cells.find((cell) => cell.kind === "review")!.short).toBe("Your key was refused");
 expect(row("luma").cells.find((cell) => cell.kind === "shots")!.short).toBe("Listed, the studio cannot use it yet");
 // Every state a cell shows has its line in the legend; credit is not read yet, so out of credit is not explained.
 expect(matrix.legend.map((item) => item.state)).toEqual(["ready", "key_failing", "needs_key", "non_commercial_only", "held", "not_capable", "listed", "not_offered"]);
 for (const cell of matrix.rows.flatMap((item) => item.cells)) expect(matrix.legend.some((item) => item.state === cell.state)).toBe(true);
 const nonCommercial = await studioCapabilityMatrix(db, account, { ...options, use: "non_commercial" });
 expect(nonCommercial.legend.some((item) => item.state === "non_commercial_only")).toBe(false);
 const coverage = await studioCoverage(db, account, { ...options, matrix });
 // OpenAI works, so review waits on its cap; a refused key is named as the fix where nothing better exists.
 expect(coverage.kinds.find((item) => item.id === "review")!.reason).toBe("Set the making cap");
 await probe("openai", "openai.models", "forbidden");
 const refused = await studioCoverage(db, account, options);
 expect(refused.kinds.find((item) => item.id === "review")!.reason).toBe("Your OpenAI and Gemini keys were refused");
});

test("an unknown sound effect quote cannot make the kind ready for either use", async () => {
 const db = new MemoryStateDatabase();
 await saveKey(db, "elevenLabs");
 await caps(db, ["sound-effect"]);
 const entry: CatalogEntry = {
  ...loadProviderCatalog().forClass("sound-effect").find((item) => item.provider === "elevenLabs")!,
  quoteRate: { unknown: true },
  licence: { commercialUse: { value: "allowed", source } },
  deprecation: { value: { status: "active" }, source },
 };
 const quotes = { async quote(item: CatalogEntry, operationClass: OperationClass) {
  return { provider: item.provider, model: item.model, operationClass, basis: "none" as const, maximumMicroUsd: null, source: null };
 } };
 for (const use of ["commercial", "non_commercial"] as const) {
  const local = { ...options, use, catalog: catalogOf([entry]), quotes, holdOf: () => null, standingOf: {} };
  const matrix = await studioCapabilityMatrix(db, account, local);
  const cell = matrix.rows.find((row) => row.provider === "elevenLabs")!.cells.find((item) => item.kind === "sound-effects")!;
  expect(cell.state).toBe("held");
  expect(cell.text).toBe("No bound price is confirmed for this work.");
  const coverage = await studioCoverage(db, account, { ...local, matrix });
  expect(coverage.kinds.find((item) => item.id === "sound-effects")).toMatchObject({
   ready: false, fixable: false, reason: "The studio cannot make this yet. No bound price is confirmed for this work.",
  });
  expect(coverage.ready).toBe(0);
 }
 const priced: CatalogEntry = { ...entry, quoteRate: { value: { amountMicroUsd: 100, unit: "per_request", tier: "fixture" }, source } };
 const pricedCoverage = await studioCoverage(db, account, { ...options, catalog: catalogOf([priced]), holdOf: () => null, standingOf: {} });
 expect(pricedCoverage.kinds.find((item) => item.id === "sound-effects")!.ready).toBe(true);
});

test("a cap below the least fixed bound blocks coverage and equality is allowed", async () => {
 const db = new MemoryStateDatabase();
 await saveKey(db, "fal");
 const entries = loadProviderCatalog().forClass("still-edit").filter((entry) => entry.provider === "fal");
 const quotes = { async quote(entry: CatalogEntry, operationClass: OperationClass) {
  if (!("value" in entry.quoteRate)) throw new Error("fixture needs a rate");
  return { provider: entry.provider, model: entry.model, operationClass, basis: "catalog_rate" as const, maximumMicroUsd: entry.quoteRate.value.amountMicroUsd, source: { label: source.url, url: source.url, observedAt: source.observedAt } };
 } };
 const local = { ...options, catalog: catalogOf(entries), quotes, holdOf: () => null, standingOf: {} };
 const setCap = (amount: number) => db.transaction(async (tx) => {
  tx.set(operationClassSettingsPath(account), { schemaVersion: 1, revision: 1, classes: { "still-edit": { maxOperationMicroUsd: amount } } });
 });
 await setCap(10_000);
 const tooLow = await studioCoverage(db, account, local);
 expect(tooLow.kinds.find((kind) => kind.id === "still-changes")).toMatchObject({
  ready: false, fixable: true, path: "/account/limits", reason: "The making cap for Changing a still by a note must be at least $0.0398.",
  insufficientCaps: [{ operationClass: "still-edit", label: "Changing a still by a note", minimumMicroUsd: 39_800 }],
 });
 expect(tooLow.ready).toBe(0);
 await setCap(39_800);
 expect((await studioCoverage(db, account, local)).kinds.find((kind) => kind.id === "still-changes")!.ready).toBe(true);
});

test("a runtime vendor quote remains possible but its cap is checked when quoted", async () => {
 const db = new MemoryStateDatabase();
 await saveKey(db, "atlasCloud");
 const base = loadProviderCatalog().forClass("still-edit").find((entry) => entry.provider === "atlasCloud")!;
 const entry: CatalogEntry = { ...base, licence: { commercialUse: { value: "allowed", source } }, deprecation: { value: { status: "active" }, source } };
 const quotes = { async quote(item: CatalogEntry, operationClass: OperationClass) {
  return { provider: item.provider, model: item.model, operationClass, basis: "vendor_prices_each_request" as const, maximumMicroUsd: null, source: null };
 } };
 await db.transaction(async (tx) => {
  tx.set(operationClassSettingsPath(account), { schemaVersion: 1, revision: 1, classes: { "still-edit": { maxOperationMicroUsd: 1 } } });
 });
 const coverage = await studioCoverage(db, account, { ...options, catalog: catalogOf([entry]), quotes, holdOf: () => null, standingOf: {} });
 expect(coverage.kinds.find((kind) => kind.id === "still-changes")).toMatchObject({
  ready: true, reason: "Ready. The making cap is checked when the run is quoted.",
 });
});

test("every class in a grouped kind needs a cap covering its least fixed bound", async () => {
 const db = new MemoryStateDatabase();
 await saveKey(db, "fal");
 const entry = still({ commercialUse: { value: "allowed", source } });
 await db.transaction(async (tx) => {
  tx.set(operationClassSettingsPath(account), { schemaVersion: 1, revision: 1, classes: {
   "poc-study": { maxOperationMicroUsd: 20_000 }, "board-study": { maxOperationMicroUsd: 10_000 }, "shot-still": { maxOperationMicroUsd: 20_000 },
  } });
 });
 const coverage = await studioCoverage(db, account, { ...options, catalog: catalogOf([entry]), holdOf: () => null, standingOf: {} });
 expect(coverage.kinds.find((kind) => kind.id === "stills")).toMatchObject({
  ready: false, fixable: true, reason: "The making cap for Storyboard sketches must be at least $0.02.",
 });
});

test("every real routed provider and class without a reference quote stays out of Ready", async () => {
 const db = new MemoryStateDatabase();
 const catalog = loadProviderCatalog();
 for (const provider of ["fal", "atlasCloud", "kie", "oxen", "elevenLabs", "openai", "gemini"]) await saveKey(db, provider);
 for (const use of ["commercial", "non_commercial"] as const) {
  const matrix = await studioCapabilityMatrix(db, account, { ...options, use, catalog, holdOf: () => null, standingOf: {} });
  for (const row of matrix.rows.filter((item) => item.routed)) {
   for (const cell of row.cells) for (const cls of cell.classes) {
    const entries = catalog.forClass(cls.operationClass).filter((entry) => entry.provider === row.provider);
    if (entries.length === 0) continue;
    const references = await Promise.all(entries.map((entry) => options.quotes.quote(entry, cls.operationClass)));
    if (references.every((reference) => reference.basis === "none")) {
     expect(["ready", "needs_key", "key_failing", "out_of_credit"]).not.toContain(cls.state);
    }
   }
  }
 }
});

test("speech bills at least one character, so a cap below that cannot make the kind ready", async () => {
 const db = new MemoryStateDatabase();
 await saveKey(db, "elevenLabs");
 const setCaps = (amount: number) => db.transaction(async (tx) => {
  tx.set(operationClassSettingsPath(account), { schemaVersion: 1, revision: 1, classes: { "scratch-narration": { maxOperationMicroUsd: amount }, "final-voice": { maxOperationMicroUsd: amount } } });
 });
 await setCaps(1);
 const low = await studioCoverage(db, account, options);
 expect(low.kinds.find((kind) => kind.id === "speech")).toMatchObject({
  ready: false, fixable: true, path: "/account/limits", reason: "The making cap for Scratch narration for the animatic must be at least $0.00004.",
 });
 expect(low.ready).toBe(0);
 await setCaps(40);
 expect((await studioCoverage(db, account, options)).kinds.find((kind) => kind.id === "speech")!.ready).toBe(true);
});

test("the speech floor is the rate for one character, rounded up as the runtime rounds it", async () => {
 const db = new MemoryStateDatabase();
 await saveKey(db, "elevenLabs");
 const base = loadProviderCatalog().forClass("scratch-narration").find((entry) => entry.provider === "elevenLabs")!;
 const entry: CatalogEntry = { ...base, quoteRate: { value: { amountMicroUsd: 1_234_567, unit: "per_1k_characters", tier: "fixture" }, source }, licence: { commercialUse: { value: "allowed", source } }, deprecation: { value: { status: "active" }, source } };
 const local = { ...options, catalog: catalogOf([entry]), holdOf: () => null, standingOf: {} };
 const setCaps = (amount: number) => db.transaction(async (tx) => {
  tx.set(operationClassSettingsPath(account), { schemaVersion: 1, revision: 1, classes: { "scratch-narration": { maxOperationMicroUsd: amount }, "final-voice": { maxOperationMicroUsd: amount } } });
 });
 await setCaps(1_234);
 expect((await studioCoverage(db, account, local)).kinds.find((kind) => kind.id === "speech")).toMatchObject({ ready: false, reason: "The making cap for Scratch narration for the animatic must be at least $0.001235." });
 await setCaps(1_235);
 expect((await studioCoverage(db, account, local)).kinds.find((kind) => kind.id === "speech")!.ready).toBe(true);
});
