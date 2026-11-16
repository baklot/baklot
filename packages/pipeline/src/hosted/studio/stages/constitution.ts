import { validateCanon } from "../../../../../core/src/studio/documents/canon.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import { studioNothingMade } from "../stage-view.ts";
import type { StudioStageModule } from "./generic.ts";

export const stage: StudioStageModule = {
 async made(ctx) {
  const content = ctx.effective?.content ?? ctx.primary?.content ?? null;
  if (content == null || ctx.madeBy === null) return studioNothingMade();
  const canon = validateCanon(content);
  if (!canon.valid) throw new StateValueIntegrityError("the canon does not match its document schema");
  return { kind: "document", madeBy: ctx.madeBy, blocks: [{
   type: "list",
   items: canon.value.entries.map((entry) => typeof entry.body.description === "string" ? entry.body.description : entry.key),
  }] };
 },
};
