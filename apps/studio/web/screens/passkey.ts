import { api, ApiError, type SessionView } from "../api.ts";
import { h } from "../dom.ts";
import { createPasskey, PasskeyCancelled, type CreationOptionsJSON } from "../webauthn.ts";
import { door } from "./sign-in.ts";

/**
 * Screen 2, passkey enrollment, at the door. Enrollment needs a fresh sign-in (L71); a session that is not fresh is told so
 * and offered a new sign-in instead of a button that would be refused. `next` is the local page the person came from; the
 * passkey step is optional, so continuing is always one link.
 */
export function passkeyScreen(session: SessionView, next = "/studio"): HTMLElement {
  const status = h("p", { class: "status-line", role: "status", id: "passkey-status" });
  const add = h("button", { type: "button", class: "lit", "data-primary": true }, "Add a passkey");
  add.addEventListener("click", () => void enroll(session, add, status));
  const body = session.fresh
    ? [
      h("p", { class: "lead" }, "A passkey signs you in on this device with your fingerprint, face or screen lock, without an emailed code."),
      h("p", null, add),
    ]
    : [
      h("p", { class: "lead" }, "Sign in again to add a passkey."),
      // After signing in again the person lands back on this page, with a fresh sign-in, to add the passkey.
      h("p", null, h("a", { class: "button lit", href: `/signin?next=${encodeURIComponent(`/account/passkey?next=${encodeURIComponent(next)}`)}&fresh=1`, "data-primary": true }, "Sign in again")),
    ];
  return door(
    h(
      "section",
      { class: "panel glass-page", "aria-labelledby": "passkey-title" },
      h("h1", { id: "passkey-title" }, "Passkey"),
      ...body,
      status,
      h("p", null, h("a", { class: "button", href: next }, next === "/studio" ? "Continue to the studio" : "Continue")),
    ),
  );
}

async function enroll(session: SessionView, add: HTMLButtonElement, status: HTMLElement): Promise<void> {
  add.disabled = true;
  status.textContent = "";
  try {
    const started = await api.passkeyOptions(session.csrfToken);
    const response = await createPasskey(started.options as unknown as CreationOptionsJSON);
    await api.passkeyVerify(session.csrfToken, started.challengeId, response);
    status.textContent = "Passkey added.";
  } catch (error) {
    status.textContent = enrollRefusal(error);
  } finally {
    add.disabled = false;
  }
}

function enrollRefusal(error: unknown): string {
  if (error instanceof PasskeyCancelled) return "No passkey was added.";
  if (error instanceof ApiError) {
    if (error.code === "fresh_sign_in_required") return "Sign in again to add a passkey.";
    if (error.code === "credential_exists") return "This passkey is already on your account.";
    if (error.code === "expired") return "That took too long. Try again.";
    if (error.code === "invalid_registration") return "The passkey could not be verified. Try again.";
  }
  return "The studio could not be reached. Try again.";
}
