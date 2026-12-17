/**
 * Team (L-K section 5, the mock's `collaborators` page): who is on the production and what each does, the agents that work
 * on it, and every change to the team. The owner invites and removes; a delegate reads the same page without either. Every
 * line and every date is the server's: this file draws them and formats nothing.
 */

import { ApiError, type StudioProductionFrameView } from "../api.ts";
import type { StudioTeamView } from "../api-workspace.ts";
import { h } from "../dom.ts";
import { invitationRefusal, signInAgain } from "../refusals.ts";
import { ROLES } from "../review/invite.ts";
import { workspaceHead } from "../review/notes-calls.ts";

export interface TeamActions {
  /** Takes the person off. A refusal rejects with the server's `ApiError`; a success leaves the page to read again. */
  readonly remove: (invitationId: string) => Promise<void>;
  /** Reads the page again, saying `notice` where the page's status line is. */
  readonly reload: (notice: string) => void;
}

type Person = StudioTeamView["people"][number];

/** A rule row: what it is, then what it says. */
function rule(label: string, ...says: (Node | string | null)[]): HTMLElement {
  return h("div", { class: "rule" }, h("strong", null, label), h("div", null, says));
}

/** Remove, which asks in place before it does anything: the person loses access at once, and calls they made stay. */
function removal(person: Person, status: HTMLElement, actions: TeamActions): HTMLElement {
  const slot = h("div", { class: "toolbar team-remove" });
  const ask = h("button", { type: "button", class: "quiet", "data-action": "remove", "aria-label": `Remove ${person.email}` }, "Remove");
  const showAsk = (): void => {
    slot.replaceChildren(ask);
    ask.focus({ preventScroll: true });
  };
  ask.addEventListener("click", () => {
    status.textContent = "";
    const question = h("p", { class: "team-confirm", role: "group", "aria-label": `Remove ${person.email}` }, `Remove ${person.email} from this production? They lose access at once. Calls they made stay.`);
    const confirm = h("button", { type: "button", class: "quiet", "data-action": "remove-confirm" }, "Remove");
    const keep = h("button", { type: "button", class: "quiet", "data-action": "remove-keep" }, "Keep");
    keep.addEventListener("click", showAsk);
    confirm.addEventListener("click", () => {
      confirm.disabled = true;
      keep.disabled = true;
      actions.remove(person.invitationId).then(
        () => actions.reload(`${person.email} was removed.`),
        (error: unknown) => {
          // A stale sign-in cannot remove someone (a withdrawal): sign in again and come back to this page.
          if (signInAgain(error)) return;
          // A lapsed session or an owner-only refusal leaves the page; any other refusal is said here, and the person may try again.
          status.textContent = error instanceof ApiError && error.status === 404 ? "This person is no longer on the team." : invitationRefusal(error, person.email);
          confirm.disabled = false;
          keep.disabled = false;
        },
      );
    });
    slot.replaceChildren(question, confirm, keep);
    keep.focus({ preventScroll: true });
  });
  slot.append(ask);
  return slot;
}

function personRow(person: Person, status: HTMLElement, mayManage: boolean, actions: TeamActions): HTMLElement {
  const role = ROLES.find((entry) => entry.role === person.role);
  return h(
    "div",
    { class: "rule", "data-invitation": person.invitationId, "data-role": person.role },
    h("strong", null, person.email),
    h("div", null, h("p", null, `${role?.name ?? person.role}. ${role?.hint ?? ""}`.trim()), h("p", { class: "meta" }, `Invited ${person.when}.`), mayManage ? removal(person, status, actions) : null),
  );
}

export function teamScreen(frame: StudioProductionFrameView, view: StudioTeamView, notice: string, actions: TeamActions): HTMLElement {
  const status = h("p", { class: "status-line", role: "status", id: "team-status" }, notice);
  return h(
    "div",
    { class: "frame-content review-page workspace-page", "data-page": "team" },
    workspaceHead(frame, "Team", null),
    h(
      "div",
      { class: "glass-pane page-list" },
      h("div", { class: "rules" }, rule(view.owner.email, "Owner. Makes the calls.")),
      h("h2", null, "People"),
      view.mayManage ? null : h("p", null, "Only the owner changes the team."),
      view.people.length === 0 ? h("p", null, "No one else is on this team.") : h("div", { class: "rules" }, view.people.map((person) => personRow(person, status, view.mayManage, actions))),
      status,
      view.mayManage && !view.imported ? h("div", { class: "toolbar" }, h("a", { class: "button", href: `/studio/${encodeURIComponent(view.productionId)}/invite` }, "Invite someone")) : null,
      view.imported ? null : h(
        "section",
        { class: "team-agents" },
        h("h2", null, "Agents"),
        h("p", null, "They do the work and report what they find. They never decide."),
        view.agents.length === 0 ? null : h(
          "details",
          { class: "import-record" },
          h("summary", null, `Each agent's job (${view.agents.length})`),
          h("div", { class: "rules" }, view.agents.map((agent) => rule(agent.label, agent.does))),
        ),
      ),
      h("h2", null, "Changes"),
      view.changes.length === 0
        ? h("p", null, "No changes to this team yet.")
        : h("ul", { class: "item-list version-list" }, view.changes.map((change) => h("li", null, change.text))),
    ),
  );
}
