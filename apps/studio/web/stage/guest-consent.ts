import { api, ApiError } from "../api.ts";
import { h, replaceChildren } from "../dom.ts";
import { passkeyRefusal } from "../refusals.ts";
import { signWithPasskey } from "../webauthn.ts";

/** The owner records a typed account of consent and signs the exact declaration with a passkey. */
export function guestConsent(productionId: string, csrfToken: string): HTMLElement {
  const guest = h("select", { id: "consent-guest", required: true });
  const place = h("select", { id: "consent-place", required: true });
  const evidence = h("textarea", { id: "consent-evidence", required: true, maxlength: 2000 });
  const commercial = h("select", { id: "consent-commercial", required: true },
    h("option", { value: "" }, "Choose"), h("option", { value: "allowed" }, "Allowed"), h("option", { value: "prohibited" }, "Not allowed"));
  const expiry = h("input", { id: "consent-expiry", type: "date" });
  const message = h("p", { role: "status", class: "stage-line" });
  const submit = h("button", { type: "submit", class: "lit" }, "Record consent");
  const row = (label: string, id: string, field: HTMLElement) => h("div", { class: "rule" }, h("strong", null, h("label", { for: id }, label)), h("div", null, field));
  const form = h("form", { class: "new-form" },
    h("div", { class: "rules" }, row("Guest", "consent-guest", guest), row("Shared with", "consent-place", place),
      row("Record of consent", "consent-evidence", evidence), row("Commercial use", "consent-commercial", commercial), row("Expires (optional)", "consent-expiry", expiry)),
    h("p", { class: "hint" }, "Describe the signed release or recorded consent. The studio keeps your written record with the grant."),
    h("div", { class: "toolbar" }, submit), message);
  const panel = h("section", { class: "stage-evidence glass-pane", hidden: true }, h("h2", null, "Guest consent"), form);
  void api.consentChoices(productionId).then((choices) => {
    if (!choices.active || choices.guests.length === 0 || choices.places.length === 0) return;
    replaceChildren(guest, h("option", { value: "" }, "Choose a guest"), choices.guests.map((item) => h("option", { value: item.personId }, item.name)));
    replaceChildren(place, h("option", { value: "" }, "Choose where this consent applies"), choices.places.map((item) => h("option", { value: item.projectId }, `${item.title} (${item.kind})`)));
    panel.hidden = false;
  }).catch(() => { panel.hidden = false; submit.disabled = true; message.textContent = "The guests and places could not be loaded."; });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!form.reportValidity() || (commercial.value !== "allowed" && commercial.value !== "prohibited")) return;
    submit.disabled = true;
    message.textContent = "Confirm this consent with your passkey.";
    void (async () => {
      try {
        const step = await api.prepareConsent(csrfToken, productionId, {
          kind: "consent", projectId: place.value, subject: guest.value, evidence: evidence.value.trim(), commercialUse: commercial.value as "allowed" | "prohibited",
          ...(expiry.value === "" ? {} : { expires: expiry.value }),
        });
        const response = await signWithPasskey(step.webAuthnChallenge);
        await api.recordConsent(csrfToken, productionId, step.challengeId, response);
        // A recorded consent leaves nothing unsent: every field goes back to how the form was drawn, so a held live refresh can draw.
        form.reset();
        message.textContent = "Consent recorded.";
      } catch (error) {
        message.textContent = error instanceof ApiError && error.code === "invalid_payload" ? "Check the guest, place, consent record and expiry, then try again." : passkeyRefusal(error);
      } finally { submit.disabled = false; }
    })();
  });
  return panel;
}
