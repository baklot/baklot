import { h, replaceChildren } from "../dom.ts";

export interface ChromeOptions {
  /** Whether the person is signed in. The sign-out control shows only then. */
  readonly signedIn: boolean;
  /** The production the page is in: its title, its id and its tab. */
  readonly production?: { readonly id: string; readonly title: string; readonly tab: "pages" | "greenlight" };
  /** Current studio section, for aria-current. */
  readonly section: "studio" | "account" | null;
  /** Called when the person chooses Sign out. */
  readonly onSignOut: () => void;
}

/** Draws the topbar: the wordmark, the place in the studio, the production's tabs, and the account controls. */
export function renderChrome(topbar: Element, options: ChromeOptions): void {
  const current = (on: boolean) => (on ? "page" : undefined);
  const place = h(
    "nav",
    { class: "place", "aria-label": "Studio" },
    h("a", { href: "/studio", "aria-current": current(options.section === "studio") }, "Studio"),
    options.production === undefined ? null : h("span", { class: "sep", "aria-hidden": "true" }, "/"),
    options.production === undefined ? null : h("span", { class: "ptitle" }, options.production.title),
  );
  const tabs = options.production === undefined
    ? null
    : h(
      "nav",
      { class: "tabs", "aria-label": "Production" },
      h("a", { href: `/studio/${encodeURIComponent(options.production.id)}/pages`, "aria-current": current(options.production.tab === "pages") }, "Pages"),
      h("a", { href: `/studio/${encodeURIComponent(options.production.id)}/greenlight`, "aria-current": current(options.production.tab === "greenlight") }, "Greenlight"),
    );
  const account = options.signedIn
    ? h(
      "div",
      { class: "who" },
      h("a", { class: "quiet", href: "/account/passkey", "aria-current": current(options.section === "account") }, "Passkey"),
      h("button", { type: "button", class: "quiet", "data-action": "sign-out" }, "Sign out"),
    )
    : h("div", { class: "who" });
  replaceChildren(topbar, h("a", { class: "wordmark", href: options.signedIn ? "/studio" : "/signin" }, "Baklot"), place, tabs, account);
  topbar.querySelector("[data-action='sign-out']")?.addEventListener("click", () => options.onSignOut());
}
