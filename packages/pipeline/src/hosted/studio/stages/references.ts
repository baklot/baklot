import { validateReferences } from "../../../../../core/src/studio/documents/references.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import type { StudioStageContext, StudioStageModule } from "./generic.ts";

function contentOf(ctx: StudioStageContext) {
 return ctx.primary?.content ?? null;
}

export const stage: StudioStageModule = {
 async made(ctx) {
  const content = contentOf(ctx);
  if (content == null || ctx.madeBy === null) return { kind: "nothing" };
  const references = validateReferences(content);
  if (!references.valid) throw new StateValueIntegrityError("the references do not match their document schema");
  return { kind: "document", madeBy: ctx.madeBy, blocks: [{
   type: "source",
   entries: references.value.entries.map((entry) => ({
    id: entry.id,
    claim: entry.claim,
    supportingPassage: entry.supportingPassage,
    useLimit: entry.useLimit,
    published: `${entry.location}, ${entry.revisionOrDigest}`,
    note: null,
   })),
  }] };
 },
};
