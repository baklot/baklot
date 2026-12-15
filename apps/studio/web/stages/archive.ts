import type { StudioBlock } from "../api.ts";
import { loadDeliveryStyles } from "../deliv-styles.ts";
import { h } from "../dom.ts";
import { genericBlock } from "../stage/blocks.ts";
import { archiveArea } from "./delivery.ts";
import type { StudioClientStageModule } from "./generic.ts";

type ArchiveBlock = Extract<StudioBlock, { readonly type: "archive" }>;

/**
 * Every version the archive keeps, one row each (7.5), for the owner and for a member alike: What, Version, Date, Digest and Record, each
 * cell carrying its column for a narrow screen. A date the record does not hold reads Not recorded.
 */
function ledger(block: ArchiveBlock): HTMLElement {
  return h(
    "div",
    { class: "scrolltable" },
    h(
      "table",
      { class: "ledger archive-ledger" },
      h("thead", null, h("tr", null, ["What", "Version", "Date", "Digest", "Record"].map((column) => h("th", { scope: "col" }, column)))),
      h("tbody", null, block.rows.map((row) => h(
        "tr",
        null,
        h("td", { "data-label": "What" }, row.what),
        h("td", { "data-label": "Version" }, row.version),
        h("td", { "data-label": "Date" }, row.date ?? "Not recorded"),
        h("td", { "data-label": "Digest" }, /^[0-9a-f]{12}$/.test(row.digest) ? h("code", null, row.digest) : row.digest),
        h("td", { "data-label": "Record" }, row.record),
      ))),
    ),
  );
}

/** Archive: the ledger of every kept version, then the audit exports, their links and Make an audit export now (7.5). */
export const stage: StudioClientStageModule = {
  styles: loadDeliveryStyles,
  made({ view, actions }) {
    const made = view.made;
    const area = archiveArea(view, actions);
    if (made.kind !== "document" && area === null) return null;
    return [h(
      "div",
      { class: "made-doc glass-page delivery-doc", "data-artifact": true },
      made.kind === "document" ? made.blocks.map((block) => (block.type === "archive" ? ledger(block) : genericBlock(block))) : null,
      area,
    )];
  },
};
