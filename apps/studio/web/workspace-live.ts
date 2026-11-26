import { ApiError } from "./api.ts";
import { connectionLines } from "./live-page.ts";
import { browserLiveEnv, coalescedRefresh, startLive, type LiveEvent, type LiveState } from "./live.ts";

/** What a workspace page holds its live connection with. */
export interface WorkspaceLivePage {
  readonly signal: AbortSignal;
  readonly csrfToken: string;
  readonly productionId: string;
  /** The kinds of change the page shows. The frame (paused, spend) changes with any of them, so the pages ask for `all`. */
  readonly kinds: "all" | readonly string[];
  /** Where the page stood in the production's log before it read (`readLiveBaseline`), or null when that could not be read. */
  readonly baseline: string | null;
  /** The page's answers from the server now (its own view and the production's frame), and the answers it was drawn from. It is drawn again only when they differ. */
  readonly read: () => Promise<unknown>;
  readonly shown: unknown;
  /** Draws the page again from fresh reads. When the person's access has ended those reads are refused, and the page says so in the refusal view. */
  readonly redraw: () => void;
}

/** A page asks again for a change at most this often. */
const REREAD_MS = 500;

let letGo: (() => void) | null = null;

/**
 * Keeps a workspace page current while it is open (L-K 4.2): when the studio says something changed, the page reads again (at
 * most once in 500 ms) and is drawn again only when what it says is different. The connection says so when it is lost and when
 * it is back. When the person's access ends (the studio ends the stream, or a read is refused with 404 or 403) the page is drawn
 * again at once, which reads the refusal and replaces what was on screen. It lets go of the page before it, and of itself with
 * the page's `signal`.
 */
export function holdWorkspaceLive(page: WorkspaceLivePage): void {
  letGo?.();
  const shown = JSON.stringify(page.shown);
  const lines = connectionLines();
  let refused = false;
  const revoked = (): void => {
    if (refused) return;
    refused = true;
    stop();
    if (!page.signal.aborted) page.redraw();
  };
  const check = async (): Promise<void> => {
    if (page.signal.aborted || refused) return;
    try {
      const now = await page.read();
      if (!page.signal.aborted && JSON.stringify(now) !== shown) page.redraw();
    } catch (error) {
      if (error instanceof ApiError && (error.status === 404 || error.status === 403)) revoked();
      // Any other failed read says nothing about the page: the connection says so when it is lost.
    }
  };
  const refresh = coalescedRefresh({ read: check, gapMs: REREAD_MS, after: browserLiveEnv(page.csrfToken).after });
  const shows = (event: LiveEvent): boolean => page.kinds === "all" || event.kinds.some((kind) => page.kinds.includes(kind));
  const onState = (state: LiveState): void => {
    lines.onState(state);
    // A connection that is lost may be one whose access ended: ask, and the refusal says so.
    if (state === "lost") refresh.touch(true);
  };
  const live = startLive(page.productionId, {
    onChange: (event) => { if (shows(event)) refresh.touch(true); },
    onPresence: () => undefined,
    onState,
    onReset: () => refresh.touch(true),
    onRevoked: revoked,
  }, browserLiveEnv(page.csrfToken), { after: page.baseline });
  live.setStage(null);
  function stop(): void {
    live.stop();
    refresh.stop();
    lines.stop();
    if (letGo === stop) letGo = null;
  }
  letGo = stop;
  page.signal.addEventListener("abort", stop, { once: true });
}
