import type { Transition } from "../../../../../core/src/studio/documents/transition.ts";
import type { StudioChangeRules } from "./types.ts";

export function neighbouringShots(order: readonly string[] | null | undefined, from: string, to: string): boolean {
 const index = order?.indexOf(from) ?? -1;
 return index >= 0 && order?.[index + 1] === to;
}

export const rules: StudioChangeRules = {
 identities: [],
 check({ after, reads }) {
  const transition = after as unknown as Transition;
  if (!reads.shotOrder) return { code: "unsupported", detail: "shot order is unavailable at bridges" };
  if (!neighbouringShots(reads.shotOrder, transition.from, transition.to)) {
   return { code: "out_of_scope", detail: `${transition.from} and ${transition.to} must be neighbouring shots in plan order at bridges`, pointer: "/to" };
  }
  if (transition.method === "generated_bridge" && !transition.prompt?.trim()) {
   return { code: "out_of_scope", detail: "a generated bridge needs a prompt at bridges", pointer: "/prompt" };
  }
  return null;
 },
};
