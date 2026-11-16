import type { StudioNewView } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { h } from "../dom.ts";
import { flag } from "./parts.ts";

/**
 * Screen 6, new production. The starter is shown before anything is created. Creating spends nothing (the spend line
 * is the view's own sentence). The create token is a fresh random value per page, sent with the request so a repeated
 * submit can be recognised.
 */
export function newProductionScreen(view: StudioNewView, onCreate: (title: string, createToken: string) => Promise<void>): HTMLElement {
  const title = h("input", { id: "title", name: "title", type: "text", value: view.defaultTitle, required: true, autocomplete: "off" });
  const status = h("p", { class: "status-line", role: "alert", id: "create-status" });
  const create = h("button", { type: "submit", class: "lit create", "data-primary": true }, "Create");
  const form = h(
    "form",
    { class: "slate glass-pane", "data-action": "create", novalidate: true },
    h("div", { class: "clapper", "aria-hidden": "true" }),
    h(
      "div",
      { class: "slate-body" },
      h("label", { for: "title" }, "Title"),
      title,
      h("p", { class: "spend" }, view.creating),
      create,
      status,
    ),
  );
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const token = createToken();
    create.disabled = true;
    status.textContent = "";
    onCreate(title.value.trim() || view.defaultTitle, token).catch(() => {
      status.textContent = "The production could not be created. Try again.";
      create.disabled = false;
    });
  });
  const summary = `${view.episode} · ${view.shotId} · ${view.shotLabel} · ${view.frames} frames at ${view.fps} fps · ${view.aspect}, ${view.width}x${view.height}`;
  return h(
    "div",
    { class: "new" },
    h("header", { class: "screen-head glass-rail" }, h("h1", null, "New production")),
    h(
      "section",
      { class: "starter glass-page", "aria-labelledby": "starter-summary" },
      h("p", { class: "starter-summary", id: "starter-summary" }, summary),
      view.generatedImagery === null ? null : flag(view.generatedImagery),
      h(
        "div",
        { class: "page-grid" },
        h("p", { class: "margin-id" }, "Scene ", h("span", { class: "code" }, view.scene.id)),
        h("div", { class: "page-text" }, h("p", { class: "slug read" }, view.scene.heading)),
        h("p", { class: "margin-id" }, "Line ", h("span", { class: "code" }, view.line.id), h("br"), "Beat ", h("span", { class: "code" }, view.line.beatId)),
        h("div", { class: "page-text" }, h("p", { class: "line-text read read-lg" }, view.line.text)),
      ),
    ),
    form,
  );
}

/** A 16-byte random token, hex. The page makes one per form. */
function createToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
