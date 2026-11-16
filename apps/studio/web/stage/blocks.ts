import type { StudioBlock } from "../api.ts";
import { h } from "../dom.ts";

/** One row of a record: what it is on the left, the fact on the right (the mock's `.rule`). */
export function ruleRow(label: string, value: Node | string): HTMLElement {
  return h("div", { class: "rule" }, h("strong", null, label), h("div", null, value));
}

/**
 * The generic blocks every stage can show: `rows`, `read`, `heading`, `list`, `quote`, `points` and `table`. A block of any
 * other type belongs to the module of the stage that makes it and is drawn there; here it is null.
 */
export function genericBlock(block: StudioBlock): HTMLElement | null {
  switch (block.type) {
    case "rows":
      return h("div", { class: "rules" }, block.rows.map(([label, value]) => ruleRow(label, value)));
    case "read":
      return h("p", { class: "read" }, block.text);
    case "heading":
      return h("h3", { class: "made-heading" }, block.text);
    case "list":
      return h("ul", { class: "made-list" }, block.items.map((item) => h("li", null, item)));
    case "quote":
      return h("blockquote", { class: "read read-lg made-quote" }, block.text);
    case "points":
      return h("ol", { class: "read-points" }, block.items.map(([lead, text]) => h("li", null, h("p", null, h("strong", null, lead)), text === "" ? null : h("p", { class: "read" }, text))));
    case "table":
      return h(
        "div",
        { class: "scrolltable" },
        h(
          "table",
          { class: "ledger" },
          h("thead", null, h("tr", null, block.head.map((cell) => h("th", { scope: "col" }, cell)))),
          h("tbody", null, block.rows.map((row) => h("tr", null, row.map((cell, index) => h("td", { "data-label": block.head[index] ?? "" }, cell))))),
        ),
      );
    case "source":
      return h("div", { class: "rules" }, block.entries.map((entry) => [
        entry.id === null ? null : ruleRow("Source", entry.id),
        ruleRow("Claim", entry.claim),
        entry.supportingPassage === null ? null : ruleRow("Supporting passage", h("p", { class: "read" }, entry.supportingPassage)),
        entry.useLimit === null ? null : ruleRow("Use limit", entry.useLimit),
        entry.published === null ? null : ruleRow("Published", entry.published),
        entry.note === null ? null : h("p", { class: "read" }, entry.note),
      ]));
    default:
      return null;
  }
}
