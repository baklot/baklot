import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { canonicalDigest, expectRejected, readJson, repoPath, runFixtureDirectory, schemaIdOf } from "./harness";

/** Section 4, slice E: the provider catalog entry (09 section 2.1). Fixtures and the schema are proven by the harness. */

const SCHEMA = "contracts/provider-catalog/entry.schema.json";
const FIXTURES = "contracts/provider-catalog/entry";
const COMMON = "contracts/studio/common.schema.json";
const ID = schemaIdOf(SCHEMA);

type Obj = Record<string, unknown>;

function asObject(value: unknown): Obj {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`expected an object, got ${JSON.stringify(value)}`);
  return value as Obj;
}

function clone(value: Obj): Obj {
  return JSON.parse(JSON.stringify(value)) as Obj;
}

function fixture(name: string): Obj {
  return asObject(readJson(`${FIXTURES}/${name}`));
}

const KIE = "valid-kie-kling-3-0-video.json";
const DALLE = "valid-openai-dall-e-3.json";
const MEASURED = { kind: "measurement", observedAt: "2026-11-11" };

runFixtureDirectory(SCHEMA);

const realNames = readdirSync(repoPath(FIXTURES))
  .filter((name) => name.startsWith("valid-"))
  .sort();

describe("provider catalog entry: real entries", () => {
  test("the two earlier entries and the sourced 3D and reader entries are present", () => {
    expect(realNames).toEqual(["valid-fal-trellis.json", "valid-gemini-reader.json", KIE, DALLE]);
  });

  for (const name of realNames) {
    test(`${name}: revision equals canonicalDigest of the entry without revision`, () => {
      const { revision, ...rest } = fixture(name);
      expect(revision).toBe(canonicalDigest(rest));
    });
  }

  test("revision changes when any fact changes, so a stale revision is caught", () => {
    const entry = fixture(KIE);
    const changed = clone(entry);
    asObject(changed.listPrice).value = { amountMicroUsd: 75501, unit: "per_second_output" };
    const { revision, ...rest } = changed;
    expect(canonicalDigest(rest)).not.toBe(entry.revision);
  });

  test("the capability keys are exactly the common modelCapability enum", () => {
    const common = asObject(readJson(COMMON));
    const defs = asObject(common["$defs"]);
    const enumValues = asObject(defs["modelCapability"])["enum"] as string[];
    for (const name of realNames) {
      expect(Object.keys(asObject(fixture(name).capabilities)).sort()).toEqual([...enumValues].sort());
    }
  });

  test("start frame: kie states a measured fact with its source", () => {
    const start = asObject(asObject(fixture(KIE).capabilities).startFrame);
    expect(start.value).toBe(true);
    expect(start.source).toEqual(MEASURED);
  });

  test("start frame: dall-e-3 states unknown, because the index does not say", () => {
    expect(asObject(asObject(fixture(DALLE).capabilities).startFrame)).toEqual({ unknown: true });
  });

  test("kie list price is the lowest-tier headline, in integer micro-USD", () => {
    const listPrice = asObject(fixture(KIE).listPrice);
    expect(listPrice.value).toEqual({ amountMicroUsd: 75500, unit: "per_second_output" });
    expect(Math.round(0.0755 * 1_000_000)).toBe(75500);
    expect(listPrice.source).toEqual({ kind: "provider_document", url: "https://kie.ai/kling-3-0", observedAt: "2026-11-11" });
  });

  test("dall-e-3 is removed on the index's shutdown date, with its source", () => {
    expect(asObject(fixture(DALLE).deprecation)).toEqual({
      value: { status: "removed", date: "2026-05-12" },
      source: { kind: "provider_document", url: "https://developers.openai.com/api/docs/deprecations", observedAt: "2026-11-11" },
    });
  });

  test("dall-e-3 has no list price in the index, so listPrice is unknown", () => {
    expect(fixture(DALLE).listPrice).toEqual({ unknown: true });
  });
});

describe("provider catalog entry: rejections written inline", () => {
  const withStartFrame = (fact: unknown): Obj => {
    const entry = clone(fixture(KIE));
    asObject(entry.capabilities).startFrame = fact;
    return entry;
  };

  test("a fact that is both a value and unknown is rejected", () => {
    expectRejected(ID, withStartFrame({ value: true, source: MEASURED, unknown: true }), {
      instancePath: "/capabilities/startFrame",
      keyword: "oneOf",
    });
  });

  test("a value whose source has no observedAt is rejected", () => {
    expectRejected(ID, withStartFrame({ value: true, source: { kind: "measurement" } }), {
      instancePath: "/capabilities/startFrame/source",
      keyword: "required",
    });
  });

  test("a capability outside the modelCapability enum is rejected", () => {
    const entry = clone(fixture(KIE));
    asObject(entry.capabilities).turbo = { unknown: true };
    expectRejected(ID, entry, { instancePath: "/capabilities", keyword: "additionalProperties" });
  });

  test("a list price in fractional micro-USD is rejected", () => {
    const entry = clone(fixture(KIE));
    asObject(entry.listPrice).value = { amountMicroUsd: 75.5, unit: "per_second_output" };
    expectRejected(ID, entry, { instancePath: "/listPrice/value/amountMicroUsd", keyword: "type" });
  });

  test("a duration minimum below one second is rejected", () => {
    const entry = clone(fixture(KIE));
    asObject(entry.limits).durationSeconds = {
      value: { min: 0, max: 15 },
      source: { kind: "provider_document", url: "https://kie.ai/kling-3-0", observedAt: "2026-11-11" },
    };
    expectRejected(ID, entry, { instancePath: "/limits/durationSeconds/value/min", keyword: "minimum" });
  });

  test("an output host that is not a hostname is rejected", () => {
    const entry = clone(fixture(KIE));
    entry.outputHosts = { value: ["not a host"], source: MEASURED };
    expectRejected(ID, entry, { instancePath: "/outputHosts/value/0", keyword: "pattern" });
  });

  test("an entry with no operation class is rejected", () => {
    const entry = clone(fixture(KIE));
    entry.operationClasses = [];
    expectRejected(ID, entry, { instancePath: "/operationClasses", keyword: "minItems" });
  });

  test("an operation class outside the common enum is rejected", () => {
    const entry = clone(fixture(KIE));
    entry.operationClasses = ["shot-animation"];
    expectRejected(ID, entry, { instancePath: "/operationClasses/0", keyword: "enum" });
  });

  const DECISION = "docs/decisions/0017-provider-routing-and-selection.md#D6";
  const ownerDecision = (basis: string, decision: string = DECISION): Obj => ({ kind: "owner_decision", observedAt: "2026-11-12", basis, decision });

  test("an owner_decision source is refused on any fact but commercialUse", () => {
    const entry = clone(fixture(KIE));
    asObject(entry.capabilities).startFrame = { value: true, source: ownerDecision("owner_accepted_terms_silent") };
    expectRejected(ID, entry, { instancePath: "/capabilities/startFrame/source/kind", keyword: "enum" });
  });

  test("a published-terms owner decision without termsUrl and termsDigest is rejected", () => {
    const entry = clone(fixture(KIE));
    entry.licence = { commercialUse: { value: "allowed", source: ownerDecision("published_terms") } };
    expectRejected(ID, entry, { instancePath: "/licence", keyword: "required" });
  });

  test("a published-terms owner decision with an address but no digest is rejected", () => {
    const entry = clone(fixture(KIE));
    entry.licence = { commercialUse: { value: "allowed", source: ownerDecision("published_terms") }, termsUrl: "https://cdn.openai.com/osa/openai-services-agreement.pdf" };
    expectRejected(ID, entry, { instancePath: "/licence", keyword: "required" });
  });

  test("an owner decision on a basis outside the two decided bases is rejected", () => {
    const entry = clone(fixture(KIE));
    entry.licence = { commercialUse: { value: "allowed", source: ownerDecision("vendor_says") } };
    expectRejected(ID, entry, { instancePath: "/licence/commercialUse/source/basis", keyword: "enum" });
  });

  test("an owner decision that names no decision record is rejected", () => {
    const entry = clone(fixture(KIE));
    entry.licence = { commercialUse: { value: "allowed", source: ownerDecision("owner_accepted_terms_silent", "a chat message") } };
    expectRejected(ID, entry, { instancePath: "/licence/commercialUse/source/decision", keyword: "pattern" });
  });
});
