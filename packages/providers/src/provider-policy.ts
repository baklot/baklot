// This module chooses candidates only. The caller must obtain account identity and
// credentials from trusted server-side state and reserve the chosen maximum cost
// atomically before making a provider request.

export interface ProviderModel {
  readonly provider: string;
  readonly model: string;
}

export interface ProviderCandidate extends ProviderModel {
  // Capabilities are supplied from the caller's trusted, model-specific catalog.
  // An absent capability is unknown, not supported.
  readonly capabilities: readonly string[];
}

export interface ProviderQuote extends ProviderModel {
  readonly accountId: string;
  readonly requestDigest: string;
  readonly maximumMicroUsd: number;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly provenance: {
    readonly issuer: string;
    readonly quoteId: string;
  };
}

export interface AccountProviderPolicy {
  readonly accountId: string;
  readonly selection: { readonly mode: "pinned"; readonly provider: string; readonly model: string }
  | { readonly mode: "cost"; readonly enabled: boolean; readonly allowFallback?: boolean };
  readonly eligible: readonly ProviderModel[];
  readonly requiredCapabilities: readonly string[];
  readonly maxOperationMicroUsd: number;
  // A server-derived budget snapshot, not an authorization to spend. The atomic
  // reservation must independently recheck the current balance and limits.
  readonly availableMicroUsd: number;
}

export interface CredentialAvailability extends ProviderModel {
  readonly accountId: string;
  readonly available: boolean;
}

export interface ProviderSelectionInput {
  readonly policy: AccountProviderPolicy;
  readonly requestDigest: string;
  readonly nowMs: number;
  readonly candidates: readonly ProviderCandidate[];
  readonly credentials: readonly CredentialAvailability[];
  readonly quotes: readonly ProviderQuote[];
  // Must authenticate quote provenance and its complete contents against a
  // trusted source. A client-supplied "verified" flag is not verification.
  readonly verifyQuote: (quote: ProviderQuote) => boolean;
}

export interface ProviderChoice extends ProviderModel {
  readonly quote: ProviderQuote;
}

export type ProviderSelection =
  | { readonly status: "selected"; readonly choice: ProviderChoice; readonly fallbacks: readonly ProviderChoice[] }
  | { readonly status: "refused"; readonly reason: "invalid_policy" | "cost_selection_disabled" | "no_valid_choice" };

const nonempty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const amount = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;
const sameModel = (a: ProviderModel, b: ProviderModel): boolean => a.provider === b.provider && a.model === b.model;
const validModel = (m: ProviderModel): boolean => nonempty(m.provider) && nonempty(m.model);
const compareText = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;

/** Deterministic selection over a trusted account policy, catalog, and verified quotes. */
export function selectProvider(input: ProviderSelectionInput): ProviderSelection {
  const { policy, nowMs, requestDigest } = input;
  if (!nonempty(policy.accountId) || !nonempty(requestDigest) || !amount(nowMs)
    || !amount(policy.maxOperationMicroUsd) || !amount(policy.availableMicroUsd)
    || !policy.eligible.every(validModel) || !policy.requiredCapabilities.every(nonempty)
    || (policy.selection.mode !== "pinned" && policy.selection.mode !== "cost")
    || (policy.selection.mode === "pinned" && !validModel(policy.selection))) {
    return { status: "refused", reason: "invalid_policy" };
  }
  if (policy.selection.mode === "cost" && policy.selection.enabled !== true) {
    return { status: "refused", reason: "cost_selection_disabled" };
  }

  const choices: ProviderChoice[] = [];
  for (const candidate of input.candidates) {
    if (!validModel(candidate) || !policy.eligible.some((item) => sameModel(item, candidate))) continue;
    if (policy.selection.mode === "pinned" && !sameModel(candidate, policy.selection)) continue;
    if (!policy.requiredCapabilities.every((capability) => candidate.capabilities.includes(capability))) continue;
    if (!input.credentials.some((credential) => credential.accountId === policy.accountId
      && credential.available === true && sameModel(credential, candidate))) continue;

    for (const quote of input.quotes) {
      if (!sameModel(quote, candidate) || quote.accountId !== policy.accountId
        || quote.requestDigest !== requestDigest || !amount(quote.maximumMicroUsd)
        || quote.maximumMicroUsd > policy.maxOperationMicroUsd || quote.maximumMicroUsd > policy.availableMicroUsd
        || !amount(quote.issuedAtMs) || !amount(quote.expiresAtMs)
        || quote.issuedAtMs > nowMs || quote.expiresAtMs <= nowMs || quote.expiresAtMs <= quote.issuedAtMs
        || !quote.provenance || !nonempty(quote.provenance.issuer) || !nonempty(quote.provenance.quoteId)) continue;
      let verified = false;
      try { verified = input.verifyQuote(quote) === true; } catch { /* Fail closed on verifier errors. */ }
      if (verified) choices.push({ provider: candidate.provider, model: candidate.model, quote });
    }
  }

  choices.sort((a, b) => a.quote.maximumMicroUsd - b.quote.maximumMicroUsd
    || compareText(a.provider, b.provider) || compareText(a.model, b.model)
    || compareText(a.quote.provenance.issuer, b.quote.provenance.issuer)
    || compareText(a.quote.provenance.quoteId, b.quote.provenance.quoteId)
    || a.quote.issuedAtMs - b.quote.issuedAtMs || a.quote.expiresAtMs - b.quote.expiresAtMs);
  const choice = choices[0];
  if (!choice) return { status: "refused", reason: "no_valid_choice" };

  // Alternatives are merely eligible choices. The caller must never submit one
  // after an uncertain submission, and must reserve its cost before any call.
  const fallbacks: ProviderChoice[] = [];
  if (policy.selection.mode === "cost" && policy.selection.allowFallback === true) {
    for (const alternative of choices.slice(1)) {
      if (!sameModel(alternative, choice) && !fallbacks.some((item) => sameModel(item, alternative))) {
        fallbacks.push(alternative);
      }
    }
  }
  return { status: "selected", choice, fallbacks };
}
