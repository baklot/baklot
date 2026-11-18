import type { StudioTechniqueView } from "../../../../packages/pipeline/src/hosted/studio/tool-views.ts";
import { h } from "../dom.ts";
import { linkedLine } from "../stage/head.ts";
import { pagePart, plainList, stageLabels } from "./tools.ts";

/**
 * One technique (L-AGENTS 6.5): its name, its sentence and its kind, and while the studio cannot run it yet, the server's
 * line saying so. Then its steps in order, each tool a step names linked to that tool's page; what it guarantees, each with
 * how it is checked and, while its check is not armed, the server's notice that a person is the check; the stages that use
 * it; and what it is kept from. The client words none of it.
 */
export function techniqueScreen(view: StudioTechniqueView): HTMLElement {
  const parts = [
    view.steps.length === 0
      ? null
      : pagePart("technique-steps-title", view.stepsTitle, h("ol", { class: "steps" }, view.steps.map((step) => h("li", null, linkedLine(step.line, step.links))))),
    view.guarantees.length === 0
      ? null
      : pagePart(
        "technique-guarantees-title",
        view.guaranteesTitle,
        h(
          "ul",
          { class: "ruled guarantees" },
          // A pending guarantee carries the server's notice under its check; a guaranteed one carries none.
          view.guarantees.map((guarantee) =>
            h(
              "li",
              { class: "guarantee", "data-state": guarantee.state },
              h("p", null, guarantee.says),
              h("p", { class: "meta" }, linkedLine(guarantee.check.line, guarantee.check.links)),
              guarantee.notice === null ? null : h("p", { class: "person-check" }, guarantee.notice),
            ),
          ),
        ),
      ),
    view.stages.length === 0 ? null : pagePart("technique-stages-title", view.stagesTitle, stageLabels(view.stages)),
    view.neverFor.length === 0 ? null : pagePart("technique-never-title", view.neverForTitle, plainList(view.neverFor)),
  ].filter((part) => part !== null);
  return h(
    "div",
    { class: "account technique" },
    h(
      "header",
      { class: "screen-head glass-rail stacked" },
      h("h1", { id: "technique-title" }, view.title),
      h("p", { class: "lead" }, view.lead),
      h("p", { class: "tag" }, view.tag),
      view.availability === null ? null : h("p", { class: "meta" }, view.availability),
    ),
    parts.length === 0 ? null : h("div", { class: "glass-pane body-pane" }, parts),
  );
}
