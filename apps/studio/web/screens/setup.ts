import type { StudioProviderPageView } from "../../../../packages/pipeline/src/hosted/studio/provider-pages.ts";
import type { StudioCapabilityState } from "../../../../packages/pipeline/src/hosted/studio/provider-coverage.ts";
import type { StudioSetupView } from "../../../../packages/pipeline/src/hosted/studio/provider-setup.ts";
import type { StudioUse } from "../../../../packages/pipeline/src/hosted/studio/provider-use.ts";
import { api, type SessionView } from "../api.ts";
import { type Child, h, replaceChildren } from "../dom.ts";
import { externalGlyph, kindGlyph, stateMark } from "../icons.ts";
import { providersApi } from "../providers-api.ts";
import { keyTestRefusal, passkeyRefusal } from "../refusals.ts";
import { signWithPasskey } from "../webauthn.ts";
import { coverageList, keyStamp, useSwitch } from "./capabilities.ts";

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
 * and brought back. The page is read for the use Providers was read for, and reads setup again for that use after each
 * act, so the steps are the server's; its use switch reads it again for the other. It loads with its lazy chunk. Every
 * sentence is the server's; the client holds the head's words, the headings and the buttons' words.
 */
export function setupScreen(first: StudioSetupView, session: SessionView, use: StudioUse, onUse: (use: StudioUse) => void): HTMLElement {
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
        // The title and what the studio can make share a column beside the switch that changes it, as on Providers.
        h(
          "div",
          { class: "cap-title-row" },
          h("div", { class: "cap-heading" }, h("h1", { tabindex: "-1" }, "Set up your studio"), h("p", { class: "cov-headline" }, view.coverage.headline), h("p", { class: "meta" }, view.headline)),
          useSwitch("setup-use", use, onUse),
        ),
      ),
      keysPane(),
      h(
        "section",
        { class: "setup-coverage glass-pane", "aria-labelledby": "cov-title" },
        h("h2", { id: "cov-title" }, "What this studio can make"),
        // What it can make comes first, then what setup can add, then what it cannot make yet: each reason once.
        coverageList([...view.coverage.kinds.filter((kind) => kind.ready), ...view.coverage.kinds.filter((kind) => !kind.ready && kind.fixable), ...view.coverage.kinds.filter((kind) => !kind.ready && !kind.fixable)]),
      ),
      skippedPane(),
      // The steps are a suggestion, apart from the keys above: their own visible heading.
      h("h2", { id: "steps-title", class: "steps-title" }, "Suggested steps"),
      current < steps.length ? null : statusLine(),
      h(
        "ol",
        { class: "setup-steps", "aria-labelledby": "steps-title" },
        steps.map((step, index) => (saved !== null && index === 0 ? savedStep(saved, total, index === current) : providerStep(step, index, total, index === current))),
        limitsStep(steps.length, total, current === steps.length),
        doneStep(total, current === total - 1),
      ),
    );
    if (focus !== null) root.querySelector<HTMLElement>(focus === "current" ? '[aria-current="step"] h2' : focus)?.focus();
  };

  /**
   * Every provider that takes a key, in the matrix's order: its name, linked to its page where the key is saved, and the
   * key's stamp. It sits above the steps and outside them, so a provider no step recommends (held, skipped, or beaten on
   * price) is one tap away and the step count is unchanged. An API that predates the list sends none, and none hides it.
   */
  function keysPane(): HTMLElement | null {
    const rows = view.keyProviders ?? [];
    if (rows.length === 0) return null;
    return h(
      "section",
      { class: "setup-keys glass-pane", "aria-labelledby": "keys-title" },
      h("h2", { id: "keys-title" }, "Your keys"),
      // The whole patch is the link: the name, then the key's stamp.
      h("ul", { class: "key-list" }, rows.map((row) => h("li", { "data-key-provider": row.provider }, h("a", { href: row.path }, h("span", { class: "key-name" }, row.name), keyStamp(row))))),
    );
  }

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
      // Each chip says its state to a screen reader in the server's words for that kind.
      addsRow(step, (cover) => ({ state: cover.state, said: cover.text })),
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
    skip.addEventListener("click", () => void act(() => providersApi.setupSkip(session.csrfToken, step.provider, true, use)));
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
      // What skipping does is the Skip button's description, heard with it rather than read as another line.
      h("p", { class: "visually-hidden skip-line", id: `step-skip-${step.provider}` }, step.skipLine),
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
      // Marked as the studio now reads each kind, with the server's reason for that reading as the words a reader hears.
      addsRow(step, (cover) => {
        const kind = kinds.get(cover.id);
        return kind === undefined ? { state: cover.state, said: cover.text } : { state: kind.ready || kind.state === "ready" ? "ready" : kind.state, said: kind.reason };
      }),
      h("p", { class: "key-state" }, done.key.stampStatus === null || done.key.stamp === null ? null : h("span", { class: "stamp", "data-status": done.key.stampStatus }, done.key.stamp)),
      h("p", { class: "meta" }, done.key.line),
      isCurrent ? [...keyForm(step, false), statusLine(), h("div", { class: "step-actions" }, test, next)] : null,
    );
  }

  /**
   * Spending limits: the server's line, then each making cap that still keeps work from starting, by the job it caps, and
   * the server's link to set them. With none missing, the link opens Spending limits.
   */
  function limitsStep(index: number, total: number, isCurrent: boolean): HTMLElement {
    const limits = view.limits;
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
      limits === null ? null : h("ul", { class: "cap-classes" }, limits.classes.map((item) => h("li", { "data-class": item.operationClass }, item.label))),
      isCurrent
        ? h("div", { class: "step-actions" }, limits === null ? h("a", { class: "button", href: "/account/limits" }, "Open Spending limits") : h("a", { class: "button lit", href: limits.path }, limits.text), next)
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
        ? [h("p", null, view.coverage.headline), h("p", { class: "cap-actions" }, h("a", { class: "button lit", href: "/studio" }, "Go to your productions"), h("a", { class: "button quiet", href: use === "commercial" ? "/account/providers" : `/account/providers?${new URLSearchParams({ use })}` }, "See every provider"))]
        : null,
    );
  }

  /**
   * The providers the owner skipped, with Bring them back, and each kind of work no step can add while they stay skipped,
   * with the server's reason, so the steps below are not read as covering it.
   */
  function skippedPane(): HTMLElement | null {
    if (view.skippedLine === null && view.uncovered.length === 0) return null;
    const kinds = new Map(view.coverage.kinds.map((kind) => [kind.id, kind]));
    const uncovered = view.uncovered.flatMap((item) => {
      const kind = kinds.get(item.id);
      return kind === undefined ? [] : [{ ...kind, reason: item.reason, path: null, linkText: null }];
    });
    return h(
      "div",
      { class: "glass-pane skipped" },
      view.skippedLine === null ? null : h("p", { class: "skipped-line" }, h("span", null, view.skippedLine), bringBack()),
      uncovered.length === 0 ? null : coverageList(uncovered),
    );
  }

  /** Bring them back: every skipped provider is included again, and setup is read again with them. */
  function bringBack(): HTMLButtonElement {
    const button = h("button", { type: "button", class: "quiet", "data-action": "resume" }, "Bring them back");
    button.addEventListener("click", () => void act(async () => {
      let next = view;
      for (const skipped of view.skipped) next = await providersApi.setupSkip(session.csrfToken, skipped.provider, false, use);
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
      const [next, page] = await Promise.all([providersApi.setup(use), providersApi.provider(step.provider)]);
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
      const [next, page] = await Promise.all([providersApi.setup(use), providersApi.provider(step.provider)]);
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

/**
 * What a step adds: the word, then a chip for each kind of work with its mark, its name and, for a screen reader, the
 * server's words for the mark when the view gives them, as the matrix pairs each mark with its words. The chips are the
 * list a reader hears, so the server's sentence naming the same kinds is not read a second time.
 */
function addsRow(step: SetupStep, chipOf: (cover: SetupStep["covers"][number]) => { readonly state: StudioCapabilityState; readonly said: string | null }): HTMLElement {
  const label = `adds-${step.provider}`;
  return h(
    "div",
    { class: "adds" },
    h("p", { id: label }, h("strong", null, "Adds:")),
    h("ul", { class: "add-chips", "aria-labelledby": label }, step.covers.map((cover) => {
      const { state, said } = chipOf(cover);
      return h(
        "li",
        { class: `s-${state}`, "data-kind": cover.id, "data-state": state, title: cover.reference },
        stateMark(state),
        kindGlyph(cover.id),
        cover.label,
        said === null ? null : h("span", { class: "visually-hidden" }, `: ${said}`),
      );
    })),
  );
}

/** The lowercase hex sha256 of the key's UTF-8 bytes. The server binds the save step to this digest (L81). */
async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
