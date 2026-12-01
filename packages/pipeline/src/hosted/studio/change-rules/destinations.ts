import type { Destinations } from "../../../../../core/src/studio/documents/destinations.ts";
import type { StudioChangeRules } from "./types.ts";

export const rules: StudioChangeRules = {
 identities: [],
 operationRestrictions: { "/destinations/{key}": ["set", "remove"] },
 check({ after, reads }) {
  const destinations = after as unknown as Destinations;
  for (const [key, destination] of Object.entries(destinations.destinations)) {
   for (const id of destination.deliverables) {
    if (!Object.hasOwn(reads.deliverables?.outputs ?? {}, `master/${id}`))
     return { code: "out_of_scope", detail: "The destination names a deliverable outside the accepted deliverables.", pointer: `/destinations/${key}/deliverables` };
   }
  }
  return null;
 },
};
