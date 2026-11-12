import type { StudioPagesView } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { api, type ChangeReply, type SessionView } from "../api.ts";
import { h, replaceChildren, timeElement } from "../dom.ts";
import { changeRefusal } from "../refusals.ts";
import { agentLine, flag, gateSection, notRequiredList, stamp } from "./parts.ts";

/**
 * Screen 7, pages. The artifact comes first with its revision and the Change control beside it, so both are in the first
 * viewport at 1440x900. A line from the script is text: any markup in it is shown as written. A change is requested here
 * and opens its proposal (screen 8); a held request shows its hold beside the control, and writes nothing.
 */
export function pagesScreen(view: StudioPagesView, session: SessionView, openProposal: (proposalId: string) => void): HTMLElement {
  return h(
    "div",
    { class: "pages" },
    h("div", { class: "work" }, artifact(view), changeControl(view, session, openProposal)),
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

/** The Change control (L80): a request field and its button when a change can be requested; otherwise the hold and its link. */
function changeControl(view: StudioPagesView, session: SessionView, openProposal: (proposalId: string) => void): HTMLElement {
  const { change } = view;
  const offText = h("p", { id: "change-off", role: "status" }, change.hold ?? "");
  const text = h("textarea", { id: "change-text", name: "text", rows: 2, disabled: !change.available, "aria-describedby": "change-off" });
  const submit = h("button", { type: "submit", class: "primary", disabled: !change.available, "data-primary": true }, "Change");
  const link = change.link === null ? null : h("a", { class: "button", href: change.link }, change.link === "/account/keys" ? "Save a key" : "Set limits");
  const form = h(
    "form",
    { class: change.available ? "change" : "change unavailable", "data-change-control": true, "aria-labelledby": "change-label", novalidate: true },
    h("label", { id: "change-label", for: "change-text" }, "Describe the change"),
    h("div", { class: "change-entry" }, text, submit),
    h("div", { class: "off" }, offText, link),
  );
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (change.available) void requestChange(view, session, text, submit, offText, openProposal);
  });
  return form;
}

async function requestChange(
  view: StudioPagesView,
  session: SessionView,
  text: HTMLTextAreaElement,
  submit: HTMLButtonElement,
  offText: HTMLElement,
  openProposal: (proposalId: string) => void,
): Promise<void> {
  const request = text.value.trim();
  if (request === "") {
    offText.textContent = "Describe the change first.";
    return;
  }
  submit.disabled = true;
  try {
    const reply: ChangeReply = await api.requestChange(session.csrfToken, view.productionId, { artifactId: view.artifact.artifactId, baseRevision: view.artifact.revision, text: request });
    if (reply.kind === "proposal") {
      openProposal(reply.proposalId);
      return;
    }
    replaceChildren(offText, h("span", { class: "code" }, reply.reason), " ", reply.detail);
  } catch (error) {
    offText.textContent = changeRefusal(error);
  } finally {
    submit.disabled = false;
  }
}

function intent(view: StudioPagesView): HTMLElement {
  const { intent: strip, outstanding, artifact: script } = view;
  const boardLine = strip.boardText.textOnly ? `${strip.boardText.shotId} is text-only: generated imagery is prohibited` : null;
  const plan = strip.planGate;
  return h(
    "section",
    { class: "intent", "aria-labelledby": "intent-title" },
    h("h2", { id: "intent-title" }, "Intent"),
    outstanding.count > 0 ? h("div", { class: "unfinished" }, h("p", null, `Work not finished: ${outstanding.count} ${outstanding.count === 1 ? "action" : "actions"}`)) : null,
    gateSection("plan", plan, [notRequiredList(plan.notRequired), plan.agent === null ? null : agentLine(plan.agent)]),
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
