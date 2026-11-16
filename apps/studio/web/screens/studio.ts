import frame from "../../../../contracts/studio/stage-frame.json";
import type { StudioHomeView, StudioSpendView } from "../api.ts";
import { h } from "../dom.ts";

const SVG_NS = "http://www.w3.org/2000/svg";
/** The word for each form, from the registry's frame (the same map the server's scope words use). */
const FORM_WORDS: Readonly<Record<string, string>> = frame.formWords;

/** Productions: each production as one row to the stage that waits, with its form, its scope words and its spend. */
export function studioScreen(view: StudioHomeView): HTMLElement {
  const head = h(
    "header",
    { class: "studio-head glass-pane" },
    h(
      "div",
      null,
      h("h1", { tabindex: "-1" }, "Productions"),
      h("p", { class: "lead" }, "Films, episodes, commercials and podcasts, each through the same 44 stages."),
    ),
    h("a", { class: "button lit", href: "/studio/new", "data-primary": true }, "New production"),
  );
  if (view.items.length === 0) {
    return h("div", { class: "studio" }, head, h("section", { class: "board glass-pane is-empty", "aria-label": "Productions" }, h("p", { class: "empty" }, "No studio productions yet.")));
  }
  return h(
    "div",
    { class: "studio" },
    head,
    h(
      "section",
      { class: "project-list glass-pane", "aria-label": "Productions" },
      view.items.map((item) => {
        const row = h(
          "a",
          { class: "project-row", href: `/studio/${encodeURIComponent(item.productionId)}/${encodeURIComponent(item.waiting.id)}` },
          h("div", { class: "project-thumb viewer form-tile" }, h("span", null, item.form === null ? "" : (FORM_WORDS[item.form] ?? item.form))),
          h("div", null, h("h2", null, item.title), h("p", { class: "project-form" }, item.scope), spendBlock(item.spend)),
          h("p", { class: "project-stage" }, h("span", null, item.waiting.label), h("span", { class: "stamp", "data-status": item.waiting.stamp }, item.waiting.word)),
        );
        // A row is one link, so the way to set a limit sits just under it.
        return item.spend.budgetMicros === null || item.spend.budgetMicros === 0
          ? [row, h("p", { class: "row-limits" }, h("a", { href: "/account/limits" }, "Spending limits"))]
          : row;
      }),
    ),
  );
}

/**
 * What a production has spent against its limit: the server's line as it is, and under it, when a limit is set, a thin
 * meter of spent (solid) then reserved (outline) against the limit. The words say both; the meter is not read aloud.
 */
export function spendBlock(spend: StudioSpendView): HTMLElement {
  const limit = spend.budgetMicros;
  return h("div", { class: "spend" }, h("p", { class: "spend-line" }, spend.line), limit === null || limit === 0 ? null : meter(spend.spentMicros, spend.reservedMicros, limit));
}

function meter(spentMicros: number, reservedMicros: number, limit: number): SVGSVGElement {
  const spent = Math.min(100, (100 * spentMicros) / limit);
  const reserved = Math.min(100 - spent, (100 * reservedMicros) / limit);
  const root = document.createElementNS(SVG_NS, "svg");
  for (const [name, value] of Object.entries({ class: "spend-meter", viewBox: "0 0 100 4", preserveAspectRatio: "none", "aria-hidden": "true", focusable: "false" })) root.setAttribute(name, value);
  const bar = (cls: string, x: number, width: number) => {
    const rect = document.createElementNS(SVG_NS, "rect");
    for (const [name, value] of Object.entries({ class: cls, x: x.toFixed(2), width: width.toFixed(2), height: "4" })) rect.setAttribute(name, value);
    root.appendChild(rect);
  };
  bar("spend-track", 0, 100);
  if (spent > 0) bar("spend-spent", 0, spent);
  if (reserved > 0) bar("spend-reserved", spent, reserved);
  return root;
}
