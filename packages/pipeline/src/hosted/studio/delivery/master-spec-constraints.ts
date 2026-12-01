import type { Deliverables } from "../../../../../core/src/studio/documents/deliverables.ts";
import type { MasterSpec } from "../../../../../core/src/studio/documents/master-spec.ts";

export function masterSpecConstraint(spec: MasterSpec, output: Deliverables["outputs"][string] | undefined): "format_differs" | "aspect_differs" | "rate_differs" | "cannot_upscale" | null {
  if (!output || output.kind !== spec.kind) return "format_differs";
  if (spec.kind !== "picture" || output.kind !== "picture") return null;
  if (spec.raster.width * output.resolution.height !== spec.raster.height * output.resolution.width) return "aspect_differs";
  if (spec.fps !== output.fps) return "rate_differs";
  if (spec.raster.width > output.resolution.width || spec.raster.height > output.resolution.height) return "cannot_upscale";
  return null;
}
