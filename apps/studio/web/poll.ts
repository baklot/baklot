/**
 * How a page asks again while the studio works. Each wait is longer than the one before, up to a longest, and the page stops
 * asking by itself at a deadline, so a worker or a provider that never finishes cannot keep a page reading for good.
 */
export interface PollPlan {
  /** The wait before the first read. */
  readonly firstMs: number;
  /** How many times longer each wait is than the one before. */
  readonly growth: number;
  readonly longestMs: number;
  /** How long after the poll first started the page stops asking on its own. */
  readonly deadlineMs: number;
}

/** A make being priced or made: asked after 2 seconds, then 3, 4.5 and on to 10 seconds apart, for five minutes. */
export const MAKING_POLL: PollPlan = { firstMs: 2000, growth: 1.5, longestMs: 10_000, deadlineMs: 5 * 60_000 };

/** The wait before the read with this number, counting from 0. */
export function pollWait(plan: PollPlan, read: number): number {
  return Math.min(Math.round(plan.firstMs * plan.growth ** read), plan.longestMs);
}

/**
 * Where a poll stands. A read that fails, or finds the answer changed, draws the page again, and that draw may start a poll of
 * its own. It carries this on, so the deadline stays the one time it was set to and the waits keep growing, however many draws
 * there are. Only a person starts the count over (a page they open, a reload they ask for), and so does a different thing to
 * wait on.
 */
export interface PollProgress {
  /** What the poll waits on. A poll of anything else starts over. */
  readonly key: string;
  /** When the page stops asking by itself, on the clock `Date.now()` reads. Set when the poll first started. */
  readonly deadlineAt: number;
  /** How many reads the poll has made, one that failed included. It sets the wait before the next. */
  readonly reads: number;
}

/** The progress a poll of `key` begins with: what a draw of the same thing carried on, or a start from nothing. */
export function pollProgress(plan: PollPlan, key: string, carried: PollProgress | null): PollProgress {
  return carried !== null && carried.key === key ? carried : { key, deadlineAt: Date.now() + plan.deadlineMs, reads: 0 };
}

/** How a poll ends while its page is still there. */
export interface PollEnd {
  /** The answer changed or a read failed: the page reads for itself and draws what it finds, and carries `progress` into a poll that draw starts. */
  readonly changed: (progress: PollProgress) => void;
  /** The deadline passed. */
  readonly timedOut: () => void;
}

/**
 * Reads again until the answer changes, the page goes away or the deadline passes. `same` says whether the page is as it was. A
 * read that fails counts as a change, so the page's own read words the failure; the poll hands its progress on, and the draw
 * that follows is not a new poll. The read in flight is cancelled when the page goes away (`signal`) and when the deadline
 * passes, and nothing is asked once the poll has ended. A poll that begins after its deadline has no time to wait: it times out
 * at once.
 */
export function pollUntilChanged(plan: PollPlan, signal: AbortSignal, from: PollProgress, same: (signal: AbortSignal) => Promise<boolean>, end: PollEnd): void {
  if (signal.aborted) return;
  // The clock can be set back, so what is left never exceeds what the plan allows.
  const left = Math.min(plan.deadlineMs, from.deadlineAt - Date.now());
  if (left <= 0) {
    end.timedOut();
    return;
  }
  const reading = new AbortController();
  let wait = 0, deadline = 0, reads = from.reads, over = false;
  const stop = (): void => {
    over = true;
    window.clearTimeout(wait);
    window.clearTimeout(deadline);
    signal.removeEventListener("abort", stop);
    reading.abort();
  };
  const ask = async (): Promise<void> => {
    if (over) return;
    reads++;
    const unchanged = await same(reading.signal).catch(() => false);
    if (over) return;
    if (!unchanged) {
      stop();
      end.changed({ ...from, reads });
      return;
    }
    wait = window.setTimeout(() => void ask(), pollWait(plan, reads));
  };
  signal.addEventListener("abort", stop, { once: true });
  deadline = window.setTimeout(() => {
    if (over) return;
    stop();
    end.timedOut();
  }, left);
  wait = window.setTimeout(() => void ask(), pollWait(plan, reads));
}
