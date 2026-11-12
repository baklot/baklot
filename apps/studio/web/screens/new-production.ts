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
  const status = h("p", { class: "status", role: "alert", id: "create-status" });
  const create = h("button", { type: "submit", class: "create", "data-primary": true }, "Create");
  const form = h(
    "form",
    { class: "slate", "data-action": "create", novalidate: true },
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
    h("h1", null, "New production"),
    h(
      "section",
      { class: "sheet page-sheet starter", "aria-labelledby": "starter-summary" },
      h("p", { class: "starter-summary", id: "starter-summary" }, summary),
      view.generatedImagery === null ? null : h("div", { class: "starter-flag" }, flag(view.generatedImagery)),
      h(
        "div",
        { class: "page" },
        h("p", { class: "margin-id" }, "Scene ", h("span", null, view.scene.id)),
        h("div", { class: "page-text" }, h("h2", { class: "slug read" }, view.scene.heading)),
        h("p", { class: "margin-id" }, "Line ", h("span", null, view.line.id), h("br"), "Beat ", h("span", null, view.line.beatId)),
        h("div", { class: "page-text" }, h("p", { class: "line-text read" }, view.line.text)),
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
