import type { StudioSpendView } from "../api.ts";
import { h, replaceChildren } from "../dom.ts";
import { spendBlock } from "./studio.ts";

/**
 * The page the person is on, for `aria-current`. The studio's own link is current on Productions only; Providers is
 * current on the providers list, a provider's page and a model's page.
 */
export type ChromePlace = "studio" | "passkey" | "providers" | "prices" | "setup" | "limits" | "agents" | "checks" | "tools" | null;

export interface ChromeOptions {
  /** The email of the signed-in person, or null when signed out. */
  readonly email: string | null;
  /** Whether the person is a confirmer: only then does the bar carry Checks, after Connected agents (L-G 11.2). */
  readonly canCheck: boolean;
  /** The signed-in person's standing: an invited member's bar carries Passkey and Sign out and no owner's link. */
  readonly standing: "owner" | "member" | null;
  /** The page the person is on: its link alone carries `aria-current`. */
  readonly place: ChromePlace;
  /**
   * The production the page is in: its title, its scope words and its spend, which only the owner's frame carries (null
   * on a member's). Inside one the bar carries the Phases toggle.
   */
  readonly production?: { readonly title: string; readonly scope: string; readonly spend: StudioSpendView | null };
  /** Whether the bar carries About. Sign-in carries it on the door's corner instead. */
  readonly about: boolean;
  readonly onSignOut: () => void;
  readonly onAbout: () => void;
  /** Called with the Phases toggle, which opens and closes the rail at narrow widths. */
  readonly onPhases: (toggle: HTMLButtonElement) => void;
}

/**
 * The top bar: the wordmark, the place in the studio (a production's title), inside a production its scope words and
 * spend and the Phases toggle, then the person's email, the account links, Sign out and About. A member reaches only
 * what is shared with them, so the bar shows them Passkey and Sign out and nothing that is the owner's.
 */
export function renderChrome(topbar: Element, options: ChromeOptions): void {
  const current = (on: boolean) => (on ? "page" : undefined);
  const signedIn = options.email !== null;
  const wordmark = h("a", { class: "wordmark", href: signedIn ? "/studio" : "/signin" }, h("img", { src: "/assets/wordmark.svg", alt: "Baklot", width: 97, height: 24 }));
  const place = signedIn
    ? h(
      "nav",
      { class: "rail-links place", "aria-label": "Studio" },
      h("a", { href: "/studio", "aria-current": current(options.place === "studio") }, "Studio"),
      options.production === undefined
        ? null
        : [h("span", { class: "sep", "aria-hidden": "true" }, "/"), h("span", { class: "rail-text ptitle" }, options.production.title)],
    )
    : null;
  // A production's facts stay in view on every page of it: its scope words over what it has spent against its limit.
  const facts = options.production === undefined
    ? null
    : h("div", { class: "facts" }, h("span", { class: "scope" }, options.production.scope), options.production.spend === null ? null : spendBlock(options.production.spend));
  const phases = options.production === undefined
    ? null
    : h("button", { type: "button", class: "quiet phase-toggle", "data-focus-key": "phases-toggle", "aria-expanded": "false", "aria-controls": "rail" }, "Phases");
  const about = options.about ? h("button", { type: "button", class: "quiet", "data-focus-key": "about" }, "About") : null;
  const signOut = signedIn ? h("button", { type: "button", class: "quiet", "data-action": "sign-out", "data-focus-key": "sign-out" }, "Sign out") : null;
  const who = h(
    "div",
    { class: "who" },
    signedIn ? h("span", { class: "email" }, options.email) : null,
    signedIn
      ? h(
        "nav",
        { class: "rail-links", "aria-label": "Account" },
        h("a", { href: "/account/passkey", "aria-current": current(options.place === "passkey") }, "Passkey"),
        options.standing === "member" ? null : [
          h("a", { href: "/account/providers", "aria-current": current(options.place === "providers") }, "Providers"),
          h("a", { href: "/account/prices", "aria-current": current(options.place === "prices") }, "Prices"),
          h("a", { href: "/tools", "aria-current": current(options.place === "tools") }, "Tools"),
          h("a", { href: "/account/agents", "aria-current": current(options.place === "agents") }, "Connected agents"),
          options.canCheck ? h("a", { href: "/account/checks", "aria-current": current(options.place === "checks") }, "Checks") : null,
          h("a", { href: "/account/setup", "aria-current": current(options.place === "setup") }, "Set up"),
          h("a", { href: "/account/limits", "aria-current": current(options.place === "limits") }, "Spending limits"),
        ],
      )
      : null,
    signOut,
    about,
  );
  replaceChildren(topbar, wordmark, place, facts, phases, who);
  signOut?.addEventListener("click", () => options.onSignOut());
  about?.addEventListener("click", () => options.onAbout());
  if (phases !== null) options.onPhases(phases);
}
