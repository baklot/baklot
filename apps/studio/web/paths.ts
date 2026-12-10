export const STUDIO_CLIENT_PATHS = [
  "/",
  "/signin",
  "/account/passkey",
  "/account/keys",
  "/account/providers",
  "/account/providers/:provider",
  "/account/providers/:provider/models/:model",
  "/account/prices",
  "/account/setup",
  "/account/limits",
  "/account/agents",
  "/account/checks",
  "/account/checks/:instrument/:medium",
  "/connect-agent",
  "/tools",
  "/tools/:tool",
  "/techniques/:technique",
  "/projects/:projectId",
  "/projects/:projectId/shared",
  "/projects/:projectId/shared/:type/:key",
  "/studio",
  "/studio/new",
  "/studio/archived",
  "/studio/:productionId",
  "/studio/:productionId/notes",
  "/studio/:productionId/history",
  "/studio/:productionId/invite",
  "/studio/:productionId/models-spend",
  "/studio/:productionId/operations",
  "/studio/:productionId/resume",
  "/studio/:productionId/shared",
  "/studio/:productionId/library",
  "/studio/:productionId/team",
  "/studio/:productionId/settings",
  "/studio/:productionId/checkpoints/:checkpoint",
  "/studio/:productionId/shots",
  "/studio/:productionId/shots/:shotId",
  "/studio/:productionId/:stageId",
  "/studio/:productionId/:stageId/requests/:requestId",
  "/studio/:productionId/:stageId/proposals/:proposalId",
] as const;

type StudioClientPath = (typeof STUDIO_CLIENT_PATHS)[number];

/** The quote screen's and the proposal screen's routes. Typed against the list, so a changed route fails the type check here. */
const REQUEST_ROUTE: StudioClientPath = "/studio/:productionId/:stageId/requests/:requestId";
const PROPOSAL_ROUTE: StudioClientPath = "/studio/:productionId/:stageId/proposals/:proposalId";
/** A provider's page, the one place a provider's name links to. */
const PROVIDER_ROUTE: StudioClientPath = "/account/providers/:provider";
/** A check's set of examples, the one place a row of Checks links to. */
const CHECK_SET_ROUTE: StudioClientPath = "/account/checks/:instrument/:medium";

/** A route under a stage, with its production and stage segments filled. */
function underStage(route: StudioClientPath, productionId: string, stageId: string): string {
  return route.replace(":productionId", encodeURIComponent(productionId)).replace(":stageId", encodeURIComponent(stageId));
}

/** The client address of a change request's quote, under the stage the change was asked on. */
export function requestPath(productionId: string, stageId: string, requestId: string): string {
  return underStage(REQUEST_ROUTE, productionId, stageId).replace(":requestId", encodeURIComponent(requestId));
}

/** The client address of a proposal, under the stage the change was asked on. */
export function proposalPath(productionId: string, stageId: string, proposalId: string): string {
  return underStage(PROPOSAL_ROUTE, productionId, stageId).replace(":proposalId", encodeURIComponent(proposalId));
}

/** The client address of a provider's page. */
export function providerPath(provider: string): string {
  return PROVIDER_ROUTE.replace(":provider", encodeURIComponent(provider));
}

/** The client address of a check's set of examples. */
export function checkSetPath(instrument: string, medium: string): string {
  return CHECK_SET_ROUTE.replace(":instrument", encodeURIComponent(instrument)).replace(":medium", encodeURIComponent(medium));
}

/** The owner's production filmstrip and individual shot. */
export function shotsPath(productionId: string, shotId?: string): string {
  return `/studio/${encodeURIComponent(productionId)}/shots${shotId === undefined ? "" : `/${encodeURIComponent(shotId)}`}`;
}
