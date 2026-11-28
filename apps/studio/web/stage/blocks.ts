import { uploadStudioRecording, type StudioBlock } from "../api.ts";
import { h } from "../dom.ts";
import { recordingRefusal } from "../refusals.ts";
import { linkedLine } from "./head.ts";
import { recordsBlock } from "./records.ts";

/** One row of a record: what it is on the left, the fact on the right (the mock's `.rule`). */
export function ruleRow(label: string, value: Node | string): HTMLElement {
  return h("div", { class: "rule" }, h("strong", null, label), h("div", null, value));
}

/** The only colour a block carries into a style: `#RRGGBB`, as the server sends it. */
const HEX_COLOUR = /^#[0-9A-Fa-f]{6}$/;

/**
 * Sets a colour the server sent as a custom property, through the CSSOM because the page's policy refuses style
 * attributes. A value that is not `#RRGGBB` is not set, so nothing but a colour reaches a style.
 */
function withColour<T extends HTMLElement>(element: T, property: string, hex: string): T {
  if (HEX_COLOUR.test(hex)) element.style.setProperty(property, hex);
  return element;
}

/**
 * The ink for text on a colour: black or white, whichever has the higher contrast with it by the WCAG formula. One of
 * the two always holds at least 4.58 to 1, so a swatch's name and value read at both ends of any palette.
 */
function inkOn(hex: string): "dark" | "light" {
  const linear = (offset: number): number => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * linear(1) + 0.7152 * linear(3) + 0.0722 * linear(5);
  return (luminance + 0.05) / 0.05 >= 1.05 / (luminance + 0.05) ? "dark" : "light";
}

/** A real raster on one allowed background in the grading surround. */
export function markFigure(image: HTMLImageElement, background: string, caption: string): HTMLElement {
  image.classList.add("mark-picture");
  return h("figure", { class: "viewer mark-figure" },
    withColour(h("div", { class: "mark-plate" }, image), "--mark-ground", background),
    h("figcaption", { class: "viewer-caption" }, caption));
}

/**
 * The generic blocks every stage can show: `rows`, `read`, `heading`, `list`, `quote`, `points` and `table`, and a client's
 * `mark` and `swatches`. A block of any other type belongs to the module of the stage that makes it and is drawn there;
 * here it is null.
 */
export function genericBlock(block: StudioBlock): HTMLElement | null {
  switch (block.type) {
    case "rows":
      return h("div", { class: "rules" }, block.rows.map(([label, value]) => ruleRow(label, value)));
    case "read":
      return h("p", { class: "read" }, linkedLine(block.text, block.links ?? []));
    case "heading":
      return h("h3", { class: "made-heading" }, block.text);
    case "list":
      return h("ul", { class: "made-list" }, block.items.map((item) => h("li", null, item)));
    case "quote":
      return h("blockquote", { class: "read read-lg made-quote" }, block.text);
    case "points":
      return h("ol", { class: "read-points" }, block.items.map(([lead, text]) => h("li", null, h("p", null, h("strong", null, lead)), text === "" ? null : h("p", { class: "read" }, text))));
    case "uploads":
      return h("div", { class: "rules" }, block.items.map((item) => {
        const status = h("p", { class: "read", role: "status" }, item.line);
        if (item.action === null) return ruleRow(item.label, status);
        const input = h("input", { type: "file", accept: item.accept.join(","), hidden: true });
        const button = h("button", { type: "button" }, item.action === "add" ? "Add the file" : "Replace the file");
        button.addEventListener("click", () => input.click());
        input.addEventListener("change", () => {
          const file = input.files?.[0];
          if (file === undefined) return;
          void (async () => {
            button.disabled = true;
            status.textContent = "Sending the file.";
            try {
              const bytes = await file.arrayBuffer();
              const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
              const hex = Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
              const record = await uploadStudioRecording(`${item.path}${hex}`, bytes, file.type);
              const ordinal = typeof record.artifactId === "string" ? /^recording\/[^/]+\/([1-9][0-9]*)$/.exec(record.artifactId) : null;
              const version = ordinal === null ? record.revision : Number(ordinal[1]);
              if (!Number.isSafeInteger(version) || version < 1) throw new Error("invalid revision");
              status.textContent = `Added as version ${version}.`;
            } catch (error) {
              status.textContent = recordingRefusal(error);
            } finally {
              button.disabled = false;
              input.value = "";
            }
          })();
        });
        return ruleRow(item.label, h("div", null, status, button, input));
      }));
    case "table":
      return h(
        "div",
        { class: "scrolltable" },
        h(
          "table",
          { class: "ledger" },
          h("thead", null, h("tr", null, block.head.map((cell) => h("th", { scope: "col" }, cell)))),
          h("tbody", null, block.rows.map((row) => h("tr", null, row.map((cell, index) => h("td", { "data-label": block.head[index] ?? "" }, cell))))),
        ),
      );
    case "source":
      // References and Fact check (the mock's `sourceRows`): each source its own record, in the order the server sent them. A
      // supporting passage is the source's own words, quoted verbatim: it carries `data-source-passage`, so the dash rule of
      // the page measure (proof/measure.ts) sets aside the dashes the source printed there, and only there.
      return h("div", { class: "source-records" }, block.entries.map((entry) => h(
        "div",
        { class: "rules", "data-source": entry.id ?? "" },
        entry.id === null ? null : ruleRow("Source", h("span", { class: "id" }, entry.id)),
        ruleRow("Claim", entry.claim),
        entry.supportingPassage === null ? null : ruleRow("Supporting passage", h("p", { class: "read", "data-source-passage": true }, entry.supportingPassage)),
        entry.useLimit === null ? null : ruleRow("Use limit", entry.useLimit),
        entry.published === null ? null : ruleRow("Published", entry.published),
        entry.note === null ? null : h("p", { class: "read" }, entry.note),
      )));
    case "sketch":
      return h("figure", { class: "viewer" },
        h("img", { src: block.media.url, alt: block.caption, "data-anchor-artifact": block.media.artifactId, "data-anchor-revision": block.media.revision, "data-anchor-digest": block.media.digest }),
        h("figcaption", { class: "viewer-caption" }, block.caption));
    case "mark":
      // The mark on its own ground in the grading surround, as a still is, its caption beneath. With no picture yet, the
      // caption alone: no empty frame.
      return block.media === null
        ? h("p", { class: "mark-absent" }, block.caption)
        : markFigure(h("img", { src: block.media.url, alt: block.caption }), block.background, block.caption);
    case "swatches":
      // Each colour as a swatch in the surround, its name and value printed on it in the ink that reads there, its use
      // beneath.
      return h(
        "ul",
        { class: "viewer swatches" },
        block.items.map((item) =>
          h(
            "li",
            { class: "swatch-item" },
            withColour(
              h("div", { class: "swatch", "data-ink": HEX_COLOUR.test(item.hex) ? inkOn(item.hex) : null }, h("span", { class: "swatch-name" }, item.name), h("span", { class: "swatch-hex" }, item.hex)),
              "--swatch-colour",
              item.hex,
            ),
            h("p", { class: "swatch-use" }, item.use),
          ),
        ),
      );
    case "records":
      return recordsBlock(block);
    default:
      return null;
  }
}
