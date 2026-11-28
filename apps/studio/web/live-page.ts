import type { StudioProductionFrameView, StudioStageView } from "./api.ts";
import { h } from "./dom.ts";
import { browserLiveEnv, coalescedRefresh, presenceWords, startLive, type LiveEvent, type LiveState, type LiveViewer } from "./live.ts";
import { keptKey, keptWordsWaiting, whenKeptWordsSettle } from "./player/kept-words.ts";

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
  /** Draws the page again from fresh reads. It settles when the page has been drawn (or the draw was dropped), so a refresh can wait on it. */
  readonly redraw: () => Promise<void>;
}

/** What the page check asks of the page it holds, apart from the reads. */
export interface PageCheckUi {
  /** Whether a person has typed words into the stage page, which a redraw would take out. */
  readonly typedWords: () => boolean;
  /** Whether words a refused pin kept are waiting for the player of the reread to put them back, so no field shows them yet. */
  readonly keptWordsWaiting: () => boolean;
  /** Asks for one more look at the page when those words are put back or the wait for them ends. Asking again while one is queued does nothing. */
  readonly recheckWhenSettled: () => void;
  /** Says the stage has a new version, beside the words being typed. */
  readonly newVersion: (version: number | null) => void;
}

/**
 * One look at whether the page still shows what the server says: reads the frame (and the stage when the change named it), and draws the
 * page again only when something it shows changed and no words are being typed. It does not return until that redraw has settled: the
 * refresh that runs it counts it as still reading, so a second redraw never starts while the first is drawing, and one that arrived in the
 * meantime is read once after it.
 */
export async function checkPage(page: LivePage, frameJson: string, ui: PageCheckUi, viewNamed: boolean): Promise<void> {
  if (page.signal.aborted) return;
  try {
    const [frame, view] = await Promise.all([page.readFrame(), viewNamed ? page.readView() : Promise.resolve(null)]);
    if (page.signal.aborted) return;
    const viewChanged = view !== null && view.viewDigest !== page.view.viewDigest;
    if (!viewChanged && JSON.stringify(frame) === frameJson) return;
    if (ui.typedWords()) {
      if (viewChanged) ui.newVersion(view.version);
      return;
    }
    if (ui.keptWordsWaiting()) {
      // Nothing shows the words yet, and a redraw would take them out. Look again when they are put back or the wait for them ends: no other
      // change may arrive to prompt it, and the page would be left showing a stage that has moved on.
      ui.recheckWhenSettled();
      return;
    }
    await page.redraw();
  } catch {
    // A read that failed says nothing about the page: the connection says so when it is lost.
  }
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

/** The field a person is typing in on the stage page, when it holds words. */
function typedField(): HTMLTextAreaElement | null {
  const field = document.querySelector<HTMLTextAreaElement>('[data-screen="stage"] textarea');
  return field !== null && field.value.trim() !== "" ? field : null;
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
  const newVersion = (version: number | null): void => {
    const field = typedField();
    if (field === null || version === null) return;
    const words = `This stage has a new version. Your text is kept: check it against version ${version} before you send it.`;
    const kept = document.querySelector(".live-new-version");
    if (kept !== null) kept.textContent = words;
    else (field.closest("form") ?? field).after(h("p", { class: "status-line live-new-version", role: "status" }, words));
  };
  const env = browserLiveEnv(page.csrfToken);
  const check = (viewNamed: boolean): Promise<void> => checkPage(page, frameJson, {
    typedWords: () => typedField() !== null,
    keptWordsWaiting: () => keptWordsWaiting(keptKey(page.productionId, page.stageId)),
    recheckWhenSettled: () => recheck.queue(),
    newVersion,
  }, viewNamed);
  // One read at a time and at most one in 500 ms; a change that arrives while a read runs queues one more after it, so none is lost.
  const refresh = coalescedRefresh({ read: check, gapMs: REREAD_MS, after: env.after });
  // A change that arrived while a refused pin's words were waiting to be put back is looked at again once they are, or the wait ends.
  const recheck = oneRecheck((run) => whenKeptWordsSettle(keptKey(page.productionId, page.stageId), env.after, run), () => refresh.touch(true));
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
    if (letGo === stop) letGo = null;
  };
  letGo = stop;
  page.signal.addEventListener("abort", stop, { once: true });
}
