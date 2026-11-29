import type { MasterSpec } from "../../../../../core/src/studio/documents/master-spec.ts";
import type { StudioChangeRules } from "./types.ts";
import { masterSpecConstraint } from "../delivery/master-spec-constraints.ts";

export const rules: StudioChangeRules = {
 identities: [],
 check({ after, reads }) {
  const spec = after as unknown as MasterSpec;
  const output = reads.deliverables?.outputs[`master/${spec.deliverableId}`];
  switch (masterSpecConstraint(spec, output)) {
   case "format_differs": return { code: "needs_contract_change", detail: "The master must match an accepted deliverable.", pointer: "/deliverableId" };
   case "aspect_differs": return { code: "needs_contract_change", detail: "The master shape must match the deliverable.", pointer: "/raster" };
   case "rate_differs": return { code: "needs_contract_change", detail: "The master frame rate must match the deliverable.", pointer: "/fps" };
   case "cannot_upscale": return { code: "unsupported", detail: "The master cannot be larger than the deliverable.", pointer: "/raster" };
   default: return null;
  }
 },
};
