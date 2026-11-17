import type { Directions } from "../../../../../core/src/studio/documents/directions.ts";
import type { StudioChangeRules } from "./types.ts";

export const rules: StudioChangeRules = {
 identities: [],
 check({ before, after, operations, origin }) {
  if (origin !== "agent_proposal") return null;
  const oldChoice = (before as unknown as Directions | null)?.chosen;
  const newChoice = (after as unknown as Directions).chosen;
  const changesChoice = oldChoice !== newChoice || operations.some((operation) => operation.path === "/chosen" || operation.path.startsWith("/chosen/")
   || operation.from === "/chosen" || operation.from?.startsWith("/chosen/")
   || (operation.path === "" && (newChoice !== undefined || oldChoice !== undefined)));
  return changesChoice ? { code: "authority_request", detail: "the chosen direction is the person's decision", pointer: "/chosen" } : null;
 },
};
