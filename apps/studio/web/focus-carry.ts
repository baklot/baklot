/**
 * A page drawn again in place (a live refresh, a reload after a call) replaces every node under its region, and keyboard
 * focus goes with the node it was on: the next Tab starts from the top of the document. `keepPlace` runs the draw and puts
 * focus back on the equivalent control of the new page, so a person tabbing through a stage is not thrown to the start by
 * a change somebody else made. It also reopens the disclosures the person had open.
 *
 * Focus is carried only when it was inside the region. A dialog, the browser's own controls and the other region keep what
 * they had; a region whose focus was elsewhere is drawn as it always was.
 */

const FOCUSABLE = "a[href], button, input:not([type=hidden]), select, textarea, summary, [tabindex]";
const LANDMARK: Readonly<Record<string, true>> = { SECTION: true, ASIDE: true, NAV: true, HEADER: true, FORM: true, DETAILS: true, FIELDSET: true };

/** One ancestor of the focused control, kept for when the control itself is gone. */
interface Ancestor {
  readonly key: string | null;
  readonly tag: string;
  readonly name: string;
}

/** Where focus was: the control by its stable key or by what it is, and the regions around it. */
interface Place {
  readonly key: string | null;
  readonly tag: string;
  readonly signature: string;
  /** Which of the controls with this signature it was, counting in document order. */
  readonly nth: number;
  readonly ancestors: readonly Ancestor[];
}

/** What a redraw must hand over to the page that replaces the one it drew. */
interface Carried {
  readonly place: Place | null;
  readonly openDetails: readonly string[];
  readonly detailsPanelOpen: boolean;
}

/** A control's stable key: `data-focus-key` where a screen sets one, else the id the screen already renders. */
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

/** What makes two controls the same control across a redraw when they carry no key: the tag, what it does, where it goes, what it says. */
function signatureOf(element: Element): string {
  return [element.tagName, element.getAttribute("role") ?? "", element.getAttribute("data-action") ?? "", element.getAttribute("href") ?? "", element.getAttribute("type") ?? "", nameOf(element)].join("|");
}

function placeOf(root: Element, active: Element): Place {
  const signature = signatureOf(active);
  const same = Array.from(root.querySelectorAll(active.tagName)).filter((candidate) => signatureOf(candidate) === signature);
  const ancestors: Ancestor[] = [];
  for (let parent = active.parentElement; parent !== null && parent !== root; parent = parent.parentElement) {
    const key = keyOf(parent);
    const name = nameOf(parent);
    if (key !== null || (LANDMARK[parent.tagName] === true && name !== "")) ancestors.push({ key, tag: parent.tagName, name });
  }
  return { key: keyOf(active), tag: active.tagName, signature, nth: Math.max(0, same.indexOf(active)), ancestors };
}

/** Whether a person could put focus on it now. */
function usable(element: HTMLElement): boolean {
  return !(element as HTMLButtonElement).disabled && element.closest("[hidden], [inert]") === null && element.getClientRects().length > 0;
}

function byKey(root: Element, key: string, tag: string): HTMLElement | null {
  const found = Array.from(root.querySelectorAll<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"], [id="${CSS.escape(key)}"]`)).find((candidate) => candidate.tagName === tag);
  return found ?? null;
}

function equivalentControl(root: Element, place: Place): HTMLElement | null {
  if (place.key !== null) {
    const keyed = byKey(root, place.key, place.tag);
    if (keyed !== null && usable(keyed)) return keyed;
  }
  const same = Array.from(root.querySelectorAll<HTMLElement>(place.tag)).filter((candidate) => signatureOf(candidate) === place.signature && usable(candidate));
  return same[Math.min(place.nth, same.length - 1)] ?? null;
}

function enclosing(root: Element, ancestor: Ancestor): HTMLElement | null {
  if (ancestor.key !== null) {
    const keyed = byKey(root, ancestor.key, ancestor.tag);
    if (keyed !== null) return keyed;
  }
  return Array.from(root.querySelectorAll<HTMLElement>(ancestor.tag)).find((candidate) => ancestor.name !== "" && nameOf(candidate) === ancestor.name) ?? null;
}

function focusOn(target: HTMLElement): boolean {
  if (!target.matches(FOCUSABLE)) target.setAttribute("tabindex", "-1");
  target.focus({ preventScroll: true });
  return document.activeElement === target;
}

/** The control, else the region that held it, else the page's heading, else the first control, else the region: never the body. */
function restoreFocus(root: HTMLElement, place: Place): void {
  const control = equivalentControl(root, place);
  if (control !== null && focusOn(control)) return;
  for (const ancestor of place.ancestors) {
    const region = enclosing(root, ancestor);
    if (region !== null && usable(region) && focusOn(region)) return;
  }
  const heading = root.querySelector<HTMLElement>("h1");
  if (heading !== null && focusOn(heading)) return;
  const first = root.querySelector<HTMLElement>(FOCUSABLE);
  if (first !== null && usable(first) && focusOn(first)) return;
  focusOn(root);
}

function detailsNamed(root: Element, name: string): HTMLDetailsElement | null {
  return Array.from(root.querySelectorAll("details")).find((details) => {
    const summary = details.querySelector(":scope > summary");
    return summary !== null && textOf(summary) === name;
  }) ?? null;
}

/** The toggle that opens the stage's Details panel, which is local to the page and starts shut on every draw. */
const DETAILS_TOGGLE = 'button[data-action="details"]';

function carry(root: Element, active: Element | null): Carried {
  const open = Array.from(root.querySelectorAll("details[open]")).flatMap((details) => {
    const summary = details.querySelector(":scope > summary");
    return summary === null ? [] : [textOf(summary)];
  });
  return {
    place: active !== null && active !== root && root.contains(active) ? placeOf(root, active) : null,
    openDetails: open,
    detailsPanelOpen: root.querySelector(`${DETAILS_TOGGLE}[aria-expanded="true"]`) !== null,
  };
}

/**
 * Draws `root` again with `draw`, which replaces what is under it, and carries over where keyboard focus was and what the person
 * had open. When focus was not inside `root`, nothing is carried and nothing moves.
 */
export function keepPlace(root: HTMLElement, draw: () => void): void {
  const carried = carry(root, document.activeElement);
  draw();
  for (const name of carried.openDetails) {
    const details = detailsNamed(root, name);
    if (details !== null) details.open = true;
  }
  if (carried.detailsPanelOpen) {
    const toggle = root.querySelector<HTMLButtonElement>(DETAILS_TOGGLE);
    if (toggle !== null && toggle.getAttribute("aria-expanded") !== "true") toggle.click();
  }
  if (carried.place !== null) restoreFocus(root, carried.place);
}
