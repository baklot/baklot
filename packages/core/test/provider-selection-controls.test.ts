import { describe, expect, it } from "bun:test";
import {
  nextFallback,
  selectProvider,
  type CandidateResult,
  type ProviderSelection,
  type SelectionInput,
  type SelectionQuote,
} from "../src/provider-selection.ts";
import { MODEL_CAPABILITIES, type CatalogEntry, type Deprecation, type Fact, type ModelCapability } from "../src/provider-catalog-entry.ts";
import type { ModelRef } from "../src/provider-vocabulary.ts";

const ALPHA: ModelRef = { provider: "alpha", model: "image-a" };
const BETA: ModelRef = { provider: "beta", model: "image-b" };
const GAMMA: ModelRef = { provider: "gamma", model: "image-c" };
const CANDIDATES: ModelRef[] = [ALPHA, BETA];
const NOW = "2026-11-11";
const MEASURED_AT = "2026-11-01T00:00:00Z";

function quote(model: ModelRef, maximumMicroUsd: number, overrides: Partial<SelectionQuote> = {}): SelectionQuote {
  return {
    provider: model.provider,
    model: model.model,
    ref: `${model.provider}-${maximumMicroUsd}-${overrides.accountId ?? "account-a"}`,
    accountId: "account-a",
    maximumMicroUsd,
    source: "provider_quote",
    current: true,
    ...overrides,
  };
}

function input(overrides: Partial<SelectionInput> = {}): SelectionInput {
  return {
    accountId: "account-a",
    candidates: CANDIDATES,
    rule: { mode: "cheapest_eligible", permitted: CANDIDATES, fallback: false, estimates: false },
    requirements: { generatorProhibited: false, capabilities: [], limits: {}, commercialUse: false },
    catalog: { kind: "not_consulted" },
    credentials: [
      { provider: "alpha", state: "active" },
      { provider: "beta", state: "active" },
    ],
    quotes: [quote(ALPHA, 100), quote(BETA, 20)],
    maxOperationMicroUsd: 1000,
    budgets: { kind: "not_consulted" },
    ...overrides,
  };
}

const UNKNOWN = { unknown: true } as const;
const measured = <T,>(value: T): Fact<T> => ({ value, source: { kind: "measurement", observedAt: MEASURED_AT } });

interface Facts {
  readonly capabilities?: Partial<Record<ModelCapability, Fact<boolean>>>;
  readonly durationSeconds?: Fact<{ readonly min: number; readonly max: number }>;
  readonly commercialUse?: Fact<"allowed" | "prohibited">;
  readonly deprecation?: Fact<Deprecation>;
}

/** A catalog entry whose facts are unknown unless given. */
function entryFor(model: ModelRef, facts: Facts = {}): CatalogEntry {
  const capabilities = Object.fromEntries(MODEL_CAPABILITIES.map((name) => [name, facts.capabilities?.[name] ?? UNKNOWN])) as CatalogEntry["capabilities"];
  return {
    schemaVersion: 1,
    provider: model.provider,
    model: model.model,
    name: model.model,
    identity: UNKNOWN,
    quoteRate: UNKNOWN,
    operationClasses: [],
    capabilities,
    limits: { durationSeconds: facts.durationSeconds ?? UNKNOWN, aspectRatios: UNKNOWN, resolutions: UNKNOWN, inputBytes: UNKNOWN, promptChars: UNKNOWN },
    outputHosts: UNKNOWN,
    rate: { requestsPerMinute: UNKNOWN, concurrentJobs: UNKNOWN },
    region: UNKNOWN,
    licence: { commercialUse: facts.commercialUse ?? UNKNOWN },
    deprecation: facts.deprecation ?? UNKNOWN,
    listPrice: UNKNOWN,
    revision: "sha256:" + "0".repeat(64),
  };
}

function consulted(entries: readonly CatalogEntry[]): SelectionInput["catalog"] {
  return { kind: "consulted", revision: "sha256:" + "0".repeat(64), entries, nowDate: NOW };
}

function selectionOf(result: ProviderSelection): Extract<ProviderSelection, { status: "selected" }> {
  if (result.status !== "selected") throw new Error(`expected a selection, got ${result.status}`);
  return result;
}

function resultFor(result: ProviderSelection, provider: string): CandidateResult | undefined {
  return result.status === "refused" ? undefined : result.considered.find((item) => item.provider === provider);
}

function chosenProvider(result: ProviderSelection): string | undefined {
  return result.status === "selected" ? result.chosen.provider : undefined;
}

describe("selection controls (09 section 12)", () => {
  it("pinned model not eligible: held with the pin's reason, no other model chosen", () => {
    const result = selectProvider(
      input({
        rule: { mode: "pinned", permitted: CANDIDATES, pin: BETA, fallback: false, estimates: false },
        credentials: [
          { provider: "alpha", state: "active" },
          { provider: "beta", state: "revoked" },
        ],
      }),
    );
    expect(result).toMatchObject({ status: "held", reason: "credential_unavailable" });
    expect(chosenProvider(result)).toBeUndefined();
  });

  it("quote not current: held quote_unavailable", () => {
    const result = selectProvider(input({ quotes: [quote(ALPHA, 100, { current: false }), quote(BETA, 20, { current: false })] }));
    expect(result).toMatchObject({ status: "held", reason: "quote_unavailable" });
    const pinned = selectProvider(input({ rule: { mode: "pinned", permitted: CANDIDATES, pin: ALPHA, fallback: false, estimates: false }, quotes: [quote(ALPHA, 100, { current: false })] }));
    expect(pinned).toMatchObject({ status: "held", reason: "quote_unavailable" });
  });

  it("credential unavailable: excluded as credential_missing, revoked or failing", () => {
    const cases: [CandidateResult["excluded"], "missing" | "revoked" | "failing"][] = [
      [{ step: 6, code: "credential_missing", detail: "no active credential for alpha" }, "missing"],
      [{ step: 6, code: "credential_revoked", detail: "the credential for alpha is revoked" }, "revoked"],
      [{ step: 6, code: "credential_failing", detail: "the credential for alpha is failing" }, "failing"],
    ];
    for (const [expected, state] of cases) {
      const result = selectProvider(input({ credentials: [{ provider: "alpha", state }, { provider: "beta", state: "active" }] }));
      expect(resultFor(result, "alpha")?.excluded).toEqual(expected);
      expect(chosenProvider(result)).toBe("beta");
    }
  });

  it("removing one credential flips a held reason to credential_unavailable", () => {
    const withCredential = selectProvider(input({ candidates: [BETA], rule: { mode: "cheapest_eligible", permitted: [BETA], fallback: false, estimates: false }, quotes: [quote(BETA, 20)], credentials: [{ provider: "beta", state: "active" }] }));
    expect(chosenProvider(withCredential)).toBe("beta");
    const withoutCredential = selectProvider(input({ candidates: [BETA], rule: { mode: "cheapest_eligible", permitted: [BETA], fallback: false, estimates: false }, quotes: [quote(BETA, 20)], credentials: [] }));
    expect(withoutCredential).toMatchObject({ status: "held", reason: "credential_unavailable" });
  });

  it("a pin that costs more is still chosen", () => {
    const result = selectProvider(input({ rule: { mode: "pinned", permitted: CANDIDATES, pin: ALPHA, fallback: false, estimates: false }, quotes: [quote(ALPHA, 100), quote(BETA, 20)] }));
    expect(chosenProvider(result)).toBe("alpha");
  });

  it("capability unknown: excluded, never treated as supported", () => {
    const requirement = { generatorProhibited: false, capabilities: ["startFrame" as const], limits: {}, commercialUse: false };
    const unknown = selectProvider(input({ catalog: consulted([entryFor(ALPHA), entryFor(BETA, { capabilities: { startFrame: measured(true) } })]), requirements: requirement, quotes: [quote(ALPHA, 1), quote(BETA, 20)] }));
    expect(resultFor(unknown, "alpha")).toMatchObject({ excluded: { step: 2, code: "capability_unknown" } });
    expect(chosenProvider(unknown)).toBe("beta");
  });

  it("start frame: only a sourced true fact makes a model eligible for a shot that requires it", () => {
    const requirement = { generatorProhibited: false, capabilities: ["startFrame" as const], limits: {}, commercialUse: false };
    const cheapest = [quote(ALPHA, 1), quote(BETA, 20)];
    // Unknown: excluded.
    const unknown = selectProvider(input({ catalog: consulted([entryFor(ALPHA), entryFor(BETA)]), requirements: requirement, quotes: cheapest }));
    expect(unknown).toMatchObject({ status: "held", reason: "route_unavailable" });
    // A value with no source is not a sourced fact, so it stays unknown and the model stays excluded.
    const unsourced = { value: true } as unknown as Fact<boolean>;
    const withoutSource = selectProvider(input({ catalog: consulted([entryFor(ALPHA, { capabilities: { startFrame: unsourced } }), entryFor(BETA)]), requirements: requirement, quotes: cheapest }));
    expect(resultFor(withoutSource, "alpha")?.excluded?.code).toBe("capability_unknown");
    // Known false: missing, not unknown.
    const missing = selectProvider(input({ catalog: consulted([entryFor(ALPHA, { capabilities: { startFrame: measured(false) } }), entryFor(BETA, { capabilities: { startFrame: measured(true) } })]), requirements: requirement, quotes: cheapest }));
    expect(resultFor(missing, "alpha")?.excluded?.code).toBe("capability_missing");
    expect(chosenProvider(missing)).toBe("beta");
  });

  it("unknown limit: the model stays eligible and the result says the limit is unknown", () => {
    const requirement = { generatorProhibited: false, capabilities: [], limits: { durationSeconds: 5 }, commercialUse: false };
    const result = selectProvider(input({ catalog: consulted([entryFor(ALPHA), entryFor(BETA)]), requirements: requirement, quotes: [quote(ALPHA, 1), quote(BETA, 20)] }));
    expect(chosenProvider(result)).toBe("alpha");
    expect(resultFor(result, "alpha")?.limitsUnknown).toEqual(["durationSeconds"]);
  });

  it("a known limit the request exceeds excludes the model with the limit named", () => {
    const requirement = { generatorProhibited: false, capabilities: [], limits: { durationSeconds: 8 }, commercialUse: false };
    const result = selectProvider(input({ catalog: consulted([entryFor(ALPHA, { durationSeconds: measured({ min: 1, max: 4 }) }), entryFor(BETA)]), requirements: requirement, quotes: [quote(ALPHA, 1), quote(BETA, 20)] }));
    expect(resultFor(result, "alpha")?.excluded).toMatchObject({ step: 2, code: "limit_exceeded" });
    expect(resultFor(result, "alpha")?.excluded?.detail).toContain("8s");
    expect(chosenProvider(result)).toBe("beta");
  });

  it("licence unknown on a commercial production: excluded", () => {
    const commercial = { generatorProhibited: false, capabilities: [], limits: {}, commercialUse: true };
    const result = selectProvider(input({ catalog: consulted([entryFor(ALPHA), entryFor(BETA, { commercialUse: measured("allowed") })]), requirements: commercial, quotes: [quote(ALPHA, 1), quote(BETA, 20)] }));
    expect(resultFor(result, "alpha")?.excluded).toMatchObject({ step: 3, code: "licence_unknown" });
    expect(chosenProvider(result)).toBe("beta");
    const prohibited = selectProvider(input({ catalog: consulted([entryFor(ALPHA, { commercialUse: measured("prohibited") }), entryFor(BETA, { commercialUse: measured("allowed") })]), requirements: commercial, quotes: [quote(ALPHA, 1), quote(BETA, 20)] }));
    expect(resultFor(prohibited, "alpha")?.excluded?.code).toBe("licence_prohibited");
  });

  it("licence unknown does not exclude a model for a non-commercial production", () => {
    const personal = { generatorProhibited: false, capabilities: [], limits: {}, commercialUse: false };
    const result = selectProvider(input({ catalog: consulted([entryFor(ALPHA), entryFor(BETA)]), requirements: personal, quotes: [quote(ALPHA, 1), quote(BETA, 20)] }));
    expect(chosenProvider(result)).toBe("alpha");
  });

  it("over the operation cap: excluded with both numbers", () => {
    const result = selectProvider(input({ maxOperationMicroUsd: 50 }));
    expect(resultFor(result, "alpha")?.excluded).toMatchObject({ step: 8, code: "over_operation_cap" });
    expect(resultFor(result, "alpha")?.excluded?.detail).toContain("100");
    expect(resultFor(result, "alpha")?.excluded?.detail).toContain("50");
    expect(chosenProvider(result)).toBe("beta");
  });

  it("budget would be exceeded: excluded naming the budget", () => {
    const result = selectProvider(input({ budgets: { kind: "consulted", account: { availableMicroUsd: 50, breached: false }, production: { availableMicroUsd: 1000, breached: false } } }));
    expect(resultFor(result, "alpha")?.excluded).toMatchObject({ step: 9, code: "budget_exceeded" });
    expect(resultFor(result, "alpha")?.excluded?.detail).toContain("account");
    expect(chosenProvider(result)).toBe("beta");
    const station = selectProvider(input({ budgets: { kind: "consulted", account: { availableMicroUsd: 1000, breached: false }, production: { availableMicroUsd: 1000, breached: false }, station: { availableMicroUsd: 10, breached: false } } }));
    expect(resultFor(station, "beta")?.excluded?.detail).toContain("station");
    const breached = selectProvider(input({ budgets: { kind: "consulted", account: { availableMicroUsd: 1000, breached: true }, production: { availableMicroUsd: 1000, breached: false } } }));
    expect(breached).toMatchObject({ status: "held", reason: "budget_breached" });
  });

  it("prohibited shot: held prohibition before any price is considered", () => {
    const prohibited = { generatorProhibited: true, capabilities: [], limits: {}, commercialUse: false };
    const priced = selectProvider(input({ requirements: prohibited }));
    expect(priced).toMatchObject({ status: "held", reason: "prohibition" });
    expect(priced.status === "held" && priced.considered.every((item) => item.excluded?.step === 1)).toBe(true);
    const unpriced = selectProvider(input({ requirements: prohibited, quotes: [quote(ALPHA, 0)] }));
    expect(unpriced).toMatchObject({ status: "held", reason: "prohibition" });
  });

  it("thin sample: quality modes behave as cheapest and say thin_sample", () => {
    const evidence = { minimumOutcomes: 10, models: [{ ...ALPHA, attempted: 3, accepted: 3 }, { ...BETA, attempted: 2, accepted: 0 }] };
    for (const mode of ["best_quality_eligible", "balanced"] as const) {
      const result = selectionOf(selectProvider(input({ rule: { mode, permitted: CANDIDATES, fallback: false, estimates: false }, evidence })));
      expect(result).toMatchObject({ effectiveMode: "cheapest_eligible", note: "thin_sample" });
      expect(result.chosen.provider).toBe("beta");
    }
  });

  it("evidence does not separate: behaves as cheapest and says so", () => {
    const evidence = {
      minimumOutcomes: 10,
      models: [
        { ...ALPHA, attempted: 20, accepted: 12 },
        { ...BETA, attempted: 20, accepted: 11 },
      ],
    };
    const result = selectionOf(selectProvider(input({ rule: { mode: "best_quality_eligible", permitted: CANDIDATES, fallback: false, estimates: false }, evidence })));
    expect(result).toMatchObject({ effectiveMode: "cheapest_eligible", note: "evidence_does_not_separate" });
    expect(result.chosen.provider).toBe("beta");
  });

  it("fallback after an uncertain submit: refused submission_unknown", () => {
    const selection = selectionOf(selectProvider(input({ rule: { mode: "cheapest_eligible", permitted: CANDIDATES, fallback: true, estimates: false } })));
    expect(selection.chosen.provider).toBe("beta");
    expect(nextFallback(selection, { ...BETA, outcome: "unknown" })).toEqual({ status: "refused", reason: "submission_unknown" });
    expect(nextFallback(selection, { ...BETA, outcome: "dispatching" })).toEqual({ status: "refused", reason: "submission_unknown" });
  });

  it("removed and past-date deprecated models are excluded; an unknown deprecation passes", () => {
    const candidates = [ALPHA, BETA, GAMMA];
    const result = selectProvider(
      input({
        candidates,
        rule: { mode: "cheapest_eligible", permitted: candidates, fallback: false, estimates: false },
        catalog: consulted([
          entryFor(ALPHA, { deprecation: measured({ status: "removed", date: "2026-01-01" }) }),
          entryFor(BETA, { deprecation: measured({ status: "deprecated", date: "2026-11-11" }) }),
          entryFor(GAMMA),
        ]),
        credentials: [
          { provider: "alpha", state: "active" },
          { provider: "beta", state: "active" },
          { provider: "gamma", state: "active" },
        ],
        quotes: [quote(ALPHA, 1), quote(BETA, 2), quote(GAMMA, 50)],
      }),
    );
    expect(resultFor(result, "alpha")?.excluded?.code).toBe("removal_date_passed");
    expect(resultFor(result, "beta")?.excluded?.code).toBe("removal_date_passed");
    expect(chosenProvider(result)).toBe("gamma");
  });
});
