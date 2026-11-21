import type { StudioCheckView } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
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
  proposed: "Proposed",
  needs_clarification: "Needs clarification",
  refused: "Refused",
  expired: "Expired",
  accepted: "Accepted",
  rejected: "Rejected",
  applied: "Applied",
};

/** How each status is drawn: the edge and stamp colour the stylesheet knows. */
const DRAWN: Readonly<Record<string, string>> = {
  not_started: "pending",
  not_decided: "pending",
  proposed: "pending",
  needs_clarification: "held",
  refused: "failed",
  expired: "stale",
  accepted: "passed",
  rejected: "failed",
  applied: "pending",
};

/** A status stamp: a word and an edge the colour of the status. The word is text, never a picture of one. */
export function stamp(status: string): HTMLElement {
  return h("span", { class: "stamp", "data-status": DRAWN[status] ?? status }, STATUS_WORDS[status] ?? status);
}

/** One plan check (a proposal's preflight): its check and instrument, its stamp, and any reason codes. */
export function checkRow(check: StudioCheckView): HTMLElement {
  const status = check.result === "pass" ? "passed" : check.result === "fail" ? "failed" : "held";
  return h(
    "li",
    { class: "check-row" },
    h("span", { class: "check-name" }, h("span", { class: "code" }, check.check), ` · ${check.instrument}`),
    stamp(status),
    check.reasons.length === 0 ? null : h("span", { class: "reason" }, check.reasons.map((code) => h("span", { class: "code" }, code))),
  );
}

/** A decorative icon next to a text line. The line carries the meaning. */
export function flag(text: string): HTMLElement {
  return h("p", { class: "flag" }, svg("prohibit"), h("span", null, text));
}
