/**
 * A page drawn again in place (a live refresh, a reload after a call) replaces every node under its region, and keyboard focus goes
 * with the node it was on. `keepPlace` runs the draw and puts focus back, under one rule: focus returns only to a control that is
 * provably the same one, and a control that acts on something is the same only while it acts on the same thing.
 *
 * - A button or form control is the same only by an explicit `data-focus-key`. The key names what the control acts on, not only where it
 *   sits: a control that submits a candidate or a view digest carries it in the key, and a per-record control carries the record id. When
 *   what it acts on changes the key changes, so focus never rests on a control that now acts on something the person has not seen.
 *   A control without a key is not carried: focus goes to the region.
 * - A link is the same by its destination (`href`), whatever words it carries. Nothing else about a link is matched.
 * - A key or a destination that is not unique before or after the draw is not guessed at either.
 *
 * What cannot be carried goes to the region that held the control, then the page heading. Position is never a match.
 *
 * What happened is written on the region, where the proof reads it: `data-focus-carry` is the outcome of the last draw, and
 * `data-focus-missed` is `count:outcome` of the draws whose outcome is not one a draw may have (see `carried`).
 */

const FOCUSABLE = "a[href], button, input:not([type=hidden]), select, textarea, summary, [tabindex]";
// Skip <details>: giving it tabindex="-1" for fallback focus takes its summary and links out of Chromium's Tab order.
const LANDMARK: Readonly<Record<string, true>> = { SECTION: true, ASIDE: true, NAV: true, HEADER: true, FORM: true, FIELDSET: true };

/** Where focus went after a draw. `same`: the same control. `region` and `heading`: the control was not carried, and `why` says why. */
export type CarryOutcome =
  | "none"
  | "same"
  | "region:gone" | "heading:gone"
  | "region:unmatched" | "heading:unmatched"
  | "region:unknown" | "heading:unknown"
  | "region:unusable" | "heading:unusable"
  | "lost";

/**
 * Outcomes a draw may have: nothing to carry, the same control, a control that is provably no longer there, or a control the page never
 * made carriable (no key, or a shared destination), which focus leaves for its region on purpose. A duplicated key, an unusable control
 * and a focus that ended on the body are not outcomes a draw may have.
 */
export function carried(outcome: CarryOutcome): boolean {
  return outcome === "none" || outcome === "same" || outcome === "region:gone" || outcome === "heading:gone" || outcome === "region:unmatched" || outcome === "heading:unmatched";
}

/** How the focused control is told from the others on the page. */
type Identity =
  | { readonly kind: "key"; readonly key: string; readonly tag: string }
  | { readonly kind: "link"; readonly href: string }
  | { readonly kind: "unmatched" }
  | { readonly kind: "unknown" };

/** One ancestor of the focused control, kept for when the control itself is not there. */
interface Ancestor {
  readonly tag: string;
  readonly name: string;
}

/** What a draw hands over to the page that replaces the one it drew. */
interface Held {
  readonly identity: Identity;
  readonly ancestors: readonly Ancestor[];
}

function textOf(element: Element): string {
  return (element.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
}

/** What a person would call the element: its label, the heading it is labelled by, its own words. */
function nameOf(element: Element): string {
  const label = element.getAttribute("aria-label");
  if (label !== null && label.trim() !== "") return label.trim();
  const labelledBy = element.getAttribute("aria-labelledby");
  if (labelledBy !== null) {
    const words = labelledBy.split(/\s+/).map((id) => textOf(element.ownerDocument.getElementById(id) ?? element.ownerDocument.createElement("i"))).join(" ").trim();
    if (words !== "") return words;
  }
  return textOf(element);
}

function isLink(element: Element): boolean {
  return element.tagName === "A" && element.hasAttribute("href");
}

function withKey(root: Element, key: string): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"]`));
}

function withHref(root: Element, href: string): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>("a[href]")).filter((link) => link.getAttribute("href") === href);
}

/**
 * Who the focused control is, if the page can say: a key no other element has, or a link's destination no other link has. A control with no
 * key, or a link whose destination is shared, is `unmatched`; a key more than one element carries is `unknown`.
 */
function identityOf(root: Element, active: HTMLElement): Identity {
  if (isLink(active)) {
    const href = active.getAttribute("href") ?? "";
    return withHref(root, href).length === 1 ? { kind: "link", href } : { kind: "unmatched" };
  }
  const key = active.getAttribute("data-focus-key");
  if (key === null || key === "") return { kind: "unmatched" };
  return withKey(root, key).length === 1 ? { kind: "key", key, tag: active.tagName } : { kind: "unknown" };
}

function hold(root: Element, active: HTMLElement): Held {
  const ancestors: Ancestor[] = [];
  for (let parent = active.parentElement; parent !== null && parent !== root; parent = parent.parentElement) {
    const name = nameOf(parent);
    if (LANDMARK[parent.tagName] === true && name !== "") ancestors.push({ tag: parent.tagName, name });
  }
  return { identity: identityOf(root, active), ancestors };
}

/** Whether a person could put focus on it now. */
function usable(element: HTMLElement): boolean {
  return !(element as HTMLButtonElement).disabled && element.closest("[hidden], [inert]") === null && element.getClientRects().length > 0;
}

function focusOn(target: HTMLElement): boolean {
  if (!target.matches(FOCUSABLE)) target.setAttribute("tabindex", "-1");
  target.focus({ preventScroll: true });
  return document.activeElement === target;
}

/** The only match, or why there is not one. */
function only(matches: readonly HTMLElement[]): HTMLElement | "gone" | "unknown" {
  return matches.length === 1 ? matches[0]! : matches.length === 0 ? "gone" : "unknown";
}

/** The one region that held the control, found by tag and name, when the new page has exactly one such. */
function region(root: Element, ancestor: Ancestor): HTMLElement | null {
  const found = Array.from(root.querySelectorAll<HTMLElement>(ancestor.tag)).filter((candidate) => nameOf(candidate) === ancestor.name);
  return found.length === 1 ? found[0]! : null;
}

/** The control a held identity names in `root`, or why there is not exactly one. */
function matching(root: Element, identity: Extract<Identity, { kind: "key" | "link" }>): HTMLElement | "gone" | "unknown" {
  return only(identity.kind === "link" ? withHref(root, identity.href) : withKey(root, identity.key).filter((candidate) => candidate.tagName === identity.tag));
}

/**
 * Puts focus back by the rule above. A control the page gave no key (or a link whose destination another link shares) is `unmatched`: it is
 * not carried by design and focus goes to its region. A key that more than one element carries is `unknown`: that is a defect of the page
 * and the proof reports it.
 */
function restoreFocus(root: HTMLElement, held: Held): CarryOutcome {
  let why: "gone" | "unknown" | "unmatched" | "unusable" = held.identity.kind === "unmatched" ? "unmatched" : "unknown";
  const identity = held.identity;
  if (identity.kind === "key" || identity.kind === "link") {
    const match = matching(root, identity);
    if (match === "gone") why = "gone";
    else if (match === "unknown") why = identity.kind === "link" ? "unmatched" : "unknown";
    else if (usable(match) && focusOn(match)) return "same";
    else why = "unusable";
  }
  for (const ancestor of held.ancestors) {
    const found = region(root, ancestor);
    if (found !== null && usable(found) && focusOn(found)) return `region:${why}`;
  }
  const heading = root.querySelector<HTMLElement>("h1");
  if (heading !== null && focusOn(heading)) return `heading:${why}`;
  return focusOn(root) ? `region:${why}` : "lost";
}

function detailsNamed(root: Element, name: string): HTMLDetailsElement | null {
  return Array.from(root.querySelectorAll("details")).find((details) => {
    const summary = details.querySelector(":scope > summary");
    return summary !== null && textOf(summary) === name;
  }) ?? null;
}

/** The toggle that opens the stage's Details panel, which is local to the page and starts shut on every draw. */
const DETAILS_TOGGLE = 'button[data-action="details"]';

/** Writes what a draw did to the region, for the proof to read. */
function record(root: HTMLElement, outcome: CarryOutcome): void {
  root.setAttribute("data-focus-carry", outcome);
  if (carried(outcome)) return;
  const missed = Number(root.getAttribute("data-focus-missed")?.split(":")[0] ?? "0") + 1;
  root.setAttribute("data-focus-missed", `${missed}:${outcome}`);
}

/** What a draw may do for state that lives outside the region it replaces (the Phases drawer). */
export interface PlaceHooks {
  /** Runs after the draw and before focus is restored. */
  readonly reopen?: () => void;
  /** Runs with the control focus was restored to, so a pane that scrolls inside the page can keep it in view. */
  readonly focused?: (element: HTMLElement) => void;
}

/**
 * Draws `root` again with `draw`, which replaces what is under it, and carries over where keyboard focus was and what the person had
 * open. When focus was not inside `root`, nothing is carried and nothing moves.
 */
export function keepPlace(root: HTMLElement, draw: () => void, hooks: PlaceHooks = {}): CarryOutcome {
  const active = document.activeElement;
  const held = active instanceof HTMLElement && active !== root && root.contains(active) ? hold(root, active) : null;
  const open = Array.from(root.querySelectorAll("details[open]")).flatMap((details) => {
    const summary = details.querySelector(":scope > summary");
    return summary === null ? [] : [textOf(summary)];
  });
  const panelOpen = root.querySelector(`${DETAILS_TOGGLE}[aria-expanded="true"]`) !== null;
  draw();
  hooks.reopen?.();
  for (const name of open) {
    const details = detailsNamed(root, name);
    if (details !== null) details.open = true;
  }
  if (panelOpen) {
    const toggle = root.querySelector<HTMLButtonElement>(DETAILS_TOGGLE);
    if (toggle !== null && toggle.getAttribute("aria-expanded") !== "true") toggle.click();
  }
  const outcome: CarryOutcome = held === null ? "none" : restoreFocus(root, held);
  if (outcome !== "none" && document.activeElement instanceof HTMLElement && root.contains(document.activeElement)) hooks.focused?.(document.activeElement);
  record(root, outcome);
  return outcome;
}

/** The control a shell dialog was opened from, named the way a draw names a control, so it can be found again on a page drawn since. */
export interface Opener {
  readonly element: HTMLElement;
  readonly identity: Identity;
}

/** Remembers what holds focus now, as the dialog's opener. Call it before the dialog takes focus. */
export function rememberOpener(): Opener | null {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || active === document.body) return null;
  return { element: active, identity: identityOf(document.body, active) };
}

/**
 * Where focus goes when the dialog closes. The browser returns it to the opener when the opener is still on the page. A page drawn
 * while the dialog was open replaced it, so the browser cannot: the same control (by the same rule as a draw) takes focus, and when
 * there is not one, the main region.
 */
export function returnToOpener(opener: Opener | null): void {
  if (opener === null || opener.element.isConnected) return;
  // A page drawn after the dialog closed has already put focus where it wants it (the archive home takes its heading): that is not lost, so it is not taken.
  const held = document.activeElement;
  if (held instanceof HTMLElement && held !== document.body && !held.closest("dialog")) return;
  const identity = opener.identity;
  const match = identity.kind === "key" || identity.kind === "link" ? matching(document.body, identity) : "unknown";
  if (match !== "gone" && match !== "unknown" && usable(match) && focusOn(match)) return;
  const main = document.getElementById("main");
  if (main !== null) focusOn(main);
}
