import type { StudioActivityView } from "../../../../packages/pipeline/src/hosted/studio/activity.ts";
import type { StudioProductionFrameView } from "../api.ts";
import { h } from "../dom.ts";
import { workspaceHead } from "../review/notes-calls.ts";

/**
 * Activity (L-PROV 8.7): each recorded run, newest first, as the server lists it: what ran, who ran it, its day and what
 * it cost. The server writes every cell, its note when earlier work is counted without a row, and the empty line.
 */
export function activityScreen(frame: StudioProductionFrameView, view: StudioActivityView): HTMLElement {
  return h(
    "div",
    { class: "frame-content activity-page" },
    workspaceHead(frame, "Activity", "Each recorded run: what ran, who ran it, when, and what it cost."),
    h(
      "div",
      { class: "glass-pane page-list" },
      view.runs.length === 0 ? null : h("div", { class: "scrolltable" }, h(
        "table",
        { class: "ledger activity" },
        h("thead", null, h("tr", null, ["What ran", "Who", "When", "Cost"].map((column) => h("th", { scope: "col" }, column)))),
        h("tbody", null, view.runs.map((run) => h(
          "tr",
          null,
          h("th", { scope: "row" }, run.what),
          h("td", { "data-label": "Who" }, run.who),
          h("td", { "data-label": "When" }, run.when),
          h("td", { "data-label": "Cost" }, run.cost),
        ))),
      )),
      view.note === null ? null : h("p", { class: "meta" }, view.note),
      view.empty === null ? null : h("p", null, view.empty),
    ),
  );
}
