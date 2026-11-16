import { validateDeliverables } from "../../../../../core/src/studio/documents/deliverables.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import { studioNothingMade } from "../stage-view.ts";
import type { StudioStageModule } from "./generic.ts";

export const stage: StudioStageModule = {
 async made(ctx) {
  const content = ctx.effective?.content ?? ctx.primary?.content;
  if (content === undefined || ctx.madeBy === null) return studioNothingMade();
  const deliverables = validateDeliverables(content);
  if (!deliverables.valid) throw new StateValueIntegrityError("the deliverables do not match their document schema");
  const outputs = deliverables.value.outputs;
  const items = Object.keys(outputs).sort().map((key) => {
   const output = outputs[key]!;
   if (output.kind === "sound") return `The soundtrack alone, mixed for ${output.mixTarget}`;
   const picture = `Picture and sound, ${output.aspect}, ${output.resolution.width} by ${output.resolution.height} at ${output.fps} frames a second`;
   return output.framing === undefined ? picture : `${picture}, framed ${output.framing}`;
  });
  return { kind: "document", madeBy: ctx.madeBy, blocks: [{ type: "list", items }] };
 },
};
