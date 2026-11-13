import type { StudioGreenlightDecisionView, StudioGreenlightScreen } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { api, type GreenlightPrepare, type SessionView } from "../api.ts";
import { type Child, h, timeElement } from "../dom.ts";
import { greenlightRefusal } from "../refusals.ts";
import { signWithPasskey } from "../webauthn.ts";
import { agentLine, flag, gateSection, notRequiredList, stamp } from "./parts.ts";

/** The line a voided greenlight shows, verbatim from the mock (screen 11). */
export const STUDIO_VOIDED_TEXT = "The plan changed after this greenlight; decide again";

/**
 * Screen 11, greenlight. The board card (the shot as text, its clauses and its line), the plan and board gates, and the
 * decision. A decision is a passkey-confirmed write: the page prepares it, runs the browser's assertion over the server's
 * challenge, then records it. The page holds no decision of its own; `refresh` reads the screen again after a record.
 */
export function greenlightScreen(view: StudioGreenlightScreen, session: SessionView, refresh: () => void): HTMLElement {
  return h(
    "div",
    { class: "greenlight", "data-screen": "greenlight", "data-greenlight-state": view.state },
    h("h1", null, "Greenlight"),
    viewer(view),
    h(
      "div",
      { class: "signoff" },
      h("p", { class: "plan-ref" }, view.planRevision === null ? "No plan yet" : `Plan revision ${view.planRevision}`, view.viewDigest === null ? null : [" · ", h("span", { class: "digest" }, view.viewDigest.slice(0, 19))]),
      gateSection("plan", view.plan, [notRequiredList(view.plan.notRequired), view.plan.agent === null ? null : agentLine(view.plan.agent)]),
      gateSection("board", view.board),
      h("section", { class: "decision", "data-state": view.state, "aria-labelledby": "decision-title" }, h("h2", { id: "decision-title" }, "Decision"), decisionBody(view, session, refresh)),
    ),
  );
}

function viewer(view: StudioGreenlightScreen): HTMLElement {
  const card = view.card;
  return h(
    "section",
    { class: "viewer", "aria-labelledby": "board-title" },
    h("h2", { id: "board-title" }, "Board"),
    h(
      "article",
      { class: "text-card", "aria-labelledby": "card-shot" },
      h("p", { class: "card-head" }, h("span", { id: "card-shot", class: "card-shot" }, card.shotId), h("span", null, card.shotLabel), h("span", null, `${card.frames} frames`)),
      card.textOnly ? flag("Text-only: generated imagery is prohibited") : null,
      h("ol", { class: "clauses read" }, card.requiredVisible.map((clause) => h("li", null, clause))),
      h("p", { class: "card-line read" }, card.line.text),
    ),
    h("ul", { class: "documents" }, view.documents.map((document) => h("li", null, h("span", { class: "code" }, document.artifactId), ` revision ${document.revision}`))),
  );
}

function decisionBody(view: StudioGreenlightScreen, session: SessionView, refresh: () => void): Child {
  if (view.state === "decided" && view.decision !== null) {
    return [
      h("p", { class: "verdict" }, stamp(view.decision.decision === "approve" ? "passed" : "failed")),
      h("p", { class: "signature" }, decisionLine(view, view.decision)),
      view.decision.reason === null ? null : h("p", { class: "read" }, view.decision.reason),
    ];
  }
  if (view.state === "voided") return [h("p", { class: "void-note" }, STUDIO_VOIDED_TEXT), controls(view, session, refresh)];
  return controls(view, session, refresh);
}

function decisionLine(view: StudioGreenlightScreen, decision: StudioGreenlightDecisionView): Node {
  const verb = decision.decision === "approve" ? "Greenlit" : "Rejected";
  return h("span", null, `${verb} by ${decision.decidedBy} with a passkey on `, timeElement(decision.decidedAt), ` · plan revision ${view.planRevision ?? "none"}`);
}

/** The approve and reject controls. Approve is disabled until the gates have evidence; a reject needs its reason. */
function controls(view: StudioGreenlightScreen, session: SessionView, refresh: () => void): Child {
  if (!view.decider.mayDecide) return h("p", { class: "meta" }, "Only a board member can decide the greenlight.");
  const digest = view.viewDigest;
  const status = h("p", { class: "status", role: "alert", id: "greenlight-status" });
  const approve = h("button", { type: "button", class: "go", "data-primary": true, "data-action": "greenlight", disabled: !view.ready || digest === null }, "Greenlight with passkey");
  const reason = h("textarea", { id: "decline-reason", name: "reason", rows: 2, required: true });
  const reject = h("button", { type: "submit", "data-action": "decline" }, "Reject");
  const form = h("form", { class: "reject", "data-action": "decline-form", novalidate: true }, h("label", { for: "decline-reason" }, "Reason"), reason, reject);
  const buttons = [approve, reject];
  const submit = async (decision: NonNullable<GreenlightPrepare["decision"]>): Promise<void> => {
    if (digest === null) return;
    for (const button of buttons) button.disabled = true;
    status.textContent = "";
    try {
      await record(session, view.productionId, { viewDigest: digest, decision }, status);
      refresh();
    } catch (error) {
      status.textContent = greenlightRefusal(error);
      for (const button of buttons) button.disabled = !view.ready;
    }
  };
  approve.addEventListener("click", () => void submit({ value: "approve" }));
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const text = reason.value.trim();
    if (text === "") {
      status.textContent = "Give a reason for the rejection.";
      return;
    }
    void submit({ value: "reject", reason: text });
  });
  return [
    view.ready ? null : h("ul", { class: "not-ready", "data-not-ready": true }, view.notReady.map((line) => h("li", null, line))),
    h("div", { class: "decision-actions" }, approve),
    form,
    status,
  ];
}

/**
 * Prepares the decision, runs the passkey assertion over the server's challenge, and records it. Any refusal throws to the
 * caller, which shows it; a refusal before the record writes nothing.
 */
async function record(session: SessionView, productionId: string, body: GreenlightPrepare, status: HTMLElement): Promise<void> {
  const started = await api.greenlightPrepare(session.csrfToken, productionId, body);
  status.textContent = "";
  const response = await signWithPasskey(started.webAuthnChallenge);
  await api.greenlightRecord(session.csrfToken, productionId, { challengeId: started.challengeId, response });
}
