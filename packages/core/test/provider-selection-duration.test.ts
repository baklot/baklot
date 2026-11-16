import { describe, expect, it } from "bun:test";
import { selectProvider, type CandidateResult, type ProviderSelection, type SelectionInput, type SelectionQuote } from "../src/provider-selection.ts";
import { MODEL_CAPABILITIES, type CatalogEntry, type Fact, type ModelCapability } from "../src/provider-catalog-entry.ts";
import type { ModelRef } from "../src/provider-vocabulary.ts";

/*
 * Selection excludes a duration below a model's sourced minimum (E6 step 4, correction 8). Both bounds come from the
 * catalog's sourced durationSeconds fact; an unsourced fact leaves the duration unknown and the model eligible.
 */

const ALPHA: ModelRef = { provider: "alpha", model: "video-a" };
const BETA: ModelRef = { provider: "beta", model: "video-b" };
const CANDIDATES: ModelRef[] = [ALPHA, BETA];
const NOW = "2026-11-12";
const MEASURED_AT = "2026-11-01T00:00:00Z";
const UNKNOWN = { unknown: true } as const;
const measured = <T,>(value: T): Fact<T> => ({ value, source: { kind: "measurement", observedAt: MEASURED_AT } });

type Duration = { readonly min: number; readonly max: number };

function quote(model: ModelRef, maximumMicroUsd: number): SelectionQuote {
  return {
    provider: model.provider,
    model: model.model,
    ref: `${model.provider}-${maximumMicroUsd}`,
    accountId: "account-a",
    maximumMicroUsd,
    source: "provider_quote",
    current: true,
  };
}

function entryFor(model: ModelRef, durationSeconds: Fact<Duration>): CatalogEntry {
  const capabilities = Object.fromEntries(MODEL_CAPABILITIES.map((name: ModelCapability) => [name, UNKNOWN])) as CatalogEntry["capabilities"];
  return {
    schemaVersion: 1,
    provider: model.provider,
    model: model.model,
    name: model.model,
    identity: UNKNOWN,
    quoteRate: UNKNOWN,
    operationClasses: [],
    capabilities,
    limits: { durationSeconds, aspectRatios: UNKNOWN, resolutions: UNKNOWN, inputBytes: UNKNOWN, promptChars: UNKNOWN },
    outputHosts: UNKNOWN,
    rate: { requestsPerMinute: UNKNOWN, concurrentJobs: UNKNOWN },
    region: UNKNOWN,
    licence: { commercialUse: UNKNOWN },
    deprecation: UNKNOWN,
    listPrice: UNKNOWN,
    revision: "sha256:" + "0".repeat(64),
  } as CatalogEntry;
}

function input(durationSeconds: number, alpha: Fact<Duration>): SelectionInput {
  return {
    accountId: "account-a",
    candidates: CANDIDATES,
    rule: { mode: "cheapest_eligible", permitted: CANDIDATES, fallback: false, estimates: false },
    requirements: { generatorProhibited: false, capabilities: [], limits: { durationSeconds }, commercialUse: false },
    catalog: { kind: "consulted", revision: "sha256:" + "0".repeat(64), entries: [entryFor(ALPHA, alpha), entryFor(BETA, UNKNOWN)], nowDate: NOW },
    credentials: [
      { provider: "alpha", state: "active" },
      { provider: "beta", state: "active" },
    ],
    // Alpha is the cheaper offer, so only the duration can keep it from being chosen.
    quotes: [quote(ALPHA, 1), quote(BETA, 20)],
    maxOperationMicroUsd: 1000,
    budgets: { kind: "not_consulted" },
  };
}

function alphaRow(result: ProviderSelection): CandidateResult | undefined {
  return result.status === "refused" ? undefined : result.considered.find((item) => item.provider === "alpha");
}

function chosenProvider(result: ProviderSelection): string | undefined {
  return result.status === "selected" ? result.chosen.provider : undefined;
}

describe("selection excludes a duration below the sourced minimum", () => {
  it("a 2 s take excludes a model whose sourced minimum is 3 s as limit_exceeded, with the minimum named", () => {
    const result = selectProvider(input(2, measured({ min: 3, max: 15 })));
    expect(alphaRow(result)?.excluded).toMatchObject({ step: 2, code: "limit_exceeded" });
    expect(alphaRow(result)?.excluded?.detail).toContain("below the model minimum of 3s");
    expect(chosenProvider(result)).toBe("beta");
  });

  it("a duration at the minimum is not below it and the model stays eligible", () => {
    const result = selectProvider(input(3, measured({ min: 3, max: 15 })));
    expect(alphaRow(result)?.excluded).toBeUndefined();
    expect(chosenProvider(result)).toBe("alpha");
  });

  it("an unsourced minimum leaves the duration unknown: the model stays eligible and the limit is reported", () => {
    const result = selectProvider(input(2, UNKNOWN));
    expect(alphaRow(result)?.excluded).toBeUndefined();
    expect(alphaRow(result)?.limitsUnknown).toEqual(["durationSeconds"]);
  });
});
