import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright";
import { openBrowserSession, type BrowserSession } from "../proof/browser.ts";

/**
 * What a live refresh does to a person using the stage page. A refresh draws the page again, which replaces every control
 * (main.ts `show`, live-page.ts `checkPage`). Each test draws a page with the client's own code, draws it again, and looks at what
 * the person has: keyboard focus on the equivalent control so the next Tab goes on from it, or on the nearest region when the
 * control is gone and never on the body; focus outside the region left alone; words, a choice or a field in use not drawn over; a
 * disclosure still open.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.join(here, "../web");
const TIMEOUT_MS = 120_000;

const ENTRY = `
import { keepPlace } from ${JSON.stringify(path.join(WEB, "focus-carry.ts"))};
import { inUse, watchTouched, whenIdle } from ${JSON.stringify(path.join(WEB, "live-guard.ts"))};
import { checkPage, pageCheckUi } from ${JSON.stringify(path.join(WEB, "live-page.ts"))};
Object.assign(globalThis, { keepPlace, inUse, watchTouched, whenIdle, checkPage, pageCheckUi });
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
  return active === null || active === document.body ? "body" : `${active.tagName.toLowerCase()}:${active.getAttribute("aria-label") ?? active.textContent?.trim().slice(0, 20)}`;
});

/** Draws `main` again as new nodes from `html`, as a live refresh does, carrying focus as the client's draw does. */
const redraw = (page: Page, html: string): Promise<void> => page.evaluate((next) => {
  const main = document.querySelector("main") as HTMLElement;
  const g = globalThis as unknown as { keepPlace: (root: HTMLElement, draw: () => void) => void };
  g.keepPlace(main, () => {
    const holder = document.createElement("div");
    holder.innerHTML = next;
    main.replaceChildren(...Array.from(holder.childNodes));
  });
}, html);

const CONTROLS = '<h1 tabindex="-1">Storyboard</h1><section aria-label="Notes"><button>One</button><button>Two</button><button>Three</button></section>';

describe("focus across a live redraw", () => {
  test("focus on a control inside the page lands on the equivalent new control, and one Tab goes on from it", async () => {
    const page = await open(`<header><button>Sign out</button></header><main>${CONTROLS}</main>`);
    await page.focus("main button:nth-of-type(2)");
    await page.evaluate(() => { (window as unknown as { old: Element }).old = document.activeElement as Element; });
    await redraw(page, CONTROLS);
    expect(await page.evaluate(() => (window as unknown as { old: Element }).old.isConnected)).toBe(false);
    expect(await focused(page)).toBe("button:Two");
    await page.keyboard.press("Tab");
    expect(await focused(page)).toBe("button:Three");
  }, TIMEOUT_MS);

  test("a control that is gone leaves focus on the region that held it, and a region that is gone on the page heading, never on the body", async () => {
    const page = await open(`<main>${CONTROLS}</main>`);
    await page.focus("main button:nth-of-type(2)");
    await redraw(page, '<h1 tabindex="-1">Storyboard</h1><section aria-label="Notes"><button>One</button></section>');
    expect(await focused(page)).toBe("section:Notes");
    await page.focus("main button");
    await redraw(page, '<h1 tabindex="-1">Storyboard</h1><p>Nothing to do here.</p>');
    expect(await focused(page)).toBe("h1:Storyboard");
  }, TIMEOUT_MS);

  test("focus outside the page is not moved, and a page drawn with focus elsewhere takes none", async () => {
    const page = await open(`<header><button>Sign out</button></header><main>${CONTROLS}</main>`);
    await page.focus("header button");
    await redraw(page, CONTROLS);
    expect(await focused(page)).toBe("button:Sign out");
    await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    await redraw(page, CONTROLS);
    expect(await focused(page)).toBe("body");
  }, TIMEOUT_MS);

  test("a disclosure the person opened is still open after the draw", async () => {
    const page = await open('<main><details><summary>Workspace</summary><a href="#x">Library</a></details><details><summary>Checkpoints</summary><a href="#y">Gates</a></details></main>');
    await page.evaluate(() => { (document.querySelectorAll("details")[1] as HTMLDetailsElement).open = true; });
    await page.focus("summary >> nth=1");
    await redraw(page, '<details><summary>Workspace</summary><a href="#x">Library</a></details><details><summary>Checkpoints</summary><a href="#y">Gates</a></details>');
    expect(await page.evaluate(() => Array.from(document.querySelectorAll("details")).map((details) => details.open))).toEqual([false, true]);
    expect(await focused(page)).toBe("summary:Checkpoints");
  }, TIMEOUT_MS);
});

describe("what a live refresh does not draw over", () => {
  /** Runs the page check as the browser page does, on a page whose frame has changed, and says whether it drew again and what it said. */
  async function refresh(page: Page): Promise<{ drew: number; newVersion: number; idleAsked: number }> {
    return page.evaluate(async () => {
      const g = globalThis as unknown as {
        checkPage: (page: unknown, frameJson: string, ui: unknown, viewNamed: boolean) => Promise<void>;
        pageCheckUi: (rest: unknown) => unknown;
      };
      const seen = { drew: 0, newVersion: 0, idleAsked: 0 };
      const live = {
        signal: new AbortController().signal,
        view: { viewDigest: "a" },
        readFrame: async () => ({ changed: true }),
        readView: async () => ({ viewDigest: "b", version: 2 }),
        redraw: async () => { seen.drew += 1; },
      };
      const ui = g.pageCheckUi({ keptWordsWaiting: () => false, recheckWhenSettled: () => undefined, recheckWhenIdle: () => { seen.idleAsked += 1; }, newVersion: () => { seen.newVersion += 1; } });
      await g.checkPage(live, JSON.stringify({ changed: false }), ui, true);
      return seen;
    });
  }

  const STAGE = (inner: string): string => `<main id="main"><div data-screen="stage"><form>${inner}</form></div></main>`;

  test("words typed in a note are kept (already safe: a text area with words in it)", async () => {
    const page = await open(STAGE('<textarea aria-label="Note"></textarea><button type="button">Send</button>'));
    await page.evaluate(() => (globalThis as unknown as { watchTouched: () => void }).watchTouched());
    await page.fill("textarea", "a note for the editor");
    expect(await refresh(page)).toEqual({ drew: 0, newVersion: 1, idleAsked: 0 });
    expect(await page.inputValue("textarea")).toBe("a note for the editor");
  }, TIMEOUT_MS);

  test("a menu choice the person made is kept (fixed)", async () => {
    const page = await open(STAGE('<select aria-label="Pin to"><option value="none">Nothing</option><option value="shot">Shot 3</option></select>'));
    await page.evaluate(() => (globalThis as unknown as { watchTouched: () => void }).watchTouched());
    expect(await refresh(page)).toEqual({ drew: 1, newVersion: 0, idleAsked: 0 });
    await page.selectOption("select", "shot");
    expect(await refresh(page)).toEqual({ drew: 0, newVersion: 1, idleAsked: 0 });
    expect(await page.inputValue("select")).toBe("shot");
  }, TIMEOUT_MS);

  test("a typed text field is kept (fixed)", async () => {
    const page = await open(STAGE('<input aria-label="Guest" type="text">'));
    await page.evaluate(() => (globalThis as unknown as { watchTouched: () => void }).watchTouched());
    await page.fill("input", "Rowan");
    expect(await refresh(page)).toEqual({ drew: 0, newVersion: 1, idleAsked: 0 });
    expect(await page.inputValue("input")).toBe("Rowan");
  }, TIMEOUT_MS);

  test("a radio the person chose is kept (fixed)", async () => {
    const page = await open(STAGE('<label><input type="radio" name="standard" value="a">A</label><label><input type="radio" name="standard" value="b">B</label>'));
    await page.evaluate(() => (globalThis as unknown as { watchTouched: () => void }).watchTouched());
    await page.check('input[value="b"]');
    expect(await refresh(page)).toEqual({ drew: 0, newVersion: 1, idleAsked: 0 });
    expect(await page.isChecked('input[value="b"]')).toBe(true);
  }, TIMEOUT_MS);

  test("a value the client itself set when it drew the page is not a person's choice, so the page still draws", async () => {
    const page = await open(STAGE('<label><input type="radio" name="standard" value="a">A</label><select aria-label="Pin to"><option value="x">X</option><option value="y">Y</option></select>'));
    await page.evaluate(() => {
      (globalThis as unknown as { watchTouched: () => void }).watchTouched();
      (document.querySelector("input[value=a]") as HTMLInputElement).checked = true;
      (document.querySelector("select") as HTMLSelectElement).value = "y";
    });
    expect(await refresh(page)).toEqual({ drew: 1, newVersion: 0, idleAsked: 0 });
  }, TIMEOUT_MS);

  test("a field the person is in, even empty, is not drawn over, and the draw is asked for again when focus leaves it (fixed)", async () => {
    const page = await open(STAGE('<select aria-label="Pin to"><option>Nothing</option><option>Shot 3</option></select><button type="button">Send</button>'));
    await page.evaluate(() => (globalThis as unknown as { watchTouched: () => void }).watchTouched());
    await page.focus("select");
    expect(await refresh(page)).toEqual({ drew: 0, newVersion: 0, idleAsked: 1 });
    const left = await page.evaluate(() => new Promise<boolean>((resolve) => {
      (globalThis as unknown as { whenIdle: (run: () => void) => void }).whenIdle(() => resolve(true));
      (document.activeElement as HTMLElement).blur();
    }));
    expect(left).toBe(true);
    expect(await refresh(page)).toEqual({ drew: 1, newVersion: 0, idleAsked: 0 });
  }, TIMEOUT_MS);

  test("a recording that is playing is not drawn over, and the draw is asked for again when it stops (fixed)", async () => {
    const page = await open(STAGE('<audio controls aria-label="Take"></audio>'));
    await page.evaluate(() => {
      const audio = document.querySelector("audio") as HTMLAudioElement;
      Object.defineProperty(audio, "paused", { value: false, configurable: true });
    });
    expect(await refresh(page)).toEqual({ drew: 0, newVersion: 0, idleAsked: 1 });
    await page.evaluate(() => Object.defineProperty(document.querySelector("audio"), "paused", { value: true, configurable: true }));
    expect(await refresh(page)).toEqual({ drew: 1, newVersion: 0, idleAsked: 0 });
  }, TIMEOUT_MS);
});
