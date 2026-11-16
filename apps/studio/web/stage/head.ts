import { api, ApiError, type StudioLineLink, type StudioStageView } from "../api.ts";
import { type Child, h } from "../dom.ts";
import { passkeyRefusal } from "../refusals.ts";
import type { StageScreenActions } from "../screens/stage.ts";
import { signWithPasskey } from "../webauthn.ts";

/** The words a note needs before a send back (A2, the mock's sentence). */
export const NOTE_REQUIRED = "Add a note first: say what should change.";

/**
 * A line the server sent, drawn as text with exactly the words of each link's `text` made an anchor to its `path`. The
 * server guarantees each `text` occurs once in its line; the client matches no other words.
 */
export function linkedLine(line: string, links: readonly StudioLineLink[]): Child[] {
  const found = links
    .map((link) => ({ link, at: line.indexOf(link.text) }))
    .filter((entry) => entry.at >= 0 && entry.link.text !== "")
    .sort((a, b) => a.at - b.at);
  const parts: Child[] = [];
  let cursor = 0;
  for (const { link, at } of found) {
    if (at < cursor) continue;
    if (at > cursor) parts.push(line.slice(cursor, at));
    parts.push(h("a", { href: link.path }, link.text));
    cursor = at + link.text.length;
  }
  if (cursor < line.length) parts.push(line.slice(cursor));
  return parts;
}

/** `15 November`: the day and month of an ISO time in the zone of this browser, which is the zone the page sent as `tz`. */
export function dayMonth(iso: string): string {
  const when = new Date(iso);
  if (Number.isNaN(when.getTime())) return iso;
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long" }).format(when);
}

/** The client path of a stage of this production. */
export function stagePath(productionId: string, stageId: string): string {
  return `/studio/${encodeURIComponent(productionId)}/${encodeURIComponent(stageId)}`;
}

/** What a refused stage call or note says (section 7.5). Passkey ceremony and passkey codes keep `passkeyRefusal`. */
export function stageRefusal(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case "view_changed":
        return "This stage changed while you were reading it. Reload and make the call again.";
      case "notes_open":
        return "Each open note needs an answer, or withdraw it, before you accept.";
      case "note_required":
        return NOTE_REQUIRED;
      case "not_waiting":
        return "There is nothing to make a call on yet.";
    }
  }
  return passkeyRefusal(error);
}

/** What the call region needs from the page around it. */
export interface CallHooks {
  /** Open the note composer, with the line that says why. */
  readonly openComposer: (why: string) => void;
}

/** The stage's head: phase, label, craft term, purpose, status, the call, and the Details toggle. */
export function stageHead(view: StudioStageView, actions: StageScreenActions, hooks: CallHooks, detailsToggle: HTMLButtonElement): HTMLElement {
  const status = view.status;
  return h(
    "header",
    { class: "stage-head glass-pane has-edge", "data-status": status.stamp, "data-version": view.version ?? "" },
    h("p", { class: "stage-phase" }, `${view.stage.phase.number} · ${view.stage.phase.name}`),
    h("h1", { tabindex: "-1" }, view.stage.label),
    view.stage.craft === null ? null : h("p", { class: "stage-craft" }, view.stage.craft),
    h("p", { class: "stage-purpose" }, view.stage.purpose),
    h("p", { class: "stage-status" }, h("span", { class: "stamp", "data-status": status.stamp }, status.word), status.line === "" ? null : h("span", { class: "stage-line" }, linkedLine(status.line, status.links))),
    callRegion(view, actions, hooks),
    detailsToggle,
  );
}

function lit(link: { readonly path: string }, text: string): HTMLElement {
  return h("a", { class: "button lit", href: link.path, "data-primary": true }, text);
}

function callRegion(view: StudioStageView, actions: StageScreenActions, hooks: CallHooks): HTMLElement {
  const call = view.call;
  const then = (prefix: string, text: string | null): HTMLElement | null => (text === null ? null : h("p", { class: "call-then" }, `${prefix}${text}`));
  const toolbar = (...children: Child[]): HTMLElement => h("div", { class: "toolbar" }, children);
  switch (call.kind) {
    case "not_applicable": {
      const target = call.go ?? call.next;
      const word = call.go === null ? "Next:" : "Go to";
      return h("div", { class: "stage-call" }, h("p", { class: "call-question" }, linkedLine(call.text, call.links)), target === null ? null : toolbar(lit({ path: stagePath(view.productionId, target.id) }, `${word} ${target.label}`)));
    }
    case "decide":
      return decideRegion(view, call, actions, hooks);
    case "made": {
      const mine = call.by === "you";
      const verb = call.outcome === "accepted" ? "accepted" : "sent";
      const rest = call.outcome === "accepted" ? "this" : "this back";
      const how = call.passkey ? " with a passkey" : "";
      const line = `${mine ? "You" : call.by} ${verb} ${rest}${how} on ${dayMonth(call.at)}.`;
      const next = call.next === null ? lit({ path: stagePath(view.productionId, "release") }, "Go to Release") : lit({ path: stagePath(view.productionId, call.next.id) }, `Next: ${call.next.label}`);
      return h("div", { class: "stage-call" }, h("p", { class: "call-question" }, line), then("You were asked: ", call.question), toolbar(next));
    }
    case "running":
    case "waiting":
      return h(
        "div",
        { class: "stage-call" },
        h("p", { class: "call-question" }, linkedLine(call.line, call.links)),
        then("When it is ready, you will be asked: ", call.question),
        call.target === null ? null : toolbar(lit({ path: stagePath(view.productionId, call.target.id) }, `Go to ${call.target.label}`)),
      );
  }
}

type DecideCall = Extract<StudioStageView["call"], { readonly kind: "decide" }>;

/** Accept and Send back. On a decision stage both go through the passkey: prepare, the browser's assertion, then record. */
function decideRegion(view: StudioStageView, call: DecideCall, actions: StageScreenActions, hooks: CallHooks): HTMLElement {
  const alert = h("p", { class: "call-alert", role: "alert", hidden: true });
  const accept = h(
    "button",
    { type: "button", class: "lit", "data-primary": true, "data-action": "accept", "data-change-control": view.change === null, disabled: !call.accept.enabled },
    call.accept.label,
  );
  const sendBack = h("button", { type: "button", "data-action": "send-back", disabled: !call.sendBack.enabled }, "Send back");
  const needsPasskey = call.accept.passkey && !call.accept.hasPasskey;
  const addPasskey = needsPasskey ? h("a", { class: "button", href: `/account/passkey?next=${encodeURIComponent(stagePath(view.productionId, view.stage.id))}` }, "Add a passkey") : null;
  if (needsPasskey) accept.disabled = true;
  const buttons = [accept, sendBack];
  const show = (text: string): void => {
    alert.textContent = text;
    alert.hidden = false;
  };
  const run = async (kind: "accept" | "send_back", passkey: boolean): Promise<void> => {
    for (const button of buttons) button.disabled = true;
    alert.hidden = true;
    try {
      if (passkey) {
        const prepared = await api.prepareStageDecision(view.productionId, view.stage.id, { viewDigest: view.viewDigest, call: kind });
        const response = await signWithPasskey(prepared.webAuthnChallenge);
        await api.recordStageDecision(view.productionId, view.stage.id, { challengeId: prepared.challengeId, response });
      } else {
        await api.stageCall(view.productionId, view.stage.id, { viewDigest: view.viewDigest, call: kind });
      }
      await actions.reload();
    } catch (error) {
      if (error instanceof ApiError && error.code === "note_required") hooks.openComposer(NOTE_REQUIRED);
      else show(stageRefusal(error));
      accept.disabled = !call.accept.enabled || needsPasskey;
      sendBack.disabled = !call.sendBack.enabled;
    }
  };
  accept.addEventListener("click", () => void run("accept", call.accept.passkey));
  sendBack.addEventListener("click", () => {
    if (!view.notes.some((note) => note.state === "open")) {
      hooks.openComposer(NOTE_REQUIRED);
      return;
    }
    void run("send_back", call.sendBack.passkey);
  });
  return h(
    "div",
    { class: "stage-call" },
    call.question === null ? null : h("p", { class: "call-question" }, call.question),
    h("div", { class: "toolbar" }, accept, addPasskey, sendBack),
    call.accept.why === null ? null : h("p", { class: "call-then" }, linkedLine(call.accept.why, call.accept.whyLinks)),
    alert,
  );
}
