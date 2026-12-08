import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StateDatabase, StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { mcpRoutes } from "../server/mcp.ts";
import { oauthRoutes } from "../server/routes/oauth.ts";
import { ACCOUNT, connectAgent, form, json, member, parse, recordingPort, registeredClient, signIn, verifierOf, withServer } from "./agent-support.ts";
import { loopbackRequest, testDeps, type LoopbackResponse } from "./support.ts";

function workRead(port: number, token: string): Promise<LoopbackResponse> {
  return loopbackRequest(port, {
    method: "POST", path: "/mcp", headers: {
      authorization: `Bearer ${token}`, "content-type": "application/json",
      accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25",
    },
    body: json({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "studio_work_read", arguments: { workId: "work-plan-1" } } }),
  });
}

function toolResult(response: LoopbackResponse): { readonly isError: unknown; readonly payload: Record<string, unknown> } {
  expect(response.status).toBe(200);
  const result = member(parse(response), "result");
  const content = member(result, "content");
  if (!Array.isArray(content) || typeof member(content[0], "text") !== "string") throw new Error("missing MCP result");
  return { isError: member(result, "isError"), payload: JSON.parse(member(content[0], "text") as string) as Record<string, unknown> };
}

describe("MCP work response admission", () => {
  test("revocation after bearer authentication prevents dispatch", async () => {
    const inner = new MemoryStateDatabase();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let pause = false;
    const db: StateDatabase = {
      get: inner.get.bind(inner),
      transaction: async <T>(body: (tx: StateTransaction) => Promise<T>) => {
        const value = await inner.transaction(body);
        if (pause && value !== null && typeof value === "object" && "grantId" in value && "token" in value) {
          pause = false;
          entered.resolve();
          await release.promise;
        }
        return value;
      },
      listActions: inner.listActions.bind(inner),
    };
    const deps = testDeps({ db });
    const work = recordingPort();
    const session = await signIn(deps, ACCOUNT);
    await withServer(deps, [oauthRoutes, mcpRoutes(work, studioRuntimeOf(deps))], async (port) => {
      const clientId = await registeredClient(port);
      const token = await connectAgent(port, deps, session, clientId, verifierOf());
      const allowed = toolResult(await workRead(port, token.access));
      expect(allowed.payload.material).toBeDefined();
      expect(work.readCalls).toHaveLength(1);
      pause = true;
      const pending = workRead(port, token.access);
      try {
        await Promise.race([entered.promise, pending.then(() => { throw new Error("MCP read did not reach grant authentication"); })]);
        const revoked = await loopbackRequest(port, {
          method: "POST", path: "/oauth/revoke", headers: { "content-type": "application/x-www-form-urlencoded" },
          body: form({ token: token.access, client_id: clientId }),
        });
        expect(revoked.status).toBe(200);
      } finally {
        release.resolve();
      }
      const refused = toolResult(await pending);
      expect(refused.isError).toBe(true);
      expect(refused.payload).toEqual({ error: "invalid_token" });
      expect(work.readCalls).toHaveLength(1);
    });
  });

  test("a grant revoked while a read is in flight receives no protected payload", async () => {
    const work = recordingPort();
    const deps = testDeps();
    const session = await signIn(deps, ACCOUNT);
    await withServer(deps, [oauthRoutes, mcpRoutes(work, studioRuntimeOf(deps))], async (port) => {
      const clientId = await registeredClient(port);
      const token = await connectAgent(port, deps, session, clientId, verifierOf());
      const allowed = toolResult(await workRead(port, token.access));
      expect(allowed.isError).not.toBe(true);
      expect(allowed.payload.workId).toBe("work-plan-1");
      expect(allowed.payload.material).toBeDefined();

      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const original = work.read;
      work.read = async (input) => { entered.resolve(); await release.promise; return original(input); };
      const pending = workRead(port, token.access);
      try {
        await Promise.race([entered.promise, pending.then(() => { throw new Error("MCP read did not reach the work port"); })]);
        const revoked = await loopbackRequest(port, {
          method: "POST", path: "/oauth/revoke", headers: { "content-type": "application/x-www-form-urlencoded" },
          body: form({ token: token.access, client_id: clientId }),
        });
        expect(revoked.status).toBe(200);
      } finally {
        release.resolve();
      }
      const refused = toolResult(await pending);
      expect(refused.isError).toBe(true);
      expect(refused.payload).toEqual({ error: "invalid_token" });
      expect(refused.payload.material).toBeUndefined();
    });
  });
});
