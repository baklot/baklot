export const ATLAS_SETTLE_BASIS = "atlas-calculate" as const;

export interface AtlasCalculateRequest {
  readonly model: string;
  readonly durationSeconds?: number | undefined;
  readonly resolution?: string | undefined;
  readonly tokenCount?: number | undefined;
  readonly isDraft?: boolean | undefined;
}

export interface AtlasCalculateResponse {
  readonly code: number;
  readonly msg?: string | undefined;
  readonly data: {
    readonly cost_credits?: number | undefined;
    readonly estimated_cost_cents?: number | undefined;
    readonly token_billed?: boolean | undefined;
  };
}

export interface AtlasQuoteResult {
  readonly model: string;
  readonly estimatedCents: number;
  readonly upperBoundCents: number;
  readonly settleBasis: typeof ATLAS_SETTLE_BASIS;
}

/**
 * Calculates upper-bound cost in cents from an Atlas calculate estimate per contract K7.
 * Token-billed operations apply a 1.10 buffer ceiling (token-billed x 1.10) to guard
 * against token count variance during generation.
 */
export function calculateAtlasUpperBoundCents(estimatedCents: number, isTokenBilled = true): number {
  if (estimatedCents <= 0) return 0;
  if (isTokenBilled) {
    return Math.ceil(Math.round(estimatedCents * 1.10 * 1000) / 1000);
  }
  return Math.ceil(estimatedCents);
}

export interface AtlasBalanceInfo {
  readonly cashCents: number;
  readonly frozenCents: number;
  readonly availableCents: number;
}

export interface BatchBalanceReconciliation {
  readonly ok: boolean;
  readonly startAvailableCents: number;
  readonly endAvailableCents: number;
  readonly actualDeltaCents: number;
  readonly expectedSettledCents: number;
  readonly discrepancyCents: number;
}

/**
 * Reconciles an Atlas batch generation run against /public/v1/balance per contract K7.
 * Compares the balance decrease with the sum of batch settled costs within acceptable tolerance.
 */
export function reconcileAtlasBatchBalance(
  startBalance: AtlasBalanceInfo,
  endBalance: AtlasBalanceInfo,
  expectedSettledCents: number,
  toleranceCents = 1,
): BatchBalanceReconciliation {
  const actualDeltaCents = Math.max(0, startBalance.availableCents - endBalance.availableCents);
  const discrepancyCents = Math.abs(actualDeltaCents - expectedSettledCents);
  const ok = discrepancyCents <= toleranceCents;

  return {
    ok,
    startAvailableCents: startBalance.availableCents,
    endAvailableCents: endBalance.availableCents,
    actualDeltaCents,
    expectedSettledCents,
    discrepancyCents,
  };
}
