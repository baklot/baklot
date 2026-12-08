import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { judgePlan, PROOF_AGENT_CLIENT_NAME, PROOF_AGENT_SUMMARY, ProofAgentRefused, runProofAgent, type BoundPlanRead } from "../proof/agent.ts";
import { consentOverJsonRoute } from "../proof/consent.ts";
import { mcpRoutes } from "../server/mcp.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { oauthRoutes } from "../server/routes/oauth.ts";
import { ACCOUNT, loopbackFetch, recordingPort, sessionChannel, signIn, withServer } from "./agent-support.ts";
import { testDeps } from "./support.ts";

async function sourcesUnder(directory: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) out.push(...(await sourcesUnder(path)));
    else if (entry.name.endsWith(".ts")) out.push(path);
  }
  return out;
}

describe("the connected proof agent", () => {
  test("registers, consents, lists and reads work, then submits the actual subject as evidence", async () => {
    const port = recordingPort();
    const deps = testDeps();
    const session = await signIn(deps, ACCOUNT);
    await withServer(deps, [oauthRoutes, mcpRoutes(port, studioRuntimeOf(deps))], async (listening) => {
      const result = await runProofAgent({
        origin: `http://127.0.0.1:${listening}`, productionId: "prod_0001",
        consent: consentOverJsonRoute(sessionChannel(listening, session.cookie), deps.config.publicOrigin), fetch: loopbackFetch(listening),
      });
      expect(result).toMatchObject({
        productionId: "prod_0001", workId: "work-plan-1", planRevision: 3, outcome: "pass", result: "pass", failures: [],
        evidence: [{ id: "plan@3", digest: `sha256:${"a".repeat(64)}` }],
      });
      expect(result.summary).toContain(PROOF_AGENT_SUMMARY);
      expect(result.summary).toContain(PROOF_AGENT_CLIENT_NAME);
      expect(result.summary).toContain(result.evidence[0]!.digest);
      const principal = { kind: "agent" as const, clientId: result.clientId, onBehalfOf: ACCOUNT };
      expect(port.listCalls).toEqual([{ principal, productionId: "prod_0001" }]);
      expect(port.readCalls).toEqual([{ principal, workId: result.workId, authority: expect.any(Function) }]);
      expect(port.readSubmissions).toEqual([{
        principal, workId: result.workId, challengeId: result.challengeId, authority: expect.any(Function),
        answer: { outcome: "no_concerns", text: result.summary, evidence: result.evidence },
      }]);
      expect(port.workSubmissions).toEqual([]);
    });
  });

  test("an unmeasured clause is submitted as a concern with the subject's evidence", async () => {
    const port = recordingPort();
    port.readResult = {
      ...port.readResult,
      material: {
        ...port.readResult.material, items: [{
          kind: "subject", id: "plan@2", digest: `sha256:${"c".repeat(64)}`,
          value: { shots: [{ id: "SH1", requiredVisible: ["a card", "a figure"], measures: { clauses: [{ clause: "a card" }] } }], prohibitions: [] },
        }]
      },
    };
    const deps = testDeps();
    const session = await signIn(deps, ACCOUNT);
    await withServer(deps, [oauthRoutes, mcpRoutes(port, studioRuntimeOf(deps))], async (listening) => {
      const result = await runProofAgent({
        origin: `http://127.0.0.1:${listening}`, productionId: "prod_0001",
        consent: consentOverJsonRoute(sessionChannel(listening, session.cookie), deps.config.publicOrigin), fetch: loopbackFetch(listening),
      });
      expect(result.outcome).toBe("reject");
      expect(result.result).toBe("fail");
      expect(result.planRevision).toBe(2);
      expect(result.failures).toEqual(["shot SH1: a requiredVisible clause has 0 measures, not 1"]);
      expect(port.readSubmissions[0]?.answer).toEqual({
        outcome: "concern", text: result.summary, evidence: [{ id: "plan@2", digest: `sha256:${"c".repeat(64)}` }],
      });
    });
  });

  test("judgement checks the document, not a guessed formula for the opaque challenge", () => {
    const boundOf = (plan: unknown): BoundPlanRead => ({
      workId: "work", challengeId: "opaque-server-challenge", planRevision: 1, subjectId: "plan@1", subjectDigest: `sha256:${"a".repeat(64)}`, plan,
    });
    const measured = {
      shots: [{ id: "SH1", requiredVisible: ["a card", "a figure"], measures: { clauses: [{ clause: "a card" }, { clause: "a figure" }] } }],
      prohibitions: [{ kind: "generated_imagery", scope: "production", detail: "none" }],
    };
    expect(judgePlan(boundOf(measured))).toEqual({ outcome: "pass", failures: [] });
    expect(judgePlan(boundOf({ ...measured, prohibitions: [{ scope: "production", detail: "untyped" }] })).failures).toEqual(["prohibition 0 is not typed"]);
    const doubled = { shots: [{ id: "SH1", requiredVisible: ["a card"], measures: { clauses: [{ clause: "a card" }, { clause: "a card" }] } }], prohibitions: [] };
    expect(judgePlan(boundOf(doubled)).failures).toEqual(["shot SH1: a requiredVisible clause has 2 measures, not 1"]);
  });

  test("a refused submission is not reported as a completed read", async () => {
    const port = recordingPort();
    port.readResultOverride = { workId: "work-plan-1", result: "refused", refusal: { code: "invalid_answer", detail: "try again" } };
    const deps = testDeps();
    const session = await signIn(deps, ACCOUNT);
    await withServer(deps, [oauthRoutes, mcpRoutes(port, studioRuntimeOf(deps))], async (listening) => {
      await expect(runProofAgent({
        origin: `http://127.0.0.1:${listening}`, productionId: "prod_0001",
        consent: consentOverJsonRoute(sessionChannel(listening, session.cookie), deps.config.publicOrigin), fetch: loopbackFetch(listening),
      })).rejects.toBeInstanceOf(ProofAgentRefused);
    });
  });

  test("the proof agent submits nothing when work or its subject cannot be identified", async () => {
    const port = recordingPort();
    const deps = testDeps();
    const session = await signIn(deps, ACCOUNT);
    await withServer(deps, [oauthRoutes, mcpRoutes(port, studioRuntimeOf(deps))], async (listening) => {
      const run = () => runProofAgent({
        origin: `http://127.0.0.1:${listening}`, productionId: "prod_0001",
        consent: consentOverJsonRoute(sessionChannel(listening, session.cookie), deps.config.publicOrigin), fetch: loopbackFetch(listening),
      });
      const items = port.items;
      port.items = [];
      await expect(run()).rejects.toThrow("exactly one Script review read");
      expect(port.readCalls).toEqual([]);
      port.items = [items[0]!, items[0]!];
      await expect(run()).rejects.toThrow("exactly one Script review read");
      expect(port.readCalls).toEqual([]);
      port.items = items;
      port.readResult = { ...port.readResult, material: { ...port.readResult.material, items: [] } };
      await expect(run()).rejects.toThrow("subject id");
      expect(port.readSubmissions).toEqual([]);
    });
  });

  test("the proof agent is unreachable from the server's import closure", async () => {
    const roots = ["apps/studio/server", "apps/studio/web", "packages"].map((root) => join(process.cwd(), root));
    const importsAgent = /["'][^"'\n]*\/proof\/agent(?:\.ts|\.js)?["']/;
    const offenders: string[] = [];
    for (const root of roots) {
      for (const file of await sourcesUnder(root)) {
        if (importsAgent.test(await readFile(file, "utf8"))) offenders.push(relative(process.cwd(), file));
      }
    }
    expect(offenders).toEqual([]);
  });
});
