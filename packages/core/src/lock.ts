import { randomUUID } from "node:crypto";
import type { OmniDatabase } from "./db.ts";

/**
 * Run lock.
 *
 * Held for the WHOLE pipeline: plan, generate, gate, repair, assemble. Not just
 * the assembly step.
 *
 * A lock around only assembly is useless here, and the reason is worth stating
 * because it is not obvious. Workers collide long before assembly: two runs on
 * the same production both read a shot in `rejected`, both issue
 * `repair_requested`, and the retry budget is spent twice as fast as the policy
 * says. Both submit paid generations for the same shot. By the time either
 * reaches assembly the money is gone and the lineage is wrong. Serialising the
 * last stage protects the output file and nothing that costs anything.
 */

const DEFAULT_STALE_MS = 90_000;

export interface LockHandle {
  readonly productionId: string;
  readonly owner: string;
}

export type AcquireResult =
  | { readonly ok: true; readonly handle: LockHandle; readonly tookOverFrom: string | null }
  | { readonly ok: false; readonly heldBy: string; readonly heartbeatAt: string };

export class RunLock {
  private readonly db: OmniDatabase;
  private readonly staleMs: number;

  constructor(db: OmniDatabase, staleMs: number = DEFAULT_STALE_MS) {
    this.db = db;
    this.staleMs = staleMs;
  }

  /**
   * Atomic acquire. The INSERT and the stale check happen inside one
   * transaction, because a check-then-insert lets two callers both observe an
   * expired lock and both claim it.
   */
  acquire(productionId: string, now: Date = new Date()): AcquireResult {
    const owner = randomUUID();
    const nowIso = now.toISOString();
    const cutoff = new Date(now.getTime() - this.staleMs).toISOString();

    const tx = this.db.db.transaction((): AcquireResult => {
      const existing = this.db.db
        .query<{ owner: string; heartbeat_at: string }, [string]>(
          "SELECT owner, heartbeat_at FROM run_lock WHERE production_id = ?",
        )
        .get(productionId);

      if (!existing) {
        this.db.db
          .query("INSERT INTO run_lock (production_id, owner, heartbeat_at) VALUES (?,?,?)")
          .run(productionId, owner, nowIso);
        return { ok: true, handle: { productionId, owner }, tookOverFrom: null };
      }

      if (existing.heartbeat_at > cutoff) {
        return { ok: false, heldBy: existing.owner, heartbeatAt: existing.heartbeat_at };
      }

      // Stale. Take over, but only if the row still carries the owner we just
      // read: the WHERE clause makes this a compare-and-swap rather than a
      // blind overwrite of whoever got here first.
      const updated = this.db.db
        .query("UPDATE run_lock SET owner = ?, heartbeat_at = ? WHERE production_id = ? AND owner = ?")
        .run(owner, nowIso, productionId, existing.owner);

      if (updated.changes === 0) {
        return { ok: false, heldBy: existing.owner, heartbeatAt: existing.heartbeat_at };
      }
      return { ok: true, handle: { productionId, owner }, tookOverFrom: existing.owner };
    });

    return tx();
  }

  /**
   * Refresh the heartbeat. Returns false if the lock was taken over while this
   * worker was busy, which means the worker must stop rather than keep writing.
   */
  heartbeat(handle: LockHandle, now: Date = new Date()): boolean {
    const res = this.db.db
      .query("UPDATE run_lock SET heartbeat_at = ? WHERE production_id = ? AND owner = ?")
      .run(now.toISOString(), handle.productionId, handle.owner);
    return res.changes > 0;
  }

  /** Release only if still ours. A departing worker must not evict its successor. */
  release(handle: LockHandle): boolean {
    const res = this.db.db
      .query("DELETE FROM run_lock WHERE production_id = ? AND owner = ?")
      .run(handle.productionId, handle.owner);
    return res.changes > 0;
  }
}
