/**
 * How a page asks again while the studio works. Each wait is longer than the one before, up to a longest, and the page stops
 * asking by itself at the deadline, so a worker or a provider that never finishes cannot keep a page reading for good.
 */
export interface PollPlan {
  /** The wait before the first read. */
  readonly firstMs: number;
  /** How many times longer each wait is than the one before. */
  readonly growth: number;
  readonly longestMs: number;
  /** How long after the page is drawn it stops asking on its own. */
  readonly deadlineMs: number;
}

/** A make being priced or made: asked after 2 seconds, then 3, 4.5 and on to 10 seconds apart, for five minutes. */
export const MAKING_POLL: PollPlan = { firstMs: 2000, growth: 1.5, longestMs: 10_000, deadlineMs: 5 * 60_000 };

/** The wait before the read with this number, counting from 0. */
export function pollWait(plan: PollPlan, read: number): number {
  return Math.min(Math.round(plan.firstMs * plan.growth ** read), plan.longestMs);
}

/** How a poll ends when its page is still there: the answer changed, or the deadline passed first. */
export interface PollEnd {
  readonly changed: () => void;
  readonly timedOut: () => void;
}

/**
 * Reads again until the answer changes, the page goes away or the deadline passes. `same` says whether the page is as it was.
 * A read that fails counts as a change, so the page's own read words the failure. The read in flight is cancelled when the
 * page goes away (`signal`) and when the deadline passes, and nothing is asked once the poll has ended.
 */
export function pollUntilChanged(plan: PollPlan, signal: AbortSignal, same: (signal: AbortSignal) => Promise<boolean>, end: PollEnd): void {
  if (signal.aborted) return;
  const reading = new AbortController();
  let wait = 0, deadline = 0, reads = 0, over = false;
  const stop = (): void => {
    over = true;
    window.clearTimeout(wait);
    window.clearTimeout(deadline);
    signal.removeEventListener("abort", stop);
    reading.abort();
  };
  const ask = async (): Promise<void> => {
    if (over) return;
    const unchanged = await same(reading.signal).catch(() => false);
    if (over) return;
    if (!unchanged) {
      stop();
      end.changed();
      return;
    }
    wait = window.setTimeout(() => void ask(), pollWait(plan, ++reads));
  };
  signal.addEventListener("abort", stop, { once: true });
  deadline = window.setTimeout(() => {
    if (over) return;
    stop();
    end.timedOut();
  }, plan.deadlineMs);
  wait = window.setTimeout(() => void ask(), pollWait(plan, 0));
}
