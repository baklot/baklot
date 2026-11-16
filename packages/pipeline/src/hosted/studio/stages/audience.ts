import { validateAudience } from "../../../../../core/src/studio/documents/audience.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import type { StudioStageContext, StudioStageModule } from "./generic.ts";

function contentOf(ctx: StudioStageContext) {
 return ctx.primary?.content;
}

export const stage: StudioStageModule = {
 async made(ctx) {
  const content = contentOf(ctx);
  if (content === undefined || ctx.madeBy === null) return { kind: "nothing" };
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
