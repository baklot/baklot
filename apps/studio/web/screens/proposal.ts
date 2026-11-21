import type { StudioDiffRow, StudioProposalPageView as StudioProposalView } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { CHANGE_REFUSAL_MESSAGES } from "../../../../packages/core/src/studio/change-refusals-data.ts";
import { api, type SessionView } from "../api.ts";
import { type Child, h, replaceChildren, timeElement } from "../dom.ts";
import { proposalRefusal } from "../refusals.ts";
import { checkRow, stamp } from "./parts.ts";

type Outcome = "accepted" | "rejected";

/** The stage a change was asked on, as the production's frame names it. */
export interface ProposalStage {
  readonly id: string;
  readonly label: string;
}

/** The mock's line under Goes out of date: a change never pays for regeneration by itself. */
const PAID = "Paid regeneration: none";
/** The one action on a proposal whose revision was written but whose acceptance did not finish. */
const FINISH = "Finish accepting";

/**
 * The proposal, inside the production's frame. The memo states the request, the revision of the stage's document it names
 * and the interpreter line, then what the change would do as a redline (or, for a clarification, its readings to choose
 * from), or the refusal, expiry or decision. While it can be decided, the consequences stand beside it: what goes out of
 * date, the plan preflight on the proposed plan, Accept and Reject. A proposal whose revision was written but whose
 * acceptance did not finish shows what that revision holds (the readings that give it, named) and only Finish accepting,
 * or, when nothing in the proposal gives it, only the way back. `onDecided` moves the person on: an acceptance goes back
 * to the stage, a rejection redraws this proposal.
 */
export function proposalScreen(view: StudioProposalView, productionId: string, stage: ProposalStage, session: SessionView, onDecided: (outcome: Outcome) => void): HTMLElement {
  const root = h("div", { class: "proposal", "data-proposal": true });
  let chosen: string | null = null;
  const draw = (): void => {
    const decidable = view.status === "proposed" || view.status === "needs_clarification";
    const finishable = view.status === "applied" && view.applied?.completes === true;
    root.className = decidable || finishable ? "proposal" : "proposal single";
    replaceChildren(
      root,
      h("article", { class: "memo glass-page", "aria-labelledby": "proposal-title" }, memoHead(view, stage), memoBody(view, productionId, stage, chosen, (id) => {
        chosen = id;
        draw();
      })),
      decidable ? consequences(view, productionId, session, chosen, onDecided) : finishable ? completion(view, productionId, session, onDecided) : null,
    );
  };
  draw();
  return root;
}

function memoHead(view: StudioProposalView, stage: ProposalStage): Child[] {
  return [
    h("header", { class: "memo-head" }, h("h1", { id: "proposal-title" }, "Proposal"), h("p", { class: "verdict" }, stamp(view.status))),
    h("p", { class: "memo-meta" }, h("span", { class: "pid code" }, view.proposalId), ` · ${view.revisionLine}`),
    h("p", { class: "request read" }, view.request.text),
    view.interpreterLine === null ? h("p", { class: "interp" }, "No model was used for this proposal.") : h("p", { class: "interp" }, view.interpreterLine),
  ];
}

/**
 * The way back to the stage. On a proposal that can no longer be decided (refused, expired, accepted, rejected, or applied
 * with nothing in it that can finish) it is the only next action, so it is the screen's primary control; it keeps the
 * mock's plain `a.button` style.
 */
function stageLink(view: StudioProposalView, productionId: string, stage: ProposalStage): HTMLElement {
  return h("p", null, h("a", { class: "button", href: view.stageLink.path, "data-primary": true }, view.stageLink.text));
}

function memoBody(view: StudioProposalView, productionId: string, stage: ProposalStage, chosen: string | null, choose: (id: string) => void): Child {
  switch (view.status) {
    case "refused":
      return h(
        "div",
        { class: "refusal", "data-status": "failed", role: "alert" },
        view.refusal === null ? null : [h("p", null, h("span", { class: "code" }, view.refusal.code)), h("p", { class: "refusal-message read" }, view.refusal.message)],
        stageLink(view, productionId, stage),
      );
    case "expired":
      return h("div", { class: "refusal", "data-status": "stale" }, h("p", null, h("span", { class: "code" }, "expired")), h("p", { class: "refusal-message read" }, CHANGE_REFUSAL_MESSAGES.expired), stageLink(view, productionId, stage));
    case "accepted":
    case "rejected": {
      const decision = view.decision;
      return h(
        "div",
        { class: "refusal", "data-status": view.status === "accepted" ? "passed" : "failed" },
        decision === null ? null : h("p", { class: "meta" }, `${view.status === "accepted" ? "Accepted" : "Rejected"} by ${decision.by} · `, timeElement(decision.at)),
        decision?.reason === null || decision?.reason === undefined ? null : h("p", { class: "read" }, decision.reason),
        stageLink(view, productionId, stage),
      );
    }
    case "needs_clarification": {
      const readings = view.clarification?.readings ?? [];
      const picked = readings.find((reading) => reading.id === chosen) ?? null;
      return [
        h(
          "section",
          { class: "readings", "aria-labelledby": "readings-title" },
          h("h2", { id: "readings-title" }, "Readings"),
          view.clarification === null ? null : h("p", { class: "read" }, view.clarification.question),
          h(
            "ol",
            null,
            readings.map((reading) => {
              const use = h("button", { type: "button", "data-action": "reading", "data-reading": reading.id, "aria-pressed": String(reading.id === chosen) }, "Use this reading");
              use.addEventListener("click", () => choose(reading.id));
              return h("li", { class: reading.id === chosen ? "reading chosen" : "reading" }, h("p", { class: "read" }, reading.summary), reading.operations.map(operation), use);
            }),
          ),
        ),
        picked === null ? null : diffSection(picked.operations),
      ];
    }
    case "applied": {
      if (view.applied?.completes !== true) {
        // Nothing in the proposal gives what its revision holds, so no reading is offered and nothing can finish it.
        return h(
          "div",
          { class: "refusal", "data-status": "failed", role: "alert" },
          h("p", { class: "refusal-message read" }, `${view.stageLink.text} was written for this proposal but does not match it, so accepting it cannot be finished.`),
          stageLink(view, productionId, stage),
        );
      }
      const readings = view.clarification?.readings ?? [];
      return [
        h("div", { class: "refusal", "data-status": "pending" }, h("p", { class: "refusal-message read" }, `${view.stageLink.text} already has this change, but accepting it did not finish.`)),
        readings.length === 0
          ? diffSection(view.diff)
          : h(
            "section",
            { class: "readings", "aria-labelledby": "readings-title" },
            h("h2", { id: "readings-title" }, "Readings"),
            view.clarification === null ? null : h("p", { class: "read" }, view.clarification.question),
            h(
              "ol",
              null,
              readings.map((reading) => h("li", { class: "reading", "data-reading": reading.id }, h("p", { class: "meta" }, "Reading ", h("span", { class: "code" }, reading.id)), h("p", { class: "read" }, reading.summary), reading.operations.map(operation))),
            ),
          ),
      ];
    }
    default:
      return diffSection(view.diff);
  }
}

function diffSection(rows: readonly StudioDiffRow[]): HTMLElement | null {
  if (rows.length === 0) return null;
  return h("section", { class: "diff", "aria-labelledby": "diff-title" }, h("h2", { id: "diff-title" }, "Diff"), rows.map(operation));
}

/** One operation as a redline: its path, then the value before (the replaced span struck) and after (the new span marked). */
function operation(row: StudioDiffRow): HTMLElement {
  const before = valueText(row.before);
  const after = valueText(row.after);
  const [head, gone, added, tail] = spans(before, after);
  return h(
    "div",
    { class: "operation" },
    h("p", { class: "path code" }, `${row.op} ${row.path}`),
    h(
      "div",
      { class: "redline" },
      h("div", { class: "side" }, h("p", { class: "side-label" }, "Before"), h("p", { class: "read" }, row.before === null ? h("span", { class: "meta" }, "Nothing") : [head, gone === "" ? null : h("del", null, gone), tail])),
      h("div", { class: "side" }, h("p", { class: "side-label" }, "After"), h("p", { class: "read" }, row.after === null ? h("span", { class: "meta" }, "Removed") : [head, added === "" ? null : h("ins", null, added), tail])),
    ),
  );
}

/** A diff value as text. A string is shown as it is; anything else as its JSON, so no value is read as markup. */
function valueText(value: unknown): string {
  if (value === null || value === undefined) return "";
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** The shared head and tail of two values, and the span each has between them. */
function spans(before: string, after: string): readonly [string, string, string, string] {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
  let end = 0;
  while (end < before.length - start && end < after.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end += 1;
  return [before.slice(0, start), before.slice(start, before.length - end), after.slice(start, after.length - end), before.slice(before.length - end)];
}

/** What deciding would mean, then the decision: Goes out of date, the plan preflight, Accept and Reject. */
function consequences(view: StudioProposalView, productionId: string, session: SessionView, chosen: string | null, onDecided: (outcome: Outcome) => void): HTMLElement {
  const status = h("p", { class: "status-line", role: "status", id: "decision-status" });
  const needsReading = view.clarification !== null;
  const accept = h("form", { "data-action": "accept", "data-reading": chosen, novalidate: true }, h("button", { class: "lit", type: "submit", "data-primary": true, disabled: needsReading && chosen === null }, "Accept"));
  accept.addEventListener("submit", (event) => {
    event.preventDefault();
    if (needsReading && chosen === null) return;
    void run(() => api.acceptProposal(session.csrfToken, productionId, view.proposalId, needsReading && chosen !== null ? chosen : undefined), "accepted", status, onDecided);
  });
  const reason = h("textarea", { id: "reject-reason", name: "reason", rows: 2 });
  const reject = h("form", { class: "reject", "data-action": "reject", novalidate: true }, h("label", { for: "reject-reason" }, "Reason (optional)"), reason, h("button", { type: "submit" }, "Reject"));
  reject.addEventListener("submit", (event) => {
    event.preventDefault();
    const text = reason.value.trim();
    void run(() => api.rejectProposal(session.csrfToken, productionId, view.proposalId, text === "" ? undefined : text), "rejected", status, onDecided);
  });
  return h(
    "div",
    { class: "consequences" },
    h(
      "section",
      { class: "slip glass-pane", "aria-labelledby": "stale-title" },
      h("h2", { id: "stale-title" }, "Goes out of date"),
      h("ul", { class: "stale-list" }, view.goesOutOfDate.map((item) => h("li", null, item))),
      h("p", { class: "paid" }, PAID),
    ),
    h(
      "section",
      { class: "slip glass-pane", "aria-labelledby": "preflight-title" },
      h("h2", { id: "preflight-title" }, "Plan preflight on the proposed plan"),
      view.preflight === null ? h("p", { class: "meta" }, "The proposed plan does not compile, so its checks cannot run.") : h("ol", { class: "checks" }, view.preflight.map(checkRow)),
    ),
    h("div", { class: "slip decide glass-pane", "aria-label": "Decision" }, accept, reject, status),
  );
}

/** A proposal whose revision was written but whose acceptance did not finish: one action, which sends a reading that revision holds. */
function completion(view: StudioProposalView, productionId: string, session: SessionView, onDecided: (outcome: Outcome) => void): HTMLElement {
  const status = h("p", { class: "status-line", role: "status", id: "decision-status" });
  const readingId = view.applied?.readingId ?? undefined;
  const finish = h("form", { "data-action": "accept", "data-reading": readingId ?? null, novalidate: true }, h("button", { class: "lit", type: "submit", "data-primary": true }, FINISH));
  finish.addEventListener("submit", (event) => {
    event.preventDefault();
    void run(() => api.acceptProposal(session.csrfToken, productionId, view.proposalId, readingId), "accepted", status, onDecided);
  });
  return h("div", { class: "consequences" }, h("div", { class: "slip decide glass-pane", "aria-label": "Decision" }, finish, status));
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
