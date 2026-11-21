import { hostedActionPath, StateConflict, type Action, type StateTransaction } from "../production-state.ts";
import type { StudioAddress } from "./controller-core.ts";
import { readStudioReviewedRelease, readStudioWorkFence, studioReleaseScope, type StudioReviewedResumeAct } from "./resume-hold.ts";

type Origin = { readonly authorizedEpoch?: string | null | undefined; readonly releaseHoldId?: string | undefined };

/** A retained journal needs the exact token the current owner reviewed. */
export function studioJournalEntryHeld(entry: Origin & { readonly key: string; readonly tokenId: string }, epoch: string | null, release: StudioReviewedResumeAct | null): boolean {
  return studioReleaseScope(entry, epoch) !== null && !(release?.journal.some((item) => item.key === entry.key && item.tokenId === entry.tokenId) ?? false);
}

/** A retained completion needs its exact token and action binding in the current release. */
export function studioAfterWorkHeld(obligation: Origin & { readonly tokenId: string }, actionId: string, fingerprint: string | null, epoch: string | null, release: StudioReviewedResumeAct | null): boolean {
  return studioReleaseScope(obligation, epoch) !== null && !(release?.afterWork.some((item) => item.actionId === actionId && item.tokenId === obligation.tokenId && item.fingerprint === fingerprint) ?? false);
}

/** Count active roots awaiting a new owner review separately from work deliverable now. */
export async function studioContinuationCounts(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<{ readonly held: number; readonly deliverable: number }> {
  const fence = await readStudioWorkFence(reader, address);
  if (fence.state !== "active") return { held: 0, deliverable: 0 };
  // Both modules depend on this authority graph; load their readers after initialization.
  const [{ readStudioActJournal }, { readStudioAfterWork }] = await Promise.all([import("./act-journal.ts"), import("./work-index.ts")]);
  const [journal, afterWork] = await Promise.all([readStudioActJournal(reader, address), readStudioAfterWork(reader, address)]);
  let release: StudioReviewedResumeAct | null = null;
  if (fence.epoch !== null) {
    try { release = await readStudioReviewedRelease(reader, address, fence.epoch); }
    catch (error) { if (!(error instanceof StateConflict)) throw error; }
  }
  let held = 0, deliverable = 0;
  for (const entry of Object.values(journal?.entries ?? {})) {
    if (studioJournalEntryHeld(entry, fence.epoch, release)) held++;
    else deliverable++;
  }
  const obligations = Object.entries(afterWork?.obligations ?? {});
  const actions = await Promise.all(obligations.map(([actionId]) => reader.get<Action>(hostedActionPath(address.accountId, actionId))));
  for (let i = 0; i < obligations.length; i++) {
    const [actionId, obligation] = obligations[i]!;
    const action = actions[i];
    if (!action || action.id !== actionId || action.productionId !== address.productionId || typeof action.fingerprint !== "string" || action.fingerprint.length === 0
      || studioAfterWorkHeld(obligation, actionId, action.fingerprint, fence.epoch, release)) held++;
    else deliverable++;
  }
  return { held, deliverable };
}
