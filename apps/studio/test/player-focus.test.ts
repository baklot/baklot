import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import type { StudioReviewSource } from "../../../packages/core/src/studio/review-media.ts";
import { buildStudioReviewTimeline } from "../../../packages/pipeline/src/hosted/studio/review-timeline.ts";
import { openBrowserSession } from "../proof/browser.ts";
import { readTimeline } from "../web/player/otio.ts";

const DIGEST = `sha256:${"a".repeat(64)}`;
const source: StudioReviewSource = {
  schemaVersion: 1, productionId: "studio-focus", stageId: "animatic", version: 1, label: "Version 1", title: "The cut",
  rate: 30, frames: 60, programs: [{ key: "DEFAULT_MEDIA", digest: DIGEST, mediaType: "video/mp4" }],
  tracks: [
    { id: "A|B", kind: "Video", label: "First", items: [{ id: "C", label: "First clip", description: null, start: 0, duration: 60, source: null }] },
    { id: "A", kind: "Video", label: "Second", items: [{ id: "B|C", label: "Second clip", description: null, start: 0, duration: 60, source: null }] },
  ], markers: [], joins: null,
};

describe("player focus restoration", () => {
  test("separator-bearing track and item ids return focus to their own controls", async () => {
    const built = await Bun.build({ entrypoints: [fileURLToPath(new URL("../web/player/player.ts", import.meta.url))], target: "browser", format: "esm" });
    if (!built.success || built.outputs[0] === undefined) throw new Error("Could not build the player test module");
    const moduleText = await built.outputs[0].text();
    const model = readTimeline(buildStudioReviewTimeline({ source, sourceDigest: DIGEST, frames: 60, rate: 30, proxies: [], windows: [] }));
    const browser = await openBrowserSession();
    try {
      await browser.page.route("http://127.0.0.1:4317/**", (route) => route.fulfill(route.request().url().endsWith("/player.mjs")
        ? { status: 200, contentType: "application/javascript", body: moduleText }
        : { status: 200, contentType: "text/html", body: "<!doctype html><main id=host></main>" }));
      await browser.page.goto("http://127.0.0.1:4317/");
      const result = await browser.page.evaluate(async (timeline) => {
        // The player module is built and served to the headless browser, outside the test runner's module graph.
        const moduleUrl = "/player.mjs";
        const { createPlayer } = await import(moduleUrl);
        const host = document.getElementById("host");
        if (host === null) throw new Error("missing player host");
        const player = createPlayer(host, { id: "focus", title: "The cut", current: 1, focus: "picture", range: null,
          timelines: [{ version: 1, label: "Version 1", model: timeline, media: {}, programme: null }],
          notes: [], frame: null, emphasize: [], shotDetails: false });
        const restore = (track: string, item: string) => {
          const control = Array.from(host.querySelectorAll<HTMLButtonElement>("button.clip"))
            .find((node) => node.getAttribute("data-track") === track && node.getAttribute("data-item") === item);
          if (control === undefined) throw new Error("missing clip control");
          control.focus();
          player.setNotes([]);
          return { track: document.activeElement?.getAttribute("data-track"), item: document.activeElement?.getAttribute("data-item") };
        };
        const second = restore("A", "B|C");
        const first = restore("A|B", "C");
        player.destroy();
        return { first, second };
      }, model);
      expect(result.first).toEqual({ track: "A|B", item: "C" });
      expect(result.second).toEqual({ track: "A", item: "B|C" });
      expect(browser.nonLoopbackRequests()).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);
});
