import { describe, expect, test } from "bun:test";
import {
  applyAccountingBudgetChange,
  computeAccountingTransition,
  isOperationAccounting,
  validateAccountedOperation,
  validateOperationAccounting,
  type OperationAccounting,
  type VerifiedAccountingObservation,
} from "../src/hosted/operation-accounting.ts";
import type { Budget } from "../src/hosted/budget-state.ts";

describe("hosted operation accounting core", () => {
  describe("schema-1 validation", () => {
    test("validates all schema-1 accounting shapes", () => {
      const pending: OperationAccounting = { schema: 1, basis: "pending" };
      const metered: OperationAccounting = { schema: 1, basis: "metered_list_price", provisionalMicros: 42_000 };
      const billed: OperationAccounting = { schema: 1, basis: "provider_billed", priorMetered: null };
      const billedWithPrior: OperationAccounting = {
        schema: 1,
        basis: "provider_billed",
        priorMetered: { micros: 40_000, evidenceDigest: "sha256:prior" },
      };
      const invoice: OperationAccounting = {
        schema: 1,
        basis: "operator_invoice",
        priorMetered: { micros: 30_000, evidenceDigest: "sha256:inv-prior" },
      };
      const notSubmitted: OperationAccounting = { schema: 1, basis: "proven_not_submitted" };

      for (const valid of [pending, metered, billed, billedWithPrior, invoice, notSubmitted]) {
        expect(isOperationAccounting(valid)).toBe(true);
        expect(() => validateOperationAccounting(valid)).not.toThrow();
      }
    });

    test("rejects invalid accounting objects, unknown schemas, and bad properties", () => {
      const invalid = [
        null,
        undefined,
        {},
        { schema: 2, basis: "pending" },
        { schema: 1, basis: "unknown" },
        { schema: 1, basis: "metered_list_price" }, // missing provisionalMicros
        { schema: 1, basis: "metered_list_price", provisionalMicros: -1 },
        { schema: 1, basis: "metered_list_price", provisionalMicros: 1.5 },
        { schema: 1, basis: "provider_billed", priorMetered: {} },
        { schema: 1, basis: "provider_billed", priorMetered: { micros: -5, evidenceDigest: "digest" } },
        { schema: 1, basis: "provider_billed", priorMetered: { micros: 100, evidenceDigest: "" } },
      ];

      for (const bad of invalid) {
        expect(isOperationAccounting(bad)).toBe(false);
        expect(() => validateOperationAccounting(bad)).toThrow("invalid operation accounting");
      }
    });
  });

  describe("basis-aware operation and reservation validator", () => {
    test("validates legacy unclassified operations and reservations", () => {
      // Legacy settled
      expect(() =>
        validateAccountedOperation(
          { state: "settled", actualMicros: 50_000, costEvidenceDigest: "sha256:legacy-bill" },
          { status: "settled", actualMicros: 50_000, settlementEvidence: "sha256:legacy-bill" },
        ),
      ).not.toThrow();

      // Legacy not_submitted
      expect(() =>
        validateAccountedOperation(
          { state: "not_submitted", actualMicros: 0, costEvidenceDigest: "sha256:non-sub" },
          { status: "settled", actualMicros: 0, settlementEvidence: "sha256:non-sub" },
        ),
      ).not.toThrow();

      // Legacy pending
      expect(() =>
        validateAccountedOperation(
          { state: "result_ready", actualMicros: null, costEvidenceDigest: null },
          { status: "reserved", actualMicros: null, settlementEvidence: null },
        ),
      ).not.toThrow();

      // Legacy mismatch throws
      expect(() =>
        validateAccountedOperation(
          { state: "settled", actualMicros: 50_000, costEvidenceDigest: "sha256:leg" },
          { status: "settled", actualMicros: 40_000, settlementEvidence: "sha256:leg" },
        ),
      ).toThrow("legacy reservation does not mirror settled operation");
    });

    test("validates schema-1 pending operation and reservation", () => {
      const op = {
        state: "result_ready",
        actualMicros: null,
        costEvidenceDigest: null,
        accounting: { schema: 1 as const, basis: "pending" as const },
      };
      const res = {
        status: "reserved",
        actualMicros: null,
        settlementEvidence: null,
        accounting: { schema: 1 as const, basis: "pending" as const },
      };
      expect(() => validateAccountedOperation(op, res)).not.toThrow();

      // Pending cannot be settled
      expect(() =>
        validateAccountedOperation({ ...op, state: "settled" }, res),
      ).toThrow("pending accounting cannot be in settled or not_submitted state");

      // Pending cannot have actualMicros
      expect(() =>
        validateAccountedOperation({ ...op, actualMicros: 100 }, res),
      ).toThrow("pending accounting must have null actualMicros and costEvidenceDigest");
    });

    test("validates schema-1 metered_list_price operation and reservation", () => {
      const op = {
        state: "settled",
        actualMicros: null,
        costEvidenceDigest: "sha256:usage",
        accounting: { schema: 1 as const, basis: "metered_list_price" as const, provisionalMicros: 25_000 },
      };
      const res = {
        status: "settled",
        actualMicros: null,
        settlementEvidence: "sha256:usage",
        accounting: { schema: 1 as const, basis: "metered_list_price" as const, provisionalMicros: 25_000 },
      };

      expect(() => validateAccountedOperation(op, res)).not.toThrow();
      expect(() => validateAccountedOperation(op)).not.toThrow();
      expect(() => validateAccountedOperation(op, null)).toThrow("missing reservation document for accounted operation");

      // Invariant: metered_list_price MUST have actualMicros: null
      expect(() =>
        validateAccountedOperation({ ...op, actualMicros: 25_000 }, res),
      ).toThrow("metered_list_price accounting must have actualMicros: null");

      // Invariant: reservation must mirror actualMicros: null
      expect(() =>
        validateAccountedOperation(op, { ...res, actualMicros: 25_000 }),
      ).toThrow("reservation does not mirror metered_list_price operation");

      // Invariant: evidence mismatch
      expect(() =>
        validateAccountedOperation(op, { ...res, settlementEvidence: "sha256:other" }),
      ).toThrow("reservation does not mirror metered_list_price operation");
    });

    test("validates schema-1 provider_billed and operator_invoice", () => {
      const op = {
        state: "settled",
        actualMicros: 45_000,
        costEvidenceDigest: "sha256:bill",
        accounting: {
          schema: 1 as const,
          basis: "provider_billed" as const,
          priorMetered: { micros: 40_000, evidenceDigest: "sha256:metered" },
        },
      };
      const res = {
        status: "settled",
        actualMicros: 45_000,
        settlementEvidence: "sha256:bill",
        accounting: {
          schema: 1 as const,
          basis: "provider_billed" as const,
          priorMetered: { micros: 40_000, evidenceDigest: "sha256:metered" },
        },
      };

      expect(() => validateAccountedOperation(op, res)).not.toThrow();

      // Billed cannot have actualMicros null
      expect(() =>
        validateAccountedOperation({ ...op, actualMicros: null }, res),
      ).toThrow("provider_billed accounting requires non-negative safe integer actualMicros");

      // PriorMetered mismatch
      expect(() =>
        validateAccountedOperation(op, {
          ...res,
          accounting: { schema: 1, basis: "provider_billed", priorMetered: null },
        }),
      ).toThrow("reservation priorMetered does not match operation");
    });

    test("validates schema-1 proven_not_submitted", () => {
      const op = {
        state: "not_submitted",
        actualMicros: 0,
        costEvidenceDigest: "sha256:non-sub",
        accounting: { schema: 1 as const, basis: "proven_not_submitted" as const },
      };
      const res = {
        status: "settled",
        actualMicros: 0,
        settlementEvidence: "sha256:non-sub",
        accounting: { schema: 1 as const, basis: "proven_not_submitted" as const },
      };

      expect(() => validateAccountedOperation(op, res)).not.toThrow();

      // actualMicros must be 0
      expect(() =>
        validateAccountedOperation({ ...op, actualMicros: 1 }, res),
      ).toThrow("proven_not_submitted accounting requires actualMicros: 0");
    });
  });
  test("rejects missing, null or legacy reservation accounting when operation has schema-1 accounting", () => {
    const op = {
      state: "settled",
      actualMicros: null,
      costEvidenceDigest: "sha256:usage",
      accounting: { schema: 1 as const, basis: "metered_list_price" as const, provisionalMicros: 25_000 },
    };
    // Reservation missing accounting marker
    expect(() =>
      validateAccountedOperation(op, {
        status: "settled",
        actualMicros: null,
        settlementEvidence: "sha256:usage",
      }),
    ).toThrow("schema-1 operation requires valid reservation accounting");

    // Reservation with null accounting
    expect(() =>
      validateAccountedOperation(op, {
        status: "settled",
        actualMicros: null,
        settlementEvidence: "sha256:usage",
        accounting: null as unknown as OperationAccounting,
      }),
    ).toThrow("schema-1 operation requires valid reservation accounting");

    // Reservation with mismatched basis
    expect(() =>
      validateAccountedOperation(op, {
        status: "settled",
        actualMicros: null,
        settlementEvidence: "sha256:usage",
        accounting: { schema: 1, basis: "pending" },
      }),
    ).toThrow("reservation accounting does not mirror metered_list_price");

    // Legacy operation rejects schema-1 reservation
    expect(() =>
      validateAccountedOperation(
        { state: "settled", actualMicros: 25_000, costEvidenceDigest: "sha256:leg" },
        {
          status: "settled",
          actualMicros: 25_000,
          settlementEvidence: "sha256:leg",
          accounting: { schema: 1, basis: "provider_billed", priorMetered: null },
        },
      ),
    ).toThrow("legacy operation cannot have schema-1 reservation accounting");
  });

  describe("transition matrix (computeAccountingTransition)", () => {
    test("Pending -> Metered: releases reservation, sets actualMicros null", () => {
      const pending: OperationAccounting = { schema: 1, basis: "pending" };
      const obs: VerifiedAccountingObservation = {
        basis: "metered_list_price",
        micros: 30_000,
        evidenceDigest: "sha256:evidence-1",
      };
      const res = computeAccountingTransition(pending, "reserved", null, null, obs, 50_000);

      expect(res.isNoop).toBe(false);
      expect(res.nextState).toBe("settled");
      expect(res.nextActualMicros).toBeNull();
      expect(res.nextEvidenceDigest).toBe("sha256:evidence-1");
      expect(res.nextAccounting).toEqual({
        schema: 1,
        basis: "metered_list_price",
        provisionalMicros: 30_000,
      });
      expect(res.deltaUsed).toBe(30_000);
      expect(res.releaseReservation).toBe(true);
      expect(res.breach).toBe(false);
    });

    test("Pending -> Metered: breaches when micros > maximumMicros", () => {
      const pending: OperationAccounting = { schema: 1, basis: "pending" };
      const obs: VerifiedAccountingObservation = {
        basis: "metered_list_price",
        micros: 60_000,
        evidenceDigest: "sha256:over",
      };
      const res = computeAccountingTransition(pending, "reserved", null, null, obs, 50_000);
      expect(res.breach).toBe(true);
    });

    test("Pending -> Billed: releases reservation and sets actualMicros", () => {
      const pending: OperationAccounting = { schema: 1, basis: "pending" };
      const obs: VerifiedAccountingObservation = {
        basis: "provider_billed",
        micros: 45_000,
        evidenceDigest: "sha256:bill-1",
      };
      const res = computeAccountingTransition(pending, "result_ready", null, null, obs, 50_000);

      expect(res.isNoop).toBe(false);
      expect(res.nextState).toBe("settled");
      expect(res.nextActualMicros).toBe(45_000);
      expect(res.nextAccounting).toEqual({
        schema: 1,
        basis: "provider_billed",
        priorMetered: null,
      });
      expect(res.deltaUsed).toBe(45_000);
      expect(res.releaseReservation).toBe(true);
    });

    test("Pending -> Non-submission: zero cost", () => {
      const pending: OperationAccounting = { schema: 1, basis: "pending" };
      const obs: VerifiedAccountingObservation = {
        basis: "proven_not_submitted",
        micros: 0,
        evidenceDigest: "sha256:non-sub",
      };
      const res = computeAccountingTransition(pending, "dispatching", null, null, obs, 50_000);
      expect(res.nextState).toBe("not_submitted");
      expect(res.nextActualMicros).toBe(0);
      expect(res.deltaUsed).toBe(0);
      expect(res.releaseReservation).toBe(true);

      // Non-zero non-submission rejected
      expect(() =>
        computeAccountingTransition(pending, "dispatching", null, null, { ...obs, micros: 1 }, 50_000),
      ).toThrow("non-submission must have zero cost");
    });

    test("Metered -> Identical metered: isNoop true", () => {
      const metered: OperationAccounting = { schema: 1, basis: "metered_list_price", provisionalMicros: 30_000 };
      const obs: VerifiedAccountingObservation = {
        basis: "metered_list_price",
        micros: 30_000,
        evidenceDigest: "sha256:evidence-1",
      };
      const res = computeAccountingTransition(metered, "settled", null, "sha256:evidence-1", obs, 50_000);
      expect(res.isNoop).toBe(true);
    });

    test("Metered -> Conflicting metered: throws StateConflict", () => {
      const metered: OperationAccounting = { schema: 1, basis: "metered_list_price", provisionalMicros: 30_000 };
      const obsDiffMicros: VerifiedAccountingObservation = {
        basis: "metered_list_price",
        micros: 35_000,
        evidenceDigest: "sha256:evidence-1",
      };
      expect(() =>
        computeAccountingTransition(metered, "settled", null, "sha256:evidence-1", obsDiffMicros, 50_000),
      ).toThrow("metered accounting conflict");

      const obsDiffDigest: VerifiedAccountingObservation = {
        basis: "metered_list_price",
        micros: 30_000,
        evidenceDigest: "sha256:evidence-2",
      };
      expect(() =>
        computeAccountingTransition(metered, "settled", null, "sha256:evidence-1", obsDiffDigest, 50_000),
      ).toThrow("metered accounting conflict");
    });

    test("Metered -> Billed: delta B - M, does not release reservation again, preserves priorMetered", () => {
      const metered: OperationAccounting = { schema: 1, basis: "metered_list_price", provisionalMicros: 30_000 };
      const obs: VerifiedAccountingObservation = {
        basis: "provider_billed",
        micros: 38_000,
        evidenceDigest: "sha256:bill-1",
      };
      const res = computeAccountingTransition(metered, "settled", null, "sha256:evidence-1", obs, 50_000);

      expect(res.isNoop).toBe(false);
      expect(res.nextState).toBe("settled");
      expect(res.nextActualMicros).toBe(38_000);
      expect(res.nextEvidenceDigest).toBe("sha256:bill-1");
      expect(res.nextAccounting).toEqual({
        schema: 1,
        basis: "provider_billed",
        priorMetered: { micros: 30_000, evidenceDigest: "sha256:evidence-1" },
      });
      expect(res.deltaUsed).toBe(8_000); // 38_000 - 30_000
      expect(res.releaseReservation).toBe(false);
      expect(res.breach).toBe(false);
    });

    test("Metered -> Downgrade: rejected", () => {
      const metered: OperationAccounting = { schema: 1, basis: "metered_list_price", provisionalMicros: 30_000 };
      expect(() =>
        computeAccountingTransition(metered, "settled", null, "sha256:ev", {
          basis: "proven_not_submitted",
          micros: 0,
          evidenceDigest: "sha256:non-sub",
        }, 50_000),
      ).toThrow("cannot downgrade accounted operation to non-submission");
    });

    test("Billed -> Identical billed: isNoop true", () => {
      const billed: OperationAccounting = {
        schema: 1,
        basis: "provider_billed",
        priorMetered: { micros: 30_000, evidenceDigest: "sha256:ev" },
      };
      const obs: VerifiedAccountingObservation = {
        basis: "provider_billed",
        micros: 38_000,
        evidenceDigest: "sha256:bill",
      };
      const res = computeAccountingTransition(billed, "settled", 38_000, "sha256:bill", obs, 50_000);
      expect(res.isNoop).toBe(true);
    });

    test("Billed -> Different bill: conflict", () => {
      const billed: OperationAccounting = {
        schema: 1,
        basis: "provider_billed",
        priorMetered: null,
      };
      const obsDiff: VerifiedAccountingObservation = {
        basis: "provider_billed",
        micros: 40_000,
        evidenceDigest: "sha256:bill-2",
      };
      expect(() =>
        computeAccountingTransition(billed, "settled", 38_000, "sha256:bill", obsDiff, 50_000),
      ).toThrow("billed accounting conflict");
    });

    test("Billed -> Metered matching priorMetered: isNoop true", () => {
      const billed: OperationAccounting = {
        schema: 1,
        basis: "provider_billed",
        priorMetered: { micros: 30_000, evidenceDigest: "sha256:ev" },
      };
      const obsMatchingPrior: VerifiedAccountingObservation = {
        basis: "metered_list_price",
        micros: 30_000,
        evidenceDigest: "sha256:ev",
      };
      const res = computeAccountingTransition(billed, "settled", 38_000, "sha256:bill", obsMatchingPrior, 50_000);
      expect(res.isNoop).toBe(true);
    });

    test("Billed -> Other metered observation: conflict", () => {
      const billed: OperationAccounting = {
        schema: 1,
        basis: "provider_billed",
        priorMetered: { micros: 30_000, evidenceDigest: "sha256:ev" },
      };
      const obsOther: VerifiedAccountingObservation = {
        basis: "metered_list_price",
        micros: 31_000,
        evidenceDigest: "sha256:ev",
      };
      expect(() =>
        computeAccountingTransition(billed, "settled", 38_000, "sha256:bill", obsOther, 50_000),
      ).toThrow("metered observation conflict against billed operation");
    });

    test("Legacy unclassified record: throws accounting_legacy_unclassified", () => {
      const obs: VerifiedAccountingObservation = {
        basis: "metered_list_price",
        micros: 30_000,
        evidenceDigest: "sha256:ev",
      };
      expect(() =>
        computeAccountingTransition(undefined, "settled", 30_000, "sha256:leg", obs, 50_000),
      ).toThrow("accounting_legacy_unclassified");
    });
  });

  describe("sticky breach and budget arithmetic (applyAccountingBudgetChange)", () => {
    test("applies deltaUsed and deltaReserved accurately", () => {
      const budget: Budget = {
        limitMicros: 100_000,
        reservedMicros: 50_000,
        spentMicros: 10_000,
        breached: false,
        revision: 1,
      };

      // Release reservation (-50_000) and debit 30_000
      const updated = applyAccountingBudgetChange(budget, 30_000, -50_000, 30_000, 50_000);
      expect(updated.spentMicros).toBe(40_000);
      expect(updated.reservedMicros).toBe(0);
      expect(updated.breached).toBe(false);
      expect(updated.revision).toBe(2);
    });

    test("sticky breach: existing breach remains true even with downward adjustment", () => {
      const breachedBudget: Budget = {
        limitMicros: 100_000,
        reservedMicros: 0,
        spentMicros: 60_000,
        breached: true,
        revision: 2,
      };

      // Downward adjustment: deltaUsed = -20_000, deltaReserved = 0
      const updated = applyAccountingBudgetChange(breachedBudget, -20_000, 0, 40_000, 50_000);
      expect(updated.spentMicros).toBe(40_000);
      // Breach remains sticky true!
      expect(updated.breached).toBe(true);
      expect(updated.revision).toBe(3);
    });

    test("refuses downward adjustment if spent does not cover debit", () => {
      const budget: Budget = {
        limitMicros: 100_000,
        reservedMicros: 0,
        spentMicros: 10_000,
        breached: false,
        revision: 1,
      };
      expect(() =>
        applyAccountingBudgetChange(budget, -20_000, 0, 10_000, 50_000),
      ).toThrow("budget used does not cover provisional debit");
    });

    test("sets breach when observation exceeds original ceiling or limit", () => {
      const budget: Budget = {
        limitMicros: 100_000,
        reservedMicros: 50_000,
        spentMicros: 10_000,
        breached: false,
        revision: 1,
      };

      // Exceeds original ceiling (55_000 > 50_000)
      const overCeiling = applyAccountingBudgetChange(budget, 55_000, -50_000, 55_000, 50_000);
      expect(overCeiling.breached).toBe(true);

      // Exceeds limit
      const overLimit = applyAccountingBudgetChange(budget, 95_000, -50_000, 45_000, 50_000);
      expect(overLimit.breached).toBe(true);
    });
    test("late billing requires existing spentMicros to cover the full provisional M before any delta", () => {
      const budget: Budget = {
        limitMicros: 100_000,
        reservedMicros: 0,
        spentMicros: 50, // Only 50 available in spentMicros
        breached: false,
        revision: 1,
      };

      // M = 100, B = 80 (delta = -20). 50 covers |delta|, but NOT M (100)!
      expect(() =>
        applyAccountingBudgetChange(budget, -20, 0, 80, 100, 100),
      ).toThrow("budget used does not cover provisional debit");

      // M = 100, B = 120 (delta = +20). Upward adjustment still requires spent >= M!
      expect(() =>
        applyAccountingBudgetChange(budget, 20, 0, 120, 100, 100),
      ).toThrow("budget used does not cover provisional debit");

      // When spent >= M, both upward and downward pass
      const sufficientBudget: Budget = { ...budget, spentMicros: 100 };
      const downward = applyAccountingBudgetChange(sufficientBudget, -20, 0, 80, 100, 100);
      expect(downward.spentMicros).toBe(80);

      const upward = applyAccountingBudgetChange(sufficientBudget, 20, 0, 120, 100, 100);
      expect(upward.spentMicros).toBe(120);
    });

    test("budget revision and used+reserved safe-integer overflow fail prewrites", () => {
      const budgetMaxRev: Budget = {
        limitMicros: 100_000,
        reservedMicros: 0,
        spentMicros: 10_000,
        breached: false,
        revision: Number.MAX_SAFE_INTEGER,
      };
      expect(() =>
        applyAccountingBudgetChange(budgetMaxRev, 10_000, 0, 20_000, 50_000),
      ).toThrow("budget revision overflow");

      const budgetNearMaxAmount: Budget = {
        limitMicros: Number.MAX_SAFE_INTEGER,
        reservedMicros: Number.MAX_SAFE_INTEGER - 10,
        spentMicros: 5,
        breached: false,
        revision: 1,
      };
      // Adding 10 makes used+reserved exceed MAX_SAFE_INTEGER
      expect(() =>
        applyAccountingBudgetChange(budgetNearMaxAmount, 10, 0, 15, 50_000),
      ).toThrow("budget amount overflow");
    });
  });
});
