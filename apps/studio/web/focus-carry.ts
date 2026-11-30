/**
 * A page drawn again in place (a live refresh, a reload after a call) replaces every node under its region, and keyboard focus goes
 * with the node it was on. `keepPlace` runs the draw and puts focus back, under one rule: focus returns only to a control that is
 * provably the same one. A control is the same by a key that carries its identity (`data-focus-key`, or the id the screen renders), or,
 * when it has no key, by what it is when nothing else in the region is the same (a link by its destination; anything else by tag,
 * action and name). A control that is not unique, before the draw or after it, is not guessed at: focus goes to the region that held
 * it, then the page heading. Position is never a match, so a person's Enter on a control never lands on another record's.
 *
 * What happened is written on the region, where the proof reads it: `data-focus-carry` is the outcome of the last draw, and
 * `data-focus-missed` is `count:outcome` of the draws whose outcome is not one a draw may have (see `carried`).
 */

const FOCUSABLE = "a[href], button, input:not([type=hidden]), select, textarea, summary, [tabindex]";
const LANDMARK: Readonly<Record<string, true>> = { SECTION: true, ASIDE: true, NAV: true, HEADER: true, FORM: true, DETAILS: true, FIELDSET: true };

/** Where focus went after a draw. `same`: the same control. `region` and `heading`: the control was not carried, and `why` says why. */
export type CarryOutcome =
  | "none"
  | "same"
  | "region:gone" | "heading:gone"
  | "region:unknown" | "heading:unknown"
  | "region:unusable" | "heading:unusable"
  | "lost";

/** Outcomes a draw may have: nothing to carry, the same control, or a control that is provably no longer there. */
export function carried(outcome: CarryOutcome): boolean {
  return outcome === "none" || outcome === "same" || outcome === "region:gone" || outcome === "heading:gone";
}

/** How the focused control is told from the others on the page. */
type Identity =
  | { readonly kind: "key"; readonly key: string; readonly tag: string }
  | { readonly kind: "route"; readonly route: string; readonly tag: string }
  | { readonly kind: "unknown" };

/** One ancestor of the focused control, kept for when the control itself is not there. */
interface Ancestor {
  readonly key: string | null;
  readonly tag: string;
  readonly name: string;
}

/** What a draw hands over to the page that replaces the one it drew. */
interface Held {
  readonly identity: Identity;
  readonly ancestors: readonly Ancestor[];
}

function keyOf(element: Element): string | null {
  const key = element.getAttribute("data-focus-key") ?? element.getAttribute("id");
  return key === null || key === "" ? null : key;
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
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) {
    const labelText = Array.from(element.labels ?? []).map(textOf).join(" ").trim();
    if (labelText !== "") return labelText;
    if (element instanceof HTMLInputElement && (element.type === "button" || element.type === "submit")) return element.value;
    return element.getAttribute("name") ?? "";
  }
  return textOf(element);
}

/** What a control without a key is: a link is its destination, whatever words it carries; anything else is its tag, action, type and name. */
function routeOf(element: Element): string {
  const href = element.getAttribute("href");
  if (element.tagName === "A" && href !== null) return `A|${href}`;
  return [element.tagName, element.getAttribute("role") ?? "", element.getAttribute("data-action") ?? "", element.getAttribute("type") ?? "", nameOf(element)].join("|");
}

function withKey(root: Element, key: string): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"], [id="${CSS.escape(key)}"]`));
}

function withRoute(root: Element, tag: string, route: string): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(tag)).filter((candidate) => routeOf(candidate) === route);
}

/** Who the focused control is, if the page can say: a key no other element has, else a route no other control has. */
function identityOf(root: Element, active: HTMLElement): Identity {
  const key = keyOf(active);
  if (key !== null) return withKey(root, key).length === 1 ? { kind: "key", key, tag: active.tagName } : { kind: "unknown" };
  const route = routeOf(active);
  return withRoute(root, active.tagName, route).length === 1 ? { kind: "route", route, tag: active.tagName } : { kind: "unknown" };
}

function hold(root: Element, active: HTMLElement): Held {
  const ancestors: Ancestor[] = [];
  for (let parent = active.parentElement; parent !== null && parent !== root; parent = parent.parentElement) {
    const key = keyOf(parent);
    const name = nameOf(parent);
    if (key !== null || (LANDMARK[parent.tagName] === true && name !== "")) ancestors.push({ key, tag: parent.tagName, name });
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

/** The one region that held the control, found by key or by tag and name, when the new page has exactly one such. */
function region(root: Element, ancestor: Ancestor): HTMLElement | null {
  const found = ancestor.key !== null
    ? withKey(root, ancestor.key).filter((candidate) => candidate.tagName === ancestor.tag)
    : Array.from(root.querySelectorAll<HTMLElement>(ancestor.tag)).filter((candidate) => nameOf(candidate) === ancestor.name);
  return found.length === 1 ? found[0]! : null;
}

function restoreFocus(root: HTMLElement, held: Held): CarryOutcome {
  let why: "gone" | "unknown" | "unusable" = "unknown";
  const identity = held.identity;
  if (identity.kind !== "unknown") {
    const match = only(identity.kind === "key" ? withKey(root, identity.key).filter((candidate) => candidate.tagName === identity.tag)
      : withRoute(root, identity.tag, identity.route));
    if (match === "gone" || match === "unknown") why = match;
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

/**
 * The controls under `root` a draw could not carry focus to, because nothing tells them from another control (no key of their own, and
 * the same tag, action and name as a neighbour). A screen that repeats a control per record has to key it (`data-focus-key`).
 */
export function unprovable(root: Element): string[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((element) => element.tabIndex >= 0 && !(element as HTMLButtonElement).disabled && element.getClientRects().length > 0)
    .filter((element) => identityOf(root, element).kind === "unknown")
    .map((element) => routeOf(element));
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

/**
 * Draws `root` again with `draw`, which replaces what is under it, and carries over where keyboard focus was and what the person had
 * open. `reopen` runs after the draw and before focus is restored, for state that lives outside `root` (the Phases drawer). When
 * focus was not inside `root`, nothing is carried and nothing moves.
 */
export function keepPlace(root: HTMLElement, draw: () => void, reopen?: () => void): CarryOutcome {
  const active = document.activeElement;
  const held = active instanceof HTMLElement && active !== root && root.contains(active) ? hold(root, active) : null;
  const open = Array.from(root.querySelectorAll("details[open]")).flatMap((details) => {
    const summary = details.querySelector(":scope > summary");
    return summary === null ? [] : [textOf(summary)];
  });
  const panelOpen = root.querySelector(`${DETAILS_TOGGLE}[aria-expanded="true"]`) !== null;
  draw();
  reopen?.();
  for (const name of open) {
    const details = detailsNamed(root, name);
    if (details !== null) details.open = true;
  }
  if (panelOpen) {
    const toggle = root.querySelector<HTMLButtonElement>(DETAILS_TOGGLE);
    if (toggle !== null && toggle.getAttribute("aria-expanded") !== "true") toggle.click();
  }
  const outcome: CarryOutcome = held === null ? "none" : restoreFocus(root, held);
  record(root, outcome);
  return outcome;
}
