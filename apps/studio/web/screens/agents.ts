import type { StudioAgentView, StudioAgentsView } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { api, type SessionView } from "../api.ts";
import { h, timeElement } from "../dom.ts";
import { revokeRefusal } from "../refusals.ts";

/**
 * Screen 10, Connected agents. Each grant shows its client, when it was granted, and whether it is still connected. Revoke
 * is offered on a connected grant only. It is a CSRF-protected write; `refresh` reads the list again so the screen shows
 * the server's state with a line of notice.
 */
export function agentsScreen(view: StudioAgentsView, session: SessionView, refresh: (notice: string) => void, notice = ""): HTMLElement {
  return h(
    "section",
    { class: "agents", "aria-labelledby": "agents-title" },
    h("div", { class: "board-head" }, h("h1", { id: "agents-title" }, "Connected agents"), h("a", { class: "button primary", href: "/studio", "data-primary": true }, "Back to the studio")),
    h("p", { class: "lead" }, "A connected agent reads the bound plan of your productions and records an assessment. It cannot accept changes, decide, change keys or limits."),
    h("p", { class: "status", role: "status" }, notice),
    view.agents.length === 0
      ? h("p", { class: "empty" }, "No agent is connected to your account.")
      : h("ol", { class: "agent-list" }, view.agents.map((agent) => agentItem(agent, session, refresh))),
  );
}

function agentItem(agent: StudioAgentView, session: SessionView, refresh: (notice: string) => void): HTMLElement {
  const connected = agent.status === "connected";
  const status = h("p", { class: "status", role: "status" });
  return h(
    "li",
    { class: "agent-item", "data-status": connected ? "passed" : "pending", "data-grant": agent.grantId },
    h("div", { class: "agent-head" }, h("h2", null, agent.client), h("span", { class: "stamp", "data-status": connected ? "passed" : "pending" }, connected ? "Connected" : "Revoked")),
    h("p", { class: "meta" }, "Granted ", timeElement(agent.grantedAt)),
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
