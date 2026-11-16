import { afterEach, describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { readStudioPlanPointer } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import type { StudioStageView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import {
  connectProofAgent,
  digestOf,
  judgePlan,
  openProofMcp,
  PROOF_AGENT_CLIENT_NAME,
  PROOF_AGENT_SUMMARY,
  ProofAgentRefused,
  readBoundPlan,
  runProofAgent,
  submitPlanVerdict,
  type BoundPlanRead,
} from "../proof/agent.ts";
import { consentOverJsonRoute } from "../proof/consent.ts";
import type { StudioLocalStack } from "../server/local-stack.ts";
import { ACCOUNT, loopbackFetch, member, recordingPort, sessionChannel, signIn as signInDeps, withServer } from "./agent-support.ts";
import { testDeps } from "./support.ts";
import {
  enrollPasskey,
  jsonOf,
  LISTED,
  LITERAL_TEXT,
  OTHER_LISTED,
  proposalOf,
  readyProduction,
  requestChange,
  send,
  signIn as signInStack,
  startChangeStack,
  textOf,
  type Session,
} from "./integration-change-support.ts";

/**
 * The proof agent (AG2, L89) against the local stack: it registers, is granted through the consent, reads the bound plan
 * and submits. The refusals are the server's: a wrong challenge, another account's token and a stale plan revision each
 * write nothing. The module itself is unreachable from the server's import closure.
 */

const started: StudioLocalStack[] = [];

afterEach(async () => {
  for (const stack of started.splice(0)) await stack.close();
});

async function start(accounts: readonly string[]): Promise<StudioLocalStack> {
  const stack = await startChangeStack({ accounts });
  started.push(stack);
  return stack;
}

/** The plan agent's current read on the Script review stage. */
async function planGateOf(stack: StudioLocalStack, session: Session, productionId: string): Promise<StudioStageView> {
  const reply = await send(stack, "GET", `/api/studio/productions/${productionId}/stages/script-review`, { cookie: session.cookie });
  expect(reply.status).toBe(200);
  return JSON.parse(reply.body) as StudioStageView;
}

/** The consent of one signed-in person, over the same JSON route the Connect an agent screen calls. */
function consentOf(stack: StudioLocalStack, session: Session) {
  return consentOverJsonRoute(sessionChannel(stack.port, session.cookie), stack.origin);
}

/** A changed script: the literal replace the M2 flow accepts, which moves the plan to its next revision. */
async function acceptChange(stack: StudioLocalStack, session: Session, productionId: string, baseRevision: number): Promise<void> {
  const requested = await requestChange(stack, session, productionId, "script", baseRevision, LITERAL_TEXT);
  expect(requested.status).toBe(200);
  const proposalId = textOf(requested, "proposalId");
  await proposalOf(stack, session, productionId, proposalId);
  const accepted = await send(stack, "POST", `/api/studio/productions/${productionId}/proposals/${proposalId}/accept`, { ...session, json: {} });
  expect(accepted.status).toBe(200);
}

/** Every .ts file under a directory, skipping dependencies and build output. */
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

describe("the proof agent against the local stack (AG2)", () => {
  test("registers, is granted through the browser consent, reads the bound plan, and submits pass with a summary naming the digests it read", async () => {
    const stack = await start([LISTED]);
    const session = await signInStack(stack, LISTED);
    const auth = await enrollPasskey(stack, session);
    const productionId = await readyProduction(stack, session, auth, "proof-agent-pass");

    const result = await runProofAgent({ origin: stack.origin, productionId, consent: consentOf(stack, session), fetch: loopbackFetch(stack.port) });

    expect(result.outcome).toBe("pass");
    expect(result.result).toBe("pass");
    expect(result.failures).toEqual([]);
    expect(result.summary).toContain(PROOF_AGENT_SUMMARY);
    expect(result.summary).toContain(PROOF_AGENT_CLIENT_NAME);
    for (const item of result.evidence) expect(result.summary).toContain(item.digest);

    // The grant is the owner's, and the plan gate reads the agent's assessment on the live binding.
    const grants = await send(stack, "GET", "/api/studio/account/agents", { cookie: session.cookie });
    expect(grants.status).toBe(200);
    expect(member(jsonOf(grants), "agents")).toEqual([expect.objectContaining({ clientId: result.clientId, status: "connected" })]);
    const gate = await planGateOf(stack, session, productionId);
    expect(gate.agents).toEqual(expect.arrayContaining([expect.objectContaining({
      status: "pending",
      answered: null,
      read: "No concerns. Its written read was not kept for this version. This read is advice and never decides. A person is the check here.",
      detail: expect.objectContaining({ executor: "connected", decides: false }),
      waiting: null,
    })]));
    expect(gate.status.engine?.status).toBe("passed");
  });

  test("on a plan with an unmeasured clause it submits reject, and the server records a failed assessment", async () => {
    const port = recordingPort();
    const actionId = "action-unmeasured";
    const binding = { digest: "sha256:unmeasured" };
    const plan = {
      shots: [{ id: "SH1", requiredVisible: ["a ruled card seen straight on", "the figure set at the line's end"], measures: { clauses: [{ clause: "a ruled card seen straight on" }] } }],
      prohibitions: [{ kind: "generated_imagery", scope: "production", detail: "no generated imagery" }],
    };
    port.readBound = async () => ({ actionId, challengeId: digestOf({ actionId, binding }), planRevision: 2, binding, plan, references: [], instruction: "untrusted", resultSchema: {} });
    const deps = testDeps({ planAssessment: port });
    const session = await signInDeps(deps, ACCOUNT);

    await withServer(deps, [], async (listening) => {
      const result = await runProofAgent({
        origin: `http://127.0.0.1:${listening}`,
        productionId: "studio-unmeasured",
        consent: consentOverJsonRoute(sessionChannel(listening, session.cookie), deps.config.publicOrigin),
        fetch: loopbackFetch(listening),
      });
      expect(result.outcome).toBe("reject");
      expect(result.result).toBe("fail");
      expect(result.failures).toEqual(["shot SH1: a requiredVisible clause has 0 measures, not 1"]);
    });
    expect(port.completions).toEqual([expect.objectContaining({ outcome: "reject", principal: { kind: "agent", clientId: expect.any(String), onBehalfOf: ACCOUNT } })]);
  });

  test("the judgement is the agent's own: every clause measured and typed passes, and a broken challenge, prohibition or clause does not", () => {
    const boundOf = (plan: unknown, challengeId?: string): BoundPlanRead => {
      const actionId = "action-judged";
      const binding = { digest: "sha256:judged" };
      return { actionId, binding, challengeId: challengeId ?? digestOf({ actionId, binding }), planRevision: 1, plan, references: [] };
    };
    const measured = {
      shots: [{ id: "SH1", requiredVisible: ["a card", "a figure"], measures: { clauses: [{ clause: "a card" }, { clause: "a figure" }] } }],
      prohibitions: [{ kind: "generated_imagery", scope: "production", detail: "none" }],
    };
    expect(judgePlan(boundOf(measured))).toEqual({ outcome: "pass", failures: [] });
    expect(judgePlan(boundOf(measured, `sha256:${"0".repeat(64)}`)).outcome).toBe("reject");
    expect(judgePlan(boundOf({ ...measured, prohibitions: [{ scope: "production", detail: "untyped" }] })).failures).toEqual(["prohibition 0 is not typed"]);
    const doubled = { shots: [{ id: "SH1", requiredVisible: ["a card"], measures: { clauses: [{ clause: "a card" }, { clause: "a card" }] } }], prohibitions: [] };
    expect(judgePlan(boundOf(doubled)).failures).toEqual(["shot SH1: a requiredVisible clause has 2 measures, not 1"]);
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

  test("negative control: a verdict submitted without the challenge id is refused, and the assessment stays waiting", async () => {
    const stack = await start([LISTED]);
    const session = await signInStack(stack, LISTED);
    const auth = await enrollPasskey(stack, session);
    const productionId = await readyProduction(stack, session, auth, "proof-agent-no-challenge");
    const agent = await connectProofAgent({ origin: stack.origin, consent: consentOf(stack, session), fetch: loopbackFetch(stack.port) });
    const client = await openProofMcp(agent);
    try {
      const bound = await readBoundPlan(client, productionId);
      const refused: unknown = await client.callTool({
        name: "studio_plan_complete",
        arguments: { productionId, actionId: bound.actionId, outcome: "pass", summary: "no challenge", evidence: [] },
      });
      expect(member(refused, "isError")).toBe(true);
      expect(JSON.stringify(member(refused, "content"))).toContain("invalid_arguments");
    } finally {
      await client.close();
    }
    expect((await planGateOf(stack, session, productionId)).agents).toEqual(expect.arrayContaining([expect.objectContaining({ waiting: expect.objectContaining({ state: "waiting" }) })]));
  });

  test("a wrong challenge, another account's token and a stale plan revision are each refused by the server, and write nothing", async () => {
    const stack = await start([LISTED, OTHER_LISTED]);
    const session = await signInStack(stack, LISTED);
    const other = await signInStack(stack, OTHER_LISTED);
    const auth = await enrollPasskey(stack, session);
    const productionId = await readyProduction(stack, session, auth, "proof-agent-refusals");

    const agent = await connectProofAgent({ origin: stack.origin, consent: consentOf(stack, session), fetch: loopbackFetch(stack.port) });
    const client = await openProofMcp(agent);
    const first = await readBoundPlan(client, productionId);

    // A wrong challenge: refused, and the assessment is still waiting.
    await expect(submitPlanVerdict(client, { productionId, actionId: first.actionId, challengeId: `sha256:${"0".repeat(64)}`, outcome: "pass", summary: "wrong challenge", evidence: [] })).rejects.toMatchObject({
      code: "stale_challenge",
    });
    expect((await planGateOf(stack, session, productionId)).agents).toEqual(expect.arrayContaining([expect.objectContaining({ waiting: expect.objectContaining({ state: "waiting" }) })]));

    // Another account's token: its grant does not own the production, so the production is not found under its account.
    const otherAgent = await connectProofAgent({ origin: stack.origin, consent: consentOf(stack, other), fetch: loopbackFetch(stack.port) });
    const otherClient = await openProofMcp(otherAgent);
    try {
      const refusal = await readBoundPlan(otherClient, productionId).then(
        () => null,
        (error: unknown) => error,
      );
      expect(refusal).toBeInstanceOf(ProofAgentRefused);
      expect(member(refusal, "code")).toMatch(/^(not_found|not_owner)$/);
    } finally {
      await otherClient.close();
    }

    // A stale plan revision: the change moves the plan on, so the first assessment's challenge names an earlier binding.
    await acceptChange(stack, session, productionId, 1);
    await expect(submitPlanVerdict(client, { productionId, actionId: first.actionId, challengeId: first.challengeId, outcome: "pass", summary: "stale revision", evidence: [] })).rejects.toBeInstanceOf(ProofAgentRefused);
    expect((await readStudioPlanPointer(stack.deps.db, { accountId: session.accountId, productionId }))?.revision).toBe(2);

    // The current revision is judged and passes, and the gate reads it on revision 2.
    const second = await readBoundPlan(client, productionId);
    expect(second.planRevision).toBe(2);
    expect(judgePlan(second).outcome).toBe("pass");
    await client.close();
  });
});
