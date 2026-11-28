/**
 * A checkpoint (L-K section 5, the mock's `engine` page): where the engine stands on intent, produce or deliver, in the
 * server's words, and the stages of the phases it covers with each one's status. An import has no checkpoints, and says so.
 */

import type { StudioProductionFrameView } from "../api.ts";
import type { StudioCheckpointView } from "../api-workspace.ts";
import { h } from "../dom.ts";
import { workspaceHead } from "../review/notes-calls.ts";
import { stagePath } from "../stage/head.ts";

export function checkpointScreen(frame: StudioProductionFrameView, view: StudioCheckpointView): HTMLElement {
  return h(
    "div",
    { class: "frame-content review-page workspace-page", "data-page": "checkpoint", "data-checkpoint": view.checkpoint },
    workspaceHead(frame, view.heading, null),
    h(
      "div",
      { class: "glass-pane page-list" },
      h("p", { class: "stage-status" }, h("span", { class: "stamp", "data-status": view.stamp }, view.word), h("span", { class: "stage-line" }, view.line)),
      view.stages.length === 0 ? null : h("h2", null, "Its stages"),
      view.stages.length === 0 ? null : h(
        "ul",
        { class: "gate-list" },
        view.stages.map((stage) => h("li", null, h("a", { href: stagePath(view.productionId, stage.id) }, stage.label), h("span", { class: "stamp", "data-status": stage.stamp }, stage.word))),
      ),
    ),
  );
}
