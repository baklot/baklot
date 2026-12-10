import type { IncomingHttpHeaders } from "node:http";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import type { StudioRuntime } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { MCP_BODY_LIMIT, type StudioContext, type StudioRouteModule } from "./http.ts";
import type { StudioAgentPrincipal, StudioAgentWorkPort } from "./agent-work-port.ts";
import { MCP_WORK_TOOLS } from "./mcp-work-tools.ts";
import { MCP_SHARED_TOOLS } from "./mcp-shared.ts";
import { MCP_CHECKS_TOOLS } from "./checks-mcp.ts";
import type { StudioChecksRuntime } from "./checks-store.ts";
import { AGENT_SCOPE, AgentAccessLost, assertAgentAccessCurrent, verifyAccessToken, type AgentAccess, type AgentProofGate } from "./oauth.ts";

const PROTOCOL_SERVER = { name: "backlot-studio", version: "1.0.0" } as const;

/** Module lists compose here so later work modules share one registry. */
export const MCP_TOOLS: readonly Tool[] = [...MCP_WORK_TOOLS.tools, ...MCP_SHARED_TOOLS.tools, ...MCP_CHECKS_TOOLS.tools];

/** The bearer token of a request, or undefined. Only `Authorization: Bearer <token>` counts; a cookie never does. */
function bearerOf(headers: IncomingHttpHeaders): string | undefined {
  const raw = headers.authorization;
  if (typeof raw !== "string") return undefined;
  const match = /^bearer ([A-Za-z0-9_-]+)$/i.exec(raw);
  return match?.[1];
}

/** The verified agent of a request, or null when it presents no live token. A session cookie is never read here. */
export async function authenticateAgent(ctx: StudioContext): Promise<AgentAccess | null> {
  const token = bearerOf(ctx.headers);
  if (token === undefined) return null;
  return verifyAccessToken(ctx.deps, token);
}

function unauthorized(ctx: StudioContext, presentedToken: boolean): void {
  const challenge = [`Bearer resource_metadata="${ctx.deps.config.publicOrigin}/.well-known/oauth-protected-resource"`, `scope="${AGENT_SCOPE}"`];
  if (presentedToken) challenge.push(`error="invalid_token"`);
  ctx.send(
    401,
    { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "www-authenticate": challenge.join(", ") },
    JSON.stringify({ error: presentedToken ? "invalid_token" : "unauthenticated" }),
  );
}

function insufficientScope(ctx: StudioContext): void {
  ctx.send(
    403,
    { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "www-authenticate": `Bearer error="insufficient_scope", scope="${AGENT_SCOPE}"` },
    JSON.stringify({ error: "insufficient_scope" }),
  );
}

/** The request the transport receives: the body and the MCP headers only. The browser's cookie and the bearer token are dropped. */
function transportRequestOf(ctx: StudioContext): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(ctx.headers)) {
    if (typeof value !== "string" || name === "cookie" || name === "authorization" || name === "host") continue;
    headers.set(name, value);
  }
  // The SDK rejects non-object arguments as JSON-RPC errors before a tool handler runs. Preserve its
  // transport validation while routing this invalid envelope to the same closed parser as every other.
  let body = new Uint8Array(ctx.body);
  try {
    const message: unknown = JSON.parse(ctx.body.toString("utf8"));
    if (typeof message === "object" && message !== null && !Array.isArray(message) && Reflect.get(message, "method") === "tools/call") {
      const params: unknown = Reflect.get(message, "params");
      if (typeof params === "object" && params !== null && !Array.isArray(params) && Object.hasOwn(params, "arguments")) {
        const args: unknown = Reflect.get(params, "arguments");
        if (typeof args !== "object" || args === null || Array.isArray(args)) {
          Reflect.set(params, "arguments", { "__invalid_arguments__": true });
          headers.delete("content-length");
          body = new TextEncoder().encode(JSON.stringify(message));
        }
      }
    }
  } catch {
    // Invalid JSON is the transport's error to report.
  }
  return new Request(new URL("/mcp", ctx.deps.config.publicOrigin), { method: "POST", headers, body });
}

function authInfoOf(agent: AgentAccess): AuthInfo {
  return {
    token: agent.token,
    clientId: agent.clientId,
    scopes: [agent.scope],
    expiresAt: Math.floor(agent.expiresAt / 1000),
    extra: { accountId: agent.accountId, grantId: agent.grantId },
  };
}

/** A stateless MCP server for one request, bound to the verified agent. Nothing outlives the request. */
function agentServer(port: StudioAgentWorkPort, runtime: StudioRuntime, agent: AgentAccess, now: () => number, proof: AgentProofGate, checks: StudioChecksRuntime | undefined): Server {
  const principal: StudioAgentPrincipal = { kind: "agent", clientId: agent.clientId, onBehalfOf: agent.accountId };
  const sharedAgent = { principal, fence: (reader: Parameters<typeof assertAgentAccessCurrent>[0]) => assertAgentAccessCurrent(reader, agent, now(), proof) };
  const server = new Server(PROTOCOL_SERVER, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const allowed = checks !== undefined && await MCP_CHECKS_TOOLS.visible(runtime.db, checks.store.sources, sharedAgent);
    return { tools: MCP_TOOLS.filter((tool) => tool.name !== "studio_checks_confirmations" || allowed) };
  });
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    if (name === "studio_checks_confirmations") {
      if (checks === undefined) return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: "unknown_tool" }) }] };
      return MCP_CHECKS_TOOLS.call(runtime.db, checks.store.sources, sharedAgent, name, args ?? {});
    }
    if (MCP_SHARED_TOOLS.tools.some((tool) => tool.name === name)) return MCP_SHARED_TOOLS.call(runtime, sharedAgent, name, args ?? {});
    let called: CallToolResult;
    try {
      // These checks protect dispatch and its response. Individual work writes still need their own transactional fence.
      await runtime.db.transaction(sharedAgent.fence);
      called = await MCP_WORK_TOOLS.call(port, principal, name, args ?? {}, sharedAgent.fence);
      await runtime.db.transaction(sharedAgent.fence);
    } catch (error) {
      if (!(error instanceof AgentAccessLost)) throw error;
      return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: "invalid_token" }) }] };
    }
    // The work list also names the open work on shared assets: the person's own requests to the assistant for a version, a note or a send back.
    if (name !== "studio_work_list" || called.isError === true) return called;
    const text = called.content[0];
    if (text === undefined || text.type !== "text") return called;
    const shared = args !== undefined && typeof args["productionId"] === "string" ? { sharedItems: [] } : await MCP_SHARED_TOOLS.listWork(runtime, sharedAgent);
    if ("error" in shared) return { isError: true, content: [{ type: "text", text: JSON.stringify(shared) }] };
    return { content: [{ type: "text", text: JSON.stringify({ ...(JSON.parse(text.text) as Record<string, unknown>), ...shared }) }] };
  });
  return server;
}

async function serve(ctx: StudioContext, port: StudioAgentWorkPort, runtime: StudioRuntime): Promise<void> {
  const agent = await authenticateAgent(ctx);
  if (agent === null) {
    unauthorized(ctx, bearerOf(ctx.headers) !== undefined);
    return;
  }
  if (agent.scope !== AGENT_SCOPE) {
    insufficientScope(ctx);
    return;
  }
  const server = agentServer(port, runtime, agent, () => ctx.deps.clock.now(), ctx.deps.proof, ctx.deps.checks);
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  try {
    const response = await transport.handleRequest(transportRequestOf(ctx), { authInfo: authInfoOf(agent) });
    const headers: Record<string, string> = {};
    response.headers.forEach((value, name) => {
      headers[name] = value;
    });
    ctx.send(response.status, headers, new Uint8Array(await response.arrayBuffer()));
  } finally {
    await transport.close();
    await server.close();
  }
}

/** GET and DELETE are refused: this server is stateless and sends no server-initiated stream. */
async function refuseStreamOrSession(ctx: StudioContext): Promise<void> {
  const agent = await authenticateAgent(ctx);
  if (agent === null) {
    unauthorized(ctx, bearerOf(ctx.headers) !== undefined);
    return;
  }
  if (agent.scope !== AGENT_SCOPE) {
    insufficientScope(ctx);
    return;
  }
  ctx.send(405, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", allow: "POST" }, JSON.stringify({ error: "method_not_allowed" }));
}

/**
 * The MCP endpoint is stateless and bearer-only. Account and client come from the verified grant, never the request.
 */
export function mcpRoutes(port: StudioAgentWorkPort, runtime: StudioRuntime): StudioRouteModule {
  return [
    { method: "POST", path: "/mcp", bodyLimit: MCP_BODY_LIMIT, handle: (ctx) => serve(ctx, port, runtime) },
    { method: "GET", path: "/mcp", handle: refuseStreamOrSession },
    { method: "DELETE", path: "/mcp", handle: refuseStreamOrSession },
  ];
}
