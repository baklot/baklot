import type { StudioBlock } from "../api.ts";
import { h } from "../dom.ts";
import { genericBlock } from "../stage/blocks.ts";
import type { StudioClientStageModule } from "./generic.ts";

type PageBlock = Extract<StudioBlock, { readonly type: "page" }>;

/**
 * The script as a page: each scene's id in the margin, its heading and purpose, then each line with its line and beat ids
 * in the margin. Every word is the script's, drawn as text. Each line's text carries the stored script's id, its version and
 * the pointer of that text, as the server sent them, so a note can be pinned to it. A line with a pause is followed by the
 * server's pause sentence and the pause's intent. The revision note says where this revision came from.
 */
function scriptPage(block: PageBlock): HTMLElement {
  return h(
    "article",
    { class: "script glass-page", "data-artifact": true, "aria-labelledby": "script-title" },
    h("header", { class: "sheet-head" }, h("h3", { id: "script-title", class: "artifact-line" }, "Script"), h("p", { class: "rev-note" }, block.note)),
    block.scenes.map((scene) =>
      h(
        "div",
        { class: "page-grid" },
        h("p", { class: "margin-id" }, "Scene ", h("span", { class: "code" }, scene.id)),
        h("div", { class: "page-text" }, h("h4", { class: "slug read" }, scene.heading), h("p", { class: "purpose read" }, scene.purpose)),
        scene.lines.map((line) => [
          h("p", { class: "margin-id" }, "Line ", h("span", { class: "code" }, line.id), h("br"), "Beat ", h("span", { class: "code" }, line.beatId)),
          h(
            "div",
            { class: "page-text" },
            h("p", { class: "line-text read read-lg", "data-line-path": line.path, "data-artifact": block.artifactId, "data-revision": block.revision }, line.text),
            line.hold === null ? null : h("div", { class: "script-pause" }, h("p", { class: "pause-line" }, line.hold.line), h("p", { class: "read" }, line.hold.intent)),
          ),
        ]),
      ),
    ),
  );
}

/** Script: the script page. The stage page draws its Change form beside it (`stage/change.ts`). */
export const stage: StudioClientStageModule = {
  made({ view }) {
    const made = view.made;
    if (made.kind !== "document") return null;
    const content: HTMLElement[] = [];
    for (const block of made.blocks) {
      const drawn = block.type === "page" ? scriptPage(block) : genericBlock(block);
      if (drawn !== null) content.push(drawn);
    }
    return content.length === 0 ? null : content;
  },
};
