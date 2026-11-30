import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import type { StudioReviewSource } from "../../../packages/core/src/studio/review-media.ts";
import { buildStudioReviewTimeline } from "../../../packages/pipeline/src/hosted/studio/review-timeline.ts";
import { openBrowserSession } from "../proof/browser.ts";
import { readTimeline } from "../web/player/otio.ts";

/**
 * The player's note form remembers what a pin choice RESOLVED to (the timeline version, the kind, the in and out frames, the track and item ids),
 * and keeps the choice on reopen only when the rebuilt choice resolves to exactly that. Two versions of one cut share the ids SH010 and SH020 but
 * not their bounds: version 1 has SH010 at frames 0 to 60, version 2 has it at 0 to 90.
 */

const DIGEST = `sha256:${"b".repeat(64)}`;
const cut = (version: number, first: number): StudioReviewSource => ({
  schemaVersion: 1, productionId: "studio-pin", stageId: "animatic", version, label: `Version ${version}`, title: "The cut",
  rate: 30, frames: 120, programs: [{ key: "DEFAULT_MEDIA", digest: DIGEST, mediaType: "video/mp4" }],
  tracks: [
    { id: "V1", kind: "Video", label: "Picture", items: [
      { id: "SH010", label: "SH010", description: "The first shot", start: 0, duration: first, source: null },
      { id: "SH020", label: "SH020", description: "The second shot", start: first, duration: 120 - first, source: null },
    ] },
  ], markers: [], joins: null,
});

interface Pin { anchor: { start?: number; duration?: number; track?: string | null; item?: string | null } | null; body: string }
interface Run {
  sameShot: { pin: string | null; words: string };
  otherShot: { pin: string | null; words: string };
  otherVersion: { pin: string | null; words: string };
  backAgain: { pin: string | null; words: string };
  point: { pin: string | null; words: string };
  cancelled: { pin: string | null; words: string };
  pins: Pin[];
}

describe("the player's note form keeps the resolved anchor of a pin choice", () => {
  test("the same version, shot and bounds keep it; another shot, version, bounds or frame never carry it over; Cancel resets", async () => {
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
        const player = createPlayer(host, { id: "pin", title: "The cut", current: 1, focus: "picture", range: null,
          timelines: [
            { version: 1, label: "Version 1", model: given.one, media: {}, programme: null },
            { version: 2, label: "Version 2", model: given.two, media: {}, programme: null },
          ],
          notes: [], frame: null, emphasize: [], shotDetails: false });
        const pins: Pin[] = [];
        host.addEventListener("player:pin", (event) => { pins.push((event as CustomEvent).detail); });
        const q = <T extends Element>(selector: string): T => host.querySelector(selector) as T;
        const seek = (frame: number): void => { const scrub = q<HTMLInputElement>("input.player-scrub"); scrub.value = String(frame); scrub.dispatchEvent(new Event("input", { bubbles: true })); };
        const toggle = (): void => q<HTMLButtonElement>('[data-player="note"]').click();
        const choose = (value: string): void => { const radio = q<HTMLInputElement>(`input[name="pin"][value="${value}"]`); radio.checked = true; radio.dispatchEvent(new Event("change", { bubbles: true })); };
        const type = (words: string): void => { const field = q<HTMLTextAreaElement>("[data-note-field]"); field.value = words; field.dispatchEvent(new Event("input", { bubbles: true })); };
        const state = (): { pin: string | null; words: string } => ({ pin: host.querySelector<HTMLInputElement>('input[name="pin"]:checked')?.value ?? null, words: q<HTMLTextAreaElement>("[data-note-field]").value });
        const submit = (): void => q<HTMLButtonElement>('[data-player="pin"]').click();
        const version = (n: number): void => { player.showVersion(n); };

        // (2) Version 1, the first shot chosen, collapsed, still inside the same shot with the same bounds: kept, and what is sent is that shot as it is in version 1.
        seek(10); toggle(); choose("shot"); type("Open the first shot wider.");
        toggle(); seek(15); toggle();
        const sameShot = state();
        submit();
        // The first shot chosen again, collapsed, the frame moves to the second shot: "This shot" would be another shot, which was not chosen.
        seek(10); toggle(); choose("shot"); type("Again.");
        toggle(); seek(75); toggle();
        const otherShot = state();
        submit();
        // (1) The first shot chosen in version 1, collapsed, the version switched while the playhead still overlaps SH010, reopened: SH010 has the same ids in
        // version 2 but not the same bounds (0 to 90, not 0 to 60), so the choice is not kept, and what is sent is the moment at the frame.
        seek(10); toggle(); choose("shot"); type("In version 1.");
        toggle(); version(2); toggle();
        const otherVersion = state();
        submit();
        // Back in version 1, kept again: the same version, shot and bounds as were chosen.
        version(1); toggle(); choose("shot"); type("Back in version 1.");
        toggle(); toggle();
        const backAgain = state();
        submit();
        // Not pinned has no timeline, so it is the same choice in any frame and any version: it is kept, and what is sent has no anchor.
        seek(20); toggle(); choose("none"); type("Not pinned, at 20.");
        toggle(); seek(30); toggle();
        const point = state();
        submit();
        // (4) Cancel drops the choice and the words.
        seek(10); toggle(); choose("shot"); type("Never sent.");
        q<HTMLButtonElement>('[data-player="cancel-note"]').click();
        toggle();
        const cancelled = state();
        toggle();
        player.destroy();
        return { sameShot, otherShot, otherVersion, backAgain, point, cancelled, pins };
      }, models);
      expect(result.sameShot).toEqual({ pin: "shot", words: "Open the first shot wider." });
      expect(result.otherShot).toEqual({ pin: "moment", words: "Again." });
      expect(result.otherVersion).toEqual({ pin: "moment", words: "In version 1." });
      expect(result.backAgain).toEqual({ pin: "shot", words: "Back in version 1." });
      expect(result.cancelled).toEqual({ pin: "moment", words: "" });
      // Not pinned is a choice with no timeline: it is the same in any frame, and is kept.
      expect(result.point).toEqual({ pin: "none", words: "Not pinned, at 20." });
      expect(result.pins).toHaveLength(5);
      // What was sent: version 1's first shot (frames 0 to 60); the moment at frame 75, not the second shot; the moment at frame 10 in version 2, not
      // version 2's whole first shot (0 to 90); version 1's first shot again; and no timeline for the note left Not pinned.
      expect(result.pins[0]?.anchor).toMatchObject({ start: 0, duration: 60, track: "V1", item: "SH010" });
      expect(result.pins[1]?.anchor).toMatchObject({ start: 75, duration: 1, item: null });
      expect(result.pins[2]?.anchor).toMatchObject({ start: 10, duration: 1, item: null });
      expect(result.pins[3]?.anchor).toMatchObject({ start: 0, duration: 60, track: "V1", item: "SH010" });
      expect(result.pins[4]?.anchor).toBeNull();
      expect(browser.nonLoopbackRequests()).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);

  test("a point chosen at one frame is not kept at another frame", async () => {
    const built = await Bun.build({ entrypoints: [fileURLToPath(new URL("../web/player/player.ts", import.meta.url))], target: "browser", format: "esm" });
    if (!built.success || built.outputs[0] === undefined) throw new Error("Could not build the player test module");
    const moduleText = await built.outputs[0].text();
    const model = readTimeline(buildStudioReviewTimeline({ source: cut(1, 60), sourceDigest: DIGEST, frames: 120, rate: 30, proxies: [], windows: [] }));
    const browser = await openBrowserSession();
    try {
      await browser.page.route("http://127.0.0.1:4317/**", (route) => route.fulfill(route.request().url().endsWith("/player.mjs")
        ? { status: 200, contentType: "application/javascript", body: moduleText }
        : { status: 200, contentType: "text/html", body: "<!doctype html><main id=host></main>" }));
      await browser.page.goto("http://127.0.0.1:4317/");
      const result = await browser.page.evaluate(async (given) => {
        const moduleUrl = "/player.mjs";
        const { createPlayer } = await import(moduleUrl);
        const host = document.getElementById("host") as HTMLElement;
        const player = createPlayer(host, { id: "pt", title: "The cut", current: 1, focus: "picture", range: null,
          timelines: [{ version: 1, label: "Version 1", model: given, media: {}, programme: null }],
          notes: [], frame: null, emphasize: [], shotDetails: false });
        const q = <T extends Element>(selector: string): T => host.querySelector(selector) as T;
        const seek = (frame: number): void => { const scrub = q<HTMLInputElement>("input.player-scrub"); scrub.value = String(frame); scrub.dispatchEvent(new Event("input", { bubbles: true })); };
        const toggle = (): void => q<HTMLButtonElement>('[data-player="note"]').click();
        const checked = (): string | null => host.querySelector<HTMLInputElement>('input[name="pin"]:checked')?.value ?? null;
        // The first shot is selected, so a fresh form opens on This shot. This moment is chosen at frame 20 (a point, which is its frame) and collapsed.
        const clip = q<HTMLButtonElement>('button.clip[data-item="SH010"]');
        clip.click();
        seek(20); toggle();
        const fresh = checked();
        const radio = q<HTMLInputElement>('input[name="pin"][value="moment"]');
        radio.checked = true; radio.dispatchEvent(new Event("change", { bubbles: true }));
        q<HTMLTextAreaElement>("[data-note-field]").value = "At twenty.";
        // Reopened at the same frame, it is the moment that was chosen: kept.
        toggle(); toggle();
        const sameFrame = checked();
        // Reopened at another frame, it is another moment, which was not chosen: the form opens as a fresh one, on This shot.
        toggle(); seek(40); toggle();
        const otherFrame = checked();
        const words = q<HTMLTextAreaElement>("[data-note-field]").value;
        player.destroy();
        return { fresh, sameFrame, otherFrame, words };
      }, model);
      expect(result).toEqual({ fresh: "shot", sameFrame: "moment", otherFrame: "shot", words: "At twenty." });
    } finally {
      await browser.close();
    }
  }, 60_000);
});
