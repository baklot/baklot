import type { StudioPagesView } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { h, timeElement } from "../dom.ts";
import { flag, gateSection, stamp } from "./parts.ts";

/**
 * Screen 7, pages, read-only in M1. The artifact comes first with its revision and the Change control beside it, so
 * both are in the first viewport at 1440x900. A line from the script is text: any markup in it is shown as written.
 */
export function pagesScreen(view: StudioPagesView): HTMLElement {
  return h(
    "div",
    { class: "pages" },
    h("div", { class: "work" }, artifact(view), changeControl(view)),
    intent(view),
  );
}

function artifact(view: StudioPagesView): HTMLElement {
  const { artifact: script, scene, line } = view;
  return h(
    "article",
    { class: "sheet page-sheet", "data-artifact": true, "aria-labelledby": "artifact-title" },
    h(
      "header",
      { class: "sheet-head" },
      h(
        "div",
        { class: "artifact-line" },
        h("h1", { id: "artifact-title" }, "Script"),
        ` · revision ${script.revision} · ${script.origin.replace("_", " ")} by ${script.by} · `,
        timeElement(script.createdAt),
      ),
    ),
    h(
      "div",
      { class: "page" },
      h("p", { class: "margin-id" }, "Scene ", h("span", null, scene.id)),
      h(
        "div",
        { class: "page-text" },
        h("h2", { class: "slug read" }, scene.heading),
        h("p", { class: "purpose read" }, scene.argumentPurpose),
      ),
      h("p", { class: "margin-id" }, "Line ", h("span", null, line.id), h("br"), "Beat ", h("span", null, line.beatId)),
      h("div", { class: "page-text" }, h("p", { class: "line-text read" }, line.text)),
    ),
  );
}

/** The Change control. In M1 no interpreter is wired, so it is drawn disabled, with the hold and its link. */
function changeControl(view: StudioPagesView): HTMLElement {
  const hold = view.change.hold ?? "No interpreter is available for this account yet.";
  return h(
    "form",
    { class: "change unavailable", "data-change-control": true, "aria-labelledby": "change-label" },
    h("label", { id: "change-label", for: "change-text" }, "Describe the change"),
    h(
      "div",
      { class: "change-entry" },
      h("textarea", { id: "change-text", name: "text", rows: 2, disabled: true, "aria-describedby": "change-off" }),
      h("button", { type: "submit", class: "primary", disabled: true, "data-primary": true }, "Change"),
    ),
    h(
      "div",
      { class: "off" },
      h("p", { id: "change-off" }, hold),
      h("a", { class: "button", href: "/account/keys" }, "Save a key"),
    ),
  );
}

function intent(view: StudioPagesView): HTMLElement {
  const { intent: strip, outstanding, artifact: script } = view;
  const boardLine = strip.boardText.textOnly ? `${strip.boardText.shotId} is text-only: generated imagery is prohibited` : null;
  return h(
    "section",
    { class: "intent", "aria-labelledby": "intent-title" },
    h("h2", { id: "intent-title" }, "Intent"),
    outstanding.count > 0 ? h("div", { class: "unfinished" }, h("p", null, `Work not finished: ${outstanding.count} ${outstanding.count === 1 ? "action" : "actions"}`)) : null,
    gateSection("plan", strip.planGate),
    gateSection("board", strip.boardGate, boardLine === null ? [] : [flag(boardLine)]),
    greenlight(view, script.revision),
  );
}

function greenlight(view: StudioPagesView, revision: number): HTMLElement {
  return h(
    "section",
    { class: "gate", "data-status": "pending", "aria-labelledby": "gate-greenlight" },
    h("h3", { id: "gate-greenlight" }, "Greenlight"),
    h("p", { class: "verdict" }, stamp(view.intent.greenlight.status)),
    h("p", { class: "meta" }, `Not decided on script revision ${revision}`),
  );
}
