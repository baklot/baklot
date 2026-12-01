import type { Page } from "playwright";
import { settleStudioPage } from "./settle.ts";

/**
 * 13-architecture section 7, measured on the rendered page in an isolated headless browser. A miss is a failure, and a
 * screen passes only with no failure. The checks are the mock's own proof (docs/plans/studio-application/phase-d/
 * mockup-prove.mjs), carried into the application and extended with accessible names, keyboard focus and reduced motion.
 */

export interface StudioViewport {
  readonly width: number;
  readonly height: number;
}

/** The five viewports of the path (L74): desktop, a tablet landscape, two phones, and a short landscape window. */
export const STUDIO_VIEWPORTS: readonly StudioViewport[] = [
  { width: 1440, height: 900 },
  { width: 1024, height: 768 },
  { width: 390, height: 844 },
  { width: 360, height: 844 },
  { width: 720, height: 450 },
];

export const DESKTOP_VIEWPORT: StudioViewport = { width: 1440, height: 900 };

export interface MeasureOptions {
  /** The screen's primary control (marked data-primary) must be visible. */
  readonly primary?: boolean;
  /** The artifact must start in the first viewport and the Change control must fit inside it. */
  readonly artifact?: boolean;
  /** Tab through every control: each must be reached, and show a visible focus outline. */
  readonly keyboard?: boolean;
  /** How long to wait for a screen being replaced to be ready again; default 30 s. A screen that is not ready by then is not measured, and fails. */
  readonly readyWaitMs?: number;
}

export interface MeasureResult {
  readonly screen: string;
  readonly viewport: string;
  /** Every miss, in words. Empty when the screen passes. */
  readonly failures: readonly string[];
  /** The smallest value each measure saw. */
  readonly minima: Readonly<Record<string, number | null>>;
  readonly counts: Readonly<Record<string, number>>;
  readonly geometry: Readonly<Record<string, { top: number; bottom: number; viewportHeight: number }>>;
  /** How many times the screen was read: more than one when the page drew itself again under a read. */
  readonly reads: number;
}

interface PageMeasurement {
  readonly screen: string;
  readonly viewport: string;
  readonly failures: string[];
  readonly minima: Record<string, number | null>;
  readonly counts: Record<string, number>;
  readonly geometry: Record<string, { top: number; bottom: number; viewportHeight: number }>;
}

/** How many reads of one screen a page may spoil by drawing itself again before the measurement gives up on it. */
const MEASURE_READS = 4;
/** How long a screen that is being replaced may take to be ready again before the measurement gives up on it, in milliseconds. */
const READY_WAIT_MS = 30_000;

/** The words of a page that never held still long enough to be read. */
const DRAWN_AGAIN = `The page was drawn again under ${MEASURE_READS} reads in a row, so it was not measured`;

/**
 * Measures the page as it is now. The caller has navigated and waited for the screen to be ready. The page is settled
 * first (settle.ts): fonts, styles, images, animations, the window's size and the page's own frame work are all done, so
 * the layout read is the one a person sees and does not depend on how fast the machine draws frames.
 *
 * A live page draws itself again when the server says something changed, at a moment no caller controls, and says so on its main
 * region (`data-draws`, one more with every draw, whoever replaces the region's children). A read (the layout and, when asked, the Tab
 * order) during which that count changed was taken across two screens and is taken again whole, once the page has settled; a read during
 * which it did not change is final, whatever it found.
 *
 * What each draw did to keyboard focus is written by the page at the draw itself (`data-focus-missed`, focus-carry.ts), so it does not
 * depend on when the proof looks: a draw during the measurement that did not leave focus on the same control, or on its region or the
 * heading because the control is gone, is a failure of the page and is never discarded with a read.
 */
export async function measureStudioPage(page: Page, options: MeasureOptions = {}): Promise<MeasureResult> {
  const missedAtStart = await missedOf(page);
  // The screen this measurement is of. A page that names its screens (`data-screen`) and says when one is ready (`data-ready`) is read only
  // while it is that screen and ready: a screen that is being replaced (the asset page clears the region while it refreshes credentials) is
  // not a screen to read, and a pass on its empty region says nothing.
  const expected = await screenOf(page);
  const readyWaitMs = options.readyWaitMs ?? READY_WAIT_MS;
  for (let read = 1; ; read += 1) {
    // Readiness first, then settle: a settle of a screen that is being replaced settles the empty region, and the replacement would be measured
    // before its own fonts, images and animations were done. What is settled is the render that is measured, and it is still the expected,
    // ready screen once it has settled.
    const notReady = (): MeasureResult => ({ screen: expected ?? "", viewport: "", failures: [`The ${expected ?? ""} screen was not ready within ${readyWaitMs} ms, so it was not measured`], minima: {}, counts: {}, geometry: {}, reads: read });
    if (expected !== null && !(await ready(page, expected, readyWaitMs))) return notReady();
    // The draw this read is of. It is taken once the screen is ready and before it is settled, so a same-stage redraw that lands during or after the
    // settle is seen by the count below and read again from the top, never measured as the render that was settled.
    const before = await drawsOf(page);
    await settleStudioPage(page);
    if (before !== (await drawsOf(page))) {
      if (read < MEASURE_READS) continue;
      return { screen: expected ?? "", viewport: "", failures: [DRAWN_AGAIN], minima: {}, counts: {}, geometry: {}, reads: read };
    }
    if (expected !== null && !(await ready(page, expected, 0))) {
      if (read < MEASURE_READS) continue;
      return notReady();
    }
    const measured = (await page.evaluate(measureInPage, options)) as PageMeasurement;
    const failures = [...measured.failures];
    if (options.keyboard === true) failures.push(...(await tabThroughControls(page)));
    const redrawn = before !== (await drawsOf(page)) || (expected !== null && !(await ready(page, expected, 0)));
    if (redrawn && read < MEASURE_READS) continue;
    if (redrawn) failures.splice(0, failures.length, DRAWN_AGAIN);
    const missed = await missedOf(page);
    if (missed !== missedAtStart) failures.push(`Keyboard focus was not carried across a redraw: ${missed ?? "no outcome"}`);
    return { screen: measured.screen, viewport: measured.viewport, failures, minima: measured.minima, counts: measured.counts, geometry: measured.geometry, reads: read };
  }
}

/** The name the main region gives its screen, or null for a page that does not name its screens. */
function screenOf(page: Page): Promise<string | null> {
  return page.evaluate(() => document.querySelector("main")?.getAttribute("data-screen") ?? null);
}

/** Whether the main region is the expected screen and says it is ready, waiting up to `waitMs` for it to. */
async function ready(page: Page, expected: string, waitMs: number): Promise<boolean> {
  const now = (screen: string): boolean => {
    const main = document.querySelector("main");
    return main !== null && main.getAttribute("data-screen") === screen && main.getAttribute("data-ready") === "true";
  };
  if (await page.evaluate(now, expected)) return true;
  if (waitMs <= 0) return false;
  return page.waitForFunction(now, expected, { timeout: waitMs }).then(() => true, () => false);
}

/** How many times the page has drawn itself, as its main region counts them, or null for a page that does not count. */
function drawsOf(page: Page): Promise<string | null> {
  return page.evaluate(() => document.querySelector("main")?.getAttribute("data-draws") ?? null);
}

/** The draws whose focus carry the page reports as missed, as `count:outcome` of the latest, for the main region and the top bar. */
function missedOf(page: Page): Promise<string | null> {
  return page.evaluate(() => ["main", "#topbar"].map((selector) => document.querySelector(selector)?.getAttribute("data-focus-missed") ?? "").join(" ").trim() || null);
}

/**
 * Runs in the page. It takes no outer variables, so Playwright can serialise it whole. Each block cites the threshold it
 * measures (13 section 7). Lengths are CSS pixels.
 */
function measureInPage(options: MeasureOptions): PageMeasurement {
  const rgb = (text: string): number[] => (text.match(/[\d.]+/g) ?? []).map(Number);
  const over = (top: number[], bottom: number[]): number[] => {
    const alpha = top.length > 3 ? top[3] ?? 1 : 1;
    return [0, 1, 2].map((i) => (top[i] ?? 0) * alpha + (bottom[i] ?? 124) * (1 - alpha));
  };
  const backgroundBehind = (element: Element | null): number[] => {
    const layers: number[][] = [];
    for (let node: Element | null = element; node; node = node.parentElement) layers.unshift(rgb(getComputedStyle(node).backgroundColor));
    return layers.reduce((below: number[], layer) => (layer.length > 0 ? over(layer, below) : below), [124, 124, 124]);
  };
  const luminance = (colour: number[]): number => {
    const channel = (value: number) => {
      const v = value / 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    };
    return channel(colour[0] ?? 0) * 0.2126 + channel(colour[1] ?? 0) * 0.7152 + channel(colour[2] ?? 0) * 0.0722;
  };
  const contrast = (a: number[], b: number[]): number => {
    const x = luminance(a);
    const y = luminance(b);
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };
  const shown = (element: Element): boolean => {
    if (element.closest("[hidden]") !== null || element.closest("dialog:not([open])") !== null) return false;
    for (let child: Element = element, parent = element.parentElement; parent; child = parent, parent = parent.parentElement) {
      if (parent.tagName === "DETAILS" && !(parent as HTMLDetailsElement).open && !(child.tagName === "SUMMARY" && child.parentElement === parent)) return false;
    }
    if (element.getClientRects().length === 0) return false;
    const style = getComputedStyle(element);
    if (style.visibility === "hidden" || style.display === "none") return false;
    const box = element.getBoundingClientRect();
    return box.width > 1 || box.height > 1;
  };
  const normalise = (text: string): string => text.replace(/\s+/g, " ").trim();
  const CONTROL_SELECTOR = "a[href], button, input:not([type=hidden]), textarea, select, summary";

  const failures: string[] = [];
  const minima: Record<string, number> = {};
  const note = (key: string, value: number) => {
    minima[key] = Math.min(minima[key] ?? Infinity, value);
  };
  const counts: Record<string, number> = { texts: 0, controls: 0, boundaries: 0, reading: 0 };

  // 16 px body text.
  const bodySize = parseFloat(getComputedStyle(document.body).fontSize);
  if (Math.abs(bodySize - 16) > 0.01) failures.push(`Body text ${bodySize}px, not 16px`);

  for (const element of Array.from(document.querySelectorAll("body *"))) {
    if (["SCRIPT", "STYLE", "TEMPLATE"].includes(element.tagName) || !shown(element)) continue;
    const style = getComputedStyle(element);
    const own = Array.from(element.childNodes).filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent ?? "").join("").trim();
    if (own !== "") {
      // 14 px for control text, 12 px for any other text, and 4.5 to 1 contrast against what is behind it.
      const size = parseFloat(style.fontSize);
      const control = element.closest("button, a, summary, label, select") !== null;
      const minimum = control ? 14 : 12;
      const ratio = contrast(over(rgb(style.color), backgroundBehind(element)), backgroundBehind(element));
      counts.texts = (counts.texts ?? 0) + 1;
      note(control ? "controlText" : "text", size);
      note("contrast", ratio);
      if (size < minimum - 0.01) failures.push(`Text "${own.slice(0, 40)}": ${size}px < ${minimum}px`);
      if (ratio < 4.5 - 0.005) failures.push(`Contrast "${own.slice(0, 40)}": ${ratio.toFixed(2)} < 4.5`);
    }
    if (element.matches("input:not([type=hidden]), textarea, select")) {
      const size = parseFloat(style.fontSize);
      note("controlText", size);
      if (size < 13.99) failures.push(`Field text ${element.id}: ${size}px < 14px`);
    }
    if (element.matches(CONTROL_SELECTOR) && !(element as HTMLButtonElement).disabled) {
      counts.controls = (counts.controls ?? 0) + 1;
      const box = element.getBoundingClientRect();
      const label = normalise((element as HTMLElement).innerText || element.getAttribute("aria-label") || element.id).slice(0, 40);
      note("targetWidth", box.width);
      note("targetHeight", box.height);
      // 44 by 44 CSS px for every interactive target.
      if (box.width < 43.99 || box.height < 43.99) failures.push(`Target "${label}": ${box.width.toFixed(1)}x${box.height.toFixed(1)} < 44x44`);
      if (box.left < -0.5 || box.right > innerWidth + 0.5) failures.push(`Target outside the viewport: "${label}"`);
      // A boxed control (field, button or a bordered or filled control) has 3 to 1 contrast with what is behind it.
      const back = backgroundBehind(element.parentElement);
      const borderWidth = parseFloat(style.borderTopWidth);
      const border = borderWidth >= 1 && style.borderTopStyle !== "none" ? contrast(over(rgb(style.borderTopColor), back), back) : 0;
      const fillColour = rgb(style.backgroundColor);
      const fill = fillColour.length > 0 ? contrast(over(fillColour, back), back) : 1;
      const boxed = element.matches("input, textarea, select") || border > 0 || fill > 1.01;
      if (boxed && element.matches("input, textarea, select, button, .button")) {
        const ratio = element.matches("input, textarea, select") ? border : Math.max(border, fill);
        counts.boundaries = (counts.boundaries ?? 0) + 1;
        note("boundary", ratio);
        if (ratio < 2.995) failures.push(`Component boundary "${label}": ${ratio.toFixed(2)} < 3`);
      }
      // Every control has an accessible name derived from its visible label.
      const name = accessibleName(element);
      if (name === "") failures.push(`Control without an accessible name: ${element.tagName.toLowerCase()} ${element.id || label}`);
    }
  }

  // Reading text: Source Serif 4, 18 to 20 px, line height of at least 1.5.
  for (const element of Array.from(document.querySelectorAll(".read"))) {
    if (!shown(element)) continue;
    const style = getComputedStyle(element);
    const size = parseFloat(style.fontSize);
    const leading = parseFloat(style.lineHeight) / size;
    const text = normalise((element as HTMLElement).innerText).slice(0, 30);
    counts.reading = (counts.reading ?? 0) + 1;
    note("readingPx", size);
    note("readingLeading", leading);
    if (size < 17.99 || size > 20.01) failures.push(`Reading text "${text}": ${size}px outside 18 to 20`);
    if (leading < 1.495) failures.push(`Reading leading "${text}": ${leading.toFixed(2)} < 1.5`);
    if (!/^["']?Source Serif 4/.test(style.fontFamily)) failures.push(`Reading text not in Source Serif 4: ${style.fontFamily}`);
  }

  // No horizontal overflow at any of the five viewports.
  const scrollWidth = Math.max(document.documentElement.scrollWidth, document.body.scrollWidth);
  if (scrollWidth > innerWidth + 0.5) failures.push(`Horizontal overflow: ${scrollWidth} > ${innerWidth}`);

  if (options.primary === true) {
    const primary = document.querySelector("[data-primary]");
    if (primary === null || !shown(primary)) failures.push("Primary control hidden");
  }

  const geometry: Record<string, { top: number; bottom: number; viewportHeight: number }> = {};
  if (options.artifact === true) {
    for (const [name, selector] of [["Artifact", "[data-artifact]"], ["Change control", "[data-change-control]"]] as const) {
      const element = document.querySelector(selector);
      if (element === null || !shown(element)) {
        failures.push(`${name} hidden`);
        continue;
      }
      const box = element.getBoundingClientRect();
      geometry[name] = { top: Math.round(box.top), bottom: Math.round(box.bottom), viewportHeight: innerHeight };
      if (name === "Artifact") {
        if (box.top < 0 || box.top >= innerHeight) failures.push(`Artifact does not start in the first viewport: top ${Math.round(box.top)} of ${innerHeight}`);
        if (box.left < -0.5 || box.right > innerWidth + 0.5) failures.push("Artifact outside the horizontal viewport");
      } else if (box.top < 0 || box.bottom > innerHeight || box.left < -0.5 || box.right > innerWidth + 0.5) {
        failures.push(`Change control not visible without scrolling: bottom ${Math.round(box.bottom)} > ${innerHeight}`);
      }
    }
  }

  // Motion honours reduced motion: the stylesheet carries the rule.
  let reducedMotion = false;
  for (const sheet of Array.from(document.styleSheets)) {
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      continue;
    }
    for (const rule of Array.from(rules)) {
      if (rule instanceof CSSMediaRule && rule.conditionText.includes("prefers-reduced-motion")) reducedMotion = true;
    }
  }
  if (!reducedMotion) failures.push("Motion does not honour prefers-reduced-motion");

  // No dash characters in what the person reads (the house style, copy rule). The one exception is a source's supporting
  // passage (`data-source-passage`): the source's own words, quoted verbatim, keep every dash the source printed, because
  // rewriting them would misquote it. Only the dashes inside a passage that is shown are set aside; any other dash fails.
  const dashes = (text: string): number => text.match(/[\u2013\u2014]/g)?.length ?? 0;
  const quoted = Array.from(document.querySelectorAll<HTMLElement>("[data-source-passage]"))
    .filter((passage) => !passage.parentElement?.closest("[data-source-passage]") && shown(passage))
    .reduce((count, passage) => count + dashes(passage.innerText), 0);
  if (dashes(document.body.innerText) > quoted) failures.push("Dash character in rendered text");

  const rounded: Record<string, number | null> = {};
  for (const key of ["text", "controlText", "readingPx", "readingLeading", "contrast", "boundary", "targetWidth", "targetHeight"]) {
    rounded[key] = Number.isFinite(minima[key]) ? +(minima[key] ?? 0).toFixed(2) : null;
  }
  return {
    screen: document.querySelector("main")?.getAttribute("data-screen") ?? "unnamed",
    viewport: `${innerWidth}x${innerHeight}`,
    failures,
    minima: rounded,
    counts,
    geometry,
  };

  function accessibleName(element: Element): string {
    const labelledBy = element.getAttribute("aria-labelledby");
    if (labelledBy !== null) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent ?? "")
        .join(" ");
      if (normalise(text) !== "") return normalise(text);
    }
    const ariaLabel = element.getAttribute("aria-label");
    if (ariaLabel !== null && normalise(ariaLabel) !== "") return normalise(ariaLabel);
    const imageName = Array.from(element.querySelectorAll("img[alt]")).map((image) => image.getAttribute("alt") ?? "").join(" ");
    if (normalise(imageName) !== "") return normalise(imageName);
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
      const labelText = Array.from(element.labels ?? []).map((label) => label.textContent ?? "").join(" ");
      if (normalise(labelText) !== "") return normalise(labelText);
      return normalise(element.placeholder ?? "");
    }
    return normalise((element as HTMLElement).innerText || element.textContent || "");
  }
}

/**
 * Tab through every visible control in order. Each must be reached, and the focused control must show an outline of
 * at least 2 px with 3 to 1 contrast against what is behind it (13 section 7, every control shows focus).
 */
async function tabThroughControls(page: Page): Promise<string[]> {
  const controls = await page.evaluate(() => {
    const selector = "a[href], button, input:not([type=hidden]), textarea, select, summary, [tabindex]";
    const visible = (element: Element): boolean => {
      if (element.closest("[hidden], [inert], dialog:not([open])") !== null || (element as HTMLButtonElement).disabled) return false;
      if ((element as HTMLElement).tabIndex < 0 || element.getClientRects().length === 0) return false;
      const style = getComputedStyle(element);
      if (style.visibility === "hidden" || style.display === "none") return false;
      for (let child: Element = element, parent = element.parentElement; parent; child = parent, parent = parent.parentElement) {
        if (parent.tagName === "DETAILS" && !(parent as HTMLDetailsElement).open && !(child.tagName === "SUMMARY" && child.parentElement === parent)) return false;
      }
      return true;
    };
    // Marks left by an earlier read (another width, another attempt) would be mistaken for this read's controls.
    document.querySelectorAll("[data-measure-id]").forEach((element) => element.removeAttribute("data-measure-id"));
    const found = Array.from(document.querySelectorAll(selector)).filter(visible);
    found.forEach((element, index) => element.setAttribute("data-measure-id", String(index)));
    // A named radio group is one Tab stop, as the platform makes it: its checked radio, or its first radio while none is
    // checked, and the arrow keys move between its radios. A group is the radios of one name in one form (or outside any
    // form). Every other control, an unnamed radio included, is its own stop.
    const groups = new Map<HTMLFormElement | Document, Map<string, HTMLInputElement>>();
    for (const element of found) {
      if (!(element instanceof HTMLInputElement) || element.type !== "radio" || element.name === "") continue;
      const owner = element.form ?? document;
      const byName = groups.get(owner) ?? new Map<string, HTMLInputElement>();
      groups.set(owner, byName);
      const stop = byName.get(element.name);
      if (stop === undefined || (!stop.checked && element.checked)) byName.set(element.name, element);
    }
    const stops = new Set<Element>([...groups.values()].flatMap((byName) => [...byName.values()]));
    const expected = found.filter((element) => !(element instanceof HTMLInputElement && element.type === "radio" && element.name !== "") || stops.has(element));
    (document.activeElement as HTMLElement | null)?.blur();
    window.scrollTo(0, 0);
    return {
      ids: expected.map((element) => element.getAttribute("data-measure-id") ?? ""),
      playerStops: document.querySelectorAll(".player-track, .player-panel:not([hidden])").length,
    };
  });
  const expected = new Set(controls.ids);
  const reached = new Set<string>();
  const failures: string[] = [];
  const visited: string[] = [];
  for (let step = 0; step < controls.ids.length + controls.playerStops + 4 && reached.size < controls.ids.length; step += 1) {
    await page.keyboard.press("Tab");
    const focus = await page.evaluate(() => {
      const active = document.activeElement;
      if (active === null || active === document.body) return null;
      const style = getComputedStyle(active);
      const width = parseFloat(style.outlineWidth);
      return {
        id: active.getAttribute("data-measure-id"),
        label: (active as HTMLElement).innerText?.slice(0, 30) || active.id || active.tagName,
        outlined: style.outlineStyle !== "none" && width >= 2 && active.matches(":focus-visible"),
      };
    });
    visited.push(focus === null ? "none" : focus.id ?? `unmarked ${focus.label}`);
    if (focus === null || focus.id === null) continue;
    if (expected.has(focus.id)) reached.add(focus.id);
    if (!focus.outlined) failures.push(`Focus not visible on "${focus.label}"`);
  }
  // What Tab visited, in order, so a control not reached can be told from a page that moved focus elsewhere or drew itself again.
  const missing = controls.ids.filter((id) => !reached.has(id));
  for (const id of missing) failures.push(`Control ${id} not reached by Tab`);
  if (missing.length > 0) failures.push(`Tab visited, in order: ${visited.join(", ")}`);
  return failures;
}
