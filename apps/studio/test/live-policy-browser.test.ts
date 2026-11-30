import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright";
import { openBrowserSession, type BrowserSession } from "../proof/browser.ts";

/**
 * The live redraw policy of the stage page. Each test is named for the line of the policy it proves (P1 to P5); the PR body carries the
 * policy and this file is what it points at. The client's own modules are bundled and run in a headless browser.
 *
 * P1 The page never discards a person's unsent words: a textarea, select or input (every type except range, button, submit, reset, image,
 *    hidden and file) that is connected, not disabled, inside main or an open dialog, and whose current value differs from the value it was
 *    rendered with. Visibility does not matter. Nothing else counts.
 * P2 Cancel on an editor resets its fields to their rendered values. Collapsing an editor without Cancel keeps the draft and the hold.
 * P3 A field that has focus and can take typing holds the redraw while it has focus, even when empty; so does media that is playing.
 * P4 While anything holds, no live update redraws the page. A polite status line says the page has changed. It stays until a redraw of this
 *    stage has succeeded: a frame-only read, a read for another stage, or a failed read never removes it.
 * P5 A redraw is committed only if nothing holds at the moment of commit. A transient read failure replaces nothing, keeps the pending state
 *    and retries; only a terminal outcome may replace the screen, and never over unsent words.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.join(here, "../web");
const TIMEOUT_MS = 120_000;

const ENTRY = `
import { ApiError } from ${JSON.stringify(path.join(WEB, "api.ts"))};
import { holds, inUse, unsentChoice, whenReleased } from ${JSON.stringify(path.join(WEB, "live-guard.ts"))};
import { afterCheck, checkPage, deferredNotice, liveNotice, liveRedraw, newVersionNotice, pageCheckUi, terminalAnswer, transient } from ${JSON.stringify(path.join(WEB, "live-page.ts"))};
import { noteAnswer } from ${JSON.stringify(path.join(WEB, "review/answer.ts"))};
import { keepPlace } from ${JSON.stringify(path.join(WEB, "focus-carry.ts"))};
import { stageNotes } from ${JSON.stringify(path.join(WEB, "stage/notes.ts"))};
import { renderedWith } from ${JSON.stringify(path.join(WEB, "dom.ts"))};
Object.assign(globalThis, { ApiError, holds, inUse, unsentChoice, whenReleased, afterCheck, checkPage, deferredNotice, liveNotice, liveRedraw, newVersionNotice, pageCheckUi, terminalAnswer, transient, noteAnswer, keepPlace, stageNotes, renderedWith });
`;

let session: BrowserSession;
let client = "";
const opened: Page[] = [];

beforeAll(async () => {
  const built = await Bun.build({ entrypoints: ["/live-policy-entry.ts"], files: { "/live-policy-entry.ts": ENTRY }, target: "browser", format: "iife" });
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

/** A page of its own, with the client's modules loaded. */
async function open(body: string): Promise<Page> {
  const page = await session.context.newPage();
  opened.push(page);
  await page.setContent(`<!doctype html><html lang="en"><head><style>:focus-visible{outline:3px solid #000}</style></head><body>${body}</body></html>`);
  await page.addScriptTag({ content: client });
  return page;
}

/** The stage page's shape: main, the work area that holds the status line, and the stage screen. */
const STAGE = (inner: string): string => `<main id="main"><div id="work"><div data-screen="stage"><form>${inner}</form></div></div></main>`;

interface Globals {
  ApiError: new (status: number, code: string, body: unknown) => Error;
  holds: () => boolean;
  inUse: () => boolean;
  unsentChoice: () => HTMLElement | null;
  whenReleased: (after: (ms: number, run: () => void) => () => void, run: () => void) => () => void;
  afterCheck: (outcome: string, retry: () => void) => void;
  checkPage: (page: unknown, frameJson: string, ui: unknown, viewNamed: boolean) => Promise<string>;
  liveNotice: (words: string, refused?: boolean) => void;
  deferredNotice: () => void;
  newVersionNotice: (version: number | null) => void;
  liveRedraw: (draw: (mayDraw: () => boolean) => Promise<void>, terminal: (error: unknown, held: boolean, mayReplace: () => boolean) => Promise<void>, route?: AbortSignal) => Promise<unknown>;
  terminalAnswer: (route: AbortSignal, said: (error: unknown) => string, replace: (error: unknown, guard: { may: () => boolean; held: () => void }) => Promise<void>) => (error: unknown, held: boolean, mayReplace: () => boolean) => Promise<void>;
  pageCheckUi: (rest: unknown) => unknown;
  transient: (error: unknown) => boolean;
  noteAnswer: (view: unknown, note: unknown, actions: unknown) => { button: HTMLElement; form: HTMLElement };
  keepPlace: (root: HTMLElement, draw: () => void, hooks?: unknown) => string;
  stageNotes: (view: unknown, actions: unknown, composer: unknown, close: () => void) => HTMLElement | null;
  renderedWith: (field: HTMLElement, value: string | boolean) => void;
}

/** What the refresh did on one check of a page whose stage changed (or did not), as the browser page runs it. */
interface Checked { outcome: string; drew: number; deferred: number; idleAsked: number; newVersion: number }

function check(page: Page, how: { changed: boolean; viewNamed?: boolean; fails?: boolean; redraw?: "drawn" | "deferred" | "failed"; real?: boolean; version?: number | null } = { changed: true }): Promise<Checked> {
  return page.evaluate(async (options) => {
    const g = globalThis as unknown as Globals;
    const seen = { drew: 0, deferred: 0, idleAsked: 0, newVersion: 0 };
    const live = {
      signal: new AbortController().signal,
      view: { viewDigest: "a" },
      readFrame: async () => { if (options.fails === true) throw new TypeError("network"); return { changed: false }; },
      readView: async () => ({ viewDigest: options.changed ? "b" : "a", version: options.version === undefined ? 2 : options.version }),
      redraw: async () => {
        if (options.redraw === "deferred") return "deferred";
        if (options.redraw === "failed") return "failed";
        seen.drew += 1;
        return undefined;
      },
    };
    // `real` runs the page's own notices (what the refresh says on the work area's status line), not stand-ins that only count.
    const ui = g.pageCheckUi({
      keptWordsWaiting: () => false, recheckWhenSettled: () => undefined,
      recheckWhenIdle: () => { seen.idleAsked += 1; },
      deferred: () => { seen.deferred += 1; if (options.real === true) g.deferredNotice(); },
      newVersion: (version: number | null) => { seen.newVersion += 1; if (options.real === true) g.newVersionNotice(version); },
    });
    const outcome = await g.checkPage(live, JSON.stringify({ changed: false }), ui, options.viewNamed ?? true);
    return { outcome, ...seen };
  }, how);
}

const held = (page: Page): Promise<string | null> => page.evaluate(() => (globalThis as unknown as Globals).unsentChoice()?.getAttribute("aria-label") ?? null);

describe("P1: unsent words are never discarded", () => {
  test("a textarea, a menu, a text field, a radio and a checkbox that differ from what was rendered are unsent; the same fields as rendered are not", async () => {
    const page = await open(STAGE(
      '<textarea aria-label="Note">kept</textarea><select aria-label="Pin"><option value="a">A</option><option value="b" selected>B</option></select>'
      + '<input aria-label="Guest" value="Rowan"><input type="radio" name="r" aria-label="Radio" checked><input type="checkbox" aria-label="Tick">',
    ));
    expect(await held(page)).toBeNull();
    await page.fill("textarea", "changed");
    expect(await held(page)).toBe("Note");
    await page.fill("textarea", "kept");
    await page.selectOption("select", "a");
    expect(await held(page)).toBe("Pin");
    await page.selectOption("select", "b");
    await page.fill('input[aria-label="Guest"]', "");
    expect(await held(page)).toBe("Guest");
    await page.fill('input[aria-label="Guest"]', "Rowan");
    await page.check('input[aria-label="Tick"]');
    expect(await held(page)).toBe("Tick");
    await page.uncheck('input[aria-label="Tick"]');
    expect(await held(page)).toBeNull();
  }, TIMEOUT_MS);

  test("a menu rendered with no entry marked selected is rendered with its first entry, and is unsent only when moved off it", async () => {
    const page = await open(STAGE('<select aria-label="Pin"><option>Nothing</option><option>Shot 3</option></select>'));
    expect(await held(page)).toBeNull();
    await page.selectOption("select", "Shot 3");
    expect(await held(page)).toBe("Pin");
  }, TIMEOUT_MS);

  test("a range, a disabled field, and a field outside main and every open dialog are not unsent", async () => {
    const page = await open(`${STAGE('<input type="range" aria-label="Scrub" min="0" max="10" value="0"><textarea aria-label="Off" disabled>words</textarea>')}<textarea aria-label="Elsewhere">words</textarea>`);
    await page.evaluate(() => { (document.querySelector('[aria-label="Scrub"]') as HTMLInputElement).value = "7"; });
    expect(await held(page)).toBeNull();
  }, TIMEOUT_MS);

  test("a field in an open dialog is unsent, and in a closed one is not", async () => {
    const page = await open(`${STAGE("")}<dialog id="dialog"><textarea aria-label="In dialog"></textarea></dialog>`);
    await page.evaluate(() => { (document.querySelector('[aria-label="In dialog"]') as HTMLTextAreaElement).value = "words"; });
    expect(await held(page)).toBeNull();
    await page.evaluate(() => (document.getElementById("dialog") as HTMLDialogElement).showModal());
    expect(await held(page)).toBe("In dialog");
  }, TIMEOUT_MS);

  test("a field whose first value the app chose is rendered with it: the composer's Pin it to menu opened on a drawn region is not an edit until the person moves it", async () => {
    const page = await open(STAGE('<div id="host"></div>'));
    const state = await page.evaluate(() => {
      const g = globalThis as unknown as Globals;
      const view = { productionId: "p", stage: { id: "s" }, viewDigest: "d", notes: [] };
      const composer = { open: true, why: null, draft: null, pending: { words: "A region of the picture", anchor: { kind: "object", objectId: "shot", digest: "d" } } };
      document.getElementById("host")!.append(g.stageNotes(view, { reload: async () => undefined, go: () => undefined }, composer, () => undefined)!);
      const menu = document.querySelector("select[name=pin]") as HTMLSelectElement;
      const opened = { value: menu.value, unsent: g.unsentChoice() !== null };
      menu.value = "none";
      return { opened, moved: g.unsentChoice() === menu };
    });
    expect(state).toEqual({ opened: { value: "region", unsent: false }, moved: true });
  }, TIMEOUT_MS);

  test("renderedWith makes a value the app set the rendered default for a menu, a radio, a checkbox, a text field and a text area", async () => {
    const page = await open(STAGE('<select aria-label="Menu"><option value="a">A</option><option value="b">B</option></select><input type="radio" name="r" aria-label="Radio"><input type="checkbox" aria-label="Tick"><input aria-label="Guest"><textarea aria-label="Words"></textarea>'));
    const state = await page.evaluate(() => {
      const g = globalThis as unknown as Globals;
      const field = (label: string): HTMLElement => document.querySelector(`[aria-label="${label}"]`) as HTMLElement;
      g.renderedWith(field("Menu"), "b");
      g.renderedWith(field("Radio"), true);
      g.renderedWith(field("Tick"), true);
      g.renderedWith(field("Guest"), "Rowan");
      g.renderedWith(field("Words"), "A brief");
      const asRendered = g.unsentChoice() === null;
      (field("Menu") as HTMLSelectElement).value = "a";
      return { asRendered, moved: g.unsentChoice() === field("Menu") };
    });
    expect(state).toEqual({ asRendered: true, moved: true });
  }, TIMEOUT_MS);

  test("visibility does not matter: a collapsed answer draft still holds, no update redraws, the line shows, and reopening shows the words", async () => {
    const page = await open(STAGE('<div id="host"></div>'));
    const result = await page.evaluate(async () => {
      const g = globalThis as unknown as Globals;
      const { button, form } = g.noteAnswer({ productionId: "p", stage: { id: "s" }, viewDigest: "d" }, { id: "n1", mayAnswer: true, answer: null }, { reload: async () => undefined, go: () => undefined });
      document.getElementById("host")!.append(button, form);
      button.click();
      const field = form.querySelector("textarea") as HTMLTextAreaElement;
      field.value = "an answer I have not sent";
      button.click();
      return { collapsed: form.hidden, holds: g.unsentChoice() !== null };
    });
    expect(result).toEqual({ collapsed: true, holds: true });
    const status = (): Promise<{ text: string; visible: boolean; inEditor: boolean } | null> => page.evaluate(() => {
      const line = document.querySelector<HTMLElement>("#work > .live-new-version");
      return line === null ? null : { text: line.textContent ?? "", visible: line.getClientRects().length > 0, inEditor: line.closest(".note-answer") !== null };
    });
    // The page's own notices, not stand-ins: a collapsed draft's editor is hidden, so the line is on the work area, never beside the field.
    const checked = await check(page, { changed: true, real: true, version: 4 });
    expect(checked).toMatchObject({ outcome: "held", drew: 0 });
    expect(checked.idleAsked).toBe(1);
    expect(await status()).toEqual({ text: "This stage has a new version. Your text is kept: check it against version 4 before you send it. Sending or cancelling it shows the update.", visible: true, inEditor: false });
    // A changed view with no version to name still says so.
    await check(page, { changed: true, real: true, version: null });
    expect(await status()).toEqual({ text: "This page has changed. Send or cancel what you have typed to see it.", visible: true, inEditor: false });
    expect(await page.evaluate(() => {
      const form = document.querySelector(".note-answer") as HTMLElement;
      (document.querySelector('[data-action="note-answer"]') as HTMLElement).click();
      return (form.querySelector("textarea") as HTMLTextAreaElement).value;
    })).toBe("an answer I have not sent");
  }, TIMEOUT_MS);
});

describe("P2: Cancel resets an editor, and collapsing keeps it", () => {
  test("an answer typed and cancelled stops holding, Answer opens empty, and the next update redraws the page", async () => {
    const page = await open(STAGE('<div id="host"></div>'));
    await page.evaluate(() => {
      const g = globalThis as unknown as Globals;
      const { button, form } = g.noteAnswer({ productionId: "p", stage: { id: "s" }, viewDigest: "d" }, { id: "n1", mayAnswer: true, answer: null }, { reload: async () => undefined, go: () => undefined });
      document.getElementById("host")!.append(button, form);
      button.click();
      (form.querySelector("textarea") as HTMLTextAreaElement).value = "an answer I will not send";
      (form.querySelector('[data-action="answer-cancel"]') as HTMLElement).click();
    });
    expect(await page.evaluate(() => (globalThis as unknown as Globals).unsentChoice() === null)).toBe(true);
    expect(await page.evaluate(() => { (document.querySelector('[data-action="note-answer"]') as HTMLElement).click(); return (document.querySelector(".note-answer textarea") as HTMLTextAreaElement).value; })).toBe("");
    await page.evaluate(() => (document.querySelector('[data-action="answer-cancel"]') as HTMLElement).click());
    expect(await check(page)).toMatchObject({ outcome: "settled", drew: 1 });
  }, TIMEOUT_MS);
});

describe("P3: a focused field and playing media hold, and release on blur, pause or ended", () => {
  /** A hold with a clock the test drives: `ticks` are the looks it has asked for, run by hand. */
  async function released(page: Page, step: () => Promise<unknown> | unknown): Promise<{ before: boolean; after: boolean }> {
    await page.evaluate(() => {
      const w = window as unknown as { done: boolean; ticks: (() => void)[] };
      w.done = false;
      w.ticks = [];
      (globalThis as unknown as Globals).whenReleased((_ms, run) => { w.ticks.push(run); return () => { w.ticks = w.ticks.filter((tick) => tick !== run); }; }, () => { w.done = true; });
    });
    const look = (): Promise<boolean> => page.evaluate(() => {
      const w = window as unknown as { done: boolean; ticks: (() => void)[] };
      for (const run of [...w.ticks]) run();
      return w.done;
    });
    const before = await look();
    await step();
    return { before, after: await look() };
  }

  test("a focused field that is empty holds the redraw while it has focus, and blur releases it", async () => {
    const page = await open(STAGE('<textarea aria-label="Note"></textarea>'));
    await page.focus("textarea");
    expect(await check(page)).toMatchObject({ outcome: "held", drew: 0, deferred: 1, idleAsked: 1 });
    expect(await released(page, () => page.evaluate(() => (document.activeElement as HTMLElement).blur()))).toEqual({ before: false, after: true });
    expect(await check(page)).toMatchObject({ outcome: "settled", drew: 1 });
  }, TIMEOUT_MS);

  test("a focused range, button or checkbox does not hold: they take no typing", async () => {
    const page = await open(STAGE('<input type="range" aria-label="Scrub"><button type="button">Send</button><input type="checkbox" aria-label="Tick">'));
    for (const selector of ['[aria-label="Scrub"]', "button", '[aria-label="Tick"]']) {
      await page.focus(selector);
      expect(await page.evaluate(() => (globalThis as unknown as Globals).inUse())).toBe(false);
    }
  }, TIMEOUT_MS);

  test("seeking the scrubber, pausing and leaving it holds nothing: an update redraws", async () => {
    const page = await open(STAGE('<input type="range" aria-label="Scrub" min="0" max="10" value="0"><audio controls></audio>'));
    await page.focus('[aria-label="Scrub"]');
    await page.evaluate(() => {
      const scrub = document.querySelector('[aria-label="Scrub"]') as HTMLInputElement;
      scrub.value = "6";
      scrub.dispatchEvent(new Event("input", { bubbles: true }));
      Object.defineProperty(document.querySelector("audio"), "paused", { value: true, configurable: true });
      scrub.blur();
    });
    expect(await check(page)).toMatchObject({ outcome: "settled", drew: 1 });
  }, TIMEOUT_MS);

  test("media that is playing holds the redraw, and pause releases it", async () => {
    const page = await open(STAGE('<audio controls aria-label="Take"></audio>'));
    await page.evaluate(() => Object.defineProperty(document.querySelector("audio"), "paused", { value: false, configurable: true }));
    expect(await check(page)).toMatchObject({ outcome: "held", drew: 0, deferred: 1 });
    const result = await released(page, () => page.evaluate(() => {
      Object.defineProperty(document.querySelector("audio"), "paused", { value: true, configurable: true });
      document.querySelector("audio")!.dispatchEvent(new Event("pause"));
    }));
    expect(result).toEqual({ before: false, after: true });
  }, TIMEOUT_MS);
});

describe("P4: while anything holds, nothing redraws, and the status line stays until a redraw of this stage", () => {
  test("a draft holds the update, and the line says that sending or cancelling it shows the update", async () => {
    const page = await open(STAGE('<textarea aria-label="Note"></textarea>'));
    await page.fill("textarea", "words");
    const first = await check(page, { changed: false });
    expect(first).toMatchObject({ outcome: "settled", drew: 0 });
    const second = await check(page, { changed: true });
    expect(second).toMatchObject({ outcome: "held", drew: 0, newVersion: 1 });
  }, TIMEOUT_MS);

  test("the line a draft causes names what shows the update", async () => {
    const page = await open(STAGE('<textarea aria-label="Note"></textarea>'));
    const words = await page.evaluate(() => {
      (globalThis as unknown as Globals).liveNotice("This page has changed. Send or cancel what you have written here to show the update.");
      return document.querySelector(".live-new-version")?.getAttribute("role") + "|" + document.querySelector(".live-new-version")?.textContent;
    });
    expect(words).toBe("status|This page has changed. Send or cancel what you have written here to show the update.");
  }, TIMEOUT_MS);

  test("a frame-only read, a read for another stage, and a failed read never remove the line", async () => {
    const page = await open(STAGE('<textarea aria-label="Note"></textarea>'));
    await page.evaluate(() => (globalThis as unknown as Globals).liveNotice("This page has changed."));
    const shown = (): Promise<boolean> => page.evaluate(() => document.querySelector(".live-new-version") !== null);
    expect(await check(page, { changed: false, viewNamed: false })).toMatchObject({ outcome: "settled" });
    expect(await shown()).toBe(true);
    const retries = await page.evaluate(() => {
      const g = globalThis as unknown as Globals;
      let asked = 0;
      for (const outcome of ["settled", "held", "failed"]) g.afterCheck(outcome, () => { asked += 1; });
      return { asked, shown: document.querySelector(".live-new-version") !== null };
    });
    expect(retries).toEqual({ asked: 1, shown: true });
    expect(await check(page, { changed: true, fails: true })).toMatchObject({ outcome: "failed" });
    expect(await shown()).toBe(true);
  }, TIMEOUT_MS);

  test("the line says what the studio refused, and plain words never overwrite it", async () => {
    const page = await open(STAGE(""));
    const text = await page.evaluate(() => {
      const g = globalThis as unknown as Globals;
      g.liveNotice("You were signed out. What you have written here is kept.", true);
      g.liveNotice("This page has changed. It will update when you finish here.");
      return document.querySelector(".live-new-version")?.textContent;
    });
    expect(text).toBe("You were signed out. What you have written here is kept.");
  }, TIMEOUT_MS);
});

describe("P5: a redraw commits only if nothing holds, and only a terminal outcome replaces the screen", () => {
  test("a person who begins a choice while the redraw reads is not overwritten: the commit point asks again", async () => {
    const page = await open(STAGE('<select aria-label="Pin"><option value="none">Nothing</option><option value="shot">Shot 3</option></select>'));
    const result = await page.evaluate(async () => {
      const g = globalThis as unknown as Globals;
      let replaced = 0;
      const answer = await g.liveRedraw(async (mayDraw) => {
        const select = document.querySelector("select") as HTMLSelectElement;
        select.value = "shot";
        await Promise.resolve();
        if (mayDraw()) replaced += 1;
      }, async () => undefined);
      return { answer, replaced, kept: (document.querySelector("select") as HTMLSelectElement).value };
    });
    expect(result).toEqual({ answer: "deferred", replaced: 0, kept: "shot" });
  }, TIMEOUT_MS);

  test("a redraw with nothing begun goes ahead", async () => {
    const page = await open(STAGE('<select aria-label="Pin"><option>Nothing</option></select>'));
    const result = await page.evaluate(async () => {
      let replaced = 0;
      const answer = await (globalThis as unknown as Globals).liveRedraw(async (mayDraw) => { if (mayDraw()) replaced += 1; }, async () => undefined);
      return { answer: answer ?? "drawn", replaced };
    });
    expect(result).toEqual({ answer: "drawn", replaced: 1 });
  }, TIMEOUT_MS);

  test("a draft typed during a read that then fails transiently survives: nothing is replaced, the refusal handler is not asked, and the next poll retries", async () => {
    const page = await open(STAGE('<textarea aria-label="Note"></textarea>'));
    const result = await page.evaluate(async () => {
      const g = globalThis as unknown as Globals;
      let replaced = 0;
      let refusals = 0;
      const answer = await g.liveRedraw(async () => {
        const field = document.querySelector("textarea") as HTMLTextAreaElement;
        field.value = "typed while the read was in flight";
        await Promise.resolve();
        throw new TypeError("network");
      }, async () => { refusals += 1; });
      let retried = 0;
      g.afterCheck("failed", () => { retried += 1; });
      return { answer, replaced, refusals, retried, kept: (document.querySelector("textarea") as HTMLTextAreaElement).value, transient: [new TypeError("x"), new g.ApiError(503, "x", {}), new g.ApiError(408, "x", {}), new g.ApiError(429, "x", {}), new g.ApiError(404, "x", {}), new g.ApiError(401, "x", {})].map((error) => g.transient(error)) };
    });
    expect(result).toEqual({ answer: "failed", replaced: 0, refusals: 0, retried: 1, kept: "typed while the read was in flight", transient: [true, true, true, true, false, false] });
    const clean = await open(STAGE('<textarea aria-label="Note"></textarea>'));
    expect(await check(clean, { changed: true, redraw: "failed" })).toMatchObject({ outcome: "failed" });
  }, TIMEOUT_MS);

  test("a terminal answer with nothing unsent open replaces the screen: the handler is told it is not held", async () => {
    const page = await open(STAGE('<textarea aria-label="Note">as rendered</textarea>'));
    const result = await page.evaluate(async () => {
      const g = globalThis as unknown as Globals;
      const told: boolean[] = [];
      const answer = await g.liveRedraw(async () => { throw new g.ApiError(404, "not_found", {}); }, async (_error, isHeld) => { told.push(isHeld); });
      return { answer: answer ?? "replaced", told };
    });
    expect(result).toEqual({ answer: "replaced", told: [false] });
  }, TIMEOUT_MS);

  test("with a draft changed from what was rendered, the terminal handler is told held", async () => {
    const page = await open(STAGE('<textarea aria-label="Note"></textarea>'));
    const result = await page.evaluate(async () => {
      const g = globalThis as unknown as Globals;
      (document.querySelector("textarea") as HTMLTextAreaElement).value = "words";
      const told: boolean[] = [];
      const answer = await g.liveRedraw(async () => { throw new g.ApiError(403, "forbidden", {}); }, async (_error, isHeld) => { told.push(isHeld); });
      return { answer, told };
    });
    expect(result).toEqual({ answer: "deferred", told: [true] });
  }, TIMEOUT_MS);

  test("a terminal screen that loads after a wait asks again before it replaces the page: words typed while it loads are kept, the line says what happened, and the answer is held", async () => {
    const page = await open(STAGE('<textarea aria-label="Note"></textarea>'));
    const result = await page.evaluate(async () => {
      const g = globalThis as unknown as Globals;
      const replaced: number[] = [];
      const answer = await g.liveRedraw(async () => { throw new g.ApiError(409, "archived", {}); }, async (_error, isHeld, mayReplace) => {
        // The screen's module takes time to arrive, and the person begins typing while it does (nothing was held when the answer came).
        await new Promise((resolve) => setTimeout(resolve, 20));
        (document.querySelector("textarea") as HTMLTextAreaElement).value = "words typed while the screen loaded";
        if (isHeld || !mayReplace()) { g.liveNotice("This production was archived. What you have written here is kept.", true); return; }
        replaced.push(1);
      });
      return { answer, replaced, kept: (document.querySelector("textarea") as HTMLTextAreaElement).value, line: document.querySelector("#work > .live-new-version")?.textContent ?? null };
    });
    expect(result).toEqual({ answer: "deferred", replaced: [], kept: "words typed while the screen loaded", line: "This production was archived. What you have written here is kept." });
  }, TIMEOUT_MS);

  test("an answer for a route the person has left does nothing: A's 409 archived lands while B's page holds a draft, and B's work area, draft and address are untouched", async () => {
    const page = await open(STAGE('<textarea aria-label="Note A"></textarea>'));
    const result = await page.evaluate(async () => {
      const g = globalThis as unknown as Globals;
      const routeA = new AbortController();
      let release: () => void = () => undefined;
      const answered = new Promise<void>((resolve) => { release = resolve; });
      const calls: string[] = [];
      const href = location.href;
      const redraw = g.liveRedraw(
        async () => { await answered; throw new g.ApiError(409, "archived", {}); },
        g.terminalAnswer(routeA.signal, () => "This production was archived.", async () => { calls.push("replaced"); }),
        routeA.signal,
      );
      // The person opens production B and begins a draft while A's read is still out.
      routeA.abort();
      const work = document.getElementById("work") as HTMLElement;
      work.innerHTML = '<div data-screen="stage"><textarea aria-label="Note B"></textarea></div>';
      const draft = work.querySelector("textarea") as HTMLTextAreaElement;
      draft.value = "B's draft";
      const before = work.innerHTML;
      release();
      const outcome = await redraw;
      return { outcome: outcome ?? "nothing", calls, workSame: work.innerHTML === before, draft: draft.value, line: document.querySelector(".live-new-version") !== null, addressSame: location.href === href };
    });
    expect(result).toEqual({ outcome: "nothing", calls: [], workSame: true, draft: "B's draft", line: false, addressSame: true });
  }, TIMEOUT_MS);

  test("a check whose redraw returns after its route was left says nothing on the page the person is on now", async () => {
    const page = await open(STAGE('<textarea aria-label="Note B"></textarea>'));
    const result = await page.evaluate(async () => {
      const g = globalThis as unknown as Globals;
      const routeA = new AbortController();
      const seen = { deferred: 0, idle: 0 };
      const live = {
        signal: routeA.signal, view: { viewDigest: "a" },
        readFrame: async () => ({ changed: true }), readView: async () => ({ viewDigest: "a", version: 2 }),
        // A's redraw is out, the person leaves for B, and A's redraw then answers that it was held.
        redraw: async () => { routeA.abort(); (document.querySelector("textarea") as HTMLTextAreaElement).value = "B's draft"; return "deferred"; },
      };
      const ui = g.pageCheckUi({ keptWordsWaiting: () => false, recheckWhenSettled: () => undefined, recheckWhenIdle: () => { seen.idle += 1; }, deferred: () => { seen.deferred += 1; g.deferredNotice(); }, newVersion: () => undefined });
      const outcome = await g.checkPage(live, JSON.stringify({ changed: false }), ui, true);
      return { outcome, ...seen, line: document.querySelector(".live-new-version") !== null };
    });
    expect(result).toEqual({ outcome: "settled", deferred: 0, idle: 0, line: false });
  }, TIMEOUT_MS);
});

describe("chrome focus is carried by every screen that redraws in place", () => {
  test("a focused top bar control stays on the same control when the bar is drawn again in place", async () => {
    const page = await open('<header id="topbar"><button data-focus-key="about">About</button><button data-focus-key="sign-out">Sign out</button></header><main id="main"></main>');
    await page.focus('[data-focus-key="sign-out"]');
    const outcome = await page.evaluate(() => {
      const bar = document.getElementById("topbar") as HTMLElement;
      return (globalThis as unknown as Globals).keepPlace(bar, () => {
        bar.innerHTML = '<button data-focus-key="about">About</button><button data-focus-key="sign-out">Sign out</button>';
      });
    });
    expect(outcome).toBe("same");
  }, TIMEOUT_MS);

  test("every screen of main.ts that shows with keepScroll draws its chrome in place too", () => {
    const source = readFileSync(path.join(WEB, "main.ts"), "utf8");
    const chunks = source.split(/\n(?=(?:async )?function )/);
    const offenders = chunks
      .filter((chunk) => /\bshow\([^\n]*\{ keepScroll|\n\s*\{ keepScroll|keepScroll: /.test(chunk) && chunk.includes("drawChrome("))
      .flatMap((chunk) => chunk.split("\n").filter((line) => line.includes("drawChrome(") && !line.includes("inPlace") && !line.includes("function drawChrome")))
      .map((line) => line.trim());
    expect(offenders).toEqual([]);
  });
});
