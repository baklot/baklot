import { describe, expect, test } from "bun:test";
import type { StudioProductionFrameView, StudioStageView } from "../web/api.ts";
import { checkPage, type LivePage } from "../web/live-page.ts";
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
      read: (viewNamed) => checkPage(live, JSON.stringify(live.frame), { typedWords: () => typing, newVersion: () => { log.newVersion++; } }, viewNamed),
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
