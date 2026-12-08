import { describe, expect, test } from "bun:test";
import { MCP_WORK_TOOLS } from "../../../../apps/studio/server/mcp-work-tools.ts";
import type { StudioAgentPrincipal, StudioAgentWorkPort } from "../../../../apps/studio/server/agent-work-port.ts";

const principal: StudioAgentPrincipal = { kind: "agent", clientId: "client", onBehalfOf: "account" };

function workPort(calls: string[]): StudioAgentWorkPort {
  return {
    async list() { calls.push("list"); return { items: [] }; },
    async read() {
      calls.push("read");
      return {
        workId: "work", challengeId: "challenge", kind: "read", stage: { id: "cut", label: "Cut", purpose: "", question: "" },
        role: { id: "editor", label: "Editor", does: "" }, rules: [], charter: [], task: "", answerSchema: {},
        material: { items: [], digest: "" }, notes: [], media: [],
      };
    },
    async submitWork() { calls.push("submitWork"); return { workId: "work", result: "candidate" }; },
    async submitRead() { calls.push("submitRead"); return { workId: "work", result: "recorded" }; },
  };
}

describe("consent callable registries", () => {
  test("only advertised MCP work tools can reach a work port", async () => {
    const calls: string[] = [];
    const port = workPort(calls);
    const names = MCP_WORK_TOOLS.tools.map((tool) => tool.name);
    expect(names).toEqual(["studio_work_list", "studio_work_read", "studio_work_submit", "studio_read_submit"]);
    const requests: readonly [string, unknown][] = [
      [names[0]!, {}],
      [names[1]!, { workId: "work" }],
      [names[2]!, { workId: "work", challengeId: "challenge", documents: [], expectedEffects: [], answers: [] }],
      [names[3]!, { workId: "work", challengeId: "challenge", outcome: "no_concerns", text: "", evidence: [] }],
    ];
    for (const [name, args] of requests) expect((await MCP_WORK_TOOLS.call(port, principal, name, args, async () => {})).isError).toBeUndefined();
    expect(calls).toEqual(["list", "read", "submitWork", "submitRead"]);
    calls.length = 0;
    const refused = await MCP_WORK_TOOLS.call(port, principal, "studio_unadvertised", {}, async () => {});
    expect(refused).toEqual({ isError: true, content: [{ type: "text", text: '{"error":"unknown_tool"}' }] });
    expect(calls).toEqual([]);
  });
});
