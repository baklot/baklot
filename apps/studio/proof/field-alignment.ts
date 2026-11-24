import type { Page } from "playwright";

/**
 * Field alignment on New production and Spending limits, measured on the rendered page in an isolated headless browser.
 * At every width: each label sits above its field on the field's left edge, with the gap identity.css gives a label and
 * its field (8px), and a hint between them is spaced the same; the fields of one row, with a hint that sits in the row,
 * start on one top edge; and nothing runs past the viewport or out of the form. A label's box must hug its lines, so a
 * stretched or padded label cannot stand in for the gap. Lengths are CSS pixels.
 */

export type FieldAlignmentScreen = "new" | "limits";

/** The gap identity.css gives a label and its field (`label + :is(input, textarea, select)`). */
const GAP_PX = 8;
const TOLERANCE_PX = 1;

interface ScreenSpec {
  /** The form whose fields are measured. */
  readonly form: string;
  /** What one row of the form's grids holds: its fields, and on Spending limits the hint and the note that sit in a row. */
  readonly cells: string;
  /** Fieldsets whose legend labels one field, as Part of labels its choices. */
  readonly legends: string | null;
}

const SCREENS: Readonly<Record<FieldAlignmentScreen, ScreenSpec>> = {
  new: { form: "form.new-form", cells: ".field", legends: "fieldset.tree-field" },
  limits: { form: "form.limits-form", cells: ".limits-field, .limits-hint, .limits-none", legends: null },
};

/** A label, or a legend, and the field it names. */
interface LabelMeasure {
  readonly name: string;
  /** Whether the field follows the label in the same container. When false, nothing else here is measured. */
  readonly reached: boolean;
  /** From the label's bottom to the next element's top, down to the field: label to field, or label to hint to field. */
  readonly gaps: readonly number[];
  readonly lines: number;
  /** The label box's height less its lines' height. Null when its line height is not a length. */
  readonly slack: number | null;
  /** The label's left edge less the field's. */
  readonly offset: number;
}

/** One row of one grid: the cells that share its track, with their top edges and their fields' top edges. */
interface RowMeasure {
  readonly members: readonly string[];
  readonly tops: readonly number[];
  readonly fieldTops: readonly number[];
}

interface PageAlignment {
  readonly screen: string | null;
  readonly found: boolean;
  readonly innerWidth: number;
  readonly scrollWidth: number;
  readonly labels: readonly LabelMeasure[];
  readonly rows: readonly RowMeasure[];
  /** Labels, fields and cells whose box leaves the viewport or the form, by name. */
  readonly outside: readonly string[];
}

/**
 * Checks the screen as it is now, at the viewport the caller set. Throws on any miss, naming each with its numbers;
 * otherwise returns one line per check made. The caller has navigated and waited for the screen to be ready.
 */
export async function assertFieldAlignment(page: Page, screen: FieldAlignmentScreen, viewportWidth: number): Promise<readonly string[]> {
  await page.evaluate(async () => {
    await document.fonts.ready;
    const timeout = Promise.withResolvers<void>();
    setTimeout(timeout.resolve, 3000);
    await Promise.race([
      Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => undefined))),
      timeout.promise,
    ]);
  });
  const measured = (await page.evaluate(alignmentInPage, SCREENS[screen])) as PageAlignment;
  const at = `${screen} at ${viewportWidth}px`;
  const px = (value: number): string => `${value.toFixed(1)}px`;
  const misses: string[] = [];
  const lines: string[] = [];

  if (measured.screen !== screen) misses.push(`the page shows ${measured.screen ?? "no screen"}, not ${screen}`);
  if (measured.innerWidth !== viewportWidth) misses.push(`the viewport is ${measured.innerWidth}px wide, not ${viewportWidth}px`);
  if (!measured.found) misses.push(`no ${SCREENS[screen].form} on the page`);
  lines.push(`${at}: the page shows ${screen} in a ${measured.innerWidth}px viewport`);

  // Every label sits above its field, 8px apart, on its left edge, and its box is its lines.
  const labels = measured.labels;
  const gaps = labels.flatMap((label) => label.gaps);
  for (const label of labels) {
    if (!label.reached) {
      misses.push(`${label.name}: its field does not follow its label`);
      continue;
    }
    for (const gap of label.gaps) {
      if (Math.abs(gap - GAP_PX) > TOLERANCE_PX) misses.push(`${label.name}: ${px(gap)} between its label and its field, not ${GAP_PX}px`);
    }
    if (label.slack !== null && Math.abs(label.slack) > TOLERANCE_PX) misses.push(`${label.name}: the label's box differs from its ${label.lines} line(s) by ${px(label.slack)}`);
    if (Math.abs(label.offset) > TOLERANCE_PX) misses.push(`${label.name}: the label starts ${px(label.offset)} from its field's left edge`);
  }
  if (labels.length === 0) misses.push("no label and field to measure");
  const wrapped = labels.filter((label) => label.lines > 1);
  lines.push(gaps.length === 0
    ? `${at}: no label-to-field gap measured`
    : `${at}: ${labels.length} labels each above their field: gaps ${px(Math.min(...gaps))} to ${px(Math.max(...gaps))} (${gaps.length} measured, ${GAP_PX}px within ${TOLERANCE_PX}px), on the field's left edge, each box its lines`);
  lines.push(wrapped.length === 0
    ? `${at}: no label wraps`
    : `${at}: ${wrapped.length} wrapped label(s) measured: ${wrapped.map((label) => `${label.name} (${label.lines} lines)`).join(", ")}`);

  // The fields of a row start on one top edge. Only a row with two or more fields has an edge to line up: a one-column
  // screen has none, and the line below says so rather than comparing a row with itself.
  const spread = (values: readonly number[]): number => (values.length === 0 ? 0 : Math.max(...values) - Math.min(...values));
  const shared = measured.rows.filter((row) => row.members.length > 1);
  for (const row of shared) {
    if (spread(row.tops) > TOLERANCE_PX) misses.push(`row ${row.members.join(", ")}: top edges ${row.tops.map(px).join(", ")} differ by ${px(spread(row.tops))}`);
  }
  if (measured.rows.length === 0) misses.push("no row of fields to measure");
  const lowered = shared.filter((row) => spread(row.fieldTops) > TOLERANCE_PX);
  lines.push(shared.length === 0
    ? `${at}: no two fields share a row at this width, so no row is checked`
    : `${at}: ${shared.length} of ${measured.rows.length} rows have fields side by side, and their top edges are equal (largest difference ${px(Math.max(...shared.map((row) => spread(row.tops))))})${
      lowered.length === 0 ? "" : `; a wrapped label lowers its own field in ${lowered.map((row) => `${row.members.join(", ")} (by ${px(spread(row.fieldTops))})`).join("; ")}`}`);

  // Nothing runs past the viewport or out of the form.
  const overflow = measured.scrollWidth - measured.innerWidth;
  if (overflow > 0.5) misses.push(`horizontal overflow: the page is ${measured.scrollWidth}px wide in a ${measured.innerWidth}px viewport`);
  for (const name of measured.outside) misses.push(`${name} runs out of the viewport or the form`);
  lines.push(`${at}: no horizontal overflow (page ${measured.scrollWidth}px in ${measured.innerWidth}px), every label and field inside the form`);

  if (misses.length > 0) throw new Error(`Field alignment missed on ${at}:\n${misses.map((miss) => `- ${miss}`).join("\n")}`);
  return lines;
}

/** Runs in the page. It takes no outer variables, so Playwright can serialise it whole. */
function alignmentInPage(spec: ScreenSpec): PageAlignment {
  const shown = (element: Element): boolean => {
    if (element.closest("[hidden]") !== null) return false;
    for (let child: Element = element, parent = element.parentElement; parent; child = parent, parent = parent.parentElement) {
      if (parent.tagName === "DETAILS" && !(parent as HTMLDetailsElement).open && !(child.tagName === "SUMMARY" && child.parentElement === parent)) return false;
    }
    if (element.getClientRects().length === 0) return false;
    const style = getComputedStyle(element);
    return style.visibility !== "hidden" && style.display !== "none";
  };
  const isField = (element: Element): boolean =>
    element instanceof HTMLSelectElement || element instanceof HTMLTextAreaElement || (element instanceof HTMLInputElement && !["radio", "checkbox", "hidden"].includes(element.type));
  const round = (value: number): number => Math.round(value * 100) / 100;
  const nameOf = (element: Element): string => {
    const field = isField(element) ? element : element.querySelector("input:not([type=radio]):not([type=checkbox]), select, textarea");
    return field?.id || element.id || element.className;
  };
  /** Lines a label's text sits on, and its box's height less theirs. */
  const linesOf = (label: Element): { lines: number; slack: number | null } => {
    const range = document.createRange();
    range.selectNodeContents(label);
    const lines = new Set(Array.from(range.getClientRects(), (rect) => Math.round(rect.top))).size;
    const lineHeight = parseFloat(getComputedStyle(label).lineHeight);
    return { lines, slack: Number.isFinite(lineHeight) ? round(label.getBoundingClientRect().height - lines * lineHeight) : null };
  };
  /** The label, what is shown between it and its field, and the gaps down the stack. Null when the field does not follow. */
  const stackGaps = (label: Element, field: Element): number[] | null => {
    const stack: Element[] = [label];
    let at = label.nextElementSibling;
    for (; at !== null && at !== field; at = at.nextElementSibling) if (shown(at)) stack.push(at);
    if (at !== field) return null;
    stack.push(field);
    return stack.slice(1).map((element, index) => round(element.getBoundingClientRect().top - (stack[index] as Element).getBoundingClientRect().bottom));
  };

  const form = document.querySelector(spec.form);
  const screen = document.querySelector("main")?.dataset["screen"] ?? null;
  const base = { screen, innerWidth, scrollWidth: document.documentElement.scrollWidth };
  if (form === null) return { ...base, found: false, labels: [], rows: [], outside: [] };

  const labels: LabelMeasure[] = [];
  const named: Element[] = [];
  for (const label of Array.from(form.querySelectorAll("label[for]"))) {
    const field = document.getElementById((label as HTMLLabelElement).htmlFor);
    if (!shown(label) || field === null || !form.contains(field) || !isField(field) || !shown(field)) continue;
    const gaps = stackGaps(label, field);
    labels.push({ name: field.id, reached: gaps !== null, gaps: gaps ?? [], ...linesOf(label), offset: round(label.getBoundingClientRect().left - field.getBoundingClientRect().left) });
    named.push(label, field);
  }
  for (const fieldset of spec.legends === null ? [] : Array.from(form.querySelectorAll(spec.legends))) {
    const legend = fieldset.querySelector(":scope > legend");
    const field = legend === null ? null : Array.from(fieldset.children).find((child) => child !== legend && shown(child)) ?? null;
    if (legend === null || field === null || !shown(legend)) continue;
    const gaps = stackGaps(legend, field);
    labels.push({ name: `legend "${(legend.textContent ?? "").trim()}"`, reached: gaps !== null, gaps: gaps ?? [], ...linesOf(legend), offset: round(legend.getBoundingClientRect().left - field.getBoundingClientRect().left) });
    named.push(legend, field);
  }

  // Rows: each grid's cells by the track they share. A cell starts a new row once it starts below the row's lowest bottom.
  const cells = Array.from(form.querySelectorAll(spec.cells)).filter(shown);
  const rows: RowMeasure[] = [];
  for (const parent of new Set(cells.map((cell) => cell.parentElement))) {
    const inGrid = cells.filter((cell) => cell.parentElement === parent).map((cell) => ({ cell, box: cell.getBoundingClientRect() })).sort((a, b) => a.box.top - b.box.top);
    let row: { cell: Element; box: DOMRect }[] = [];
    const close = () => {
      if (row.length === 0) return;
      const fieldTop = (cell: Element): number[] => {
        const field = isField(cell) ? cell : cell.querySelector("input:not([type=radio]):not([type=checkbox]), select, textarea");
        return field !== null && shown(field) ? [round(field.getBoundingClientRect().top)] : [];
      };
      rows.push({ members: row.map(({ cell }) => nameOf(cell)), tops: row.map(({ box }) => round(box.top)), fieldTops: row.flatMap(({ cell }) => fieldTop(cell)) });
      row = [];
    };
    for (const item of inGrid) {
      if (row.length > 0 && item.box.top >= Math.max(...row.map(({ box }) => box.bottom)) - 0.5) close();
      row.push(item);
    }
    close();
  }

  const formBox = form.getBoundingClientRect();
  const outside = [...new Set([...named, ...cells])].filter((element) => {
    const box = element.getBoundingClientRect();
    return box.left < Math.max(0, formBox.left) - 0.5 || box.right > Math.min(innerWidth, formBox.right) + 0.5;
  }).map(nameOf);
  return { ...base, found: true, labels, rows, outside };
}
