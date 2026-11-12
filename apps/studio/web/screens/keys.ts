import type { StudioKeyRow, StudioKeysView } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { api, type SessionView } from "../api.ts";
import { h, timeElement } from "../dom.ts";
import { passkeyRefusal } from "../refusals.ts";
import { signWithPasskey } from "../webauthn.ts";

type Provider = StudioKeyRow["provider"];

/**
 * Screen 3, keys. One row per provider: its state, a field and "Save key" (the passkey confirms the save), and "Remove" for
 * a saved key (the passkey confirms it). The key is hashed in the page, and its plaintext goes only to the save request:
 * never to a view, a log or a stored record. The field is cleared after every attempt. `refresh` re-reads the screen with a
 * line of notice.
 */
export function keysScreen(view: StudioKeysView, session: SessionView, refresh: (notice: string) => void, notice = ""): HTMLElement {
  return h(
    "section",
    { class: "keys", "aria-labelledby": "keys-title" },
    h("h1", { id: "keys-title" }, "Keys"),
    h("p", { class: "lead" }, view.text),
    h("p", { class: "status", role: "status" }, notice),
    h("ul", { class: "key-list" }, view.rows.map((row) => keyRow(row, session, refresh))),
  );
}

function keyRow(row: StudioKeyRow, session: SessionView, refresh: (notice: string) => void): HTMLElement {
  const saved = row.status === "saved";
  const id = `key-${row.provider}`;
  const status = h("p", { class: "status", role: "status", id: `${id}-status` });
  const input = h("input", { id: `${id}-input`, name: "key", type: "password", autocomplete: "off", autocapitalize: "off", spellcheck: "false", "aria-describedby": `${id}-status` });
  const form = h(
    "form",
    { class: "key-form", novalidate: true, "data-action": "save-key", "data-provider": row.provider },
    h("div", null, h("label", { for: `${id}-input` }, `${row.label} key`), input),
    h("button", { type: "submit", class: "primary", "data-primary": true }, "Save key"),
  );
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void saveKey(row, input, status, session, refresh);
  });
  const remove = h("button", { type: "button", "data-action": "remove-key", "data-provider": row.provider, "aria-describedby": `${id}-status` }, "Remove");
  remove.addEventListener("click", () => void removeKey(row, status, session, refresh));
  return h(
    "li",
    { class: "key-row", "data-provider": row.provider, "aria-labelledby": `${id}-title` },
    h("div", { class: "key-head" }, h("h2", { id: `${id}-title` }, row.label), h("span", { class: "stamp", "data-status": saved ? "passed" : "pending" }, saved ? "Saved" : "Not saved")),
    h("p", { class: "meta" }, saved ? savedText(row) : "No key is saved for this provider."),
    form,
    saved ? h("div", { class: "key-actions" }, remove) : null,
    status,
  );
}

function savedText(row: StudioKeyRow): Node {
  return h("span", null, `Saved at revision ${row.revision}`, row.savedAt === null ? "" : [", ", timeElement(row.savedAt)]);
}

async function saveKey(row: StudioKeyRow, input: HTMLInputElement, status: HTMLElement, session: SessionView, refresh: (notice: string) => void): Promise<void> {
  const key = input.value.trim();
  if (key === "") {
    status.textContent = "Paste a key to save it.";
    return;
  }
  status.textContent = "Waiting for your passkey.";
  try {
    const keyDigest = await sha256Hex(key);
    const step = await api.keySaveOptions(session.csrfToken, row.provider, keyDigest);
    const response = await signWithPasskey(step.webAuthnChallenge);
    await api.keySave(session.csrfToken, row.provider, key, step.stepId, response);
    refresh(`${row.label} key saved.`);
  } catch (error) {
    status.textContent = passkeyRefusal(error);
  } finally {
    input.value = "";
  }
}

async function removeKey(row: StudioKeyRow, status: HTMLElement, session: SessionView, refresh: (notice: string) => void): Promise<void> {
  status.textContent = "Waiting for your passkey.";
  try {
    const step = await api.keyRemoveOptions(session.csrfToken, row.provider);
    const response = await signWithPasskey(step.webAuthnChallenge);
    await api.keyRemove(session.csrfToken, row.provider, step.stepId, response);
    refresh(`${row.label} key removed.`);
  } catch (error) {
    status.textContent = passkeyRefusal(error);
  }
}

/** The lowercase hex sha256 of the key's UTF-8 bytes. The server binds the save step to this digest (L81). */
async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
