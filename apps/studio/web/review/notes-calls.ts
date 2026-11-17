/**
 * Notes & calls (L-F section 12, the mock's `reviews` page): every note and every call on the stages the person may see,
 * newest first, exactly as the server sends them. The client formats no date: a note's `when`, its anchor words and its
 * lines, a call's day and its line are the server's.
 */

import type { StudioNotesCallsView, StudioProductionFrameView, StudioStageNote } from "../api.ts";
import { h } from "../dom.ts";
import { stagePath } from "../stage/head.ts";
import { noteStamp } from "../stage/notes.ts";

type NotesCallsItem = StudioNotesCallsView["items"][number];

/** A workspace page's head: the production's title over the page's heading and, when it has one, its lead. */
export function workspaceHead(frame: StudioProductionFrameView, heading: string, lead: string | null): HTMLElement {
  return h(
    "header",
    { class: "page-head glass-pane" },
    h("p", { class: "stage-phase" }, frame.title),
    h("h1", { tabindex: "-1" }, heading),
    lead === null ? null : h("p", { class: "stage-purpose" }, lead),
  );
}

export function notesCallsScreen(frame: StudioProductionFrameView, view: StudioNotesCallsView): HTMLElement {
  return h(
    "div",
    { class: "frame-content review-page" },
    workspaceHead(frame, "Notes & calls", "Every note and every call, newest first."),
    h(
      "div",
      { class: "glass-pane page-list" },
      view.items.length === 0
        ? h("p", null, "No notes or calls yet.")
        : h("ol", { class: "note-list" }, view.items.map((item) => (item.kind === "note" ? noteItem(view.productionId, item) : callItem(item)))),
    ),
  );
}

/**
 * A note as its stage draws it, with the stage it is on: who and when, its stamp, where it is pinned, whether that still
 * holds, its words, whether a later version answered it, and its answer.
 */
function noteItem(productionId: string, item: Extract<NotesCallsItem, { readonly kind: "note" }>): HTMLElement {
  const note: StudioStageNote = item.note;
  return h(
    "li",
    { class: "note", "data-note": note.id, "data-note-state": note.state, "data-stage": item.stage.id },
    h("div", { class: "note-head" }, h("p", { class: "note-meta" }, h("span", { class: "note-author" }, note.author), `, ${note.when}`), noteStamp(note)),
    h("p", { class: "note-anchor" }, h("a", { href: stagePath(productionId, item.stage.id) }, item.stage.label), `: ${note.anchorWords}`),
    note.pointsAtLine === null ? null : h("p", { class: "note-binding" }, note.pointsAtLine),
    h("p", { class: "read note-body" }, note.body),
    note.unansweredLine === null ? null : h("p", { class: "note-unanswered" }, note.unansweredLine),
    note.answer === null
      ? null
      : h("div", { class: "note-reply" }, h("p", { class: "note-meta" }, h("span", { class: "note-author" }, note.answer.author), `, ${note.answer.when}`), h("p", { class: "read" }, note.answer.body)),
  );
}

/** A call: the day it was made over the server's line, which names the stage, what was decided and, when not you, by whom. */
function callItem(item: Extract<NotesCallsItem, { readonly kind: "call" }>): HTMLElement {
  return h("li", { class: "call-item", "data-stage": item.stage.id }, h("p", { class: "note-meta" }, item.when), h("p", null, item.text));
}
