import { ApiError, type StudioProductionFrameView, type StudioStageView } from "./api.ts";
import { h } from "./dom.ts";
import { browserLiveEnv, coalescedRefresh, LIVE_POLL_MS, presenceWords, startLive, type LiveEvent, type LiveState, type LiveViewer } from "./live.ts";
import { keptKey, keptWordsWaiting, whenKeptWordsSettle } from "./player/kept-words.ts";
import { holds, inUse, unsentChoice, whenReleased } from "./live-guard.ts";

/** What a stage page holds its live connection with. */
export interface LivePage {
  readonly signal: AbortSignal;
  readonly csrfToken: string;
  readonly productionId: string;
  readonly stageId: string;
  /** The page as it is drawn: the live feed compares what the server says now with these. */
  readonly view: StudioStageView;
  readonly frame: StudioProductionFrameView;
  /** Where the page stood in the production's log before it read the frame and the stage (`readLiveBaseline`), or null when that could not be read. */
  readonly baseline: string | null;
  readonly readFrame: () => Promise<StudioProductionFrameView>;
  readonly readView: () => Promise<StudioStageView>;
  /** Draws the page again from fresh reads. It settles when the page has been drawn (or the draw was dropped), so a refresh can wait on it. `deferred` says the draw was not made because a person had begun something, and `failed` that a read failed for a reason to wait out. */
  readonly redraw: () => Promise<void | "deferred" | "failed">;
}

/** What the page check asks of the page it holds, apart from the reads. */
export interface PageCheckUi {
  /** Whether the stage page holds something a person has not sent (words typed, a choice made), which a redraw would take out. */
  readonly typedWords: () => boolean;
  /** Whether words a refused pin kept are waiting for the player of the reread to put them back, so no field shows them yet. */
  readonly keptWordsWaiting: () => boolean;
  /** Asks for one more look at the page when those words are put back or the wait for them ends. Asking again while one is queued does nothing. */
  readonly recheckWhenSettled: () => void;
  /** Whether a person is in the middle of something a redraw would cut off: in a field, or a recording playing. */
  readonly busy?: () => boolean;
  /** Asks for one more look at the page when that stops being true. Asking again while one is queued does nothing. */
  readonly recheckWhenIdle?: () => void;
  /** Says the page has changed and will update when the person is done, when a change is held back. A polite status; focus does not move. */
  readonly deferred?: () => void;
  /** Says the stage has a new version, beside the words being typed. */
  readonly newVersion: (version: number | null) => void;
}

/** The page check for the stage page as it is in the browser: what a person has typed or chosen, and what they are in the middle of, are read from the page itself. */
export function pageCheckUi(rest: Omit<PageCheckUi, "typedWords" | "busy">): PageCheckUi {
  return { ...rest, typedWords: () => unsentChoice() !== null, busy: inUse };
}

/**
 * A failed read waits out a network error, a temporary HTTP failure, or a view that changed during the read.
 * An access refusal, an archived production, or a missing page is terminal.
 */
export function transient(error: unknown): boolean {
  return !(error instanceof ApiError) || error.status >= 500 || error.status === 408 || error.status === 429
    || (error.status === 409 && error.code === "view_changed");
}

/**
 * The redraw a live refresh makes. `draw` reads what it needs, which takes time, and then asks `mayDraw` at the moment it would replace
 * the page: when a person has begun something since the refresh decided to draw (a choice, a field, a recording), `mayDraw` says no, `draw`
 * leaves the page as it is, and this answers `deferred` so the refresh is held until they have finished.
 *
 * A read that fails for a transient reason replaces nothing: this answers `failed`, the page keeps its state, and the refresh reads again at the
 * poll cadence. Only a terminal answer (`terminal`) may replace the screen, and never over what a person has not sent: then `terminal` is told it
 * is `held` and says what happened on the page's status line instead.
 */
export async function liveRedraw(draw: (mayDraw: () => boolean) => Promise<void>, terminal: (error: unknown, held: boolean, mayReplace: () => boolean) => Promise<void>, route?: AbortSignal): Promise<void | "deferred" | "failed"> {
  // An answer for a route the person has left does nothing at all: not a retry, not a notice, not a screen. This is checked before the page's holds
  // are read (they belong to the page the person is on now, which is not the one that asked) and again after the wait, because an answer can land
  // between the route being left and the read being aborted.
  const left = (): boolean => route?.aborted === true;
  if (left()) return undefined;
  let held = false;
  const mayReplace = (): boolean => {
    if (left()) return false;
    held = holds();
    return !held;
  };
  try {
    await draw(mayReplace);
  } catch (error) {
    if (left()) return undefined;
    if (transient(error)) return "failed";
    mayReplace();
    // A terminal screen that is loaded after a wait asks `mayReplace` again when it would replace the page: what it finds is what is answered.
    await terminal(error, held, mayReplace);
  }
  if (left()) return undefined;
  return held ? "deferred" : undefined;
}

/** What a screen that replaces the page after a wait (a lazily loaded module) asks at the moment it would replace it: `may` says whether the route is still the one that asked and nothing unsent or in use would be lost, and `held` is told when it said no. */
export interface ReplaceGuard {
  readonly may: () => boolean;
  readonly held: () => void;
}

/**
 * What a live redraw does with the studio's own refusal (a terminal answer). It does nothing at all for a route that has been left (`route`
 * aborted): the page on screen is another one, and its words, its status line and its screen are not this answer's to touch. Otherwise, over
 * unsent words (`held`) the page says what happened (`said`) and keeps them; with nothing held, `replace` may show the screen, and gets the
 * guard to ask again before it does if it has to wait for the screen.
 */
export function terminalAnswer(route: AbortSignal, said: (error: unknown) => string, replace: (error: unknown, guard: ReplaceGuard) => Promise<void>): (error: unknown, held: boolean, mayReplace: () => boolean) => Promise<void> {
  return async (error, held, mayReplace) => {
    if (route.aborted) return;
    const kept = (): void => {
      if (!route.aborted) liveNotice(`${said(error)} What you have written here is kept.`, true);
    };
    if (held) return kept();
    await replace(error, { may: mayReplace, held: kept });
  };
}

/**
 * One look at whether the page still shows what the server says: reads the frame (and the stage when the change named it), and draws the
 * page again only when something it shows changed and nothing unsent or in use would be lost. It does not return until that redraw has
 * settled: the refresh that runs it counts it as still reading, so a second redraw never starts while the first is drawing, and one that
 * arrived in the meantime is read once after it.
 *
 * A change the page does not draw for that reason is not dropped: the page says so (`deferred`) and asks to be looked at again when what
 * held it has gone (`recheckWhenIdle`), because the event that brought the change has been used up. The redraw checks again itself at the
 * moment it replaces the page, since its own reads take time, and answers `deferred` when a person got there first.
 *
 * What it answers: `settled` when the page is as current as the server (nothing changed, or it was drawn again), `held` when a change is
 * waiting on the person, and `failed` when a read failed, so that the caller keeps the page's notice and reads again.
 *
 * The owner's Check the cut again is outside the view digest: an offer that went busy, came back with a new digest, appeared or was taken
 * away changes the page with the digest unchanged, so it is compared on its own. Over typed words such a change is held as a change to the
 * page, not as a new version of the stage, since what the words were written against has not moved.
 */
export async function checkPage(page: LivePage, frameJson: string, ui: PageCheckUi, viewNamed: boolean): Promise<"settled" | "held" | "failed"> {
  if (page.signal.aborted) return "settled";
  try {
    const [frame, view] = await Promise.all([page.readFrame(), viewNamed ? page.readView() : Promise.resolve(null)]);
    if (page.signal.aborted) return "settled";
    const viewChanged = view !== null && view.viewDigest !== page.view.viewDigest;
    const offerChanged = view !== null && offerKey(view) !== offerKey(page.view);
    if (!viewChanged && !offerChanged && JSON.stringify(frame) === frameJson) return "settled";
    if (ui.typedWords()) {
      if (viewChanged) ui.newVersion(view.version);
      else ui.deferred?.();
      ui.recheckWhenIdle?.();
      return "held";
    }
    if (ui.keptWordsWaiting()) {
      // Nothing shows the words yet, and a redraw would take them out. Look again when they are put back or the wait for them ends: no other
      // change may arrive to prompt it, and the page would be left showing a stage that has moved on.
      ui.recheckWhenSettled();
      return "held";
    }
    if (ui.busy?.() === true) {
      // A person is in a field or a recording is playing, and a redraw would cut either off. Look again when focus leaves the field or the recording stops.
      ui.deferred?.();
      ui.recheckWhenIdle?.();
      return "held";
    }
    const redrawn = await page.redraw();
    // The redraw waited on reads: if the route that asked has been left meanwhile, nothing it found is said on the page the person is on now.
    if (page.signal.aborted) return "settled";
    if (redrawn === "failed") return "failed";
    if (redrawn === "deferred") {
      ui.deferred?.();
      ui.recheckWhenIdle?.();
      return "held";
    }
    return "settled";
  } catch {
    // A read that failed says nothing about the page, but the event that asked for it is used up: the caller reads again.
    return "failed";
  }
}

/** The owner's Check the cut again as the live check compares it, its state and digest, or null when the view carries none. */
function offerKey(view: StudioStageView): string | null {
  const recheck = "recheck" in view ? view.recheck : undefined;
  return recheck === undefined ? null : `${recheck.state}:${recheck.digest}`;
}

/**
 * What a refresh does with the outcome of a check. A read that failed is read again (`retry`), because the event that asked for it is used up
 * and an otherwise healthy stream may deliver nothing else. The page's notice that a change is waiting is never removed here: only a redraw of
 * this stage, which replaces the page, removes it, so a frame-only read, a read for another stage, or a failed read leaves it up.
 */
export function afterCheck(outcome: "settled" | "held" | "failed", retry: () => void): void {
  if (outcome === "failed") retry();
}

/**
 * One queued look at the page. `queue` arms it unless one is already armed; `arm` returns how to take the trigger back, and `run` runs once
 * when the trigger fires. `cancel` takes it back and disarms it for good (the page was let go of): a check that was still reading when that
 * happened may resume and ask again, and that asking must arm nothing, or a timer would outlive the page that asked for it.
 */
export function oneRecheck(arm: (run: () => void) => () => void, run: () => void): { readonly queue: () => void; readonly cancel: () => void } {
  let cancelArmed: (() => void) | null = null;
  let disarmed = false;
  return {
    queue() {
      if (disarmed || cancelArmed !== null) return;
      cancelArmed = arm(() => {
        cancelArmed = null;
        run();
      });
    },
    cancel() {
      disarmed = true;
      cancelArmed?.();
      cancelArmed = null;
    },
  };
}

/** A page asks again for a change at most this often. */
const REREAD_MS = 500;
/** `Back online.` stays this long. */
const BACK_MS = 4000;

let letGo: (() => void) | null = null;

const LOST = "The studio cannot be reached. What you see may be out of date. Anything you are typing is kept.";
/** Said, politely and without moving focus, while a change is held back until the person has finished what they are doing. */
const DEFERRED = "This page has changed. It will update when you finish here.";
/** Said when the change is held back by a draft: what shows the update. */
const DRAFT_HELD = "This page has changed. Send or cancel what you have written here to show the update.";
/** Said when the view changed and a draft holds the update, with no version to name. */
const DRAFT_CHANGED = "This page has changed. Send or cancel what you have typed to see it.";

/**
 * The page's one polite status line for a change that is held back (`.live-new-version`, in the work area). It says what is waiting and what
 * will show it, and it stays until a redraw of this stage replaces the page: nothing else removes it. A line that says what the studio
 * refused (`refused`) is not overwritten by the plain "has changed" words.
 */
export function liveNotice(words: string, refused = false): void {
  const work = document.getElementById("work");
  if (work === null) return;
  const shown = document.querySelector<HTMLElement>(".live-new-version");
  if (shown !== null) {
    if (shown.dataset["refused"] === "true" && !refused) return;
    shown.textContent = words;
    if (refused) shown.dataset["refused"] = "true";
  } else {
    work.prepend(h("p", { class: "status-line live-new-version", role: "status", "data-refused": refused ? "true" : null }, words));
  }
}

/** The line for a view that changed under a draft: names the version when the server does, and says plainly what shows the update either way. */
export function newVersionNotice(version: number | null): void {
  const field = unsentChoice();
  if (field === null || version === null) return liveNotice(DRAFT_CHANGED);
  const kept = field instanceof HTMLTextAreaElement || (field instanceof HTMLInputElement && field.type !== "radio" && field.type !== "checkbox") ? "text" : "choice";
  liveNotice(`This stage has a new version. Your ${kept} is kept: check it against version ${version} before you send it. Sending or cancelling it shows the update.`);
}

/** The polite line for a change held back: the page has changed, and what will show it (sending or cancelling a draft, or finishing in a field). */
export function deferredNotice(): void {
  liveNotice(unsentChoice() !== null ? DRAFT_HELD : DEFERRED);
}

/**
 * The line a page says when the studio cannot be reached, and `Back online.` for a moment when it is again (L-K 4.2). It writes
 * into the frame's work area, which every page of a production has; `stop` clears its timer with the page.
 */
export function connectionLines(): { readonly onState: (state: LiveState) => void; readonly stop: () => void } {
  let backTimer = 0;
  const work = (): HTMLElement | null => document.getElementById("work");
  const setLine = (kind: "lost" | "back" | null): void => {
    const area = work();
    if (area === null) return;
    area.querySelectorAll(":scope > .live-lost, :scope > .live-back").forEach((line) => line.remove());
    if (kind !== null) area.prepend(h("p", { class: `live-${kind} glass-pane`, role: "status" }, kind === "lost" ? LOST : "Back online."));
  };
  return {
    onState: (state) => {
      window.clearTimeout(backTimer);
      if (state === "lost") {
        setLine("lost");
        return;
      }
      if (document.querySelector(".live-lost") === null) return;
      setLine("back");
      backTimer = window.setTimeout(() => setLine(null), BACK_MS);
    },
    stop: () => window.clearTimeout(backTimer),
  };
}

/**
 * Keeps the stage page current while it is open (L-K 4.2): the production is read again when something changed (at most
 * once in 500 ms), the page is drawn again only when what it shows changed, and a page with words being typed is not drawn
 * over: it says the stage has a new version and keeps the words. Who else is on the stage, and the connection when it is lost and
 * when it is back, are said on the page. It lets go of the page before it, and of itself with the page's `signal`.
 */
export function holdLive(page: LivePage): void {
  letGo?.();
  const frameJson = JSON.stringify(page.frame);
  const lines = connectionLines();
  const onState = lines.onState;
  const onPresence = (viewers: readonly LiveViewer[]): void => {
    document.querySelectorAll('[data-screen="stage"] .stage-head > .presence').forEach((line) => line.remove());
    const words = presenceWords(viewers, page.stageId);
    if (words !== null) document.querySelector('[data-screen="stage"] .stage-head > .stage-status')?.after(h("p", { class: "presence" }, words));
  };
  const newVersion = newVersionNotice;
  const deferred = deferredNotice;
  const env = browserLiveEnv(page.csrfToken);
  const check = async (viewNamed: boolean): Promise<void> => {
    const outcome = await checkPage(page, frameJson, pageCheckUi({
      keptWordsWaiting: () => keptWordsWaiting(keptKey(page.productionId, page.stageId)),
      recheckWhenSettled: () => recheck.queue(),
      recheckWhenIdle: () => idle.queue(),
      deferred,
      newVersion,
    }), viewNamed);
    afterCheck(outcome, retry.queue);
  };
  // One read at a time and at most one in 500 ms; a change that arrives while a read runs queues one more after it, so none is lost.
  const refresh = coalescedRefresh({ read: check, gapMs: REREAD_MS, after: env.after });
  // A change that arrived while a refused pin's words were waiting to be put back is looked at again once they are, or the wait ends.
  const recheck = oneRecheck((run) => whenKeptWordsSettle(keptKey(page.productionId, page.stageId), env.after, run), () => refresh.touch(true));
  // A change held back because a person had words, a choice or a field, or a recording was playing, is looked at again when none of them holds it
  // any more: the event that brought it has been used up, and no other may come. The page's notice stays until a read settles it.
  const idle = oneRecheck((run) => whenReleased(env.after, run), () => refresh.touch(true));
  // A read that failed is read again at the live feed's own poll cadence, and the notice stays: the event that asked for it is used up, and an
  // otherwise healthy stream may deliver nothing else.
  const retry = oneRecheck((run) => env.after(LIVE_POLL_MS, run), () => refresh.touch(true));
  const onChange = (event: LiveEvent): void => refresh.touch(event.stages === "all" || event.stages.includes(page.stageId));

  const live = startLive(page.productionId, {
    onChange, onPresence, onState,
    onReset: () => refresh.touch(true),
  }, browserLiveEnv(page.csrfToken), { after: page.baseline });
  live.setStage(page.stageId);
  const stop = (): void => {
    live.stop();
    refresh.stop();
    lines.stop();
    recheck.cancel();
    idle.cancel();
    retry.cancel();
    if (letGo === stop) letGo = null;
  };
  letGo = stop;
  page.signal.addEventListener("abort", stop, { once: true });
}
