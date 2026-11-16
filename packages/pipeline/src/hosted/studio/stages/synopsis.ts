import { validateSynopsis } from "../../../../../core/src/studio/documents/synopsis.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import { studioNothingMade } from "../stage-view.ts";
import type { StudioStageModule } from "./generic.ts";

export const stage: StudioStageModule = {
 async made(ctx) {
  const { madeBy } = ctx;
  const content = ctx.effective?.content ?? ctx.primary?.content;
  if (content === undefined || madeBy === null) return studioNothingMade();
  const synopsis = validateSynopsis(content);
  if (!synopsis.valid) throw new StateValueIntegrityError("the synopsis does not match its document schema");
  return { kind: "document", madeBy, blocks: [{ type: "read", text: synopsis.value.text }] };
 },
};
