import { expect, test } from "bun:test";
import type { CatalogEntry } from "../../../core/src/provider-catalog-entry.ts";
import type { StudioKindId } from "../../../core/src/kinds-of-work.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { PROVIDER_PROBE_FORMAT, providerProbePath } from "../../src/hosted/studio/probe-record.ts";
import { studioSetupHeadline, studioSetupPath, studioSetupSkip, studioSetupView, studioSmallestCover, type StudioCoverCandidate } from "../../src/hosted/studio/provider-setup.ts";
import type { StudioReferenceQuotePort } from "../../src/hosted/studio/reference-quote.ts";

const account = "setup";
const source = { kind: "provider_document" as const, observedAt: "2026-11-16", url: "https://example.org/model" };
const quotes: StudioReferenceQuotePort = {
 async quote(entry, operationClass) {
  const common = { provider: entry.provider, model: entry.model, operationClass };
  if (entry.provider === "atlasCloud") return { ...common, basis: "vendor_prices_each_request", maximumMicroUsd: null, source: null };
  if (!("value" in entry.quoteRate)) return { ...common, basis: "none", maximumMicroUsd: null, source: null };
  return { ...common, basis: "catalog_rate", maximumMicroUsd: entry.quoteRate.value.amountMicroUsd, source: { label: source.url, url: source.url, observedAt: source.observedAt } };
 }
};
const kinds: StudioKindId[] = ["shots", "stills", "speech"];

test("set cover chooses provider count before known prices and then total price and ids", () => {
 const covering: StudioCoverCandidate[] = [
  { provider: "a", covers: ["shots", "stills"] }, { provider: "b", covers: ["speech"] },
  { provider: "c", covers: kinds },
 ];
 expect(studioSmallestCover(kinds, covering, (provider) => provider === "c" ? null : 1)).toEqual(["c"]);
 const singles: StudioCoverCandidate[] = [{ provider: "a", covers: kinds }, { provider: "b", covers: kinds }, { provider: "c", covers: kinds }];
 expect(studioSmallestCover(kinds, singles, (provider) => provider === "a" ? null : provider === "b" ? 20 : 30)).toEqual(["b"]);
 expect(studioSmallestCover(kinds, singles, (provider) => provider === "a" ? 10 : 20)).toEqual(["a"]);
 expect(studioSmallestCover(kinds, singles, () => 20)).toEqual(["a"]);
 const pair: StudioCoverCandidate[] = [
  { provider: "a", covers: ["shots"] }, { provider: "b", covers: ["stills", "speech"] },
  { provider: "c", covers: ["shots", "stills"] }, { provider: "d", covers: ["speech"] },
 ];
 expect(studioSmallestCover(kinds, pair, (provider) => ({ a: 10, b: 20, c: 1, d: 1 })[provider] ?? null)).toEqual(["c", "d"]);
 expect(studioSmallestCover(kinds, pair, (provider) => provider === "c" ? null : 1)).toEqual(["a", "b"]);
 const overlap: StudioCoverCandidate[] = [
  { provider: "a", covers: ["shots", "stills"] }, { provider: "b", covers: ["stills", "speech"] },
  { provider: "c", covers: ["shots", "stills"] }, { provider: "d", covers: ["stills", "speech"] },
 ];
 expect(studioSmallestCover(kinds, overlap, (provider, kind) => {
  if ((provider === "b" || provider === "d") && kind === "stills") return null;
  if (kind === "speech") return 1;
  if (provider === "a") return kind === "shots" ? 3 : 1;
  return kind === "shots" ? 1 : 100;
 })).toEqual(["b", "c"]);
 expect(() => studioSmallestCover(["shots"], [{ provider: "a", covers: ["stills"] }], () => null)).toThrow("cannot cover");
 expect(() => studioSmallestCover(["shots"], [{ provider: "a", covers: ["shots"] }], () => -1)).toThrow("invalid reference price");
});

test("a large registry uses greedy coverage, then price and bytewise ids", () => {
 const candidates: StudioCoverCandidate[] = Array.from({ length: 17 }, (_, index) => ({ provider: `p${String(index).padStart(2, "0")}`, covers: index < 2 ? ["shots", "stills"] : ["speech"] }));
 expect(studioSmallestCover(kinds, candidates, (provider) => provider === "p00" ? null : provider === "p03" ? 1 : 10)).toEqual(["p01", "p03"]);
 expect(studioSmallestCover(kinds, candidates, () => 10)).toEqual(["p00", "p02"]);
});

test("skip and resume recompute from storage, and limits follow newly coverable work", async () => {
 const db = new MemoryStateDatabase();
 const base = loadProviderCatalog().forClass("shot-still").find((entry) => entry.provider === "fal")!;
 const fal: CatalogEntry = { ...base, provider: "fal", model: "fal-test", operationClasses: ["poc-study", "board-study", "shot-still"], quoteRate: { value: { amountMicroUsd: 20_000, unit: "per_image", tier: "fixture" }, source }, licence: { commercialUse: { value: "allowed", source } }, deprecation: { value: { status: "active" }, source } };
 const atlas: CatalogEntry = { ...fal, provider: "atlasCloud", model: "atlas-test" };
 const entries = [fal, atlas];
 const catalog: ProviderCatalog = { revision: "test", entries, entry: (p, m) => entries.find((e) => e.provider === p && e.model === m), forClass: (cls) => entries.filter((e) => e.operationClasses.includes(cls)) };
 const options = { use: "commercial" as const, now: Date.UTC(2026, 10, 30), holdOf: () => null, standingOf: {}, catalog, quotes, priceOf: () => 100, affiliates: { atlasCloud: { link: "https://example.org/referral", program: "test", enrolledOn: "2026-11-16" } } };
 const initial = await studioSetupView(db, account, options);
 expect(initial.steps.map((step) => step.provider)).toEqual(["atlasCloud"]);
 expect(initial.steps[0]?.covers.map((row) => row.id)).toEqual(["stills"]);
 expect(initial.steps[0]?.signUp?.disclosure).toContain("referral fee");
 expect(initial.steps[0]?.testable).toBe(true);
 expect(initial.limits?.classes.map((row) => row.operationClass)).toEqual(["poc-study", "board-study", "shot-still"]);
 await studioSetupSkip(db, account, "atlasCloud", true);
 await studioSetupSkip(db, account, "atlasCloud", true);
 expect(await db.get(studioSetupPath(account))).toEqual({ skipped: ["atlasCloud"] });
 const skipped = await studioSetupView(db, account, options);
 expect(skipped.steps.map((step) => step.provider)).toEqual(["fal"]);
 expect(skipped.steps[0]?.testable).toBe(false);
 expect(skipped.skipped.map((entry) => entry.provider)).toEqual(["atlasCloud"]);
 await studioSetupSkip(db, account, "fal", true);
 const none = await studioSetupView(db, account, options);
 expect(none.steps).toEqual([]);
 expect(none.headline).toBe("Providers you skipped are needed to cover some kinds.");
 expect(none.uncovered.map((kind) => kind.id)).toEqual(["stills"]);
 await studioSetupSkip(db, account, "atlasCloud", false);
 expect((await studioSetupView(db, account, options)).steps.map((step) => step.provider)).toEqual(["atlasCloud"]);
 await expect(studioSetupSkip(db, account, "luma", true)).rejects.toThrow("invalid studio setup provider");
 await expect(studioSetupSkip(db, account, "missing", true)).rejects.toThrow("invalid studio setup provider");
});

test("each step says what it adds and what skipping it does; the limits and skipped lines follow storage", async () => {
 const db = new MemoryStateDatabase();
 const base = loadProviderCatalog().forClass("shot-still").find((entry) => entry.provider === "fal")!;
 const fal: CatalogEntry = { ...base, provider: "fal", model: "fal-test", operationClasses: ["poc-study", "board-study", "shot-still"], quoteRate: { value: { amountMicroUsd: 20_000, unit: "per_image", tier: "fixture" }, source }, licence: { commercialUse: { value: "allowed", source } }, deprecation: { value: { status: "active" }, source } };
 const atlas: CatalogEntry = { ...fal, provider: "atlasCloud", model: "atlas-test" };
 const entries = [fal, atlas];
 const catalog: ProviderCatalog = { revision: "test", entries, entry: (p, m) => entries.find((e) => e.provider === p && e.model === m), forClass: (cls) => entries.filter((e) => e.operationClasses.includes(cls)) };
 const options = { use: "commercial" as const, now: Date.UTC(2026, 10, 30), holdOf: () => null, standingOf: {}, catalog, quotes, priceOf: () => 100 };
 const initial = await studioSetupView(db, account, options);
 const step = initial.steps[0]!;
 expect(step.provider).toBe("atlasCloud");
 expect(step.covers.map((cover) => [cover.id, cover.state])).toEqual([["stills", "needs_key"]]);
 expect(step.adds).toBe("sketches and stills.");
 expect(step.covers[0]?.text).toBe("Needs your key");
 expect(step.skipLine).toBe("If you skip Atlas Cloud, the studio looks for the fewest other providers that add sketches and stills.");
 expect(step.signUp?.question).toBe("No Atlas Cloud account yet?");
 expect(step.saveKey.label).toBe("Atlas Cloud key");
 expect(initial.limitsLine).toBe("Nothing is spent on sketches and stills until each has a making cap.");
 expect(initial.skippedLine).toBeNull();

 // A refused fal key is the state the fal step carries once Atlas Cloud is skipped.
 await db.transaction(async (tx) => {
  tx.set(`providerCredentials/${hostedCredentialDocumentId(account, "fal")}`, { schema: 1, revision: 1, state: "active" });
  tx.set(providerProbePath(account, "fal"), { format: PROVIDER_PROBE_FORMAT, provider: "fal", credentialRevision: 1, endpointId: "fal.flux", result: "forbidden", httpStatus: 403, checkedAt: options.now });
 });
 await studioSetupSkip(db, account, "atlasCloud", true);
 const refused = await studioSetupView(db, account, options);
 expect(refused.steps.map((item) => [item.provider, item.covers.map((cover) => cover.state)])).toEqual([["fal", ["key_failing"]]]);
 expect(refused.skippedLine).toBe("Skipped: Atlas Cloud.");
 await studioSetupSkip(db, account, "fal", true);
 const both = await studioSetupView(db, account, options);
 expect(both.skippedLine).toBe("Skipped: Atlas Cloud and fal.");
 // Nothing the studio can make and nothing a step adds: the line names no kind and claims no cap.
 expect(both.limitsLine).toBe("Each kind of work you add needs a making cap before anything is spent on it.");

 // A working Atlas Cloud key with every class capped: no kind waits on a cap.
 await studioSetupSkip(db, account, "atlasCloud", false);
 await db.transaction(async (tx) => {
  tx.set(`providerCredentials/${hostedCredentialDocumentId(account, "atlasCloud")}`, { schema: 1, revision: 1, state: "active" });
  tx.set(operationClassSettingsPath(account), { schemaVersion: 1, revision: 1, classes: Object.fromEntries(["poc-study", "board-study", "shot-still"].map((id) => [id, { maxOperationMicroUsd: 1_000_000 }])) });
 });
 const capped = await studioSetupView(db, account, options);
 expect(capped.coverage.ready).toBe(1);
 expect(capped.limitsLine).toBe("Every kind of work the studio can make has a making cap.");
});

test("setup never offers a key for sound effects with no quote path", async () => {
 const db = new MemoryStateDatabase();
 const entry: CatalogEntry = {
  ...loadProviderCatalog().forClass("sound-effect").find((item) => item.provider === "elevenLabs")!,
  quoteRate: { unknown: true },
  licence: { commercialUse: { value: "allowed", source } },
  deprecation: { value: { status: "active" }, source },
 };
 const entries = [entry];
 const catalog: ProviderCatalog = { revision: "test", entries, entry: (p, m) => entries.find((e) => e.provider === p && e.model === m), forClass: (cls) => entries.filter((e) => e.operationClasses.includes(cls)) };
 const noQuote = {
  async quote(item: CatalogEntry, operationClass: typeof entry.operationClasses[number]) {
   return { provider: item.provider, model: item.model, operationClass, basis: "none" as const, maximumMicroUsd: null, source: null };
  }
 };
 for (const use of ["commercial", "non_commercial"] as const) {
  const view = await studioSetupView(db, account, { use, now: Date.UTC(2026, 10, 30), holdOf: () => null, standingOf: {}, catalog, quotes: noQuote, priceOf: () => null });
  expect(view.steps).toEqual([]);
  expect(view.coverage.kinds.find((kind) => kind.id === "sound-effects")!.reason).toContain("No bound price is confirmed");
 }
 const priced: CatalogEntry = { ...entry, quoteRate: { value: { amountMicroUsd: 100, unit: "per_request", tier: "fixture" }, source } };
 const pricedCatalog: ProviderCatalog = { revision: "test", entries: [priced], entry: (p, m) => p === priced.provider && m === priced.model ? priced : undefined, forClass: (cls) => priced.operationClasses.includes(cls) ? [priced] : [] };
 const pricedView = await studioSetupView(db, account, { use: "commercial", now: Date.UTC(2026, 10, 30), holdOf: () => null, standingOf: {}, catalog: pricedCatalog, quotes, priceOf: () => 100 });
 expect(pricedView.steps.map((step) => step.provider)).toEqual(["elevenLabs"]);
});

test("setup names the class when a saved provider's cap is too low", async () => {
 const db = new MemoryStateDatabase();
 const base = loadProviderCatalog().forClass("still-edit").find((entry) => entry.provider === "fal")!;
 const entry: CatalogEntry = { ...base, quoteRate: { value: { amountMicroUsd: 20_000, unit: "per_image", tier: "fixture" }, source }, licence: { commercialUse: { value: "allowed", source } }, deprecation: { value: { status: "active" }, source } };
 const catalog: ProviderCatalog = { revision: "test", entries: [entry], entry: (p, m) => p === entry.provider && m === entry.model ? entry : undefined, forClass: (cls) => entry.operationClasses.includes(cls) ? [entry] : [] };
 await db.transaction(async (tx) => {
  tx.set(`providerCredentials/${hostedCredentialDocumentId(account, "fal")}`, { schema: 1, revision: 1, state: "active" });
  tx.set(operationClassSettingsPath(account), { schemaVersion: 1, revision: 1, classes: { "still-edit": { maxOperationMicroUsd: 10_000 } } });
 });
 const view = await studioSetupView(db, account, { use: "commercial", now: Date.UTC(2026, 10, 30), holdOf: () => null, standingOf: {}, catalog, quotes, priceOf: () => 20_000 });
 expect(view.steps).toEqual([]);
 expect(view.limits?.classes).toEqual([{ operationClass: "still-edit", label: "Changing a still by a note" }]);
 expect(view.limitsLine).toBe("Check the making caps for change a still before spending.");
});

test("the headline never promises coverage a skip has taken away", () => {
 expect(studioSetupHeadline(2, 2, [])).toBe("Set up 2 providers to cover the available kinds.");
 const partial = studioSetupHeadline(1, 3, ["Music", "Speech"]);
 expect(partial).toBe("Set up 1 provider to cover what they can. music and speech stay uncovered while the providers you skipped are left out.");
 expect(partial).not.toContain("available kinds");
 expect(studioSetupHeadline(1, 2, ["Music"])).toContain("music stays uncovered");
 expect(studioSetupHeadline(0, 1, ["Music"])).toBe("Providers you skipped are needed to cover some kinds.");
 expect(studioSetupHeadline(0, 0, [])).toBe("No provider keys need to be added for the available kinds.");
});
