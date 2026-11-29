/**
 * One check's examples (L-G 11.2), for a confirmer only: its head with the call under it, the Known good and Known bad
 * boards of example tiles on the grading surround, the examples whose files are not found, and Details. Every sentence is
 * the server's (checks-view.ts); the page's own words are the labels of the buttons it draws.
 *
 * Run and the judged read post the run and read the page again. Accept and Send back are calls made with the passkey:
 * prepared on the view the page shows, signed, recorded, then the page is read again. A send back needs a note: an empty
 * note is refused here and nothing is sent. When the examples moved on (`view_changed`) the page is read again with the
 * refusal's sentence on it.
 */

import { ApiError, checksApi, type SessionView, type StudioCheckExampleMedia, type StudioCheckExampleView, type StudioCheckSetView } from "../api.ts";
import { h, replaceChildren, type Child } from "../dom.ts";
import { checkSetPath } from "../paths.ts";
import { CHECKS_CHANGED, NOTE_REQUIRED, checksRefusal } from "../refusals.ts";
import { ruleRow } from "../stage/blocks.ts";
import { signWithPasskey } from "../webauthn.ts";
import { MAKING_POLL, pollWait } from "../poll.ts";

/** Where focus goes once the page is drawn again: the call's primary action, or the note being written. */
export type CheckSetFocus = "primary" | "note" | null;

export interface CheckSetActions {
  /** Reads the set again and draws it, with a sentence under the call and focus where it was. */
  reload(notice: string | null, focus: CheckSetFocus): Promise<void>;
}

/** The words a call that has been made shows (the mock's accepted and sent back): the call is over until the examples change. */
const CLOSED: Readonly<Partial<Record<StudioCheckSetView["word"], true>>> = { Accepted: true, "Sent back": true };

export function checkSetScreen(view: StudioCheckSetView, session: SessionView, actions: CheckSetActions, notice: string | null = null, focus: CheckSetFocus = null): HTMLElement {
  const call = h("div", { class: "stage-call check-call" });
  const head = h(
    "header",
    { class: "page-head glass-pane has-edge", "data-status": view.status },
    h("p", { class: "stage-phase" }, `Checks · ${view.group}`),
    h("h1", { tabindex: "-1" }, view.name),
    h("p", { class: "stage-purpose" }, view.checksLine),
    h("p", { class: "stage-status" }, h("span", { class: "stamp", "data-status": view.status }, view.word), h("span", { class: "stage-line" }, view.line)),
    coverage(view),
    call,
  );
  drawCall(call, view, session, actions, notice, { open: false, draft: "", refused: false });
  const page = h(
    "div",
    { class: "studio stage-page asset-page check-set", "data-instrument": view.instrument, "data-medium": view.medium, "data-view": view.viewDigest },
    head,
    board("check-good", "Known good", view.good),
    board("check-bad", "Known bad", view.bad),
    view.absent.length === 0 ? null : h(
      "section",
      { class: "glass-pane page-list check-absent" },
      h("ul", { class: "item-list" }, view.absent.map((item) => h("li", null, h("p", { class: "check-absent-label" }, item.label), h("p", { class: "meta" }, item.line)))),
    ),
    details(view),
  );
  if (focus !== null) queueMicrotask(() => focusCall(page, focus));
  return page;
}

/** Moves focus to the note when it is open, else to the call's primary action, else to the first action that can be pressed. */
function focusCall(page: HTMLElement, focus: Exclude<CheckSetFocus, null>): void {
  const note = page.querySelector<HTMLTextAreaElement>("#check-note");
  const target = (focus === "note" ? note : null)
    ?? page.querySelector<HTMLElement>(".check-call [data-primary]:not(:disabled)")
    ?? page.querySelector<HTMLElement>(".check-call :is(button:not(:disabled), a[href])")
    ?? page.querySelector<HTMLElement>("h1");
  target?.focus({ preventScroll: false });
}

interface Composer {
  readonly open: boolean;
  readonly draft: string;
  /** The note was sent empty: the composer says what it needs. */
  readonly refused: boolean;
}

/** Draws the call: the question and the actions, the note composer when it is open, or the call that was made. */
function drawCall(region: HTMLElement, view: StudioCheckSetView, session: SessionView, actions: CheckSetActions, notice: string | null, composer: Composer): void {
  const status = h("p", { class: "status-line", role: "status", id: "check-status" }, notice ?? "");
  const alert = h("p", { class: "call-alert", role: "alert", hidden: true });
  const refuse = (words: string): void => {
    alert.textContent = words;
    alert.hidden = false;
  };
  const redraw = (next: Composer): void => {
    drawCall(region, view, session, actions, null, next);
    const target = next.open ? region.querySelector<HTMLElement>("#check-note") : region.querySelector<HTMLElement>("[data-primary]:not(:disabled), button:not(:disabled)");
    target?.focus();
  };

  // A set that accepting would not arm says so beside Accept, in the server's line, with the checks it drops as a list.
  const promotion = promotionOf(view);

  if (CLOSED[view.word] === true) {
    replaceChildren(region,
      view.callLine === null ? null : h("p", { class: "call-question" }, view.callLine),
      promotion,
      status,
      h("div", { class: "toolbar" }, h("a", { class: "button quiet", href: "/account/checks", "data-primary": true }, "Back to Checks")),
    );
    return;
  }

  const set = view.actions;
  const buttons: HTMLButtonElement[] = [];
  const busy = (on: boolean): void => {
    for (const button of buttons) button.disabled = on || button.dataset.enabled !== "true";
  };
  // The one primary action: Accept once it can be pressed, else the run that comes first.
  const primary = set.accept.enabled && !set.accept.needsPasskey ? "accept" : set.judge?.enabled === true ? "judge" : set.run.enabled ? "run" : "accept";
  const button = (action: string, label: string, enabled: boolean, describedBy: string | null): HTMLButtonElement => {
    const element = h("button", {
      type: "button",
      class: action === primary ? "lit" : undefined,
      "data-primary": action === primary,
      "data-action": `check-${action}`,
      "data-enabled": enabled ? "true" : "false",
      "data-change-control": action === "accept" || action === "send-back",
      disabled: !enabled,
      "aria-describedby": describedBy ?? undefined,
    }, label);
    buttons.push(element);
    return element;
  };

  // A run, measured or read: posted on the view this page shows, then the page is read again. A read is spent from the Checks
  // budget; a measured run spends nothing. The route answers once the run has finished; until then the page reads the set on
  // its own and shows where it stands, and it stops reading the moment the run answers.
  const runWith = (pressed: HTMLButtonElement, judged: boolean): void => {
    busy(true);
    alert.hidden = true;
    status.textContent = "Starting the run.";
    const watching = new AbortController();
    const header = region.closest("header");
    if (header !== null) watchRun(header, view, watching.signal);
    checksApi.run(session.csrfToken, view.instrument, view.medium, judged ? { viewDigest: view.viewDigest, judge: true } : { viewDigest: view.viewDigest })
      .finally(() => watching.abort())
      .then(() => actions.reload(null, "primary"))
      .catch((error: unknown) => settleRefusal(error, pressed));
  };
  // A call: prepared on this view, signed with the passkey, recorded, then the page is read again.
  const callWith = (pressed: HTMLButtonElement, which: "accept" | "send_back", note: string | null): void => {
    busy(true);
    alert.hidden = true;
    status.textContent = "Waiting for your passkey.";
    void (async () => {
      const prepared = await checksApi.prepare(session.csrfToken, view.instrument, view.medium, { viewDigest: view.viewDigest, call: which, note });
      const response = await signWithPasskey(prepared.webAuthnChallenge);
      await checksApi.record(session.csrfToken, view.instrument, view.medium, prepared.challengeId, response);
    })().then(() => actions.reload(null, "primary"), (error: unknown) => settleRefusal(error, pressed));
  };
  const settleRefusal = (error: unknown, pressed: HTMLButtonElement): void => {
    if (error instanceof ApiError && error.code === "view_changed") {
      void actions.reload(CHECKS_CHANGED, "primary");
      return;
    }
    status.textContent = "";
    busy(false);
    refuse(checksRefusal(error));
    (pressed.disabled ? region.querySelector<HTMLElement>("#check-note, [data-primary]:not(:disabled)") : pressed)?.focus();
  };

  if (composer.open) {
    const note = h("textarea", { id: "check-note", name: "note", rows: 4, "aria-describedby": "check-note-hint", "aria-invalid": composer.refused ? "true" : undefined }, composer.draft);
    const send = button("send-back", set.sendBack.label, true, null);
    send.classList.add("lit");
    send.dataset.primary = "";
    const cancel = button("cancel", "Cancel", true, null);
    cancel.classList.add("quiet");
    send.addEventListener("click", () => {
      const text = note.value.trim();
      // A send back says what should change: an empty note is refused here, and nothing is sent.
      if (text === "") return redraw({ open: true, draft: note.value, refused: true });
      callWith(send, "send_back", text);
    });
    cancel.addEventListener("click", () => redraw({ open: false, draft: "", refused: false }));
    replaceChildren(region,
      h("p", { class: "call-question" }, view.question),
      h("label", { for: "check-note", class: "check-note-label" }, set.sendBack.noteLabel),
      h("p", { class: "hint", id: "check-note-hint" }, set.sendBack.noteHint),
      note,
      composer.refused ? h("p", { class: "call-alert", role: "alert" }, NOTE_REQUIRED) : null,
      h("div", { class: "toolbar" }, send, cancel),
      status,
      alert,
    );
    return;
  }

  // Why an action cannot be pressed, in the server's words, as visible text under the question. Actions held for the same
  // reason share its one line.
  const whys = new Map<string, string>();
  const why = (enabled: boolean, line: string | null): string | null => {
    if (enabled || line === null) return null;
    const id = whys.get(line) ?? `check-why-${whys.size + 1}`;
    whys.set(line, id);
    return id;
  };
  const acceptEnabled = set.accept.enabled && !set.accept.needsPasskey;
  const accept = button("accept", set.accept.label, acceptEnabled, [why(acceptEnabled, set.accept.disabledLine), promotion === null || view.promotion.line === null ? null : PROMOTION_LINE].filter((id) => id !== null).join(" ") || null);
  accept.addEventListener("click", () => callWith(accept, "accept", null));
  // The read's quote and what is left of the Checks budget it is spent from, both beside it.
  const budgetLine = set.judge?.budgetLine ?? null;
  const judge = set.judge === null ? null : button("judge", set.judge.label, set.judge.enabled, ["check-cost", budgetLine === null ? null : "check-budget", why(set.judge.enabled, set.judge.disabledLine)].filter((id) => id !== null).join(" "));
  judge?.addEventListener("click", () => runWith(judge, true));
  const run = button("run", set.run.label, set.run.enabled, why(set.run.enabled, set.run.disabledLine));
  run.addEventListener("click", () => runWith(run, false));
  const sendBack = button("send-back", set.sendBack.label, !set.accept.needsPasskey, null);
  sendBack.addEventListener("click", () => redraw({ open: true, draft: composer.draft, refused: false }));
  const passkey: Child = set.accept.needsPasskey
    ? h("a", { class: "button", href: `/account/passkey?next=${encodeURIComponent(checkSetPath(view.instrument, view.medium))}`, "data-action": "add-passkey" }, "Add a passkey")
    : null;
  replaceChildren(region,
    h("p", { class: "call-question" }, view.question),
    Array.from(whys, ([line, id]) => h("p", { class: "call-then", id }, line)),
    h("div", { class: "toolbar" }, judge, run, accept, sendBack, passkey),
    promotion,
    set.judge === null ? null : h("p", { class: "meta check-cost", id: "check-cost" }, set.judge.costLine),
    budgetLine === null ? null : h("p", { class: "meta check-budget", id: "check-budget" }, budgetLine),
    status,
    alert,
  );
}

/**
 * Reads the set while its run is posted and not yet answered, and puts its stamp, word and line in the head as they change,
 * so the page shows the run in progress. Read only: nothing is sent. It stops when `signal` aborts (the run answered) or at
 * the poll's deadline; a read that fails is let go, since the run's own answer draws the page next.
 */
function watchRun(header: Element, view: StudioCheckSetView, signal: AbortSignal): void {
  const started = Date.now();
  const read = async (count: number): Promise<void> => {
    if (signal.aborted || Date.now() - started > MAKING_POLL.deadlineMs) return;
    const next = await checksApi.set(view.instrument, view.medium, signal).catch(() => null);
    if (signal.aborted) return;
    if (next !== null) {
      header.setAttribute("data-status", next.status);
      const stamp = header.querySelector(".stage-status .stamp");
      if (stamp !== null) {
        stamp.setAttribute("data-status", next.status);
        stamp.textContent = next.word;
      }
      const line = header.querySelector(".stage-status .stage-line");
      if (line !== null) line.textContent = next.line;
    }
    window.setTimeout(() => void read(count + 1), pollWait(MAKING_POLL, count + 1));
  };
  window.setTimeout(() => void read(0), pollWait(MAKING_POLL, 0));
}

/** The id of the server's line that accepting would not arm the set; Accept names it in its aria-describedby. */
const PROMOTION_LINE = "check-promotion";

/** Which checks decide because this set is armed, and which still need a person: two lists, or nothing while it arms nothing. */
function coverage(view: StudioCheckSetView): HTMLElement | null {
  if (view.coverage === null) return null;
  const { armed, needsPerson, needsPersonLine } = view.coverage;
  return h(
    "div",
    { class: "check-coverage" },
    armed.length === 0 ? null : h("div", null,
      h("p", { class: "check-list-label", id: "check-decides" }, "Decides on this set"),
      h("ul", { class: "check-checks", "data-list": "armed", "aria-labelledby": "check-decides" }, armed.map((check) => h("li", { "data-check": check.id }, check.label))),
    ),
    needsPersonLine === null && needsPerson.length === 0 ? null : h("div", null,
      needsPersonLine === null ? null : h("p", { class: "check-list-label", id: "check-needs-person" }, needsPersonLine),
      needsPerson.length === 0 ? null : h(
        "ul",
        { class: "check-checks", "data-list": "needs-person", "aria-labelledby": needsPersonLine === null ? undefined : "check-needs-person" },
        needsPerson.map((check) => h("li", { "data-check": check.id }, check.label)),
      ),
    ),
  );
}

/** The server's line that accepting would not arm the set, and the checks it drops as a list, or nothing when it would. */
function promotionOf(view: StudioCheckSetView): HTMLElement | null {
  const { promotable, missing, line } = view.promotion;
  if (promotable) return null;
  return h(
    "div",
    { class: "check-promotion" },
    line === null ? null : h("p", { id: PROMOTION_LINE }, line),
    missing.length === 0 ? null : h(
      "ul",
      { class: "check-checks", "data-list": "missing", "aria-labelledby": line === null ? undefined : PROMOTION_LINE },
      missing.map((check) => h("li", { "data-check": check.id }, check.label)),
    ),
  );
}

/** A board of examples on the grading surround, under its heading. */
function board(id: string, title: string, examples: readonly StudioCheckExampleView[]): HTMLElement | null {
  if (examples.length === 0) return null;
  return h(
    "section",
    { class: "library-part", "aria-labelledby": id },
    h("h2", { id }, title),
    h("ol", { class: "board viewer library-board check-board" }, examples.map(tile)),
  );
}

/** One example: its files, then its lines in the order the page reads them, ending with what the last run found. */
function tile(example: StudioCheckExampleView): HTMLElement {
  const result = example.result;
  const lines = [example.whyLine, example.madeLine, example.decidedLine, result?.line ?? null].filter((line): line is string => line !== null);
  return h(
    "li",
    { class: "check-example", "data-example": example.id, "data-expect": example.expect, "data-as-expected": result === null ? undefined : String(result.asExpected) },
    h(
      "figure",
      null,
      example.media.map((media) => mediaOf(media, example.label)),
      h(
        "figcaption",
        { class: "board-caption" },
        h("span", { class: "board-title" }, example.label),
        lines.map((line) => h("span", { class: "board-text" }, line)),
        result === null ? null : h("span", { class: "board-text check-expected" }, result.expectedLine),
      ),
    ),
  );
}

/** A file of an example: a still, a take or a sound from the studio's own address, or the line that it is not stored yet. */
function mediaOf(media: StudioCheckExampleMedia, label: string): HTMLElement {
  if (!media.present || media.url === null || !media.url.startsWith("/api/studio/checks/files/sha256/")) {
    return h("div", { class: "frame check-missing", "data-role": media.role }, h("p", null, "Not stored yet."));
  }
  const type = media.mediaType.split(";")[0]?.trim() ?? "";
  if (type.startsWith("image/")) {
    return h("div", { class: "frame", "data-role": media.role }, h("img", { src: media.url, alt: label, width: 1024, height: 576, decoding: "async", loading: "lazy" }));
  }
  if (type.startsWith("video/")) {
    return h("div", { class: "frame", "data-role": media.role }, h("video", { src: media.url, controls: true, preload: "metadata", playsinline: true, "aria-label": label, width: 1024, height: 576 }));
  }
  if (type.startsWith("audio/")) {
    return h("div", { class: "check-sound", "data-role": media.role }, h("audio", { src: media.url, controls: true, preload: "none", "aria-label": label }));
  }
  return h("p", { class: "check-file", "data-role": media.role }, h("a", { href: media.url, download: true }, `Open the ${media.role} file`));
}

/** Details: the manifest digest, the run, its commands and where the record of each example is. */
function details(view: StudioCheckSetView): HTMLElement {
  const lines = (items: readonly string[], code: boolean): HTMLElement =>
    h("div", { class: "check-lines" }, items.map((item) => h("p", null, code ? h("code", null, item) : item)));
  return h(
    "section",
    { class: "glass-pane page-list" },
    h(
      "details",
      { class: "check-details" },
      h("summary", null, "Details"),
      h(
        "div",
        { class: "asset-details-body rules" },
        ruleRow("Manifest digest", h("code", null, view.details.manifestDigest)),
        ruleRow("Run", view.details.runLine),
        view.details.commands.length === 0 ? null : ruleRow("Commands", lines(view.details.commands, true)),
        view.details.records.length === 0 ? null : ruleRow("Records", lines(view.details.records, false)),
      ),
    ),
  );
}
