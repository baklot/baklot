import { validateCast } from "../../../../../core/src/studio/documents/cast.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import { studioNothingMade } from "../stage-view.ts";
import type { StudioStageModule } from "./generic.ts";

export const stage: StudioStageModule = {
 async made(ctx) {
  const content = ctx.effective?.content ?? ctx.primary?.content ?? null;
  if (content == null || ctx.madeBy === null) return studioNothingMade();
  const cast = validateCast(content);
  if (!cast.valid) throw new StateValueIntegrityError("the cast does not match its document schema");
  return {
   kind: "document", madeBy: ctx.madeBy, blocks: [{
    type: "rows",
    rows: cast.value.members.map((member): readonly [string, string] => {
     switch (member.role) {
      case "narrator":
       return [member.name, `Narrator, voice ${member.voiceId}${member.model === undefined ? "" : ` · ${member.model}`}`];
      case "character":
       return [member.name, `Character: ${member.visualIdentity}${member.voiceDescription === undefined ? "" : ` Voice: ${member.voiceDescription}`}${member.voice?.model === undefined ? "" : ` · Voice model: ${member.voice.model}`}`];
      case "known_person": {
       const rights = [member.rightsRequired.likeness ? "likeness" : null, member.rightsRequired.voice ? "voice" : null].filter((right) => right !== null);
       return [member.name, rights.length === 0
        ? "A real person. No likeness or voice rights required."
        : `A real person. Needs ${rights.join(" and ")} rights on record.`];
      }
      case "product":
       return [member.name, "A product, shown as its recorded reference."];
     }
    }),
   }]
  };
 },
};
