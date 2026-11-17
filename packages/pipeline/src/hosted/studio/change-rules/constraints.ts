import type { Constraints } from "../../../../../core/src/studio/documents/constraints.ts";
import type { StudioChangeRules } from "./types.ts";

export const rules: StudioChangeRules = {
 identities: [],
 check({ after, reads }) {
  const medium = reads.commission?.medium ?? reads.medium;
  return medium === null || (after as unknown as Constraints).timebase.kind === medium
   ? null : { code: "out_of_scope", detail: "the medium was set at New production", pointer: "/timebase/kind" };
 },
};
