import { validateTreatment } from "../../../../../core/src/studio/documents/treatment.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import { studioNothingMade } from "../stage-view.ts";
import type { StudioStageModule } from "./generic.ts";

export const stage: StudioStageModule = {
 async made(ctx) {
  const { madeBy } = ctx;
  const content = ctx.effective?.content ?? ctx.primary?.content;
  if (content === undefined || madeBy === null) return studioNothingMade();
  const treatment = validateTreatment(content);
  if (!treatment.valid) throw new StateValueIntegrityError("the treatment does not match its document schema");
  return {
   kind: "document", madeBy,
   blocks: treatment.value.text.split(/\r?\n[ \t]*\r?\n(?:[ \t]*\r?\n)*/)
    .filter((text) => text.trim().length > 0).map((text) => ({ type: "read" as const, text })),
  };
 },
};
