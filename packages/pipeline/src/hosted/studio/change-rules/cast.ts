import type { Cast } from "../../../../../core/src/studio/documents/cast.ts";
import type { StudioChangeRules } from "./types.ts";

export const rules: StudioChangeRules = {
 identities: [{ array: "/members", key: "id" }],
 check({ before, after }) {
  if (before === null) return null;
  const members = (after as unknown as Cast).members;
  for (const previous of (before as unknown as Cast).members) {
   if (previous.role !== "known_person") continue;
   const current = members.find((member) => member.id === previous.id)
    ?? members.find((member) => member.role === "known_person" && member.personId === previous.personId);
   if (current === undefined) continue;
   if (current.role !== "known_person" || current.id !== previous.id || current.personId !== previous.personId
    || (previous.rightsRequired.likeness && !current.rightsRequired.likeness)
    || (previous.rightsRequired.voice && !current.rightsRequired.voice)) {
    return { code: "likeness_or_identity", detail: `the identity and rights requirements of ${previous.id} must be kept`, pointer: "/members" };
   }
  }
  return null;
 },
};
