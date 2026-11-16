import type { DirectionBook } from "../../../../../core/src/studio/documents/direction-book.ts";
import { isStudioShotTypeId } from "../shot-type-ids.ts";
import type { StudioChangeRules } from "./types.ts";

export const rules: StudioChangeRules = {
 identities: [],
 check({ after }) {
  const id = (after as unknown as DirectionBook).shotTypes.find((value) => !isStudioShotTypeId(value));
  return id === undefined ? null : { code: "unsupported", detail: `unknown shot type ${JSON.stringify(id)}`, pointer: "/shotTypes" };
 },
};
