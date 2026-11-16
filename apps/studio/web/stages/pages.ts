import { api, type ChangeReply, type SessionView, type StudioBlock, type StudioStageChange, type StudioStageView } from "../api.ts";
import { h, replaceChildren } from "../dom.ts";
import { changeRefusal } from "../refusals.ts";
import type { StageScreenActions } from "../screens/stage.ts";
import { genericBlock } from "../stage/blocks.ts";
import { linkedLine } from "../stage/head.ts";
import type { StudioClientStageModule } from "./generic.ts";

type PageBlock = Extract<StudioBlock, { readonly type: "page" }>;

/**
 * The script as a page: each scene's id in the margin, its heading and purpose, then each line with its line and beat ids
 * in the margin. Every word is the script's, drawn as text. The revision note says where this revision came from.
 */
function scriptPage(block: PageBlock): HTMLElement {
  return h(
    "article",
    { class: "script glass-page", "data-artifact": true, "aria-labelledby": "script-title" },
    h("header", { class: "sheet-head" }, h("h3", { id: "script-title", class: "artifact-line" }, "Script"), h("p", { class: "rev-note" }, block.note)),
    block.scenes.map((scene) =>
      h(
        "div",
        { class: "page-grid" },
        h("p", { class: "margin-id" }, "Scene ", h("span", { class: "code" }, scene.id)),
        h("div", { class: "page-text" }, h("h4", { class: "slug read" }, scene.heading), h("p", { class: "purpose read" }, scene.purpose)),
        scene.lines.map((line) => [
          h("p", { class: "margin-id" }, "Line ", h("span", { class: "code" }, line.id), h("br"), "Beat ", h("span", { class: "code" }, line.beatId)),
          h(
            "div",
            { class: "page-text" },
            h("p", { class: "line-text read read-lg", "data-line-path": line.path, "data-artifact": block.artifactId, "data-revision": block.revision }, line.text),
            line.hold === null ? null : h("p", { class: "hold" }, h("span", { class: "hold-frames" }, `Hold ${line.hold.frames} frames`), h("span", { class: "read" }, line.hold.intent)),
          ),
        ]),
      ),
    ),
  );
}

/**
 * The Change form under the script. Available: `Describe the change` and `Change`, which asks the server for a proposal and
 * opens it. Held: the field and button disabled, the server's hold line with its links, and the place that lifts the hold.
 */
function changeForm(view: StudioStageView, change: StudioStageChange, session: SessionView, actions: StageScreenActions): HTMLElement {
  const off = h("p", { id: "change-off", role: "status" }, change.hold === null ? null : linkedLine(change.hold, change.holdLinks));
  const text = h("textarea", { id: "change-text", name: "text", rows: 2, required: change.available, disabled: !change.available, "aria-describedby": "change-off" });
  const submit = h("button", { type: "submit", class: "lit", disabled: !change.available, "data-primary": true }, "Change");
  const form = h(
    "form",
    { class: change.available ? "change glass-pane" : "change glass-pane unavailable", "data-change-control": true, "data-action": change.available ? "change" : null, novalidate: true },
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
    submit.disabled = true;
    off.textContent = "";
    void api
      .requestChange(session.csrfToken, view.productionId, { artifactId: change.target.artifactId, baseRevision: change.target.baseRevision, text: request })
      .then((reply: ChangeReply) => {
        if (reply.kind === "proposal") {
          actions.go(`/studio/${encodeURIComponent(view.productionId)}/pages/proposals/${encodeURIComponent(reply.proposalId)}`);
          return;
        }
        replaceChildren(off, h("span", { class: "code" }, reply.reason), " ", reply.detail);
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
 * Script: the script page, then the Change form whenever the stage has a change scope. The two stand in one work area that
 * puts the form beside the script when the work area is wide enough, so at desktop width the artifact and its Change control
 * are both in the first viewport under the stage head; a narrower work area stacks the form under the script.
 */
export const stage: StudioClientStageModule = {
  made({ view, session, actions }) {
    const made = view.made;
    const content: HTMLElement[] = [];
    if (made.kind === "document") {
      for (const block of made.blocks) {
        const drawn = block.type === "page" ? scriptPage(block) : genericBlock(block);
        if (drawn !== null) content.push(drawn);
      }
    }
    if (view.change !== null) content.push(changeForm(view, view.change, session, actions));
    if (content.length === 0) return null;
    return [h("div", { class: "script-work" }, h("div", { class: "script-work-grid" }, content))];
  },
};
