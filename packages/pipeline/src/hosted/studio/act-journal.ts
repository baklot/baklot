import { randomUUID } from "node:crypto";
import { StateConflict } from "../production-state.ts";
import { assertStateMutationBudget } from "../state-values.ts";
import { studioDigest, type StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { readStudioReviewedRelease, readStudioWorkFence, studioReleaseScope } from "./resume-hold.ts";
import { readStudioActJournal, studioActJournalPath, type StudioActJournal, type StudioActToken } from "./act-journal-store.ts";
import { studioJournalEntryHeld } from "./follow-on.ts";


/**
 * Deliver the original act and acknowledge only its exact token under the same
 * active epoch. A stopped attempt does not alter its deadline or failure count.
 */
export async function deliverStudioJournalAct(rt: StudioRuntime, address: StudioAddress, token: StudioActToken, expectedEpoch?: string | null): Promise<"delivered" | "stopped" | "held"> {
  const [journal, fence] = await Promise.all([readStudioActJournal(rt.db, address), readStudioWorkFence(rt.db, address)]);
  const entry = journal?.entries[token.key];
  if (!entry || entry.tokenId !== token.tokenId) return "delivered";
  if (fence.state !== "active" || (expectedEpoch !== undefined && expectedEpoch !== fence.epoch)) return "stopped";
  const release = await readStudioReviewedRelease(rt.db, address, fence.epoch);
  if (studioJournalEntryHeld(entry, fence.epoch, release)) return "held";
  const retained = studioReleaseScope(entry, fence.epoch) !== null;
  const scope = retained && release !== null ? { release, source: { kind: "journal" as const, ...token } } : undefined;
  const now = (rt.clock ?? Date.now)();
  if (!Number.isSafeInteger(now) || now < 0) throw new StateConflict("invalid act journal time");
  if (entry.dueAtMs > now) throw new StateConflict("act journal retry not due");
  let held = false;
  try {
    // Both modules eventually import the journal; deferred imports keep their classes initialized.
    if (entry.act.kind === "compile_only") {
      const { recompileStudioPlan, StudioIntentBindingChanged } = await import("./controller.ts");
      const db = scope === undefined ? rt.db : (await import("./after-act.ts")).fenceStudioReplayDatabase(rt.db, address, fence.epoch, scope);
      try {
        const compiled = await recompileStudioPlan(db, address, {
          ...(rt.clock === undefined ? {} : { clock: rt.clock }), expectedEpoch: fence.epoch,
          ...(scope === undefined ? {} : { reviewedCompile: scope.release.intent?.compile ?? null }),
        });
        if (compiled.failures.length > 0) {
          if (scope === undefined) throw new StateConflict("shared production plan cannot compile");
          held = true;
        }
      } catch (error) {
        if (scope === undefined || !(error instanceof StudioIntentBindingChanged)) throw error;
        held = true;
      }
    } else {
      const { afterStudioAct } = await import("./after-act.ts");
      const result = await afterStudioAct(rt, address, entry.act, fence.epoch, scope);
      if (result === "stopped") return "stopped";
      if (result === "held") {
        if (scope === undefined && fence.epoch === null) throw new StateConflict("pre-hold continuation cannot be held");
        held = true;
      }
    }
  } catch (error) {
    const changed = await rt.db.transaction(async (tx) => {
      const [current, currentFence] = await Promise.all([readStudioActJournal(tx, address), readStudioWorkFence(tx, address)]);
      const saved = current?.entries[token.key];
      if (currentFence.state !== "active" || currentFence.epoch !== fence.epoch) return false;
      if (!saved || saved.tokenId !== token.tokenId) return true;
      // A concurrent delivery may already have scheduled this same token.
      if (saved.failures !== entry.failures || saved.dueAtMs !== entry.dueAtMs) return true;
      const failures = saved.failures + 1;
      const delay = Math.min(3_600_000, 60_000 * 2 ** Math.min(saved.failures, 6));
      const dueAtMs = (rt.clock ?? Date.now)() + delay;
      if (!Number.isSafeInteger(failures) || !Number.isSafeInteger(dueAtMs) || dueAtMs < 0) throw new StateConflict("act journal retry overflow");
      const next = { format: "studio-act-journal-v1", entries: { ...current!.entries, [token.key]: { ...saved, failures, dueAtMs } } } satisfies StudioActJournal;
      assertStateMutationBudget([next]);
      tx.set(studioActJournalPath(address), next);
      return true;
    });
    if (!changed) return "stopped";
    throw error;
  }
  return rt.db.transaction(async (tx) => {
    const [current, currentFence] = await Promise.all([readStudioActJournal(tx, address), readStudioWorkFence(tx, address)]);
    if (currentFence.state !== "active" || currentFence.epoch !== fence.epoch) return "stopped";
    const saved = current?.entries[token.key];
    if (scope !== undefined || (held && fence.epoch !== null)) {
      const currentRelease = await readStudioReviewedRelease(tx, address, fence.epoch);
      if (currentRelease === null || release === null || studioDigest(currentRelease) !== studioDigest(release)
        || (scope !== undefined && !currentRelease.journal.some((item) => item.key === token.key && item.tokenId === token.tokenId))) return "stopped";
    }
    if (!saved || saved.tokenId !== token.tokenId) return "delivered";
    if (held) {
      const dueAtMs = (rt.clock ?? Date.now)();
      if (!Number.isSafeInteger(dueAtMs) || dueAtMs < 0) throw new StateConflict("invalid act journal time");
      let tokenId: string;
      do { tokenId = randomUUID(); } while (tokenId === saved.tokenId);
      const origin = scope === undefined && fence.epoch !== null ? { authorizedEpoch: fence.epoch, releaseHoldId: fence.epoch } : {};
      const next = { format: "studio-act-journal-v1", entries: { ...current!.entries, [token.key]: { ...saved, ...origin, tokenId, dueAtMs, failures: 0 } } } satisfies StudioActJournal;
      assertStateMutationBudget([next]);
      tx.set(studioActJournalPath(address), next);
      return "held";
    }
    const entries = { ...current!.entries };
    delete entries[token.key];
    if (Object.keys(entries).length === 0) tx.delete(studioActJournalPath(address));
    else {
      const next = { format: "studio-act-journal-v1", entries } satisfies StudioActJournal;
      assertStateMutationBudget([next]);
      tx.set(studioActJournalPath(address), next);
    }
    return "delivered";
  });
}
