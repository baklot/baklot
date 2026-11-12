import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { StudioServerDeps } from "./deps.ts";
import { CONTENT_SECURITY_POLICY, compileRoutes, dispatchRequest, sendJson, type StudioRouteModule } from "./http.ts";

const healthRoutes: StudioRouteModule = [
  { method: "GET", path: "/healthz", handle: (ctx) => ctx.json(200, { status: "ok" }) },
];

/**
 * The production route table. A slice exports its route module and the owner of this file mounts it here with one
 * line. Test and probe routes never come through here; they arrive as createStudioServer's extra modules.
 */
const productionModules: readonly StudioRouteModule[] = [
  healthRoutes,
];

export type StudioRequestListener = (req: IncomingMessage, res: ServerResponse) => void;

/** Builds the request listener. Every response, including a 404, a 405, a 413 and a 500, carries the CSP of L73 and the served revision (L101). */
export function createStudioRequestListener(deps: StudioServerDeps, extraModules: readonly StudioRouteModule[] = []): StudioRequestListener {
  const compiled = compileRoutes([...productionModules, ...extraModules]);
  return (req, res) => {
    res.setHeader("content-security-policy", CONTENT_SECURITY_POLICY);
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-studio-revision", deps.config.sourceRevision);
    dispatchRequest(req, res, deps, compiled).catch(() => {
      if (res.headersSent) {
        res.end();
        return;
      }
      sendJson(res, 500, { error: "internal_error" });
    });
  };
}

/** The studio HTTP server. The caller listens; this never binds an address. */
export function createStudioServer(deps: StudioServerDeps, extraModules: readonly StudioRouteModule[] = []): Server {
  const server = createServer();
  server.on("request", createStudioRequestListener(deps, extraModules));
  return server;
}
