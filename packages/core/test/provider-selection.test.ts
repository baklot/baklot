import { describe, expect, it } from "bun:test";
import {
  CAPABILITY_TIE_ORDER,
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
    name: model.model,
    identity: UNKNOWN,
    quoteRate: UNKNOWN,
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

function sameIdentityEntry(model: ModelRef, capabilities: Partial<Record<ModelCapability, Fact<boolean>>> = {}): CatalogEntry {
  return {
    ...entryFor(model, capabilities),
    identity: {
      value: { id: "shared-model", name: "Shared model" },
      source: { kind: "price_index", observedAt: "2026-11-01" },
    },
  };
}

function catalog(entries: readonly CatalogEntry[]): Extract<SelectionInput["catalog"], { kind: "consulted" }> {
  return { kind: "consulted", revision: "sha256:" + "0".repeat(64), entries, nowDate: "2026-11-11" };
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
        { provider: "alpha", model: "image-a", excluded: { step: 7, code: "no_quote", detail: "no usable quote for alpha/image-a (no_quote)" }, limitsUnknown: [], tieBrokenBy: null },
        { provider: "beta", model: "image-b", excluded: { step: 7, code: "no_quote", detail: "no usable quote for beta/image-b (no_quote)" }, limitsUnknown: [], tieBrokenBy: null },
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

  it("keeps the single-provider choice with no tie", () => {
    const result = selectionOf(selectProvider(input({
      candidates: [ALPHA],
      rule: { mode: "cheapest_eligible", permitted: [ALPHA], fallback: false, estimates: false },
      catalog: catalog([sameIdentityEntry(ALPHA, { startFrame: measured(true) })]),
      quotes: [quote(ALPHA, 25)],
    })));
    expect(result.chosen).toEqual({ ...ALPHA, quote: quote(ALPHA, 25) });
    expect(result.considered).toEqual([{ ...ALPHA, quote: quote(ALPHA, 25), limitsUnknown: [], tieBrokenBy: null }]);
  });

  it("chooses the cheaper provider of a shared model identity", () => {
    const cheaper = selectionOf(selectProvider(input({
      catalog: catalog([sameIdentityEntry(ALPHA), sameIdentityEntry(BETA)]),
      quotes: [quote(ALPHA, 41), quote(BETA, 40)],
    })));
    expect(cheaper.chosen).toEqual({ ...BETA, quote: quote(BETA, 40) });
    expect(cheaper.considered.map((row) => row.tieBrokenBy)).toEqual([null, null]);
  });

  it("uses the first differing sourced capability to break an equal quote", () => {
    const tied = selectionOf(selectProvider(input({
      catalog: catalog([
        sameIdentityEntry(ALPHA, { endFrame: measured(true) }),
        sameIdentityEntry(BETA, { startFrame: measured(true) }),
      ]),
      quotes: [quote(ALPHA, 50), quote(BETA, 50)],
    })));
    expect(tied.chosen.provider).toBe("beta");
    expect(tied.considered.map((row) => [row.provider, row.tieBrokenBy])).toEqual([
      ["alpha", "startFrame"],
      ["beta", "startFrame"],
    ]);
  });

  it("uses the written capability order for every adjacent pair", () => {
    const expected: readonly ModelCapability[] = [
      "startFrame", "endFrame", "imageToVideo", "videoEdit", "imageEdit", "imageTo3d", "structuredOutput",
      "readsVideo", "readsAudio", "readsImages", "referenceImage", "referenceVideo", "nativeAudio",
      "lipSync", "seedControl", "deterministic",
    ];
    expect(CAPABILITY_TIE_ORDER).toEqual(expected);
    for (let i = 0; i < expected.length - 1; i += 1) {
      const first = expected[i]!;
      const second = expected[i + 1]!;
      const result = selectionOf(selectProvider(input({
        catalog: catalog([
          sameIdentityEntry(ALPHA, { [second]: measured(true) }),
          sameIdentityEntry(BETA, { [first]: measured(true) }),
        ]),
        quotes: [quote(ALPHA, 50), quote(BETA, 50)],
      })));
      expect(result.chosen.provider).toBe("beta");
      expect(result.considered.map((row) => row.tieBrokenBy)).toEqual([first, first]);
    }
  });

  it("lets deterministic decide a tie before the bytewise fallback", () => {
    const result = selectionOf(selectProvider(input({
      catalog: catalog([
        sameIdentityEntry(ALPHA),
        sameIdentityEntry(BETA, { deterministic: measured(true) }),
      ]),
      quotes: [quote(ALPHA, 50), quote(BETA, 50)],
    })));
    expect(result.chosen.provider).toBe("beta");
    expect(result.considered.map((row) => row.tieBrokenBy)).toEqual(["deterministic", "deterministic"]);
  });

  it("lets each capability decide a tie on its own", () => {
    for (const capability of CAPABILITY_TIE_ORDER) {
      const result = selectionOf(selectProvider(input({
        catalog: catalog([
          sameIdentityEntry(ALPHA),
          sameIdentityEntry(BETA, { [capability]: measured(true) }),
        ]),
        quotes: [quote(ALPHA, 50), quote(BETA, 50)],
      })));
      expect(result.chosen.provider).toBe("beta");
      expect(result.considered.map((row) => row.tieBrokenBy)).toEqual([capability, capability]);
    }
  });

  it("never lets a more capable offer outrank a cheaper quote", () => {
    const entries = [
      sameIdentityEntry(ALPHA, { startFrame: measured(true), endFrame: measured(true) }),
      sameIdentityEntry(BETA, { startFrame: measured(false) }),
    ];
    for (const mode of ["cheapest_eligible", "best_quality_eligible", "balanced"] as const) {
      const result = selectionOf(selectProvider(input({
        rule: { mode, permitted: CANDIDATES, fallback: true, estimates: false },
        catalog: catalog(entries),
        quotes: [quote(ALPHA, 51), quote(BETA, 50)],
      })));
      expect(result.chosen.provider).toBe("beta");
      expect(result.fallbacks.map((choice) => choice.provider)).toEqual(["alpha"]);
      expect(result.considered.map((row) => row.tieBrokenBy)).toEqual([null, null]);
    }
  });

  it("counts only sourced true facts and ignores text-only generation in ties", () => {
    const unsourced = { value: true } as unknown as Fact<boolean>;
    const sourced = selectionOf(selectProvider(input({
      catalog: catalog([
        sameIdentityEntry(ALPHA, { startFrame: unsourced, endFrame: measured(true) }),
        sameIdentityEntry(BETA, { startFrame: measured(true) }),
      ]),
      quotes: [quote(ALPHA, 50), quote(BETA, 50)],
    })));
    expect(sourced.chosen.provider).toBe("beta");
    expect(sourced.considered.map((row) => row.tieBrokenBy)).toEqual(["startFrame", "startFrame"]);

    const ignored = selectionOf(selectProvider(input({
      catalog: catalog([
        sameIdentityEntry(ALPHA, { startFrame: measured(false) }),
        sameIdentityEntry(BETA, { textToVideo: measured(true), textTo3d: measured(true) }),
      ]),
      quotes: [quote(ALPHA, 50), quote(BETA, 50)],
    })));
    expect(ignored.chosen.provider).toBe("alpha");
    expect(ignored.considered.map((row) => row.tieBrokenBy)).toEqual([null, null]);
  });

  it("retains model, provider and quote ordering when capabilities are equal", () => {
    const alpha: ModelRef = { provider: "alpha", model: "shared" };
    const zeta: ModelRef = { provider: "zeta", model: "shared" };
    const refs = [zeta, alpha];
    const result = selectionOf(selectProvider(input({
      candidates: refs,
      rule: { mode: "cheapest_eligible", permitted: refs, fallback: true, estimates: false },
      catalog: catalog([sameIdentityEntry(zeta), sameIdentityEntry(alpha)]),
      credentials: [{ provider: "zeta", state: "active" }, { provider: "alpha", state: "active" }],
      quotes: [quote(zeta, 50), quote(alpha, 50, { ref: "z-ref" }), quote(alpha, 50, { ref: "a-ref" })],
    })));
    expect(result.chosen).toEqual({ ...alpha, quote: quote(alpha, 50, { ref: "a-ref" }) });
    expect(result.fallbacks.map((choice) => choice.provider)).toEqual(["zeta"]);
    expect(result.considered.map((row) => row.tieBrokenBy)).toEqual([null, null]);
  });

  it("excludes an incapable or unquoted offer before comparing prices", () => {
    const required = { generatorProhibited: false, capabilities: ["startFrame" as const], limits: {}, commercialUse: false };
    const entries = [
      sameIdentityEntry(ALPHA, { startFrame: measured(false) }),
      sameIdentityEntry(BETA, { startFrame: measured(true) }),
    ];
    const incapable = selectProvider(input({ catalog: catalog(entries), requirements: required, quotes: [quote(ALPHA, 1), quote(BETA, 20)] }));
    expect(chosenProvider(incapable)).toBe("beta");
    expect(exclusionOf(incapable, "alpha")?.code).toBe("capability_missing");

    const unquoted = selectProvider(input({
      catalog: catalog([sameIdentityEntry(ALPHA, { startFrame: measured(true) }), entries[1]!]),
      requirements: required,
      quotes: [quote(BETA, 20)],
    }));
    expect(chosenProvider(unquoted)).toBe("beta");
    expect(exclusionOf(unquoted, "alpha")).toEqual({ step: 7, code: "no_quote", detail: "no usable quote for alpha/image-a (no_quote)" });
  });

  it("keeps a pinned gate model over an otherwise cheaper model", () => {
    const result = selectionOf(selectProvider(input({
      rule: { mode: "pinned", permitted: CANDIDATES, pin: ALPHA, fallback: true, estimates: false },
      catalog: catalog([sameIdentityEntry(ALPHA), entryFor(BETA)]),
      quotes: [quote(ALPHA, 50), quote(BETA, 1)],
    })));
    expect(result.chosen.provider).toBe("alpha");
    expect(result.fallbacks).toEqual([]);
    expect(result.considered.map((row) => row.tieBrokenBy)).toEqual([null, null]);
  });

  it("pins a model identity and chooses its cheapest eligible provider", () => {
    const other = { provider: "gamma", model: ALPHA.model };
    const refs = [ALPHA, BETA, other];
    const rule = { mode: "pinned" as const, permitted: refs, pin: { identity: "shared-model" }, fallback: true, estimates: false };
    const result = selectionOf(selectProvider(input({
      candidates: refs,
      rule,
      catalog: catalog([sameIdentityEntry(ALPHA), sameIdentityEntry(BETA), entryFor(other)]),
      credentials: [{ provider: "alpha", state: "active" }, { provider: "beta", state: "active" }, { provider: "gamma", state: "active" }],
      quotes: [quote(ALPHA, 50), quote(BETA, 20), quote(other, 1)],
    })));
    expect(result.chosen).toEqual({ ...BETA, quote: quote(BETA, 20) });
    expect(result.considered.map((row) => row.provider)).toEqual(["alpha", "beta"]);
    expect(result.fallbacks).toEqual([]);
    expect(result.fallbackEnabled).toBe(false);
  });

  it("accepts exact provider API identities while refusing document-sourced and different ids", () => {
    const document = { provider: "gamma", model: "document" };
    const other = { provider: "delta", model: "different" };
    const refs = [ALPHA, BETA, document, other];
    const providerIdentity = { value: { id: "shared-model", name: "Shared model" }, source: { kind: "provider_api" as const, observedAt: "2026-11-01" } };
    const result = selectionOf(selectProvider(input({
      candidates: refs,
      rule: { mode: "pinned", permitted: refs, pin: { identity: "shared-model" }, fallback: false, estimates: false },
      catalog: catalog([
        sameIdentityEntry(ALPHA),
        { ...entryFor(BETA), identity: providerIdentity },
        { ...entryFor(document), identity: { ...providerIdentity, source: { ...providerIdentity.source, kind: "provider_document" } } },
        { ...entryFor(other), identity: { ...providerIdentity, value: { ...providerIdentity.value, id: "shared-model-extra" } } },
      ]),
      credentials: refs.map(({ provider }) => ({ provider, state: "active" as const })),
      quotes: [quote(ALPHA, 50), quote(BETA, 20), quote(document, 1), quote(other, 2)],
    })));
    expect(result.chosen).toEqual({ ...BETA, quote: quote(BETA, 20) });
    expect(result.considered.map((row) => row.provider)).toEqual(["alpha", "beta"]);
  });

  it("identity pins exclude incapable providers before comparing quotes", () => {
    const result = selectProvider(input({
      rule: { mode: "pinned", permitted: CANDIDATES, pin: { identity: "shared-model" }, fallback: false, estimates: false },
      requirements: { generatorProhibited: false, capabilities: ["readsVideo"], limits: {}, commercialUse: false },
      catalog: catalog([
        sameIdentityEntry(ALPHA, { readsVideo: measured(false) }),
        sameIdentityEntry(BETA, { readsVideo: measured(true) }),
      ]),
      quotes: [quote(ALPHA, 1), quote(BETA, 20)],
    }));
    expect(chosenProvider(result)).toBe("beta");
    expect(exclusionOf(result, "alpha")?.code).toBe("capability_missing");
  });

  it("identity pins use the same capability order on tied bounded quotes", () => {
    const result = selectionOf(selectProvider(input({
      rule: { mode: "pinned", permitted: CANDIDATES, pin: { identity: "shared-model" }, fallback: false, estimates: false },
      catalog: catalog([
        sameIdentityEntry(ALPHA, { endFrame: measured(true) }),
        sameIdentityEntry(BETA, { startFrame: measured(true) }),
      ]),
      quotes: [quote(ALPHA, 20), quote(BETA, 20)],
    })));
    expect(result.chosen.provider).toBe("beta");
    expect(result.considered.map((row) => row.tieBrokenBy)).toEqual(["startFrame", "startFrame"]);
  });

  it("identity pins hold when their identity has no eligible member", () => {
    const rule = { mode: "pinned" as const, permitted: CANDIDATES, pin: { identity: "shared-model" }, fallback: false, estimates: false };
    const absent = selectProvider(input({ rule, catalog: catalog([entryFor(ALPHA), entryFor(BETA)]) }));
    expect(absent).toEqual({ status: "held", reason: "route_unavailable", considered: [] });

    const incapable = selectProvider(input({
      rule,
      catalog: catalog([sameIdentityEntry(ALPHA, { readsVideo: measured(false) })]),
      candidates: [ALPHA],
      requirements: { generatorProhibited: false, capabilities: ["readsVideo"], limits: {}, commercialUse: false },
      quotes: [quote(ALPHA, 1)],
    }));
    expect(incapable.status).toBe("held");
    if (incapable.status !== "held") throw new Error("expected an identity hold");
    expect(incapable.reason).toBe("route_unavailable");
    expect(incapable.considered[0]?.excluded?.code).toBe("capability_missing");

    const unquoted = selectProvider(input({ rule, catalog: catalog([sameIdentityEntry(ALPHA)]), candidates: [ALPHA], quotes: [] }));
    expect(unquoted.status).toBe("held");
    if (unquoted.status !== "held") throw new Error("expected an identity hold");
    expect(unquoted.reason).toBe("quote_unavailable");
    expect(unquoted.considered[0]?.excluded?.code).toBe("no_quote");
    expect(selectProvider(input({ rule: { ...rule, pin: { identity: "" } } })).status).toBe("refused");
  });

  it("identity pins honor the same estimate setting as provider and model pins", () => {
    const rule = { mode: "pinned" as const, permitted: CANDIDATES, pin: { identity: "shared-model" }, fallback: false, estimates: false };
    const request = input({
      rule,
      catalog: catalog([sameIdentityEntry(ALPHA), sameIdentityEntry(BETA)]),
      quotes: [quote(ALPHA, 1, { source: "provider_estimate" }), quote(BETA, 20)],
    });
    const bounded = selectProvider(request);
    expect(chosenProvider(bounded)).toBe("beta");
    expect(exclusionOf(bounded, "alpha")?.code).toBe("estimate_not_allowed");
    const optedIn = selectProvider({ ...request, rule: { ...rule, estimates: true } });
    expect(chosenProvider(optedIn)).toBe("alpha");
  });

  it("keeps the result unchanged when catalog offers are reordered", () => {
    const entries = [
      sameIdentityEntry(ALPHA, { endFrame: measured(true) }),
      sameIdentityEntry(BETA, { startFrame: measured(true) }),
    ];
    const request = input({ catalog: catalog(entries), quotes: [quote(ALPHA, 50), quote(BETA, 50)] });
    const forward = selectProvider(request);
    const reversed = selectProvider({ ...request, candidates: [...CANDIDATES].reverse(), catalog: catalog([...entries].reverse()), quotes: [...request.quotes].reverse() });
    expect(forward).toEqual(reversed);
    expect(chosenProvider(forward)).toBe("beta");
  });
});
