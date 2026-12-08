import { ApiError } from "./api.ts";
import { holds, whenReleased } from "./live-guard.ts";
import { connectionLines, deferredNotice, oneRecheck } from "./live-page.ts";
import { browserLiveEnv, coalescedRefresh, LIVE_POLL_MS, startLive, type LiveEnv, type LiveEvent, type LiveState } from "./live.ts";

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
  readonly read: (signal: AbortSignal) => Promise<unknown>;
  readonly shown: unknown;
  /** Draws the page again from fresh reads, when what it shows has changed. */
  readonly redraw: () => void | Promise<void | "deferred" | "failed">;
  /** Pages with editors defer a refresh while a draft or playback is in use, and retry an interrupted live read. */
  readonly keepEdits?: true;
  /**
   * The person's access has ended: every fresh read was refused (the refusal, 403 or 404) or the session ended (401). The page shows
   * the refusal itself and reads nothing, so a read that stalls cannot keep the roster on screen.
   */
  readonly refused: (error: ApiError) => void;
  /** The connection and the connection lines, when a test supplies its own. A page leaves both out. */
  readonly env?: LiveEnv;
  readonly lines?: { readonly onState: (state: LiveState) => void; readonly stop: () => void };
}

/** A page asks again for a change at most this often. */
const REREAD_MS = 500;
/** A refused read is asked again this many times, this far apart, before the page believes its access has ended. */
const CONFIRMATIONS = 2;
const CONFIRM_MS = 300;
/** A read that has not answered by now is a failure of the connection, not of the person's access. */
const READ_DEADLINE_MS = 10_000;

let letGo: (() => void) | null = null;

/**
 * Keeps a workspace page current while it is open (L-K 4.2): when the studio says something changed, the page reads again (at
 * most once in 500 ms) and is drawn again only when what it says is different. The connection says so when it is lost and when
 * it is back.
 *
 * A read the studio refuses (403 or 404) does not end the subscription: a membership change elsewhere moves the policy under a
 * valid person's read and refuses it once. The read is asked again twice, and only when every fresh read is refused does the page
 * let go and draw itself again, which reads the refusal and replaces what was on screen. A 401 means the session ended and goes
 * straight there. While the connection is lost the page asks every poll interval, so a person removed during an outage is found
 * as soon as the studio answers, and a transport failure is never taken for a refusal. It lets go of the page before it, and of
 * itself with the page's `signal`.
 */
export function holdWorkspaceLive(page: WorkspaceLivePage): void {
  if (page.signal.aborted) return;
  letGo?.();
  const env = page.env ?? browserLiveEnv(page.csrfToken);
  const lines = page.lines ?? connectionLines();
  const shown = JSON.stringify(page.shown);
  let ended = false;
  let lost = false;
  let cancelProbe = (): void => undefined;
  const pause = (ms: number): Promise<void> => {
    const { promise, resolve } = Promise.withResolvers<void>();
    env.after(ms, resolve);
    return promise;
  };
  type Answer = { readonly kind: "same" | "changed" | "unknown" } | { readonly kind: "refused" | "session"; readonly error: ApiError };
  const readOnce = async (signal: AbortSignal): Promise<Answer> => {
    try {
      return { kind: JSON.stringify(await page.read(signal)) === shown ? "same" : "changed" };
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return { kind: "session", error };
      if (error instanceof ApiError && (error.status === 403 || error.status === 404)) return { kind: "refused", error };
      return { kind: "unknown" };
    }
  };
  /** One read with a deadline: a read that stalls is cut off, and counts as the connection failing, never as a refusal. */
  const attempt = async (): Promise<Answer> => {
    const controller = new AbortController();
    const deadline = Promise.withResolvers<Answer>();
    const cancel = env.after(READ_DEADLINE_MS, () => {
      controller.abort();
      deadline.resolve({ kind: "unknown" });
    });
    try {
      return await Promise.race([readOnce(controller.signal), deadline.promise]);
    } finally {
      cancel();
    }
  };
  /** A read, asked again twice when refused, so a policy that moved under one valid read does not end the page. */
  const confirmed = async (): Promise<Answer> => {
    let answer = await attempt();
    for (let confirmation = 0; answer.kind === "refused" && confirmation < CONFIRMATIONS; confirmation++) {
      await pause(CONFIRM_MS);
      if (page.signal.aborted || ended) return { kind: "unknown" };
      answer = await attempt();
    }
    return answer;
  };
  const finish = (error: ApiError): void => {
    if (ended) return;
    stop();
    if (!page.signal.aborted) page.refused(error);
  };
  const defer = (): void => {
    deferredNotice();
    idle.queue();
  };
  const check = async (): Promise<void> => {
    if (page.signal.aborted || ended) return;
    const answer = await confirmed();
    if (page.signal.aborted || ended) return;
    if (answer.kind === "changed") {
      if (page.keepEdits === true && holds()) return defer();
      const result = await page.redraw();
      if (page.signal.aborted || ended) return;
      if (result === "deferred") defer();
      else if (result === "failed") retry.queue();
    } else if (answer.kind === "refused" || answer.kind === "session") finish(answer.error);
    else if (page.keepEdits === true && answer.kind === "unknown") retry.queue();
  };
  /**
   * The access check, apart from the page's refresh. The refresh is one read at a time, and a read that is stalled would hold a
   * removal behind it: the studio ending the stream for access, and every probe while the connection is lost, ask here instead.
   * It has its own deadline, and a confirmed refusal clears the page without waiting for anything else.
   */
  let verifying = false;
  const verify = async (): Promise<void> => {
    if (verifying || page.signal.aborted || ended) return;
    verifying = true;
    try {
      const answer = await confirmed();
      if (page.signal.aborted || ended) return;
      if (answer.kind === "refused" || answer.kind === "session") finish(answer.error);
      else if (answer.kind === "changed") refresh.touch(true);
    } finally {
      verifying = false;
    }
  };
  const refresh = coalescedRefresh({ read: check, gapMs: REREAD_MS, after: env.after });
  const idle = oneRecheck((run) => whenReleased(env.after, run), () => refresh.touch(true));
  const retry = oneRecheck((run) => env.after(LIVE_POLL_MS, run), () => refresh.touch(true));
  const shows = (event: LiveEvent): boolean => page.kinds === "all" || event.kinds.some((kind) => page.kinds.includes(kind));
  const probe = (): void => {
    cancelProbe();
    if (!lost || ended) return;
    cancelProbe = env.after(LIVE_POLL_MS, () => {
      void verify();
      probe();
    });
  };
  const onState = (state: LiveState): void => {
    lines.onState(state);
    lost = state === "lost";
    // A connection that is lost may be one whose access ended: ask now and at every poll interval until it is not lost.
    if (lost) void verify();
    probe();
  };
  const live = startLive(page.productionId, {
    onChange: (event) => { if (shows(event)) refresh.touch(true); },
    onPresence: () => undefined,
    onState,
    onReset: () => refresh.touch(true),
    onRevoked: () => void verify(),
  }, env, { after: page.baseline });
  live.setStage(null);
  function stop(): void {
    if (ended) return;
    ended = true;
    page.signal.removeEventListener("abort", stop);
    live.stop();
    refresh.stop();
    lines.stop();
    idle.cancel();
    retry.cancel();
    cancelProbe();
    if (letGo === stop) letGo = null;
  }
  letGo = stop;
  page.signal.addEventListener("abort", stop, { once: true });
}
