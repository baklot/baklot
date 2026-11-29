import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { Page } from "playwright";
import { openBrowserSession, type BrowserSession } from "../proof/browser.ts";
import { checkStudioKeyboard } from "../proof/measure.ts";

/**
 * The Tab check every browser measurement takes (proof/measure.ts). Its two negative controls: a control Tab cannot reach
 * fails the read, and a page that draws itself again under the read (a live page does when the server says something
 * changed, at a moment the caller does not choose) is read again and not blamed for it. Take the reachability check out of
 * the helper and the first test fails; take the read-again out and the redraw tests fail.
 */

const TIMEOUT_MS = 120_000;
const STYLE = "<style>:focus-visible{outline:3px solid #000}button{display:block;width:120px;height:44px}</style>";

let session: BrowserSession;

beforeAll(async () => {
  session = await openBrowserSession({});
}, TIMEOUT_MS);

afterAll(async () => {
  await session?.close();
}, TIMEOUT_MS);

const opened: Page[] = [];

afterEach(async () => {
  await Promise.all(opened.splice(0).map((page) => page.close()));
});

/** A page of its own for each test: a script's top-level names and listeners would otherwise outlive the content set before it. */
async function open(body: string): Promise<Page> {
  const page = await session.context.newPage();
  opened.push(page);
  await page.setContent(`<!doctype html><html lang="en"><head>${STYLE}</head><body>${body}</body></html>`);
  return page;
}

/** A page that draws all its buttons again, as new nodes, on a Tab keydown: `draws` says how many Tabs do so. */
const REDRAWING = (draws: number): string => `
<main id="work"></main>
<script>
  let drawn = 0;
  const draw = () => {
    drawn += 1;
    document.getElementById("work").replaceChildren(...["One", "Two", "Three", "Four", "Five"].map((name) => {
      const button = document.createElement("button");
      button.textContent = name;
      return button;
    }));
  };
  draw();
  drawn = 0;
  document.addEventListener("keydown", (event) => {
    if (event.key === "Tab" && drawn < ${draws}) draw();
  }, true);
</script>`;

describe("the Tab check of a browser measurement", () => {
  test("a page whose every control Tab reaches passes", async () => {
    const page = await open('<button>One</button><a href="#two">Two</a><input aria-label="Three"><button>Four</button>');
    expect(await checkStudioKeyboard(page)).toEqual([]);
  }, TIMEOUT_MS);

  test("a page that starts with a control focused still has its whole Tab order read", async () => {
    const page = await open('<button>One</button><button id="two">Two</button><button>Three</button>');
    await page.focus("#two");
    expect(await checkStudioKeyboard(page)).toEqual([]);
  }, TIMEOUT_MS);

  test("a control Tab cannot reach fails, on the first read", async () => {
    const page = await open(`<button id="trap">One</button><button>Two</button><button>Three</button>
      <script>document.getElementById("trap").addEventListener("keydown", (event) => { if (event.key === "Tab") event.preventDefault(); });</script>`);
    expect(await checkStudioKeyboard(page)).toEqual(["Control 1 not reached by Tab", "Control 2 not reached by Tab"]);
  }, TIMEOUT_MS);

  test("a control with no visible focus fails", async () => {
    const page = await open('<button>One</button><button style="outline:none">Two</button>');
    expect(await checkStudioKeyboard(page)).toEqual(['Focus not visible on "Two"']);
  }, TIMEOUT_MS);

  test("a page that draws its controls again once while they are tabbed is read again and passes", async () => {
    const page = await open(REDRAWING(1));
    expect(await checkStudioKeyboard(page)).toEqual([]);
  }, TIMEOUT_MS);

  test("a page that draws itself again on every read is reported as not read, not as unreachable controls", async () => {
    const page = await open(REDRAWING(1_000_000));
    const failures = await checkStudioKeyboard(page);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/was drawn again under \d+ reads of its Tab order/);
  }, TIMEOUT_MS);
});
