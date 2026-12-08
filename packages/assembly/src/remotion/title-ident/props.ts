import type { RemotionCompositionProps } from "../types.ts";
import { contrastRatio } from "../contrast.ts";

/**
 * The title ident: the first or last few seconds of a piece made for a client. The client's mark,
 * an optional line and a background. This module holds the props contract, its validator, and the
 * pure timing, motion and layout the composition draws from.
 *
 * Props come from two documents. The ident document (`contracts/studio/documents/ident.schema.json`)
 * gives the placement, the length in frames, the frame rate, the line, which mark and which
 * background. The brand document (`brand.schema.json`) gives that mark (its picture, the
 * backgrounds it may sit on, its smallest width and its clear space) and the palette. The picture
 * arrives as its own bytes in a data URI, the brand's vector or its raster, because a render loads
 * nothing from the network. The brand states its clear space in words; these props carry it as a
 * number of mark heights, set by whoever reads those words.
 *
 * Nothing here invents a word, a colour or a mark: the only words drawn are the ident's line, every
 * colour drawn is the palette's, and the mark is the brand's picture, drawn whole. Each error names
 * its field.
 */

export const TITLE_IDENT_COMPOSITION_ID = "title-ident";
/** The ident document's bounds (`ident.schema.json`); the test holds them equal. */
export const TITLE_IDENT_MIN_FRAMES = 1;
export const TITLE_IDENT_MAX_FRAMES = 900;
export const TITLE_IDENT_FPS = [24, 25, 30] as const;
export const TITLE_IDENT_PLACEMENTS = ["open", "close"] as const;
export const TITLE_IDENT_LINE_MAX_CHARS = 80;
/** The most clear space a brand may ask for here, in heights of the mark. */
const TITLE_IDENT_MAX_CLEAR_SPACE = 4;
/** The least contrast the line is set at against its background: WCAG 2.1 AA for text. */
const TITLE_IDENT_LINE_MIN_CONTRAST = 4.5;

export type TitleIdentFps = (typeof TITLE_IDENT_FPS)[number];
export type TitleIdentPlacement = (typeof TITLE_IDENT_PLACEMENTS)[number];

export interface TitleIdentColour {
  readonly name: string;
  readonly hex: string;
}

export interface TitleIdentMark {
  /** The brand mark the ident names (`props.markId` in the ident document). */
  readonly id: string;
  /** The mark's vector or raster as `data:image/svg+xml;base64,...` or `data:image/png;base64,...`. */
  readonly picture: string;
  /** The palette names the brand allows behind this mark. */
  readonly backgrounds: readonly string[];
  /** The brand's smallest width for the mark, in pixels of the frame. */
  readonly minWidthPx: number;
  /** The brand's clear space on every side of the mark, in heights of the mark's picture. */
  readonly clearSpaceHeights: number;
}

export interface TitleIdentProps {
  /** `open` starts a piece and gives way to it; `close` ends one and holds to the last frame. */
  readonly placement: TitleIdentPlacement;
  readonly durationFrames: number;
  readonly fps: TitleIdentFps;
  /** The ident's line, or null for an ident with none. */
  readonly line: string | null;
  /** The palette name the whole frame is filled with. */
  readonly background: string;
  readonly palette: readonly TitleIdentColour[];
  readonly mark: TitleIdentMark;
}

type Json = RemotionCompositionProps[string];

const KEYS = ["placement", "durationFrames", "fps", "line", "background", "palette", "mark"] as const;
const MARK_KEYS = ["id", "picture", "backgrounds", "minWidthPx", "clearSpaceHeights"] as const;
const COLOUR_KEYS = ["name", "hex"] as const;
const HEX = /^#[0-9A-F]{6}$/;
const PICTURE_MESSAGE = "must be the mark's picture as a data:image/svg+xml or data:image/png base64 URI";

function fail(path: string, message: string): never {
  throw new Error(`${path} ${message}`);
}

function object(value: Json | undefined, path: string, keys: readonly string[]): Readonly<Record<string, Json>> {
  if (value === null || value === undefined || typeof value !== "object" || Array.isArray(value)) fail(path, "must be an object");
  const source = value as Readonly<Record<string, Json>>;
  for (const key of Object.keys(source)) {
    if (!keys.includes(key)) fail(`${path}.${key}`, "is not part of the title-ident contract");
  }
  return source;
}

function list(value: Json | undefined, path: string): readonly Json[] {
  if (!Array.isArray(value)) fail(path, "must be an array");
  return value as readonly Json[];
}

function name(value: Json | undefined, path: string): string {
  if (typeof value !== "string" || value.trim().length === 0) fail(path, "must be a non-empty string");
  return value;
}

function integer(value: Json | undefined, path: string, minimum: number, maximum: number): number {
  if (typeof value !== "number" || !Number.isInteger(value)) fail(path, "must be an integer");
  if (value < minimum || value > maximum) fail(path, `must be from ${minimum} to ${maximum}`);
  return value;
}

export interface TitleIdentPicture {
  readonly kind: "svg" | "png";
  /** For a PNG its width and height in pixels; for an SVG the size its viewBox or its width and height give. */
  readonly width: number;
  readonly height: number;
}

const PICTURE_URI = /^data:image\/(svg\+xml|png);base64,([A-Za-z0-9+/]+={0,2})$/;
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10] as const;
/** Anything in an SVG that names a file or an address outside the SVG itself. */
const SVG_OUTSIDE = /\bhref\s*=\s*["']\s*(?!#|data:)[^"'\s]|url\(\s*["']?\s*(?!#|data:)[^"'\s)]|@import\b/i;
const SVG_ROOT = /<svg\b([^>]*)>/i;
const SVG_VIEWBOX = /(?:^|\s)viewBox\s*=\s*["']([^"']*)["']/i;
const SVG_WIDTH = /(?:^|\s)width\s*=\s*["']\s*([0-9]*\.?[0-9]+)\s*(?:px)?\s*["']/i;
const SVG_HEIGHT = /(?:^|\s)height\s*=\s*["']\s*([0-9]*\.?[0-9]+)\s*(?:px)?\s*["']/i;

function bytesOf(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/**
 * The kind and size of a mark's picture, read from its own bytes. Throws, saying why, unless the
 * picture is a PNG or an SVG that states its size and names nothing outside itself.
 */
export function titleIdentPicture(picture: string): TitleIdentPicture {
  const match = PICTURE_URI.exec(picture);
  const base64 = match?.[2];
  if (!match || base64 === undefined || base64.length % 4 !== 0) throw new Error(PICTURE_MESSAGE);
  if (match[1] === "png") {
    // The signature and the IHDR chunk that must follow it are the first 24 bytes, 32 base64 characters.
    const head = base64.length >= 32 ? bytesOf(base64.slice(0, 32)) : new Uint8Array(0);
    const isPng = head.length >= 24
      && PNG_SIGNATURE.every((byte, index) => head[index] === byte)
      && String.fromCharCode(head[12]!, head[13]!, head[14]!, head[15]!) === "IHDR";
    if (!isPng) throw new Error("is not a PNG: it has no PNG signature and header");
    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const width = view.getUint32(16);
    const height = view.getUint32(20);
    if (width === 0 || height === 0) throw new Error("is a PNG with no pixels");
    return { kind: "png", width, height };
  }
  let svg: string;
  try {
    svg = new TextDecoder("utf-8", { fatal: true }).decode(bytesOf(base64));
  } catch {
    throw new Error("is not an SVG: its bytes are not UTF-8 text");
  }
  const root = SVG_ROOT.exec(svg)?.[1];
  if (root === undefined) throw new Error("is not an SVG: it has no svg element");
  if (SVG_OUTSIDE.test(svg)) throw new Error("names a file or an address outside itself, which a render never loads");
  const viewBox = SVG_VIEWBOX.exec(root)?.[1];
  if (viewBox !== undefined) {
    const parts = viewBox.trim().split(/[\s,]+/).map(Number);
    const width = parts[2];
    const height = parts[3];
    if (parts.length !== 4 || !parts.every(Number.isFinite) || width === undefined || height === undefined || width <= 0 || height <= 0) {
      throw new Error("is an SVG whose viewBox does not give a positive width and height");
    }
    return { kind: "svg", width, height };
  }
  const width = Number(SVG_WIDTH.exec(root)?.[1]);
  const height = Number(SVG_HEIGHT.exec(root)?.[1]);
  if (!(width > 0) || !(height > 0)) throw new Error("is an SVG that states its size with neither a viewBox nor a width and height in pixels");
  return { kind: "svg", width, height };
}

/** The hex of the palette colour `colourName`. The validator has already proved it is there. */
export function titleIdentHex(props: Pick<TitleIdentProps, "palette">, colourName: string): string {
  const entry = props.palette.find((colour) => colour.name === colourName);
  if (!entry) throw new Error(`the palette has no colour named ${colourName}`);
  return entry.hex;
}

/**
 * The colour the line is set in: of the palette's other colours, the one that reads best on the
 * background, the earlier one when two read the same. Null for an ident with no line.
 */
export function titleIdentLineColour(props: Pick<TitleIdentProps, "palette" | "background" | "line">): TitleIdentColour | null {
  if (props.line === null) return null;
  const ground = titleIdentHex(props, props.background);
  let best: TitleIdentColour | null = null;
  let bestRatio = 0;
  for (const colour of props.palette) {
    if (colour.name === props.background) continue;
    const ratio = contrastRatio(colour.hex, ground);
    if (ratio > bestRatio) {
      best = colour;
      bestRatio = ratio;
    }
  }
  return best;
}

/** Throws, naming the field, unless the props can be drawn exactly as given and as the brand allows. */
export function validateTitleIdentProps(props: RemotionCompositionProps): TitleIdentProps {
  const source = object(props, "props", KEYS);
  const placement = source["placement"];
  if (placement !== "open" && placement !== "close") fail("props.placement", "must be open or close");
  const durationFrames = integer(source["durationFrames"], "props.durationFrames", TITLE_IDENT_MIN_FRAMES, TITLE_IDENT_MAX_FRAMES);
  const fps = source["fps"];
  if (fps !== 24 && fps !== 25 && fps !== 30) fail("props.fps", "must be 24, 25 or 30");

  const palette = list(source["palette"], "props.palette").map((value, index): TitleIdentColour => {
    const entry = object(value, `props.palette[${index}]`, COLOUR_KEYS);
    const colourName = name(entry["name"], `props.palette[${index}].name`);
    const hex = entry["hex"];
    if (typeof hex !== "string" || !HEX.test(hex)) fail(`props.palette[${index}].hex`, "must be a colour written #RRGGBB in capitals");
    return { name: colourName, hex };
  });
  if (palette.length === 0) fail("props.palette", "must hold at least one colour");
  const names = new Set<string>();
  palette.forEach((colour, index) => {
    if (names.has(colour.name)) fail(`props.palette[${index}].name`, `repeats ${colour.name}`);
    names.add(colour.name);
  });
  const background = name(source["background"], "props.background");
  if (!names.has(background)) fail("props.background", `names ${background}, which is not in the palette`);

  const markSource = object(source["mark"], "props.mark", MARK_KEYS);
  const id = name(markSource["id"], "props.mark.id");
  const picture = markSource["picture"];
  if (typeof picture !== "string") fail("props.mark.picture", PICTURE_MESSAGE);
  try {
    titleIdentPicture(picture);
  } catch (error) {
    fail("props.mark.picture", error instanceof Error ? error.message : String(error));
  }
  const backgrounds = list(markSource["backgrounds"], "props.mark.backgrounds").map((value, index) => name(value, `props.mark.backgrounds[${index}]`));
  if (backgrounds.length === 0) fail("props.mark.backgrounds", "must name at least one background");
  backgrounds.forEach((value, index) => {
    if (!names.has(value)) fail(`props.mark.backgrounds[${index}]`, `names ${value}, which is not in the palette`);
  });
  if (!backgrounds.includes(background)) fail("props.background", `is not a background mark ${id} may sit on`);
  const minWidthPx = integer(markSource["minWidthPx"], "props.mark.minWidthPx", 1, Number.MAX_SAFE_INTEGER);
  const clearSpaceHeights = markSource["clearSpaceHeights"];
  if (typeof clearSpaceHeights !== "number" || !Number.isFinite(clearSpaceHeights) || clearSpaceHeights < 0 || clearSpaceHeights > TITLE_IDENT_MAX_CLEAR_SPACE) {
    fail("props.mark.clearSpaceHeights", `must be a number of mark heights from 0 to ${TITLE_IDENT_MAX_CLEAR_SPACE}`);
  }

  const lineSource = source["line"];
  let line: string | null = null;
  if (lineSource !== null) {
    if (typeof lineSource !== "string" || lineSource.trim().length === 0) fail("props.line", "must hold words, or be null for an ident without a line");
    if ([...lineSource].length > TITLE_IDENT_LINE_MAX_CHARS) fail("props.line", `must be at most ${TITLE_IDENT_LINE_MAX_CHARS} characters`);
    if (/[\u0000-\u001f\u007f]/.test(lineSource)) fail("props.line", "must be one line, with no control characters");
    line = lineSource;
  }

  const result: TitleIdentProps = {
    placement,
    durationFrames,
    fps,
    line,
    background,
    palette,
    mark: { id, picture, backgrounds, minWidthPx, clearSpaceHeights },
  };
  if (line !== null) {
    const ink = titleIdentLineColour(result);
    if (ink === null || contrastRatio(ink.hex, titleIdentHex(result, background)) < TITLE_IDENT_LINE_MIN_CONTRAST) {
      fail("props.line", `cannot be set: no colour in the palette reads at ${TITLE_IDENT_LINE_MIN_CONTRAST} to 1 on ${background}`);
    }
  }
  return result;
}

/**
 * Refuses a shot that would play the ident at another length or frame rate than its document gives:
 * its timing is counted in its own frames, so the shot that carries it must be exactly as long, in a
 * film at the same rate.
 */
export function assertTitleIdentShot(
  props: Pick<TitleIdentProps, "durationFrames" | "fps">,
  video: { readonly fps: number; readonly durationInFrames: number },
): void {
  if (video.fps !== props.fps) {
    throw new Error(`title-ident is made at ${props.fps} frames a second and its film runs at ${video.fps}`);
  }
  if (video.durationInFrames !== props.durationFrames) {
    throw new Error(`title-ident is ${props.durationFrames} frames long and its shot is ${video.durationInFrames}`);
  }
}

/** A run of frames: an arrival is at rest from `to`; an exit is gone on `to`. */
export interface TitleIdentSpan {
  readonly from: number;
  readonly to: number;
}

export interface TitleIdentTiming {
  /** The ident's last frame. */
  readonly last: number;
  /** Too short for its motion: drawn at rest on every frame, still and complete. */
  readonly still: boolean;
  /** The mark comes up and into focus; it has fully arrived, at rest, from `to`. */
  readonly markIn: TitleIdentSpan;
  readonly lineIn: TitleIdentSpan | null;
  /** An opening ident gives way to its piece: everything goes down to the background by its last frame. */
  readonly out: TitleIdentSpan | null;
}

/** Each movement in seconds; frames follow the ident's own rate. */
const ARRIVE_SECONDS = 0.9;
/** The line starts when the mark is this far into its arrival. */
const LINE_AFTER = 0.6;
const LINE_SECONDS = 0.6;
/** The least time everything holds at rest before an opening ident gives way, or a closing one ends. */
const HOLD_SECONDS = 1;
const OUT_SECONDS = 0.6;

export function titleIdentTiming(props: Pick<TitleIdentProps, "placement" | "durationFrames" | "fps" | "line">): TitleIdentTiming {
  const last = props.durationFrames - 1;
  const arrive = Math.max(1, Math.round(ARRIVE_SECONDS * props.fps));
  const lineFrom = Math.round(LINE_AFTER * arrive);
  const lineIn = props.line === null ? null : { from: lineFrom, to: lineFrom + Math.max(1, Math.round(LINE_SECONDS * props.fps)) };
  const landed = Math.max(arrive, lineIn?.to ?? 0);
  const out = Math.max(1, Math.round(OUT_SECONDS * props.fps));
  const needed = landed + Math.round(HOLD_SECONDS * props.fps) + (props.placement === "open" ? out + 1 : 0);
  if (props.durationFrames < needed) {
    const now = { from: 0, to: 0 };
    return { last, still: true, markIn: now, lineIn: props.line === null ? null : now, out: null };
  }
  return { last, still: false, markIn: { from: 0, to: arrive }, lineIn, out: props.placement === "open" ? { from: last - out, to: last } : null };
}

/** Where everything stands on one frame. Pure: the same timing and frame give the same state. */
export interface TitleIdentState {
  /** How much of the mark is exposed: 0, not there, to 1. */
  readonly markExposure: number;
  /** How sharp the mark is: 0, as soft as the focus pull starts, to 1, in focus. */
  readonly markFocus: number;
  /** The mark's scale against its size at rest; never below 1. */
  readonly markScale: number;
  readonly lineExposure: number;
  /** How much of its rise the line still has to make: 1 to 0, at rest. */
  readonly lineRise: number;
}

/** The mark is fully exposed this far into its arrival; it pulls into focus over all of it. */
const EXPOSED_AT = 0.75;
/** The lens breathes as it pulls focus: the mark settles from this much larger, never smaller. */
const BREATH = 0.02;
/** How far an opening ident's mark goes out of focus as it gives way. */
const OUT_FOCUS = 0.5;

const easeOut = (t: number): number => 1 - (1 - t) ** 3;
const easeIn = (t: number): number => t ** 3;
const easeInOut = (t: number): number => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2);
const round4 = (value: number): number => Math.round(value * 10000) / 10000;

function progress(frame: number, span: TitleIdentSpan): number {
  if (span.to <= span.from) return frame >= span.to ? 1 : 0;
  return Math.min(1, Math.max(0, (frame - span.from) / (span.to - span.from)));
}

export function titleIdentStateAt(timing: TitleIdentTiming, frame: number): TitleIdentState {
  const at = Math.min(timing.last, Math.max(0, Math.floor(frame)));
  const mark = progress(at, timing.markIn);
  const line = timing.lineIn ? progress(at, timing.lineIn) : 0;
  const gone = timing.out ? easeIn(progress(at, timing.out)) : 0;
  return {
    markExposure: round4(easeOut(Math.min(1, mark / EXPOSED_AT)) * (1 - gone)),
    markFocus: round4(easeInOut(mark) * (1 - OUT_FOCUS * gone)),
    markScale: round4(1 + BREATH * (1 - easeOut(mark))),
    lineExposure: timing.lineIn ? round4(easeOut(line) * (1 - gone)) : 0,
    lineRise: timing.lineIn ? round4(1 - easeOut(line)) : 0,
  };
}

export interface TitleIdentBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface TitleIdentLine {
  /** The line's own words on one row, or broken at one space onto two. */
  readonly rows: readonly string[];
  readonly fontPx: number;
  readonly rowHeightPx: number;
  /** The first row's top: below the mark's clear space. */
  readonly top: number;
  readonly colour: TitleIdentColour;
}

export interface TitleIdentLayout {
  readonly width: number;
  readonly height: number;
  /** The frame's shorter side: the unit sizes and motion are scaled by. */
  readonly unit: number;
  /** The title-safe area everything drawn sits inside. */
  readonly safe: TitleIdentBox;
  /** The mark's picture at rest. */
  readonly mark: TitleIdentBox;
  /** The mark grown by its clear space: inside the frame, and nothing else drawn in it. */
  readonly clear: TitleIdentBox;
  readonly line: TitleIdentLine | null;
}

/** The width `text` takes when set in the line face at `fontPx`. */
export type TitleIdentMeasure = (text: string, fontPx: number) => number;

/** The title-safe area: the frame less a twentieth on every side. */
const SAFE_INSET = 0.05;
/** The mark's picture covers this share of the square on the frame's shorter side, before the brand's rules and the frame bound it. */
const MARK_AREA = 0.09;
const LINE_SIZE = 0.036;
const LINE_LEAST_SIZE = 0.022;
const LINE_LEADING = 1.2;
/**
 * The longest a row may run: four fifths of the frame's width, inside the title-safe area with room to
 * spare, and never more than this many shorter sides, so a wide frame does not stretch a line out.
 */
const LINE_MEASURE_OF_WIDTH = 0.8;
const LINE_MEASURE = 1.2;
/** A line this close to fitting stays on one row, set a little smaller, rather than break. */
const LINE_SHRINK = 0.85;
/** The least space between the mark and the line, in line sizes, when the clear space asks for less. */
const LINE_GAP = 0.6;

function setLine(text: string, frame: { readonly width: number; readonly height: number }, unit: number, measureTo: number, measure: TitleIdentMeasure): { readonly rows: readonly string[]; readonly fontPx: number } {
  const base = LINE_SIZE * unit;
  const fit = (rows: readonly string[], size: number): { readonly rows: readonly string[]; readonly fontPx: number } => {
    // Sizes are kept to hundredths of a pixel, rounded down, so they never run past the measure.
    let fontPx = Math.floor(size * 100) / 100;
    const widest = Math.max(...rows.map((row) => measure(row, fontPx)));
    if (widest > measureTo) fontPx = Math.floor(((fontPx * measureTo) / widest) * 100) / 100;
    if (fontPx < LINE_LEAST_SIZE * unit) {
      throw new Error(`props.line cannot be set at a readable size in a ${frame.width} by ${frame.height} frame`);
    }
    return { rows, fontPx };
  };
  const whole = measure(text, base);
  if (whole <= measureTo) return fit([text], base);
  if (whole * LINE_SHRINK <= measureTo) return fit([text], (base * measureTo) / whole);
  let best: { readonly rows: readonly string[]; readonly width: number } | null = null;
  for (let at = text.indexOf(" "); at > 0; at = text.indexOf(" ", at + 1)) {
    const rows = [text.slice(0, at), text.slice(at + 1)];
    if (rows.some((row) => row.trim().length === 0)) continue;
    const width = Math.max(...rows.map((row) => measure(row, base)));
    if (best === null || width < best.width) best = { rows, width };
  }
  const chosen = best ?? { rows: [text], width: whole };
  return fit(chosen.rows, chosen.width <= measureTo ? base : (base * measureTo) / chosen.width);
}

/**
 * Where the mark and the line sit in a frame of this size. The mark is drawn as large as the
 * composition draws marks, smaller only where its clear space, the line and the title-safe area
 * must still fit, and never below the brand's smallest width; a raster is never drawn wider than its
 * own pixels. The mark and the line are centred together; the line sits outside the mark's clear
 * space. Throws, saying why, when the brand's rules cannot all be held in this frame.
 */
export function titleIdentLayout(props: TitleIdentProps, frame: { readonly width: number; readonly height: number }, measure: TitleIdentMeasure): TitleIdentLayout {
  const { width, height } = frame;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`title-ident cannot be drawn in a ${width} by ${height} frame`);
  }
  const unit = Math.min(width, height);
  const safe: TitleIdentBox = { x: SAFE_INSET * width, y: SAFE_INSET * height, width: (1 - 2 * SAFE_INSET) * width, height: (1 - 2 * SAFE_INSET) * height };
  const picture = titleIdentPicture(props.mark.picture);
  const aspect = picture.width / picture.height;
  const clearSpace = props.mark.clearSpaceHeights;
  const set = props.line === null ? null : setLine(props.line, frame, unit, Math.min(LINE_MEASURE_OF_WIDTH * width, LINE_MEASURE * unit), measure);
  const rowHeightPx = set ? LINE_LEADING * set.fontPx : 0;
  const block = set ? set.rows.length * rowHeightPx : 0;
  const gapOf = (markHeight: number): number => (set ? Math.max(clearSpace * markHeight, LINE_GAP * set.fontPx) : 0);
  const groupOf = (markHeight: number): number => markHeight + (set ? gapOf(markHeight) + block : 0);
  const widest = picture.kind === "png" ? picture.width : Number.POSITIVE_INFINITY;
  const fits = (markWidth: number): boolean => {
    const markHeight = markWidth / aspect;
    const group = groupOf(markHeight);
    const top = (height - group) / 2;
    return markWidth <= widest
      && markWidth <= safe.width
      && markWidth + 2 * clearSpace * markHeight <= width
      && group <= safe.height
      && top - clearSpace * markHeight >= 0
      && top + markHeight + clearSpace * markHeight <= height;
  };
  const least = props.mark.minWidthPx;
  if (least > widest) {
    throw new Error(`props.mark.picture is ${picture.width} pixels wide, narrower than mark ${props.mark.id}'s smallest width of ${least} pixels`);
  }
  if (!fits(least)) {
    throw new Error(`mark ${props.mark.id} cannot be drawn at its smallest width of ${least} pixels with its clear space${set ? " and the line" : ""} inside a ${width} by ${height} frame`);
  }
  let markWidth = Math.max(least, Math.round(unit * Math.sqrt(MARK_AREA * aspect)));
  if (!fits(markWidth)) {
    let fitting = least;
    let failing = markWidth;
    while (failing - fitting > 1) {
      const middle = Math.floor((fitting + failing) / 2);
      if (fits(middle)) fitting = middle;
      else failing = middle;
    }
    markWidth = fitting;
  }
  const markHeight = markWidth / aspect;
  const top = (height - groupOf(markHeight)) / 2;
  const space = clearSpace * markHeight;
  const mark: TitleIdentBox = { x: (width - markWidth) / 2, y: top, width: markWidth, height: markHeight };
  const colour = titleIdentLineColour(props);
  return {
    width,
    height,
    unit,
    safe,
    mark,
    clear: { x: mark.x - space, y: top - space, width: markWidth + 2 * space, height: markHeight + 2 * space },
    line: set && colour ? { rows: set.rows, fontPx: set.fontPx, rowHeightPx, top: top + markHeight + gapOf(markHeight), colour } : null,
  };
}
