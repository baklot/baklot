import { describe, expect, test } from "bun:test";
import type { StudioProductionFrameView, StudioStageView } from "../web/api.ts";
import { checkPage, oneRecheck, type LivePage } from "../web/live-page.ts";
import { keptKey, keptWordsWaiting, leaveKept, takeKept, whenKeptWordsSettle, KEPT_WAIT_MS } from "../web/player/kept-words.ts";
import { coalescedRefresh } from "../web/live.ts";
import { RenderOrder } from "../web/render-order.ts";

const flush = async (): Promise<void> => {
  for (let turn = 0; turn < 8; turn++) await Promise.resolve();
};

/** A clock a test moves: timers run in order as it advances, and what they release is settled before the next one. */
function clock() {
  let now = 0;
  const timers: { at: number; run: () => void; live: boolean }[] = [];
  const after = (ms: number, run: () => void): (() => void) => {
    const timer = { at: now + ms, run, live: true };
    timers.push(timer);
    return () => { timer.live = false; };
  };
  return {
    after,
    sleep: (ms: number) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      after(ms, resolve);
      return promise;
    },
    now: () => now,
    pending: () => timers.filter((timer) => timer.live).length,
    async advance(ms: number): Promise<void> {
      const target = now + ms;
      for (;;) {
        const next = timers.filter((timer) => timer.live && timer.at <= target).sort((a, b) => a.at - b.at)[0];
        if (next === undefined) break;
        next.live = false;
        now = next.at;
        next.run();
        await flush();
      }
      now = target;
      await flush();
    },
  };
}

const frameOf = (title: string) => ({ title }) as unknown as StudioProductionFrameView;
const viewOf = (viewDigest: string) => ({ viewDigest, version: 2 }) as unknown as StudioStageView;

describe("a page that is kept current by live changes", () => {
  /**
   * A page whose redraw reads for `readMs` before it draws, as the stage render does, and draws only if it is still the render of its route
   * that began last. The server always says something new, so every check finds the page out of date.
   */
  function page(readMs: number, typing = false) {
    const c = clock();
    const route = new AbortController();
    const order = new RenderOrder();
    const log = { started: 0, drawn: 0, inFlight: 0, overlapped: 0, newVersion: 0 };
    const live: LivePage = {
      signal: route.signal, csrfToken: "csrf", productionId: "p", stageId: "storyboard", view: viewOf("seen"), frame: frameOf("seen"), baseline: null,
      readFrame: async () => frameOf("changed"), readView: async () => viewOf("changed"),
      redraw: async () => {
        const turn = order.begin(route.signal);
        if (turn === null) return;
        log.started++;
        log.inFlight++;
        if (log.inFlight > 1) log.overlapped++;
        await c.sleep(readMs);
        log.inFlight--;
        if (turn.current()) log.drawn++;
      },
    };
    const refresh = coalescedRefresh({
      gapMs: 500, after: c.after,
      read: async (viewNamed) => void await checkPage(live, JSON.stringify(live.frame), { typedWords: () => typing, keptWordsWaiting: () => false, recheckWhenSettled: () => undefined, newVersion: () => { log.newVersion++; } }, viewNamed),
    });
    return { c, refresh, log, route };
  }

  test("sustained live changes still end with a drawn page, and a drawn page appears while they keep arriving", async () => {
    // A change every 100 ms for ten seconds, while a redraw takes 1.5 s to read: faster than the page can be redrawn.
    const { c, refresh, log } = page(1500);
    let drawnWhileChanging = 0;
    for (let tick = 0; tick < 100; tick++) {
      refresh.touch(true);
      await c.advance(100);
      if (tick === 80) drawnWhileChanging = log.drawn;
    }
    // The page kept up with the stream: it drew while changes were still arriving, not only once they stopped.
    expect(drawnWhileChanging).toBeGreaterThan(0);
    await c.advance(10_000);
    expect(log.drawn).toBeGreaterThan(0);
    // Never two renders reading at once: each began after the one before it had drawn, so each was allowed to draw.
    expect(log.overlapped).toBe(0);
    expect(log.drawn).toBe(log.started);
  });

  test("a change that arrives while the redraw is still reading is checked once after it, not alongside it", async () => {
    const { c, refresh, log } = page(2000);
    refresh.touch(true);
    await c.advance(500);
    expect(log.started).toBe(1);
    refresh.touch(true);
    refresh.touch(true);
    await c.advance(1000);
    expect(log.started).toBe(1);
    await c.advance(1000);
    expect(log.drawn).toBe(1);
    await c.advance(500);
    expect(log.started).toBe(2);
    await c.advance(2000);
    expect(log.drawn).toBe(2);
    await c.advance(60_000);
    expect(log.started).toBe(2);
  });

  test("a page with words being typed is not drawn over, however many changes arrive", async () => {
    const { c, refresh, log } = page(1500, true);
    for (let tick = 0; tick < 20; tick++) {
      refresh.touch(true);
      await c.advance(500);
    }
    expect(log.started).toBe(0);
    expect(log.newVersion).toBeGreaterThan(0);
  });

  test("a page whose route was left is not drawn", async () => {
    const { c, refresh, log, route } = page(1500);
    refresh.touch(true);
    await c.advance(500);
    expect(log.started).toBe(1);
    route.abort();
    await c.advance(1500);
    expect(log.drawn).toBe(0);
    refresh.touch(true);
    await c.advance(5000);
    expect(log.started).toBe(1);
  });
});

describe("a live change that arrives while a refused pin's words wait to be put back", () => {
  let stages = 0;
  /**
   * A page held as the live page holds it: the check, the one recheck it may queue, and the route's end taking both back. The server always says
   * the stage moved on. `typed` is what the stage page's text field holds: empty until the player of the reread has put the words back.
   */
  function kept() {
    const c = clock();
    const route = new AbortController();
    const key = keptKey("p", `stage-${++stages}`);
    const log = { redraws: 0, newVersion: 0 };
    const state = { typed: false, gate: Promise.resolve() };
    const live: LivePage = {
      signal: route.signal, csrfToken: "csrf", productionId: "p", stageId: "storyboard", view: viewOf("seen"), frame: frameOf("seen"), baseline: null,
      readFrame: async () => frameOf("changed"), readView: async () => { await state.gate; return viewOf("changed"); },
      redraw: async () => { log.redraws++; },
    };
    const recheck = oneRecheck((run) => whenKeptWordsSettle(key, c.after, run, c.now), () => refresh.touch(true));
    const refresh = coalescedRefresh({
      gapMs: 500, after: c.after,
      read: async (viewNamed) => void await checkPage(live, JSON.stringify(live.frame), {
        typedWords: () => state.typed,
        keptWordsWaiting: () => keptWordsWaiting(key, c.now()),
        recheckWhenSettled: () => recheck.queue(),
        newVersion: () => { log.newVersion++; },
      }, viewNamed),
    });
    const stop = (): void => { refresh.stop(); recheck.cancel(); };
    route.signal.addEventListener("abort", stop, { once: true });
    const leave = () => leaveKept(key, { frame: 0, draft: { body: "kept words", anchor: null }, at: c.now() });
    return { c, refresh, log, state, key, route, leave, stop };
  }

  test("a lone change while the words wait, and they never come back, ends with the page drawn once the wait is over", async () => {
    const { c, refresh, log, leave } = kept();
    leave();
    await c.advance(1000);
    refresh.touch(true);
    await c.advance(1000);
    // The words are waiting: nothing is drawn over them, and the page says nothing yet.
    expect(log.redraws).toBe(0);
    // Other changes in the meantime do not queue more than the one look.
    refresh.touch(true);
    refresh.touch(true);
    await c.advance(KEPT_WAIT_MS - 3000);
    expect(log.redraws).toBe(0);
    // The wait is over and nothing put the words back: the page is looked at again and drawn.
    await c.advance(2000);
    expect(log.redraws).toBe(1);
    await c.advance(120_000);
    expect(log.redraws).toBe(1);
    expect(c.pending()).toBe(0);
  });

  test("a page let go of while a check is still reading: the check resumes and arms no timer, and draws nothing", async () => {
    const { c, refresh, log, state, leave, stop } = kept();
    leave();
    // The stage read is slow: the check is in it when the page is let go of (a redraw of the same route stops the old page without aborting the route).
    const open = Promise.withResolvers<void>();
    state.gate = open.promise;
    refresh.touch(true);
    await c.advance(500);
    stop();
    expect(c.pending()).toBe(0);
    // The read returns: the page is out of date and the words still wait, so the check asks for its recheck. Nothing may arm.
    open.resolve();
    await c.advance(0);
    expect(c.pending()).toBe(0);
    await c.advance(120_000);
    expect(log.redraws).toBe(0);
    expect(log.newVersion).toBe(0);
    expect(c.pending()).toBe(0);
  });

  test("a lone change while the words wait, and they are put back, ends with the new-version notice beside them and no redraw", async () => {
    const { c, refresh, log, state, leave, key } = kept();
    leave();
    await c.advance(1000);
    refresh.touch(true);
    await c.advance(1000);
    expect(log.newVersion).toBe(0);
    // The player of the reread mounts and puts the words back into its field.
    await c.advance(3000);
    state.typed = true;
    takeKept(key);
    await c.advance(1000);
    expect(log.newVersion).toBe(1);
    expect(log.redraws).toBe(0);
    await c.advance(120_000);
    expect(log.newVersion).toBe(1);
    expect(c.pending()).toBe(0);
  });

  test("a recheck still waiting when the route is left runs nothing and leaves no timer behind", async () => {
    const { c, refresh, log, route, leave } = kept();
    leave();
    refresh.touch(true);
    await c.advance(1000);
    expect(c.pending()).toBeGreaterThan(0);
    route.abort();
    expect(c.pending()).toBe(0);
    await c.advance(120_000);
    expect(log.redraws).toBe(0);
    expect(log.newVersion).toBe(0);
  });

  test("no words kept means no wait: a change is drawn at once", async () => {
    const { c, refresh, log } = kept();
    refresh.touch(true);
    await c.advance(500);
    expect(log.redraws).toBe(1);
  });

  test("one recheck is armed however often it is asked for, and again once it has run", async () => {
    const c = clock();
    let armed = 0;
    let ran = 0;
    const recheck = oneRecheck((run) => { armed++; return c.after(100, run); }, () => { ran++; });
    recheck.queue();
    recheck.queue();
    recheck.queue();
    expect(armed).toBe(1);
    await c.advance(100);
    expect(ran).toBe(1);
    recheck.queue();
    expect(armed).toBe(2);
    recheck.cancel();
    await c.advance(100);
    expect(ran).toBe(1);
  });
});

describe("the owner's Check the cut again, which the view digest does not cover", () => {
  const OFFERED = { state: "offered", digest: `sha256:${"a1".repeat(32)}`, line: "Studio updated the check for this cut. You can run it again at no charge." };
  // The same digest: only the state tells the two apart.
  const BUSY = { state: "busy", digest: OFFERED.digest, line: "Other work on this production must finish before the cut can be checked again." };
  const RENEWED = { ...OFFERED, digest: `sha256:${"c3".repeat(32)}` };
  const owner = (recheck?: object, viewDigest = "same"): StudioStageView =>
    ({ viewDigest, version: 2, viewer: { kind: "owner" }, ...(recheck === undefined ? {} : { recheck }) }) as unknown as StudioStageView;

  /** What one check answered, and what it asked of the page. */
  interface Checked { readonly outcome: "settled" | "held" | "failed"; readonly redraws: number; readonly newVersion: number; readonly deferred: number; readonly idle: number }

  /** One check of a page drawn from `shown`, while the server answers `fresh` and the same frame. */
  async function check(shown: StudioStageView, fresh: StudioStageView, typing = false): Promise<Checked> {
    const log = { redraws: 0, newVersion: 0, deferred: 0, idle: 0 };
    const page: LivePage = {
      signal: new AbortController().signal, csrfToken: "csrf", productionId: "p", stageId: "cut-review", view: shown, frame: frameOf("same"), baseline: null,
      readFrame: async () => frameOf("same"), readView: async () => fresh,
      redraw: async () => { log.redraws++; },
    };
    const outcome = await checkPage(page, JSON.stringify(page.frame), {
      typedWords: () => typing, keptWordsWaiting: () => false, recheckWhenSettled: () => undefined,
      recheckWhenIdle: () => { log.idle++; }, deferred: () => { log.deferred++; }, newVersion: () => { log.newVersion++; },
    }, true);
    return { outcome, ...log };
  }
  const drawn: Checked = { outcome: "settled", redraws: 1, newVersion: 0, deferred: 0, idle: 0 };
  const left: Checked = { outcome: "settled", redraws: 0, newVersion: 0, deferred: 0, idle: 0 };

  test("an offer that goes busy, one renewed with a new digest, and a busy line whose offer comes back, each draw the page once", async () => {
    expect(await check(owner(OFFERED), owner(BUSY))).toEqual(drawn);
    expect(await check(owner(OFFERED), owner(RENEWED))).toEqual(drawn);
    expect(await check(owner(BUSY), owner(RENEWED))).toEqual(drawn);
  });

  test("an offer taken away, and one that appears, each draw the page once", async () => {
    expect(await check(owner(OFFERED), owner())).toEqual(drawn);
    expect(await check(owner(), owner(OFFERED))).toEqual(drawn);
  });

  test("an unchanged offer, or none on either side, draws nothing", async () => {
    expect(await check(owner(OFFERED), owner({ ...OFFERED }))).toEqual(left);
    expect(await check(owner(), owner())).toEqual(left);
  });

  test("an offer that changes under typed words is held as a changed page, and only a new view is said as a new version", async () => {
    expect(await check(owner(OFFERED), owner(BUSY), true)).toEqual({ outcome: "held", redraws: 0, newVersion: 0, deferred: 1, idle: 1 });
    expect(await check(owner(OFFERED), owner(BUSY, "moved"), true)).toEqual({ outcome: "held", redraws: 0, newVersion: 1, deferred: 0, idle: 1 });
  });
});
