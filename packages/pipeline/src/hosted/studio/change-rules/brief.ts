import type { Brief } from "../../../../../core/src/studio/documents/brief.ts";
import type { StudioChangeRules } from "./types.ts";

export const rules: StudioChangeRules = {
 identities: [],
 check({ before, after, reads }) {
  const established = reads.commission ?? reads.brief ?? (before as unknown as Brief | null);
  if (established === null) return null;
  const brief = after as unknown as Brief;
  return brief.form === established.form && brief.story === established.story && brief.container === established.container
   ? null : { code: "out_of_scope", detail: "set at New production" };
 },
};
