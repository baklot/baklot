import type { StateDatabase } from "../production-state.ts";
import { assertStudioAccessCurrent, StudioAccessRefused, type StudioAccess } from "./access.ts";

/**
 * The database a member's prepare writes through. Every transaction re-checks the member's access inside it, so a member
 * revoked after the access check writes nothing. A non-member access refuses before its transaction body runs.
 */
export function memberFencedDatabase(fenced: StateDatabase, member: StudioAccess): StateDatabase {
  return {
    ...fenced,
    transaction: (body) => fenced.transaction(async (tx) => {
      if (member.viewer.kind !== "member") throw new StudioAccessRefused();
      await assertStudioAccessCurrent(tx, member);
      return body(tx);
    }),
  };
}
