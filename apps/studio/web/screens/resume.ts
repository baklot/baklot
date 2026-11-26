import { api, ApiError, type SessionView, type StudioProductionFrameView, type StudioResumeDeferral, type StudioResumeItem, type StudioResumePage } from "../api.ts";
import { followOnWords } from "../frame/pause.ts";
import { h } from "../dom.ts";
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
/** The row a deferral leaves for every piece of waiting work: none of it starts, and all of it is kept for a later Resume. */
const HELD_BY_DEFERRAL: readonly ["held", string, string] = ["held", "Held", "Stays held. A later Resume, once the plan compiles, can start it."];

/**
 * The compiler's findings, each naming its document and its reason, and what resuming without the plan update does: none of the waiting work
 * starts, the production is active again so its documents can be corrected, and a later Pause and Resume applies the corrected plan.
 */
function deferralSection(deferral: StudioResumeDeferral): HTMLElement {
  const more = deferral.omitted === 1 ? "One more finding is" : `${deferral.omitted} more findings are`;
  return h(
    "section",
    { class: "glass-pane page-list resume-defer", "aria-labelledby": "resume-defer-title" },
    h("h2", { id: "resume-defer-title" }, "The plan does not compile"),
    h("p", null, "Studio could not build the production's plan from its documents, so none of the waiting work can start. This is what it found:"),
    h("ul", { class: "plan-failures" }, deferral.failures.map((failure) => h(
      "li",
      { "data-document": failure.artifactId },
      failure.artifactId === null ? `${failure.field}: ${failure.reason}` : `${failure.artifactId}: ${failure.reason} (${failure.field})`,
    ))),
    deferral.omitted > 0 ? h("p", { class: "meta" }, `${more} not listed.`) : null,
    h(
      "p",
      null,
      "You can resume without the plan update. None of the waiting work starts and none of it is lost: it stays held and appears here again at your next Resume. "
        + `Once the production is resumed, correct the documents named above${deferral.sharedEditable ? "; the documents it shares with its projects can be corrected now, too" : ""}. `
        + "Then pause the production and resume it again, and the corrected plan is reviewed before anything starts.",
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
  // What Resume lets continue, then what can still wait after it; neither promises that held work goes on by itself.
  const act = h("section", { class: "glass-pane page-list resume-act", "aria-label": "Resume" }, alert, toolbar,
    deferral === null
      ? [
        h("p", { class: "meta" }, "Resume lets the waiting work listed here continue. Work created directly by your own call can start. Reviews and revisions that a next step creates, including after a send-back or a reject, wait for your next Resume, and so do new checks, free ones included."),
        h("p", { class: "meta" }, "A check that waits for your next Resume has not started and carries no charge, so generation, locks and replans you already approved do not wait behind it. A step you approved that has to wait for work you already authorized to finish waits for that work and continues on its own."),
      ]
      : h("p", { class: "meta" }, "Resuming without the plan update makes the production active again so its documents can be corrected. None of the waiting work listed here starts, and all of it stays held for a later Resume."));
  const back = h("a", { class: "button quiet", href: `/studio/${encodeURIComponent(productionId)}` }, "Back to the production");
  const say = (text: string | null, limitsLink = false): void => {
    alert.replaceChildren();
    alert.hidden = text === null;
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
    say(view.refusal.message.trim() || "Resume is not available yet. Refresh to see where this production stands.", view.refusal.code === "budget_unavailable");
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
    workspaceHead(frame, HEADING, "This production is paused. Nothing on it starts until you resume it."),
    alreadyPaused ? h("p", { class: "glass-pane page-notice", role: "status", "data-already-paused": true }, `${frame.title} was already paused, so nothing changed.`) : null,
    h(
      "section",
      { class: "glass-pane page-list", "aria-labelledby": "resume-work-title" },
      h("h2", { id: "resume-work-title" }, "Waiting work"),
      // The steps counted are the hold's own; a check or other work they created is listed below and not counted.
      view.followOn > 0
        ? h("p", { class: "held-count" }, h("span", { class: "stamp", "data-status": "waiting_human" }, "Needs your approval"), h("span", null, followOnWords(view.followOn)))
        : null,
      view.items.length === 0
        ? h("p", { class: "resume-empty" }, "Nothing is waiting. Resume lets new work start on this production again.")
        : h("div", { class: "scrolltable" }, h(
          "table",
          { class: "ledger held-table", "aria-labelledby": "resume-work-title" },
          h("thead", null, h("tr", null, ["Work", "What it is", "When you resume", "Cost"].map((column) => h("th", { scope: "col" }, column)))),
          h("tbody", null, view.items.map((item) => {
            const [status, word, line] = deferral === null ? WHEN[item.availability] : HELD_BY_DEFERRAL;
            return h(
              "tr",
              { "data-item": item.id },
              h("th", { scope: "row" }, item.label),
              h("td", { "data-label": "What it is" }, KIND[item.kind]),
              h("td", { "data-label": "When you resume" }, h("div", { class: "held-when" }, h("span", { class: "stamp", "data-status": status }, word), h("span", null, line))),
              h("td", { "data-label": "Cost" }, COST[item.cost]),
            );
          })),
        )),
    ),
    h(
      "section",
      { class: "glass-pane page-list", "aria-labelledby": "resume-spend-title" },
      h("h2", { id: "resume-spend-title" }, "What it may spend"),
      h(
        "div",
        { class: "rules" },
        ruleRow("Spent", h("span", { class: "num" }, view.amounts.spent)),
        ruleRow("Reserved for work in progress", h("span", { class: "num" }, view.amounts.reserved)),
        ruleRow("Production budget left to reserve", h("span", { class: "num" }, view.amounts.remaining)),
      ),
      h("p", null, "The remaining budget is shared across the production. When a paid request starts, Studio quotes it and checks the job cap and any stage budget."),
      h("p", null, h("a", { href: limits }, "Spending limits")),
    ),
    deferral === null ? null : deferralSection(deferral),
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
      h("p", { class: "resume-not-paused" }, "This production is not paused. Its work runs as it was asked."),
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
        ? `${frame.title} is resumed without the plan update. None of its waiting work has started, and all of it stays held for a later Resume. Correct the documents the plan failure named, then pause the production and resume it again so the corrected plan is reviewed before anything starts. `
        : `${frame.title} is resumed. Its waiting work can continue, except what was blocked, and each paid start is checked against your limits. New reviews, revisions and checks that a next step creates wait for your next Resume, free checks included. A check that waits for your next Resume has not started, so approved generation, locks and replans do not wait behind it, and a step you approved waits for work you authorized to finish and then continues. `,
      h("a", { href: `/studio/${encodeURIComponent(frame.productionId)}` }, "Open it"),
    ),
  );
}
