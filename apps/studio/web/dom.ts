/**
 * The only way the client builds the page. Every value from the server reaches the DOM as a text node (or an attribute
 * value set with setAttribute), never as markup. No HTML-string injection API appears anywhere under this directory (L73).
 */

export type AttributeValue = string | number | boolean | null | undefined;
export type Attributes = Readonly<Record<string, AttributeValue>>;
export type Child = Node | string | number | null | undefined | false | readonly Child[];

const SVG_NS = "http://www.w3.org/2000/svg";

/** Creates an element. A `true` attribute is written with an empty value; `false`, `null` and `undefined` are omitted. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attributes?: Attributes | null, ...children: Child[]): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  setAttributes(element, attributes);
  append(element, children);
  return element;
}

/** An inline SVG icon. The paths are fixed in the client source; nothing from the server reaches them. */
export function svg(name: "chevron" | "forward" | "prohibit"): SVGSVGElement {
  const root = document.createElementNS(SVG_NS, "svg");
  const size = name === "chevron" ? "16" : name === "forward" ? "18" : "20";
  setAttributes(root, { width: size, height: size, viewBox: name === "chevron" ? "0 0 16 16" : name === "forward" ? "0 0 18 18" : "0 0 20 20", "aria-hidden": "true", focusable: "false" });
  const shapes: readonly [string, Readonly<Record<string, string>>][] = SHAPES[name];
  for (const [tag, attrs] of shapes) {
    const shape = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs)) shape.setAttribute(key, value);
    root.appendChild(shape);
  }
  return root;
}

const SHAPES: Readonly<Record<"chevron" | "forward" | "prohibit", readonly [string, Readonly<Record<string, string>>][]>> = {
  chevron: [["path", { d: "M6 3.5 10.5 8 6 12.5", fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "square" }]],
  forward: [["path", { d: "M3 9h11M10 4.5 14.5 9 10 13.5", fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "square" }]],
  prohibit: [
    ["circle", { cx: "10", cy: "10", r: "7.5", fill: "none", stroke: "currentColor", "stroke-width": "2" }],
    ["path", { d: "M4.8 15.2 15.2 4.8", stroke: "currentColor", "stroke-width": "2" }],
  ],
};

/** Replaces every child of an element. */
export function replaceChildren(parent: Element, ...children: Child[]): void {
  parent.replaceChildren();
  append(parent, children);
}

/**
 * Gives a field the value the app chose for it as the value it was rendered with: what the field says now is also its default, so the page
 * can tell a choice the app made from one the person made (a field is the person's unsent edit only while it differs from its default).
 * A menu's option, a radio or a checkbox, and a text field or a text area are all covered; a menu is given the option of that value.
 */
export function renderedWith(field: HTMLSelectElement | HTMLInputElement | HTMLTextAreaElement, value: string | boolean): void {
  if (field instanceof HTMLSelectElement) {
    field.value = String(value);
    for (const option of Array.from(field.options)) option.defaultSelected = option.selected;
  } else if (field instanceof HTMLInputElement && (field.type === "radio" || field.type === "checkbox")) {
    field.checked = value === true || value === field.value;
    field.defaultChecked = field.checked;
  } else {
    field.value = String(value);
    field.defaultValue = field.value;
  }
}

/** A time element with an ISO datetime attribute and a readable text in UTC. */
export function timeElement(iso: string): HTMLTimeElement {
  return h("time", { datetime: iso }, formatTime(iso));
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** "12 November 2026, 09:14 UTC". An unreadable value is shown as it arrived. */
export function formatTime(iso: string): string {
  const when = new Date(iso);
  if (Number.isNaN(when.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${when.getUTCDate()} ${MONTHS[when.getUTCMonth()]} ${when.getUTCFullYear()}, ${pad(when.getUTCHours())}:${pad(when.getUTCMinutes())} UTC`;
}

function setAttributes(element: Element, attributes: Attributes | null | undefined): void {
  if (attributes === null || attributes === undefined) return;
  for (const [name, value] of Object.entries(attributes)) {
    if (value === undefined || value === null || value === false) continue;
    element.setAttribute(name, value === true ? "" : String(value));
  }
}

function append(parent: Node, children: readonly Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) {
      append(parent, child as readonly Child[]);
    } else if (typeof child === "string" || typeof child === "number") {
      parent.appendChild(document.createTextNode(String(child)));
    } else {
      parent.appendChild(child as Node);
    }
  }
}
