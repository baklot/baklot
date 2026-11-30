import type { StudioProvidersView } from "../../../../packages/pipeline/src/hosted/studio/provider-pages.ts";
import type { StudioUse } from "../../../../packages/pipeline/src/hosted/studio/provider-use.ts";
import { type Child, h, svg } from "../dom.ts";
import { linkedLine } from "../stage/head.ts";

/**
 * Providers (L-PROV 8.2, provider capabilities section 5): the companies whose models the studio runs, what each can make
 * (the capabilities section, built by its lazy chunk), what the account has spent and reserved, a tab for each category,
 * and the category's pane with the studio's picks and each provider's row. Every sentence, amount and label after the head
 * is the server's; the client holds only the head's words, the rules' names and the links' words. A category tab keeps the
 * use the matrix is read for; `prices` is the Prices page for the category's first kind of work in that use.
 */
export function providersScreen(view: StudioProvidersView, capabilities: HTMLElement, use: StudioUse, prices: string): HTMLElement {
  return h(
    "div",
    { class: "account stack providers wide" },
    h(
      "header",
      { class: "screen-head glass-rail stacked" },
      h("h1", { tabindex: "-1" }, "Providers"),
      h("p", { class: "lead" }, "The companies whose models the studio runs, on your own keys. For every job, the studio picks the model that can do it at the lowest price."),
    ),
    capabilities,
    spendPane([
      ["Spent this month", view.spend.amounts.month],
      ["Reserved now", view.spend.amounts.reserved],
      ["Spent in total", view.spend.amounts.spent],
    ], view.spend.note),
    h(
      "div",
      { class: "category-rail glass-rail" },
      h(
        "nav",
        { class: "rail-links", "aria-label": "Categories" },
        view.categories.map((category) => h(
          "a",
          { href: `/account/providers?${new URLSearchParams({ category: category.id, ...(use === "commercial" ? {} : { use }) })}`, "data-category": category.id, "aria-current": category.id === view.category.id ? "page" : undefined },
          category.label,
        )),
      ),
    ),
    h(
      "section",
      { class: "category glass-pane", "aria-labelledby": "category-title" },
      h("h2", { id: "category-title" }, view.category.label),
      h("p", null, view.category.sentence),
      view.pickLines.length === 0 ? null : h("ul", { class: "picked" }, view.pickLines.map((pick) => h("li", null, linkedLine(pick.line, pick.links)))),
      h("p", { class: "meta" }, view.comparison, " ", h("a", { href: prices, "data-action": "compare-prices" }, "Compare prices")),
      h(
        "ul",
        { class: "ruled provider-list" },
        view.providers.map((provider) => h(
          "li",
          { class: "provider-row", "data-provider": provider.id },
          h(
            "div",
            { class: "provider-name" },
            h("h3", null, h("a", { href: provider.path }, provider.name)),
            provider.key.stampStatus === null || provider.key.stamp === null ? null : statusStamp(provider.key.stampStatus, provider.key.stamp),
          ),
          h("div", { class: "provider-about" }, h("p", null, provider.summary), h("p", { class: "meta" }, provider.use)),
        )),
      ),
    ),
  );
}

/** A record row, as the approved mock draws one: what it is on the left, the fact on the right. */
export function ruleRow(label: string, value: Child): HTMLElement {
  return h("div", { class: "rule" }, h("strong", null, label), h("div", null, value));
}

/**
 * The spending beside the providers: each rule's name with the server's amount in tabular figures, the server's note
 * when earlier work is counted without a row, and the way to the limits.
 */
export function spendPane(rows: readonly (readonly [string, string])[], note: string | null): HTMLElement {
  return h(
    "div",
    { class: "spend-pane glass-pane" },
    h("div", { class: "rules" }, rows.map(([label, value]) => ruleRow(label, h("span", { class: "num" }, value)))),
    note === null ? null : h("p", { class: "meta" }, note),
    h("p", { class: "spend-link" }, h("a", { href: "/account/limits" }, "Spending limits")),
  );
}

/** A stamp: the chart patch for the server's status, and the server's word or line beside it. */
export function statusStamp(status: string, words: string): HTMLElement {
  return h("span", { class: "stamp", "data-status": status }, words);
}

/**
 * Where a page's facts come from: one line per source as the server wrote it. A line the server gives a document for
 * opens that document in a new tab, so the studio page stays where it was.
 */
export function sourcesBox(lines: readonly string[], links: readonly { readonly line: string; readonly href: string }[]): HTMLElement | null {
  if (lines.length === 0) return null;
  const hrefs = new Map(links.filter((link) => /^https?:\/\//.test(link.href)).map((link) => [link.line, link.href]));
  const chevron = svg("chevron");
  chevron.classList.add("chev");
  return h(
    "details",
    { class: "sources" },
    h("summary", null, chevron, "Where these facts come from"),
    h("ul", { class: "plain-list" }, lines.map((line) => {
      const href = hrefs.get(line);
      return h("li", null, href === undefined ? line : h("a", { href, target: "_blank", rel: "noopener noreferrer" }, line));
    })),
  );
}
