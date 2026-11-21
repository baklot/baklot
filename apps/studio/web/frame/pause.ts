import { api, ApiError, type StudioProductionFrameView } from "../api.ts";
import { h } from "../dom.ts";
import { archiveRefusalLinks, pauseRefusal } from "../refusals.ts";
import { linkedLine } from "../stage/head.ts";
import { showDialog } from "./dialogs.ts";

/** What Pause and review does beyond its dialog: the session's token, where the page goes once paused, and a lost session. */
export interface StudioPauseHooks {
  /** The x-csrf-token the session reported, read when the pause is sent. */
  readonly csrfToken: () => string;
  /** Pause answered for this production: Review waiting work opens. `changed` is false when this press paused nothing. */
  readonly paused: (productionId: string, changed: boolean) => void;
  /** A refusal that leaves the page: a session that has ended goes to sign-in. */
  readonly leave: (error: unknown) => void;
}

/** How many follow-on steps, as the line, the row and Review waiting work count them. */
export function followOnSteps(count: number): string {
  return `${count} follow-on ${count === 1 ? "step" : "steps"}`;
}

/** The count of follow-on steps from approved work that wait, in the words the frame's line and Review waiting work share. */
export function followOnWords(count: number): string {
  return `${followOnSteps(count)} from approved work ${count === 1 ? "is" : "are"} waiting.`;
}

/**
 * The line over every page of an active production whose approved work set more going: how many steps wait and, for its
 * owner, Pause and review. An invited member reads the count and has no Pause. A paused production has no such line: its
 * own line says it is paused, and Review waiting work counts what it holds.
 */
export function followOnLine(frame: StudioProductionFrameView, hooks: StudioPauseHooks): HTMLElement | null {
  if (frame.paused || frame.followOn <= 0) return null;
  const line = { class: "paused-line follow-on-line glass-pane has-edge", "data-status": "waiting_human", "data-follow-on": true, role: "status" };
  if (frame.viewer.kind !== "owner") {
    return h("p", line, h("span", { class: "stamp", "data-status": "waiting_human" }, "Needs approval"),
      h("span", null, `${followOnSteps(frame.followOn)} ${frame.followOn === 1 ? "is" : "are"} waiting for the owner's approval.`));
  }
  const pause = h("button", { type: "button", "data-action": "pause" }, "Pause and review");
  pause.addEventListener("click", () => confirmPause(frame, pause, hooks));
  return h("p", line, h("span", { class: "stamp", "data-status": "waiting_human" }, "Needs your approval"),
    h("span", null, `${followOnWords(frame.followOn)} Pausing stops new work here until you review it and resume.`), pause);
}

/**
 * Pause, confirmed first in the shell's dialog. Not now, Close and Escape leave the production as it is and put the
 * keyboard back on Pause and review. Pause production sends the pause once with an empty body, and the dialog holds until
 * the server answers: paused, or already paused, Review waiting work opens; refused, the refusal is said under the buttons
 * and nothing on the page changes; a session that has ended goes to sign-in.
 */
export function confirmPause(frame: StudioProductionFrameView, invoker: HTMLButtonElement, hooks: StudioPauseHooks): void {
  const confirm = h("button", { type: "button", class: "lit", "data-action": "pause-confirm" }, "Pause production");
  const keep = h("button", { type: "button", class: "quiet", "data-action": "keep" }, "Not now");
  const actions = h("div", { class: "toolbar dialog-actions" }, confirm, keep);
  const dialog = showDialog(
    "Pause this production?",
    false,
    h("p", null, `${frame.title} stays in your productions, and nothing new starts on it until you resume it. Next you review its waiting work and what it may spend.`),
    actions,
  );
  const close = dialog.querySelector<HTMLButtonElement>(".dialog-head button");
  let sending = false;
  let answered = false;
  // While the pause is sent, no way out of the dialog: its answer is said here, or Review waiting work opens with it.
  const escape = dialog.onkeydown;
  dialog.onkeydown = (event) => {
    if (sending && event.key === "Escape") event.preventDefault();
    else escape?.call(dialog, event);
  };
  dialog.oncancel = (event) => {
    if (sending) event.preventDefault();
  };
  dialog.addEventListener("close", () => {
    dialog.oncancel = null;
    if (!answered && invoker.isConnected) invoker.focus();
  }, { once: true });
  keep.addEventListener("click", () => {
    if (!sending) dialog.close();
  });
  // The confirm keeps the keyboard while it is sent: it is held with aria-disabled, which leaves focus where it is.
  const hold = (held: boolean): void => {
    sending = held;
    if (held) confirm.setAttribute("aria-disabled", "true");
    else confirm.removeAttribute("aria-disabled");
    keep.disabled = held;
    if (close !== null) close.disabled = held;
  };
  // A refusal that names where to resolve it links those words; choosing the link closes the dialog and opens the page.
  const refuse = (error: unknown): void => {
    hold(false);
    actions.after(h("p", { class: "call-alert", role: "alert" }, linkedLine(pauseRefusal(error), archiveRefusalLinks(error))));
  };
  confirm.addEventListener("click", () => {
    if (sending) return;
    hold(true);
    dialog.querySelector(".call-alert")?.remove();
    api.pauseProduction(hooks.csrfToken(), frame.productionId).then(
      (reply) => {
        if (reply.paused !== true || reply.productionId !== frame.productionId) return refuse(null);
        hold(false);
        answered = true;
        dialog.close();
        hooks.paused(frame.productionId, reply.changed === true);
      },
      (error: unknown) => {
        if (error instanceof ApiError && error.status === 401) {
          hold(false);
          dialog.close();
          return hooks.leave(error);
        }
        refuse(error);
      },
    );
  });
}
