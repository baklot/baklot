import type { StudioModelPageView } from "../../../../packages/pipeline/src/hosted/studio/provider-pages.ts";
import { h } from "../dom.ts";
import { linkedLine } from "../stage/head.ts";
import { ruleRow, sourcesBox, statusStamp } from "./providers.ts";

/**
 * A model (L-PROV 8.4): what it is and whether the studio uses it, what it can do beside its limits, listed price and
 * terms, every provider that offers the same model with the one the studio uses and why, and its jobs. Every value is
 * the server's; the client holds the section names and the column names only.
 */
export function modelScreen(view: StudioModelPageView): HTMLElement {
  const row = view.row;
  return h(
    "div",
    { class: "account stack model" },
    h(
      "header",
      { class: "screen-head glass-rail stacked" },
      h("h1", { tabindex: "-1" }, view.name),
      h("p", { class: "lead" }, linkedLine(view.lead, view.leadLinks)),
      h("p", { class: "model-status" }, statusStamp(row.statusStamp, row.status)),
      view.neverLine === null ? null : h("p", { class: "model-note" }, view.neverLine),
    ),
    h(
      "div",
      { class: "model-grid" },
      h(
        "section",
        { class: "glass-pane model-facts", "aria-labelledby": "can-title" },
        h("h2", { id: "can-title" }, "What it can do"),
        h("ul", { class: "ruled facts" }, row.facts.map((fact) => h("li", null, h("span", null, fact.phrase), h("span", { class: "answer" }, fact.value)))),
      ),
      h(
        "div",
        { class: "glass-pane model-side" },
        part("limits-title", "Limits", h("div", { class: "rules" }, view.limits.map(([label, value]) => ruleRow(label, value)))),
        part("price-title", "Listed price", h("p", null, view.price)),
        part("commercial-title", "Commercial work", h("p", null, view.commercialLine)),
      ),
    ),
    view.offeredBy === null ? null : h(
      "section",
      { class: "glass-pane model-offers", "aria-labelledby": "offers-title" },
      h("h2", { id: "offers-title" }, "Offered by"),
      h("p", null, view.offeredBy.lead),
      h(
        "div",
        { class: "scrolltable" },
        h(
          "table",
          { class: "ledger offer-table", "aria-labelledby": "offers-title" },
          h("thead", null, h("tr", null, ["Provider", "Listed price", "Commercial work", "Your key", "The studio"].map((column) => h("th", { scope: "col" }, column)))),
          h("tbody", null, view.offeredBy.rows.map((offer) => h(
            "tr",
            { "data-provider": offer.provider, "aria-current": offer.current ? "page" : undefined },
            h("th", { scope: "row" }, h("a", { href: offer.path, "aria-current": offer.current ? "page" : undefined }, offer.providerName)),
            h("td", { "data-label": "Listed price" }, offer.listed),
            h("td", { "data-label": "Commercial work" }, offer.commercial),
            h("td", { "data-label": "Your key" }, offer.key),
            h("td", { "data-label": "The studio" }, offer.studio),
          ))),
        ),
      ),
    ),
    h(
      "section",
      { class: "glass-pane model-jobs", "aria-labelledby": "jobs-title" },
      h("h2", { id: "jobs-title" }, "Jobs"),
      h("ul", { class: "ruled jobs" }, view.jobs.map((job) => h(
        "li",
        { "data-job": job.operationClass },
        h("div", { class: "job-head" }, h("h3", null, job.job)),
        h("p", { class: "job-line" }, statusStamp(job.stamp, job.line)),
      ))),
      h("p", { class: "meta" }, view.comparison),
      sourcesBox(view.sources, view.sourceLinks),
    ),
  );
}

function part(id: string, title: string, body: HTMLElement): HTMLElement {
  return h("section", { class: "part", "aria-labelledby": id }, h("h2", { id }, title), body);
}
