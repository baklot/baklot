/**
 * A production's Library (L-ASSETS section 5.10, the mock's Library workspace page), in the production's frame:
 * everything the production has made, by kind, filtered by Kind. Pictures stand on the grading surround as a board,
 * narration reads as numbered lines, and every other medium is a row with its facts, the model that made it, its actual
 * settled cost when one is recorded, and the stage it was made on. Under All, media of no kind follow under Everything else.
 */

import type { StudioProductionFrameView } from "../api.ts";
import { localPath, type ProductionLibraryItem, type ProductionLibraryView } from "../api-shared.ts";
import { h, renderedWith } from "../dom.ts";
import { workspaceHead } from "../review/notes-calls.ts";
import { stagePath } from "../stage/head.ts";

export interface ProductionLibraryActions {
  /** Show one kind, or null for All: the page moves to `productionLibraryPath` and reads it again. */
  readonly chooseKind: (kind: string | null) => void;
}

/** The facts of a medium in one line: its details, its model and its settled cost, in that order. */
function factsOf(item: ProductionLibraryItem): string {
  return [...item.details, item.model, item.settled].filter((fact) => fact !== null && fact !== "").join(", ");
}

/** One shelf of the library: its kind's heading, then its media laid out by what they are. */
function shelf(productionId: string, label: string, items: readonly ProductionLibraryItem[]): HTMLElement {
  const stageLink = (item: ProductionLibraryItem) => (item.stage === null ? null : h("p", null, h("a", { href: stagePath(productionId, item.stage.id) }, item.stage.label)));
  // Pictures go on the grading surround, never behind glass: a board of frames with their captions.
  if (items.every((item) => item.media?.kind === "image")) {
    return h(
      "section",
      { class: "library-part" },
      h("h2", null, label),
      h("ol", { class: "viewer library-board" }, items.map((item) => {
        const url = item.media === null ? null : localPath(item.media.url);
        return h(
          "li",
          null,
          h(
            "figure",
            null,
            url === null ? null : h("div", { class: "frame" }, h("img", { src: url, alt: item.text ?? item.caption, loading: "lazy", decoding: "async" })),
            h("figcaption", { class: "board-caption" }, h("span", { class: "board-title" }, item.caption), item.text === null ? null : h("span", { class: "board-text" }, item.text)),
          ),
        );
      })),
    );
  }
  // Spoken lines read as the script does: each line's number, its words and when it is said.
  if (items.every((item) => item.media?.kind === "audio" && item.text !== null)) {
    return h(
      "section",
      { class: "library-part glass-pane" },
      h("h2", null, label),
      h("ol", { class: "beat-list" }, items.map((item) => {
        const facts = factsOf(item);
        return h("li", null, h("span", { class: "line-no" }, item.caption), h("div", null, h("p", { class: "read" }, item.text), facts === "" ? null : h("p", { class: "beat-intent" }, facts), stageLink(item)));
      })),
    );
  }
  return h(
    "section",
    { class: "library-part glass-pane" },
    h("h2", null, label),
    h("ul", { class: "item-list" }, items.map((item) => {
      const facts = factsOf(item);
      return h("li", null, h("p", null, h("strong", null, item.caption)), item.text === null ? null : h("p", null, item.text), facts === "" ? null : h("p", null, facts), stageLink(item));
    })),
  );
}

export function productionLibraryScreen(frame: StudioProductionFrameView, view: ProductionLibraryView, actions: ProductionLibraryActions): HTMLElement {
  const select = h("select", { id: "library-kind", name: "kind" }, h("option", { value: "" }, "All"), view.kinds.map((kind) => h("option", { value: kind.id }, kind.label)));
  renderedWith(select, view.kind !== null && view.kinds.some((kind) => kind.id === view.kind) ? view.kind : "");
  select.addEventListener("change", () => actions.chooseKind(select.value === "" ? null : select.value));

  const shelves: readonly { readonly kind: string | null; readonly label: string }[] = view.kind === null
    ? [...view.kinds.map((kind) => ({ kind: kind.id, label: kind.label })), { kind: null, label: "Everything else" }]
    : view.kinds.filter((kind) => kind.id === view.kind).map((kind) => ({ kind: kind.id, label: kind.label }));
  const parts = shelves.flatMap((entry) => {
    const items = view.items.filter((item) => item.kind === entry.kind);
    return items.length === 0 ? [] : [shelf(view.productionId, entry.label, items)];
  });

  return h(
    "div",
    { class: "frame-content assets-page" },
    workspaceHead(frame, "Library", "Everything this production has made, by kind."),
    h("div", { class: "library-filter glass-pane" }, h("label", { for: "library-kind" }, "Kind"), select),
    parts.length === 0 ? h("p", { class: "page-empty glass-pane" }, "Nothing in the library yet.") : parts,
  );
}
