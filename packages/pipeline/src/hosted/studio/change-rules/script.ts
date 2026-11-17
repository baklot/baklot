import type { Script } from "../../../../../core/src/studio/documents/script.ts";
import type { StudioChangeRules } from "./types.ts";

export const rules: StudioChangeRules = {
 identities: [{ array: "/scenes", key: "id" }, { array: "/lines", key: "id" }],
 check({ before, after, reads }) {
  const previous = before === null ? null : before as unknown as Script;
  for (const line of (after as unknown as Script).lines) {
   const old = previous?.lines.find((item) => item.id === line.id);
   if (old?.hold !== undefined && line.hold !== undefined && old.hold.id !== line.hold.id) {
    return { code: "out_of_scope", detail: `the hold id of line ${line.id} cannot be changed` };
   }
   if (!reads.beatIds.has(line.beatId)) return { code: "unsupported", detail: `line ${line.id} names beat ${line.beatId}, which is not in the beat map` };
  }
  return null;
 },
};
