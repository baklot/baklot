import { validateClaims } from "../../../../../core/src/studio/documents/claims.ts";
import { validateReferences } from "../../../../../core/src/studio/documents/references.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import { studioNothingMade } from "../stage-view.ts";
import type { StudioStageModule } from "./generic.ts";

export const stage: StudioStageModule = {
 async made(ctx) {
  const { madeBy } = ctx;
  const content = ctx.effective?.content ?? ctx.primary?.content;
  if (content === undefined || madeBy === null) return studioNothingMade();
  const claims = validateClaims(content);
  if (!claims.valid) throw new StateValueIntegrityError("the claims do not match their document schema");
  const reference = ctx.binding.artifacts.get("references");
  const references = reference?.content == null ? null : validateReferences(reference.content);
  if (references !== null && !references.valid) throw new StateValueIntegrityError("the references do not match their document schema");
  const sources = new Map(references?.valid ? references.value.entries.map((entry) => [entry.id, entry] as const) : []);
  return {
   kind: "document", madeBy,
   blocks: [{ type: "source", entries: claims.value.claims.flatMap((claim) => claim.sourceIds.map((id) => {
    const source = sources.get(id);
    return {
     id: source?.id ?? null,
     claim: claim.assertion,
     supportingPassage: source?.supportingPassage ?? null,
     useLimit: source?.useLimit ?? null,
     published: null,
     note: source === undefined ? "This claim names a source that is not in References." : null,
    };
   })) }],
  };
 },
};
