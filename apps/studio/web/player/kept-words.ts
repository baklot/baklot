import type { PlayerAnchor } from "./player.ts";

/** What a pin leaves for the next mount of the same stage: where the playhead was and, after a stage changed, what was typed. */
export interface Kept {
  readonly frame: number;
  readonly draft: { readonly body: string; readonly anchor: PlayerAnchor | null } | null;
  /** When it was left: words nobody has put back for this long are not waited for. */
  readonly at: number;
}

/** How long a page waits for the player drawn after a refused pin to put the kept words back before a live redraw may draw over it. */
export const KEPT_WAIT_MS = 30_000;

const store = new Map<string, Kept>();
const settlers = new Map<string, Set<() => void>>();

/** The key a stage's kept words are filed under. */
export const keptKey = (productionId: string, stageId: string): string => `${productionId}\n${stageId}`;

/** Leaves what a pin kept for the next mount of the stage. */
export function leaveKept(key: string, value: Kept): void {
  store.set(key, value);
}

/** Takes what was left for the stage, once. Whoever was waiting for the words to be put back is told. */
export function takeKept(key: string): Kept | null {
  const value = store.get(key) ?? null;
  store.delete(key);
  if (value !== null && value.draft !== null) for (const settled of [...(settlers.get(key) ?? [])]) settled();
  return value;
}

/**
 * Whether words a refused pin kept are still waiting for the player of the reread to put them back. Until it has, the page has no text field
 * to show they exist, so a live redraw that took the page for empty would draw a player without them over the one about to receive them.
 */
export function keptWordsWaiting(key: string, now: number = Date.now()): boolean {
  const waiting = store.get(key);
  return waiting !== undefined && waiting.draft !== null && now - waiting.at < KEPT_WAIT_MS;
}

/**
 * Runs `run` once when the words kept for the stage are put back (the mount took them) or the wait for them ends, whichever is first, and
 * says nothing after the returned function is called. A page that had a change to show while it waited looks again then.
 */
export function whenKeptWordsSettle(key: string, after: (ms: number, run: () => void) => () => void, run: () => void, now: () => number = Date.now): () => void {
  const waiting = store.get(key);
  const remaining = waiting === undefined || waiting.draft === null ? 0 : Math.max(0, waiting.at + KEPT_WAIT_MS - now());
  let finished = false;
  const set = settlers.get(key) ?? new Set<() => void>();
  settlers.set(key, set);
  const cancelTimer = after(remaining, () => finish());
  const cancel = (): void => {
    finished = true;
    cancelTimer();
    set.delete(settled);
    if (set.size === 0 && settlers.get(key) === set) settlers.delete(key);
  };
  const settled = (): void => finish();
  const finish = (): void => {
    if (finished) return;
    cancel();
    run();
  };
  set.add(settled);
  return cancel;
}
