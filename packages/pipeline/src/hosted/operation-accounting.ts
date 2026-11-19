import { StateConflict } from "./production-state.ts";
import type { Budget } from "./budget-state.ts";

export type OperationAccounting =
 | {
  schema: 1;
  basis: "pending";
 }
 | {
  schema: 1;
  basis: "metered_list_price";
  provisionalMicros: number;
 }
 | {
  schema: 1;
  basis: "provider_billed" | "operator_invoice";
  priorMetered: {
   micros: number;
   evidenceDigest: string;
  } | null;
 }
 | {
  schema: 1;
  basis: "proven_not_submitted";
 }
 | {
  schema: 1;
  basis: "owner_write_off";
 }
 | {
  schema: 1;
  basis: "owner_unverified";
 };

export interface VerifiedAccountingObservation {
 basis:
 | "metered_list_price"
 | "provider_billed"
 | "operator_invoice"
 | "proven_not_submitted"
 | "owner_unverified"
 | "owner_write_off";
 micros: number;
 evidenceDigest: string;
}

export function isOperationAccounting(value: unknown): value is OperationAccounting {
 if (typeof value !== "object" || value === null) return false;
 const candidate = value as Record<string, unknown>;
 if (candidate.schema !== 1) return false;
 switch (candidate.basis) {
  case "pending":
   return true;
  case "metered_list_price":
   return Number.isSafeInteger(candidate.provisionalMicros) && (candidate.provisionalMicros as number) >= 0;
  case "provider_billed":
  case "operator_invoice": {
   if (candidate.priorMetered === null) return true;
   if (typeof candidate.priorMetered !== "object" || candidate.priorMetered === null) return false;
   const prior = candidate.priorMetered as Record<string, unknown>;
   return (
    Number.isSafeInteger(prior.micros) &&
    (prior.micros as number) >= 0 &&
    typeof prior.evidenceDigest === "string" &&
    prior.evidenceDigest.trim().length > 0
   );
  }
  case "proven_not_submitted":
  case "owner_write_off":
  case "owner_unverified":
   return true;
  default:
   return false;
 }
}

export function validateOperationAccounting(accounting: unknown): asserts accounting is OperationAccounting {
 if (!isOperationAccounting(accounting)) {
  throw new StateConflict("invalid operation accounting: schema or shape mismatch");
 }
}

export interface AccountedOperationLike {
 state: string;
 /** Reserved maximum. Checked only for an owner write-off or an owner unverified write-off, which must settle at exactly this amount. */
 maximumMicros?: number;
 actualMicros: number | null;
 costEvidenceDigest: string | null;
 accounting?: OperationAccounting;
}

export interface AccountedReservationLike {
 status: string;
 actualMicros: number | null;
 settlementEvidence: string | null;
 accounting?: OperationAccounting;
}

/**
 * Shared basis-aware validator for accounted operations and reservations.
 * Checks complete invariants: schema, evidence, amounts, reservation mirror, and state.
 */
export function validateAccountedOperation(
 operation: AccountedOperationLike,
 reservation?: AccountedReservationLike | null,
): void {
 if (!operation || typeof operation !== "object") {
  throw new StateConflict("invalid operation");
 }

 if (reservation === null) {
  throw new StateConflict("missing reservation document for accounted operation");
 }
 if (operation.accounting === undefined) {
  // Legacy unclassified record
  if (reservation && reservation.accounting !== undefined) {
   throw new StateConflict("legacy operation cannot have schema-1 reservation accounting");
  }
  if (operation.state === "settled") {
   if (
    operation.actualMicros === null ||
    !Number.isSafeInteger(operation.actualMicros) ||
    operation.actualMicros < 0 ||
    typeof operation.costEvidenceDigest !== "string" ||
    operation.costEvidenceDigest.trim().length === 0
   ) {
    throw new StateConflict("legacy settled operation missing valid actualMicros or costEvidenceDigest");
   }
  } else if (operation.state === "not_submitted") {
   if (
    operation.actualMicros !== 0 ||
    typeof operation.costEvidenceDigest !== "string" ||
    operation.costEvidenceDigest.trim().length === 0
   ) {
    throw new StateConflict("legacy not_submitted operation invalid actualMicros or costEvidenceDigest");
   }
  } else {
   if (operation.actualMicros !== null || operation.costEvidenceDigest !== null) {
    throw new StateConflict("legacy pending operation must have null actualMicros and costEvidenceDigest");
   }
  }

  if (reservation) {
   if (operation.state === "settled") {
    if (
     reservation.status !== "settled" ||
     reservation.actualMicros !== operation.actualMicros ||
     reservation.settlementEvidence !== operation.costEvidenceDigest
    ) {
     throw new StateConflict("legacy reservation does not mirror settled operation");
    }
   } else if (operation.state === "not_submitted") {
    if (
     reservation.status !== "settled" ||
     reservation.actualMicros !== 0 ||
     reservation.settlementEvidence !== operation.costEvidenceDigest
    ) {
     throw new StateConflict("legacy reservation does not mirror not_submitted operation");
    }
   } else {
    if (
     reservation.status !== "reserved" ||
     reservation.actualMicros !== null ||
     reservation.settlementEvidence !== null
    ) {
     throw new StateConflict("legacy reservation does not mirror pending operation");
    }
   }
  }
  return;
 }

 // Schema-1 accounting validation
 validateOperationAccounting(operation.accounting);
 const accounting = operation.accounting;

 if (reservation) {
  if (!reservation.accounting) {
   throw new StateConflict("schema-1 operation requires valid reservation accounting");
  }
  validateOperationAccounting(reservation.accounting);
 }

 switch (accounting.basis) {
  case "pending": {
   if (operation.state === "settled" || operation.state === "not_submitted") {
    throw new StateConflict("pending accounting cannot be in settled or not_submitted state");
   }
   if (operation.actualMicros !== null || operation.costEvidenceDigest !== null) {
    throw new StateConflict("pending accounting must have null actualMicros and costEvidenceDigest");
   }
   if (reservation) {
    if (
     reservation.status !== "reserved" ||
     reservation.actualMicros !== null ||
     reservation.settlementEvidence !== null
    ) {
     throw new StateConflict("reservation for pending operation must be reserved with null actuals");
    }
    if (reservation.accounting!.basis !== "pending") {
     throw new StateConflict("reservation accounting basis mismatch with operation");
    }
   }
   break;
  }

  case "metered_list_price": {
   if (operation.state !== "settled") {
    throw new StateConflict("metered_list_price accounting requires settled operation state");
   }
   if (operation.actualMicros !== null) {
    throw new StateConflict("metered_list_price accounting must have actualMicros: null");
   }
   if (typeof operation.costEvidenceDigest !== "string" || operation.costEvidenceDigest.trim().length === 0) {
    throw new StateConflict("metered_list_price accounting requires non-empty costEvidenceDigest");
   }
   if (reservation) {
    if (
     reservation.status !== "settled" ||
     reservation.actualMicros !== null ||
     reservation.settlementEvidence !== operation.costEvidenceDigest
    ) {
     throw new StateConflict("reservation does not mirror metered_list_price operation");
    }
    if (
     reservation.accounting!.basis !== "metered_list_price" ||
     reservation.accounting!.provisionalMicros !== accounting.provisionalMicros
    ) {
     throw new StateConflict("reservation accounting does not mirror metered_list_price");
    }
   }
   break;
  }

  case "provider_billed":
  case "operator_invoice": {
   if (operation.state !== "settled") {
    throw new StateConflict(`${accounting.basis} accounting requires settled operation state`);
   }
   if (
    operation.actualMicros === null ||
    !Number.isSafeInteger(operation.actualMicros) ||
    operation.actualMicros < 0
   ) {
    throw new StateConflict(`${accounting.basis} accounting requires non-negative safe integer actualMicros`);
   }
   if (typeof operation.costEvidenceDigest !== "string" || operation.costEvidenceDigest.trim().length === 0) {
    throw new StateConflict(`${accounting.basis} accounting requires non-empty costEvidenceDigest`);
   }
   if (reservation) {
    if (
     reservation.status !== "settled" ||
     reservation.actualMicros !== operation.actualMicros ||
     reservation.settlementEvidence !== operation.costEvidenceDigest
    ) {
     throw new StateConflict(`reservation does not mirror ${accounting.basis} operation`);
    }
    if (reservation.accounting!.basis !== accounting.basis) {
     throw new StateConflict(`reservation accounting basis does not match ${accounting.basis}`);
    }
    if (accounting.priorMetered === null) {
     if (reservation.accounting!.priorMetered !== null) {
      throw new StateConflict("reservation priorMetered does not match operation");
     }
    } else {
     if (
      !reservation.accounting!.priorMetered ||
      reservation.accounting!.priorMetered.micros !== accounting.priorMetered.micros ||
      reservation.accounting!.priorMetered.evidenceDigest !== accounting.priorMetered.evidenceDigest
     ) {
      throw new StateConflict("reservation priorMetered does not match operation");
     }
    }
   }
   break;
  }

  case "proven_not_submitted": {
   if (operation.state !== "not_submitted") {
    throw new StateConflict("proven_not_submitted accounting requires not_submitted operation state");
   }
   if (operation.actualMicros !== 0) {
    throw new StateConflict("proven_not_submitted accounting requires actualMicros: 0");
   }
   if (typeof operation.costEvidenceDigest !== "string" || operation.costEvidenceDigest.trim().length === 0) {
    throw new StateConflict("proven_not_submitted accounting requires non-empty costEvidenceDigest");
   }
   if (reservation) {
    if (
     reservation.status !== "settled" ||
     reservation.actualMicros !== 0 ||
     reservation.settlementEvidence !== operation.costEvidenceDigest
    ) {
     throw new StateConflict("reservation does not mirror proven_not_submitted operation");
    }
    if (reservation.accounting!.basis !== "proven_not_submitted") {
     throw new StateConflict("reservation accounting does not mirror proven_not_submitted");
    }
   }
   break;
  }

  case "owner_unverified":
  case "owner_write_off": {
   if (operation.state !== "settled") {
    throw new StateConflict(`${accounting.basis} accounting requires settled operation state`);
   }
   if (operation.actualMicros === null || !Number.isSafeInteger(operation.actualMicros) || operation.actualMicros < 1) {
    throw new StateConflict(`${accounting.basis} accounting requires a positive safe integer actualMicros`);
   }
   if (operation.maximumMicros !== undefined && operation.actualMicros !== operation.maximumMicros) {
    throw new StateConflict(`${accounting.basis} accounting requires actualMicros equal to the reserved maximum`);
   }
   if (typeof operation.costEvidenceDigest !== "string" || operation.costEvidenceDigest.trim().length === 0) {
    throw new StateConflict(`${accounting.basis} accounting requires non-empty costEvidenceDigest`);
   }
   if (reservation) {
    if (
     reservation.status !== "settled" ||
     reservation.actualMicros !== operation.actualMicros ||
     reservation.settlementEvidence !== operation.costEvidenceDigest
    ) {
     throw new StateConflict(`reservation does not mirror ${accounting.basis} operation`);
    }
    if (reservation.accounting!.basis !== accounting.basis) {
     throw new StateConflict(`reservation accounting does not mirror ${accounting.basis}`);
    }
   }
   break;
  }
 }
}

export interface AccountingTransitionResult {
 isNoop: boolean;
 nextAccounting: OperationAccounting;
 nextActualMicros: number | null;
 nextEvidenceDigest: string;
 nextState: "settled" | "not_submitted";
 deltaUsed: number;
 releaseReservation: boolean;
 breach: boolean;
 provisionalDebitToCover: number | null;
}

/**
 * Computes the atomic transition for an operation and reservation given an incoming observation.
 * Strict conformance to transition matrix.
 */
export function computeAccountingTransition(
 existingAccounting: OperationAccounting | undefined,
 _existingState: string,
 existingActualMicros: number | null,
 existingEvidenceDigest: string | null,
 observation: VerifiedAccountingObservation,
 maximumMicros: number,
): AccountingTransitionResult {
 if (existingAccounting === undefined) {
  throw new StateConflict("accounting_legacy_unclassified");
 }
 validateOperationAccounting(existingAccounting);

 if (
  !observation ||
  typeof observation.evidenceDigest !== "string" ||
  observation.evidenceDigest.trim().length === 0 ||
  !Number.isSafeInteger(observation.micros) ||
  observation.micros < 0
 ) {
  throw new StateConflict("invalid accounting observation");
 }

 switch (existingAccounting.basis) {
  case "pending": {
   if (observation.basis === "metered_list_price") {
    return {
     isNoop: false,
     nextAccounting: {
      schema: 1,
      basis: "metered_list_price",
      provisionalMicros: observation.micros,
     },
     nextActualMicros: null,
     nextEvidenceDigest: observation.evidenceDigest,
     nextState: "settled",
     deltaUsed: observation.micros,
     releaseReservation: true,
     breach: observation.micros > maximumMicros,
     provisionalDebitToCover: null,
    };
   }
   if (observation.basis === "provider_billed" || observation.basis === "operator_invoice") {
    return {
     isNoop: false,
     nextAccounting: {
      schema: 1,
      basis: observation.basis,
      priorMetered: null,
     },
     nextActualMicros: observation.micros,
     nextEvidenceDigest: observation.evidenceDigest,
     nextState: "settled",
     deltaUsed: observation.micros,
     releaseReservation: true,
     breach: observation.micros > maximumMicros,
     provisionalDebitToCover: null,
    };
   }
   if (observation.basis === "proven_not_submitted") {
    if (observation.micros !== 0) {
     throw new StateConflict("non-submission must have zero cost");
    }
    return {
     isNoop: false,
     nextAccounting: {
      schema: 1,
      basis: "proven_not_submitted",
     },
     nextActualMicros: 0,
     nextEvidenceDigest: observation.evidenceDigest,
     nextState: "not_submitted",
     deltaUsed: 0,
     releaseReservation: true,
     breach: false,
     provisionalDebitToCover: null,
    };
   }
   if (observation.basis === "owner_write_off" || observation.basis === "owner_unverified") {
    if (observation.micros !== maximumMicros) {
     throw new StateConflict(observation.basis === "owner_write_off" ? "owner write-off must settle at the reserved maximum" : "owner unverified write-off must settle at the reserved maximum");
    }
    return {
     isNoop: false,
     nextAccounting: {
      schema: 1,
      basis: observation.basis,
     },
     nextActualMicros: maximumMicros,
     nextEvidenceDigest: observation.evidenceDigest,
     nextState: "settled",
     deltaUsed: maximumMicros,
     releaseReservation: true,
     breach: false,
     provisionalDebitToCover: null,
    };
   }
   throw new StateConflict("invalid accounting transition from pending");
  }

  case "metered_list_price": {
   if (observation.basis === "metered_list_price") {
    if (
     observation.micros === existingAccounting.provisionalMicros &&
     observation.evidenceDigest === existingEvidenceDigest
    ) {
     return {
      isNoop: true,
      nextAccounting: existingAccounting,
      nextActualMicros: null,
      nextEvidenceDigest: existingEvidenceDigest!,
      nextState: "settled",
      deltaUsed: 0,
      releaseReservation: false,
      breach: false,
      provisionalDebitToCover: null,
     };
    }
    throw new StateConflict("metered accounting conflict");
   }
   if (observation.basis === "provider_billed" || observation.basis === "operator_invoice") {
    const priorM = existingAccounting.provisionalMicros;
    const billedB = observation.micros;
    return {
     isNoop: false,
     nextAccounting: {
      schema: 1,
      basis: observation.basis,
      priorMetered: {
       micros: priorM,
       evidenceDigest: existingEvidenceDigest!,
      },
     },
     nextActualMicros: billedB,
     nextEvidenceDigest: observation.evidenceDigest,
     nextState: "settled",
     deltaUsed: billedB - priorM,
     releaseReservation: false,
     breach: billedB > maximumMicros,
     provisionalDebitToCover: priorM,
    };
   }
   if (observation.basis === "proven_not_submitted") {
    throw new StateConflict("cannot downgrade accounted operation to non-submission");
   }
   throw new StateConflict("invalid accounting transition from metered_list_price");
  }

  case "provider_billed":
  case "operator_invoice": {
   if (
    observation.basis === existingAccounting.basis &&
    observation.micros === existingActualMicros &&
    observation.evidenceDigest === existingEvidenceDigest
   ) {
    return {
     isNoop: true,
     nextAccounting: existingAccounting,
     nextActualMicros: existingActualMicros,
     nextEvidenceDigest: existingEvidenceDigest!,
     nextState: "settled",
     deltaUsed: 0,
     releaseReservation: false,
     breach: false,
     provisionalDebitToCover: null,
    };
   }
   if (observation.basis === "provider_billed" || observation.basis === "operator_invoice") {
    throw new StateConflict("billed accounting conflict");
   }
   if (observation.basis === "metered_list_price") {
    if (
     existingAccounting.priorMetered !== null &&
     observation.micros === existingAccounting.priorMetered.micros &&
     observation.evidenceDigest === existingAccounting.priorMetered.evidenceDigest
    ) {
     return {
      isNoop: true,
      nextAccounting: existingAccounting,
      nextActualMicros: existingActualMicros,
      nextEvidenceDigest: existingEvidenceDigest!,
      nextState: "settled",
      deltaUsed: 0,
      releaseReservation: false,
      breach: false,
      provisionalDebitToCover: null,
     };
    }
    throw new StateConflict("metered observation conflict against billed operation");
   }
   if (observation.basis === "proven_not_submitted") {
    throw new StateConflict("cannot downgrade billed operation to non-submission");
   }
   throw new StateConflict("invalid accounting transition from billed");
  }

  case "proven_not_submitted": {
   if (
    observation.basis === "proven_not_submitted" &&
    observation.micros === 0 &&
    observation.evidenceDigest === existingEvidenceDigest
   ) {
    return {
     isNoop: true,
     nextAccounting: existingAccounting,
     nextActualMicros: 0,
     nextEvidenceDigest: existingEvidenceDigest!,
     nextState: "not_submitted",
     deltaUsed: 0,
     releaseReservation: false,
     breach: false,
     provisionalDebitToCover: null,
    };
   }
   throw new StateConflict("non-submission accounting conflict");
  }

  case "owner_unverified":
  case "owner_write_off": {
   if (
    observation.basis === existingAccounting.basis &&
    observation.micros === existingActualMicros &&
    observation.evidenceDigest === existingEvidenceDigest
   ) {
    return {
     isNoop: true,
     nextAccounting: existingAccounting,
     nextActualMicros: existingActualMicros,
     nextEvidenceDigest: existingEvidenceDigest!,
     nextState: "settled",
     deltaUsed: 0,
     releaseReservation: false,
     breach: false,
     provisionalDebitToCover: null,
    };
   }
   throw new StateConflict(existingAccounting.basis === "owner_write_off" ? "owner write-off accounting conflict" : "owner unverified write-off accounting conflict");
  }
 }
}

/**
 * Applies deltaUsed and deltaReserved to a Budget with sticky breach semantics.
 */
export function applyAccountingBudgetChange(
 budget: Budget,
 deltaUsed: number,
 deltaReserved: number,
 observationMicros: number,
 originalMaximumMicros: number,
 requiredCoverMicros: number | null = null,
): Budget {
 if (requiredCoverMicros !== null && requiredCoverMicros > 0) {
  if (budget.spentMicros < requiredCoverMicros) {
   throw new StateConflict("budget used does not cover provisional debit");
  }
 }
 if (deltaUsed < 0 && budget.spentMicros < Math.abs(deltaUsed)) {
  throw new StateConflict("budget used does not cover provisional debit");
 }
 const newUsed = budget.spentMicros + deltaUsed;
 if (!Number.isSafeInteger(newUsed) || newUsed < 0) {
  throw new StateConflict("budget amount overflow");
 }
 const newReserved = budget.reservedMicros + deltaReserved;
 if (!Number.isSafeInteger(newReserved) || newReserved < 0) {
  throw new StateConflict("budget amount overflow");
 }
 if (!Number.isSafeInteger(newUsed + newReserved)) {
  throw new StateConflict("budget amount overflow");
 }

 const existingRevision = budget.revision ?? 0;
 if (!Number.isSafeInteger(existingRevision) || existingRevision < 0) {
  throw new StateConflict("budget revision overflow");
 }
 const nextRevision = existingRevision + 1;
 if (!Number.isSafeInteger(nextRevision) || nextRevision < 0) {
  throw new StateConflict("budget revision overflow");
 }

 const breach = observationMicros > originalMaximumMicros;
 const newBreached =
  budget.breached ||
  breach ||
  newUsed + newReserved > budget.limitMicros;

 return {
  ...budget,
  spentMicros: newUsed,
  reservedMicros: newReserved,
  breached: newBreached,
  revision: nextRevision,
 };
}
