import { randomUUID } from "node:crypto";
import { StateConflict } from "../production-state.ts";
import { assertStateMutationBudget } from "../state-values.ts";
import { studioDigest, type StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { readStudioReviewedRelease, readStudioWorkFence, studioReleaseScope, studioResumeShotAcceptanceMatches } from "./resume-hold.ts";
import { readStudioActJournal, studioActJournalPath, type StudioActJournal, type StudioActToken } from "./act-journal-store.ts";
import { studioJournalBackoffMs } from "./journal-backoff.ts";
import { studioJournalEntryHeld } from "./follow-on.ts";
import { StudioFollowOnWaiting, StudioProductionWaiting, STUDIO_WAITING_RETRY_MS } from "./held-gates.ts";


/**
 * Deliver the original act and acknowledge only its exact token under the same
 * active epoch. A stopped attempt does not alter its deadline or failure count.
 * A production act that found work it cannot clear is kept and due again after a pause ("waiting"), so the sweep goes on to the next entry.
 * A reviewed follow-on waiting for authorized work in flight is kept exactly as it was ("stopped").
 */
export async function deliverStudioJournalAct(rt: StudioRuntime, address: StudioAddress, token: StudioActToken, expectedEpoch?: string | null): Promise<"delivered" | "stopped" | "held" | "waiting"> {
  const [journal, fence] = await Promise.all([readStudioActJournal(rt.db, address), readStudioWorkFence(rt.db, address)]);
  const entry = journal?.entries[token.key];
  if (!entry || entry.tokenId !== token.tokenId) return "delivered";
  if (fence.state !== "active" || (expectedEpoch !== undefined && expectedEpoch !== fence.epoch)) return "stopped";
  const release = await readStudioReviewedRelease(rt.db, address, fence.epoch);
  if (studioJournalEntryHeld(entry, fence.epoch, release)) return "held";
  const retained = studioReleaseScope(entry, fence.epoch) !== null;
  const scope = retained && release !== null ? { release, source: { kind: "journal" as const, ...token, ...(entry.shotAcceptanceOrigin === undefined ? {} : { shotAcceptance: entry.shotAcceptanceOrigin }) } } : undefined;
  const now = (rt.clock ?? Date.now)();
  if (!Number.isSafeInteger(now) || now < 0) throw new StateConflict("invalid act journal time");
  if (entry.dueAtMs > now) throw new StateConflict("act journal retry not due");
  let held = false;
  try {
    // The modules import each other, so delivery waits until journal initialization completes.
    const { afterStudioAct } = await import("./after-act.ts");
    const result = await afterStudioAct(rt, address, entry.act, fence.epoch, scope);
    if (result === "stopped") return "stopped";
    if (result === "held") {
      if (scope === undefined && fence.epoch === null) throw new StateConflict("pre-hold continuation cannot be held");
      held = true;
    }
  } catch (error) {
    if (error instanceof StudioProductionWaiting) return deferWaitingEntry(rt, address, token, fence.epoch);
    if (error instanceof StudioFollowOnWaiting) return "stopped";
    const changed = await rt.db.transaction(async (tx) => {
      const [current, currentFence] = await Promise.all([readStudioActJournal(tx, address), readStudioWorkFence(tx, address)]);
      const saved = current?.entries[token.key];
      if (currentFence.state !== "active" || currentFence.epoch !== fence.epoch) return false;
      if (!saved || saved.tokenId !== token.tokenId) return true;
      // A concurrent delivery may already have scheduled this same token.
      if (saved.failures !== entry.failures || saved.dueAtMs !== entry.dueAtMs) return true;
      const failures = saved.failures + 1;
      const delay = studioJournalBackoffMs(saved.failures);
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
      if (currentRelease === null || release === null || studioDigest(currentRelease) !== studioDigest(release)) return "stopped";
      if (scope !== undefined) {
        const origin = scope.source.shotAcceptance;
        const named = origin === undefined
          ? currentRelease.journal.some((item) => item.key === token.key && item.tokenId === token.tokenId)
          : saved !== undefined && studioDigest(saved.shotAcceptanceOrigin ?? null) === studioDigest(origin) && studioResumeShotAcceptanceMatches(currentRelease, fence.epoch, origin);
        if (!named) return "stopped";
      }
    }
    if (!saved || saved.tokenId !== token.tokenId) return "delivered";
    if (held) {
      const dueAtMs = (rt.clock ?? Date.now)();
      if (!Number.isSafeInteger(dueAtMs) || dueAtMs < 0) throw new StateConflict("invalid act journal time");
      let tokenId: string;
      do { tokenId = randomUUID(); } while (tokenId === saved.tokenId);
      const origin = scope === undefined && fence.epoch !== null ? { authorizedEpoch: fence.epoch, releaseHoldId: fence.epoch } : {};
      const { shotAcceptanceOrigin: _derived, ...withoutDerived } = saved;
      const base = scope?.source.shotAcceptance === undefined ? saved : withoutDerived;
      const next = { format: "studio-act-journal-v1", entries: { ...current!.entries, [token.key]: { ...base, ...origin, tokenId, dueAtMs, failures: 0 } } } satisfies StudioActJournal;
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

/** The production act waits for work only another invocation can finish: it stays, with its failures as they were, due again after a pause. */
async function deferWaitingEntry(rt: StudioRuntime, address: StudioAddress, token: StudioActToken, epoch: string | null): Promise<"waiting" | "stopped"> {
  return rt.db.transaction(async (tx) => {
    const [current, fence] = await Promise.all([readStudioActJournal(tx, address), readStudioWorkFence(tx, address)]);
    if (fence.state !== "active" || fence.epoch !== epoch) return "stopped";
    const saved = current?.entries[token.key];
    if (!saved || saved.tokenId !== token.tokenId) return "waiting";
    const dueAtMs = (rt.clock ?? Date.now)() + STUDIO_WAITING_RETRY_MS;
    if (!Number.isSafeInteger(dueAtMs) || dueAtMs < 0) throw new StateConflict("act journal retry overflow");
    const next = { format: "studio-act-journal-v1", entries: { ...current!.entries, [token.key]: { ...saved, dueAtMs } } } satisfies StudioActJournal;
    assertStateMutationBudget([next]);
    tx.set(studioActJournalPath(address), next);
    return "waiting";
  });
}
