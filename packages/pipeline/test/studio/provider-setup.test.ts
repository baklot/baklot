import { expect, test } from "bun:test";
import type { CatalogEntry } from "../../../core/src/provider-catalog-entry.ts";
import type { StudioKindId } from "../../../core/src/kinds-of-work.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { studioSetupPath, studioSetupSkip, studioSetupView, studioSmallestCover, type StudioCoverCandidate } from "../../src/hosted/studio/provider-setup.ts";

const account = "setup";
const source = { kind: "provider_document" as const, observedAt: "2026-11-16", url: "https://example.org/model" };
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
 const fal: CatalogEntry = { ...base, provider: "fal", model: "fal-test", operationClasses: ["poc-study", "board-study", "shot-still"], licence: { commercialUse: { value: "allowed", source } }, deprecation: { value: { status: "active" }, source } };
 const atlas: CatalogEntry = { ...fal, provider: "atlasCloud", model: "atlas-test" };
 const entries = [fal, atlas];
 const catalog: ProviderCatalog = { revision: "test", entries, entry: (p, m) => entries.find((e) => e.provider === p && e.model === m), forClass: (cls) => entries.filter((e) => e.operationClasses.includes(cls)) };
 const options = { use: "commercial" as const, now: Date.UTC(2026, 10, 30), holdOf: () => null, standingOf: {}, catalog, priceOf: () => 100, affiliates: { atlasCloud: { link: "https://example.org/referral", program: "test", enrolledOn: "2026-11-16" } } };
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
