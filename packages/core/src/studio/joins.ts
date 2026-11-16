import type { TransitionIntent } from "./documents/transition-intent.ts";

export type StudioJoinKind = "cut" | "dissolve" | "fade_black" | "fade_white" | "slide_left" | "slide_right" | "zoom_in";
const EFFECT_WORDS: Readonly<Record<Exclude<StudioJoinKind, "cut" | "dissolve">, string>> = {
  fade_black: "fade through black", fade_white: "fade through white", slide_left: "slide to the left",
  slide_right: "slide to the right", zoom_in: "zoom in",
};

/** The renderer's join kind and duration for a working transition. */
export function studioJoinKind(join: TransitionIntent): { kind: StudioJoinKind; frames: number } {
  if (join.method === "cut" || join.method === "dissolve") return { kind: join.method, frames: join.frames };
  const kind = join.effect?.kind;
  if (kind === undefined || !Object.hasOwn(EFFECT_WORDS, kind)) throw new Error(`unsupported transition effect: ${kind ?? "missing"}`);
  return { kind: kind as StudioJoinKind, frames: join.frames };
}

/** The plain-language player label for a working transition. */
export function studioJoinLabel(join: TransitionIntent): string {
  const { kind, frames } = studioJoinKind(join);
  const how = kind === "cut" ? "cut" : kind === "dissolve" ? `dissolve over ${frames} frames` : `${EFFECT_WORDS[kind]} over ${frames} frames`;
  let audio = "";
  if (join.audioRelation === "continuous_bed") audio = ", the music runs under it";
  if (join.audioRelation === "j_cut" || join.audioRelation === "l_cut") {
    if (join.audioOverlapFrames === undefined) throw new Error("the audio overlap is missing");
    audio = join.audioRelation === "j_cut" ? `, sound starts ${join.audioOverlapFrames} frames before the picture` : `, sound carries ${join.audioOverlapFrames} frames past the cut`;
  }
  return `${join.from} to ${join.to}: ${how}${audio}`;
}
