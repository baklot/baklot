import { validateTreatment } from "../../../../../core/src/studio/documents/treatment.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import type { StudioStageModule } from "./generic.ts";

export const stage: StudioStageModule = {
 async made({ primary, madeBy }) {
  if (primary === null || madeBy === null) return { kind: "nothing" };
  const treatment = validateTreatment(primary.content);
  if (!treatment.valid) throw new StateValueIntegrityError("the treatment does not match its document schema");
  return {
   kind: "document", madeBy,
   blocks: treatment.value.text.split(/\r?\n[ \t]*\r?\n(?:[ \t]*\r?\n)*/)
    .filter((text) => text.trim().length > 0).map((text) => ({ type: "read" as const, text })),
  };
 },
};
