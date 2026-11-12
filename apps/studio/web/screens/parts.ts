import type { StudioAgentRowView, StudioCheckView, StudioGateView, StudioNotRequiredView } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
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

/** The sentence each reason code carries (contracts/status-reasons.json, verbatim). */
const REASON_TEXTS: Readonly<Record<string, string>> = {
  intent_not_started: "Intent has not started",
  clause_unmeasured: "A shot requirement has no armed gate that can prove it",
  unarmed: "A required gate has no matching real pass and fail controls for this medium",
  decision_required: "Required eligible human approvals are missing",
  binding_moved: "Evidence exists for other bytes",
  gate_failed: "An armed instrument or a human rejected",
};

/** The status as the screens draw it. A status with no drawn state of its own is returned as it is. */
export function drawnStatus(status: string): string {
  return DRAWN[status] ?? status;
}

/** A status stamp: a word and an edge the colour of the status. The word is text, never a picture of one. */
export function stamp(status: string): HTMLElement {
  return h("span", { class: "stamp", "data-status": drawnStatus(status) }, STATUS_WORDS[status] ?? status);
}

/** A reason code, shown with its sentence beside it. Null when there is no code. */
export function reason(code: string): HTMLElement | null {
  if (code === "") return null;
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

/** One instrument check, expandable: its name, instrument and stamp in the summary, and its reason codes behind it (screen 7). */
export function checkDetail(check: StudioCheckView): HTMLElement {
  return h(
    "li",
    { class: "check-item" },
    h(
      "details",
      { class: "check-detail" },
      h("summary", null, svg("chevron"), h("span", { class: "check-name" }, h("span", { class: "code" }, check.check), ` · ${check.instrument}`), stamp(checkStatus(check.result))),
      h("div", { class: "check-why" }, check.reasons.length === 0 ? h("p", null, "No reason codes.") : check.reasons.map((code) => h("p", null, reason(code)))),
    ),
  );
}

/** The checks of a gate's newest evidence, grouped and expandable. Nothing is drawn when the gate has none. */
function checksOf(checks: readonly StudioCheckView[]): HTMLElement | null {
  if (checks.length === 0) return null;
  return h("details", { class: "checks-detail", open: true }, h("summary", null, svg("chevron"), `Checks (${checks.length})`), h("ol", { class: "checks" }, checks.map(checkDetail)));
}

/** The plan or board gate row of the intent strip: its status, its reason, its plan revision, its checks and any extra rows. */
export function gateSection(kind: "plan" | "board", gate: StudioGateView, extra: readonly (Node | string | null)[] = []): HTMLElement {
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

/** The instruments the form does not require. They are listed and never counted as passed (L84). Null when there are none. */
export function notRequiredList(rows: readonly StudioNotRequiredView[]): HTMLElement | null {
  if (rows.length === 0) return null;
  return h(
    "section",
    { class: "not-required", "aria-labelledby": "not-required-title" },
    h("h4", { id: "not-required-title" }, "Not required for this form"),
    h(
      "ul",
      { class: "not-required-list" },
      rows.map((row) => h("li", null, h("span", { class: "code" }, row.instrument), ` · not required for ${row.form}. Not counted as passed.`)),
    ),
  );
}

/** The plan gate's agent row (screen 7): waiting for a connected agent, connect one, or the agent's finished assessment. */
export function agentLine(agent: StudioAgentRowView): HTMLElement {
  const assessed = agent.state === "assessed";
  return h(
    "div",
    { class: "agent-row", "data-agent-state": agent.state },
    assessed ? stamp(agent.passed === true ? "passed" : "failed") : null,
    h("p", { class: "agent-line" }, agent.text),
    agent.state === "connect" ? h("p", null, h("a", { class: "button", href: "/account/agents" }, "Connected agents")) : null,
  );
}

/** A decorative icon next to a text line. The line carries the meaning. */
export function flag(text: string): HTMLElement {
  return h("p", { class: "flag" }, svg("prohibit"), h("span", null, text));
}
