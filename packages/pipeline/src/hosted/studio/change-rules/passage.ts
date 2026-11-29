import type { Passage } from "../../../../../core/src/studio/documents/passage.ts";
import { neighbouringShots } from "./transition.ts";
import type { StudioChangeRules } from "./types.ts";

export const rules: StudioChangeRules = {
 identities: [],
 check({ after, reads }) {
  const passage = after as unknown as Passage;
  if (passage.construction !== "stitched") return null;
  if (!reads.shotOrder) return { code: "unsupported", detail: "shot order is unavailable at bridges" };
  for (let index = 1; index < passage.segments.length; index++) {
   const from = passage.segments[index - 1]!, to = passage.segments[index]!;
   if (!neighbouringShots(reads.shotOrder, from, to)) {
    return { code: "out_of_scope", detail: `${from} and ${to} must be neighbouring shots in plan order at bridges`, pointer: `/segments/${index}` };
   }
  }
  return null;
 },
};
