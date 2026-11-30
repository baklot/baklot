import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { Page } from "playwright";
import { openBrowserSession, type BrowserSession } from "../proof/browser.ts";
import { measureStudioPage } from "../proof/measure.ts";

/**
 * The Tab check of a browser measurement (proof/measure.ts), with the reads it took counted. Its negative controls: a control Tab
 * cannot reach fails on the one read it takes; a page that draws itself again under a read (a live page does when the server says
 * something changed, and counts the draw in `main`'s `data-draws`) is read again whole and passes when the draw carried focus; a
 * page that keeps drawing fails as unmeasured after the cap, which is four reads; and a draw that did not carry focus fails whatever
 * the retry shows, because the page says so at the draw itself (`data-focus-missed`) and the proof does not wait to see focus on the
 * body. A cap of three or five reads, a retry of a stable page, or a discarded focus miss fails one of them.
 */

const TIMEOUT_MS = 120_000;
const CAP = 4;
const STYLE = "<style>:focus-visible{outline:3px solid #000}button{display:block;width:120px;height:44px}</style>";
/** The failures of the Tab check and of the draw count, apart from the layout rules these small pages are not written to meet. */
const KEYBOARD = /Tab|[Ff]ocus|drawn again/;

let session: BrowserSession;
const opened: Page[] = [];

beforeAll(async () => {
  session = await openBrowserSession({});
}, TIMEOUT_MS);

afterAll(async () => {
  await session?.close();
}, TIMEOUT_MS);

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

async function keyboardRead(page: Page): Promise<{ failures: readonly string[]; reads: number }> {
  const measured = await measureStudioPage(page, { keyboard: true });
  return { failures: measured.failures.filter((failure) => KEYBOARD.test(failure)), reads: measured.reads };
}

/**
 * A page that draws all its buttons again, as new nodes, and counts the draw in `main`'s `data-draws`, writing what the draw did to
 * focus as the client's focus carry does. `trigger` is the page script that decides when: it calls `draw(mode)`. `carry` puts focus back
 * on the button at the same place and says `same`; `drop` leaves focus on the body and says `lost`; `wrong` puts it on the first button
 * and says `region:unknown`, so focus is on a control and only the page's own word says it is not the same one.
 */
const DRAWING = (trigger: string): string => `
<main data-draws="0"></main>
<script>
  const main = document.querySelector("main");
  let draws = 0;
  let missed = 0;
  const build = () => main.replaceChildren(...["One", "Two", "Three", "Four", "Five"].map((name) => {
    const button = document.createElement("button");
    button.textContent = name;
    return button;
  }));
  const draw = (mode) => {
    const place = Array.from(main.children).indexOf(document.activeElement);
    draws += 1;
    build();
    main.setAttribute("data-draws", String(draws));
    let outcome = "none";
    if (place >= 0 && mode === "carry") { main.children[place].focus(); outcome = "same"; }
    if (place >= 0 && mode === "drop") outcome = "lost";
    if (place >= 0 && mode === "wrong") { main.children[0].focus(); outcome = "region:unknown"; }
    main.setAttribute("data-focus-carry", outcome);
    if (outcome !== "none" && outcome !== "same") { missed += 1; main.setAttribute("data-focus-missed", missed + ":" + outcome); }
  };
  build();
  ${trigger}
</script>`;

describe("the Tab check of a browser measurement", () => {
  test("a page whose every control Tab reaches passes on one read", async () => {
    const page = await open('<main data-draws="0"><button>One</button><a href="#two">Two</a><input aria-label="Three"><button>Four</button></main>');
    expect(await keyboardRead(page)).toEqual({ failures: [], reads: 1 });
  }, TIMEOUT_MS);

  test("a page that starts with a control focused still has its whole Tab order read, on one read", async () => {
    const page = await open('<main data-draws="0"><button>One</button><button id="two">Two</button><button>Three</button></main>');
    await page.focus("#two");
    expect(await keyboardRead(page)).toEqual({ failures: [], reads: 1 });
  }, TIMEOUT_MS);

  test("a control Tab cannot reach fails, and the page that holds it is read once", async () => {
    const page = await open(`<main data-draws="0"><button id="trap">One</button><button>Two</button><button>Three</button></main>
      <script>document.getElementById("trap").addEventListener("keydown", (event) => { if (event.key === "Tab") event.preventDefault(); });</script>`);
    expect(await keyboardRead(page)).toEqual({ failures: ["Control 1 not reached by Tab", "Control 2 not reached by Tab", "Tab visited, in order: 0, 0, 0, 0, 0, 0, 0"], reads: 1 });
  }, TIMEOUT_MS);

  test("controls the page's own focus handling disables or removes still fail as unreached, on one read", async () => {
    const page = await open(`<main data-draws="0"><button id="one">One</button><button id="two">Two</button><button id="three">Three</button><button id="four">Four</button></main>
      <script>
        document.getElementById("one").addEventListener("focus", () => { document.getElementById("two").disabled = true; document.getElementById("three").remove(); });
      </script>`);
    expect(await keyboardRead(page)).toEqual({ failures: ["Control 1 not reached by Tab", "Control 2 not reached by Tab", "Tab visited, in order: 0, 3, none, 0, 3, none, 0, 3"], reads: 1 });
  }, TIMEOUT_MS);

  test("a control with no visible focus fails on one read", async () => {
    const page = await open('<main data-draws="0"><button>One</button><button style="outline:none">Two</button></main>');
    expect(await keyboardRead(page)).toEqual({ failures: ['Focus not visible on "Two"'], reads: 1 });
  }, TIMEOUT_MS);

  test("a page that draws its controls again once under the read, carrying focus from a control, is read a second time and passes", async () => {
    // The draw lands on the keydown of the third Tab, when the second button holds focus, so there is focus to carry.
    const page = await open(DRAWING('let tabs = 0; document.addEventListener("keydown", (event) => { if (event.key === "Tab" && ++tabs === 3) draw("carry"); }, true);'));
    expect(await keyboardRead(page)).toEqual({ failures: [], reads: 2 });
    expect(await page.evaluate(() => document.querySelector("main")?.getAttribute("data-focus-carry"))).toBe("same");
  }, TIMEOUT_MS);

  test("a page that draws again on every Tab fails as not measured after exactly the cap", async () => {
    const page = await open(DRAWING('document.addEventListener("keydown", (event) => { if (event.key === "Tab") draw("carry"); }, true);'));
    const { failures, reads } = await keyboardRead(page);
    expect(reads).toBe(CAP);
    expect(failures).toEqual([`The page was drawn again under ${CAP} reads in a row, so it was not measured`]);
  }, TIMEOUT_MS);

  test("a draw that left focus on the body fails, though its read is taken again", async () => {
    const page = await open(DRAWING('let tabs = 0; document.addEventListener("keydown", (event) => { if (event.key === "Tab" && ++tabs === 3) draw("drop"); }, true);'));
    const { failures, reads } = await keyboardRead(page);
    expect(reads).toBe(2);
    expect(failures).toEqual(["Keyboard focus was not carried across a redraw: 1:lost"]);
  }, TIMEOUT_MS);

  test("a draw that moved focus to another control fails: the next sample holds focus, and only the page's own word says it is not the same control", async () => {
    const page = await open(DRAWING('let tabs = 0; document.addEventListener("keydown", (event) => { if (event.key === "Tab" && ++tabs === 4) draw("wrong"); }, true);'));
    const { failures } = await keyboardRead(page);
    expect(failures).toEqual(["Keyboard focus was not carried across a redraw: 1:region:unknown"]);
  }, TIMEOUT_MS);

  test("a draw from the last control that dropped focus fails, though the next Tab leaves the page anyway", async () => {
    // The draw lands as the fifth, last button takes focus; the read goes on to a Tab that leaves the page, which looks the same as a Tab after a loss.
    const page = await open(DRAWING('let done = false; document.addEventListener("focusin", (event) => { if (event.target.textContent === "Five" && !done) { done = true; queueMicrotask(() => draw("drop")); } });'));
    const { failures } = await keyboardRead(page);
    expect(failures).toEqual(["Keyboard focus was not carried across a redraw: 1:lost"]);
  }, TIMEOUT_MS);
});

describe("a screen being replaced is not read (finding 6)", () => {
  /** A screen that is cleared on the first Tab, as the asset page clears its region while it refreshes credentials: counted, unready, empty. */
  const CLEARED = (restore: string): string => `
<main data-screen="asset" data-ready="true" data-draws="0"><button>One</button><button>Two</button></main>
<script>
  const main = document.querySelector("main");
  let draws = 0;
  let tabs = 0;
  const count = () => { draws += 1; main.setAttribute("data-draws", String(draws)); };
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Tab" || ++tabs !== 1) return;
    main.removeAttribute("data-ready");
    main.replaceChildren();
    count();
    ${restore}
  }, true);
</script>`;

  test("a retry waits for the screen to be ready again, and then reads it as it is: a control Tab cannot reach still fails", async () => {
    const page = await open(CLEARED(`setTimeout(() => {
      main.innerHTML = '<button id="trap">Trap</button><button>Other</button>';
      document.getElementById("trap").addEventListener("keydown", (event) => { if (event.key === "Tab") event.preventDefault(); });
      main.setAttribute("data-ready", "true");
      count();
    }, 300);`));
    const measured = await measureStudioPage(page, { keyboard: true });
    expect(measured.reads).toBe(2);
    expect(measured.failures.filter((failure) => /Tab/.test(failure))).toEqual(["Control 1 not reached by Tab", "Tab visited, in order: 0, 0, 0, 0, 0, 0"]);
  }, TIMEOUT_MS);

  test("a screen that is never ready again is not measured, and says so after a bounded wait", async () => {
    const page = await open(CLEARED(""));
    const measured = await measureStudioPage(page, { keyboard: true, readyWaitMs: 400 });
    expect(measured.failures).toEqual(["The asset screen was not ready within 400 ms, so it was not measured"]);
  }, TIMEOUT_MS);

  test("a screen replaced by another screen is not the screen that was asked for", async () => {
    const page = await open(CLEARED(`setTimeout(() => { main.setAttribute("data-screen", "message"); main.innerHTML = '<button>Sign in</button>'; main.setAttribute("data-ready", "true"); count(); }, 100);`));
    const measured = await measureStudioPage(page, { keyboard: true, readyWaitMs: 500 });
    expect(measured.failures).toEqual(["The asset screen was not ready within 500 ms, so it was not measured"]);
  }, TIMEOUT_MS);

  test("the replacement is settled after it is ready, so nothing of it is still animating when its Tab order is read", async () => {
    // The replacement has an animation that runs for 800 ms. The page records, at each Tab it is sent, how many animations are still running.
    const page = await open(`<style>@keyframes slide { from { margin-left: 0 } to { margin-left: 4px } }</style>${CLEARED(`setTimeout(() => {
      main.innerHTML = '<button style="animation: slide 800ms">One</button><button>Two</button>';
      main.setAttribute("data-ready", "true");
      count();
    }, 100);`)}<script>
      window.running = [];
      document.addEventListener("keydown", (event) => { if (event.key === "Tab") window.running.push(document.getAnimations().filter((animation) => animation.playState === "running").length); }, true);
    </script>`);
    const measured = await measureStudioPage(page, { keyboard: true });
    expect(measured.reads).toBe(2);
    const running = await page.evaluate(() => (window as unknown as { running: number[] }).running);
    // The first Tab is the one that clears the screen; every Tab of the read that follows finds the replacement settled.
    expect(running.slice(1).every((count) => count === 0)).toBe(true);
  }, TIMEOUT_MS);

  test("a same-stage redraw that lands during the settle is read again from the top, so what is measured is the render that was settled", async () => {
    // The first render animates for 800 ms, which the settle waits out; 200 ms in, the page draws the same stage again (counted, still ready), with a render
    // that has its own animation. The measurement must not take the replacement as the render that was settled.
    const page = await open(`<style>@keyframes slide { from { margin-left: 0 } to { margin-left: 4px } }</style>
<main data-screen="stage" data-ready="true" data-draws="0"><button style="animation: slide 800ms">One</button></main>
<script>
  const main = document.querySelector("main");
  setTimeout(() => {
    main.innerHTML = '<button style="animation: slide 500ms">One</button><button>Two</button>';
    main.setAttribute("data-draws", "1");
  }, 200);
  window.running = [];
  document.addEventListener("keydown", (event) => { if (event.key === "Tab") window.running.push(document.getAnimations().filter((animation) => animation.playState === "running").length); }, true);
</script>`);
    const measured = await measureStudioPage(page, { keyboard: true });
    expect(measured.reads).toBe(2);
    expect(await page.evaluate(() => (window as unknown as { running: number[] }).running.every((count) => count === 0))).toBe(true);
  }, TIMEOUT_MS);
});
