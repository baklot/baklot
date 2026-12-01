import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { loadProviderCatalog } from "../../../packages/pipeline/src/hosted/provider-catalog.ts";
import { TariffRepository, tariffSigningBytes, type VerifiedTariffStatement } from "../../../packages/pipeline/src/hosted/tariff-state.ts";
import { interpretationQuote } from "../../../packages/pipeline/src/hosted/studio/interpretation-pricing.ts";
import { studioReferenceQuotes } from "../server/reference-quotes.ts";
import { textModelFactsOf } from "../server/model-facts.ts";
import { testDeps } from "./support.ts";

const NOW = Date.UTC(2026, 10, 17);

test("catalog rate and token rate use sourced reference jobs, Atlas remains unbound", async () => {
 const catalog = loadProviderCatalog();
 const deps = testDeps({ clock: { now: () => NOW } });
 const port = studioReferenceQuotes(deps, "account");
 const atlas = catalog.forClass("shot-video").find((entry) => entry.provider === "atlasCloud" && "value" in entry.listPrice)!;
 expect(await port.quote(atlas, "shot-video")).toMatchObject({ basis: "vendor_prices_each_request", maximumMicroUsd: null });
 const base = catalog.forClass("shot-video").find((entry) => entry.provider === "kie")!;
 const source = { kind: "provider_document" as const, url: "https://example.test/rate", observedAt: "2026-11-16" };
 const priced = { ...base, quoteRate: { value: { amountMicroUsd: 123, unit: "per_second_output" as const, tier: "standard" }, source } };
 expect(await port.quote(priced, "shot-video")).toMatchObject({ basis: "catalog_rate", maximumMicroUsd: 615, source: { url: source.url, observedAt: source.observedAt } });
 expect(await port.quote({ ...priced, quoteRate: { unknown: true } }, "shot-video")).toMatchObject({ basis: "none", maximumMicroUsd: null, source: null });
 const text = catalog.forClass("change-interpretation").find((entry) => {
  const facts = textModelFactsOf(entry.provider, entry.model);
  return facts !== null && interpretationQuote(facts, { countedInput: 100_000, outputCap: 2_000, today: "2026-11-17" }) !== null;
 });
 if (text === undefined) throw new Error("catalog has no quotable text model");
 const facts = textModelFactsOf(text.provider, text.model)!;
 expect(await port.quote(text, "change-interpretation")).toMatchObject({ basis: "token_rate", maximumMicroUsd: interpretationQuote(facts, { countedInput: 100_000, outputCap: 2_000, today: "2026-11-17" }), source: { url: facts.rateSource.url, observedAt: facts.rateSource.observedAt } });
});

test("Oxen uses only the account's current verified tariff", async () => {
 const keys = generateKeyPairSync("ed25519");
 const deps = testDeps({ clock: { now: () => NOW }, pricing: { trustedTariffKeys: { signer: keys.publicKey }, quoteMaxAgeMs: null } });
 const entry = loadProviderCatalog().forClass("shot-video").find((item) => item.provider === "oxen")!;
 const port = studioReferenceQuotes(deps, "account");
 expect(await port.quote(entry, "shot-video")).toMatchObject({ basis: "none", maximumMicroUsd: null });
 const statement: VerifiedTariffStatement = { schema: 1, accountId: "account", provider: "oxen.video", model: entry.model, revision: 1, capability: "video", maximumMicros: 1234, coverage: "all-provider-accepted-requests", validFromMs: NOW - 1000, validUntilMs: NOW + 1000, evidenceUrl: "https://example.test/tariff", evidenceDigest: `sha256:${"a".repeat(64)}`, signerId: "signer" };
 const tariff = { statement, signature: sign(null, tariffSigningBytes(statement), keys.privateKey).toString("base64") };
 await new TariffRepository(deps.db, "account", { signer: keys.publicKey }, () => NOW).install(tariff, 0);
 expect(await port.quote(entry, "shot-video")).toMatchObject({ basis: "tariff", maximumMicroUsd: 1234, source: { url: statement.evidenceUrl, observedAt: new Date(statement.validFromMs).toISOString() } });
 expect(await studioReferenceQuotes(deps, "another-account").quote(entry, "shot-video")).toMatchObject({ basis: "none", maximumMicroUsd: null });
});

test("a per-character rate carries the floor admission's own quote function gives for one character", async () => {
  const catalog = loadProviderCatalog();
  const port = studioReferenceQuotes(testDeps({ clock: { now: () => Date.UTC(2026, 10, 30) } }), "account");
  const speech = catalog.forClass("scratch-narration").find((entry) => entry.provider === "elevenLabs" && "value" in entry.quoteRate && entry.quoteRate.value.unit === "per_1k_characters")!;
  const quote = await port.quote(speech, "scratch-narration");
  expect(quote.minimumMicroUsd).toBe(Math.ceil(("value" in speech.quoteRate ? speech.quoteRate.value.amountMicroUsd : 0) / 1000));
  expect(quote.minimumMicroUsd!).toBeLessThan(quote.maximumMicroUsd!);
  const still = catalog.forClass("still-edit").find((entry) => entry.provider === "fal" && "value" in entry.quoteRate)!;
  expect((await port.quote(still, "still-edit")).minimumMicroUsd).toBeUndefined();
});
