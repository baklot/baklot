/**
 * History (L-F section 12, the mock's `history` page): in registry order, every stage that has made something, with its
 * versions as the server lists them and each version's date and summary as the server prints them. The server answers
 * it for the owner and a delegate only.
 */

import type { StudioHistoryView, StudioProductionFrameView } from "../api.ts";
import { h } from "../dom.ts";
import { stagePath } from "../stage/head.ts";
import { workspaceHead } from "./notes-calls.ts";

export function historyScreen(frame: StudioProductionFrameView, view: StudioHistoryView): HTMLElement {
  return h(
    "div",
    { class: "frame-content review-page" },
    workspaceHead(frame, "History", "Each version that was made, with its date."),
    h(
      "div",
      { class: "glass-pane page-list" },
      view.groups.length === 0
        ? h("p", null, "Nothing has been made yet.")
        : view.groups.map((group) =>
          h(
            "section",
            { class: "history-part", "data-stage": group.stage.id },
            h("h2", null, h("a", { href: stagePath(view.productionId, group.stage.id) }, group.stage.label)),
            h("ol", { class: "version-list" }, group.versions.map((version) =>
              h("li", null, h("p", null, h("strong", null, `Version ${version.version}`), `, ${version.date}`), h("p", null, version.summary)))),
          )),
    ),
  );
}
