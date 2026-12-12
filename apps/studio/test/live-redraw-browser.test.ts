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
import { showDialog } from ${JSON.stringify(path.join(WEB, "frame/dialogs.ts"))};
import { railPlace } from ${JSON.stringify(path.join(WEB, "frame/rail.ts"))};
import { stageHead } from ${JSON.stringify(path.join(WEB, "stage/head.ts"))};
Object.assign(globalThis, { keepPlace, showDialog, railPlace, stageHead });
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

/** Draws `main` again as new nodes from `html`, as a live refresh does, carrying the rail as `show` does, and answers where focus went. */
const redraw = (page: Page, html: string): Promise<string> => page.evaluate((next) => {
  const main = document.querySelector("main") as HTMLElement;
  const g = globalThis as unknown as { keepPlace: (root: HTMLElement, draw: () => void, hooks?: unknown) => string; railPlace: () => unknown };
  return g.keepPlace(main, () => {
    const holder = document.createElement("div");
    holder.innerHTML = next;
    main.replaceChildren(...Array.from(holder.childNodes));
  }, g.railPlace());
}, html);

const CONTROLS = '<h1 tabindex="-1">Storyboard</h1><section aria-label="Notes"><button data-focus-key="c:one">One</button><button data-focus-key="c:two">Two</button><button data-focus-key="c:three">Three</button></section>';
const note = (id: number): string => `<li><button data-action="note-withdraw" data-focus-key="note-withdraw:${id}">Withdraw</button></li>`;
const noteList = (...ids: number[]): string => `<h1 tabindex="-1">Storyboard</h1><section aria-label="Notes"><ol>${ids.map(note).join("")}</ol></section>`;

describe("focus across a live redraw", () => {
  test("focus on a keyed control lands on the new control, and one Tab goes on from it", async () => {
    const page = await open(`<header><button>Sign out</button></header><main>${CONTROLS}</main>`);
    await page.focus("main button:nth-of-type(2)");
    await page.evaluate(() => { (window as unknown as { old: Element }).old = document.activeElement as Element; });
    expect(await redraw(page, CONTROLS)).toBe("same");
    expect(await page.evaluate(() => (window as unknown as { old: Element }).old.isConnected)).toBe(false);
    expect(await focused(page)).toBe("button:c:two");
    await page.keyboard.press("Tab");
    expect(await focused(page)).toBe("button:c:three");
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
    expect(await redraw(page, same(3))).toBe("region:unmatched");
    expect(await focused(page)).toBe("section:Notes");
    await page.focus("main button >> nth=2");
    expect(await redraw(page, same(1))).toBe("region:unmatched");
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
  }, TIMEOUT_MS);

  for (const expanded of [false, true]) {
    test(`Tab still reaches a ${expanded ? "disclosure and its link" : "closed disclosure"} after a redraw on its summary`, async () => {
      const rail = `<nav aria-label="Phases">
        <details><summary>Finishing</summary></details>
        <details aria-label="Mastering"><summary>Mastering</summary><a href="#release">Release</a></details>
        <a href="#library">Library</a>
      </nav>`;
      const page = await open(`<main>${rail}</main>`);
      await page.focus("summary >> nth=1");
      if (expanded) await page.keyboard.press("Enter");
      expect(await redraw(page, rail)).toBe("region:unmatched");

      await page.focus("summary >> nth=0");
      await page.keyboard.press("Tab");
      expect(await focused(page)).toBe("summary:Mastering");
      await page.keyboard.press("Tab");
      expect(await focused(page)).toBe(expanded ? "a:Release" : "a:Library");
    }, TIMEOUT_MS);
  }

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

  test("a decision control is the same one only while it acts on the same candidate: a different candidate goes to the region (finding 1)", async () => {
    const decide = (candidate: string, digest: string): string => `<h1 tabindex="-1">Storyboard</h1><section aria-label="Decision"><button data-action="accept" data-focus-key="accept:${digest}:${candidate}">Accept</button><button data-action="send-back" data-focus-key="send-back:${digest}:${candidate}">Send back</button></section>`;
    const page = await open(`<main>${decide("cand-a", "d1")}</main>`);
    await page.focus('[data-action="accept"]');
    expect(await redraw(page, decide("cand-a", "d1"))).toBe("same");
    expect(await focused(page)).toBe("button:accept:d1:cand-a");
    expect(await redraw(page, decide("cand-b", "d1"))).toBe("region:gone");
    expect(await focused(page)).toBe("section:Decision");
    await page.focus('[data-action="send-back"]');
    expect(await redraw(page, decide("cand-b", "d2"))).toBe("region:gone");
    expect(await focused(page)).toBe("section:Decision");
  }, TIMEOUT_MS);

  test("a button with no key is not carried, even when it is the only one of its kind: focus goes to the region (finding 1)", async () => {
    const page = await open(`<main>${CONTROLS.replace(/ data-focus-key="[^"]*"/g, "")}</main>`);
    await page.focus("main button:nth-of-type(2)");
    expect(await redraw(page, CONTROLS.replace(/ data-focus-key="[^"]*"/g, ""))).toBe("region:unmatched");
    expect(await focused(page)).toBe("section:Notes");
    expect(await page.evaluate(() => document.querySelector("main")?.getAttribute("data-focus-missed"))).toBeNull();
  }, TIMEOUT_MS);

  test("a key two controls carry is a defect of the page, not a control to guess at: focus goes to the region and the draw is counted as missed", async () => {
    const twice = `<h1 tabindex="-1">Storyboard</h1><section aria-label="Notes"><button data-focus-key="dup">One</button><button data-focus-key="dup">Two</button></section>`;
    const page = await open(`<main>${twice}</main>`);
    await page.focus("main button >> nth=1");
    expect(await redraw(page, twice)).toBe("region:unknown");
    expect(await focused(page)).toBe("section:Notes");
    expect(await page.evaluate(() => document.querySelector("main")?.getAttribute("data-focus-missed"))).toBe("1:region:unknown");
  }, TIMEOUT_MS);

  test("a link's key is not what matches it: the destination is (finding 1)", async () => {
    const links = (key: string): string => `<h1 tabindex="-1">Storyboard</h1><section aria-label="Pages"><a href="/studio/p/brief" data-focus-key="${key}">Brief</a><a href="/studio/p/cut" data-focus-key="${key}-2">Cut</a></section>`;
    const page = await open(`<main>${links("one")}</main>`);
    await page.focus('a[href$="cut"]');
    expect(await redraw(page, links("two"))).toBe("same");
    expect(await focused(page)).toBe("a:two-2");
  }, TIMEOUT_MS);

  test("the Phases drawer's scroll is restored, and the focused link stays inside the pane without the page moving (finding 5)", async () => {
    const link = (n: number): string => `<a href="/studio/p/stage-${n}">Stage ${n}</a>`;
    const rail = (open: boolean): string => `<nav id="rail" class="${open ? "open" : ""}" aria-label="Phases"><div class="rail-scroll">${Array.from({ length: 30 }, (_, n) => link(n)).join("")}</div></nav>`;
    const page = await open(`<style>#rail{display:none}#rail.open{display:block}.rail-scroll{height:120px;overflow:auto}.rail-scroll a{display:block;height:40px}</style><header><button class="phase-toggle" aria-expanded="true">Phases</button></header><main>${rail(true)}</main>`);
    await page.focus('a[href$="stage-20"]');
    await page.evaluate(() => { (document.querySelector(".rail-scroll") as HTMLElement).scrollTop = 20 * 40 - 40; });
    const before = await page.evaluate(() => ({ pane: (document.querySelector(".rail-scroll") as HTMLElement).scrollTop, page: window.scrollY }));
    expect(await redraw(page, rail(false))).toBe("same");
    const after = await page.evaluate(() => {
      const pane = document.querySelector(".rail-scroll") as HTMLElement;
      const inner = (document.activeElement as HTMLElement).getBoundingClientRect();
      const outer = pane.getBoundingClientRect();
      return { pane: pane.scrollTop, page: window.scrollY, visible: inner.top >= outer.top - 1 && inner.bottom <= outer.bottom + 1 };
    });
    expect(after).toEqual({ pane: before.pane, page: before.page, visible: true });
  }, TIMEOUT_MS);

  test("a dialog open while the page is drawn again returns focus to the new opener when it closes (finding 4)", async () => {
    const page = await open('<header><button data-focus-key="about">About</button></header><main><h1 tabindex="-1">Storyboard</h1></main><dialog id="dialog"></dialog>');
    await page.focus("header button");
    await page.evaluate(() => (globalThis as unknown as { showDialog: (title: string, wide: boolean) => void }).showDialog("About", false));
    expect(await page.evaluate(() => document.activeElement?.closest("dialog") !== null)).toBe(true);
    await page.evaluate(() => {
      const header = document.querySelector("header") as HTMLElement;
      const fresh = document.createElement("button");
      fresh.setAttribute("data-focus-key", "about");
      fresh.textContent = "About";
      header.replaceChildren(fresh);
    });
    await page.evaluate(() => new Promise<void>((resolve) => {
      const dialog = document.getElementById("dialog") as HTMLDialogElement;
      dialog.addEventListener("close", () => resolve(), { once: true });
      dialog.close();
    }));
    expect(await focused(page)).toBe("button:about");
  }, TIMEOUT_MS);

  test("a dialog whose opener is gone for good returns focus to the main region, never the body (finding 4)", async () => {
    const page = await open('<header><button data-focus-key="about">About</button></header><main id="main" tabindex="-1"><h1>Storyboard</h1></main><dialog id="dialog"></dialog>');
    await page.focus("header button");
    await page.evaluate(() => (globalThis as unknown as { showDialog: (title: string, wide: boolean) => void }).showDialog("About", false));
    await page.evaluate(() => new Promise<void>((resolve) => {
      const dialog = document.getElementById("dialog") as HTMLDialogElement;
      (document.querySelector("header") as HTMLElement).replaceChildren();
      dialog.addEventListener("close", () => resolve(), { once: true });
      dialog.close();
    }));
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("main");
  }, TIMEOUT_MS);
});

describe("the stage page's own decision controls (finding 1)", () => {
  /** Draws the stage head the client draws for a decision on a candidate, from a minimal view, as a redraw in place; answers where focus went. */
  function drawHead(page: Page, candidateId: string, viewDigest: string): Promise<string> {
    return page.evaluate(({ candidateId, viewDigest }) => {
      const g = globalThis as unknown as { keepPlace: (root: HTMLElement, draw: () => void, hooks?: unknown) => string; stageHead: (view: unknown, actions: unknown, hooks: unknown, toggle: HTMLElement) => HTMLElement };
      const view = {
        productionId: "p", viewDigest, version: 1, notes: [], change: null,
        viewer: { kind: "owner" }, candidate: { candidateId, viewDigest: `cd-${candidateId}` },
        stage: { id: "storyboard", label: "Storyboard", craft: null, purpose: "What the pictures are.", phase: { number: "05", name: "Pictures" } },
        status: { stamp: "waiting_human", word: "Waiting on you", line: "", links: [] },
        call: { kind: "decide", question: null, heading: null, note: null, starts: null, invite: null, accept: { enabled: true, label: "Accept", passkey: false, hasPasskey: true, why: null, whyLinks: [] }, sendBack: { enabled: true, passkey: false } },
      };
      const main = document.querySelector("main") as HTMLElement;
      return g.keepPlace(main, () => main.replaceChildren(g.stageHead(view, { reload: async () => undefined, go: () => undefined }, { openComposer: () => undefined }, document.createElement("button"))), {});
    }, { candidateId, viewDigest });
  }

  test("focus on Accept stays on it for the same candidate, and does not for a different one", async () => {
    const page = await open("<main></main>");
    await drawHead(page, "cand-a", "d1");
    await page.focus('[data-action="accept"]');
    expect(await drawHead(page, "cand-a", "d1")).toBe("same");
    expect(await page.evaluate(() => document.activeElement?.getAttribute("data-action"))).toBe("accept");
    expect(await drawHead(page, "cand-b", "d1")).not.toBe("same");
    expect(await page.evaluate(() => document.activeElement?.getAttribute("data-action") ?? null)).toBeNull();
    expect(await page.evaluate(() => document.activeElement === document.body)).toBe(false);
  }, TIMEOUT_MS);
});
