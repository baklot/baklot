/**
 * The workspace pages' reads and the one write they make: Team, Production settings and the three Checkpoints (L-K 4.3 and
 * 4.5). The views are the server's own types, type-only: no server code reaches the client. Removing someone is the
 * invitation route's withdrawal; this file only names it.
 */

import type { StudioTeamView } from "../../../packages/pipeline/src/hosted/studio/team.ts";
import type { StudioCheckpointId, StudioCheckpointView, StudioProductionSettingsView } from "../../../packages/pipeline/src/hosted/studio/workspace.ts";
import { getJson, postJson, timeZone } from "./api.ts";

export type { StudioCheckpointId, StudioCheckpointView, StudioProductionSettingsView, StudioTeamView };

function productionPath(productionId: string): string {
  return `/api/studio/productions/${encodeURIComponent(productionId)}`;
}

export const workspaceApi = {
  /** Team, for the owner and a delegate. Anyone else is answered 404. */
  team: (productionId: string) => getJson<StudioTeamView>(`${productionPath(productionId)}/team?tz=${encodeURIComponent(timeZone())}`),
  settings: (productionId: string) => getJson<StudioProductionSettingsView>(`${productionPath(productionId)}/settings`),
  checkpoint: (productionId: string, checkpoint: StudioCheckpointId) =>
    getJson<StudioCheckpointView>(`${productionPath(productionId)}/checkpoints/${encodeURIComponent(checkpoint)}?tz=${encodeURIComponent(timeZone())}`),
  /** Takes a person off the production: the owner's alone, and their access ends with the answer. */
  removePerson: (csrfToken: string, productionId: string, invitationId: string) =>
    postJson<{ readonly invitationId: string }>(`${productionPath(productionId)}/invitations/${encodeURIComponent(invitationId)}/withdraw`, {}, csrfToken),
};
