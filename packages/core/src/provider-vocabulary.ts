/**
 * Shared provider vocabulary (studio-application phase E, DISPATCH.md section 4.3, contract A).
 * Pure data and types: no I/O, no clock. Later selection, routing and quote code imports these names unchanged.
 */

/** A model on one provider route. `provider` is an SD13 credential id (common.schema.json providerId). */
export interface ModelRef {
  readonly provider: string;
  readonly model: string;
}

export const SELECTION_MODES = ["pinned", "cheapest_eligible", "best_quality_eligible", "balanced", "comparison_run"] as const;
export type SelectionMode = (typeof SELECTION_MODES)[number];

export const QUOTE_SOURCES = ["attested", "provider_quote", "provider_facts", "provider_estimate", "account_estimate"] as const;
export type QuoteSource = (typeof QUOTE_SOURCES)[number];

/** The quote sources that bound a provider's maximum spend. Estimates do not bound it. */
export const BOUNDED_QUOTE_SOURCES: readonly QuoteSource[] = ["attested", "provider_quote", "provider_facts"];

export type SpendHoldReason = "prohibition" | "route_unavailable" | "credential_unavailable" | "quote_unavailable" | "spend_refused" | "budget_breached";
