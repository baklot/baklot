import type { StudioCheckView, StudioGateView } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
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
};

const REASON_TEXTS: Readonly<Record<string, string>> = {
  intent_not_started: "Intent has not started",
};

/** The status as the screens draw it. A status with no drawn state of its own is returned as it is. */
export function drawnStatus(status: string): string {
  return DRAWN[status] ?? status;
}

/** A status stamp: a word and an edge the colour of the status. The word is text, never a picture of one. */
export function stamp(status: string): HTMLElement {
  return h("span", { class: "stamp", "data-status": drawnStatus(status) }, STATUS_WORDS[status] ?? status);
}

/** A reason code, shown with its sentence beside it. */
export function reason(code: string): HTMLElement {
  return h("span", { class: "reason" }, h("span", { class: "code" }, code), REASON_TEXTS[code] === undefined ? "" : `: ${REASON_TEXTS[code]}`);
}

/** A plan instrument check's result as the stamp that draws it. */
export function checkStatus(result: StudioCheckView["result"]): string {
  return result === "pass" ? "passed" : result === "fail" ? "failed" : "held";
}

/** One check of a gate's evidence or a proposal's preflight: its check and instrument, its stamp, and any reason codes. */
export function checkRow(check: StudioCheckView): HTMLElement {
  return h(
    "li",
    { class: "check-row" },
    h("span", { class: "check-name" }, h("span", { class: "code" }, check.check), ` · ${check.instrument}`),
    stamp(checkStatus(check.result)),
    check.reasons.length === 0 ? null : h("span", { class: "reason" }, check.reasons.map((code) => h("span", { class: "code" }, code))),
  );
}

/** The checks of a gate's latest evidence, expandable. Nothing is drawn when the gate has none. */
function checksOf(checks: readonly StudioCheckView[]): HTMLElement | null {
  if (checks.length === 0) return null;
  return h("details", { class: "checks-detail" }, h("summary", null, `Checks (${checks.length})`), h("ol", { class: "checks" }, checks.map(checkRow)));
}

/** The plan or board gate row of the intent strip: its status, its reason, its plan revision and its checks. */
export function gateSection(kind: "plan" | "board", gate: StudioGateView, extra: readonly (Node | string)[] = []): HTMLElement {
  const id = `gate-${kind}`;
  const title = kind === "plan" ? "Plan gate" : "Board gate";
  return h(
    "section",
    { class: "gate", "data-status": drawnStatus(gate.status), "aria-labelledby": id },
    h("h3", { id }, title),
    h("p", { class: "verdict" }, stamp(gate.status), reason(gate.reason)),
    h("p", { class: "meta" }, gate.planRevision === null ? "No plan yet" : `Plan revision ${gate.planRevision}`),
    checksOf(gate.checks),
    ...extra,
  );
}

/** A decorative icon next to a text line. The line carries the meaning. */
export function flag(text: string): HTMLElement {
  return h("p", { class: "flag" }, svg("prohibit"), h("span", null, text));
}
