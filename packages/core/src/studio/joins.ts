import type { TransitionIntent } from "./documents/transition-intent.ts";
import { TRANSITION_EFFECT_KINDS } from "./documents/transition-intent.ts";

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

export type StudioTransitionEffectKind = (typeof TRANSITION_EFFECT_KINDS)[number];
/** A timeline transition the hosted renderers can draw, or null for one they cannot (an effect with no known kind, or with no frames). */
export type StudioRenderableJoin =
  | { readonly method: "cut"; readonly frames: 0 }
  | { readonly method: "dissolve"; readonly frames: number }
  | { readonly method: "effect"; readonly effect: StudioTransitionEffectKind; readonly frames: number };

export function studioRenderableJoin(transition: { readonly method: string; readonly frames: number; readonly effect?: { readonly kind: string } | undefined }): StudioRenderableJoin | null {
  if (transition.method === "cut") return transition.frames === 0 ? { method: "cut", frames: 0 } : null;
  if (!Number.isSafeInteger(transition.frames) || transition.frames < 1) return null;
  if (transition.method === "dissolve") return { method: "dissolve", frames: transition.frames };
  const effect = TRANSITION_EFFECT_KINDS.find((kind) => kind === transition.effect?.kind);
  return transition.method === "effect" && effect !== undefined ? { method: "effect", effect, frames: transition.frames } : null;
}

/** The frames a timeline transition overlaps the shots on either side: a dissolve and a drawn effect overlap by their frames, a cut by none. */
export function studioTransitionOverlap(transition: { readonly method: string; readonly frames: number }): number {
  return transition.method === "cut" ? 0 : transition.frames;
}
