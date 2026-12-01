import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import type { StudioReviewSource } from "../../../packages/core/src/studio/review-media.ts";
import { buildStudioReviewTimeline } from "../../../packages/pipeline/src/hosted/studio/review-timeline.ts";
import { openBrowserSession } from "../proof/browser.ts";
import { readTimeline } from "../web/player/otio.ts";

/**
 * The player's note editor keeps the note TEXT across a collapse and never the pin choice: on reopen the editor chooses from the timeline state, as
 * it always has (This moment, unless a shot or a track is selected). Two versions of one cut share the ids SH010 and SH020 but not their bounds:
 * version 1 has SH010 at frames 0 to 60, version 2 has it at 0 to 90, so a carried "This shot" would pin a different span in another version.
 */

const DIGEST = `sha256:${"b".repeat(64)}`;
const cut = (version: number, first: number): StudioReviewSource => ({
  schemaVersion: 1, productionId: "studio-pin", stageId: "animatic", version, label: `Version ${version}`, title: "The cut",
  rate: 30, frames: 120, programs: [{ key: "DEFAULT_MEDIA", digest: DIGEST, mediaType: "video/mp4" }],
  tracks: [
    {
      id: "V1", kind: "Video", label: "Picture", items: [
        { id: "SH010", label: "SH010", description: "The first shot", start: 0, duration: first, source: null },
        { id: "SH020", label: "SH020", description: "The second shot", start: first, duration: 120 - first, source: null },
      ]
    },
  ], markers: [], joins: null,
});

interface Pin { anchor: { start?: number; duration?: number; track?: string | null; item?: string | null } | null; body: string }
interface Form { pin: string | null; words: string }
interface Run { collapsed: Form; afterVersionSwitch: Form; cancelled: Form; pins: Pin[] }

describe("the player's note editor keeps the text across a collapse, and never the pin choice", () => {
  test("This shot chosen, collapsed and reopened opens on This moment with the text; the same after a version switch while collapsed; Cancel clears both", async () => {
    const built = await Bun.build({ entrypoints: [fileURLToPath(new URL("../web/player/player.ts", import.meta.url))], target: "browser", format: "esm" });
    if (!built.success || built.outputs[0] === undefined) throw new Error("Could not build the player test module");
    const moduleText = await built.outputs[0].text();
    const timeline = (version: number, first: number) => readTimeline(buildStudioReviewTimeline({ source: cut(version, first), sourceDigest: DIGEST, frames: 120, rate: 30, proxies: [], windows: [] }));
    const models = { one: timeline(1, 60), two: timeline(2, 90) };
    const browser = await openBrowserSession();
    try {
      await browser.page.route("http://127.0.0.1:4317/**", (route) => route.fulfill(route.request().url().endsWith("/player.mjs")
        ? { status: 200, contentType: "application/javascript", body: moduleText }
        : { status: 200, contentType: "text/html", body: "<!doctype html><main id=host></main>" }));
      await browser.page.goto("http://127.0.0.1:4317/");
      const result: Run = await browser.page.evaluate(async (given) => {
        // The player module is built and served to the headless browser, outside the test runner's module graph, so it cannot be a static import.
        const moduleUrl = "/player.mjs";
        const { createPlayer } = await import(moduleUrl);
        const host = document.getElementById("host") as HTMLElement;
        const player = createPlayer(host, {
          id: "pin", title: "The cut", current: 1, focus: "picture", range: null,
          timelines: [
            { version: 1, label: "Version 1", model: given.one, media: {}, programme: null },
            { version: 2, label: "Version 2", model: given.two, media: {}, programme: null },
          ],
          notes: [], frame: null, emphasize: [], shotDetails: false
        });
        const pins: Pin[] = [];
        host.addEventListener("player:pin", (event) => { pins.push((event as CustomEvent).detail); });
        const q = <T extends Element>(selector: string): T => host.querySelector(selector) as T;
        const seek = (frame: number): void => { const scrub = q<HTMLInputElement>("input.player-scrub"); scrub.value = String(frame); scrub.dispatchEvent(new Event("input", { bubbles: true })); };
        const toggle = (): void => q<HTMLButtonElement>('[data-player="note"]').click();
        const choose = (value: string): void => { const radio = q<HTMLInputElement>(`input[name="pin"][value="${value}"]`); radio.checked = true; radio.dispatchEvent(new Event("change", { bubbles: true })); };
        const type = (words: string): void => { const field = q<HTMLTextAreaElement>("[data-note-field]"); field.value = words; field.dispatchEvent(new Event("input", { bubbles: true })); };
        const state = (): Form => ({ pin: host.querySelector<HTMLInputElement>('input[name="pin"]:checked')?.value ?? null, words: q<HTMLTextAreaElement>("[data-note-field]").value });
        const submit = (): void => q<HTMLButtonElement>('[data-player="pin"]').click();

        // (a) This shot is chosen in version 1, the editor collapsed and reopened: it opens on This moment, and the text typed before is still there.
        seek(10); toggle(); choose("shot"); type("Open the first shot wider.");
        toggle(); toggle();
        const collapsed = state();
        submit();
        // (b) The same, with the version switched while the editor is collapsed and the playhead still inside SH010.
        seek(10); toggle(); choose("shot"); type("In version 1.");
        toggle(); player.showVersion(2); toggle();
        const afterVersionSwitch = state();
        submit();
        // (c) Cancel clears the text and the choice.
        player.showVersion(1);
        seek(10); toggle(); choose("shot"); type("Never sent.");
        q<HTMLButtonElement>('[data-player="cancel-note"]').click();
        toggle();
        const cancelled = state();
        toggle();
        player.destroy();
        return { collapsed, afterVersionSwitch, cancelled, pins };
      }, models);
      expect(result.collapsed).toEqual({ pin: "moment", words: "Open the first shot wider." });
      expect(result.afterVersionSwitch).toEqual({ pin: "moment", words: "In version 1." });
      expect(result.cancelled).toEqual({ pin: "moment", words: "" });
      // What was sent is the moment at the playhead each time, never a shot.
      expect(result.pins).toHaveLength(2);
      expect(result.pins[0]?.anchor).toMatchObject({ start: 10, duration: 1, item: null });
      expect(result.pins[1]?.anchor).toMatchObject({ start: 10, duration: 1, item: null });
      expect(browser.nonLoopbackRequests()).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);
});

/**
 * A pin choice that is changed and then collapsed is not an unsent edit: the editor reopens from the timeline state, so a live update is applied and
 * nothing says a choice was kept. The note text is a different matter: a collapsed note with text still holds the update.
 */
describe("a collapsed note editor and a live update", () => {
  const entry = (web: string): string => `
import { createPlayer } from ${JSON.stringify(web + "/player/player.ts")};
import { checkPage, deferredNotice, newVersionNotice, pageCheckUi } from ${JSON.stringify(web + "/live-page.ts")};
Object.assign(globalThis, { createPlayer, checkPage, deferredNotice, newVersionNotice, pageCheckUi });
`;
  test("a blank note with its pin changed and collapsed lets the update in and says nothing was kept; with text it still holds, and reopens with the text on This moment", async () => {
    const web = fileURLToPath(new URL("../web", import.meta.url));
    const built = await Bun.build({ entrypoints: ["/live-entry.ts"], files: { "/live-entry.ts": entry(web) }, target: "browser", format: "iife" });
    if (!built.success || built.outputs[0] === undefined) throw new Error("Could not build the player and live modules");
    const bundle = await built.outputs[0].text();
    const model = readTimeline(buildStudioReviewTimeline({ source: cut(1, 60), sourceDigest: DIGEST, frames: 120, rate: 30, proxies: [], windows: [] }));
    const browser = await openBrowserSession();
    try {
      await browser.page.setContent('<!doctype html><html><body><main id="main"><div id="work"><div data-screen="stage"><div id="host"></div></div></div></main></body></html>');
      await browser.page.addScriptTag({ content: bundle });
      const result = await browser.page.evaluate(async (given) => {
        const g = globalThis as unknown as {
          createPlayer: (host: HTMLElement, options: unknown) => { destroy(): void };
          checkPage: (page: unknown, frameJson: string, ui: unknown, viewNamed: boolean) => Promise<string>;
          deferredNotice: () => void;
          newVersionNotice: (version: number | null) => void;
          pageCheckUi: (rest: unknown) => unknown;
        };
        const host = document.getElementById("host") as HTMLElement;
        const player = g.createPlayer(host, {
          id: "live", title: "The cut", current: 1, focus: "picture", range: null,
          timelines: [{ version: 1, label: "Version 1", model: given, media: {}, programme: null }], notes: [], frame: null, emphasize: [], shotDetails: false
        });
        const q = <T extends Element>(selector: string): T => host.querySelector(selector) as T;
        const toggle = (): void => q<HTMLButtonElement>('[data-player="note"]').click();
        const choose = (value: string): void => { const radio = q<HTMLInputElement>(`input[name="pin"][value="${value}"]`); radio.checked = true; radio.dispatchEvent(new Event("change", { bubbles: true })); };
        const update = async (): Promise<{ outcome: string; drew: number; line: string | null }> => {
          document.querySelector(".live-new-version")?.remove();
          let drew = 0;
          const live = {
            signal: new AbortController().signal, view: { viewDigest: "a" },
            readFrame: async () => ({ changed: false }), readView: async () => ({ viewDigest: "b", version: 2 }),
            redraw: async () => { drew += 1; return undefined; },
          };
          const ui = g.pageCheckUi({
            keptWordsWaiting: () => false, recheckWhenSettled: () => undefined, recheckWhenIdle: () => undefined,
            deferred: () => g.deferredNotice(), newVersion: (version: number | null) => g.newVersionNotice(version),
          });
          const outcome = await g.checkPage(live, JSON.stringify({ changed: false }), ui, true);
          return { outcome, drew, line: document.querySelector("#work > .live-new-version")?.textContent ?? null };
        };
        // (1) A blank note: the pin is changed to Not pinned, the editor collapsed (the Note button, then Escape), and a new version arrives.
        toggle(); choose("none"); toggle();
        const byButton = await update();
        toggle(); choose("none");
        q<HTMLTextAreaElement>("[data-note-field]").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        const byEscape = await update();
        // (2) Text typed, the pin changed, collapsed: the text still holds the update, and reopening shows the text on This moment.
        toggle(); choose("none");
        const field = q<HTMLTextAreaElement>("[data-note-field]");
        field.value = "Kept words.";
        toggle();
        const withText = await update();
        toggle();
        const reopened = { pin: host.querySelector<HTMLInputElement>('input[name="pin"]:checked')?.value ?? null, words: q<HTMLTextAreaElement>("[data-note-field]").value };
        player.destroy();
        return { byButton, byEscape, withText, reopened };
      }, model);
      // A blank note: the update is applied (the redraw ran) and no line says anything was kept.
      expect(result.byButton).toEqual({ outcome: "settled", drew: 1, line: null });
      expect(result.byEscape).toEqual({ outcome: "settled", drew: 1, line: null });
      // With text: held, not redrawn, and the line says what shows the update.
      expect(result.withText).toMatchObject({ outcome: "held", drew: 0 });
      expect(result.withText.line).toContain("Your text is kept");
      expect(result.reopened).toEqual({ pin: "moment", words: "Kept words." });
    } finally {
      await browser.close();
    }
  }, 60_000);
});
