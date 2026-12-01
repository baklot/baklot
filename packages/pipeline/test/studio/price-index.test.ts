import { expect, test } from "bun:test";
import { OPERATION_CLASSES, type OperationClass } from "../../../core/src/operation-classes.ts";
import { selectProvider } from "../../../core/src/provider-selection.ts";
import type { CatalogEntry } from "../../../core/src/provider-catalog-entry.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { studioPriceIndexView, studioKindReferencePrices, studioReadRange } from "../../src/hosted/studio/price-index.ts";
import { studioClassHold } from "../../src/hosted/studio/class-holds.ts";
import type { StudioHoldLookup } from "../../src/hosted/studio/provider-pages.ts";
import { studioEstimateSelection } from "../../src/hosted/studio/provider-pages.ts";
import type { StudioReferenceQuotePort } from "../../src/hosted/studio/reference-quote.ts";
import { STUDIO_KINDS, type StudioKindId } from "../../../core/src/kinds-of-work.ts";
import { KIE_SHOT_VIDEO_MODEL } from "../../../core/src/kie-request-shape.ts";
import { studioRouteFor } from "../../../core/src/provider-endpoints.ts";
import { studioReferenceQuotes } from "../../../../apps/studio/server/reference-quotes.ts";
import { testDeps } from "../../../../apps/studio/test/support.ts";

const source = { kind: "provider_document" as const, url: "https://example.test/rates", observedAt: "2026-11-15" };
function fixture() {
 const base = loadProviderCatalog().forClass("shot-video").find((entry) => entry.provider === "kie" && "value" in entry.capabilities.startFrame && entry.capabilities.startFrame.value && "value" in entry.capabilities.imageToVideo && entry.capabilities.imageToVideo.value)!;
 if (!base) throw new Error("missing usable KIE fixture");
 const common = { ...base, operationClasses: ["shot-video" as const], requestShape: undefined, capabilities: { ...base.capabilities, startFrame: { value: true as const, source }, imageToVideo: { value: true as const, source } }, deprecation: { value: { status: "active" as const }, source } };
 const kie: CatalogEntry = { ...common, provider: "kie", model: "reference-kie", name: "KIE reference", identity: { unknown: true }, listPrice: { value: { amountMicroUsd: 900, unit: "per_request" }, source }, licence: { commercialUse: { unknown: true } } };
 const atlas: CatalogEntry = { ...common, provider: "atlasCloud", model: "reference-atlas", name: "Atlas reference", identity: { value: { id: "shared", name: "Shared model" }, source }, quoteRate: { unknown: true }, listPrice: { value: { amountMicroUsd: 200, unit: "per_request" }, source }, licence: { commercialUse: { value: "allowed", source } } };
 const oxen: CatalogEntry = { ...atlas, provider: "oxen", model: "reference-oxen", name: "Oxen reference", listPrice: { value: { amountMicroUsd: 1, unit: "per_request" }, source } };
 const entries = [kie, atlas, oxen];
 const catalog: ProviderCatalog = { revision: "fixture-revision", entries, entry: (p, m) => entries.find((entry) => entry.provider === p && entry.model === m), forClass: (cls) => entries.filter((entry) => entry.operationClasses.includes(cls)) };
 const port: StudioReferenceQuotePort = { async quote(entry, operationClass) { return { provider: entry.provider, model: entry.model, operationClass, basis: entry.provider === "atlasCloud" ? "vendor_prices_each_request" : "catalog_rate", maximumMicroUsd: entry.provider === "atlasCloud" ? null : entry.provider === "kie" ? 100 : 1, source: { label: source.url, url: source.url, observedAt: source.observedAt } }; } };
 const holdOf = (provider: string, _cls: OperationClass) => provider === "oxen" ? { kind: "deferred" as const, reason: "deferred by the owner", sentence: "Deferred.", anchor: { document: "fixture", lines: "1", quote: "deferred" } } : provider === "kie" ? { kind: "result_route_unverified" as const, reason: "its result route is not verified yet", sentence: "Held." } : null;
 return { entries, catalog, port, holdOf };
}
async function configured() {
 const db = new MemoryStateDatabase();
 await db.transaction(async (tx) => { for (const provider of ["kie", "atlasCloud", "oxen"]) tx.set(`providerCredentials/${hostedCredentialDocumentId("account", provider)}`, { schema: 1, state: "active", revision: 1 }); });
 return db;
}

test("estimate uses selectProvider over the reference amounts, with unverified holds visible", async () => {
 const { entries, catalog, port, holdOf } = fixture();
 const credentials = ["kie", "atlasCloud", "oxen"].map((provider) => ({ provider, state: "active" as const }));
 const expected = selectProvider({
  accountId: "listed-prices", candidates: entries.map(({ provider, model }) => ({ provider, model })),
  rule: { mode: "cheapest_eligible", permitted: entries.filter((entry) => entry.provider !== "oxen").map(({ provider, model }) => ({ provider, model })), fallback: true, estimates: false },
  requirements: { generatorProhibited: false, capabilities: OPERATION_CLASSES["shot-video"].requiredCapabilities, limits: {}, commercialUse: false },
  catalog: { kind: "consulted", revision: catalog.revision, entries, nowDate: "2026-11-16" }, credentials,
  quotes: entries.map((entry, index) => ({ provider: entry.provider, model: entry.model, ref: `reference-${index}`, accountId: "listed-prices", maximumMicroUsd: entry.provider === "kie" ? 100 : entry.provider === "atlasCloud" ? 200 : 1, source: "provider_facts" as const, current: true })),
  maxOperationMicroUsd: Number.MAX_SAFE_INTEGER, budgets: { kind: "not_consulted" }
 });
 const quotes = await Promise.all(entries.map((entry) => port.quote(entry, "shot-video")));
 const actual = studioEstimateSelection(catalog, credentials, ["shot-video"], false, "2026-11-16", { draft: "any", referenceQuotes: quotes, holdOf })[0]!.selection;
 expect(actual).toEqual(expected);
 if (actual?.status !== "selected") throw new Error("expected a pick");
 expect(actual.chosen.provider).toBe("kie");
 const view = await studioPriceIndexView(await configured(), "account", "shots", "non_commercial", { catalog, quotes: port, holdOf, now: Date.UTC(2026, 10, 16) });
 expect(view.pick).toContain("KIE reference");
 expect(view.pick).toContain("The studio holds this route: its result route is not verified yet.");
 expect(view.unmatchedCount).toBe(1);
 const offers = view.groups.flatMap((group) => group.offers);
 expect(offers.find((offer) => offer.provider === "kie")?.hold).toBe("The studio holds this route: its result route is not verified yet.");
 expect(offers.find((offer) => offer.provider === "kie")?.listed).toMatchObject({ rateMicros: 900, unit: "per_request" });
 expect(view.fallbackOrder).toEqual(["Atlas reference on Atlas Cloud"]);
 expect(offers.find((offer) => offer.provider === "oxen")?.standing).toBe("excluded");
 expect(offers.find((offer) => offer.provider === "atlasCloud")?.standing).toBe("fallback");
 const atlas = offers.find((offer) => offer.provider === "atlasCloud")!;
 expect(atlas.reference.maximumMicroUsd).toBeNull();
 expect(atlas.reference.line).not.toContain("Bound");
 expect(atlas.reference.line).toContain("vendor prices each request");
 for (const offer of offers) { expect(offer.listed.line).toContain(source.url); expect(offer.listed.line).toContain(source.observedAt); expect(offer.reference.line).toContain(source.url); expect(offer.reference.line).toContain(source.observedAt); }
 const commercial = await studioPriceIndexView(await configured(), "account", "shots", "commercial", { catalog, quotes: port, holdOf, now: Date.UTC(2026, 10, 16) });
 expect(commercial.pick).toContain("Atlas reference");
 const commercialKie = commercial.groups.flatMap((group) => group.offers).find((offer) => offer.provider === "kie")!;
 expect(commercialKie.standingLine).toContain("commercial terms");
 // Excluded, so the studio would not use its route for the estimate: the hold is not said beside the exclusion.
 expect(commercialKie).toMatchObject({ standing: "excluded", hold: null });
});

test("setup reference prices leave unknown as null and keep the cheapest per kind", async () => {
 const { catalog, port } = fixture();
 const priceOf = await studioKindReferencePrices(catalog, port);
 expect(priceOf("kie", "shots")).toBe(100);
 expect(priceOf("atlasCloud", "shots")).toBe(200);
 expect(priceOf("fal", "shots")).toBeNull();
 expect(priceOf("kie", "music")).toBeNull();
});

test("missing quotes and keys exclude offers and a bound Atlas quote is refused", async () => {
 const { catalog, port, holdOf } = fixture();
 const noKieQuote: StudioReferenceQuotePort = {
  async quote(entry, cls) {
   return entry.provider === "kie" ? { provider: entry.provider, model: entry.model, operationClass: cls, basis: "none", maximumMicroUsd: null, source: null } : port.quote(entry, cls);
  }
 };
 const noQuote = await studioPriceIndexView(await configured(), "account", "shots", "non_commercial", { catalog, quotes: noKieQuote, holdOf });
 expect(noQuote.groups.flatMap((group) => group.offers).find((offer) => offer.provider === "kie")?.standingLine).toContain("no comparable reference price");
 const noKeys = await studioPriceIndexView(new MemoryStateDatabase(), "account", "shots", "non_commercial", { catalog, quotes: port, holdOf });
 expect(noKeys.pick).toContain("No estimate pick");
 expect(noKeys.groups.flatMap((group) => group.offers).find((offer) => offer.provider === "kie")?.standingLine).toContain("key is not saved");
 const badAtlas: StudioReferenceQuotePort = {
  async quote(entry, cls) {
   const quote = await port.quote(entry, cls);
   return entry.provider === "atlasCloud" ? { ...quote, basis: "catalog_rate", maximumMicroUsd: 1 } : quote;
  }
 };
 await expect(studioPriceIndexView(await configured(), "account", "shots", "commercial", { catalog, quotes: badAtlas, holdOf })).rejects.toThrow("Atlas Cloud reference quote cannot be bound");
});

test("each offer carries its amounts apart from their notes and cites, and the kinds name their group", async () => {
 const { catalog, port, holdOf } = fixture();
 const view = await studioPriceIndexView(await configured(), "account", "shots", "non_commercial", { catalog, quotes: port, holdOf, now: Date.UTC(2026, 10, 16) });
 const offers = view.groups.flatMap((group) => group.offers);
 const kie = offers.find((offer) => offer.provider === "kie")!;
 expect([kie.listed.amount, kie.reference.amount]).toEqual(["$0.0009", "$0.0001"]);
 expect(kie.listed.note).toBe("$0.0009 per request.");
 expect(kie.reference.note).toBe("Based on the provider's sourced rate. The sourced rate is for the 4k-no-audio tier.");
 // A source whose label is its address is cited by the page's host, with the day it was read.
 const cite = { text: "example.test", href: source.url, date: "15 November 2026" };
 expect([kie.listed.cite, kie.reference.cite]).toEqual([cite, cite]);
 // The vendor prices each Atlas request: no amount is shown as bound, and its note says why.
 const atlas = offers.find((offer) => offer.provider === "atlasCloud")!;
 expect(atlas.reference.amount).toBeNull();
 expect(atlas.reference.note).toBe("The vendor prices each request.");
 for (const offer of offers) {
  expect(offer.listed.line).toContain(offer.listed.note);
  if (offer.listed.amount !== null) expect(offer.listed.line).toContain(`Reference price: ${offer.listed.amount}.`);
 }
 expect(view.catalogLine).toBe(`Catalog ${catalog.revision.replace(/^sha256:/, "").slice(0, 12)}, prices read 15 November 2026. A listed price is a reference; a run is bound to its own price for the exact request.`);
 expect([view.labels.listed, view.labels.reference, view.labels.standing]).toEqual(["Listed price", "A run is bound to", "The studio"]);
 expect(view.kinds.map((kind) => [kind.id, kind.group])).toContainEqual(["shots", "Video"]);
 expect(view.kinds.map((kind) => [kind.id, kind.group])).toContainEqual(["reading-writing", "Language models"]);
});

test("the days listed prices were read say the month and year once where they repeat", () => {
 expect(studioReadRange([])).toBeNull();
 expect(studioReadRange(["2026-11-16", "not a day"])).toBe("16 November 2026");
 expect(studioReadRange(["2026-11-16", "2026-11-11", "2026-11-13"])).toBe("11 to 16 November 2026");
 expect(studioReadRange(["2026-11-02", "2026-10-28"])).toBe("28 October to 2 November 2026");
 expect(studioReadRange(["2027-01-04", "2026-12-30"])).toBe("30 December 2026 to 4 January 2027");
});

test("an unstated listed unit keeps its citation but shows no dollar figure in offer sentences", async () => {
 const { entries, port, holdOf } = fixture();
 const changed = entries.map((entry) => entry.provider === "atlasCloud" || entry.provider === "kie" ? { ...entry, listPrice: { value: { amountMicroUsd: 100_000, unit: "unstated" as const }, source } } : entry);
 const catalog: ProviderCatalog = { revision: "test", entries: changed, entry: (p, m) => changed.find((entry) => entry.provider === p && entry.model === m), forClass: (cls) => changed.filter((entry) => entry.operationClasses.includes(cls)) };
 const view = await studioPriceIndexView(await configured(), "account", "shots", "commercial", { catalog, quotes: port, holdOf });
 const offer = view.groups.flatMap((group) => group.offers).find((item) => item.provider === "atlasCloud")!;
 expect(offer.listed.amount).toBeNull();
 expect(offer.listed.note).toBe("The listed unit is not stated, so the price cannot be compared.");
 expect([offer.listed.line, offer.listed.note, offer.reference.line, offer.reference.note].join(" ")).not.toContain("$");
 expect(offer.listed.cite).toEqual({ text: "example.test", href: source.url, date: "15 November 2026" });
 const bound = view.groups.flatMap((group) => group.offers).find((item) => item.provider === "kie")!;
 expect(bound.reference.maximumMicroUsd).toBe(100);
 expect(bound.reference.amount).toBeNull();
 expect([bound.listed.line, bound.listed.note, bound.reference.line, bound.reference.note].join(" ")).not.toContain("$");
});

test("tiered quote rates name the tier and the proven KIE mismatch is a ceiling", async () => {
 const { entries, port, holdOf } = fixture();
 const changed = entries.map((entry) => entry.provider === "kie"
  ? { ...entry, model: "kling-3.0/video", quoteRate: { value: { amountMicroUsd: 377_500, unit: "per_second_output" as const, tier: "4k-no-audio" }, source } }
  : entry.provider === "oxen" ? { ...entry, quoteRate: { value: { amountMicroUsd: 20, unit: "per_request" as const, tier: "special" }, source } } : entry);
 const catalog: ProviderCatalog = { revision: "test", entries: changed, entry: (p, m) => changed.find((entry) => entry.provider === p && entry.model === m), forClass: (cls) => changed.filter((entry) => entry.operationClasses.includes(cls)) };
 const view = await studioPriceIndexView(await configured(), "account", "shots", "commercial", { catalog, quotes: port, holdOf });
 const offers = view.groups.flatMap((group) => group.offers);
 const kie = offers.find((item) => item.provider === "kie")!;
 expect(kie.reference.note).toContain("4k-no-audio");
 expect(kie.reference.note).toContain("The studio sends a different tier, so this amount is an admission ceiling.");
 expect(kie.reference.line).toContain(kie.reference.note);
 const other = offers.find((item) => item.provider === "oxen")!;
 expect(other.reference.note).toContain("special");
 expect(other.reference.note).not.toContain("different tier");
});

test("setup has no reference for a provider missing a grouped class quote", async () => {
 const base = loadProviderCatalog().forClass("shot-still").find((entry) => entry.provider === "fal")!;
 const entry: CatalogEntry = { ...base, operationClasses: ["poc-study", "board-study", "shot-still"] };
 const catalog: ProviderCatalog = { revision: "test", entries: [entry], entry: (p, m) => entry.provider === p && entry.model === m ? entry : undefined, forClass: (cls) => entry.operationClasses.includes(cls) ? [entry] : [] };
 const port: StudioReferenceQuotePort = { async quote(item, operationClass) {
  const common = { provider: item.provider, model: item.model, operationClass };
  return operationClass === "board-study" ? { ...common, basis: "none", maximumMicroUsd: null, source: null }
   : { ...common, basis: "catalog_rate", maximumMicroUsd: 100, source: { label: source.url, url: source.url, observedAt: source.observedAt } };
 } };
 expect((await studioKindReferencePrices(catalog, port))("fal", "stills")).toBeNull();
});

const NOW = Date.UTC(2026, 10, 30);
const ATLAS_RUN = "Atlas Cloud prices the exact request when it runs, so a run may pick it.";
const REFERENCE_RUN = "This estimate is for the reference job. A run is priced for its own request.";
const realQuotes = () => studioReferenceQuotes(testDeps({ clock: { now: () => NOW } }), "account");
async function keyed(provider: string): Promise<MemoryStateDatabase> {
 const db = new MemoryStateDatabase();
 await db.transaction(async (tx) => { tx.set(`providerCredentials/${hostedCredentialDocumentId("account", provider)}`, { schema: 1, state: "active", revision: 1 }); });
 return db;
}

test("with only a KIE key, the top Shots pick says its 4K amount is an admission ceiling", async () => {
 const view = await studioPriceIndexView(await keyed("kie"), "account", "shots", "commercial", { catalog: loadProviderCatalog(), quotes: realQuotes(), now: NOW });
 const kie = view.groups.flatMap((group) => group.offers).find((offer) => offer.provider === "kie" && offer.model === KIE_SHOT_VIDEO_MODEL)!;
 expect(view.pick).toBe(`The estimate picks ${kie.name} on KIE at $1.8875, based on the provider's sourced rate. The sourced rate is for the 4k-no-audio tier. The studio sends a different tier, so this amount is an admission ceiling.`);
 expect(kie.reference.note).toContain("The studio sends a different tier, so this amount is an admission ceiling.");
});

test("the run note names Atlas Cloud only for kinds whose class has an Atlas route", async () => {
 const catalog = loadProviderCatalog();
 const runNoteOf = async (kind: StudioKindId) => (await studioPriceIndexView(new MemoryStateDatabase(), "account", kind, "commercial", { catalog, quotes: realQuotes(), now: NOW })).runDifference;
 expect(await runNoteOf("shots")).toBe(ATLAS_RUN);
 expect(await runNoteOf("sound-effects")).toBe(REFERENCE_RUN);
 for (const kind of STUDIO_KINDS) {
  const served = kind.classes.some((cls) => studioRouteFor("atlasCloud", cls) !== null);
  expect(await runNoteOf(kind.id)).toBe(served ? ATLAS_RUN : REFERENCE_RUN);
 }
});

test("the run note names Atlas Cloud only where its route is not held", async () => {
 const catalog = loadProviderCatalog();
 const run = async (kind: StudioKindId, holdOf?: StudioHoldLookup) => (await studioPriceIndexView(new MemoryStateDatabase(), "account", kind, "commercial", { catalog, quotes: realQuotes(), now: NOW, ...(holdOf === undefined ? {} : { holdOf }) })).runDifference;
 // 3D is registered for Atlas Cloud and its class is held.
 expect(studioRouteFor("atlasCloud", "model-3d")).not.toBeNull();
 const classHeld = (_provider: string, cls: OperationClass) => studioClassHold(cls) === null ? null : { kind: "mesh_delivery" as const, reason: "held", sentence: "Held." };
 expect(await run("models-3d", classHeld)).toBe(REFERENCE_RUN);
 // A kind Atlas serves with no hold still says a run may pick it.
 expect(await run("shots", classHeld)).toBe(ATLAS_RUN);
 // A route held for any reason is not one a run can pick.
 const unverified = (provider: string) => provider === "atlasCloud" ? { kind: "result_route_unverified" as const, reason: "its result route is not verified yet", sentence: "Held." } : null;
 expect(await run("shots", unverified)).toBe(REFERENCE_RUN);
});

test("a Checks model with no bound reference is excluded even with its key saved", async () => {
 const view = await studioPriceIndexView(await keyed("openai"), "account", "checks", "commercial", { catalog: loadProviderCatalog(), quotes: realQuotes(), now: NOW });
 const offers = view.groups.flatMap((group) => group.offers);
 const gpt = offers.find((offer) => offer.provider === "openai" && offer.model === "gpt-4o")!;
 expect(gpt.reference.basis).toBe("none");
 expect(gpt).toMatchObject({ standing: "excluded", standingLine: "Excluded: no bound price is confirmed." });
 expect(offers.filter((offer) => offer.standing === "eligible").every((offer) => offer.reference.basis !== "none")).toBe(true);
 expect(view.pick).toBe("Checks keep the model their controls were confirmed on.");
});
