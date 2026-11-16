import { validateClaims } from "../../../../../core/src/studio/documents/claims.ts";
import { validateReferences } from "../../../../../core/src/studio/documents/references.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import { readStudioArtifact } from "../artifact-store.ts";
import type { StudioStageModule } from "./generic.ts";

export const stage: StudioStageModule = {
 async made({ rt, address, primary, madeBy }) {
  if (primary === null || madeBy === null) return { kind: "nothing" };
  const claims = validateClaims(primary.content);
  if (!claims.valid) throw new StateValueIntegrityError("the claims do not match their document schema");
  const artifact = await readStudioArtifact(rt.db, { ...address, artifactId: "references" });
  const references = artifact === null ? null : validateReferences(artifact.content);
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
