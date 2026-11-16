import { api, type StudioNoteAnchor, type StudioStageNote, type StudioStageView } from "../api.ts";
import { h } from "../dom.ts";
import { NOTE_REQUIRED, stageRefusal } from "../refusals.ts";
import type { StageScreenActions } from "../screens/stage.ts";

/** The composer's state, kept by the stage page across a redraw of the notes. */
export interface ComposerState {
  readonly open: boolean;
  /** The line that says why the composer opened, or null. */
  readonly why: string | null;
}

/** Where a note is pinned, in words. */
function anchorWords(anchor: StudioNoteAnchor | null): string {
  if (anchor === null) return "Not pinned";
  switch (anchor.kind) {
    case "frame":
      return `Frame ${anchor.frame}`;
    case "time": {
      const seconds = Math.floor(anchor.ms / 1000);
      return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
    }
    case "region":
      return `Frame ${anchor.frame}, a region`;
    case "line":
      return anchor.range.from === anchor.range.to ? `Line ${anchor.range.from}` : `Lines ${anchor.range.from} to ${anchor.range.to}`;
    case "timeline": {
      const rate = BigInt(anchor.rate);
      const tc = (frame: bigint): string => {
        const seconds = frame / rate;
        const pad = (value: bigint): string => String(value).padStart(2, "0");
        return `${pad(seconds / 3600n)}:${pad((seconds / 60n) % 60n)}:${pad(seconds % 60n)}:${pad(frame % rate)}`;
      };
      const first = tc(BigInt(anchor.start));
      const span = `${first} to ${tc(BigInt(anchor.start) + BigInt(anchor.duration) - 1n)}`;
      if (anchor.itemLabel !== null && anchor.trackLabel !== null) return `${anchor.itemLabel}, ${anchor.trackLabel.toLowerCase()}, ${span}`;
      if (anchor.trackLabel !== null) return `${anchor.trackLabel} track, ${span}`;
      return anchor.duration === 1 ? first : span;
    }
    case "object":
      return anchor.objectId;
  }
}

function noteStamp(note: StudioStageNote): HTMLElement {
  const [status, word] =
    note.state === "open" ? ["waiting_human", "Open"]
      : note.state === "sent" ? ["pending", "Sent"]
        : note.state === "withdrawn" ? ["pending", "Withdrawn"]
          : ["passed", note.answer === null || note.answer.version === null ? "Answered" : `Addressed in version ${note.answer.version}`];
  return h("span", { class: "stamp", "data-status": status }, word);
}

function noteCard(view: StudioStageView, note: StudioStageNote, actions: StageScreenActions): HTMLElement {
  const alert = h("p", { class: "call-alert", role: "alert", hidden: true });
  const withdraw = note.mayWithdraw ? h("button", { type: "button", class: "quiet", "data-action": "note-withdraw", "data-note-id": note.id }, "Withdraw") : null;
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
  return h(
    "li",
    { class: "note", "data-note": note.id, "data-note-state": note.state },
    h("div", { class: "note-head" }, h("p", { class: "note-meta" }, h("span", { class: "note-author" }, note.author), `, ${note.when}`), noteStamp(note)),
    h("p", { class: "note-anchor" }, anchorWords(note.anchor)),
    h("p", { class: "read note-body" }, note.body),
    note.answer === null ? null : h("div", { class: "note-reply" }, h("p", { class: "note-meta" }, h("span", { class: "note-author" }, note.answer.author), `, ${note.answer.when}`), h("p", { class: "read" }, note.answer.body)),
    withdraw === null ? null : h("div", { class: "toolbar" }, withdraw),
    alert,
  );
}

/**
 * Notes: the stage's notes, newest first, and the composer when it is open. Nothing is drawn when there are no notes and
 * the composer is closed (the mock's rule). Pin note records the note on the version the page shows.
 */
export function stageNotes(view: StudioStageView, actions: StageScreenActions, composer: ComposerState, close: () => void): HTMLElement | null {
  if (view.notes.length === 0 && !composer.open) return null;
  const fieldId = `note-field-${view.stage.id}`;
  const hintId = `note-hint-${view.stage.id}`;
  const list = view.notes.length === 0
    ? h("p", { class: "notes-empty" }, "No notes yet.")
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
  const alert = h("p", { class: "call-alert", role: "alert", hidden: composer.why === null }, composer.why ?? "");
  const pin = h("button", { type: "button", "data-action": "note-pin" }, "Pin note");
  const cancel = h("button", { type: "button", class: "quiet", "data-action": "note-cancel" }, "Cancel");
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
    try {
      await api.pinStageNote(view.productionId, view.stage.id, { viewDigest: view.viewDigest, body });
      close();
      await actions.reload();
    } catch (error) {
      alert.textContent = stageRefusal(error);
      alert.hidden = false;
      pin.disabled = false;
    }
  });
  cancel.addEventListener("click", close);
  return h(
    "div",
    { class: "note-composer", "data-composer": true },
    h("label", { for: fieldId }, "What should change?"),
    h("p", { class: "hint", id: hintId }, "Say it in your own words."),
    field,
    alert,
    h("div", { class: "toolbar" }, pin, cancel),
  );
}
