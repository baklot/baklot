import type { Canon } from "../../../../../core/src/studio/documents/canon.ts";
import type { StudioChangeRules } from "./types.ts";

export const rules: StudioChangeRules = {
 identities: [{ array: "/entries", key: "key" }],
 operationRestrictions: { "/entries/*": ["remove"] },
 check({ before, after, reads }) {
  if (before === null) return null;
  const old = before as unknown as Canon;
  const remaining = new Set((after as unknown as Canon).entries.map((entry) => entry.key));
  for (const entry of old.entries) {
   if (!remaining.has(entry.key) && reads.shotCanonKeys.has(entry.key)) {
    const description = typeof entry.body.description === "string" ? entry.body.description : JSON.stringify(entry.body);
    return { code: "canon_conflict", detail: `a shot names ${JSON.stringify(entry.key)}: ${JSON.stringify(description)}` };
   }
  }
  return null;
 },
};
