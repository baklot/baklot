import type { StudioCandidatePreview } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { api, ApiError, type StudioStageView } from "../api.ts";
import { type Child, h, timeElement } from "../dom.ts";
import { ADD_A_NOTE, CANCEL, PIN_NOTE, WHAT_SHOULD_CHANGE, addressedIn } from "../player/words.ts";
import { NOTE_REQUIRED, stageRefusal } from "../refusals.ts";
import { stamp } from "../screens/parts.ts";
import type { StageScreenActions } from "../screens/stage.ts";
import { ruleRow } from "./blocks.ts";
import { noteCard } from "./notes.ts";
import { proposedShotList } from "../stages/shot-plan.ts";

/**
 * An agent's proposal waiting on its stage, as the owner's view sends it (`candidate`), drawn above What was made. It is
 * not a version: it carries no version number of its own, no maker beyond the agent that made it, and none of the checks
 * of the version in use. It says what the agent made or asks to generate, what it says that changes, what would go out of
 * date, its answers to notes and the server's check of it when it arrived, then its own notes. The call on it is the stage
 * head's: nothing here accepts or sends it back.
 */
export interface CandidateSection {
  readonly element: HTMLElement;
  /** Opens the proposal's own note composer with the line that says why, in view with its field focused. */
  readonly openComposer: (why: string | null) => void;
}

/**
 * What was typed in a proposal's composer and the proposal it was for, kept while the stage is read again after it
 * changed. Nothing pins the words by itself: they come back in the composer of the proposal the stage shows then.
 */
const drafts = new Map<string, { readonly candidateId: string; readonly body: string }>();

/** Why the field holds words when the proposal they were typed for has been replaced. */
const REPLACED = "A new proposal replaced the one this note was for, so it was not pinned. Read this one, then pin the note if it still applies.";

/** The proposal the owner's view carries, or null: an invited member's view never draws one. */
export function candidateOf(view: StudioStageView): StudioCandidatePreview | null {
  return view.viewer.kind === "owner" && "candidate" in view ? view.candidate ?? null : null;
}

/** Who made it and when: the agent's role in the server's words, where it ran and the model it names, if it names one. */
function madeBy(candidate: StudioCandidatePreview): Child[] {
  const executor = candidate.executor;
  const model = executor.model === null ? "" : executor.provider === null ? ` using ${executor.model}` : ` using ${executor.provider} ${executor.model}`;
  const where = executor.kind === "connected" ? " through your connected assistant" : " in the studio";
  const label = candidate.roleLabel;
  return [`Made by the ${label.charAt(0).toLowerCase()}${label.slice(1)}${where}${model}, `, timeElement(candidate.createdAt)];
}

function part(id: string, title: string, ...children: Child[]): HTMLElement {
  return h("section", { class: "candidate-part", "aria-labelledby": id }, h("h3", { id }, title), children);
}

/** A field's name in words: `argumentPurpose` reads `Argument purpose`. A name that is not a plain field name stays as it is. */
function fieldName(key: string): string {
  if (!/^[a-z][A-Za-z0-9_]*$/.test(key)) return key;
  const words = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replaceAll("_", " ").toLowerCase().split(" ").filter((word) => word !== "")
    .map((word) => (word === "id" ? "ID" : word === "ids" ? "IDs" : word));
  const text = words.join(" ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** One value of the proposed content, as text: a record as rows, a list as items, a word as it is. */
function valueOf(value: unknown): Node {
  if (value === null || value === undefined) return h("span", { class: "meta" }, "Nothing");
  if (typeof value === "string") return value.trim() === "" ? h("span", { class: "meta" }, "Nothing") : h("span", { class: "candidate-text" }, value);
  if (typeof value === "number") return h("span", { class: "num" }, String(value));
  if (typeof value === "boolean") return h("span", null, value ? "Yes" : "No");
  if (Array.isArray(value)) {
    if (value.length === 0) return h("span", { class: "meta" }, "None");
    const items = value.map((item) => h("li", null, valueOf(item)));
    return value.some((item) => item !== null && typeof item === "object") ? h("ol", { class: "candidate-records" }, items) : h("ul", { class: "candidate-values" }, items);
  }
  if (typeof value === "object") {
    const entries = Object.entries(value);
    return entries.length === 0 ? h("span", { class: "meta" }, "Nothing") : h("div", { class: "rules" }, entries.map(([key, item]) => ruleRow(fieldName(key), valueOf(item))));
  }
  return h("span", null, String(value));
}

/** What it made: each proposed document, the version it was based on, and its content field by field. */
function proposedContent(view: StudioStageView, candidate: Extract<StudioCandidatePreview, { readonly kind: "made" }>): HTMLElement {
  return h(
    "div",
    { class: "candidate-doc glass-page has-edge", "data-status": "pending", "data-candidate-content": true },
    candidate.documents.map((proposed, index) => h(
      "section",
      { class: "candidate-document", "aria-labelledby": `candidate-document-${index}` },
      h(
        "div",
        { class: "candidate-document-head" },
        // A document's name: the one the stage's change form gives it, or its own id.
        h("h3", { id: `candidate-document-${index}` }, view.change?.targets.find((target) => target.artifactId === proposed.artifactId)?.label ?? proposed.artifactId),
        h("p", { class: "meta" }, proposed.base === null ? "Nothing came before it." : `Based on version ${proposed.base.revision}.`),
      ),
      // Every studio document names its format's version (`schemaVersion`); that number is not part of what it says.
      valueOf(proposed.content !== null && typeof proposed.content === "object" && !Array.isArray(proposed.content)
        ? Object.fromEntries(Object.entries(proposed.content).filter(([key]) => key !== "schemaVersion")) : proposed.content),
    )),
  );
}

/**
 * The parts of the head: what it changes or asks for, what goes out of date, its answers to notes and its own check. An
 * answer quotes the note it answers only when that note came with the proposal; otherwise the answer stands alone.
 */
function facts(view: StudioStageView, candidate: StudioCandidatePreview): Child[] {
  const answers = candidate.answers.length === 0 ? null : part(
    "candidate-answers-h",
    "Answers to notes",
    h("ol", { class: "candidate-answers" }, candidate.answers.map((answer) => {
      const asked = candidate.notes.find((note) => note.id === answer.noteId) ?? null;
      return h(
        "li",
        { "data-answers-note": answer.noteId },
        view.stage.id === "cut" && view.made.kind === "player"
          ? h("span", { class: "stamp", "data-status": "pending" }, addressedIn(view.made.player.current)) : null,
        asked === null ? null : [h("p", { class: "note-meta" }, h("span", { class: "note-author" }, asked.author), `, ${asked.when}`), h("p", { class: "read" }, asked.body)],
        h("div", { class: "note-reply" }, h("p", { class: "note-meta" }, h("span", { class: "note-author" }, candidate.roleLabel)), h("p", { class: "read" }, answer.body)),
      );
    })),
  );
  const checked = part("candidate-checked-h", "Checked when it arrived", h("p", null, candidate.checks.line));
  if (candidate.kind === "generation_request") {
    const request = candidate.generation;
    return [
      part(
        "candidate-request-h",
        "What it asks to generate",
        h(
          "div",
          { class: "rules" },
          ruleRow("Unit", h("span", { class: "code" }, request.unit)),
          ruleRow("Steering note", h("p", { class: "read" }, request.steeringNote)),
          ruleRow("Requirements", request.requirements.length === 0
            ? h("span", { class: "meta" }, "None")
            : h("ul", { class: "candidate-values" }, request.requirements.map((item) => h(
              "li",
              { "data-guarantee": item.guarantee },
              // The guarantee's sentence as the server sends it; one the registry no longer names shows its id.
              item.says === null ? h("span", { class: "code" }, item.guarantee) : h("strong", null, item.says),
              h("p", { class: "read" }, item.reason),
            )))),
        ),
      ),
      answers,
      checked,
    ];
  }
  return [
    candidate.expectedEffects.length === 0 ? null : part("candidate-effects-h", "What it says it changes", h("ul", { class: "candidate-list" }, candidate.expectedEffects.map((effect) => h("li", { class: "read" }, effect)))),
    part(
      "candidate-outdated-h",
      "Goes out of date if you accept it",
      candidate.goesOutOfDate.length === 0 ? h("p", null, "Nothing goes out of date.") : h("ul", { class: "candidate-list" }, candidate.goesOutOfDate.map((name) => h("li", null, name))),
    ),
    answers,
    checked,
  ];
}

/**
 * The proposal's own notes, newest first, and its composer. A note pinned here is on this proposal alone: the request
 * names the proposal and the digest of the view it was read in, never a version of the stage or a part of the page.
 */
function notesPane(view: StudioStageView, candidate: StudioCandidatePreview, actions: StageScreenActions): { readonly element: HTMLElement; readonly open: (why: string | null) => void } {
  const key = `${view.productionId}\n${view.stage.id}`;
  const kept = drafts.get(key);
  drafts.delete(key);
  const list = candidate.notes.length === 0
    ? h("p", { class: "notes-empty" }, "No notes on this proposal yet.")
    : h("ol", { class: "note-list" }, [...candidate.notes].reverse().map((note) => noteCard(view, note, actions)));
  let tail: HTMLElement;

  const show = (next: HTMLElement): void => {
    tail.replaceWith(next);
    tail = next;
  };
  const adder = (): HTMLElement => {
    const add = h("button", { type: "button", class: "quiet", "data-action": "candidate-note-add" }, ADD_A_NOTE);
    add.addEventListener("click", () => open(null));
    return h("div", { class: "toolbar" }, add);
  };
  const composer = (typed: string, why: string | null): { readonly box: HTMLElement; readonly field: HTMLTextAreaElement } => {
    const field = h("textarea", { id: "candidate-note-field", name: "note", "data-candidate-note-field": true, "aria-describedby": "candidate-note-hint", maxlength: 2000 });
    field.value = typed;
    const alert = h("p", { class: "call-alert", role: "alert", hidden: why === null }, why ?? "");
    const pin = h("button", { type: "button", "data-action": "candidate-note-pin" }, PIN_NOTE);
    const cancel = h("button", { type: "button", class: "quiet", "data-action": "candidate-note-cancel" }, CANCEL);
    pin.addEventListener("click", () => void (async () => {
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
        await api.pinCandidateNote(view.productionId, view.stage.id, { candidateId: candidate.candidateId, viewDigest: candidate.viewDigest, body });
      } catch (error) {
        if (error instanceof ApiError && (error.code === "view_changed" || error.code === "not_found")) {
          // The proposal or its notes changed, or it is gone: the stage is read again and the words come back in the
          // composer of the proposal it shows then.
          drafts.set(key, { candidateId: candidate.candidateId, body: field.value });
          await actions.reload();
          return;
        }
        alert.textContent = stageRefusal(error);
        alert.hidden = false;
        pin.disabled = false;
        return;
      }
      show(adder());
      await actions.reload();
    })());
    cancel.addEventListener("click", () => {
      show(adder());
      tail.querySelector("button")?.focus();
    });
    const box = h(
      "div",
      { class: "note-composer", "data-candidate-composer": true },
      h("label", { for: "candidate-note-field" }, WHAT_SHOULD_CHANGE),
      h("p", { class: "hint", id: "candidate-note-hint" }, "Say it in your own words."),
      field,
      alert,
      h("div", { class: "toolbar" }, pin, cancel),
    );
    return { box, field };
  };
  /** Opens the composer, keeping what is already typed in it. */
  const open = (why: string | null): void => {
    const drawn = composer(tail.querySelector("textarea")?.value ?? "", why);
    show(drawn.box);
    element.scrollIntoView({ block: "nearest" });
    drawn.field.focus();
  };

  if (kept === undefined) tail = adder();
  else {
    const drawn = composer(kept.body, kept.candidateId === candidate.candidateId ? null : REPLACED);
    tail = drawn.box;
    // The page draws this pane before it shows it; the field takes focus once it is on the page.
    queueMicrotask(() => drawn.field.focus());
  }
  const element = h(
    "section",
    { class: "candidate-notes glass-pane has-edge", "data-status": "pending", "aria-labelledby": "candidate-notes-h" },
    h("h3", { id: "candidate-notes-h" }, "Notes on this proposal"),
    list,
    tail,
  );
  return { element, open };
}

/** The proposal on its stage: its head, what it made (a request to generate has nothing made), and its notes. */
export function candidateSection(view: StudioStageView, candidate: StudioCandidatePreview, actions: StageScreenActions): CandidateSection {
  const notes = notesPane(view, candidate, actions);
  const shotList = candidate.kind === "made" ? proposedShotList(view, candidate, actions) : null;
  const element = h(
    "section",
    { class: "stage-candidate", "aria-labelledby": "candidate-h", "data-candidate": candidate.candidateId, "data-candidate-kind": candidate.kind },
    h(
      "div",
      { class: "candidate-head glass-pane has-edge", "data-status": "pending" },
      h("div", { class: "candidate-title" }, h("h2", { id: "candidate-h" }, "Proposal"), stamp("proposed")),
      h("p", { class: "candidate-by" }, madeBy(candidate)),
      h("p", { class: "candidate-lead" }, candidate.kind === "made" ? "It changes nothing until you accept it." : "It asks for a generation. Nothing has been generated from it."),
      facts(view, candidate),
    ),
    shotList,
    candidate.kind !== "made" ? null : shotList === null ? proposedContent(view, candidate) :
      h("details", { class: "glass-pane shot-contracts-fold" }, h("summary", null, "Shot contracts"), proposedContent(view, candidate)),
    notes.element,
  );
  return { element, openComposer: notes.open };
}
