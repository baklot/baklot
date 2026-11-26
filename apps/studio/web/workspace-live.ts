import { connectionLines } from "./live-page.ts";
import { browserLiveEnv, coalescedRefresh, startLive, type LiveEvent } from "./live.ts";

/** What a workspace page holds its live connection with. */
export interface WorkspaceLivePage {
  readonly signal: AbortSignal;
  readonly csrfToken: string;
  readonly productionId: string;
  /** The kinds of change the page shows: Team shows `team` changes, Production settings the work that spends, a checkpoint any. */
  readonly kinds: "all" | readonly string[];
  /** Where the page stood in the production's log before it read (`readLiveBaseline`), or null when that could not be read. */
  readonly baseline: string | null;
  /** The page's answer from the server now, and the answer the page was drawn from. The page is drawn again only when they differ. */
  readonly read: () => Promise<unknown>;
  readonly shown: unknown;
  /** Draws the page again from fresh reads. */
  readonly redraw: () => void;
}

/** A page asks again for a change at most this often. */
const REREAD_MS = 500;

let letGo: (() => void) | null = null;

/**
 * Keeps a workspace page current while it is open (L-K 4.2): when the studio says something the page shows has changed, the
 * page reads again (at most once in 500 ms) and is drawn again only when what it says is different. The connection says so
 * when it is lost and when it is back. It lets go of the page before it, and of itself with the page's `signal`.
 */
export function holdWorkspaceLive(page: WorkspaceLivePage): void {
  letGo?.();
  const shown = JSON.stringify(page.shown);
  const lines = connectionLines();
  const check = async (): Promise<void> => {
    if (page.signal.aborted) return;
    try {
      const now = await page.read();
      if (!page.signal.aborted && JSON.stringify(now) !== shown) page.redraw();
    } catch {
      // A read that failed says nothing about the page: the connection says so when it is lost.
    }
  };
  const refresh = coalescedRefresh({ read: check, gapMs: REREAD_MS, after: browserLiveEnv(page.csrfToken).after });
  const shows = (event: LiveEvent): boolean => page.kinds === "all" || event.kinds.some((kind) => page.kinds.includes(kind));
  const live = startLive(page.productionId, {
    onChange: (event) => { if (shows(event)) refresh.touch(true); },
    onPresence: () => undefined,
    onState: lines.onState,
    onReset: () => refresh.touch(true),
  }, browserLiveEnv(page.csrfToken), { after: page.baseline });
  live.setStage(null);
  const stop = (): void => {
    live.stop();
    refresh.stop();
    lines.stop();
    if (letGo === stop) letGo = null;
  };
  letGo = stop;
  page.signal.addEventListener("abort", stop, { once: true });
}
