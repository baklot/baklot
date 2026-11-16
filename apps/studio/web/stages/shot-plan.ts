import type { StudioBlock } from "../api.ts";
import { h } from "../dom.ts";
import { genericBlock } from "../stage/blocks.ts";
import type { StudioClientStageModule } from "./generic.ts";

type ShotsBlock = Extract<StudioBlock, { readonly type: "shots" }>;

const SHOT_HEAD = ["Shot", "Scene", "Line", "Seconds", "Shows"] as const;

/** The shot list as a ledger: one row per shot in its order, each cell as the server sent it. */
function shotTable(block: ShotsBlock): HTMLElement {
  return h(
    "div",
    { class: "scrolltable" },
    h(
      "table",
      { class: "ledger shot-list" },
      h("thead", null, h("tr", null, SHOT_HEAD.map((cell) => h("th", { scope: "col" }, cell)))),
      h(
        "tbody",
        null,
        block.rows.map((row) =>
          h(
            "tr",
            null,
            h("th", { scope: "row", "data-label": "Shot" }, h("span", { class: "code" }, row.shot)),
            h("td", { "data-label": "Scene" }, h("span", { class: "code" }, row.scene)),
            h("td", { "data-label": "Line" }, h("span", { class: "code" }, row.line)),
            h("td", { "data-label": "Seconds", class: "num" }, row.seconds),
            h("td", { "data-label": "Shows", class: "read" }, row.shows),
          ),
        ),
      ),
    ),
  );
}

/** Shot list: the shots as a table. The plan checks are under Measured by tools, drawn by the stage page. */
export const stage: StudioClientStageModule = {
  made({ view }) {
    const made = view.made;
    if (made.kind !== "table" && made.kind !== "document") return null;
    const drawn = made.blocks.map((block) => (block.type === "shots" ? shotTable(block) : genericBlock(block)));
    return [h("div", { class: "made-doc glass-page shot-plan", "data-artifact": true }, drawn)];
  },
};
