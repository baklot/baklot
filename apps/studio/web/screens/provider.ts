import type { StudioModelRow, StudioProviderPageView } from "../../../../packages/pipeline/src/hosted/studio/provider-pages.ts";
import { api, type SessionView } from "../api.ts";
import { h, svg } from "../dom.ts";
import { providersApi } from "../providers-api.ts";
import { keyTestRefusal, passkeyRefusal } from "../refusals.ts";
import { signWithPasskey } from "../webauthn.ts";
import { sourcesBox, spendPane, statusStamp } from "./providers.ts";

/** What a provider page reads again after a key action: the server's notice for a save or a removal, or none. */
export type KeyNotice = "saved" | "removed" | null;

/** Re-reads the page after a key action, so every word it shows is the server's. */
export type ReloadProvider = (notice: KeyNotice) => Promise<void>;

/**
 * A provider (L-PROV 8.3): the key the studio uses for it (or, for a provider it cannot send work to, why it takes none),
 * what the provider does with the work it is sent, what the account spent with it, and its models by category. The key
 * is hashed in the page, and its plaintext goes only to the save request: never to a view, a log or a stored record.
 * Each category of models folds under its name and count; `openCategory` (the page's `category` query) is open as drawn,
 * so a link to it lands on its rows. A single category can still hold hundreds of models.
 */
export function providerScreen(view: StudioProviderPageView, session: SessionView, reload: ReloadProvider, notice: KeyNotice = null, openCategory: string | null = null): HTMLElement {
  return h(
    "div",
    { class: "account stack provider" },
    h("header", { class: "screen-head glass-rail stacked" }, h("h1", { tabindex: "-1" }, view.name), h("p", { class: "lead" }, view.summary)),
    view.key.routed ? keySection(view, session, reload, notice) : h("div", { class: "no-key glass-pane" }, h("p", { class: "key-line" }, view.key.line)),
    view.training === null ? null : h(
      "section",
      { class: "training glass-pane", "aria-labelledby": "training-title" },
      h("h2", { id: "training-title" }, "What it does with your work"),
      h("p", null, view.training.line),
      h("p", { class: "meta" }, view.training.sourceHref !== null && /^https?:\/\//.test(view.training.sourceHref)
        ? h("a", { href: view.training.sourceHref, target: "_blank", rel: "noopener noreferrer" }, view.training.source)
        : view.training.source),
    ),
    spendPane([[view.spend.monthLabel, view.spend.month], ["Reserved now", view.spend.reserved]], null),
    h(
      "section",
      { class: "models glass-pane", "aria-labelledby": "models-title" },
      h("h2", { id: "models-title" }, "Models"),
      view.categories.map((category) => {
        const chevron = svg("chevron");
        chevron.classList.add("chev");
        return h(
          "details",
          { class: "model-category", "data-category": category.id, open: category.id === openCategory },
          h(
            "summary",
            null,
            chevron,
            h("h3", { id: `models-${category.id}-title` }, category.label),
            h("span", { class: "model-count" }, category.models.length === 1 ? "1 model" : `${category.models.length} models`),
          ),
          h("div", { class: "scrolltable" }, modelTable(category.id === "language", category.models, `models-${category.id}-title`)),
        );
      }),
      sourcesBox(view.sources, view.sourceLinks),
    ),
  );
}

/**
 * The key's row: its stamp and line, where to get one when none is saved, the field that saves it, and Test key and
 * Remove key once one is saved. The lit action is Save key until a key works; then it is Test key, when the provider can
 * be tested.
 */
function keySection(view: StudioProviderPageView, session: SessionView, reload: ReloadProvider, notice: KeyNotice): HTMLElement {
  const key = view.key;
  const id = `key-${view.id}`;
  const fix = key.stamp === "Not saved" || key.stamp === "Not working";
  const saved = key.stamp !== "Not saved";
  const status = h("p", { class: "status-line", role: "status", id: `${id}-status` }, notice === "saved" ? key.savedNotice : notice === "removed" ? key.removedNotice : null);
  const input = h("input", { id: `${id}-input`, name: "key", type: "password", autocomplete: "off", autocapitalize: "off", spellcheck: "false", "aria-describedby": `${id}-status ${id}-hint` });
  const save = h("button", { type: "submit", class: fix ? "lit" : undefined, "data-primary": fix }, "Save key");
  const form = h(
    "form",
    { class: "key-form", novalidate: true, "data-action": "save-key", "data-provider": view.id },
    h("div", null, h("label", { for: `${id}-input` }, key.label), input),
    save,
  );
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void saveKey(view.id, input, status, session, reload);
  });
  const test = saved && key.testable ? testButton(view.id, !fix, status, session, reload) : null;
  const remove = saved ? h("button", { type: "button", "data-action": "remove-key", "data-provider": view.id, "aria-describedby": `${id}-status` }, "Remove key") : null;
  remove?.addEventListener("click", () => void removeKey(view.id, status, session, reload));
  const signUp = view.signUp;
  return h(
    "section",
    { class: "key-group glass-pane", "aria-labelledby": "key-title" },
    h("div", { class: "key-group-head" }, h("h2", { id: "key-title" }, "Your key")),
    h(
      "div",
      { class: "key-row", "data-provider": view.id },
      h(
        "div",
        { class: "key-about" },
        h("p", { class: "key-state" }, key.stampStatus === null || key.stamp === null ? null : statusStamp(key.stampStatus, key.stamp)),
        h("p", { class: "key-line meta" }, key.line),
        signUp === null ? null : h(
          "div",
          { class: "key-signup" },
          h("p", { class: "sign-up" }, h("span", null, signUp.question), h("a", { class: "button quiet", href: signUp.href, target: "_blank", rel: "noopener", "data-action": "sign-up" }, signUp.text)),
          signUp.referral && signUp.disclosure !== null ? h("p", { class: "disclosure" }, signUp.disclosure) : null,
          signUp.attribution === null ? null : h("p", { class: "attribution meta" }, signUp.attribution),
        ),
      ),
      h(
        "div",
        { class: "key-act" },
        form,
        test === null && remove === null ? null : h("div", { class: "key-actions" }, test, remove),
        key.testNotice === null ? null : h("p", { class: "hint test-notice" }, key.testNotice),
        h("p", { class: "hint", id: `${id}-hint` }, "Saving or removing asks for your passkey. A saved key is sealed and never shown again."),
      ),
      status,
    ),
  );
}

/** Test key, lit unless Save key is the action that fixes the key. Testing asks for no passkey. */
function testButton(provider: string, lit: boolean, status: HTMLElement, session: SessionView, reload: ReloadProvider): HTMLButtonElement {
  const button = h("button", { type: "button", class: lit ? "lit" : undefined, "data-primary": lit, "data-action": "test-key", "data-provider": provider, "aria-describedby": `key-${provider}-status` }, "Test key");
  button.addEventListener("click", () => void testKey(provider, button, status, session, reload));
  return button;
}

/** A provider's models in one category. Language models add their request formats, context and longest answer. */
function modelTable(language: boolean, rows: readonly StudioModelRow[], labelledBy: string): HTMLElement {
  const columns = ["Model", "What it can do", ...(language ? ["Request formats", "Context", "Longest answer"] : []), "Listed price", "Commercial work", "The studio"];
  return h(
    "table",
    { class: language ? "ledger model-table language-table" : "ledger model-table", "aria-labelledby": labelledBy },
    h("thead", null, h("tr", null, columns.map((column) => h("th", { scope: "col" }, column)))),
    h("tbody", null, rows.map((row) => {
      const can = row.facts.filter((fact) => fact.value === "Yes").map((fact) => fact.phrase);
      return h(
        "tr",
        { "data-model": row.model },
        h("th", { scope: "row" }, h("a", { href: row.path }, row.name), row.alsoOfferedByLine === null ? null : h("span", { class: "row-note" }, row.alsoOfferedByLine)),
        h("td", { "data-label": "What it can do" }, can.length === 0 ? "Not confirmed" : h("ul", { class: "can-do" }, can.map((phrase) => h("li", null, phrase)))),
        row.language === null ? null : [
          h("td", { "data-label": "Request formats" }, row.language.formats),
          h("td", { "data-label": "Context" }, row.language.context),
          h("td", { "data-label": "Longest answer" }, row.language.longestAnswer),
        ],
        h("td", { "data-label": "Listed price" }, row.listed),
        h("td", { "data-label": "Commercial work" }, row.commercial),
        h("td", { "data-label": "The studio" }, row.standing[0]?.line ?? row.status),
      );
    })),
  );
}

async function saveKey(provider: string, input: HTMLInputElement, status: HTMLElement, session: SessionView, reload: ReloadProvider): Promise<void> {
  const key = input.value.trim();
  if (key === "") {
    status.textContent = "Paste a key to save it.";
    return;
  }
  status.textContent = "Waiting for your passkey.";
  try {
    const keyDigest = await sha256Hex(key);
    const step = await api.keySaveOptions(session.csrfToken, provider, keyDigest);
    const response = await signWithPasskey(step.webAuthnChallenge);
    await api.keySave(session.csrfToken, provider, key, step.stepId, response);
    await reload("saved");
  } catch (error) {
    status.textContent = passkeyRefusal(error);
  } finally {
    input.value = "";
  }
}

async function removeKey(provider: string, status: HTMLElement, session: SessionView, reload: ReloadProvider): Promise<void> {
  status.textContent = "Waiting for your passkey.";
  try {
    const step = await api.keyRemoveOptions(session.csrfToken, provider);
    const response = await signWithPasskey(step.webAuthnChallenge);
    await api.keyRemove(session.csrfToken, provider, step.stepId, response);
    await reload("removed");
  } catch (error) {
    status.textContent = passkeyRefusal(error);
  }
}

/** Test key asks for no passkey. The page is read again after it, so the key's line is the server's new one. */
async function testKey(provider: string, button: HTMLButtonElement, status: HTMLElement, session: SessionView, reload: ReloadProvider): Promise<void> {
  status.textContent = "";
  button.disabled = true;
  try {
    await providersApi.keyTest(session.csrfToken, provider);
    await reload(null);
  } catch (error) {
    status.textContent = keyTestRefusal(error);
  } finally {
    button.disabled = false;
  }
}

/** The lowercase hex sha256 of the key's UTF-8 bytes. The server binds the save step to this digest (L81). */
async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
