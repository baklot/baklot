import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { BACKLOT_PROVIDER_CATALOG_ENTRY_SCHEMA_SHA256, validateCatalogEntry } from "../src/provider-catalog-entry.ts";
import { readJson, repoPath, schemaIdOf, validatorFor } from "./contracts/harness.ts";
import { mediaCatalogFiles, textCatalogFile } from "../../../apps/studio/proof/fixture-pack/data.ts";

/** Phase E contract A: the catalog entry mirror, pinned to contracts/catalog/entry.schema.json. */

const SCHEMA = "contracts/catalog/entry.schema.json";
const KIE = "valid-kie-kling-3-0-video.json";

type Obj = Record<string, unknown>;

function asObject(value: unknown): Obj {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`expected an object, got ${JSON.stringify(value)}`);
  return value as Obj;
}

function fixture(name: string): Obj {
  const entry = Object.values(mediaCatalogFiles()).flatMap((file) => file.entries).find((item) => item.provider === "kie");
  if (!entry) throw new Error("synthetic KIE fixture missing");
  const value = clone(asObject(entry));
  if (name === "invalid-fact-value-without-source.json") asObject(value.capabilities).startFrame = { value: true };
  if (name === "invalid-quote-rate-unstated.json") value.quoteRate = { value: { amountMicroUsd: 1, unit: "unstated", tier: "synthetic" }, source: { kind: "measurement", observedAt: "2026-12-01" } };
  return value;
}

function clone(value: Obj): Obj {
  return JSON.parse(JSON.stringify(value)) as Obj;
}

const validNames = [KIE];
const invalidNames = ["invalid-fact-value-without-source.json", "invalid-quote-rate-unstated.json"];

describe("provider catalog entry mirror", () => {
  test("the entry schema sha256 equals BACKLOT_PROVIDER_CATALOG_ENTRY_SCHEMA_SHA256", () => {
    const digest = createHash("sha256").update(readFileSync(repoPath(SCHEMA))).digest("hex");
    expect(digest).toBe(BACKLOT_PROVIDER_CATALOG_ENTRY_SCHEMA_SHA256);
  });

  test("the fixture directory has valid and invalid entries to check", () => {
    expect(validNames.length).toBeGreaterThan(0);
    expect(invalidNames.length).toBeGreaterThan(0);
  });

  test("the mirror accepts every valid fixture in contracts/catalog/entry/", () => {
    for (const name of validNames) {
      const result = validateCatalogEntry(fixture(name));
      expect({ name, valid: result.valid }).toEqual({ name, valid: true });
    }
  });

  test("the mirror rejects every invalid fixture in contracts/catalog/entry/ that the schema rejects", () => {
    const validate = validatorFor(schemaIdOf(SCHEMA));
    const schemaRejected = invalidNames.filter((name) => !validate(fixture(name)));
    expect(schemaRejected).toEqual(invalidNames);
    for (const name of schemaRejected) {
      const result = validateCatalogEntry(fixture(name));
      expect({ name, valid: result.valid }).toEqual({ name, valid: false });
    }
  });

  test("optional media rates preserve old records and require a sourced rate", () => {
    const validate = validatorFor(schemaIdOf(SCHEMA));
    const old = clone(fixture(KIE));
    expect(validate(old)).toBe(true);
    expect(validateCatalogEntry(old).valid).toBe(true);
    const entry = clone(old);
    const source = { kind: "provider_document", url: "https://example.org/rates", observedAt: "2026-11-16" };
    entry.mediaInputRates = { image: { value: { inputMicros: 123, cachedInputMicros: null }, source } };
    entry.meshWhiteRate = { value: 100, source };
    entry.meshTexturedMultiplier = { value: 3, source };
    expect(validate(entry)).toBe(true);
    expect(validateCatalogEntry(entry).valid).toBe(true);
    entry.mediaInputRates = { image: { value: { inputMicros: 123, cachedInputMicros: null } } };
    expect(validate(entry)).toBe(false);
    expect(validateCatalogEntry(entry).valid).toBe(false);
  });

  test("language cards keep separate cache write prices at each duration and prompt tier", () => {
    const validate = validatorFor(schemaIdOf(SCHEMA));
    const entry = textCatalogFile().entries[0]!;
    const language = entry.language;
    const check = (expected: boolean) => {
      expect(validate(entry)).toBe(expected);
      const result = validateCatalogEntry(entry);
      expect(result.valid).toBe(expected);
      if (result.valid) expect(result.entry.language).toEqual(language);
    };
    check(true);
    for (const name of ["rateCard", "actualRateCard"] as const) {
      const tier: Obj = { threshold: 1000, inputMicros: 6, outputMicros: 8 };
      const card: Obj = { inputMicros: 3, outputMicros: 4, promptThresholds: [tier] };
      asObject(language)[name] = { value: card, source: language.rateCard.source };
      check(true);
      for (const rates of [card, tier]) {
        rates.cacheCreation30mMicros = 0;
        rates.cacheCreation1hMicros = 5;
        rates.cacheCreation12hMicros = 9;
        check(true);
        for (const field of ["cacheCreation30mMicros", "cacheCreation12hMicros"]) {
          const valid = rates[field];
          for (const invalid of [-1, 1.5, "2"]) {
            rates[field] = invalid;
            check(false);
          }
          rates[field] = valid;
        }
        rates.cacheCreation2hMicros = 7;
        check(false);
        delete rates.cacheCreation2hMicros;
      }
    }
    check(true);
  });

  test("each new capability requires a sourced boolean or an unknown fact", () => {
    const validate = validatorFor(schemaIdOf(SCHEMA));
    for (const capability of ["imageEdit", "videoEdit", "imageTo3d", "textTo3d", "readsImages", "readsVideo", "readsAudio", "structuredOutput"]) {
      const entry = clone(fixture(KIE));
      expect(validate(entry)).toBe(true);
      expect(validateCatalogEntry(entry).valid).toBe(true);
      asObject(entry.capabilities)[capability] = true;
      expect(validate(entry)).toBe(false);
      expect(validateCatalogEntry(entry).valid).toBe(false);
    }
  });

  test("each entry requires its name, identity and quote rate", () => {
    const validate = validatorFor(schemaIdOf(SCHEMA));
    for (const field of ["name", "identity", "quoteRate"]) {
      const entry = clone(fixture(KIE));
      delete entry[field];
      expect({ field, valid: validate(entry) }).toEqual({ field, valid: false });
      expect({ field, valid: validateCatalogEntry(entry).valid }).toEqual({ field, valid: false });
    }
  });

  test("price-index sources are rejected on non-identity facts", () => {
    const entry = clone(fixture(KIE));
    asObject(entry.capabilities).startFrame = {
      value: true,
      source: { kind: "price_index", observedAt: "2026-11-11" },
    };
    expect(validatorFor(schemaIdOf(SCHEMA))(entry)).toBe(false);
    expect(validateCatalogEntry(entry).valid).toBe(false);
  });

  test("only identity may use a price-index source", () => {
    const validate = validatorFor(schemaIdOf(SCHEMA));
    const source = { kind: "price_index", observedAt: "2026-11-11" };
    const entry = clone(fixture(KIE));
    entry.identity = { value: { id: "example-family", name: "Example family" }, source };
    expect(validate(entry)).toBe(true);
    expect(validateCatalogEntry(entry).valid).toBe(true);
    const facts: readonly [string[], unknown][] = [
      [["capabilities", "startFrame"], true],
      [["limits", "durationSeconds"], { min: 1, max: 5 }],
      [["limits", "aspectRatios"], ["16:9"]],
      [["limits", "resolutions"], [{ width: 1920, height: 1080 }]],
      [["limits", "inputBytes"], 1],
      [["limits", "promptChars"], 1],
      [["outputHosts"], ["example.com"]],
      [["rate", "requestsPerMinute"], 1],
      [["rate", "concurrentJobs"], 1],
      [["region"], ["us"]],
      [["licence", "commercialUse"], "allowed"],
      [["licence", "inputTraining"], "not_used"],
      [["deprecation"], { status: "active" }],
      [["listPrice"], { amountMicroUsd: 1, unit: "per_image" }],
      [["quoteRate"], { amountMicroUsd: 1, unit: "per_image", tier: "standard" }],
    ];
    for (const [path, value] of facts) {
      const changed = clone(entry);
      let target = changed;
      for (const segment of path.slice(0, -1)) target = asObject(target[segment]);
      target[path[path.length - 1]!] = { value, source };
      expect({ path, valid: validate(changed) }).toEqual({ path, valid: false });
      expect({ path, valid: validateCatalogEntry(changed).valid }).toEqual({ path, valid: false });
    }
  });

  test("quote rates reject unstated units and token list prices require their output rate", () => {
    const validate = validatorFor(schemaIdOf(SCHEMA));
    const entry = clone(fixture(KIE));
    entry.quoteRate = { value: { amountMicroUsd: 3, unit: "per_image", tier: "standard" }, source: { kind: "provider_document", observedAt: "2026-11-16" } };
    entry.listPrice = { value: { amountMicroUsd: 2, outputAmountMicroUsd: 4, unit: "per_million_input_tokens" }, source: { kind: "provider_document", observedAt: "2026-11-16" } };
    expect(validate(entry)).toBe(true);
    expect(validateCatalogEntry(entry).valid).toBe(true);
    asObject(asObject(entry.listPrice).value).outputAmountMicroUsd = undefined;
    expect(validate(entry)).toBe(false);
    expect(validateCatalogEntry(entry).valid).toBe(false);
    expect(validate(fixture("invalid-quote-rate-unstated.json"))).toBe(false);
    expect(validateCatalogEntry(fixture("invalid-quote-rate-unstated.json")).valid).toBe(false);
  });

  test("a start-frame fact with a value and no source is rejected at capabilities.startFrame", () => {
    const result = validateCatalogEntry(fixture("invalid-fact-value-without-source.json"));
    expect(result.valid).toBe(false);
    if (result.valid) throw new Error("unreachable");
    expect(result.failures.map((failure) => failure.field)).toContain("capabilities.startFrame");
  });

  test("the mirror rejects durationSeconds with min above max", () => {
    const entry = clone(fixture(KIE));
    asObject(entry.limits).durationSeconds = {
      value: { min: 16, max: 8 },
      source: { kind: "provider_document", url: "https://kie.ai/kling-3-0", observedAt: "2026-11-11" },
    };
    const result = validateCatalogEntry(entry);
    expect(result.valid).toBe(false);
    if (result.valid) throw new Error("unreachable");
    expect(result.failures).toEqual([{ field: "limits.durationSeconds.value", reason: "min must not be above max" }]);
  });

  test("the mirror refuses an owner decision on any fact but commercialUse", () => {
    const entry = clone(fixture(KIE));
    asObject(entry.capabilities).startFrame = {
      value: true,
      source: { kind: "owner_decision", observedAt: "2026-11-12", basis: "owner_accepted_terms_silent", decision: "docs/decisions/0017-provider-routing-and-selection.md#D6" },
    };
    expect(validateCatalogEntry(entry).valid).toBe(false);
  });

  test("the mirror requires termsUrl and termsDigest when the owner decision rests on published terms", () => {
    const entry = clone(fixture(KIE));
    entry.licence = {
      commercialUse: {
        value: "allowed",
        source: { kind: "owner_decision", observedAt: "2026-11-12", basis: "published_terms", decision: "docs/decisions/0017-provider-routing-and-selection.md#D6" },
      },
    };
    const result = validateCatalogEntry(entry);
    expect(result.valid).toBe(false);
    if (result.valid) throw new Error("unreachable");
    expect(result.failures.map((failure) => failure.field)).toContain("licence.termsUrl");
    expect(result.failures.map((failure) => failure.field)).toContain("licence.termsDigest");
  });
});
