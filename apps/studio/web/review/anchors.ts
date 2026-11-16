/**
 * Pinning a note to a line of a document, to the words selected on one line, to a still, or to part of a picture (L-F
 * 7.2), and what a pinned note's anchor still points at (7.3). The page never invents an anchor: every value comes from
 * attributes the stage page drew from the server's view. A picture that can be pinned to is an `img` with
 * `data-anchor-artifact`, `data-anchor-revision` and `data-anchor-digest`; a line is an element with `data-line-path`,
 * `data-artifact` and `data-revision` whose text is the line's. A line's path is the JSON pointer of its text in the
 * stored document (`/lines/<index>/text`), so its number is the index plus one; a range is string offsets in that text.
 */

import type { StudioNoteAnchor, StudioStageNote, StudioStageView } from "../api.ts";
import { h } from "../dom.ts";
import { NOT_PINNED } from "../player/words.ts";

export const PIN_TO_PART = "Pin a note to part of this picture";
export const DRAW_HINT = "Drag over the part your note is about. With a keyboard: arrows move the box, Shift and arrows resize it, Enter pins it.";
export const CLEAR = "Clear";
export const PART_OF_THE_PICTURE = "Part of the picture";
export function lineChoice(line: number, text: string): string {
  return `Line ${line}: ${[...text].slice(0, 40).join("")}`;
}
export function selectedWordsChoice(line: number): string {
  return `The words you selected on line ${line}`;
}
export function stillChoice(label: string): string {
  return `The still for ${label}`;
}
export function partOfTheStill(label: string): string {
  return `Part of the still for ${label}`;
}
export function stillPointsAt(current: number): string {
  return `Version ${current} still shows what this points at.`;
}
export function pointsAtChanged(current: number): string {
  return `What this points at changed in version ${current}.`;
}

type RegionAnchor = Extract<StudioNoteAnchor, { readonly kind: "region" }>;
type LineAnchor = Extract<StudioNoteAnchor, { readonly kind: "line" }>;

/** A region drawn on a picture and pinned, waiting for its note: its anchor and the words of its `Pin it to` choice. */
export interface PendingRegion {
  readonly anchor: RegionAnchor;
  readonly words: string;
}

/** One option of the composer's `Pin it to`: its value in the select, its words and the anchor it sends. */
export interface PinChoice {
  readonly value: string;
  readonly words: string;
  readonly anchor: StudioNoteAnchor | null;
}

/** What was typed in the composer and the choice it was to be pinned to, kept while the stage is read again. */
export interface ComposerDraft {
  readonly body: string;
  readonly chosen: string;
}

const ARTIFACT_ID = /^[a-z][a-z0-9-]*(\/[A-Za-z0-9][A-Za-z0-9._~-]*)*$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const STILL = /^shot-still\/([A-Za-z0-9][A-Za-z0-9._~-]*)\/[1-9][0-9]*$/;
const LINE_PATH = /^\/lines\/(0|[1-9][0-9]*)\/text$/;
/** How far one arrow press moves or resizes the box, as a share of the picture. */
const STEP = 0.02;
const MOVES: Readonly<Record<string, readonly [number, number]>> = { ArrowLeft: [-STEP, 0], ArrowRight: [STEP, 0], ArrowUp: [0, -STEP], ArrowDown: [0, STEP] };

interface Picture {
  readonly artifact: { readonly artifactId: string; readonly revision: number; readonly digest: string };
  /** The shot of a still (`shot-still/<shot>/<n>`), else null. */
  readonly shot: string | null;
}

interface Line {
  readonly artifactId: string;
  readonly path: string;
  readonly revision: number;
  readonly number: number;
  readonly text: string;
}

interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

const drafts = new Map<string, ComposerDraft>();
let pickers = 0;

function revisionOf(value: string | null): number | null {
  const revision = Number(value);
  return value !== null && Number.isSafeInteger(revision) && revision >= 1 ? revision : null;
}

function pictureOf(image: Element): Picture | null {
  const artifactId = image.getAttribute("data-anchor-artifact") ?? "";
  const revision = revisionOf(image.getAttribute("data-anchor-revision"));
  const digest = image.getAttribute("data-anchor-digest") ?? "";
  if (!ARTIFACT_ID.test(artifactId) || revision === null || !DIGEST.test(digest)) return null;
  return { artifact: { artifactId, revision, digest }, shot: STILL.exec(artifactId)?.[1] ?? null };
}

function lineOf(element: Element): Line | null {
  const path = element.getAttribute("data-line-path") ?? "";
  const artifactId = element.getAttribute("data-artifact") ?? "";
  const revision = revisionOf(element.getAttribute("data-revision"));
  const index = LINE_PATH.exec(path)?.[1];
  if (index === undefined || !ARTIFACT_ID.test(artifactId) || revision === null) return null;
  return { artifactId, path, revision, number: Number(index) + 1, text: element.textContent ?? "" };
}

/** The words a person selected inside one line, as a line anchor with that line's number; null for any other selection. */
export function lineAnchorOf(selection: Selection | null): { readonly anchor: LineAnchor; readonly line: number } | null {
  if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  const start = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
  const holder = start?.closest("[data-line-path]") ?? null;
  if (holder === null || !holder.contains(range.endContainer)) return null;
  const line = lineOf(holder);
  if (line === null) return null;
  const offset = (container: Node, at: number): number => {
    const before = document.createRange();
    before.selectNodeContents(holder);
    before.setEnd(container, at);
    return before.toString().length;
  };
  let from = offset(range.startContainer, range.startOffset);
  let to = offset(range.endContainer, range.endOffset);
  while (from < to && /\s/.test(line.text.charAt(from))) from += 1;
  while (to > from && /\s/.test(line.text.charAt(to - 1))) to -= 1;
  if (from >= to) return null;
  return { anchor: { kind: "line", artifactId: line.artifactId, path: line.path, range: { from, to }, revision: line.revision }, line: line.number };
}

/**
 * The options of the composer's `Pin it to` on this page, in order: Not pinned, each line of a document, the words
 * selected on one line, each still, and the region drawn on a picture. `chosen` is the option the composer starts on.
 */
export function pinChoices(page: ParentNode, pending: PendingRegion | null): { readonly choices: readonly PinChoice[]; readonly chosen: string } {
  const choices: PinChoice[] = [{ value: "none", words: NOT_PINNED, anchor: null }];
  for (const element of Array.from(page.querySelectorAll("[data-line-path]"))) {
    const line = lineOf(element);
    if (line === null || line.text === "") continue;
    choices.push({ value: `line ${line.path}`, words: lineChoice(line.number, line.text), anchor: { kind: "line", artifactId: line.artifactId, path: line.path, range: { from: 0, to: line.text.length }, revision: line.revision } });
  }
  const selected = lineAnchorOf(document.getSelection());
  if (selected !== null) choices.push({ value: "words", words: selectedWordsChoice(selected.line), anchor: selected.anchor });
  const stills = new Set<string>();
  for (const image of Array.from(page.querySelectorAll("img[data-anchor-artifact]"))) {
    const picture = pictureOf(image);
    if (picture === null || picture.shot === null || stills.has(picture.artifact.artifactId)) continue;
    stills.add(picture.artifact.artifactId);
    choices.push({ value: `still ${picture.artifact.artifactId}`, words: stillChoice(picture.shot), anchor: { kind: "object", objectId: picture.shot, digest: picture.artifact.digest } });
  }
  if (pending !== null) choices.push({ value: "region", words: pending.words, anchor: pending.anchor });
  return { choices, chosen: pending !== null ? "region" : selected !== null ? "words" : "none" };
}

/**
 * Whether what a note points at still holds, shown only when the stage's current version is not the one the note was
 * made on (7.3). Null when the server says nothing about it.
 */
export function bindingLine(view: StudioStageView, note: StudioStageNote): HTMLElement | null {
  if (note.pointsAt === null || view.version === null || view.version === note.madeOn) return null;
  return h("p", { class: "note-binding" }, note.pointsAt === "same" ? stillPointsAt(view.version) : pointsAtChanged(view.version));
}

/** Keeps what was typed in the composer while the stage is read again after it changed. */
export function keepComposerDraft(view: StudioStageView, draft: ComposerDraft): void {
  drafts.set(`${view.productionId}\n${view.stage.id}`, draft);
}

/** What was typed in the composer before the stage was read again, once; null when nothing was kept. */
export function takeComposerDraft(view: StudioStageView): ComposerDraft | null {
  const key = `${view.productionId}\n${view.stage.id}`;
  const draft = drafts.get(key) ?? null;
  drafts.delete(key);
  return draft;
}

/** The part of an image the picture fills, in viewport pixels: its content box, less the margins `object-fit` leaves. */
function pictureRect(image: HTMLImageElement): { readonly left: number; readonly top: number; readonly width: number; readonly height: number } {
  const rect = image.getBoundingClientRect();
  const style = getComputedStyle(image);
  const px = (value: string): number => Number.parseFloat(value) || 0;
  let left = rect.left + px(style.borderLeftWidth) + px(style.paddingLeft);
  let top = rect.top + px(style.borderTopWidth) + px(style.paddingTop);
  let width = image.clientWidth - px(style.paddingLeft) - px(style.paddingRight);
  let height = image.clientHeight - px(style.paddingTop) - px(style.paddingBottom);
  const fit = style.objectFit;
  if ((fit === "contain" || fit === "scale-down") && image.naturalWidth > 0 && image.naturalHeight > 0 && width > 0 && height > 0) {
    const scale = Math.min(width / image.naturalWidth, height / image.naturalHeight, fit === "scale-down" ? 1 : Number.POSITIVE_INFINITY);
    const shownWidth = image.naturalWidth * scale;
    const shownHeight = image.naturalHeight * scale;
    left += (width - shownWidth) / 2;
    top += (height - shownHeight) / 2;
    width = shownWidth;
    height = shownHeight;
  }
  return { left, top, width, height };
}

function clampBox(box: Box): Box {
  const width = Math.min(1, Math.max(STEP, box.width));
  const height = Math.min(1, Math.max(STEP, box.height));
  return { x: Math.min(1 - width, Math.max(0, box.x)), y: Math.min(1 - height, Math.max(0, box.y)), width, height };
}

/**
 * The picker under one picture. `Pin a note to part of this picture` lays a surface over the picture with a box in its
 * middle; a drag draws the box and pins it on release, the arrows move it, Shift and the arrows resize it, and Enter pins
 * it. Escape, or the button again, stops drawing and leaves nothing behind. A pinned box stays drawn until `Clear`.
 */
function regionPicker(image: HTMLImageElement, picture: Picture, pinned: (region: PendingRegion) => void, cleared: () => void): HTMLElement {
  pickers += 1;
  const id = `region-${pickers}`;
  const start = h("button", { type: "button", class: "quiet", id: `${id}-start`, "data-action": "region-start", "aria-pressed": "false" }, PIN_TO_PART);
  const clear = h("button", { type: "button", class: "quiet", "data-action": "region-clear" }, CLEAR);
  const box = h("div", { class: "region-box" });
  const surface = h("div", { class: "region-surface", role: "application", "aria-labelledby": `${id}-start`, "aria-describedby": `${id}-hint` }, box);
  const hint = h("p", { class: "hint region-hint", id: `${id}-hint` }, DRAW_HINT);
  const toolbar = h("div", { class: "toolbar" }, start);
  const picker = h("div", { class: "region-pick" }, toolbar);
  let region: Box | null = null;
  let drawing = false;
  let from: { readonly x: number; readonly y: number } | null = null;

  // The surface lies over the picture, placed from the picker, which follows the image and is the surface's container.
  const place = (): void => {
    const shown = pictureRect(image);
    const base = picker.getBoundingClientRect();
    surface.style.setProperty("left", `${shown.left - base.left}px`);
    surface.style.setProperty("top", `${shown.top - base.top}px`);
    surface.style.setProperty("width", `${shown.width}px`);
    surface.style.setProperty("height", `${shown.height}px`);
  };
  const watch = new ResizeObserver(place);
  const draw = (): void => {
    if (region === null) return;
    box.style.setProperty("left", `${region.x * 100}%`);
    box.style.setProperty("top", `${region.y * 100}%`);
    box.style.setProperty("width", `${region.width * 100}%`);
    box.style.setProperty("height", `${region.height * 100}%`);
  };
  /** Takes the surface, the box, the hint and Clear away. */
  const remove = (): void => {
    const wasPinned = region !== null && !drawing;
    watch.disconnect();
    surface.remove();
    hint.remove();
    clear.remove();
    region = null;
    drawing = false;
    from = null;
    start.setAttribute("aria-pressed", "false");
    if (wasPinned) cleared();
  };
  const begin = (): void => {
    remove();
    region = { x: 0.375, y: 0.375, width: 0.25, height: 0.25 };
    drawing = true;
    surface.classList.remove("is-pinned");
    surface.tabIndex = 0;
    picker.prepend(surface);
    toolbar.append(clear);
    picker.append(hint);
    start.setAttribute("aria-pressed", "true");
    watch.observe(image);
    place();
    draw();
    surface.focus({ preventScroll: true });
  };
  const pin = (): void => {
    if (region === null || !drawing) return;
    const round = (value: number): number => Math.round(value * 10_000) / 10_000;
    drawing = false;
    from = null;
    surface.classList.add("is-pinned");
    surface.tabIndex = -1;
    hint.remove();
    start.setAttribute("aria-pressed", "false");
    pinned({
      anchor: { kind: "region", frame: 0, x: round(region.x), y: round(region.y), width: round(region.width), height: round(region.height), artifact: picture.artifact },
      words: picture.shot === null ? PART_OF_THE_PICTURE : partOfTheStill(picture.shot),
    });
  };

  start.addEventListener("click", () => {
    if (drawing) {
      remove();
      start.focus();
    } else {
      begin();
    }
  });
  clear.addEventListener("click", () => {
    remove();
    start.focus();
  });
  picker.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !drawing) return;
    event.preventDefault();
    event.stopPropagation();
    remove();
    start.focus();
  });
  surface.addEventListener("keydown", (event) => {
    if (!drawing || region === null) return;
    const move = MOVES[event.key];
    if (move !== undefined) {
      event.preventDefault();
      const [dx, dy] = move;
      region = clampBox(event.shiftKey ? { ...region, width: region.width + dx, height: region.height + dy } : { ...region, x: region.x + dx, y: region.y + dy });
      draw();
    } else if (event.key === "Enter") {
      event.preventDefault();
      pin();
    }
  });
  const pointAt = (event: PointerEvent): { readonly x: number; readonly y: number } => {
    const rect = surface.getBoundingClientRect();
    return { x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)), y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)) };
  };
  const spanning = (a: { readonly x: number; readonly y: number }, b: { readonly x: number; readonly y: number }): Box => ({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) });
  surface.addEventListener("pointerdown", (event) => {
    if (!drawing || event.button !== 0) return;
    event.preventDefault();
    surface.setPointerCapture(event.pointerId);
    from = pointAt(event);
  });
  surface.addEventListener("pointermove", (event) => {
    if (from === null) return;
    region = spanning(from, pointAt(event));
    draw();
  });
  surface.addEventListener("pointerup", (event) => {
    if (from === null) return;
    const span = spanning(from, pointAt(event));
    from = null;
    if (span.width < STEP || span.height < STEP) return;
    region = span;
    draw();
    pin();
  });
  surface.addEventListener("pointercancel", () => {
    from = null;
  });
  return picker;
}

/**
 * Adds a region picker under each picture on the page that can be pinned to. `pinned` receives a region pinned with its
 * words; `cleared` is called when a pinned region is taken away.
 */
export function attachRegionPickers(page: ParentNode, pinned: (region: PendingRegion) => void, cleared: () => void): void {
  for (const image of Array.from(page.querySelectorAll("img[data-anchor-artifact]"))) {
    const picture = pictureOf(image);
    if (picture !== null && image instanceof HTMLImageElement) image.after(regionPicker(image, picture, pinned, cleared));
  }
}
