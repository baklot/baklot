/** Picture filter graphs of the editorial renderer. Each graph is written to a file in the job directory. */

export interface GradeRgb { readonly r: number; readonly g: number; readonly b: number }
/** The one bounded filter a picture treatment holds (picture-treatment version 2). */
export interface PictureFilter {
  readonly colorbalance: { readonly shadows: GradeRgb; readonly midtones: GradeRgb; readonly highlights: GradeRgb };
  readonly eq: { readonly contrast: number; readonly brightness: number; readonly saturation: number; readonly gamma: number };
}

const fixed = (value: number): string => value.toFixed(3);
const seconds = (frames: number, fps: number): string => (frames / fps).toFixed(6);

/** The ffmpeg grade of one filter, with every number printed to three decimals. */
export function gradeFilter(filter: PictureFilter): string {
  const { shadows: s, midtones: m, highlights: h } = filter.colorbalance;
  const { contrast, brightness, saturation, gamma } = filter.eq;
  return [
    `colorbalance=rs=${fixed(s.r)}:gs=${fixed(s.g)}:bs=${fixed(s.b)}:rm=${fixed(m.r)}:gm=${fixed(m.g)}:bm=${fixed(m.b)}:rh=${fixed(h.r)}:gh=${fixed(h.g)}:bh=${fixed(h.b)}`,
    `eq=contrast=${fixed(contrast)}:brightness=${fixed(brightness)}:saturation=${fixed(saturation)}:gamma=${fixed(gamma)}`,
  ].join(",");
}

/** One picture piece: the frame size and rate are conformed, then the grade. Input `[0:v]`, output `[v]`. */
export function pieceGraph(input: { readonly width: number; readonly height: number; readonly fps: number; readonly grade: PictureFilter | null }): string {
  const { width: w, height: h, fps, grade } = input;
  return [
    `[0:v]scale=${w}:${h}:force_original_aspect_ratio=decrease`,
    `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2`,
    "setsar=1",
    `fps=${fps}`,
    ...(grade === null ? [] : [gradeFilter(grade)]),
    "format=yuv420p[v]",
  ].join(",");
}

/** The ffmpeg `xfade` transition that draws each join kind: a dissolve is the plain fade, an effect is the named one. */
const XFADE: Readonly<Record<string, string>> = {
  dissolve: "fade", fade_black: "fadeblack", fade_white: "fadewhite", slide_left: "slideleft", slide_right: "slideright", zoom_in: "zoomin",
};
export type JoinGraphKind = "dissolve" | "fade_black" | "fade_white" | "slide_left" | "slide_right" | "zoom_in";

/** A join of `frames` frames drawn as `kind`: the last frames of one shot (`[0:v]`) and the first of the next (`[1:v]`). */
export function joinGraph(input: { readonly frames: number; readonly fps: number; readonly kind: JoinGraphKind }): string {
  const transition = XFADE[input.kind];
  if (transition === undefined) throw new Error(`unknown join kind ${input.kind}`);
  return `[0:v][1:v]xfade=transition=${transition}:duration=${seconds(input.frames, input.fps)}:offset=0,format=yuv420p[v]`;
}

export interface TitleSpec {
  readonly text: string;
  readonly placement: "upper-third" | "center" | "lower-third";
  readonly face: "serif" | "sans";
  readonly size: "title" | "credit";
  readonly fromFrame: number;
  readonly toFrame: number;
}

const TITLE_Y: Readonly<Record<TitleSpec["placement"], string>> = {
  "upper-third": "h/3-text_h/2",
  center: "(h-text_h)/2",
  "lower-third": "2*h/3-text_h/2",
};
const TITLE_SIZE: Readonly<Record<TitleSpec["size"], string>> = { title: "h/12", credit: "h/24" };

/**
 * Titles drawn over the picture. The text comes from a file written beside the graph (`textfiles[i]`), so no title
 * text is ever a filter argument, and `expansion=none` keeps its characters literal.
 */
export function titlesGraph(input: {
  readonly titles: readonly TitleSpec[];
  readonly fonts: { readonly serif: string; readonly sans: string };
  readonly textfiles: readonly string[];
}): string {
  const draws = input.titles.map((title, index) => [
    `drawtext=fontfile=${input.fonts[title.face]}`,
    `textfile=${input.textfiles[index]}`,
    "expansion=none",
    `fontsize=${TITLE_SIZE[title.size]}`,
    "fontcolor=white",
    "borderw=2",
    "bordercolor=black",
    "x=(w-text_w)/2",
    `y=${TITLE_Y[title.placement]}`,
    `enable='between(n,${title.fromFrame},${title.toFrame - 1})'`,
  ].join(":"));
  return ["[0:v]" + (draws.length === 0 ? "null" : draws.join(",")), "format=yuv420p[v]"].join(",");
}
