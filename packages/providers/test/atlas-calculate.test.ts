import { describe, expect, it } from "bun:test";
import {
  ATLAS_SETTLE_BASIS,
  calculateAtlasUpperBoundCents,
  reconcileAtlasBatchBalance,
  type AtlasBalanceInfo,
} from "../src/atlas-calculate.ts";

describe("Contract K7: Atlas Calculate Quotes & Balance Reconciliation", () => {
  it("enforces settle basis as atlas-calculate", () => {
    expect(ATLAS_SETTLE_BASIS).toBe("atlas-calculate");
  });

  it("calculates upperBoundCents applying 1.10 buffer for token-billed operations", () => {
    // 100 cents -> 110 cents
    expect(calculateAtlasUpperBoundCents(100, true)).toBe(110);
    // 15 cents -> ceil(16.5) = 17 cents
    expect(calculateAtlasUpperBoundCents(15, true)).toBe(17);
    // 0 cents -> 0
    expect(calculateAtlasUpperBoundCents(0, true)).toBe(0);

    // non-token-billed keeps exact cents
    expect(calculateAtlasUpperBoundCents(100, false)).toBe(100);
    expect(calculateAtlasUpperBoundCents(15, false)).toBe(15);
  });

  it("reconciles batch balance against /public/v1/balance delta", () => {
    const start: AtlasBalanceInfo = {
      cashCents: 10161,
      frozenCents: 42,
      availableCents: 10119,
    };

    // Expected spend: $25.50 (2550 cents)
    // End available: 10119 - 2550 = 7569
    const endPassing: AtlasBalanceInfo = {
      cashCents: 7611,
      frozenCents: 42,
      availableCents: 7569,
    };

    const passResult = reconcileAtlasBatchBalance(start, endPassing, 2550);
    expect(passResult.ok).toBe(true);
    expect(passResult.actualDeltaCents).toBe(2550);
    expect(passResult.discrepancyCents).toBe(0);

    // Discrepant balance delta: spent only 2000 cents but expected 2550
    const endFailing: AtlasBalanceInfo = {
      cashCents: 8161,
      frozenCents: 42,
      availableCents: 8119,
    };

    const failResult = reconcileAtlasBatchBalance(start, endFailing, 2550);
    expect(failResult.ok).toBe(false);
    expect(failResult.actualDeltaCents).toBe(2000);
    expect(failResult.discrepancyCents).toBe(550);
  });
});
