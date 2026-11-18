import type { StudioToolView } from "../../../../packages/pipeline/src/hosted/studio/tool-views.ts";
import { h, svg } from "../dom.ts";
import { pagePart, plainList, stageLabels } from "./tools.ts";

/**
 * One tool (L-AGENTS 6.5): its name and what it does, then its record (where it runs, its version, its licence, and whether
 * commercial work may use it, an unmet licence condition included), each fact in the server's words. Then the parts of the
 * record: its uses and the uses it is kept from, how it is run, each command line the studio runs with what it does, the
 * stages and the techniques that use it, and in Details where its licence was read. A part the record leaves empty is left
 * out.
 */
export function toolScreen(view: StudioToolView): HTMLElement {
  const parts = [
    view.usedFor.length === 0 ? null : pagePart("tool-uses-title", view.usedForTitle, plainList(view.usedFor)),
    view.neverFor.length === 0 ? null : pagePart("tool-never-title", view.neverForTitle, plainList(view.neverFor)),
    view.howItRuns === null ? null : pagePart("tool-how-title", view.howItRunsTitle, h("p", null, view.howItRuns)),
    view.commands.length === 0
      ? null
      : pagePart(
        "tool-runs-title",
        view.commandsTitle,
        h(
          "ul",
          { class: "ruled commands" },
          view.commands.map((command) =>
            h(
              "li",
              null,
              // Each word of the line is kept whole, so a narrow page wraps the line between words and never inside an
              // option such as --version. The text is the server's line, spaces and all.
              h("code", null, command.command.split(" ").map((word, index) => [index === 0 ? null : " ", h("span", null, word)])),
              h("p", null, command.does),
            ),
          ),
        ),
      ),
    view.stages.length === 0 ? null : pagePart("tool-stages-title", view.stagesTitle, stageLabels(view.stages)),
    view.techniques.length === 0
      ? null
      : pagePart("tool-techniques-title", view.techniquesTitle, h("ul", { class: "link-list" }, view.techniques.map((technique) => h("li", null, h("a", { href: technique.path }, technique.name))))),
    view.detail.licence === null ? null : licenceDetails(view.detail.licence),
  ].filter((part) => part !== null);
  return h(
    "div",
    { class: "account tool" },
    h("header", { class: "screen-head glass-rail stacked" }, h("h1", { id: "tool-title" }, view.title), h("p", { class: "lead" }, view.lead)),
    h(
      "section",
      { class: "glass-pane facts-pane", "aria-labelledby": "tool-title" },
      h("dl", { class: "rules" }, view.facts.map((fact) => h("div", { class: "rule" }, h("dt", null, fact.label), h("dd", null, fact.value)))),
    ),
    parts.length === 0 ? null : h("div", { class: "glass-pane body-pane" }, parts),
  );
}

/** Where the licence was read, closed until asked for. The line is the server's, its address as text. */
function licenceDetails(line: string): HTMLElement {
  const chevron = svg("chevron");
  chevron.classList.add("chev");
  return h("details", { class: "sources" }, h("summary", null, chevron, "Details"), h("p", null, line));
}
