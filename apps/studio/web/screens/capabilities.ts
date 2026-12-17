import type { StudioCategoryId } from "../../../../packages/core/src/provider-records.ts";
import type { StudioCapabilityMatrix, StudioCapabilityRow, StudioCapabilityState, StudioCoverage, StudioCoverageKind } from "../../../../packages/pipeline/src/hosted/studio/provider-coverage.ts";
import type { StudioUse } from "../../../../packages/pipeline/src/hosted/studio/provider-use.ts";
import { h, svg } from "../dom.ts";
import { categoryGlyph, kindGlyph, stateMark } from "../icons.ts";

/**
 * What each provider can make (provider capabilities section 5): the studio's coverage, the matrix of providers by kinds of
 * work with its legend, and at narrow widths one card per provider. It loads with the Providers, Prices and Set up pages'
 * lazy chunks, so the eager app.js carries none of it. Every sentence, state and label in a cell is the server's; the client
 * holds only the section's headings, the column heads, the switch's words and the links' words.
 */
export function capabilitiesSection(matrix: StudioCapabilityMatrix, coverage: StudioCoverage, categories: readonly { readonly id: StudioCategoryId; readonly label: string }[], onUse: (use: StudioUse) => void): HTMLElement {
  const fixable = coverage.kinds.filter((kind) => kind.fixable);
  const cannot = coverage.kinds.filter((kind) => !kind.ready && !kind.fixable);
  // Prices and Set up are read for the use this section is read for.
  const query = matrix.use === "commercial" ? "" : `?${new URLSearchParams({ use: matrix.use })}`;
  return h(
    "section",
    { class: "capabilities glass-pane", "aria-labelledby": "cap-title" },
    h(
      "div",
      { class: "cap-intro" },
      // The question and its answer, beside the switch that changes the answer.
      h(
        "div",
        { class: "cap-title-row" },
        h("div", { class: "cap-heading" }, h("h2", { id: "cap-title" }, "What each provider can make"), h("p", { id: "cap-answer", class: "cov-head" }, coverage.headline)),
        useSwitch("matrix-use", matrix.use, onUse),
      ),
      h(
        "div",
        { id: "cap-summary", class: "cap-summary" },
        fixable.length === 0 ? null : h("div", { class: "cov-group" }, h("h3", null, "You can fix these in setup"), coverageList(fixable)),
        cannot.length === 0 ? null : h("div", { class: "cov-group" }, h("h3", null, "Not yet possible"), coverageList(cannot)),
      ),
      h(
        "p",
        { class: "cap-actions" },
        fixable.length > 0 ? h("a", { class: "button lit", href: `/account/setup${query}` }, "Set up your studio") : h("a", { class: "button quiet", href: `/account/setup${query}` }, "Review your setup"),
        h("a", { class: "button quiet", href: `/account/prices${query}` }, "Compare prices"),
      ),
    ),
    h("div", { class: "cap-wrap" }, matrixTable(matrix, categories)),
    matrixCards(matrix),
    h(
      "details",
      { class: "legend-box" },
      h("summary", null, chevron(), "What the marks mean"),
      h("dl", { class: "legend" }, matrix.legend.map((item) => h("div", null, h("dt", null, stateMark(item.state), item.label), h("dd", null, item.line)))),
      h("p", { class: "meta" }, matrix.legendNote),
      h("p", { class: "meta" }, matrix.requestNote),
    ),
  );
}

/**
 * Commercial or not: the switch the Providers and Prices pages are read for. Each choice is a radio drawn as one half of a
 * segment; the radio is the whole half, so it is the target and carries the edge.
 */
export function useSwitch(id: string, use: StudioUse, onChange: (use: StudioUse) => void): HTMLFieldSetElement {
  const choices: readonly (readonly [StudioUse, string])[] = [["commercial", "Commercial"], ["non_commercial", "Not commercial"]];
  return h("fieldset", { class: "seg" }, h("legend", null, "The production is"), choices.map(([value, label]) => {
    const input = h("input", { type: "radio", name: id, id: `${id}-${value}`, value, checked: use === value });
    input.addEventListener("change", () => onChange(value));
    return h("label", { for: `${id}-${value}` }, input, h("span", null, label));
  }));
}

/**
 * The kinds of a coverage list, one entry for each reason the server gives: its mark, the kinds that share the reason, and
 * the reason once, linked when the server links it. Kinds keep the server's order inside their entry, and entries keep the
 * order of their first kind, so a reason the server gives five kinds is said once and not five times. The mark is ready,
 * or the state that keeps the kind from ready; a kind whose provider is ready and waits only on its making cap shows the
 * tick, as its key's step does once saved, since no key is missing for it.
 */
export function coverageList(kinds: readonly StudioCoverageKind[]): HTMLUListElement {
  const entries = new Map<string, { readonly state: StudioCapabilityState; readonly kinds: StudioCoverageKind[] }>();
  for (const kind of kinds) {
    const state: StudioCapabilityState = kind.ready || kind.state === "ready" ? "ready" : kind.state;
    const key = JSON.stringify([state, kind.reason, kind.path]);
    const entry = entries.get(key);
    if (entry === undefined) entries.set(key, { state, kinds: [kind] });
    else entry.kinds.push(kind);
  }
  return h("ul", { class: "cov-list" }, [...entries.values()].map(({ state, kinds: shared }) => {
    const first = shared[0]!;
    const linked = first.path !== null && first.linkText === first.reason;
    return h(
      "li",
      { class: "cov-entry", "data-kinds": shared.map((kind) => kind.id).join(" "), "data-state": state },
      stateMark(state),
      h(
        "div",
        { class: "cov-body" },
        h("ul", { class: "cov-kinds" }, shared.map((kind) => h("li", { "data-kind": kind.id }, kindGlyph(kind.id), kind.label))),
        h("p", { class: "cov-reason" }, linked ? h("a", { href: first.path }, first.reason) : first.reason),
      ),
    );
  }));
}

/** The key's stamp in the row: the server's word on its status patch, or plain words for a provider that takes no key. */
export function keyStamp(row: Pick<StudioCapabilityRow, "key">): HTMLElement {
  return row.key.status === null ? h("span", { class: "meta no-key-word" }, row.key.stamp) : h("span", { class: "stamp", "data-status": row.key.status }, row.key.stamp);
}

function chevron(): SVGSVGElement {
  const mark = svg("chevron");
  mark.classList.add("chev");
  return mark;
}

/**
 * Providers down, kinds of work across under their categories. Each cell is a mark with the server's sentence for it. The
 * rows and the narrow-width cards name their provider in their own attribute, so the category pane's provider rows stay the
 * page's only items marked `data-provider`.
 */
function matrixTable(matrix: StudioCapabilityMatrix, categories: readonly { readonly id: StudioCategoryId; readonly label: string }[]): HTMLElement {
  const groups: { category: StudioCategoryId; span: number }[] = [];
  for (const column of matrix.columns) {
    const last = groups[groups.length - 1];
    if (last !== undefined && last.category === column.category) last.span += 1;
    else groups.push({ category: column.category, span: 1 });
  }
  // A category's first column draws the rule that divides it from the one before.
  const starts = new Set(matrix.columns.flatMap((column, index) => (index > 0 && matrix.columns[index - 1]!.category !== column.category ? [index] : [])));
  return h(
    "table",
    { class: "cap-table", "aria-labelledby": "cap-title", "aria-describedby": "cap-answer cap-summary" },
    h("colgroup", null, h("col", { class: "c-name" }), h("col", { class: "c-key" }), matrix.columns.map(() => h("col", { class: "c-kind" }))),
    h(
      "thead",
      null,
      h("tr", { class: "cat-row" }, h("td", { colspan: 2, class: "cap-corner" }), groups.map((group) => h(
        "th",
        { scope: "colgroup", colspan: group.span, class: "cat-head" },
        h("span", { class: "cat-label" }, categoryGlyph(group.category), categories.find((category) => category.id === group.category)?.label ?? group.category),
      ))),
      h(
        "tr",
        { class: "cap-row" },
        h("th", { scope: "col", class: "col-name" }, "Provider"),
        h("th", { scope: "col", class: "col-key" }, "Key"),
        matrix.columns.map((column, index) => h("th", { scope: "col", class: `cap-head${starts.has(index) ? " cat-start" : ""}`, "data-kind": column.id }, h("span", { class: "cap-label" }, kindGlyph(column.id), h("span", null, column.label)))),
      ),
    ),
    h("tbody", null, matrix.rows.map((row) => h(
      "tr",
      { class: row.routed ? "is-routed" : "is-listed", "data-cap-provider": row.provider },
      h("th", { scope: "row", class: "col-name" }, h("a", { href: row.path }, row.name)),
      h("td", { class: "col-key" }, keyStamp(row)),
      row.cells.map((cell, index) => {
        const said = [`${matrix.columns[index]!.label}: ${cell.text}`, cell.detail, cell.requestNote].filter((line) => line !== null).join(" ");
        return h(
          "td",
          { class: `cell s-${cell.state}${starts.has(index) ? " cat-start" : ""}`, title: said, "data-kind": cell.kind, "data-state": cell.state },
          stateMark(cell.state),
          cell.noted ? h("span", { class: "ready-note", "aria-hidden": "true" }) : null,
          h("span", { class: "visually-hidden" }, said),
        );
      }),
    ))),
  );
}

/**
 * At narrow widths: a card for each provider the studio sends work to, with the kinds it offers and each state in the
 * server's few words; the providers it only lists fold into one disclosure.
 */
function matrixCards(matrix: StudioCapabilityMatrix): HTMLElement {
  const card = (row: StudioCapabilityRow) => h(
    "li",
    { class: "cap-card", "data-cap-provider": row.provider },
    h("div", { class: "card-head" }, h("h3", null, h("a", { href: row.path }, row.name)), keyStamp(row)),
    h("ul", { class: "card-caps" }, row.cells.flatMap((cell, index) => (cell.state === "not_offered" ? [] : [h(
      "li",
      { class: `s-${cell.state}`, "data-kind": cell.kind, title: cell.text },
      stateMark(cell.state),
      h("span", { class: "card-line" }, h("span", { class: "card-cap" }, kindGlyph(cell.kind), matrix.columns[index]!.label), h("span", { class: "card-state" }, cell.short)),
    )]))),
    row.notOfferedLine === null ? null : h("p", { class: "meta card-none" }, row.notOfferedLine),
  );
  const listed = matrix.rows.filter((row) => !row.routed);
  return h(
    "div",
    { class: "cap-cards" },
    h("ul", { class: "card-list" }, matrix.rows.filter((row) => row.routed).map(card)),
    listed.length === 0 ? null : h("details", { class: "listed-box" }, h("summary", null, chevron(), matrix.listedLine), h("ul", { class: "card-list" }, listed.map(card))),
  );
}
