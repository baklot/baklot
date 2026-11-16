import { validatePremise } from "../../../../../core/src/studio/documents/premise.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import { studioNothingMade } from "../stage-view.ts";
import type { StudioStageModule } from "./generic.ts";

export const stage: StudioStageModule = {
 async made(ctx) {
  const content = ctx.effective?.content ?? ctx.primary?.content ?? null;
  if (content == null || ctx.madeBy === null) return studioNothingMade();
  const premise = validatePremise(content);
  if (!premise.valid) throw new StateValueIntegrityError("the premise does not match its document schema");
  return { kind: "document", madeBy: ctx.madeBy, blocks: [{ type: "quote", text: premise.value.statement }] };
 },
};
