/**
 * Invite someone (L-F section 12): the production owner's page. The owner gives an email address and what the person
 * does; the server records the invitation and mails it, and the person signs in with that address. `?role=` preselects
 * what they do. A member is shown that the page is the owner's.
 */

import { api, type StudioInvitedRole, type StudioProductionFrameView } from "../api.ts";
import { h, renderedWith } from "../dom.ts";
import { invitationRefusal, NOT_AN_OWNER, signInAgain } from "../refusals.ts";
import { workspaceHead } from "./notes-calls.ts";

/** What each role is called and does, in the words Invite someone and Team both print. */
export const ROLES: readonly { readonly role: StudioInvitedRole; readonly name: string; readonly hint: string }[] = [
  { role: "approver", name: "Approver", hint: "Makes the calls you make on the board, the stills, the cut and the release." },
  { role: "screener", name: "Screener", hint: "Watches the animatic straight through and says if it is ready. A screener is never the owner or an approver." },
  { role: "delegate", name: "Delegate", hint: "Reads every stage and answers notes for you. Makes no calls." },
];

export function inviteScreen(frame: StudioProductionFrameView, preselect: string | null): HTMLElement {
  if (frame.viewer.kind === "member") {
    return h(
      "div",
      { class: "frame-content review-page" },
      workspaceHead(frame, "Invite someone", null),
      h("div", { class: "glass-pane page-list" }, h("p", { class: "status-line", role: "status" }, NOT_AN_OWNER)),
    );
  }
  const status = h("p", { class: "status-line", role: "status", id: "invite-status" });
  const email = h("input", { id: "invite-email", name: "email", type: "email", autocomplete: "off", spellcheck: "false", required: true, "aria-describedby": "invite-status" });
  const choices = ROLES.map((entry) => {
    const id = `invite-role-${entry.role}`;
    const input = h("input", { type: "radio", id, name: "role", value: entry.role, "aria-describedby": `${id}-hint` });
    renderedWith(input, entry.role === preselect);
    return { role: entry.role, input, row: h("div", { class: "role-choice" }, input, h("label", { for: id }, entry.name), h("p", { class: "hint", id: `${id}-hint` }, entry.hint)) };
  });
  // One stop in the Tab order for the group, as the browser gives native radios: the chosen one, or the first while none
  // is chosen. The arrow keys move between them.
  const tabStop = (): void => {
    const stop = choices.find((choice) => choice.input.checked) ?? choices[0];
    for (const choice of choices) choice.input.tabIndex = choice === stop ? 0 : -1;
  };
  for (const choice of choices) choice.input.addEventListener("change", tabStop);
  tabStop();
  const send = h("button", { type: "submit", class: "lit", "data-primary": true }, "Send invitation");
  const form = h(
    "form",
    { class: "invite-form", "data-action": "invite", novalidate: true },
    h("div", { class: "invite-field" }, h("label", { for: "invite-email" }, "Email address"), email),
    h("fieldset", null, h("legend", null, "What they do"), choices.map((choice) => choice.row)),
    h("div", { class: "toolbar" }, send, h("a", { class: "button quiet", href: `/studio/${encodeURIComponent(frame.productionId)}` }, "Cancel")),
    status,
  );
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void invite();
  });

  async function invite(): Promise<void> {
    const address = email.value.trim();
    const role = choices.find((choice) => choice.input.checked)?.role ?? null;
    status.textContent = "";
    send.disabled = true;
    try {
      await api.invite(frame.productionId, { email: address, role });
      status.textContent = `Invitation sent to ${address}. They can sign in now.`;
      email.value = "";
    } catch (error) {
      // A stale sign-in cannot invite: sign in again and come back to this page.
      if (signInAgain(error)) return;
      status.textContent = invitationRefusal(error, address);
    } finally {
      send.disabled = false;
    }
  }

  return h(
    "div",
    { class: "frame-content review-page" },
    workspaceHead(frame, "Invite someone", "They sign in with this email address and see only what they are asked to review."),
    h("div", { class: "glass-pane invite-pane" }, form),
  );
}
