import type { StudioStageCost, StudioStageView } from "../api.ts";
import { type Child, h, replaceChildren } from "../dom.ts";
import { dayMonth, stagePath } from "./head.ts";

export const DETAILS_TABS = ["Evidence", "Versions", "Depends on", "Cost", "Files"] as const;
export type DetailsTab = (typeof DETAILS_TABS)[number];

const tabId = (tab: DetailsTab): string => `details-tab-${tab.toLowerCase().replace(/\s+/g, "-")}`;

/**
 * A cost row's micro-dollars in dollars and cents, rounded half up, `under $0.01` above zero and below a cent. The same
 * rule as the server's `studioMoney`; the server sends cost rows as figures, not lines.
 */
function money(micros: number): string {
  if (micros > 0 && micros < 10_000) return "under $0.01";
  const cents = Math.floor(micros / 10_000) + (micros % 10_000 >= 5_000 ? 1 : 0);
  return `$${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
}

/** A record: each label with its fact. A pair with no fact is left out. */
function record(pairs: readonly (readonly [string, Child])[]): HTMLElement {
  return h("dl", { class: "detail-record" }, pairs.filter(([, value]) => value !== null && value !== undefined && value !== "").map(([label, value]) => h("div", null, h("dt", null, label), h("dd", null, value))));
}

function stageList(view: StudioStageView, links: readonly { readonly id: string; readonly label: string; readonly stamp: string; readonly word: string }[]): HTMLElement {
  return h("ul", { class: "gate-list" }, links.map((link) => h("li", null, h("a", { href: stagePath(view.productionId, link.id) }, link.label), h("span", { class: "stamp", "data-status": link.stamp }, link.word))));
}

function costRecord(cost: StudioStageCost): HTMLElement {
  return h(
    "article",
    { class: "detail-item" },
    record([
      ["Provider key", `${cost.provider} · ${cost.model}`],
      ["Quoted", money(cost.quoted)],
      ["Reserved", cost.reserved === 0 ? null : money(cost.reserved)],
      ["Spent", cost.spent === null ? null : money(cost.spent)],
      ["Record", h("code", null, cost.record)],
    ]),
  );
}

function body(view: StudioStageView, tab: DetailsTab): Child {
  switch (tab) {
    case "Evidence": {
      const tools = view.tools.map((tool) =>
        h(
          "article",
          { class: "detail-item" },
          h("h3", null, tool.lead),
          record([
            ["Result", tool.value],
            ["Tool", tool.tool],
            ["Command", tool.detail.command === null ? null : h("code", null, tool.detail.command)],
            ["Input", tool.detail.input.length === 0 ? null : tool.detail.input.join(", ")],
            ["sha256", h("code", null, tool.detail.sha256)],
            ["Raw values", tool.detail.values === null ? null : h("pre", null, JSON.stringify(tool.detail.values, null, 1))],
            ["Ran", tool.detail.ran === null ? null : dayMonth(tool.detail.ran)],
            ["Note", tool.detail.note],
          ]),
        ));
      const agents = view.agents.map((read) =>
        h(
          "article",
          { class: "detail-item" },
          h("h3", null, read.role),
          record([
            ["Watched or read", read.detail.watched],
            ["The whole read", h("span", { class: "read" }, read.read)],
            ["Answered", read.answered],
            ["Recorded in", read.detail.source],
            ["Watched by a person", "No"],
          ]),
        ));
      return [
        view.detailsNote.map((line) => h("p", null, line)),
        h("h3", { class: "details-sub" }, "Measured by tools"),
        tools.length === 0 ? h("p", null, view.empty.tools) : tools,
        h("h3", { class: "details-sub" }, "Read by agents"),
        agents.length === 0 ? h("p", null, view.empty.agents) : agents,
      ];
    }
    case "Versions":
      return view.versions.length === 0
        ? h("p", null, "Nothing has been made at this stage yet.")
        : h("ol", { class: "version-list" }, view.versions.map((version) => h("li", null, h("p", null, h("strong", null, `Version ${version.version}`), `, ${dayMonth(version.date)}`), h("p", null, version.summary), h("p", { class: "meta" }, `Made by ${version.by}`))));
    case "Depends on":
      return [
        h("h3", { class: "details-sub" }, "Made from"),
        view.inputs === "every" ? h("p", null, "Every stage.") : view.inputs.length === 0 ? h("p", null, "Nothing. This is where the work starts.") : stageList(view, view.inputs),
        h("h3", { class: "details-sub" }, "Feeds"),
        view.feeds.length === 0 ? h("p", null, "Nothing after it.") : stageList(view, view.feeds),
        h("h3", { class: "details-sub" }, "Goes out of date when"),
        h("p", null, view.inputs === "every" || view.inputs.length > 0 ? "Any stage it is made from gets a new version." : "Nothing: it is made from no other stage."),
      ];
    case "Cost":
      return [
        h("p", null, view.spend.line),
        view.cost.map(costRecord),
        view.costEmpty === null ? null : h("p", null, view.costEmpty),
        view.costNote === null ? null : h("p", null, view.costNote),
      ];
    case "Files":
      return view.files.length === 0
        ? h("p", null, "No file is made or read at this stage yet.")
        : h("ul", { class: "file-list" }, view.files.map((file) => h("li", null, h("p", null, h("strong", null, file.name)), h("p", null, `${file.bytes} bytes`), h("p", null, h("code", null, file.sha256)))));
  }
}

/** The Details panel's content: its head with Close, the five tabs, and the selected tab's body. */
export function detailsPanel(view: StudioStageView, close: () => void): HTMLElement[] {
  let selected: DetailsTab = "Evidence";
  const panel = h("div", { class: "context-body", id: "details-body", role: "tabpanel", tabindex: "0" });
  const buttons = DETAILS_TABS.map((tab) => {
    const button = h("button", { type: "button", role: "tab", id: tabId(tab), "aria-controls": "details-body", "data-action": `details-tab:${tab}` }, tab);
    button.addEventListener("click", () => select(tab));
    return button;
  });
  const select = (tab: DetailsTab): void => {
    selected = tab;
    for (const [index, button] of buttons.entries()) {
      const on = DETAILS_TABS[index] === selected;
      button.setAttribute("aria-selected", String(on));
      button.tabIndex = on ? 0 : -1;
    }
    panel.setAttribute("aria-labelledby", tabId(selected));
    replaceChildren(panel, body(view, selected));
  };
  const tabs = h("div", { class: "details-tabs", role: "tablist", "aria-label": "Details" }, buttons);
  tabs.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    const index = DETAILS_TABS.indexOf(selected);
    const next = DETAILS_TABS[(index + (event.key === "ArrowRight" ? 1 : DETAILS_TABS.length - 1)) % DETAILS_TABS.length]!;
    select(next);
    buttons[DETAILS_TABS.indexOf(next)]!.focus();
    event.preventDefault();
  });
  const closeButton = h("button", { type: "button", class: "quiet", "data-action": "details-close" }, "Close");
  closeButton.addEventListener("click", close);
  select(selected);
  return [h("div", { class: "context-head" }, h("h2", { class: "details-title" }, "Details"), closeButton), tabs, panel];
}
