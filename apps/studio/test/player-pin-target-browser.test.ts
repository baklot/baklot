import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import type { StudioReviewSource } from "../../../packages/core/src/studio/review-media.ts";
import { buildStudioReviewTimeline } from "../../../packages/pipeline/src/hosted/studio/review-timeline.ts";
import { openBrowserSession } from "../proof/browser.ts";
import { readTimeline } from "../web/player/otio.ts";

/**
 * The player's note form remembers the TARGET a pin choice resolved to, not its label. A timeline of two shots (frames 0 to 60 and 60 to 120)
 * lets a choice made on the first shot be reopened on the second, where "This shot" would resolve to a different shot.
 */

const DIGEST = `sha256:${"b".repeat(64)}`;
const source: StudioReviewSource = {
  schemaVersion: 1, productionId: "studio-pin", stageId: "animatic", version: 1, label: "Version 1", title: "The cut",
  rate: 30, frames: 120, programs: [{ key: "DEFAULT_MEDIA", digest: DIGEST, mediaType: "video/mp4" }],
  tracks: [
    { id: "V1", kind: "Video", label: "Picture", items: [
      { id: "SH010", label: "SH010", description: "The first shot", start: 0, duration: 60, source: null },
      { id: "SH020", label: "SH020", description: "The second shot", start: 60, duration: 60, source: null },
    ] },
  ], markers: [], joins: null,
};

describe("the player's note form keeps the target of a pin choice", () => {
  test("the same shot is kept across a collapse; another shot is never carried over by its label; Cancel resets", async () => {
    const built = await Bun.build({ entrypoints: [fileURLToPath(new URL("../web/player/player.ts", import.meta.url))], target: "browser", format: "esm" });
    if (!built.success || built.outputs[0] === undefined) throw new Error("Could not build the player test module");
    const moduleText = await built.outputs[0].text();
    const model = readTimeline(buildStudioReviewTimeline({ source, sourceDigest: DIGEST, frames: 120, rate: 30, proxies: [], windows: [] }));
    const browser = await openBrowserSession();
    try {
      await browser.page.route("http://127.0.0.1:4317/**", (route) => route.fulfill(route.request().url().endsWith("/player.mjs")
        ? { status: 200, contentType: "application/javascript", body: moduleText }
        : { status: 200, contentType: "text/html", body: "<!doctype html><main id=host></main>" }));
      await browser.page.goto("http://127.0.0.1:4317/");
      const result = await browser.page.evaluate(async (timeline) => {
        // The player module is built and served to the headless browser, outside the test runner's module graph, so it cannot be a static import.
        const moduleUrl = "/player.mjs";
        const { createPlayer } = await import(moduleUrl);
        const host = document.getElementById("host") as HTMLElement;
        const player = createPlayer(host, { id: "pin", title: "The cut", current: 1, focus: "picture", range: null,
          timelines: [{ version: 1, label: "Version 1", model: timeline, media: {}, programme: null }],
          notes: [], frame: null, emphasize: [], shotDetails: false });
        const pins: { anchor: { start?: number; duration?: number } | null; body: string }[] = [];
        host.addEventListener("player:pin", (event) => { pins.push((event as CustomEvent).detail); });
        const q = <T extends Element>(selector: string): T => host.querySelector(selector) as T;
        const seek = (frame: number): void => { const scrub = q<HTMLInputElement>("input.player-scrub"); scrub.value = String(frame); scrub.dispatchEvent(new Event("input", { bubbles: true })); };
        const toggle = (): void => q<HTMLButtonElement>('[data-player="note"]').click();
        const choose = (value: string): void => { const radio = q<HTMLInputElement>(`input[name="pin"][value="${value}"]`); radio.checked = true; radio.dispatchEvent(new Event("change", { bubbles: true })); };
        const type = (words: string): void => { const field = q<HTMLTextAreaElement>("[data-note-field]"); field.value = words; field.dispatchEvent(new Event("input", { bubbles: true })); };
        const state = (): { pin: string | null; words: string } => ({ pin: host.querySelector<HTMLInputElement>('input[name="pin"]:checked')?.value ?? null, words: q<HTMLTextAreaElement>("[data-note-field]").value });
        const submit = (): void => q<HTMLButtonElement>('[data-player="pin"]').click();

        // The first shot is chosen, the editor collapsed, and reopened still inside the same shot: the choice is kept, and what is sent is that shot.
        seek(10); toggle(); choose("shot"); type("Open the first shot wider.");
        toggle(); seek(15); toggle();
        const sameShot = state();
        submit();
        // The first shot is chosen again, the editor collapsed, the frame moves to the second shot and it is reopened: "This shot" would now be the second shot,
        // which the person did not choose. The form opens as it always did, on This moment, and what is sent is the moment at the frame.
        seek(10); toggle(); choose("shot"); type("Open the first shot wider, again.");
        toggle(); seek(75); toggle();
        const otherShot = state();
        const offered = Array.from(host.querySelectorAll(".pin-choice-detail")).map((el) => el.textContent);
        submit();
        // Cancel drops the choice and the words.
        seek(10); toggle(); choose("shot"); type("Never sent.");
        q<HTMLButtonElement>('[data-player="cancel-note"]').click();
        toggle();
        const cancelled = state();
        toggle();
        player.destroy();
        return { sameShot, otherShot, offered, cancelled, pins };
      }, model);
      expect(result.sameShot).toEqual({ pin: "shot", words: "Open the first shot wider." });
      expect(result.otherShot).toEqual({ pin: "moment", words: "Open the first shot wider, again." });
      expect(result.cancelled).toEqual({ pin: "moment", words: "" });
      expect(result.pins).toHaveLength(2);
      // The first request pins the first shot (frames 0 to 60); the second pins the moment at frame 75, not the second shot (frames 60 to 120).
      expect(result.pins[0]?.anchor).toMatchObject({ start: 0, duration: 60 });
      expect(result.pins[1]?.anchor).toMatchObject({ start: 75, duration: 1 });
      expect(browser.nonLoopbackRequests()).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);
});
