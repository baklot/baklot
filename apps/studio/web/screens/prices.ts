import type { StudioPriceCite, StudioPriceIndexOffer, StudioPriceIndexView } from "../../../../packages/pipeline/src/hosted/studio/price-index.ts";
import type { StudioUse } from "../../../../packages/pipeline/src/hosted/studio/provider-use.ts";
import { h, svg } from "../dom.ts";
import { stateMark } from "../icons.ts";
import { providerPath } from "../paths.ts";
import { useSwitch } from "./capabilities.ts";

type PriceGroup = StudioPriceIndexView["groups"][number];

export interface PricesHooks {
  /**
   * Reads the index again for the kind of work or the use the person changed; the other keeps the value the address holds
   * now, which a newer choice still being read may have set. Focus goes back to the control that asked.
   */
  readonly choose: (change: { readonly kind: string } | { readonly use: StudioUse }, focus: string) => void;
}

/**
 * Prices (provider capabilities section 5): what each provider charges for one kind of work's reference job, offer by
 * offer, grouped by the model the catalog sources them as, with the studio's pick and what it would move to. It loads with
 * its lazy chunk. Every sentence, amount and date is the server's; the client holds the head's words, the column heads and
 * the switch's words.
 */
export function pricesScreen(view: StudioPriceIndexView, hooks: PricesHooks): HTMLElement {
  const groups = [...new Set(view.kinds.map((kind) => kind.group))];
  const select = h("select", { id: "price-kind", name: "kind" }, groups.map((group) => h(
    "optgroup",
    { label: group },
    view.kinds.filter((kind) => kind.group === group).map((kind) => h("option", { value: kind.id, selected: kind.id === view.kind }, kind.label)),
  )));
  select.addEventListener("change", () => hooks.choose({ kind: select.value }, "#price-kind"));
  const controls = h(
    "form",
    { class: "price-controls glass-pane", "data-action": "price-controls" },
    h("div", { class: "field" }, h("label", { for: "price-kind" }, view.labels.work), select),
    h("p", { class: "ref-job" }, h("span", { class: "ref-label" }, "Reference job"), h("span", { class: "ref-value" }, view.referenceJob)),
    useSwitch("price-use", view.use, (use) => hooks.choose({ use }, `#price-use-${use}`)),
    h("p", { class: "hint" }, view.referenceClassLine),
  );
  controls.addEventListener("submit", (event) => event.preventDefault());
  const picked = view.groups.some((group) => group.offers.some((offer) => offer.standing === "picked"));
  const unmatched = view.groups.find((group) => group.identity === null);
  // The model the studio picks reads first, under the answer, then the ones it would fall back to, then the rest in the
  // server's order: the pick is where the comparison is checked, so it is not left somewhere down a long page.
  const rank = (group: PriceGroup) => (group.offers.some((offer) => offer.standing === "picked") ? 0 : group.offers.some((offer) => offer.standing === "fallback") ? 1 : 2);
  const matched = view.groups.filter((group) => group.identity !== null).sort((a, b) => rank(a) - rank(b));
  return h(
    "div",
    { class: "account stack prices wide" },
    h(
      "header",
      { class: "screen-head glass-rail stacked" },
      h("h1", { tabindex: "-1" }, "Prices"),
      h("p", { class: "meta revision", title: view.catalogRevision }, view.catalogLine),
    ),
    controls,
    h(
      "section",
      { class: "price-answer glass-pane", "aria-labelledby": "answer-title", "aria-live": "polite" },
      h("h2", { id: "answer-title" }, view.kindLabel),
      h("p", { class: "answer-line" }, picked ? stateMark("ready") : null, h("span", null, view.pick)),
      h("p", null, view.runDifference),
      view.fallbackOrder.length === 0
        ? h("p", { class: "meta" }, view.labels.noFallbacks)
        : h("div", { class: "chain" }, h("h3", null, view.labels.fallbacks), h("ol", { class: "chain-list" }, view.fallbackOrder.map((line) => h("li", null, line)))),
    ),
    matched.map((group, index) => h(
      "section",
      { class: "price-group glass-pane", "aria-labelledby": `price-group-${index}`, "data-identity": group.identity },
      h("h2", { id: `price-group-${index}` }, group.label, " ", h("code", { class: "id" }, group.identity)),
      group.offers.every((offer) => offer.standing === "excluded")
        ? offerDisclosure(group, view, `price-group-${index}`, `Compare ${group.offers.length} excluded ${group.offers.length === 1 ? "offer" : "offers"}`)
        : priceTable(group.offers, view, `price-group-${index}`),
    )),
    unmatched === undefined ? null : unmatchedPane(unmatched, view),
  );
}

/** The offers the catalog cannot match across providers: each at its own price, folded under the server's count. */
function unmatchedPane(group: PriceGroup, view: StudioPriceIndexView): HTMLElement {
  return h(
    "section",
    { class: "price-group unmatched glass-pane", "aria-labelledby": "price-unmatched" },
    h("h2", { id: "price-unmatched" }, group.label),
    offerDisclosure(group, view, "price-unmatched", view.unmatchedLine),
  );
}

function offerDisclosure(group: PriceGroup, view: StudioPriceIndexView, id: string, label: string): HTMLElement {
  const chevron = svg("chevron");
  chevron.classList.add("chev");
  return h("details", { class: "more-unmatched" }, h("summary", null, chevron, label), priceTable(group.offers, view, id));
}

/**
 * One row for each offer: who offers it, its name there, its listed price, what a run is bound to, and where it stands.
 * Each cell's facts sit in one block, so on a phone the column's name stands beside them as a pair.
 */
function priceTable(offers: readonly StudioPriceIndexOffer[], view: StudioPriceIndexView, labelledBy: string): HTMLElement {
  const heads = ["Provider", "Provider model", view.labels.listed, view.labels.reference, view.labels.standing];
  return h(
    "table",
    { class: "ledger price-table", "aria-labelledby": labelledBy },
    h("thead", null, h("tr", null, heads.map((head) => h("th", { scope: "col" }, head)))),
    h("tbody", null, offers.map((offer) => h(
      "tr",
      { class: offer.standing === "picked" ? "is-pick" : undefined, "data-provider": offer.provider, "data-model": offer.model, "data-standing": offer.standing },
      h("th", { scope: "row" }, h("a", { href: providerPath(offer.provider) }, offer.providerName)),
      h("td", { "data-label": heads[1] }, h("div", null, offer.name)),
      h("td", { "data-label": heads[2] }, priceCell(offer.listed)),
      h("td", { "data-label": heads[3] }, priceCell(offer.reference)),
      h("td", { "data-label": heads[4] }, h(
        "div",
        null,
        offer.standing === "picked" ? h("span", { class: "picked-word" }, stateMark("ready"), offer.standingLine) : offer.standingLine,
        offer.hold === null ? null : h("span", { class: "row-note hold-note" }, stateMark("held"), h("span", null, offer.hold)),
      )),
    ))),
  );
}

/**
 * A price: the amount in tabular figures when there is one, the server's note, and its source with the day it was read. A
 * source with an address is one link, its source and day together, so the whole line is the 44 px target.
 */
function priceCell(price: { readonly amount: string | null; readonly note: string; readonly cite: StudioPriceCite | null }): HTMLElement {
  const cite = price.cite;
  return h(
    "div",
    null,
    price.amount === null ? null : h("strong", { class: "num" }, price.amount),
    h("span", { class: "row-note" }, price.note),
    cite === null ? null : cite.href === null
      ? h("span", { class: "row-note cite" }, cite.text, ", ", cite.date)
      : h("a", { class: "row-note cite", href: cite.href, target: "_blank", rel: "noopener noreferrer" }, cite.text, ", ", cite.date),
  );
}
