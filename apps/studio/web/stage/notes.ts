import { api, ApiError, type StudioStageNote, type StudioStageView } from "../api.ts";
import { h, renderedWith } from "../dom.ts";
import { NO_NOTES_FROM_PLAYER, stagePlayerOf } from "../player/mount.ts";
import { addressedIn, NOTE_ANSWERED, NOTE_OPEN, NOTE_SENT, NOTE_WITHDRAWN, PIN_IT_TO } from "../player/words.ts";
import { NOTE_REQUIRED, stageRefusal } from "../refusals.ts";
import { bindingLine, keepComposerDraft, pinChoices, type ComposerDraft, type PendingRegion } from "../review/anchors.ts";
import { noteAnswer, unansweredLine } from "../review/answer.ts";
import type { StageScreenActions } from "../screens/stage.ts";

/** The composer's state, kept by the stage page across a redraw of the notes. */
export interface ComposerState {
  readonly open: boolean;
  /** The line that says why the composer opened, or null. */
  readonly why: string | null;
  /** A region drawn on a picture and pinned, offered under `Pin it to`. */
  readonly pending: PendingRegion | null;
  /** What was typed before a redraw or a fresh read of the stage, and the choice it was to be pinned to. */
  readonly draft: ComposerDraft | null;
}


export function noteStamp(note: StudioStageNote): HTMLElement {
  const [status, word] =
    note.state === "open" ? ["waiting_human", NOTE_OPEN]
      : note.state === "sent" ? ["pending", NOTE_SENT]
        : note.state === "withdrawn" ? ["pending", NOTE_WITHDRAWN]
          : ["passed", note.answer === null || note.answer.version === null ? NOTE_ANSWERED : addressedIn(note.answer.version)];
  return h("span", { class: "stamp", "data-status": status }, word);
}

export function noteCard(view: StudioStageView, note: StudioStageNote, actions: StageScreenActions): HTMLElement {
  const alert = h("p", { class: "call-alert", role: "alert", hidden: true });
  const withdraw = note.mayWithdraw ? h("button", { type: "button", class: "quiet", "data-action": "note-withdraw", "data-note-id": note.id, "data-focus-key": `note-withdraw:${note.id}` }, "Withdraw") : null;
  if (withdraw !== null) {
    withdraw.addEventListener("click", async () => {
      withdraw.disabled = true;
      alert.hidden = true;
      try {
        await api.withdrawStageNote(view.productionId, view.stage.id, note.id);
        await actions.reload();
      } catch (error) {
        alert.textContent = stageRefusal(error);
        alert.hidden = false;
        withdraw.disabled = false;
      }
    });
  }
  const answer = noteAnswer(view, note, actions);
  const tools = [stagePlayerOf(view)?.noteActions(note) ?? null, answer?.button ?? null, withdraw].filter((tool) => tool !== null);
  return h(
    "li",
    { class: "note", "data-note": note.id, "data-note-state": note.state },
    h("div", { class: "note-head" }, h("p", { class: "note-meta" }, h("span", { class: "note-author" }, note.author), `, ${note.when}`), noteStamp(note)),
    h("p", { class: "note-anchor" }, note.anchorWords),
    bindingLine(view, note),
    h("p", { class: "read note-body" }, note.body),
    unansweredLine(note),
    note.answer === null ? null : h("div", { class: "note-reply" }, h("p", { class: "note-meta" }, h("span", { class: "note-author" }, note.answer.author), `, ${note.answer.when}`), h("p", { class: "read" }, note.answer.body)),
    tools.length === 0 ? null : h("div", { class: "toolbar" }, tools),
    answer?.form ?? null,
    alert,
  );
}

/**
 * Notes: the stage's notes, newest first, and the composer when it is open. Nothing is drawn when there are no notes and
 * the composer is closed (the mock's rule), except on a stage whose notes are pinned from its player. Pin note records the
 * note on the version the page shows, pinned to the `Pin it to` choice when the page offers one.
 */
export function stageNotes(view: StudioStageView, actions: StageScreenActions, composer: ComposerState, close: () => void): HTMLElement | null {
  const fromPlayer = stagePlayerOf(view)?.pinsFromPlayer === true;
  if (view.notes.length === 0 && !composer.open && !fromPlayer) return null;
  const fieldId = `note-field-${view.stage.id}`;
  const hintId = `note-hint-${view.stage.id}`;
  const list = view.notes.length === 0
    ? h("p", { class: "notes-empty" }, fromPlayer ? NO_NOTES_FROM_PLAYER : "No notes yet.")
    : h("ol", { class: "note-list" }, [...view.notes].reverse().map((note) => noteCard(view, note, actions)));
  return h(
    "section",
    { class: "stage-notes glass-pane", "aria-labelledby": "notes-h" },
    h("h2", { id: "notes-h" }, "Notes"),
    list,
    composer.open ? composerForm(view, actions, composer, close, fieldId, hintId) : null,
  );
}

function composerForm(view: StudioStageView, actions: StageScreenActions, composer: ComposerState, close: () => void, fieldId: string, hintId: string): HTMLElement {
  const field = h("textarea", { id: fieldId, name: "note", "data-note-field": true, "aria-describedby": hintId, maxlength: 2000 });
  field.value = composer.draft?.body ?? "";
  const alert = h("p", { class: "call-alert", role: "alert", hidden: composer.why === null }, composer.why ?? "");
  const pin = h("button", { type: "button", "data-action": "note-pin" }, "Pin note");
  const cancel = h("button", { type: "button", class: "quiet", "data-action": "note-cancel" }, "Cancel");
  // `Pin it to` shows only when the page offers something to pin to; a drawn region is chosen first, then what was kept.
  const { choices, chosen } = pinChoices(document, composer.pending);
  const pinId = `note-pin-${view.stage.id}`;
  const pinTo = choices.length < 2 ? null : h("select", { id: pinId, name: "pin" }, choices.map((choice) => h("option", { value: choice.value }, choice.words)));
  const kept = composer.draft?.chosen;
  if (pinTo !== null) {
    // The option the composer starts on is what the menu is rendered with; a choice kept from an earlier draft is the person's own, so it differs from that.
    renderedWith(pinTo, chosen);
    pinTo.value = composer.pending === null && kept !== undefined && choices.some((choice) => choice.value === kept) ? kept : chosen;
  }
  pin.addEventListener("click", async () => {
    const body = field.value.trim();
    if (body === "") {
      alert.textContent = NOTE_REQUIRED;
      alert.hidden = false;
      field.focus();
      return;
    }
    pin.disabled = true;
    alert.hidden = true;
    const anchor = choices.find((choice) => choice.value === (pinTo?.value ?? "none"))?.anchor ?? null;
    try {
      await api.pinStageNote(view.productionId, view.stage.id, anchor === null ? { viewDigest: view.viewDigest, body } : { viewDigest: view.viewDigest, body, anchor });
      close();
      await actions.reload();
    } catch (error) {
      if (error instanceof ApiError && error.code === "view_changed") {
        // The stage changed: it is read again and the composer opens again with what was typed.
        keepComposerDraft(view, { body: field.value, chosen: pinTo?.value ?? "none" });
        await actions.reload();
        return;
      }
      alert.textContent = stageRefusal(error);
      alert.hidden = false;
      pin.disabled = false;
    }
  });
  cancel.addEventListener("click", close);
  return h(
    "div",
    { class: "note-composer", "data-composer": true },
    pinTo === null ? null : [h("label", { for: pinId }, PIN_IT_TO), pinTo],
    h("label", { for: fieldId }, "What should change?"),
    h("p", { class: "hint", id: hintId }, "Say it in your own words."),
    field,
    alert,
    h("div", { class: "toolbar" }, pin, cancel),
  );
}
