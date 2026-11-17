import type { StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { studioInviteeIndexPath } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";
import type { StudioConfig } from "./config.ts";
import { normalizeEmail } from "./identity.ts";

export async function studioStandingOf(config: StudioConfig, db: Pick<StateDatabase, "get">, email: string): Promise<"owner" | "member"> {
  const normalized = normalizeEmail(email);
  return config.accounts.includes(normalized) || await db.get(studioInviteeIndexPath(normalized)) === null ? "owner" : "member";
}
