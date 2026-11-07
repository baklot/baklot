import { describe, expect, it } from "bun:test";
import { selectProvider, type AccountProviderPolicy, type ProviderCandidate, type ProviderQuote, type ProviderSelectionInput } from "../src/provider-policy.ts";

const candidates: ProviderCandidate[] = [
  { provider: "alpha", model: "image-a", capabilities: ["image", "edit"] },
  { provider: "beta", model: "image-b", capabilities: ["image"] },
];
const quote = (accountId: string, candidate: ProviderCandidate, cost: number): ProviderQuote => ({
  accountId, provider: candidate.provider, model: candidate.model, requestDigest: "request-1",
  maximumMicroUsd: cost, issuedAtMs: 100, expiresAtMs: 300,
  provenance: { issuer: "trusted-pricing", quoteId: `${accountId}-${candidate.provider}` },
});
function input(accountId = "account-a"): ProviderSelectionInput {
  const policy: AccountProviderPolicy = {
    accountId, selection: { mode: "cost", enabled: true }, eligible: candidates,
    requiredCapabilities: ["image"], maxOperationMicroUsd: 1000, availableMicroUsd: 1000,
  };
  return {
    policy, requestDigest: "request-1", nowMs: 200, candidates,
    credentials: candidates.map(({ provider, model }) => ({ accountId, provider, model, available: true })),
    quotes: [quote(accountId, candidates[0]!, 100), quote(accountId, candidates[1]!, 20)],
    verifyQuote: (item) => item.provenance.issuer === "trusted-pricing",
  };
}

describe("account provider selection", () => {
  it("applies each account's policy and credentials independently", () => {
    const a = input("a");
    const b = input("b");
    const selectedA = selectProvider(a);
    const selectedB = selectProvider({ ...b, policy: { ...b.policy, eligible: [candidates[0]!] } });
    expect(selectedA.status === "selected" && selectedA.choice.provider).toBe("beta");
    expect(selectedB.status === "selected" && selectedB.choice.provider).toBe("alpha");
    expect(selectProvider({ ...a, credentials: b.credentials }).status).toBe("refused");
    expect(selectProvider({ ...a, quotes: b.quotes }).status).toBe("refused");
  });

  it("rejects missing capabilities and unavailable credentials before pricing", () => {
    const base = input();
    const result = selectProvider({ ...base, policy: { ...base.policy, requiredCapabilities: ["image", "edit"] } });
    expect(result.status === "selected" && result.choice.provider).toBe("alpha");
    expect(selectProvider({ ...base, policy: { ...base.policy, requiredCapabilities: ["unknown"] } }).status).toBe("refused");
    expect(selectProvider({ ...base, credentials: [] }).status).toBe("refused");
  });

  it("never substitutes a pinned provider or model", () => {
    const base = input();
    const policy: AccountProviderPolicy = { ...base.policy, selection: { mode: "pinned", provider: "alpha", model: "image-a" } };
    const chosen = selectProvider({ ...base, policy });
    expect(chosen.status === "selected" && chosen.choice.provider).toBe("alpha");
    expect(chosen.status === "selected" && chosen.fallbacks).toEqual([]);
    expect(selectProvider({ ...base, policy, credentials: base.credentials.filter((c) => c.provider !== "alpha") }).status).toBe("refused");
    expect(selectProvider({ ...base, policy: { ...policy, selection: { mode: "pinned", provider: "alpha", model: "other" } } }).status).toBe("refused");
  });

  it("refuses stale, future, unverified, unknown and unbounded quotes", () => {
    const base = input();
    const original = base.quotes[0]!;
    const badQuotes: ProviderQuote[] = [
      { ...original, expiresAtMs: 200 },
      { ...original, issuedAtMs: 201 },
      { ...original, requestDigest: "different-request" },
      { ...original, provenance: { ...original.provenance, issuer: "unknown" } },
      { ...original, maximumMicroUsd: Infinity },
      { ...original, maximumMicroUsd: NaN },
      { ...original, maximumMicroUsd: -1 },
      { ...original, maximumMicroUsd: 1.5 },
      { ...original, maximumMicroUsd: Number.MAX_SAFE_INTEGER + 1 },
      { ...original, maximumMicroUsd: 1001 },
    ];
    for (const bad of badQuotes) {
      expect(selectProvider({ ...base, quotes: [bad] }).status).toBe("refused");
    }
    expect(selectProvider({ ...base, quotes: [original], verifyQuote: () => { throw new Error("unavailable"); } }).status).toBe("refused");
  });

  it("uses stable bytewise tie breaks regardless of input order", () => {
    const base = input();
    const quotes = [quote(base.policy.accountId, candidates[1]!, 100), quote(base.policy.accountId, candidates[0]!, 100)];
    const first = selectProvider({ ...base, quotes });
    const second = selectProvider({ ...base, quotes: [...quotes].reverse(), candidates: [...candidates].reverse() });
    expect(first).toEqual(second);
    expect(first.status === "selected" && first.choice.provider).toBe("alpha");
  });

  it("enforces both limits and fails closed on invalid policies", () => {
    const base = input();
    expect(selectProvider({ ...base, policy: { ...base.policy, availableMicroUsd: 19 } }).status).toBe("refused");
    expect(selectProvider({ ...base, policy: { ...base.policy, maxOperationMicroUsd: 19 } }).status).toBe("refused");
    expect(selectProvider({ ...base, policy: { ...base.policy, availableMicroUsd: Infinity } })).toEqual({ status: "refused", reason: "invalid_policy" });
    expect(selectProvider({ ...base, policy: { ...base.policy, selection: { mode: "cost", enabled: false } } })).toEqual({ status: "refused", reason: "cost_selection_disabled" });
  });

  it("exposes alternatives only when opted in, without repeating the chosen model", () => {
    const base = input();
    const normal = selectProvider(base);
    expect(normal.status === "selected" && normal.fallbacks).toEqual([]);
    const enabled = selectProvider({ ...base, policy: { ...base.policy, selection: { mode: "cost", enabled: true, allowFallback: true } }, quotes: [...base.quotes, base.quotes[0]!] });
    expect(enabled.status === "selected" && enabled.fallbacks.map((item) => item.provider)).toEqual(["alpha"]);
  });
});
