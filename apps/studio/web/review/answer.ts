/**
 * A person's answer to a note (L-F 7.4). `Answer` on a note the person may answer opens `Your answer` under it; `Send
 * answer` records it through the answer route and the stage is read again, where the answer shows in the note's reply
 * block. An answer sent while the stage changed reads the stage again and opens again with what was typed; a note
 * withdrawn meanwhile is shown as it now stands.
 */

import { api, ApiError, type StudioStageNote, type StudioStageView } from "../api.ts";
import { h } from "../dom.ts";
import { CANCEL } from "../player/words.ts";
import { stageRefusal } from "../refusals.ts";
import type { StageScreenActions } from "../screens/stage.ts";

export const ANSWER = "Answer";
export const YOUR_ANSWER = "Your answer";
export const ANSWER_HINT = "Answering closes the note. If something still needs to change, pin a new note.";
export const SEND_ANSWER = "Send answer";

/** What was typed in an answer, kept while the stage is read again after it changed. */
const drafts = new Map<string, string>();

/** `Not answered in version <n>`: a note sent back whose stage now shows a newer version that did not answer it. */
export function unansweredLine(note: StudioStageNote): HTMLElement | null {
  return note.unansweredLine === null ? null : h("p", { class: "note-unanswered" }, note.unansweredLine);
}

/** `Answer` for the note's toolbar and the answer form under it, or null when the person may not answer the note. */
export function noteAnswer(view: StudioStageView, note: StudioStageNote, actions: StageScreenActions): { readonly button: HTMLButtonElement; readonly form: HTMLElement } | null {
  if (!note.mayAnswer || note.answer !== null) return null;
  const key = `${view.productionId}\n${view.stage.id}\n${note.id}`;
  const formId = `answer-${note.id}`;
  const fieldId = `${formId}-field`;
  const hintId = `${formId}-hint`;
  const button = h("button", { type: "button", class: "quiet", "data-action": "note-answer", "data-note-id": note.id, "data-focus-key": `note-answer:${note.id}`, "aria-expanded": "false", "aria-controls": formId }, ANSWER);
  const field = h("textarea", { id: fieldId, name: "answer", "data-answer-field": true, "aria-describedby": hintId, maxlength: 2000 });
  const alert = h("p", { class: "call-alert", role: "alert", hidden: true });
  const send = h("button", { type: "button", "data-action": "answer-send", "data-note-id": note.id, "data-focus-key": `answer-send:${note.id}:${view.viewDigest}` }, SEND_ANSWER);
  const cancel = h("button", { type: "button", class: "quiet", "data-action": "answer-cancel", "data-focus-key": `answer-cancel:${note.id}` }, CANCEL);
  const form = h(
    "div",
    { class: "note-answer", id: formId, hidden: true },
    h("label", { for: fieldId }, YOUR_ANSWER),
    h("p", { class: "hint", id: hintId }, ANSWER_HINT),
    field,
    alert,
    h("div", { class: "toolbar" }, send, cancel),
  );
  const show = (open: boolean): void => {
    form.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
    if (open) return;
    alert.hidden = true;
    field.removeAttribute("aria-invalid");
  };

  button.addEventListener("click", () => {
    const open = form.hidden;
    show(open);
    if (open) field.focus();
  });
  cancel.addEventListener("click", () => {
    // Cancel means the answer is dropped: the field is set back to what it was rendered with, so it stops holding a live refresh and a later Answer starts empty.
    field.value = field.defaultValue;
    drafts.delete(key);
    show(false);
    button.focus();
  });
  send.addEventListener("click", async () => {
    const body = field.value.trim();
    if (body === "") {
      field.setAttribute("aria-invalid", "true");
      field.focus();
      return;
    }
    field.removeAttribute("aria-invalid");
    send.disabled = true;
    alert.hidden = true;
    try {
      await api.answerStageNote(view.productionId, view.stage.id, note.id, { viewDigest: view.viewDigest, body });
    } catch (error) {
      // A stage that changed is read again with the answer kept; a note withdrawn meanwhile is read again as it stands.
      if (error instanceof ApiError && (error.code === "view_changed" || error.code === "not_open")) {
        if (error.code === "view_changed") drafts.set(key, field.value);
        await actions.reload();
        return;
      }
      alert.textContent = stageRefusal(error);
      alert.hidden = false;
      send.disabled = false;
      return;
    }
    await actions.reload();
  });

  const kept = drafts.get(key);
  if (kept !== undefined) {
    drafts.delete(key);
    field.value = kept;
    show(true);
    // The page draws this card before it shows it; the field takes focus once it is on the page.
    queueMicrotask(() => field.focus());
  }
  return { button, form };
}
