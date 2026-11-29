import type { MasterSpec } from "../../../../../core/src/studio/documents/master-spec.ts";
import type { StudioChangeRules } from "./types.ts";

export const rules: StudioChangeRules = {
 identities: [],
 check({ after, reads }) {
  const spec = after as unknown as MasterSpec;
  const output = reads.deliverables?.outputs[`master/${spec.deliverableId}`];
  if (!output || output.kind !== spec.kind) return { code: "needs_contract_change", detail: "The master must match an accepted deliverable.", pointer: "/deliverableId" };
  if (spec.kind !== "picture" || output.kind !== "picture") return null;
  if (spec.raster.width * output.resolution.height !== spec.raster.height * output.resolution.width)
   return { code: "needs_contract_change", detail: "The master shape must match the deliverable.", pointer: "/raster" };
  if (spec.fps !== output.fps) return { code: "needs_contract_change", detail: "The master frame rate must match the deliverable.", pointer: "/fps" };
  if (spec.raster.width > output.resolution.width || spec.raster.height > output.resolution.height)
   return { code: "unsupported", detail: "The master cannot be larger than the deliverable.", pointer: "/raster" };
  return null;
 },
};
