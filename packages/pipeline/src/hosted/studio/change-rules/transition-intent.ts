import type { TransitionIntent } from "../../../../../core/src/studio/documents/transition-intent.ts";
import { neighbouringShots } from "./transition.ts";
import type { StudioChangeRules } from "./types.ts";

export const rules: StudioChangeRules = {
 identities: [],
 check({ after, reads }) {
  const intent = after as unknown as TransitionIntent;
  if (!reads.shotOrder) return { code: "unsupported", detail: "shot order is unavailable at bridges" };
  if (!neighbouringShots(reads.shotOrder, intent.from, intent.to)) {
   return { code: "out_of_scope", detail: `${intent.from} and ${intent.to} must be neighbouring shots in plan order at bridges`, pointer: "/to" };
  }
  if (intent.method === "effect" && intent.frames < 1) {
   return { code: "out_of_scope", detail: "an effect needs at least one frame at bridges", pointer: "/frames" };
  }
  return null;
 },
};
