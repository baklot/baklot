import { validateSynopsis } from "../../../../../core/src/studio/documents/synopsis.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import type { StudioStageModule } from "./generic.ts";

export const stage: StudioStageModule = {
 async made({ primary, madeBy }) {
  if (primary === null || madeBy === null) return { kind: "nothing" };
  const synopsis = validateSynopsis(primary.content);
  if (!synopsis.valid) throw new StateValueIntegrityError("the synopsis does not match its document schema");
  return { kind: "document", madeBy, blocks: [{ type: "read", text: synopsis.value.text }] };
 },
};
