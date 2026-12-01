import type { StudioRenderableJoin } from "../../../../../core/src/studio/joins.ts";
import { createRationalTime, type OtioTransition } from "../../../../../assembly/src/otio/schema.ts";

/**
 * How a join that overlaps its neighbours is written in an OTIO picture track: the clips on either side are shortened by the
 * transition's in and out offsets (`joinOffsets`), and one Transition between them names how it draws. A dissolve is the SMPTE
 * dissolve. An effect has no portable meaning, so it is a custom transition that names the effect (the assembly export does the
 * same, otio/convert.ts), and a tool that reads it back sees the same frames and the same effect.
 */
export function joinOffsets(frames: number): { readonly inOffset: number; readonly outOffset: number } {
  const inOffset = Math.floor(frames / 2);
  return { inOffset, outOffset: frames - inOffset };
}

export function otioJoinTransition(join: Exclude<StudioRenderableJoin, { readonly method: "cut" }>, fps: number): OtioTransition {
  const { inOffset, outOffset } = joinOffsets(join.frames);
  const name = join.method === "dissolve" ? "dissolve" : join.effect;
  return {
    OTIO_SCHEMA: "Transition.1", name, ...(join.method === "dissolve" ? {} : { metadata: { backlot: { effect: join.effect } } }),
    transition_type: join.method === "dissolve" ? "SMPTE_Dissolve" : "Custom_Transition",
    in_offset: createRationalTime(inOffset, fps), out_offset: createRationalTime(outOffset, fps),
  };
}
