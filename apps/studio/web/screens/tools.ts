import type { StudioToolsView } from "../../../../packages/pipeline/src/hosted/studio/tool-views.ts";
import { type Child, h } from "../dom.ts";

/**
 * The software the studio runs on its own servers, then the named ways of making a thing (L-AGENTS 6.5). Every word is
 * the server's: a tool's name links to its page over what it does, where it runs with its version and licence, and how
 * much of the studio uses it; a technique's name links to its page over its sentence and its kind. The list holds what the
 * registries ship and nothing else, so a technique with no record has no row and no link.
 */
export function toolsScreen(view: StudioToolsView): HTMLElement {
  return h(
    "div",
    { class: "account tools" },
    h("header", { class: "screen-head glass-rail stacked" }, h("h1", { id: "tools-title" }, view.title), h("p", { class: "lead" }, view.lead)),
    h(
      "section",
      { class: "glass-pane list-pane", "aria-labelledby": "tools-title" },
      h(
        "ul",
        { class: "ruled tool-list" },
        view.tools.map((tool) =>
          h(
            "li",
            { class: "tool-item" },
            h("h2", null, h("a", { href: tool.path }, tool.name)),
            h("p", null, tool.does),
            h("p", { class: "meta" }, tool.meta),
            h("p", { class: "meta" }, tool.used),
          ),
        ),
      ),
    ),
    h(
      "section",
      { class: "glass-pane list-pane", "aria-labelledby": "techniques-title" },
      h("h2", { id: "techniques-title" }, view.techniquesTitle),
      h("p", { class: "list-lead" }, view.techniquesLead),
      h(
        "ul",
        { class: "ruled technique-list" },
        view.techniques.map((technique) =>
          h("li", { class: "technique-item" }, h("h3", null, h("a", { href: technique.path }, technique.name)), h("p", null, technique.sentence), h("p", { class: "tag" }, technique.tag)),
        ),
      ),
    ),
  );
}

/*
 * The parts a tool's page and a technique's page share. Each takes the server's words as they arrive; a part with nothing
 * in it is left out, so no heading stands over an empty list.
 */

/** One titled part of a page's body. */
export function pagePart(id: string, title: string, content: Child): HTMLElement {
  return h("section", { class: "part", "aria-labelledby": id }, h("h2", { id }, title), content);
}

/** Sentences the server sent, as a bulleted list. */
export function plainList(lines: readonly string[]): HTMLElement {
  return h("ul", { class: "plain-list" }, lines.map((line) => h("li", null, line)));
}

/**
 * The stages a tool or technique is used on, by their labels, in one row. They are names, not links: a stage page belongs
 * to a production, and these pages belong to none.
 */
export function stageLabels(labels: readonly string[]): HTMLElement {
  return h("ul", { class: "label-row" }, labels.map((label) => h("li", null, label)));
}
