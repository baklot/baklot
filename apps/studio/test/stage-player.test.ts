import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildStudioReviewTimeline } from "../../../packages/pipeline/src/hosted/studio/review-timeline.ts";
import { programOf, readTimeline } from "../web/player/otio.ts";
import { stage as pagesStage } from "../web/stages/pages.ts";
import { stage as boardStage } from "../web/stages/storyboard.ts";
import { bindingLine } from "../web/review/anchors.ts";
import { unansweredLine } from "../web/review/answer.ts";
import type { StageScreenActions } from "../web/screens/stage.ts";
import type { SessionView, StudioStageNote, StudioStageView } from "../web/api.ts";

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
      // 7.3 is printed by the server and asserted separately below.
      // 7.4, answers and the note card's actions.
      "\"Answer\"", "\"Your answer\"", "Answering closes the note. If something still needs to change, pin a new note.", "\"Send answer\"",
      "`Go to ${tc}`", "\"Play before\"", "\"Play after\"", "`Play ${anchorWords}`", "`Play before: version ${version} at ${anchorWords}`",
      "`Play after: version ${version} at ${anchorWords}`", "No notes yet. Add one from the player.",
    ];
    expect(words.filter((word) => !text.includes(word))).toEqual([]);
    const server = await readFile(path.join(here, "../../../packages/pipeline/src/hosted/studio/stage-view.ts"), "utf8");
    for (const word of ["`Version ${version} still shows what this points at.`", "`What this points at changed in version ${version}.`", "`Not answered in version ${unansweredIn}`"]) {
      expect(server).toContain(word);
      expect(text).not.toContain(word);
    }
  });

  test("the slice writes no style attribute, no markup and loads no blob or data address", async () => {
    const text = await sources();
    for (const banned of ["innerHTML", "outerHTML", "insertAdjacentHTML", "setAttribute(\"style\"", "style=\"", "createObjectURL", "\"blob:", "\"data:", "eval(", "new Function("]) {
      expect({ banned, found: text.includes(banned) }).toEqual({ banned, found: false });
    }
  });

  test("script lines and board images carry their actual anchor attributes", () => {
    class Element {
      readonly attributes = new Map<string, string>();
      readonly children: Element[] = [];
      constructor(readonly tag: string) { }
      setAttribute(name: string, value: string) { this.attributes.set(name, value); }
      appendChild(child: Element) { this.children.push(child); return child; }
    }
    const original = Object.getOwnPropertyDescriptor(globalThis, "document");
    Object.defineProperty(globalThis, "document", {
      configurable: true, value: {
        createElement: (tag: string) => new Element(tag), createTextNode: (text: string) => new Element(text),
      }
    });
    try {
      const madeBy = { maker: { kind: "system" as const, label: "Studio" }, at: "2026-11-16T00:00:00.000Z" };
      const page = {
        change: null, made: {
          kind: "document", madeBy, blocks: [{
            type: "page", artifactId: "script", revision: 7, note: "Version 7",
            scenes: [{ id: "scene", heading: "Heading", purpose: "Purpose", lines: [{ id: "line", beatId: "beat", path: "/lines/3/text", text: "Visible text", hold: null }] }]
          }]
        }
      } as unknown as StudioStageView;
      const board = {
        made: {
          kind: "board", madeBy, board: {
            cards: [{
              shotId: "SH001", label: "", frames: 1, textOnly: false, exclusion: null,
              clauses: [], line: "", sketch: { artifactId: "board-study/SH001", revision: 4, digest: DIGEST, url: "/image", kind: "image" }
            }]
          }
        }
      } as unknown as StudioStageView;
      const args = { session: {} as SessionView, actions: {} as StageScreenActions };
      const find = (roots: readonly Element[], tag: string): Element | undefined => {
        for (const root of roots) {
          if (root.tag === tag) return root;
          const child = find(root.children, tag);
          if (child !== undefined) return child;
        }
        return undefined;
      };
      const pageRoots = pagesStage.made({ ...args, view: page }) as unknown as Element[];
      const boardRoots = boardStage.made({ ...args, view: board }) as unknown as Element[];
      const collect = (roots: readonly Element[]): Element[] => roots.flatMap((root) => [root, ...collect(root.children)]);
      const line = collect(pageRoots).find((element) => element.attributes.has("data-line-path"));
      expect(line?.attributes.get("data-line-path")).toBe("/lines/3/text");
      expect(line?.attributes.get("data-artifact")).toBe("script");
      expect(line?.attributes.get("data-revision")).toBe("7");
      const image = find(boardRoots, "img");
      expect(image?.attributes.get("data-anchor-artifact")).toBe("board-study/SH001");
      expect(image?.attributes.get("data-anchor-revision")).toBe("4");
      expect(image?.attributes.get("data-anchor-digest")).toBe(DIGEST);
      const note = { pointsAt: null, pointsAtLine: "Server binding line.", unansweredIn: null, unansweredLine: "Server unanswered line." } as unknown as StudioStageNote;
      const binding = bindingLine(page, note) as unknown as Element;
      const unanswered = unansweredLine(note) as unknown as Element;
      expect(binding.children[0]?.tag).toBe("Server binding line.");
      expect(unanswered.children[0]?.tag).toBe("Server unanswered line.");
    } finally {
      if (original === undefined) Reflect.deleteProperty(globalThis, "document");
      else Object.defineProperty(globalThis, "document", original);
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
