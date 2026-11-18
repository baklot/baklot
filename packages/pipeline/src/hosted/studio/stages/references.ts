import { validateReferences } from "../../../../../core/src/studio/documents/references.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import { studioNothingMade } from "../stage-view.ts";
import type { StudioStageModule } from "./generic.ts";

export const stage: StudioStageModule = {
 async made(ctx) {
  const content = ctx.effective?.content ?? ctx.primary?.content ?? null;
  if (content == null || ctx.madeBy === null) return studioNothingMade();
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
