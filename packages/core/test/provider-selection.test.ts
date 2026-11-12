import { describe, expect, it } from "bun:test";
import {
  nextFallback,
  selectProvider,
  type CredentialState,
  type ProviderSelection,
  type SelectionEvidence,
  type SelectionInput,
  type SelectionQuote,
} from "../src/provider-selection.ts";
import { MODEL_CAPABILITIES, type CatalogEntry, type Fact, type ModelCapability } from "../src/provider-catalog-entry.ts";
import type { ModelRef } from "../src/provider-vocabulary.ts";

const ALPHA: ModelRef = { provider: "alpha", model: "image-a" };
const BETA: ModelRef = { provider: "beta", model: "image-b" };
const CANDIDATES: ModelRef[] = [ALPHA, BETA];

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

function evidence(minimumOutcomes: number, models: readonly (ModelRef & { readonly attempted: number; readonly accepted: number })[] = []): SelectionEvidence {
  return { minimumOutcomes, models: [...models] };
}

const UNKNOWN = { unknown: true } as const;
const measured = (value: boolean): Fact<boolean> => ({ value, source: { kind: "measurement", observedAt: "2026-11-01T00:00:00Z" } });

/** A catalog entry whose facts are all unknown except the capabilities given. */
function entryFor(model: ModelRef, capabilities: Partial<Record<ModelCapability, Fact<boolean>>> = {}): CatalogEntry {
  const capabilityFacts = Object.fromEntries(MODEL_CAPABILITIES.map((name) => [name, capabilities[name] ?? UNKNOWN])) as CatalogEntry["capabilities"];
  return {
    schemaVersion: 1,
    provider: model.provider,
    model: model.model,
    operationClasses: [],
    capabilities: capabilityFacts,
    limits: { durationSeconds: UNKNOWN, aspectRatios: UNKNOWN, resolutions: UNKNOWN, inputBytes: UNKNOWN, promptChars: UNKNOWN },
    outputHosts: UNKNOWN,
    rate: { requestsPerMinute: UNKNOWN, concurrentJobs: UNKNOWN },
    region: UNKNOWN,
    licence: { commercialUse: UNKNOWN },
    deprecation: UNKNOWN,
    listPrice: UNKNOWN,
    revision: "sha256:" + "0".repeat(64),
  };
}

function selectionOf(result: ProviderSelection): Extract<ProviderSelection, { status: "selected" }> {
  if (result.status !== "selected") throw new Error(`expected a selection, got ${result.status}`);
  return result;
}

function chosenProvider(result: ProviderSelection): string | undefined {
  return result.status === "selected" ? result.chosen.provider : undefined;
}

function exclusionOf(result: ProviderSelection, provider: string) {
  return result.status === "refused" ? undefined : result.considered.find((item) => item.provider === provider)?.excluded;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    const held = copy[i] as T;
    copy[i] = copy[j] as T;
    copy[j] = held;
  }
  return copy;
}

describe("provider selection", () => {
  it("applies each account's quotes independently", () => {
    const result = selectProvider(input({ quotes: [quote(ALPHA, 100), quote(BETA, 20, { accountId: "account-b" })] }));
    expect(chosenProvider(result)).toBe("alpha");
    const otherAccountOnly = selectProvider(input({ quotes: [quote(BETA, 20, { accountId: "account-b" })] }));
    expect(otherAccountOnly).toEqual({
      status: "held",
      reason: "quote_unavailable",
      considered: [
        { provider: "alpha", model: "image-a", excluded: { step: 7, code: "no_quote", detail: "no usable quote for alpha/image-a (no_quote)" }, limitsUnknown: [] },
        { provider: "beta", model: "image-b", excluded: { step: 7, code: "no_quote", detail: "no usable quote for beta/image-b (no_quote)" }, limitsUnknown: [] },
      ],
    });
  });

  it("excludes missing capabilities and credentials before any price is considered", () => {
    const withoutStartFrame = selectProvider(
      input({
        catalog: { kind: "consulted", revision: "sha256:" + "0".repeat(64), entries: [entryFor(ALPHA, { startFrame: measured(false) }), entryFor(BETA, { startFrame: measured(true) })], nowDate: "2026-11-11" },
        requirements: { generatorProhibited: false, capabilities: ["startFrame"], limits: {}, commercialUse: false },
        quotes: [quote(ALPHA, 1), quote(BETA, 20)],
      }),
    );
    expect(chosenProvider(withoutStartFrame)).toBe("beta");
    expect(exclusionOf(withoutStartFrame, "alpha")?.code).toBe("capability_missing");

    const noCredential = selectProvider(input({ credentials: [{ provider: "alpha", state: "active" }], quotes: [quote(ALPHA, 100), quote(BETA, 20, { current: false })] }));
    expect(exclusionOf(noCredential, "beta")).toMatchObject({ step: 6, code: "credential_missing" });
  });

  it("never substitutes a pinned model and offers no fallbacks", () => {
    const pinned = selectionOf(selectProvider(input({ rule: { mode: "pinned", permitted: CANDIDATES, pin: ALPHA, fallback: true, estimates: false } })));
    expect(pinned.chosen.provider).toBe("alpha");
    expect(pinned.fallbacks).toEqual([]);
    expect(pinned.fallbackEnabled).toBe(false);
    const withoutPin = selectProvider(input({ rule: { mode: "pinned", permitted: CANDIDATES, pin: ALPHA, fallback: true, estimates: false }, credentials: [{ provider: "beta", state: "active" }] }));
    expect(withoutPin).toMatchObject({ status: "held", reason: "credential_unavailable" });
    expect(chosenProvider(withoutPin)).toBeUndefined();
    expect(selectProvider(input({ rule: { mode: "pinned", permitted: [BETA], pin: ALPHA, fallback: false, estimates: false } })).status).toBe("refused");
  });

  it("excludes invalid, non-current and estimated quotes", () => {
    for (const bad of [0, 1.5, Number.NaN, Number.POSITIVE_INFINITY, -1, Number.MAX_SAFE_INTEGER + 1]) {
      const result = selectProvider(input({ quotes: [quote(ALPHA, bad), quote(BETA, 20)] }));
      expect(chosenProvider(result)).toBe("beta");
      expect(exclusionOf(result, "alpha")?.code).toBe("invalid_quote");
    }
    const stale = selectProvider(input({ quotes: [quote(ALPHA, 1, { current: false }), quote(BETA, 20)] }));
    expect(exclusionOf(stale, "alpha")?.code).toBe("quote_not_current");
    const estimate = { source: "provider_estimate" as const };
    expect(exclusionOf(selectProvider(input({ quotes: [quote(ALPHA, 1, estimate), quote(BETA, 20)] })), "alpha")?.code).toBe("estimate_not_allowed");
    const estimated = selectProvider(input({ quotes: [quote(ALPHA, 1, estimate), quote(BETA, 20)], rule: { mode: "cheapest_eligible", permitted: CANDIDATES, fallback: false, estimates: true } }));
    expect(chosenProvider(estimated)).toBe("alpha");
  });

  it("breaks ties bytewise, regardless of input order", () => {
    const tied = [quote(ALPHA, 50), quote(BETA, 50)];
    const forward = selectProvider(input({ quotes: tied }));
    const reversed = selectProvider(input({ quotes: [...tied].reverse(), candidates: [...CANDIDATES].reverse() }));
    expect(forward).toEqual(reversed);
    expect(chosenProvider(forward)).toBe("alpha");

    const sameModel: ModelRef[] = [
      { provider: "zeta", model: "m" },
      { provider: "alpha", model: "m" },
    ];
    const byProvider = selectProvider(
      input({
        candidates: sameModel,
        rule: { mode: "cheapest_eligible", permitted: sameModel, fallback: false, estimates: false },
        credentials: [{ provider: "zeta", state: "active" }, { provider: "alpha", state: "active" }],
        quotes: [quote(sameModel[0]!, 5), quote(sameModel[1]!, 5)],
      }),
    );
    expect(chosenProvider(byProvider)).toBe("alpha");
  });

  it("enforces the operation cap and names both numbers", () => {
    const result = selectProvider(input({ quotes: [quote(ALPHA, 1001), quote(BETA, 20)] }));
    expect(chosenProvider(result)).toBe("beta");
    expect(exclusionOf(result, "alpha")).toMatchObject({ step: 8, code: "over_operation_cap" });
    expect(exclusionOf(result, "alpha")?.detail).toContain("1001");
    expect(exclusionOf(result, "alpha")?.detail).toContain("1000");
    expect(selectProvider(input({ quotes: [quote(ALPHA, 1001), quote(BETA, 1002)] }))).toMatchObject({ status: "held", reason: "spend_refused" });
  });

  it("exposes fallbacks only when opted in, one per model", () => {
    const closed = selectionOf(selectProvider(input({ quotes: [quote(ALPHA, 100), quote(BETA, 20)] })));
    expect(closed.fallbacks).toEqual([]);
    expect(closed.fallbackEnabled).toBe(false);
    const open = selectionOf(
      selectProvider(
        input({
          rule: { mode: "cheapest_eligible", permitted: CANDIDATES, fallback: true, estimates: false },
          quotes: [quote(ALPHA, 100), quote(BETA, 20), quote(BETA, 30, { ref: "beta-30" })],
        }),
      ),
    );
    expect(open.chosen.provider).toBe("beta");
    expect(open.fallbacks.map((item) => item.provider)).toEqual(["alpha"]);
  });

  it("each candidate reports its first failing step", () => {
    const gamma: ModelRef = { provider: "gamma", model: "image-c" };
    const result = selectProvider(
      input({
        candidates: [ALPHA, BETA, gamma],
        rule: { mode: "cheapest_eligible", permitted: CANDIDATES, fallback: false, estimates: false },
        credentials: [{ provider: "beta", state: "active" }],
        quotes: [quote(ALPHA, 100), quote(BETA, 20, { current: false })],
      }),
    );
    if (result.status !== "held") throw new Error(`expected a hold, got ${result.status}`);
    expect(result.considered.map((item) => [item.provider, item.excluded?.step])).toEqual([
      ["alpha", 6],
      ["beta", 7],
      ["gamma", 5],
    ]);
    expect(result).toMatchObject({ status: "held", reason: "quote_unavailable" });
  });

  it("the hold reason follows the pinned and highest-step rules", () => {
    const pinnedBeta = selectProvider(
      input({
        rule: { mode: "pinned", permitted: CANDIDATES, pin: BETA, fallback: false, estimates: false },
        credentials: [{ provider: "alpha", state: "active" }],
        quotes: [quote(ALPHA, 100, { current: false }), quote(BETA, 20)],
      }),
    );
    expect(pinnedBeta).toMatchObject({ status: "held", reason: "credential_unavailable" });
    const cheapest = selectProvider(input({ credentials: [{ provider: "alpha", state: "active" }], quotes: [quote(ALPHA, 100, { current: false }), quote(BETA, 20)] }));
    expect(cheapest).toMatchObject({ status: "held", reason: "quote_unavailable" });
    expect(selectProvider(input({ candidates: [], rule: { mode: "cheapest_eligible", permitted: [], fallback: false, estimates: false } }))).toMatchObject({
      status: "held",
      reason: "route_unavailable",
    });
  });

  it("the result is invariant under 1000 seeded shuffles", () => {
    const gamma: ModelRef = { provider: "gamma", model: "image-c" };
    const delta: ModelRef = { provider: "delta", model: "image-d" };
    const models = [ALPHA, BETA, gamma, delta];
    const credentials: CredentialState[] = [
      { provider: "alpha", state: "active" },
      { provider: "beta", state: "active" },
      { provider: "gamma", state: "revoked" },
      { provider: "delta", state: "active" },
    ];
    const quotes = [quote(ALPHA, 100), quote(BETA, 20), quote(gamma, 20), quote(delta, 15, { source: "provider_estimate" })];
    const base = input({ candidates: models, rule: { mode: "cheapest_eligible", permitted: models, fallback: true, estimates: false }, credentials, quotes });
    const baseline = JSON.stringify(selectProvider(base));
    const random = mulberry32(20261111);
    for (let run = 0; run < 1000; run += 1) {
      const variant = input({
        candidates: shuffled(models, random),
        rule: { mode: "cheapest_eligible", permitted: shuffled(models, random), fallback: true, estimates: false },
        credentials: shuffled(credentials, random),
        quotes: shuffled(quotes, random),
      });
      expect(JSON.stringify(selectProvider(variant))).toBe(baseline);
    }
  });

  it("comparison_run holds when the sum exceeds the run cap", () => {
    const comparison = { mode: "comparison_run" as const, permitted: CANDIDATES, fallback: false, estimates: false };
    expect(selectProvider(input({ rule: comparison, runCapMicroUsd: 100 }))).toMatchObject({ status: "held", reason: "spend_refused" });
    const allowed = selectProvider(input({ rule: comparison, runCapMicroUsd: 120 }));
    expect(allowed.status).toBe("comparison");
    if (allowed.status !== "comparison") throw new Error("expected a comparison");
    expect(allowed.runMaximumMicroUsd).toBe(120);
    expect(allowed.chosen.map((item) => item.provider)).toEqual(["beta", "alpha"]);
    expect(selectProvider(input({ rule: comparison }))).toMatchObject({ status: "refused", reason: "invalid_input" });
  });

  it("nextFallback refuses unless the attempt is not_submitted", () => {
    const selection = selectionOf(selectProvider(input({ rule: { mode: "cheapest_eligible", permitted: CANDIDATES, fallback: true, estimates: false } })));
    expect(nextFallback(selection, { ...BETA, outcome: "not_submitted" })).toEqual({ status: "use", choice: selection.fallbacks[0]! });
    for (const outcome of ["unknown", "dispatching"] as const) {
      expect(nextFallback(selection, { ...BETA, outcome })).toEqual({ status: "refused", reason: "submission_unknown" });
    }
    for (const outcome of ["reserved", "acknowledged", "result_ready", "settled"] as const) {
      expect(nextFallback(selection, { ...BETA, outcome })).toEqual({ status: "refused", reason: "not_proven_not_submitted" });
    }
    expect(nextFallback(selection, { ...ALPHA, outcome: "not_submitted" })).toEqual({ status: "refused", reason: "no_fallback" });
    const closed = selectionOf(selectProvider(input()));
    expect(nextFallback(closed, { ...BETA, outcome: "not_submitted" })).toEqual({ status: "refused", reason: "fallback_disabled" });
  });

  it("refuses invalid input", () => {
    const refused = (result: ProviderSelection) => expect(result).toMatchObject({ status: "refused", reason: "invalid_input" });
    refused(selectProvider(input({ maxOperationMicroUsd: 1.5 })));
    refused(selectProvider(input({ maxOperationMicroUsd: -1 })));
    refused(selectProvider(input({ rule: { mode: "pinned", permitted: CANDIDATES, fallback: false, estimates: false } })));
    refused(selectProvider(input({ rule: { mode: "pinned", permitted: [BETA], pin: ALPHA, fallback: false, estimates: false } })));
    refused(selectProvider(input({ evidence: evidence(9) })));
    refused(selectProvider(input({ quotes: [quote(ALPHA, 100), quote(BETA, 20, { ref: "alpha-100-account-a" })] })));
    refused(selectProvider(input({ catalog: { kind: "consulted", revision: "sha256:" + "0".repeat(64), entries: [], nowDate: "2026-02-30" } })));
    refused(selectProvider(input({ evidence: evidence(10, [{ ...ALPHA, attempted: 10, accepted: 11 }]) })));
  });

  it("thin sample: quality modes behave as cheapest and say thin_sample", () => {
    for (const mode of ["best_quality_eligible", "balanced"] as const) {
      const result = selectionOf(
        selectProvider(input({ rule: { mode, permitted: CANDIDATES, fallback: false, estimates: false }, evidence: evidence(10, [{ ...ALPHA, attempted: 40, accepted: 39 }]) })),
      );
      expect(result).toMatchObject({ mode, effectiveMode: "cheapest_eligible", note: "thin_sample" });
      expect(result.chosen.provider).toBe("beta");
    }
  });

  it("evidence does not separate: behaves as cheapest and says so", () => {
    const result = selectionOf(
      selectProvider(
        input({
          rule: { mode: "best_quality_eligible", permitted: CANDIDATES, fallback: false, estimates: false },
          evidence: evidence(10, [
            { ...ALPHA, attempted: 20, accepted: 12 },
            { ...BETA, attempted: 20, accepted: 11 },
          ]),
        }),
      ),
    );
    expect(result).toMatchObject({ effectiveMode: "cheapest_eligible", note: "evidence_does_not_separate" });
    expect(result.chosen.provider).toBe("beta");
  });

  it("best_quality_eligible never chooses a dearer model: evidence that favours one is a note, and the cheapest is chosen", () => {
    const result = selectionOf(
      selectProvider(
        input({
          rule: { mode: "best_quality_eligible", permitted: CANDIDATES, fallback: false, estimates: false },
          evidence: evidence(10, [
            { ...ALPHA, attempted: 20, accepted: 19 },
            { ...BETA, attempted: 20, accepted: 4 },
          ]),
        }),
      ),
    );
    expect(result.chosen.provider).toBe("beta");
    expect(result).toMatchObject({ mode: "best_quality_eligible", effectiveMode: "cheapest_eligible", note: "evidence_favours_dearer_model" });
  });

  it("balanced behaves as cheapest with weights_undefined when evidence is sufficient", () => {
    const result = selectionOf(
      selectProvider(
        input({
          rule: { mode: "balanced", permitted: CANDIDATES, fallback: false, estimates: false },
          evidence: evidence(10, [
            { ...ALPHA, attempted: 20, accepted: 19 },
            { ...BETA, attempted: 20, accepted: 4 },
          ]),
        }),
      ),
    );
    expect(result).toMatchObject({ mode: "balanced", effectiveMode: "cheapest_eligible", note: "weights_undefined" });
    expect(result.chosen.provider).toBe("beta");
  });
});
