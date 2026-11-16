import { validateCast } from "../../../../../core/src/studio/documents/cast.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import type { StudioStageContext, StudioStageModule } from "./generic.ts";

function contentOf(ctx: StudioStageContext) {
 return ctx.primary?.content ?? null;
}

export const stage: StudioStageModule = {
 async made(ctx) {
  const content = contentOf(ctx);
  if (content == null || ctx.madeBy === null) return { kind: "nothing" };
  const cast = validateCast(content);
  if (!cast.valid) throw new StateValueIntegrityError("the cast does not match its document schema");
  return { kind: "document", madeBy: ctx.madeBy, blocks: [{
   type: "rows",
   rows: cast.value.members.map((member): readonly [string, string] => {
    switch (member.role) {
     case "narrator":
      return [member.name, `Narrator, voice ${member.voiceId}`];
     case "character":
      return [member.name, `Character: ${member.visualIdentity}${member.voiceDescription === undefined ? "" : ` Voice: ${member.voiceDescription}`}`];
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
  }] };
 },
};
