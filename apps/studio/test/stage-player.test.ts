import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildStudioReviewTimeline } from "../../../packages/pipeline/src/hosted/studio/review-timeline.ts";
import { programOf, readTimeline } from "../web/player/otio.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.join(here, "../web");
/** The files of the stage player slice and the stage page lines that call them. */
const SLICE = ["player/mount.ts", "review/anchors.ts", "review/answer.ts", "stage/notes.ts", "styles/50-l-f-review.css"];
const DIGEST = `sha256:${"a".repeat(64)}`;

async function sources(): Promise<string> {
  return (await Promise.all(SLICE.map((file) => readFile(path.join(WEB, file), "utf8")))).join("\n");
}

describe("the stage player, anchors and answers", () => {
  test("every word sections 6.6, 7.2 and 7.4 add appears exactly", async () => {
    const text = await sources();
    const words = [
      // 6.6, the made region: the preparing and failed lines are the server's; the page's own are these.
      "This is taking longer than expected. Reload to check again.", "Try again",
      // 7.2, anchors.
      "Pin a note to part of this picture", "Drag over the part your note is about. With a keyboard: arrows move the box, Shift and arrows resize it, Enter pins it.",
      "Clear", "Part of the picture", "`Line ${line}: ${", "`The words you selected on line ${line}`", "`The still for ${label}`", "`Part of the still for ${label}`",
      // 7.3, what a note points at, on the note card.
      "`Version ${current} still shows what this points at.`", "`What this points at changed in version ${current}.`", "`Not answered in version ${version}`",
      // 7.4, answers and the note card's actions.
      "\"Answer\"", "\"Your answer\"", "Answering closes the note. If something still needs to change, pin a new note.", "\"Send answer\"",
      "`Go to ${tc}`", "\"Play before\"", "\"Play after\"", "`Play ${anchorWords}`", "`Play before: version ${version} at ${anchorWords}`",
      "`Play after: version ${version} at ${anchorWords}`", "No notes yet. Add one from the player.",
    ];
    expect(words.filter((word) => !text.includes(word))).toEqual([]);
  });

  test("the slice writes no style attribute, no markup and loads no blob or data address", async () => {
    const text = await sources();
    for (const banned of ["innerHTML", "outerHTML", "insertAdjacentHTML", "setAttribute(\"style\"", "style=\"", "createObjectURL", "\"blob:", "\"data:", "eval(", "new Function("]) {
      expect({ banned, found: text.includes(banned) }).toEqual({ banned, found: false });
    }
  });

  test("a review source with no tracks reads as its whole programme's length, with no clip to play", () => {
    const source = {
      schemaVersion: 1 as const, productionId: "prod_1", stageId: "animatic" as const, version: 2, label: "Version 2", title: "The animatic",
      rate: null, frames: 90, programs: [{ key: "DEFAULT_MEDIA" as const, digest: DIGEST, mediaType: "video/mp4" }], tracks: [], markers: [], joins: null,
    };
    const timeline = buildStudioReviewTimeline({
      source, sourceDigest: DIGEST, frames: 90, rate: 30, windows: [],
      proxies: [{ key: "DEFAULT_MEDIA", digest: DIGEST, mediaType: "video/mp4", bytes: 1024, frames: 90, keyframeInterval: 15 }],
    });
    const model = readTimeline(JSON.parse(JSON.stringify(timeline)));
    // Without the stack's own range the timeline would read as one frame long (the regression the carried item names).
    expect({ tracks: model.tracks.length, duration: model.duration, rate: model.rate }).toEqual({ tracks: 0, duration: 90, rate: 30 });
    expect(programOf(model, null)).toBeNull();
    const empty = readTimeline(JSON.parse(JSON.stringify(buildStudioReviewTimeline({
      source: { ...source, tracks: [{ id: "V1", kind: "Video" as const, label: "Picture", items: [] }] }, sourceDigest: DIGEST, frames: 90, rate: 30, windows: [],
      proxies: [{ key: "DEFAULT_MEDIA", digest: DIGEST, mediaType: "video/mp4", bytes: 1024, frames: 90, keyframeInterval: 15 }],
    }))));
    expect({ tracks: empty.tracks.map((track) => [track.id, track.items.length, track.length]), duration: empty.duration }).toEqual({ tracks: [["V1", 0, 90]], duration: 90 });
  });
});
