import { validatePremise } from "../../../../../core/src/studio/documents/premise.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import type { StudioStageContext, StudioStageModule } from "./generic.ts";

function contentOf(ctx: StudioStageContext) {
 return ctx.primary?.content ?? null;
}

export const stage: StudioStageModule = {
 async made(ctx) {
  const content = contentOf(ctx);
  if (content == null || ctx.madeBy === null) return { kind: "nothing" };
  const premise = validatePremise(content);
  if (!premise.valid) throw new StateValueIntegrityError("the premise does not match its document schema");
  return { kind: "document", madeBy: ctx.madeBy, blocks: [{ type: "quote", text: premise.value.statement }] };
 },
};
