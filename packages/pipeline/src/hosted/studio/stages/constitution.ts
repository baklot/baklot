import { validateCanon } from "../../../../../core/src/studio/documents/canon.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import type { StudioStageContext, StudioStageModule } from "./generic.ts";

function contentOf(ctx: StudioStageContext) {
 return ctx.primary?.content ?? null;
}

export const stage: StudioStageModule = {
 async made(ctx) {
  const content = contentOf(ctx);
  if (content == null || ctx.madeBy === null) return { kind: "nothing" };
  const canon = validateCanon(content);
  if (!canon.valid) throw new StateValueIntegrityError("the canon does not match its document schema");
  return { kind: "document", madeBy: ctx.madeBy, blocks: [{
   type: "list",
   items: canon.value.entries.map((entry) => typeof entry.body.description === "string" ? entry.body.description : entry.key),
  }] };
 },
};
