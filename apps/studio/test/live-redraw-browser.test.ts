import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright";
import { openBrowserSession, type BrowserSession } from "../proof/browser.ts";

/**
 * What a live refresh does to a person using the stage page. A refresh draws the page again, which replaces every control
 * (main.ts `show`, live-page.ts `checkPage`). Each test draws a page with the client's own code, draws it again, and looks at what
 * the person has: keyboard focus on the same control, and on the region or heading, never a guessed control, when it cannot be proven;
 * focus outside the region left alone; words, a choice or a field in use not drawn over, and the refresh asked for again when they
 * are gone; a disclosure and the Phases drawer still open.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.join(here, "../web");
const TIMEOUT_MS = 120_000;

const ENTRY = `
import { keepPlace } from ${JSON.stringify(path.join(WEB, "focus-carry.ts"))};
import { inUse, unsentChoice, watchTouched, whenReleased } from ${JSON.stringify(path.join(WEB, "live-guard.ts"))};
import { checkPage, liveRedraw, pageCheckUi } from ${JSON.stringify(path.join(WEB, "live-page.ts"))};
import { railIsOpen, reopenRail } from ${JSON.stringify(path.join(WEB, "frame/rail.ts"))};
Object.assign(globalThis, { keepPlace, inUse, unsentChoice, watchTouched, whenReleased, checkPage, liveRedraw, pageCheckUi, railIsOpen, reopenRail });
`;

let session: BrowserSession;
let client = "";
const opened: Page[] = [];

beforeAll(async () => {
  const built = await Bun.build({ entrypoints: ["/live-redraw-entry.ts"], files: { "/live-redraw-entry.ts": ENTRY }, target: "browser", format: "iife" });
  const output = built.outputs[0];
  if (!built.success || output === undefined) throw new Error(`could not build the client modules: ${built.logs.join("; ")}`);
  client = await output.text();
  session = await openBrowserSession({});
}, TIMEOUT_MS);

afterAll(async () => {
  await session?.close();
}, TIMEOUT_MS);

afterEach(async () => {
  await Promise.all(opened.splice(0).map((page) => page.close()));
});

const STYLE = "<style>:focus-visible{outline:3px solid #000}button,textarea,select,input{display:block;min-width:44px;min-height:44px}</style>";

/** A page of its own, with the client's modules loaded. */
async function open(body: string): Promise<Page> {
  const page = await session.context.newPage();
  opened.push(page);
  await page.setContent(`<!doctype html><html lang="en"><head>${STYLE}</head><body>${body}</body></html>`);
  await page.addScriptTag({ content: client });
  return page;
}

/** What holds focus, in words a test can compare. */
const focused = (page: Page): Promise<string> => page.evaluate(() => {
  const active = document.activeElement;
  return active === null || active === document.body ? "body" : `${active.tagName.toLowerCase()}:${active.getAttribute("data-focus-key") ?? active.getAttribute("aria-label") ?? active.textContent?.trim().slice(0, 20)}`;
});

/** Draws `main` again as new nodes from `html`, as a live refresh does, and answers where focus went. */
const redraw = (page: Page, html: string): Promise<string> => page.evaluate((next) => {
  const main = document.querySelector("main") as HTMLElement;
  const g = globalThis as unknown as { keepPlace: (root: HTMLElement, draw: () => void, reopen?: () => void) => string; railIsOpen: () => boolean; reopenRail: () => void };
  return g.keepPlace(main, () => {
    const holder = document.createElement("div");
    holder.innerHTML = next;
    main.replaceChildren(...Array.from(holder.childNodes));
  }, g.railIsOpen() ? g.reopenRail : undefined);
}, html);

const CONTROLS = '<h1 tabindex="-1">Storyboard</h1><section aria-label="Notes"><button>One</button><button>Two</button><button>Three</button></section>';
const note = (id: number): string => `<li><button data-action="note-withdraw" data-focus-key="note-withdraw:${id}">Withdraw</button></li>`;
const noteList = (...ids: number[]): string => `<h1 tabindex="-1">Storyboard</h1><section aria-label="Notes"><ol>${ids.map(note).join("")}</ol></section>`;

describe("focus across a live redraw", () => {
  test("focus on a control that is the same one lands on the new control, and one Tab goes on from it", async () => {
    const page = await open(`<header><button>Sign out</button></header><main>${CONTROLS}</main>`);
    await page.focus("main button:nth-of-type(2)");
    await page.evaluate(() => { (window as unknown as { old: Element }).old = document.activeElement as Element; });
    expect(await redraw(page, CONTROLS)).toBe("same");
    expect(await page.evaluate(() => (window as unknown as { old: Element }).old.isConnected)).toBe(false);
    expect(await focused(page)).toBe("button:Two");
    await page.keyboard.press("Tab");
    expect(await focused(page)).toBe("button:Three");
  }, TIMEOUT_MS);

  test("a keyed control is the same control when another record arrives above it, and never another record's (finding 1)", async () => {
    const page = await open(`<main>${noteList(1, 2)}</main>`);
    await page.focus('[data-focus-key="note-withdraw:1"]');
    expect(await redraw(page, noteList(3, 1, 2))).toBe("same");
    expect(await focused(page)).toBe("button:note-withdraw:1");
  }, TIMEOUT_MS);

  test("controls that look alike and carry no key are not guessed at: focus goes to the region, never to a button (finding 1)", async () => {
    const same = (n: number): string => `<h1 tabindex="-1">Storyboard</h1><section aria-label="Notes">${"<button>Withdraw</button>".repeat(n)}</section>`;
    const page = await open(`<main>${same(2)}</main>`);
    await page.focus("main button >> nth=1");
    expect(await redraw(page, same(3))).toBe("region:unknown");
    expect(await focused(page)).toBe("section:Notes");
    await page.focus("main button >> nth=2");
    expect(await redraw(page, same(1))).toBe("region:unknown");
    expect(await focused(page)).toBe("section:Notes");
  }, TIMEOUT_MS);

  test("a keyed control that is gone goes to its region, and says it is gone", async () => {
    const page = await open(`<main>${noteList(1, 2)}</main>`);
    await page.focus('[data-focus-key="note-withdraw:2"]');
    expect(await redraw(page, noteList(1))).toBe("region:gone");
    expect(await focused(page)).toBe("section:Notes");
  }, TIMEOUT_MS);

  test("a region that is gone goes to the page heading, never the body", async () => {
    const page = await open(`<main>${CONTROLS}</main>`);
    await page.focus("main button:nth-of-type(2)");
    expect(await redraw(page, '<h1 tabindex="-1">Storyboard</h1><p>Nothing to do here.</p>')).toBe("heading:gone");
    expect(await focused(page)).toBe("h1:Storyboard");
  }, TIMEOUT_MS);

  test("a link is the same link by its destination, whatever words it carries (finding 6)", async () => {
    const rail = (word: string): string => `<nav aria-label="Phases"><a href="/studio/p/brief"><span class="visually-hidden">${word}</span>Brief</a><a href="/studio/p/storyboard"><span>${word}</span>Storyboard</a></nav>`;
    const page = await open(`<main>${rail("Not started")}</main>`);
    await page.focus('a[href$="storyboard"]');
    expect(await redraw(page, rail("Waiting on you"))).toBe("same");
    expect(await focused(page)).toBe("a:Waiting on youStoryb");
  }, TIMEOUT_MS);

  test("focus outside the page is not moved, and a page drawn with focus elsewhere takes none", async () => {
    const page = await open(`<header><button>Sign out</button></header><main>${CONTROLS}</main>`);
    await page.focus("header button");
    expect(await redraw(page, CONTROLS)).toBe("none");
    expect(await focused(page)).toBe("button:Sign out");
    await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    await redraw(page, CONTROLS);
    expect(await focused(page)).toBe("body");
  }, TIMEOUT_MS);

  test("a disclosure the person opened is still open after the draw", async () => {
    const details = '<details><summary>Workspace</summary><a href="#x">Library</a></details><details><summary>Checkpoints</summary><a href="#y">Gates</a></details>';
    const page = await open(`<main>${details}</main>`);
    await page.evaluate(() => { (document.querySelectorAll("details")[1] as HTMLDetailsElement).open = true; });
    await page.focus("summary >> nth=1");
    await redraw(page, details);
    expect(await page.evaluate(() => Array.from(document.querySelectorAll("details")).map((element) => element.open))).toEqual([false, true]);
    expect(await focused(page)).toBe("summary:Checkpoints");
  }, TIMEOUT_MS);

  test("the Phases drawer that was open is open again, with focus back on the link inside it (finding 5)", async () => {
    const shell = (open: boolean): string => `<nav id="rail" class="${open ? "open" : ""}" aria-label="Phases"><a href="/studio/p/brief">Brief</a><a href="/studio/p/storyboard">Storyboard</a></nav>`;
    const page = await open(`<header><button class="phase-toggle" aria-expanded="true">Phases</button></header><main>${shell(true)}</main>`);
    await page.focus('a[href$="storyboard"]');
    expect(await redraw(page, shell(false))).toBe("same");
    expect(await page.evaluate(() => document.getElementById("rail")?.classList.contains("open"))).toBe(true);
    expect(await page.evaluate(() => document.querySelector(".phase-toggle")?.getAttribute("aria-expanded"))).toBe("true");
    expect(await focused(page)).toBe("a:Storyboard");
  }, TIMEOUT_MS);

  test("each draw writes where focus went, and a draw that did not carry it is counted as missed", async () => {
    const page = await open(`<main>${noteList(1, 2)}</main>`);
    await page.focus('[data-focus-key="note-withdraw:1"]');
    await redraw(page, noteList(1, 2));
    expect(await page.evaluate(() => document.querySelector("main")?.getAttribute("data-focus-carry"))).toBe("same");
    expect(await page.evaluate(() => document.querySelector("main")?.getAttribute("data-focus-missed"))).toBeNull();
    await redraw(page, noteList(1, 2));
    await page.focus('[data-focus-key="note-withdraw:2"]');
    await redraw(page, noteList(1));
    expect(await page.evaluate(() => document.querySelector("main")?.getAttribute("data-focus-carry"))).toBe("region:gone");
    expect(await page.evaluate(() => document.querySelector("main")?.getAttribute("data-focus-missed"))).toBeNull();
    await page.focus('[data-focus-key="note-withdraw:1"]');
    await redraw(page, '<h1 tabindex="-1">Storyboard</h1><section aria-label="Notes"><ol><li><button disabled data-focus-key="note-withdraw:1">Withdraw</button></li></ol></section>');
    expect(await page.evaluate(() => document.querySelector("main")?.getAttribute("data-focus-missed"))).toBe("1:region:unusable");
  }, TIMEOUT_MS);
});

describe("what a live refresh does not draw over", () => {
  interface Seen { drew: number; newVersion: number; deferred: number; idleAsked: number }

  /** Runs the page check as the browser page does, on a page whose frame has changed. `redraw` answers like the real one: drawn, or deferred. */
  async function refresh(page: Page, redrawAnswers: "drawn" | "deferred" = "drawn"): Promise<Seen> {
    return page.evaluate(async (answers) => {
      const g = globalThis as unknown as {
        checkPage: (page: unknown, frameJson: string, ui: unknown, viewNamed: boolean) => Promise<void>;
        pageCheckUi: (rest: unknown) => unknown;
      };
      const seen = { drew: 0, newVersion: 0, deferred: 0, idleAsked: 0 };
      const live = {
        signal: new AbortController().signal,
        view: { viewDigest: "a" },
        readFrame: async () => ({ changed: true }),
        readView: async () => ({ viewDigest: "b", version: 2 }),
        redraw: async () => {
          if (answers === "deferred") return "deferred";
          seen.drew += 1;
          return undefined;
        },
      };
      const ui = g.pageCheckUi({
        keptWordsWaiting: () => false, recheckWhenSettled: () => undefined,
        recheckWhenIdle: () => { seen.idleAsked += 1; }, deferred: () => { seen.deferred += 1; }, newVersion: () => { seen.newVersion += 1; },
      });
      await g.checkPage(live, JSON.stringify({ changed: false }), ui, true);
      return seen;
    }, redrawAnswers);
  }

  const STAGE = (inner: string): string => `<main id="main"><div id="work"><div data-screen="stage"><form>${inner}</form></div></div></main>`;
  const touch = (page: Page): Promise<unknown> => page.evaluate(() => (globalThis as unknown as { watchTouched: () => void }).watchTouched());

  test("words typed in a note are kept, and the refresh is asked for again (already safe: a text area with words in it)", async () => {
    const page = await open(STAGE('<textarea aria-label="Note"></textarea><button type="button">Send</button>'));
    await touch(page);
    await page.fill("textarea", "a note for the editor");
    expect(await refresh(page)).toEqual({ drew: 0, newVersion: 1, deferred: 0, idleAsked: 1 });
    expect(await page.inputValue("textarea")).toBe("a note for the editor");
  }, TIMEOUT_MS);

  test("a menu choice the person made is kept, and the page says it will update (fixed)", async () => {
    const page = await open(STAGE('<select aria-label="Pin to"><option value="none">Nothing</option><option value="shot">Shot 3</option></select>'));
    await touch(page);
    expect(await refresh(page)).toEqual({ drew: 1, newVersion: 0, deferred: 0, idleAsked: 0 });
    await page.selectOption("select", "shot");
    expect(await refresh(page)).toEqual({ drew: 0, newVersion: 1, deferred: 0, idleAsked: 1 });
    expect(await page.inputValue("select")).toBe("shot");
  }, TIMEOUT_MS);

  test("a typed text field and a radio the person chose are kept (fixed)", async () => {
    const page = await open(STAGE('<input aria-label="Guest" type="text"><label><input type="radio" name="standard" value="a">A</label><label><input type="radio" name="standard" value="b">B</label>'));
    await touch(page);
    await page.fill("input[type=text]", "Rowan");
    expect((await refresh(page)).drew).toBe(0);
    await page.fill("input[type=text]", "");
    await page.check('input[value="b"]');
    expect((await refresh(page)).drew).toBe(0);
    expect(await page.isChecked('input[value="b"]')).toBe(true);
  }, TIMEOUT_MS);

  test("a value the client itself set when it drew the page is not a person's choice, so the page still draws", async () => {
    const page = await open(STAGE('<label><input type="radio" name="standard" value="a">A</label><select aria-label="Pin to"><option value="x">X</option><option value="y">Y</option></select>'));
    await page.evaluate(() => {
      (globalThis as unknown as { watchTouched: () => void }).watchTouched();
      (document.querySelector("input[value=a]") as HTMLInputElement).checked = true;
      (document.querySelector("select") as HTMLSelectElement).value = "y";
    });
    expect(await refresh(page)).toEqual({ drew: 1, newVersion: 0, deferred: 0, idleAsked: 0 });
  }, TIMEOUT_MS);

  test("a field the person is in, even empty, is not drawn over, and the page says so (fixed)", async () => {
    const page = await open(STAGE('<select aria-label="Pin to"><option>Nothing</option><option>Shot 3</option></select><button type="button">Send</button>'));
    await touch(page);
    await page.focus("select");
    expect(await refresh(page)).toEqual({ drew: 0, newVersion: 0, deferred: 1, idleAsked: 1 });
  }, TIMEOUT_MS);

  test("a recording that is playing is not drawn over (fixed)", async () => {
    const page = await open(STAGE('<audio controls aria-label="Take"></audio>'));
    await page.evaluate(() => Object.defineProperty(document.querySelector("audio"), "paused", { value: false, configurable: true }));
    expect(await refresh(page)).toEqual({ drew: 0, newVersion: 0, deferred: 1, idleAsked: 1 });
    await page.evaluate(() => Object.defineProperty(document.querySelector("audio"), "paused", { value: true, configurable: true }));
    expect(await refresh(page)).toEqual({ drew: 1, newVersion: 0, deferred: 0, idleAsked: 0 });
  }, TIMEOUT_MS);

  test("a person who begins a choice while the redraw is reading is not overwritten: the commit point asks again (finding 2)", async () => {
    const page = await open(STAGE('<select aria-label="Pin to"><option value="none">Nothing</option><option value="shot">Shot 3</option></select>'));
    await touch(page);
    const result = await page.evaluate(async () => {
      const g = globalThis as unknown as { liveRedraw: (draw: (mayDraw: () => boolean) => Promise<void>) => Promise<unknown> };
      let replaced = 0;
      const answer = await g.liveRedraw(async (mayDraw) => {
        // The reads: the person chooses while they are in flight.
        const select = document.querySelector("select") as HTMLSelectElement;
        select.value = "shot";
        select.dispatchEvent(new Event("change", { bubbles: true }));
        await Promise.resolve();
        if (mayDraw()) replaced += 1;
      });
      return { answer, replaced, kept: (document.querySelector("select") as HTMLSelectElement).value };
    });
    expect(result).toEqual({ answer: "deferred", replaced: 0, kept: "shot" });
  }, TIMEOUT_MS);

  test("a redraw with nothing begun goes ahead, and says it did", async () => {
    const page = await open(STAGE('<select aria-label="Pin to"><option>Nothing</option></select>'));
    const result = await page.evaluate(async () => {
      const g = globalThis as unknown as { liveRedraw: (draw: (mayDraw: () => boolean) => Promise<void>) => Promise<unknown> };
      let replaced = 0;
      const answer = await g.liveRedraw(async (mayDraw) => { if (mayDraw()) replaced += 1; });
      return { answer: answer ?? "drawn", replaced };
    });
    expect(result).toEqual({ answer: "drawn", replaced: 1 });
  }, TIMEOUT_MS);
});

describe("a held refresh is asked for again when nothing holds it (finding 3)", () => {
  const STAGE = (inner: string): string => `<main id="main"><div data-screen="stage"><form>${inner}</form></div></main>`;

  /** Holds a refresh as the page does, with a clock the test drives, and answers whether it was released after each step. */
  async function held(page: Page, step: () => Promise<void> | void): Promise<{ before: boolean; after: boolean }> {
    await page.evaluate(() => {
      const w = window as unknown as { released: boolean; ticks: (() => void)[]; };
      w.released = false;
      w.ticks = [];
      const g = globalThis as unknown as { watchTouched: () => void; whenReleased: (after: (ms: number, run: () => void) => () => void, run: () => void) => () => void };
      g.whenReleased((_ms, run) => { w.ticks.push(run); return () => { w.ticks = w.ticks.filter((tick) => tick !== run); }; }, () => { w.released = true; });
    });
    const tick = (): Promise<boolean> => page.evaluate(() => {
      const w = window as unknown as { released: boolean; ticks: (() => void)[] };
      for (const run of [...w.ticks]) run();
      return w.released;
    });
    const before = await tick();
    await step();
    return { before, after: await tick() };
  }

  test("words typed and then cleared release it", async () => {
    const page = await open(STAGE('<textarea aria-label="Note"></textarea>'));
    await page.fill("textarea", "words");
    const first = await held(page, async () => undefined);
    expect(first).toEqual({ before: false, after: false });
    await page.fill("textarea", "");
    await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    expect(await page.evaluate(() => { const w = window as unknown as { ticks: (() => void)[]; released: boolean }; for (const run of [...w.ticks]) run(); return w.released; })).toBe(true);
  }, TIMEOUT_MS);

  test("a form the page resets itself after a success releases it, though no event says so", async () => {
    const page = await open(STAGE('<select id="guest"><option value="">Choose</option><option value="a">Ada</option></select><textarea aria-label="Record"></textarea>'));
    await page.evaluate(() => (globalThis as unknown as { watchTouched: () => void }).watchTouched());
    await page.selectOption("#guest", "a");
    await page.fill("textarea", "signed");
    const result = await held(page, () => page.evaluate(() => { (document.querySelector("form") as HTMLFormElement).reset(); (document.activeElement as HTMLElement).blur(); }));
    expect(result).toEqual({ before: false, after: true });
  }, TIMEOUT_MS);
});
