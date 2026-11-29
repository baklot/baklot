import { api, type SessionView, type StudioStageChange, type StudioStageView } from "../api.ts";
import { h, replaceChildren } from "../dom.ts";
import { requestPath } from "../paths.ts";
import { changeRefusal } from "../refusals.ts";
import type { StageScreenActions } from "../screens/stage.ts";
import { linkedLine } from "./head.ts";

/**
 * The Change form of a stage with a change scope (studio.js screenPages): `Describe the change` and `Change`, and `Which
 * shot` when the stage offers more than one target. Change asks the server for a quote and opens it; nothing is sent until
 * the person presses Send there. A hold prints the server's line with its links, and the words typed stay in the field.
 */
function changeControl(view: StudioStageView, change: StudioStageChange, session: SessionView, actions: StageScreenActions): HTMLElement {
  const off = h("p", { id: "change-off", role: "status" }, change.hold === null ? null : linkedLine(change.hold, change.holdLinks));
  const which = change.targets.length > 1
    ? h("select", { id: "change-target", name: "target", disabled: !change.available }, change.targets.map((target) => h("option", { value: target.artifactId }, target.label)))
    : null;
  const text = h("textarea", { id: "change-text", name: "text", rows: 2, required: change.available, disabled: !change.available, "aria-describedby": "change-off" });
  const submit = h("button", { type: "submit", class: "lit", disabled: !change.available, "data-primary": true }, "Change");
  const form = h(
    "form",
    { class: change.available ? "change glass-pane" : "change glass-pane unavailable", "data-change-control": true, "data-action": change.available ? "change" : null, novalidate: true },
    which === null ? null : h("div", { class: "change-which" }, h("label", { for: "change-target" }, view.stage.id === "master-spec" ? "Which master" : "Which shot"), which),
    h("label", { for: "change-text" }, "Describe the change"),
    h("div", { class: "change-entry" }, text, submit),
    h("div", { class: "off" }, off, change.link === null ? null : h("a", { class: "button", href: change.link.href }, change.link.label)),
  );
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!change.available) return;
    const request = text.value.trim();
    if (request === "") {
      off.textContent = "Describe the change first.";
      text.focus();
      return;
    }
    const target = change.targets.find((candidate) => candidate.artifactId === which?.value) ?? change.target;
    submit.disabled = true;
    replaceChildren(off);
    void api
      .quoteChange(session.csrfToken, view.productionId, { stageId: view.stage.id, artifactId: target.artifactId, baseRevision: target.baseRevision, text: request })
      .then((reply) => {
        if (reply.kind === "quoted") {
          actions.go(requestPath(view.productionId, view.stage.id, reply.requestId));
          return;
        }
        replaceChildren(off, linkedLine(reply.line, reply.links));
        submit.disabled = false;
      })
      .catch((error: unknown) => {
        off.textContent = changeRefusal(error);
        submit.disabled = false;
      });
  });
  return form;
}

/**
 * What was made on a stage with a change scope: the made head and the stage module's artifact in one artifact column, and the
 * stage's Change form beside it when the work area is at least 900 px wide and under it when narrower. The column is the
 * artifact, so it starts in the first viewport with the form at its top, and at desktop width the whole form is in the
 * viewport with it (W1-SETTLEMENTS 17d). The work area's own width decides, so Details open beside it stacks them again.
 * A stage with no change scope keeps the head and the content its module drew.
 */
export function changeWork(view: StudioStageView, session: SessionView, actions: StageScreenActions, head: HTMLElement, content: readonly HTMLElement[] | null): readonly HTMLElement[] {
  if (view.change === null) return [head, ...(content ?? [])];
  return [h("div", { class: "change-work" }, h("div", { class: "change-work-grid" }, h("div", { class: "change-artifact", "data-artifact": true }, head, content), changeControl(view, view.change, session, actions)))];
}
