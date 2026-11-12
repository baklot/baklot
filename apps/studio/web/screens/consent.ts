import { api, type ConsentView, type SessionView } from "../api.ts";
import { h, timeElement } from "../dom.ts";
import { consentRefusal } from "../refusals.ts";

/**
 * Screen 9, Connect an agent. It names the agent's registered client and the host the answer returns to, says what the
 * agent may do and what it may not, and offers Allow and Deny. Both are CSRF-protected writes; the browser then follows
 * the location the server returns. It is passkey-free: a consent is not a change to the studio.
 */
export function consentScreen(requestId: string, view: ConsentView, session: SessionView): HTMLElement {
  const status = h("p", { class: "status", role: "alert", id: "consent-status" });
  const allow = h("button", { type: "button", class: "primary", "data-primary": true, "data-action": "allow" }, "Allow");
  const deny = h("button", { type: "button", "data-action": "deny" }, "Deny");
  const buttons = [allow, deny];
  const decide = (decision: "allow" | "deny") => {
    for (const button of buttons) button.disabled = true;
    status.textContent = "";
    api.decideConsent(session.csrfToken, requestId, decision).then(
      (reply) => {
        window.location.assign(reply.redirect);
      },
      (error: unknown) => {
        status.textContent = consentRefusal(error);
        for (const button of buttons) button.disabled = false;
      },
    );
  };
  allow.addEventListener("click", () => decide("allow"));
  deny.addEventListener("click", () => decide("deny"));
  return h(
    "section",
    { class: "panel consent", "aria-labelledby": "consent-title", "data-consent": true },
    h("h1", { id: "consent-title" }, "Connect an agent"),
    h("p", { class: "lead" }, h("span", { class: "code" }, view.clientName), " asks to connect to your studio."),
    h(
      "dl",
      { class: "consent-facts" },
      fact("Returns to", view.redirectOrigin),
      fact("It may", "read the bound plan of your productions and record an assessment"),
      fact("It may not", "accept changes, decide, change keys or limits"),
    ),
    expiry(view.expiresAt),
    h("div", { class: "consent-actions" }, allow, deny),
    status,
  );
}

/** A connection request that cannot be shown or decided: the reason, and the way back to the studio. */
export function consentUnavailable(error: unknown): HTMLElement {
  return h(
    "section",
    { class: "panel", "aria-labelledby": "consent-title" },
    h("h1", { id: "consent-title" }, "Connect an agent"),
    h("p", { class: "lead", role: "alert" }, consentRefusal(error)),
    h("p", null, h("a", { class: "button primary", href: "/studio", "data-primary": true }, "Back to the studio")),
  );
}

function fact(term: string, text: string): HTMLElement {
  return h("div", null, h("dt", null, term), h("dd", null, text));
}

function expiry(expiresAt: number): HTMLElement {
  const when = new Date(expiresAt);
  if (Number.isNaN(when.getTime())) return h("p", { class: "meta" }, "This request is open for a limited time.");
  return h("p", { class: "meta" }, "This request ends ", timeElement(when.toISOString()), ".");
}
