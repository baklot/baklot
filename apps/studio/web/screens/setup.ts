import type { StudioProviderPageView } from "../../../../packages/pipeline/src/hosted/studio/provider-pages.ts";
import type { StudioSetupView } from "../../../../packages/pipeline/src/hosted/studio/provider-setup.ts";
import { api, type SessionView } from "../api.ts";
import { type Child, h, replaceChildren } from "../dom.ts";
import { externalGlyph, kindGlyph, stateMark } from "../icons.ts";
import { providersApi } from "../providers-api.ts";
import { keyTestRefusal, passkeyRefusal } from "../refusals.ts";
import { signWithPasskey } from "../webauthn.ts";
import { coverageMark } from "./capabilities.ts";

type SetupStep = StudioSetupView["steps"][number];

/** A key saved in setup: the step it was saved in, as the server last listed it, and the key as its provider's page reads it now. */
interface SavedKey {
  readonly step: SetupStep;
  readonly key: StudioProviderPageView["key"];
}

/**
 * Set up your studio (provider capabilities section 5): what the studio can make, then the fewest providers that add what
 * it cannot, the one that adds most first, then Spending limits, then Done. A step saves its provider's key with the
 * passkey, as the provider's own page does; a key just saved stays in its step so it can be tested; any step can be skipped
 * and brought back. The page reads setup again after each act, so the steps are the server's. It loads with its lazy chunk.
 * Every sentence is the server's; the client holds the head's words, the headings and the buttons' words.
 */
export function setupScreen(first: StudioSetupView, session: SessionView): HTMLElement {
  const root = h("div", { class: "account stack setup" });
  let view = first;
  let saved: SavedKey | null = null;
  let current = 0;
  let status = "";

  /**
   * Draws the page as it stands and puts the keyboard where the last act left it: a selector, or "current" for the open
   * step's heading. The status line sits in the open provider step, or under the head when the open step is not one.
   */
  const draw = (focus: string | null): void => {
    const steps = saved === null ? view.steps : [saved.step, ...view.steps.filter((step) => step.provider !== saved!.step.provider)];
    const total = steps.length + 2;
    current = Math.min(current, total - 1);
    replaceChildren(
      root,
      h(
        "header",
        { class: "screen-head glass-rail stacked" },
        h("h1", { tabindex: "-1" }, "Set up your studio"),
        h("p", { class: "lead" }, "The fewest providers that add what this studio cannot make yet, the one that adds most first. Skip any step and come back to it."),
        h("p", { class: "cov-headline" }, view.coverage.headline),
        h("p", { class: "meta" }, view.headline),
      ),
      h(
        "section",
        { class: "setup-coverage glass-pane", "aria-labelledby": "cov-title" },
        h("h2", { id: "cov-title" }, "What this studio can make"),
        h("ul", { class: "coverage" }, view.coverage.kinds.map((kind) => h(
          "li",
          { class: "cov", "data-kind": kind.id },
          coverageMark(kind),
          h("span", { class: "cov-cap" }, kindGlyph(kind.id), kind.label),
          h("span", { class: "cov-word" }, kind.reason),
        ))),
      ),
      view.skippedLine === null ? null : h("p", { class: "glass-pane skipped-line" }, h("span", null, view.skippedLine), bringBack()),
      current < steps.length ? null : statusLine(),
      h(
        "ol",
        { class: "setup-steps" },
        steps.map((step, index) => (saved !== null && index === 0 ? savedStep(saved, total, index === current) : providerStep(step, index, total, index === current))),
        limitsStep(steps.length, total, current === steps.length),
        doneStep(total, current === total - 1),
      ),
    );
    if (focus !== null) root.querySelector<HTMLElement>(focus === "current" ? '[aria-current="step"] h2' : focus)?.focus();
  };

  const statusLine = () => h("p", { class: "status-line", role: "status", id: "setup-status" }, status);
  const open = (index: number) => {
    const button = h("button", { type: "button", class: "quiet", "data-action": "open-step" }, "Do this step now");
    button.addEventListener("click", () => {
      current = index;
      status = "";
      draw(`#step-${index}-title`);
    });
    return button;
  };
  const head = (index: number, total: number, title: string | HTMLElement) => [
    h("p", { class: "step-count meta" }, `Step ${index + 1} of ${total}`),
    h("h2", { id: `step-${index}-title`, tabindex: "-1" }, title),
  ];

  /** A provider's step: what it adds, and, while it is the open step, where to get a key, the field that saves it and Skip for now. */
  function providerStep(step: SetupStep, index: number, total: number, isCurrent: boolean): HTMLElement {
    return h(
      "li",
      { class: `setup-step glass-pane${isCurrent ? " is-current" : ""}`, "aria-current": isCurrent ? "step" : undefined, "data-provider": step.provider },
      head(index, total, step.name),
      h("p", null, h("strong", null, "Adds: "), step.adds),
      h("ul", { class: "add-chips" }, step.covers.map((cover) => h("li", { class: `s-${cover.state}`, "data-kind": cover.id, title: cover.reference }, stateMark(cover.state), kindGlyph(cover.id), cover.label))),
      isCurrent ? currentProviderStep(step) : open(index),
    );
  }

  /** The field that saves the provider's key with the passkey and the server's word on what saving asks; lit until a key is saved. */
  function keyForm(step: SetupStep, lit: boolean): [HTMLFormElement, HTMLElement] {
    const id = `setup-key-${step.provider}`;
    const input = h("input", { id, name: "key", type: "password", autocomplete: "off", autocapitalize: "off", spellcheck: "false", "aria-describedby": `setup-status ${id}-hint` });
    const form = h(
      "form",
      { class: "key-form", novalidate: true, "data-action": "save-key", "data-provider": step.provider },
      h("div", null, h("label", { for: id }, step.saveKey.label), input),
      h("button", { type: "submit", class: lit ? "lit" : undefined, "data-primary": lit ? true : undefined }, "Save key"),
    );
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void saveKey(step, input);
    });
    return [form, h("p", { class: "hint", id: `${id}-hint` }, step.saveKey.notice)];
  }

  function currentProviderStep(step: SetupStep): Child[] {
    const [form, hint] = keyForm(step, true);
    const skip = h("button", { type: "button", "data-action": "skip", "data-provider": step.provider, "aria-describedby": `step-skip-${step.provider}` }, "Skip for now");
    skip.addEventListener("click", () => void act(() => providersApi.setupSkip(session.csrfToken, step.provider, true)));
    const signUp = step.signUp;
    // The keys page sits on the sign-up line, as the provider's two ways in: an account to make, and the page its keys are on.
    const keys = step.keysPage === null ? null : h("a", { class: "keys-link", href: step.keysPage.href, target: "_blank", rel: "noopener" }, step.keysPage.text);
    return [
      signUp === null
        ? h("p", { class: "sign-up" }, h("span", { class: "meta" }, step.signUpNotice), keys)
        : h("p", { class: "sign-up" }, h("span", null, signUp.question), h("a", { class: "button quiet", href: signUp.href, target: "_blank", rel: "noopener", "data-action": "sign-up" }, signUp.text, externalGlyph()), keys),
      signUp?.disclosure == null ? null : h("p", { class: "disclosure" }, signUp.disclosure),
      signUp?.attribution == null ? null : h("p", { class: "attribution meta" }, signUp.attribution),
      step.keysPage === null ? h("p", { class: "meta" }, step.keysNotice) : null,
      h("p", { class: "hint" }, step.testNotice),
      form,
      hint,
      statusLine(),
      h("div", { class: "step-actions" }, skip),
      h("p", { class: "meta skip-line", id: `step-skip-${step.provider}` }, step.skipLine),
    ];
  }

  /**
   * The step a key was just saved in: each kind it adds marked as the studio now reads it (a tick once the key makes it
   * possible, though a cap may still be missing), the key as its page reads it now, the field to replace the key, Test key
   * where the provider has a free test, and Next.
   */
  function savedStep(done: SavedKey, total: number, isCurrent: boolean): HTMLElement {
    const step = done.step;
    const kinds = new Map(view.coverage.kinds.map((kind) => [kind.id, kind]));
    const next = h("button", { type: "button", class: done.key.testable && done.key.stampStatus !== "passed" ? undefined : "lit", "data-action": "next" }, "Next");
    next.addEventListener("click", () => {
      saved = null;
      current = 0;
      status = "";
      draw("#step-0-title");
    });
    const test = done.key.testable ? h("button", { type: "button", class: done.key.stampStatus === "passed" ? undefined : "lit", "data-action": "test-key", "data-provider": step.provider }, "Test key") : null;
    test?.addEventListener("click", () => void testKey(step, test));
    return h(
      "li",
      { class: `setup-step glass-pane is-done${isCurrent ? " is-current" : ""}`, "aria-current": isCurrent ? "step" : undefined, "data-provider": step.provider },
      head(0, total, step.name),
      h("p", null, h("strong", null, "Adds: "), step.adds),
      h("ul", { class: "add-chips" }, step.covers.map((cover) => {
        const state = kinds.get(cover.id)?.state ?? cover.state;
        return h("li", { class: `s-${state}`, "data-kind": cover.id, title: cover.reference }, stateMark(state), kindGlyph(cover.id), cover.label);
      })),
      h("p", { class: "key-state" }, done.key.stampStatus === null || done.key.stamp === null ? null : h("span", { class: "stamp", "data-status": done.key.stampStatus }, done.key.stamp)),
      h("p", { class: "meta" }, done.key.line),
      isCurrent ? [...keyForm(step, false), statusLine(), h("div", { class: "step-actions" }, test, next)] : null,
    );
  }

  function limitsStep(index: number, total: number, isCurrent: boolean): HTMLElement {
    const next = h("button", { type: "button", class: "lit", "data-action": "next" }, "Next");
    next.addEventListener("click", () => {
      current = index + 1;
      draw("#done-title");
    });
    return h(
      "li",
      { class: `setup-step glass-pane${isCurrent ? " is-current" : ""}`, "aria-current": isCurrent ? "step" : undefined, "data-step": "limits" },
      head(index, total, "Spending limits"),
      h("p", null, view.limitsLine),
      isCurrent
        ? h("div", { class: "step-actions" }, h("a", { class: view.limits === null ? "button" : "button lit", href: "/account/limits" }, "Open Spending limits"), next)
        : open(index),
    );
  }

  function doneStep(total: number, isCurrent: boolean): HTMLElement {
    return h(
      "li",
      { class: `setup-step glass-pane${isCurrent ? " is-current" : ""}`, "aria-current": isCurrent ? "step" : undefined, "data-step": "done" },
      h("p", { class: "step-count meta" }, `Step ${total} of ${total}`),
      h("h2", { id: "done-title", tabindex: "-1" }, "Done"),
      isCurrent
        ? [h("p", null, view.coverage.headline), h("p", { class: "cap-actions" }, h("a", { class: "button lit", href: "/studio" }, "Go to your productions"), h("a", { class: "button quiet", href: "/account/providers" }, "See every provider"))]
        : null,
    );
  }

  /** Bring them back: every skipped provider is included again, and setup is read again with them. */
  function bringBack(): HTMLButtonElement {
    const button = h("button", { type: "button", class: "quiet", "data-action": "resume" }, "Bring them back");
    button.addEventListener("click", () => void act(async () => {
      let next = view;
      for (const skipped of view.skipped) next = await providersApi.setupSkip(session.csrfToken, skipped.provider, false);
      return next;
    }));
    return button;
  }

  /** Runs a skip or a resume and draws the setup it answers with, the open step's heading taking the keyboard, or says why it was refused. */
  async function act(run: () => Promise<StudioSetupView>): Promise<void> {
    try {
      view = await run();
      status = "";
      draw("current");
    } catch (error) {
      status = passkeyRefusal(error);
      draw("#setup-status");
    }
  }

  /** Saves the key with the passkey, as the provider's page does, then reads setup and the provider's key again. */
  async function saveKey(step: SetupStep, input: HTMLInputElement): Promise<void> {
    const key = input.value.trim();
    const say = (line: string) => {
      const target = root.querySelector("#setup-status");
      if (target !== null) target.textContent = line;
    };
    if (key === "") return say("Paste a key to save it.");
    say("Waiting for your passkey.");
    try {
      const keyDigest = await sha256Hex(key);
      const prepared = await api.keySaveOptions(session.csrfToken, step.provider, keyDigest);
      const response = await signWithPasskey(prepared.webAuthnChallenge);
      await api.keySave(session.csrfToken, step.provider, key, prepared.stepId, response);
      const [next, page] = await Promise.all([providersApi.setup(), providersApi.provider(step.provider)]);
      view = next;
      saved = { step, key: page.key };
      current = 0;
      status = page.key.savedNotice ?? "";
      draw("#step-0-title");
    } catch (error) {
      say(passkeyRefusal(error));
    } finally {
      input.value = "";
    }
  }

  /** Test key asks for no passkey. Setup and the key are read again after it, so the key's line is the server's new one. */
  async function testKey(step: SetupStep, button: HTMLButtonElement): Promise<void> {
    button.disabled = true;
    try {
      await providersApi.keyTest(session.csrfToken, step.provider);
      const [next, page] = await Promise.all([providersApi.setup(), providersApi.provider(step.provider)]);
      view = next;
      saved = { step, key: page.key };
      status = "";
      draw("#step-0-title");
    } catch (error) {
      status = keyTestRefusal(error);
      draw("#setup-status");
    }
  }

  draw(null);
  return root;
}

/** The lowercase hex sha256 of the key's UTF-8 bytes. The server binds the save step to this digest (L81). */
async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
