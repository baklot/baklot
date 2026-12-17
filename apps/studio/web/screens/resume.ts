import { api, ApiError, type SessionView, type StudioProductionFrameView, type StudioResumeDeferral, type StudioResumeItem, type StudioResumePage } from "../api.ts";
import { followOnWords } from "../frame/pause.ts";
import { h, svg } from "../dom.ts";
import { resumeRefusal } from "../refusals.ts";
import { workspaceHead } from "../review/notes-calls.ts";
import { ruleRow } from "./providers.ts";

/** What the Resume page hands back to the shell. */
export interface StudioResumeHooks {
  /** Reads the page again from the server: Refresh. It never presses Resume. */
  readonly refresh: () => void;
  /** Draws the production as resumed, from the server's answer: `deferred` when the plan update was left for later. */
  readonly resumed: (deferred: boolean) => void;
  /** A refusal that leaves the page: a session that has ended goes to sign-in. */
  readonly leave: (error: unknown) => void;
}

const HEADING = "Review waiting work";
const KIND: Readonly<Record<StudioResumeItem["kind"], string>> = { agent: "Agent work", renderer: "Render", continuation: "Next step", gate: "Check", study: "Study" };
/** What Resume does, one fact to a row: what continues, what waits for the next Resume, and what does not wait behind that. */
const ON_RESUME: readonly (readonly [label: string, fact: string])[] = [
  ["Continues", "The waiting work above, except what is blocked. Work your own call creates can start."],
  ["Waits for your next Resume", "New reviews, revisions and checks a next step creates, including after a send-back or reject. Free checks too."],
  ["Does not wait", "Generation, locks and replans you approved. A waiting check has not started and costs nothing."],
  ["Approved steps", "A step waiting on work you authorized continues once that work finishes."],
];
/** Whether Resume starts a piece: its stamp, its word and its line. Work blocked before the pause stays blocked. */
const WHEN: Readonly<Record<StudioResumeItem["availability"], readonly [status: "pending" | "held", word: string, line: string]>> = {
  ready: ["pending", "Ready", "Can start after you resume."],
  waiting: ["pending", "Waiting", "Starts after the work it waits for."],
  blocked: ["held", "Blocked", "Blocked before the pause. Resume does not start it."],
};
/** What a piece may cost. Only work that runs with no provider is shown as free; nothing unpriced reads as $0.00. */
const COST: Readonly<Record<StudioResumeItem["cost"], string>> = {
  no_studio_charge: "No Studio spend ($0.00)",
  external: "Outside Studio: your connected agent's own costs",
  priced_at_start: "Priced when work starts",
};
/** What a deferral does to every piece of waiting work, said once over the list; each row then carries only its Held stamp. */
const HELD_BY_DEFERRAL = "All of it stays held. A later Resume, once the plan compiles, can start it.";
/**
 * The alert over Resume without the plan update. The plan-failure pane already names the findings and the way out, so the alert says
 * only what is refused and what to press; the server's own reason is kept, once, in that pane's fold.
 */
const DEFERRED_REFUSAL = "Resume production is unavailable until the plan compiles. You can resume without the plan update.";

/**
 * The compiler's findings, each naming its document and its reason, then the way out as three steps: resume without the plan update
 * (nothing waiting starts or is lost), correct the documents, then pause and resume so the corrected plan is reviewed first.
 */
function deferralSection(deferral: StudioResumeDeferral, reason: string): HTMLElement {
  const more = deferral.omitted === 1 ? "One more finding is" : `${deferral.omitted} more findings are`;
  const chevron = svg("chevron");
  chevron.classList.add("chev");
  return h(
    "section",
    { class: "glass-pane page-list resume-defer", "aria-labelledby": "resume-defer-title" },
    h("h2", { id: "resume-defer-title" }, "The plan does not compile"),
    h("p", null, "No waiting work can start until it does. Studio found:"),
    h("ul", { class: "plan-failures" }, deferral.failures.map((failure) => h(
      "li",
      { "data-document": failure.artifactId },
      failure.artifactId === null ? `${failure.field}: ${failure.reason}` : `${failure.artifactId}: ${failure.reason} (${failure.field})`,
    ))),
    deferral.omitted > 0 ? h("p", { class: "meta" }, `${more} not listed.`) : null,
    reason === "" ? null : h("details", { class: "refusal-full" }, h("summary", null, chevron, "Studio's full reason"), h("p", null, reason)),
    h(
      "div",
      { class: "rules defer-steps" },
      ruleRow("1. Resume", "Without the plan update, below. The production becomes active; nothing waiting starts or is lost."),
      ruleRow("2. Correct", "The documents named above, once resumed."),
      deferral.sharedEditable ? ruleRow("Shared documents", "Documents it shares with its projects can be corrected now.") : null,
      ruleRow("3. Pause and resume", "The corrected plan is reviewed before anything starts."),
    ),
  );
}

/**
 * Review waiting work, the owner's page for a paused production: how many follow-on steps from approved work its hold
 * keeps, then the work it holds, each piece with what it is, whether Resume starts it and what it may cost; what the
 * production has spent and reserved and what is left to reserve at its limits, a limit and not a quote; then Resume,
 * which sends the hold and the preview the page read and nothing else. A refusal is said above the button. A page that no
 * longer matches the studio puts Refresh where Resume was, so the next Resume is pressed on what the person has read.
 * `alreadyPaused` says once that a Pause just pressed changed nothing, on a page whose read found the production paused.
 */
export function resumeScreen(frame: StudioProductionFrameView, view: StudioResumePage, session: SessionView, hooks: StudioResumeHooks, alreadyPaused = false): HTMLElement {
  const productionId = view.productionId;
  // A plan that does not compile can be resumed past without its update: the page offers that beside Refresh, never instead of the refusal.
  const deferral = view.refusal === null ? null : view.deferral;
  const limits = `/account/limits?${new URLSearchParams({ productionId })}`;
  const toolbar = h("div", { class: "toolbar" });
  const alert = h("p", { class: "call-alert", role: "alert", hidden: true });
  // The refusal's box takes the pane's own spacing, so a refusal sits clear of the facts above it and the button below.
  const alertBox = h("div", { class: "resume-alert", hidden: true }, alert);
  // What Resume does, read before the button; a refusal sits between them, directly over the button it refuses.
  const act = h("section", { class: "glass-pane page-list resume-act", "aria-labelledby": "resume-act-title" },
    h("h2", { id: "resume-act-title" }, deferral === null ? "When you resume" : "Resume without the plan update"),
    deferral === null
      ? h("div", { class: "rules on-resume" }, ON_RESUME.map(([label, fact]) => ruleRow(label, fact)))
      : h("p", { class: "meta" }, "Nothing listed here starts. It stays held for a later Resume."),
    alertBox, toolbar);
  const back = h("a", { class: "button quiet", href: `/studio/${encodeURIComponent(productionId)}` }, "Back to the production");
  const say = (text: string | null, limitsLink = false): void => {
    alert.replaceChildren();
    alert.hidden = text === null;
    alertBox.hidden = text === null;
    if (text !== null) alert.append(text);
    if (text !== null && limitsLink) alert.append(" ", h("a", { href: limits }, "Spending limits"));
  };
  // Refresh reads the page again; Resume waits for its own press on what that read shows.
  const showRefresh = (): void => {
    const refresh = h("button", { type: "button", class: "lit", "data-primary": true, "data-action": "resume-refresh" }, "Refresh");
    refresh.addEventListener("click", () => hooks.refresh());
    toolbar.replaceChildren(refresh, back);
    refresh.focus({ preventScroll: true });
  };
  // One press of Resume, or of Resume without the plan update: held while it is sent, with aria-disabled, so a second press sends nothing
  // and the keyboard stays on it.
  const press = (button: HTMLElement, deferPlanUpdate: boolean): void => {
    if (button.getAttribute("aria-disabled") === "true") return;
    button.setAttribute("aria-disabled", "true");
    say(null);
    const read = { holdId: view.holdId, previewDigest: view.previewDigest };
    api.resumeProduction(session.csrfToken, productionId, deferPlanUpdate ? { ...read, deferPlanUpdate: true } : read).then(
      (reply) => {
        if (reply.productionId === productionId && reply.holdId === view.holdId && (reply.deferred === true) === deferPlanUpdate) return hooks.resumed(deferPlanUpdate);
        button.removeAttribute("aria-disabled");
        say(resumeRefusal(null));
      },
      (error: unknown) => {
        button.removeAttribute("aria-disabled");
        if (error instanceof ApiError && error.status === 401) return hooks.leave(error);
        // A production no longer paused is read again, and the page says where it stands.
        if (error instanceof ApiError && error.status === 409 && error.code === "not_paused") return hooks.refresh();
        say(resumeRefusal(error), error instanceof ApiError && error.code === "budget_unavailable");
        // The studio moved under the page: what it read is no longer what Resume would release.
        if (error instanceof ApiError && error.status === 409) showRefresh();
      },
    );
  };
  if (view.refusal !== null) {
    say(deferral === null ? view.refusal.message.trim() || "Resume is not available yet. Refresh to see where this production stands." : DEFERRED_REFUSAL, view.refusal.code === "budget_unavailable");
    const refresh = h("button", { type: "button", class: deferral === null ? "lit" : "quiet", "data-primary": deferral === null, "data-action": "resume-refresh" }, "Refresh");
    refresh.addEventListener("click", () => hooks.refresh());
    if (deferral === null) toolbar.append(refresh, back);
    else {
      const defer = h("button", { type: "button", class: "lit", "data-primary": true, "data-action": "resume-defer" }, "Resume without the plan update");
      defer.addEventListener("click", () => press(defer, true));
      toolbar.append(defer, refresh, back);
    }
  } else {
    const resume = h("button", { type: "button", class: "lit", "data-primary": true, "data-action": "resume" }, "Resume production");
    resume.addEventListener("click", () => press(resume, false));
    toolbar.append(resume, back);
  }
  return h(
    "div",
    { class: "frame-content resume-page" },
    workspaceHead(frame, HEADING, "Paused. Nothing starts until you resume."),
    alreadyPaused ? h("p", { class: "glass-pane page-notice", role: "status", "data-already-paused": true }, `${frame.title} was already paused, so nothing changed.`) : null,
    h(
      "section",
      { class: "glass-pane page-list", "aria-labelledby": "resume-work-title" },
      h("h2", { id: "resume-work-title" }, "Waiting work"),
      // The steps counted are the hold's own; a check or other work they created is listed below and not counted.
      view.followOn > 0
        ? h("p", { class: "held-count" }, h("span", { class: "stamp", "data-status": "waiting_human" }, "Needs your approval"), h("span", null, followOnWords(view.followOn)))
        : null,
      deferral === null || view.items.length === 0 ? null : h("p", { class: "meta resume-held-note" }, HELD_BY_DEFERRAL),
      view.items.length === 0
        ? h("p", { class: "resume-empty" }, "Nothing is waiting. Resume lets new work start again.")
        : h("div", { class: "scrolltable" }, h(
          "table",
          { class: "ledger held-table", "aria-labelledby": "resume-work-title" },
          h("thead", null, h("tr", null, ["Work", "Type", "When you resume", "Cost"].map((column) => h("th", { scope: "col" }, column)))),
          h("tbody", null, view.items.map((item) => {
            const [status, word, line] = deferral === null ? WHEN[item.availability] : ["held", "Held", null] as const;
            return h(
              "tr",
              { "data-item": item.id },
              h("th", { scope: "row" }, item.label),
              h("td", { "data-label": "Type" }, KIND[item.kind]),
              h("td", { "data-label": "When you resume" }, h("div", { class: "held-when" }, h("span", { class: "stamp", "data-status": status }, word), line === null ? null : h("span", null, line))),
              h("td", { "data-label": "Cost" }, COST[item.cost]),
            );
          })),
        )),
    ),
    h(
      "section",
      { class: "glass-pane page-list", "aria-labelledby": "resume-spend-title" },
      h("h2", { id: "resume-spend-title" }, "Spending"),
      h(
        "div",
        { class: "rules spend-rules" },
        ruleRow("Spent", h("span", { class: "num" }, view.amounts.spent)),
        ruleRow("Reserved for work in progress", h("span", { class: "num" }, view.amounts.reserved)),
        ruleRow("Production budget left to reserve", h("span", { class: "num" }, view.amounts.remaining)),
      ),
      h("p", null, "The budget left is shared across the production. Each paid start is quoted, then checked against the job cap and any stage budget."),
      h("p", null, h("a", { href: limits }, "Spending limits")),
    ),
    deferral === null ? null : deferralSection(deferral, view.refusal?.message.trim() ?? ""),
    act,
  );
}

/** Review waiting work for a production that is not paused: there is nothing to resume, and the way back to it. */
export function resumeNotPausedScreen(frame: StudioProductionFrameView): HTMLElement {
  return h(
    "div",
    { class: "frame-content resume-page" },
    workspaceHead(frame, HEADING, null),
    h(
      "div",
      { class: "glass-pane page-list" },
      h("p", { class: "resume-not-paused" }, "Not paused, so there is nothing to resume. Its work runs as asked."),
      h("p", null, h("a", { href: `/studio/${encodeURIComponent(frame.productionId)}` }, "Open it")),
    ),
  );
}

/**
 * Review waiting work once Resume was answered: what it did, and the way back to the production. A deferred Resume says that nothing
 * waiting started and what to do next.
 */
export function resumeDoneScreen(frame: StudioProductionFrameView, deferred = false): HTMLElement {
  return h(
    "div",
    { class: "frame-content resume-page" },
    workspaceHead(frame, HEADING, null),
    h(
      "p",
      { class: "glass-pane page-notice", role: "status", "data-resumed": true, "data-deferred": deferred },
      deferred
        ? `${frame.title} is resumed without the plan update. Nothing waiting has started; it all stays held for a later Resume. Next: correct the documents the plan failure named, then pause and resume again so the corrected plan is reviewed before anything starts. `
        : `${frame.title} is resumed. Waiting work continues, except what was blocked, and each paid start is checked against your limits. New reviews, revisions and checks a next step creates wait for your next Resume, free checks included; approved generation, locks and replans do not wait behind them. `,
      h("a", { href: `/studio/${encodeURIComponent(frame.productionId)}` }, "Open it"),
    ),
  );
}
