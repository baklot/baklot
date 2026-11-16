import type { StudioAgentView, StudioAgentsView } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { api, type SessionView } from "../api.ts";
import { h, timeElement } from "../dom.ts";
import { revokeRefusal } from "../refusals.ts";

/**
 * Screen 10, Connected agents. Each grant shows its client, when it was granted and its grant id, and whether it is still
 * connected. Revoke is offered on a connected grant only. It is a CSRF-protected write; `refresh` reads the list again so
 * the screen shows the server's state with a line of notice.
 */
export function agentsScreen(view: StudioAgentsView, session: SessionView, refresh: (notice: string) => void, notice = ""): HTMLElement {
  return h(
    "div",
    { class: "account agents" },
    h(
      "header",
      { class: "screen-head glass-rail stacked" },
      h("div", { class: "head-line" }, h("h1", { id: "agents-title" }, "Connected agents"), h("a", { class: "button lit", href: "/studio", "data-primary": true }, "Back to the studio")),
      h("p", { class: "lead" }, "A connected agent reads the bound plan of your productions and records an assessment. It cannot accept changes, decide, change keys or limits."),
      h("p", { class: "status-line", role: "status" }, notice),
    ),
    view.agents.length === 0
      ? h("section", { class: "glass-pane note-pane" }, h("p", { class: "empty" }, "No agent is connected to your account."))
      : h("ol", { class: "agent-list" }, view.agents.map((agent) => agentItem(agent, session, refresh))),
  );
}

function agentItem(agent: StudioAgentView, session: SessionView, refresh: (notice: string) => void): HTMLElement {
  const connected = agent.status === "connected";
  const status = h("p", { class: "status-line", role: "status" });
  return h(
    "li",
    { class: "agent-item glass-pane has-edge", "data-status": connected ? "passed" : "pending", "data-grant": agent.grantId },
    h("div", { class: "agent-head" }, h("h2", { class: "code" }, agent.client), h("span", { class: "stamp", "data-status": connected ? "passed" : "pending" }, connected ? "Connected" : "Revoked")),
    h("p", { class: "meta" }, "Granted ", timeElement(agent.grantedAt), " · ", h("span", { class: "code" }, agent.grantId)),
    agent.revoke === null ? null : h("div", { class: "agent-actions" }, revokeButton(agent, agent.revoke.path, session, refresh, status)),
    status,
  );
}

function revokeButton(agent: StudioAgentView, path: string, session: SessionView, refresh: (notice: string) => void, status: HTMLElement): HTMLElement {
  const button = h("button", { type: "button", "data-action": "revoke" }, "Revoke");
  button.addEventListener("click", () => {
    button.disabled = true;
    status.textContent = "";
    api.revokeAgent(session.csrfToken, path).then(
      () => refresh(`${agent.client} is no longer connected.`),
      (error: unknown) => {
        status.textContent = revokeRefusal(error);
        button.disabled = false;
      },
    );
  });
  return button;
}
