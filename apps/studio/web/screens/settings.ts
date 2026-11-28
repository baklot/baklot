/**
 * Production settings (L-K section 5, the mock's `project` page): the production's own facts as the studio keeps them, with
 * what it has spent. Nothing here is set by hand: the owner changes the limit on Spending limits, with a passkey. An import
 * also says where it came from, and that it cannot spend.
 */

import type { StudioProductionFrameView } from "../api.ts";
import type { StudioProductionSettingsView } from "../api-workspace.ts";
import { h } from "../dom.ts";
import { workspaceHead } from "../review/notes-calls.ts";
import { dayWords } from "../stage/records.ts";

/** A rule row: what it is, then what it says. */
function rule(label: string, says: Node | string): HTMLElement {
  return h("div", { class: "rule" }, h("strong", null, label), h("div", null, says));
}

function rules(rows: readonly (readonly [string, string])[]): HTMLElement {
  return h("div", { class: "rules" }, rows.map(([label, says]) => rule(label, says)));
}

export function settingsScreen(frame: StudioProductionFrameView, view: StudioProductionSettingsView): HTMLElement {
  const imported = view.imported;
  const spending: (HTMLElement | null)[] = [];
  if (view.spend !== null) {
    spending.push(
      h("h2", null, "Spending"),
      rules([["Spent", view.spend.line], ...(view.leftLine === null ? [] : [["Left", view.leftLine] as const])]),
    );
  }
  if (imported !== null) {
    spending.push(
      h("h3", null, "What it cost on record"),
      imported.costs.length === 0 ? null : rules(imported.costs),
      h("p", null, "Imported productions cannot spend."),
    );
  }
  if (view.limitsLink) {
    spending.push(
      h("div", { class: "toolbar" }, h("a", { class: "button", href: `/account/limits?productionId=${encodeURIComponent(view.productionId)}` }, "Spending limits")),
      h("p", { class: "meta" }, "The limit is changed on Spending limits, with your passkey."),
    );
  }
  return h(
    "div",
    { class: "frame-content review-page workspace-page", "data-page": "settings" },
    workspaceHead(frame, "Production settings", null),
    h(
      "div",
      { class: "glass-pane page-list" },
      rules(imported === null ? view.rows : [...view.rows, ["Imported from", imported.sourceWords], ["Imported on", dayWords(imported.importedAt)]]),
      spending,
      imported === null ? null : h(
        "details",
        { class: "import-record" },
        h("summary", null, "Import record"),
        rules([
          ["Source", imported.source], ["Source digest", imported.sourceDigest], ["Import", imported.importId],
          ...(imported.recordedAs === null ? [] : [["Recorded as", imported.recordedAs] as const]),
        ]),
      ),
    ),
  );
}
