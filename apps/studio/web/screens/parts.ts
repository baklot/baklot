import type { StudioGateView } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { h, svg } from "../dom.ts";

const STATUS_WORDS: Readonly<Record<string, string>> = {
  not_started: "Not started",
  not_decided: "Not decided",
  passed: "Passed",
  held: "Held",
  failed: "Failed",
  stale: "Stale",
  waiting_human: "Waiting",
  pending: "Pending",
};

const REASON_TEXTS: Readonly<Record<string, string>> = {
  intent_not_started: "Intent has not started",
};

/** The status as the screens draw it. A status with no drawn state of its own is shown as pending. */
export function drawnStatus(status: string): string {
  return status === "not_started" || status === "not_decided" ? "pending" : status;
}

/** A status stamp: a word and an edge the colour of the status. The word is text, never a picture of one. */
export function stamp(status: string): HTMLElement {
  return h("span", { class: "stamp", "data-status": drawnStatus(status) }, STATUS_WORDS[status] ?? status);
}

/** A reason code, shown with its sentence beside it. */
export function reason(code: string): HTMLElement {
  return h("span", { class: "reason" }, h("span", { class: "code" }, code), REASON_TEXTS[code] === undefined ? "" : `: ${REASON_TEXTS[code]}`);
}

/** The plan or board gate row of the intent strip, as M1 has it: never started, with its reason. */
export function gateSection(kind: "plan" | "board", gate: StudioGateView, extra: readonly (Node | string)[] = []): HTMLElement {
  const id = `gate-${kind}`;
  const title = kind === "plan" ? "Plan gate" : "Board gate";
  return h(
    "section",
    { class: "gate", "data-status": drawnStatus(gate.status), "aria-labelledby": id },
    h("h3", { id }, title),
    h("p", { class: "verdict" }, stamp(gate.status), reason(gate.reason)),
    h("p", { class: "meta" }, gate.planRevision === null ? "No plan yet" : `Plan revision ${gate.planRevision}`),
    ...extra,
  );
}

/** A decorative icon next to a text line. The line carries the meaning. */
export function flag(text: string): HTMLElement {
  return h("p", { class: "flag" }, svg("prohibit"), h("span", null, text));
}
