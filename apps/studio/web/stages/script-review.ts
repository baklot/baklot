import type { StudioBlock } from "../api.ts";
import { h } from "../dom.ts";
import { genericBlock } from "../stage/blocks.ts";
import type { StudioClientStageModule } from "./generic.ts";

/**
 * Script review: the plan's checks as the reviewer read them. The assessment itself is evidence, not a document: the stage
 * page draws it under Read by agents (the assistant's read, or the line to connect one) and the plan checks under Measured
 * by tools. What was made here is the review's record when the server sends one, as a checklist of its points.
 */
function reviewBlock(block: StudioBlock): HTMLElement | null {
  if (block.type !== "points") return genericBlock(block);
  return h(
    "ol",
    { class: "checks review-checks" },
    block.items.map(([lead, text]) => h("li", { class: "check" }, h("p", { class: "check-line" }, h("span", { class: "chk-name" }, lead)), text === "" ? null : h("p", { class: "why read" }, text))),
  );
}

export const stage: StudioClientStageModule = {
  made({ view }) {
    const made = view.made;
    if (made.kind !== "document" && made.kind !== "checks" && made.kind !== "table") return null;
    return [h("div", { class: "made-doc glass-page script-review", "data-artifact": true }, made.blocks.map(reviewBlock))];
  },
};
