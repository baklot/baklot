import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { LAZY_SHEET_DEADLINE_MS, LazySheetTimeout, lazySheet } from "../web/lazy-sheet.ts";

/** A `<link>` as the loader uses one: attributes it sets, listeners it adds, and removal from the head. */
class FakeLink {
  rel = "";
  href = "";
  removed = false;
  readonly listeners = new Map<string, () => void>();
  addEventListener(type: string, listener: () => void): void {
    this.listeners.set(type, listener);
  }
  remove(): void {
    this.removed = true;
  }
  fire(type: "load" | "error"): void {
    this.listeners.get(type)?.();
  }
}

interface FakeTimer { readonly at: number; readonly run: () => void }

/** A document, and timers a test moves: nothing here waits for real time. */
const world = {
  links: [] as FakeLink[],
  timers: new Map<number, FakeTimer>(),
  now: 0,
  nextId: 1,
  advance(ms: number): void {
    const target = world.now + ms;
    for (;;) {
      const due = [...world.timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (due === undefined) break;
      world.now = due[1].at;
      world.timers.delete(due[0]);
      due[1].run();
    }
    world.now = target;
  },
};

const real = { document: globalThis.document, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };

beforeEach(() => {
  world.links = [];
  world.timers = new Map();
  world.now = 0;
  Object.assign(globalThis, {
    document: {
      createElement: () => {
        const link = new FakeLink();
        world.links.push(link);
        return link;
      },
      head: { append: () => undefined },
    },
    setTimeout: (run: () => void, ms: number) => {
      const id = world.nextId++;
      world.timers.set(id, { at: world.now + ms, run });
      return id;
    },
    clearTimeout: (id: number) => void world.timers.delete(id),
  });
});

afterEach(() => {
  Object.assign(globalThis, real);
});

const outcome = async (promise: Promise<void>): Promise<"settled" | "rejected" | "pending"> => {
  let state: "settled" | "rejected" | "pending" = "pending";
  promise.then(() => { state = "settled"; }, () => { state = "rejected"; });
  for (let turn = 0; turn < 6; turn++) await Promise.resolve();
  return state;
};

/** The whole life of one loader: it stalls, its deadline removes the link, a retry loads, and the loaded sheet is kept. */
async function life(load: () => Promise<void>, url: string): Promise<void> {
  const first = load();
  expect(world.links).toHaveLength(1);
  expect(world.links[0]).toMatchObject({ rel: "stylesheet", href: url });
  expect(load()).toBe(first);
  expect(world.links).toHaveLength(1);
  // A request that never answers: pending until the deadline, then rejected with its link removed.
  world.advance(LAZY_SHEET_DEADLINE_MS - 1);
  expect(await outcome(first)).toBe("pending");
  expect(world.links[0]!.removed).toBe(false);
  world.advance(1);
  expect(await outcome(first)).toBe("rejected");
  expect(world.links[0]!.removed).toBe(true);
  expect(world.timers.size).toBe(0);
  // The failed attempt is not kept: a later page asks again, and a late answer to the first cannot settle the second.
  const second = load();
  expect(second).not.toBe(first);
  expect(world.links).toHaveLength(2);
  world.links[0]!.fire("load");
  expect(await outcome(second)).toBe("pending");
  world.links[1]!.fire("load");
  expect(await outcome(second)).toBe("settled");
  expect(world.timers.size).toBe(0);
  // A sheet that loaded is kept for good, and its deadline never fires.
  expect(load()).toBe(second);
  world.advance(LAZY_SHEET_DEADLINE_MS * 3);
  expect(world.links).toHaveLength(2);
  expect(world.links[1]!.removed).toBe(false);
}

describe("a lazy stylesheet", () => {
  test("an error rejects at once, removes the link, and is asked for again next time", async () => {
    const load = lazySheet("/l-x.css", "X");
    const first = load();
    world.links[0]!.fire("error");
    expect(await outcome(first)).toBe("rejected");
    expect(world.links[0]!.removed).toBe(true);
    expect(world.timers.size).toBe(0);
    const second = load();
    expect(world.links).toHaveLength(2);
    world.links[1]!.fire("load");
    expect(await outcome(second)).toBe("settled");
  });

  test("the deadline is a failure of the sheet, with its own message, not of the page", async () => {
    const load = lazySheet("/l-x.css", "Workspace", 50);
    const stalled = load();
    const rejection = stalled.then(() => "loaded", (error: Error) => [error instanceof LazySheetTimeout, error.message]);
    world.advance(50);
    expect(await rejection).toEqual([true, "Workspace stylesheet did not load in time"]);
    // A sheet that is gone is another failure, which a page may treat as a stale tab.
    const gone = lazySheet("/l-y.css", "Y")();
    const reason = gone.then(() => "loaded", (error: Error) => error instanceof LazySheetTimeout);
    world.links.at(-1)!.fire("error");
    expect(await reason).toBe(false);
  });

  test("each of the four loaders on its own sheet: stall, deadline, retry, kept", async () => {
    const urls = {
      STUDIO_BOARD_STYLESHEET_URL: "/l-board-test.css",
      STUDIO_CHECKS_STYLESHEET_URL: "/l-g-test.css",
      STUDIO_SHARED_STYLESHEET_URL: "/l-assets-test.css",
      STUDIO_WORKSPACE_STYLESHEET_URL: "/l-workspace-test.css",
    };
    Object.assign(globalThis, urls);
    const loaders: readonly [string, () => Promise<{ readonly [name: string]: () => Promise<void> }>, string, string][] = [
      ["board", () => import("../web/board-styles.ts"), "loadBoardStyles", urls.STUDIO_BOARD_STYLESHEET_URL],
      ["checks", () => import("../web/checks-styles.ts"), "loadChecksStyles", urls.STUDIO_CHECKS_STYLESHEET_URL],
      ["shared", () => import("../web/shared-styles.ts"), "loadSharedStyles", urls.STUDIO_SHARED_STYLESHEET_URL],
      ["workspace", () => import("../web/workspace-styles.ts"), "loadWorkspaceStyles", urls.STUDIO_WORKSPACE_STYLESHEET_URL],
    ];
    for (const [, open, name, url] of loaders) {
      world.links = [];
      world.timers = new Map();
      const module = await open();
      await life(module[name]!, url);
    }
    for (const key of Object.keys(urls)) Reflect.deleteProperty(globalThis, key);
  });
});
