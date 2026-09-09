import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { CostReservation, ShotId } from "./domain.ts";
import type { OmniDatabase } from "./db.ts";

export interface ReserveRequest {
  readonly productionId: string;
  readonly kind: CostReservation["kind"];
  readonly maxCents: number | null;
  readonly shotId?: ShotId | string | null | undefined;
}

export type ReserveResult =
  | {
      readonly ok: true;
      readonly reservationId: string;
      readonly reservedCents: number;
    }
  | {
      readonly ok: false;
      readonly reason: "unbounded_cost" | "cap_exceeded" | "max_operations_exceeded" | "production_not_found";
      readonly message: string;
      readonly details?: {
        readonly settledCents: number;
        readonly outstandingCents: number;
        readonly proposedCents: number;
        readonly capCents: number;
      } | undefined;
    };

export interface OperationAdmissionRequest {
  readonly productionId: string;
  readonly kind: CostReservation["kind"];
  readonly maxCents: number | null;
  readonly shotId?: ShotId | string | null | undefined;
}

export interface AdmissionResult {
  readonly admitted: boolean;
  readonly reason?: string | undefined;
}

/**
 * Spend ledger managing cost reservations and hard spend ceilings.
 * Enforces atomic admission: settled + outstanding + proposed <= capCents.
 */
export class SpendLedger {
  readonly db: Database;

  constructor(omniDbOrDatabase: OmniDatabase | Database) {
    if ("db" in omniDbOrDatabase) {
      this.db = omniDbOrDatabase.db;
    } else {
      this.db = omniDbOrDatabase;
    }
  }

  /**
   * Evaluates if an operation can be admitted under spend cap and maxOperations ceiling.
   */
  admits(op: OperationAdmissionRequest): AdmissionResult {
    // Unbounded cost operations are prohibited under a hard cap
    if (op.maxCents === null || op.maxCents === undefined || typeof op.maxCents !== "number" || isNaN(op.maxCents) || op.maxCents < 0) {
      return {
        admitted: false,
        reason: "unbounded_cost: provider will not bound maximum cost",
      };
    }

    const prodStmt = this.db.prepare("SELECT spend_cap_cents, max_operations FROM production WHERE id = ?");
    const prod = prodStmt.get(op.productionId) as { spend_cap_cents: number; max_operations: number } | null;
    if (!prod) {
      return {
        admitted: false,
        reason: "production_not_found",
      };
    }

    // Check operation count
    const opCountStmt = this.db.prepare(`
      SELECT COUNT(*) as count FROM cost_reservation
      WHERE production_id = ? AND state != 'cancelled'
    `);
    const opCountRow = opCountStmt.get(op.productionId) as { count: number } | null;
    const currentOps = opCountRow?.count ?? 0;
    if (currentOps >= prod.max_operations) {
      return {
        admitted: false,
        reason: `max_operations_exceeded: ${currentOps} >= ${prod.max_operations}`,
      };
    }

    // Check spend cap: settled + outstanding + proposed <= capCents
    const settledStmt = this.db.prepare(`
      SELECT COALESCE(SUM(settled_cents), 0) as settled FROM cost_reservation
      WHERE production_id = ? AND state = 'settled'
    `);
    const settledRow = settledStmt.get(op.productionId) as { settled: number } | null;
    const settledCents = settledRow?.settled ?? 0;

    const outstandingStmt = this.db.prepare(`
      SELECT COALESCE(SUM(max_cents), 0) as outstanding FROM cost_reservation
      WHERE production_id = ? AND state IN ('reserved', 'unknown')
    `);
    const outstandingRow = outstandingStmt.get(op.productionId) as { outstanding: number } | null;
    const outstandingCents = outstandingRow?.outstanding ?? 0;

    if (settledCents + outstandingCents + op.maxCents > prod.spend_cap_cents) {
      return {
        admitted: false,
        reason: `cap_exceeded: ${settledCents} settled + ${outstandingCents} outstanding + ${op.maxCents} proposed > ${prod.spend_cap_cents} cap`,
      };
    }

    return { admitted: true };
  }

  /**
   * Atomically reserves cost inside a database transaction.
   * Refuses if maxCents is null or if settled + outstanding + proposed > capCents.
   */
  reserve(req: ReserveRequest): ReserveResult {
    // Operations with maxCents === null cannot be admitted under a hard cap
    if (req.maxCents === null || req.maxCents === undefined || typeof req.maxCents !== "number" || isNaN(req.maxCents) || req.maxCents < 0) {
      return {
        ok: false,
        reason: "unbounded_cost",
        message: "Operation cost cannot be bounded in advance (maxCents is null or invalid)",
      };
    }

    const tx = this.db.transaction(() => {
      const prodStmt = this.db.prepare("SELECT spend_cap_cents, max_operations FROM production WHERE id = ?");
      const prod = prodStmt.get(req.productionId) as { spend_cap_cents: number; max_operations: number } | null;
      if (!prod) {
        return {
          ok: false as const,
          reason: "production_not_found" as const,
          message: `Production ${req.productionId} not found`,
        };
      }

      // Check max operations
      const opCountStmt = this.db.prepare(`
        SELECT COUNT(*) as count FROM cost_reservation
        WHERE production_id = ? AND state != 'cancelled'
      `);
      const opCountRow = opCountStmt.get(req.productionId) as { count: number } | null;
      const currentOps = opCountRow?.count ?? 0;
      if (currentOps >= prod.max_operations) {
        return {
          ok: false as const,
          reason: "max_operations_exceeded" as const,
          message: `Maximum operations ceiling reached (${currentOps} >= ${prod.max_operations})`,
        };
      }

      // Compute settled
      const settledStmt = this.db.prepare(`
        SELECT COALESCE(SUM(settled_cents), 0) as settled FROM cost_reservation
        WHERE production_id = ? AND state = 'settled'
      `);
      const settledRow = settledStmt.get(req.productionId) as { settled: number } | null;
      const settledCents = settledRow?.settled ?? 0;

      // Compute outstanding
      const outstandingStmt = this.db.prepare(`
        SELECT COALESCE(SUM(max_cents), 0) as outstanding FROM cost_reservation
        WHERE production_id = ? AND state IN ('reserved', 'unknown')
      `);
      const outstandingRow = outstandingStmt.get(req.productionId) as { outstanding: number } | null;
      const outstandingCents = outstandingRow?.outstanding ?? 0;

      const proposedCents = req.maxCents;
      if (settledCents + outstandingCents + proposedCents > prod.spend_cap_cents) {
        return {
          ok: false as const,
          reason: "cap_exceeded" as const,
          message: `Spend cap exceeded: settled (${settledCents}) + outstanding (${outstandingCents}) + proposed (${proposedCents}) = ${settledCents + outstandingCents + proposedCents} > cap (${prod.spend_cap_cents})`,
          details: {
            settledCents,
            outstandingCents,
            proposedCents,
            capCents: prod.spend_cap_cents,
          },
        };
      }

      const reservationId = randomUUID();
      const insertStmt = this.db.prepare(`
        INSERT INTO cost_reservation (id, production_id, shot_id, kind, max_cents, settled_cents, state, created_at)
        VALUES (?, ?, ?, ?, ?, NULL, 'reserved', ?)
      `);
      insertStmt.run(
        reservationId,
        req.productionId,
        req.shotId ?? null,
        req.kind,
        proposedCents,
        new Date().toISOString()
      );

      return {
        ok: true as const,
        reservationId,
        reservedCents: proposedCents,
      };
    });

    return tx();
  }

  /**
   * Settles an open reservation with actual cents incurred.
   */
  settle(id: string, actualCents: number): void {
    const stmt = this.db.prepare(`
      UPDATE cost_reservation
      SET state = 'settled',
          settled_cents = ?
      WHERE id = ?
    `);
    stmt.run(actualCents, id);
  }

  /**
   * Cancels an open reservation, freeing up reserved spend.
   */
  cancel(id: string): void {
    const stmt = this.db.prepare(`
      UPDATE cost_reservation
      SET state = 'cancelled'
      WHERE id = ?
    `);
    stmt.run(id);
  }

  /**
   * Marks a reservation state as unknown (e.g. after a crash where provider status is in doubt).
   * Holds max_cents as outstanding until reconciled.
   */
  markUnknown(id: string): void {
    const stmt = this.db.prepare(`
      UPDATE cost_reservation
      SET state = 'unknown'
      WHERE id = ?
    `);
    stmt.run(id);
  }
}
