import type { StudioAgentView, StudioAgentsView } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { api, ApiError, type SessionView } from "../api.ts";
import { h, renderedWith } from "../dom.ts";
import { revokeRefusal } from "../refusals.ts";

type ExecutorChoice = StudioAgentsView["executor"]["choice"];

/** The two who can do the agent work, in the order the screen offers them (L-AGENTS 6.1). */
const CHOICES: readonly { readonly value: ExecutorChoice; readonly label: string; readonly about: string }[] = [
  {
    value: "assistant",
    label: "Your connected assistant",
    about: "It makes and reads each piece of work through the connection below. The studio spends nothing on it.",
  },
  {
    value: "studio",
    label: "The studio, on your keys",
    about: "The studio makes and reads each piece of work with your own model keys, within your spending limits.",
  },
];

/**
 * Screen 10, Connected agents. First who does the agent work: the saved choice is the checked one, with the open work and
 * what a change does to it, and Save choice writes it fenced by the revision the screen read. Then each grant: its client,
 * when it was granted and its grant id, whether it is still connected, and Revoke on a connected grant. A grant made under
 * the earlier scope asks to connect again. Both writes are CSRF-protected; nothing here asks for a passkey.
 */
export function agentsScreen(view: StudioAgentsView, session: SessionView, refresh: (notice: string) => void, notice = ""): HTMLElement {
  const address = `${location.origin}/mcp`;
  return h(
    "div",
    { class: "account agents" },
    h(
      "header",
      { class: "screen-head glass-rail stacked" },
      h("div", { class: "head-line" }, h("h1", { id: "agents-title" }, "Connected agents"), h("a", { class: "button lit", href: "/studio", "data-primary": true }, "Back to the studio")),
      h("p", { class: "lead" }, "A connected agent makes and reads the work your stages give it. It cannot accept, send back, decide, change keys or limits."),
      h("p", { class: "agent-address" }, "To connect an assistant, give it this address: ", h("code", null, address)),
      h("p", { class: "agent-address" }, "In Claude Code, run: ", h("code", null, `claude mcp add --transport http baklot ${address}`)),
      h("p", { class: "status-line", role: "status" }, notice),
    ),
    executorPane(view, session, ""),
    view.agents.length === 0
      ? h("section", { class: "glass-pane note-pane" }, h("p", { class: "empty" }, "No agent is connected to your account."))
      : h("ol", { class: "agent-list" }, view.agents.map((agent) => agentItem(agent, session, refresh))),
  );
}

/**
 * Who does the agent work. Saving re-reads the screen's view, so the open work and the key notice are the server's after
 * the change; the pane is drawn again in place with `Choice saved.` and keeps the keyboard on Save choice.
 */
function executorPane(view: StudioAgentsView, session: SessionView, saved: string): HTMLElement {
  const status = h("p", { class: "status-line", role: "status", id: "executor-status" }, saved);
  const keyNotice = view.keyNotice === null
    ? null
    : h("p", { class: "meta key-notice", id: "executor-key-notice" }, view.keyNotice.line, view.keyNotice.links.map((link) => [" ", h("a", { href: link.path }, link.text)]));
  const radios = CHOICES.map((choice) =>
    h("input", {
      type: "radio",
      name: "executor",
      value: choice.value,
      id: `executor-${choice.value}`,
      checked: choice.value === view.executor.choice,
      "aria-describedby": `executor-${choice.value}-about`,
    }),
  );
  const options = CHOICES.map((choice, index) =>
    h(
      "div",
      { class: "executor-option", "data-choice": choice.value },
      radios[index],
      h("label", { for: `executor-${choice.value}` }, choice.label),
      h("p", { class: "meta", id: `executor-${choice.value}-about` }, choice.about),
      choice.value === "studio" ? keyNotice : null,
    ),
  );
  // One tab stop for the group, on the selected choice, as a radio group keeps it; the arrow keys move between the two.
  // The key notice is about the studio option: it shows while that option is the one selected.
  const selected = () => {
    for (const radio of radios) radio.tabIndex = radio.checked ? 0 : -1;
    if (keyNotice !== null) keyNotice.hidden = radios.find((radio) => radio.value === "studio")?.checked !== true;
  };
  for (const radio of radios) radio.addEventListener("change", selected);
  selected();
  const save = h("button", { type: "button", class: "lit", "data-action": "save-executor" }, "Save choice");
  const pane = h(
    "section",
    { class: "glass-pane executor-pane", "aria-labelledby": "executor-title" },
    h(
      "div",
      { class: "executor-head" },
      h("h2", { id: "executor-title" }, "Who does the agent work"),
      h("p", { class: "meta" }, "Every stage names who makes it and who reads it. Choose who does that work for all your productions."),
    ),
    h("fieldset", { class: "executor-choices", "aria-labelledby": "executor-title" }, options),
    h(
      "div",
      { class: "executor-foot" },
      h("p", { class: "meta", id: "executor-open" }, view.openWork.line, " Work already taken stays with whoever took it. Work nobody has taken yet follows the choice you save."),
      h("div", { class: "executor-actions" }, save),
      status,
    ),
  );
  let revision = view.executor.revision;
  save.addEventListener("click", () => {
    const chosen = radios.find((radio) => radio.checked);
    const executor = CHOICES.find((choice) => choice.value === chosen?.value)?.value;
    if (executor === undefined) return;
    save.disabled = true;
    for (const radio of radios) radio.disabled = true;
    status.textContent = "";
    api.saveAgentExecutor(session.csrfToken, executor, revision).then(
      (reply) => {
        revision = reply.revision;
        api.agents().then(
          (next) => {
            const drawn = executorPane(next, session, "Choice saved.");
            pane.replaceWith(drawn);
            drawn.querySelector<HTMLButtonElement>("[data-action='save-executor']")?.focus();
          },
          () => {
            // The save was acknowledged even if the fresh view could not be read. Show the choice it saved.
            for (const radio of radios) {
              renderedWith(radio, radio.value === executor);
              radio.disabled = false;
            }
            selected();
            status.textContent = "Choice saved.";
            save.disabled = false;
          },
        );
      },
      (error: unknown) => {
        status.textContent = executorRefusal(error);
        for (const radio of radios) radio.disabled = false;
        save.disabled = false;
      },
    );
  });
  return pane;
}

/** What a refused save says: the revision fence's own sentence, or the account screens' words for every other refusal. */
function executorRefusal(error: unknown): string {
  if (error instanceof ApiError && error.code === "executor_changed") return "This changed in another tab. Reload and choose again.";
  // A refused CSRF token or Origin reads as it does for a revoke; anything else is the studio not answering.
  return revokeRefusal(error instanceof ApiError && (error.code === "csrf_refused" || error.code === "origin_refused") ? error : null);
}

function agentItem(agent: StudioAgentView, session: SessionView, refresh: (notice: string) => void): HTMLElement {
  const connected = agent.status === "connected";
  // A grant made under the earlier scope can no longer do the work: it is shown as needing to connect again.
  const current = connected && agent.scope === "studio:work";
  const stamp = agent.status === "revoked" ? "Revoked" : current ? "Connected" : "Connect again";
  const status = h("p", { class: "status-line", role: "status" });
  return h(
    "li",
    { class: "agent-item glass-pane has-edge", "data-status": current ? "passed" : "pending", "data-grant": agent.grantId, "data-scope": agent.scope },
    h("div", { class: "agent-head" }, h("h2", { class: "code" }, agent.client), h("span", { class: "stamp", "data-status": current ? "passed" : "pending" }, stamp)),
    h("p", { class: "meta" }, "Granted ", h("time", { datetime: agent.grantedAt }, agent.granted), " · ", h("span", { class: "code" }, agent.grantId)),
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
