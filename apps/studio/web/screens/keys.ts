import type { StudioKeyRow, StudioKeysView } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { api, type SessionView } from "../api.ts";
import { h, timeElement } from "../dom.ts";
import { passkeyRefusal } from "../refusals.ts";
import { signWithPasskey } from "../webauthn.ts";

type Provider = StudioKeyRow["provider"];

/** What each provider's key is used for. Every provider the server accepts a key for today reads change requests. */
const USE: Readonly<Record<Provider, string>> = {
  openai: "Used for reading change requests.",
  gemini: "Used for reading change requests.",
};

/**
 * Screen 3, keys. The rows the server sends sit in one pane, the work their keys do: each row says whether a key is saved
 * and has a field and "Save key" (the passkey confirms the save), and "Remove key" for a saved key (the passkey confirms
 * it). The key is hashed in the page, and its plaintext goes only to the save request: never to a view, a log or a stored
 * record. The field is cleared after every attempt. `refresh` re-reads the screen with a line of notice.
 */
export function keysScreen(view: StudioKeysView, session: SessionView, refresh: (notice: string) => void, notice = ""): HTMLElement {
  return h(
    "div",
    { class: "account keys" },
    h(
      "header",
      { class: "screen-head glass-rail stacked" },
      h("h1", { id: "keys-title" }, "Keys"),
      h("p", { class: "lead" }, view.text),
      h("p", { class: "status-line", role: "status" }, notice),
    ),
    h(
      "section",
      { class: "key-group glass-pane", "aria-labelledby": "keys-change-title" },
      h(
        "div",
        { class: "key-group-head" },
        h("h2", { id: "keys-change-title" }, "Change requests"),
        h("p", { class: "meta" }, "The studio reads change requests with one of these keys today."),
      ),
      h("ul", { class: "key-list ruled" }, view.rows.map((row, index) => keyRow(row, index === 0, session, refresh))),
    ),
  );
}

function keyRow(row: StudioKeyRow, primary: boolean, session: SessionView, refresh: (notice: string) => void): HTMLElement {
  const saved = row.status === "saved";
  const id = `key-${row.provider}`;
  const status = h("p", { class: "status-line", role: "status", id: `${id}-status` });
  const input = h("input", { id: `${id}-input`, name: "key", type: "password", autocomplete: "off", autocapitalize: "off", spellcheck: "false", "aria-describedby": `${id}-status` });
  const save = h("button", { type: "submit", "data-primary": primary }, "Save key");
  // A Save key is lit while its field holds a key: only the save at hand is the lit action.
  input.addEventListener("input", () => save.classList.toggle("lit", input.value.trim() !== ""));
  const form = h(
    "form",
    { class: "key-form", novalidate: true, "data-action": "save-key", "data-provider": row.provider },
    h("div", null, h("label", { for: `${id}-input` }, `${row.label} key`), input),
    save,
  );
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void saveKey(row, input, save, status, session, refresh);
  });
  const remove = h("button", { type: "button", "data-action": "remove-key", "data-provider": row.provider, "aria-describedby": `${id}-status` }, "Remove key");
  remove.addEventListener("click", () => void removeKey(row, status, session, refresh));
  return h(
    "li",
    { class: "key-row", "data-provider": row.provider, "aria-labelledby": `${id}-title` },
    h(
      "div",
      { class: "key-about" },
      h("div", { class: "key-head" }, h("h3", { id: `${id}-title` }, row.label), h("span", { class: "stamp", "data-status": saved ? "passed" : "pending" }, saved ? "Saved" : "Not saved")),
      h("p", { class: "key-use" }, USE[row.provider]),
      h("p", { class: "meta" }, saved ? h("span", null, `Saved at revision ${row.revision}`, row.savedAt === null ? "" : [", ", timeElement(row.savedAt)]) : "No key is saved for this provider."),
    ),
    h("div", { class: "key-act" }, form, saved ? h("div", { class: "key-actions" }, remove) : null),
    status,
  );
}

async function saveKey(row: StudioKeyRow, input: HTMLInputElement, save: HTMLButtonElement, status: HTMLElement, session: SessionView, refresh: (notice: string) => void): Promise<void> {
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
    save.classList.remove("lit");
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
