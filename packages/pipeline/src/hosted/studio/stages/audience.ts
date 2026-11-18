import { validateAudience } from "../../../../../core/src/studio/documents/audience.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import { studioNothingMade } from "../stage-view.ts";
import type { StudioStageModule } from "./generic.ts";

export const stage: StudioStageModule = {
 async made(ctx) {
  const content = ctx.effective?.content ?? ctx.primary?.content;
  if (content === undefined || ctx.madeBy === null) return studioNothingMade();
  const audience = validateAudience(content);
  if (!audience.valid) throw new StateValueIntegrityError("the audience does not match its document schema");
  const value = audience.value;
  return {
   kind: "document",
   madeBy: ctx.madeBy,
   blocks: [{ type: "rows", rows: [
    ["Watching", value.viewer],
    ["Where", value.setting],
    ["Left with", value.experience],
   ] }],
  };
 },
};
