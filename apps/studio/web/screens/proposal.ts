import type { StudioProposalView } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { api, type SessionView } from "../api.ts";
import { h } from "../dom.ts";
import { proposalRefusal } from "../refusals.ts";
import { checkRow, stamp } from "./parts.ts";

type Outcome = "accepted" | "rejected";

/**
 * Screen 8, the proposal. The memo states the request, its script revision and the change it would make, with a refusal
 * shown as a refusal. The aside holds the quote (the interpreter line, from the provider's reported usage), the decision and
 * the preflight checks. A decision is only offered while the proposal can be decided. `onDecided` moves the person on: an
 * acceptance goes to the pages, a rejection redraws this proposal.
 */
export function proposalScreen(view: StudioProposalView, productionId: string, session: SessionView, onDecided: (outcome: Outcome) => void): HTMLElement {
  const decidable = view.status === "proposed" || view.status === "needs_clarification";
  return h(
    "div",
    { class: "proposal", "data-proposal": true },
    h("article", { class: "sheet memo", "aria-labelledby": "proposal-title" }, memoHead(view), memoMeta(view), refusal(view), diff(view)),
    h("aside", { class: "proposal-aside", "aria-label": "Decision" }, quote(view), decidable ? decision(view, productionId, session, onDecided) : backToPages(productionId), preflight(view)),
  );
}

function memoHead(view: StudioProposalView): HTMLElement {
  return h(
    "header",
    { class: "memo-head" },
    h("h1", { id: "proposal-title" }, "Proposal"),
    h("p", { class: "verdict" }, stamp(view.status)),
  );
}

function memoMeta(view: StudioProposalView): HTMLElement {
  return h(
    "section",
    { class: "memo-meta", "aria-label": "Request" },
    h("p", null, h("span", { class: "pid" }, view.proposalId), ` · script revision ${view.request.baseRevision}`),
    h("p", { class: "request read" }, view.request.text),
  );
}

function refusal(view: StudioProposalView): HTMLElement | null {
  if (view.refusal === null) return null;
  return h(
    "section",
    { class: "refusal", role: "alert", "aria-labelledby": "refusal-title" },
    h("h2", { id: "refusal-title" }, "Refused"),
    h("p", null, h("span", { class: "code" }, view.refusal.code)),
    h("p", null, view.refusal.message),
  );
}

function diff(view: StudioProposalView): HTMLElement | null {
  if (view.diff.length === 0) return null;
  return h(
    "section",
    { class: "diff", "aria-labelledby": "diff-title" },
    h("h2", { id: "diff-title" }, "Change"),
    h(
      "table",
      { class: "diff-table" },
      h("caption", { class: "sr-only" }, "The operations this change applies"),
      h("thead", null, h("tr", null, h("th", { scope: "col" }, "Path"), h("th", { scope: "col" }, "Before"), h("th", { scope: "col" }, "After"))),
      h(
        "tbody",
        null,
        view.diff.map((row) => h("tr", null, h("td", null, `${row.op} ${row.path}`), h("td", null, valueText(row.before)), h("td", null, valueText(row.after)))),
      ),
    ),
  );
}

/** A diff value as text. A string is shown as it is; anything else as its JSON, so no value is read as markup. */
function valueText(value: unknown): string {
  if (value === null || value === undefined) return "none";
  return typeof value === "string" ? value : JSON.stringify(value);
}

function quote(view: StudioProposalView): HTMLElement {
  return h(
    "section",
    { class: "slip price", "aria-labelledby": "quote-title" },
    h("h2", { id: "quote-title" }, "Quote"),
    view.interpreterLine === null ? h("p", { class: "meta" }, "No model is used for this proposal.") : h("p", { class: "interp" }, view.interpreterLine),
  );
}

/** The readings and the decision. Accepting a clarification needs one reading chosen; rejecting takes an optional reason. */
function decision(view: StudioProposalView, productionId: string, session: SessionView, onDecided: (outcome: Outcome) => void): HTMLElement {
  const status = h("p", { class: "status", role: "status", id: "decision-status" });
  const readings = view.clarification === null ? null : readingChoices(view);
  const accept = h(
    "form",
    { class: "decide", "data-action": "accept", novalidate: true, "aria-labelledby": "decide-title" },
    h("h2", { id: "decide-title" }, "Decision"),
    readings,
    h("button", { type: "submit", class: "primary", "data-primary": true }, "Accept"),
  );
  accept.addEventListener("submit", (event) => {
    event.preventDefault();
    const chosen = accept.querySelector<HTMLSelectElement>("select[name='reading']")?.value ?? "";
    if (view.clarification !== null && chosen === "") {
      status.textContent = "Choose a reading first.";
      return;
    }
    void run(() => api.acceptProposal(session.csrfToken, productionId, view.proposalId, view.clarification === null ? undefined : chosen), "accepted", status, onDecided);
  });
  const reason = h("textarea", { id: "reject-reason", name: "reason", rows: 2 });
  const rejectForm = h(
    "form",
    { class: "reject", "data-action": "reject", novalidate: true },
    h("label", { for: "reject-reason" }, "Reason (optional)"),
    reason,
    h("button", { type: "submit" }, "Reject"),
  );
  rejectForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const text = reason.value.trim();
    void run(() => api.rejectProposal(session.csrfToken, productionId, view.proposalId, text === "" ? undefined : text), "rejected", status, onDecided);
  });
  return h("div", { class: "decision-panel" }, accept, rejectForm, status);
}

/** The clarification's readings as one choice: a select, so one tab stop reaches the whole choice. */
function readingChoices(view: StudioProposalView): HTMLElement {
  const clarification = view.clarification;
  const readings = clarification?.readings ?? [];
  return h(
    "div",
    { class: "readings" },
    h("label", { for: "reading" }, clarification?.question ?? "Which reading do you mean?"),
    h(
      "select",
      { id: "reading", name: "reading" },
      h("option", { value: "" }, "Choose a reading"),
      readings.map((reading) => h("option", { value: reading.id }, reading.summary)),
    ),
  );
}

async function run(action: () => Promise<unknown>, outcome: Outcome, status: HTMLElement, onDecided: (outcome: Outcome) => void): Promise<void> {
  status.textContent = "";
  try {
    await action();
    onDecided(outcome);
  } catch (error) {
    status.textContent = proposalRefusal(error);
  }
}

function backToPages(productionId: string): HTMLElement {
  return h("p", null, h("a", { class: "button primary", href: `/studio/${encodeURIComponent(productionId)}/pages`, "data-primary": true }, "Back to pages"));
}

function preflight(view: StudioProposalView): HTMLElement {
  return h(
    "section",
    { class: "slip preflight", "aria-labelledby": "preflight-title" },
    h("h2", { id: "preflight-title" }, "Preflight"),
    view.preflight === null
      ? h("p", { class: "meta" }, "The proposed plan does not compile, so its checks cannot run.")
      : h("ol", { class: "checks" }, view.preflight.map(checkRow)),
  );
}
