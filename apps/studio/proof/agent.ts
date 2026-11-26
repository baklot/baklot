import { createHash, randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

/**
 * The proof agent (Phase D slice AG2, decision L89): a scripted MCP client that proves the studio's agent path end to end
 * over the real OAuth endpoints and the real `/mcp` endpoint. It registers as a public client, sends the person's browser
 * through consent with a loopback redirect, exchanges the code with PKCE S256, reads the bound plan and submits its own
 * deterministic verdict. It spends nothing and calls no model.
 *
 * The server never imports this module, and a test asserts that (apps/studio/test/proof-agent.test.ts). Nothing in the
 * server knows it is a proof agent: it goes through the same grant, token and engine path a connected agent uses, so its
 * evidence is no more privileged than a production agent's.
 */

export const PROOF_AGENT_CLIENT_NAME = "backlot-studio-path-proof-agent";
export const PROOF_AGENT_SUMMARY = "deterministic proof agent: no model judgement";
export const PROOF_AGENT_REDIRECT_URI = "http://127.0.0.1:53682/callback";
export const PROOF_AGENT_SCOPE = "studio:work";
export const PROOF_AGENT_TOOLS: readonly string[] = ["studio_work_list", "studio_work_read", "studio_work_submit", "studio_read_submit"];

const SUMMARY_MAX = 2000;
const FAILURES_IN_SUMMARY = 10;

/** The fetch the agent uses for its own requests and for the MCP transport. A caller may pass a loopback adapter. */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * The person's part in consent: receives the authorize URL the agent built and returns the callback URL the studio
 * redirected to after the person allowed the request. The path drives the real consent screen or its JSON route here.
 */
export type ConsentFlow = (authorizeUrl: string) => Promise<string>;

export interface ProofAgentConfig {
  /** The studio origin the agent's requests go to, e.g. http://localhost:4317. */
  readonly origin: string;
  readonly consent: ConsentFlow;
  readonly fetch?: FetchLike;
  readonly redirectUri?: string;
  /** A client the studio already registered for this agent, with the same redirect URI: nothing is registered, and the connection gets a grant of its own. */
  readonly clientId?: string;
}

export interface ProofAgentRun extends ProofAgentConfig {
  readonly productionId: string;
}

export interface ConnectedProofAgent {
  readonly clientId: string;
  readonly accessToken: string;
  readonly origin: string;
  readonly fetch: FetchLike;
}

export interface ProofAgentResult {
  readonly clientId: string;
  readonly productionId: string;
  readonly workId: string;
  readonly challengeId: string;
  readonly planRevision: number;
  readonly outcome: "pass" | "reject";
  readonly result: "pass" | "fail" | "held";
  readonly summary: string;
  readonly evidence: readonly { readonly id: string; readonly digest: string }[];
  readonly failures: readonly string[];
}

/** A refusal the server returned as a tool error. The code is the server's, never its message. */
export class ProofAgentRefused extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`the studio refused the call: ${code}`);
    this.code = code;
  }
}

/** The read subject and its manifest identity, as returned by the studio. The challenge is opaque. */
export interface BoundPlanRead {
  readonly workId: string;
  readonly challengeId: string;
  readonly planRevision: number;
  readonly subjectId: string;
  readonly subjectDigest: string;
  readonly plan: unknown;
}

export interface PlanJudgement {
  readonly outcome: "pass" | "reject";
  readonly failures: readonly string[];
}


function fieldOf(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, name) : undefined;
}

function arrayOf(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * The agent's own deterministic checks (L89). A pass needs every `requiredVisible` clause of every shot to have exactly one
 * measure with the same text and every prohibition to be typed. The agent never judges content; it checks what the plan declares.
 */
export function judgePlan(bound: BoundPlanRead): PlanJudgement {
  const failures: string[] = [];
  if (!bound.challengeId) failures.push("the read has no challenge");
  const shots = arrayOf(fieldOf(bound.plan, "shots"));
  if (shots.length === 0) failures.push("the plan has no shots");
  for (const shot of shots) {
    const shotId = fieldOf(shot, "id");
    const label = typeof shotId === "string" ? shotId : "(unnamed shot)";
    const clauses = arrayOf(fieldOf(fieldOf(shot, "measures"), "clauses"));
    for (const text of arrayOf(fieldOf(shot, "requiredVisible"))) {
      if (typeof text !== "string") {
        failures.push(`shot ${label}: a requiredVisible clause is not text`);
        continue;
      }
      const measured = clauses.filter((clause) => fieldOf(clause, "clause") === text).length;
      if (measured !== 1) failures.push(`shot ${label}: a requiredVisible clause has ${measured} measures, not 1`);
    }
  }
  arrayOf(fieldOf(bound.plan, "prohibitions")).forEach((prohibition, index) => {
    const kind = fieldOf(prohibition, "kind");
    if (typeof kind !== "string" || kind.length === 0) failures.push(`prohibition ${index} is not typed`);
  });
  return { outcome: failures.length === 0 ? "pass" : "reject", failures };
}

/** The studio's answer to a tool call: the parsed JSON it wrote as text. A tool error throws the server's code. */
function parseToolResult(result: unknown): unknown {
  const text = arrayOf(fieldOf(result, "content"))
    .map((item) => (fieldOf(item, "type") === "text" && typeof fieldOf(item, "text") === "string" ? (fieldOf(item, "text") as string) : ""))
    .join("");
  if (fieldOf(result, "isError") === true) {
    const code = fieldOf(JSON.parse(text || "{}") as unknown, "error");
    throw new ProofAgentRefused(typeof code === "string" ? code : "unknown_error");
  }
  return JSON.parse(text) as unknown;
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`the studio's answer has no ${name}`);
  return value;
}

/** Dynamic client registration (RFC 7591) for the agent: one registration the studio counts against its per-address and deployment limits. */
async function registerProofAgent(send: FetchLike, origin: string, redirectUri: string): Promise<string> {
  const registered = await send(`${origin}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      client_name: PROOF_AGENT_CLIENT_NAME,
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  if (registered.status !== 201) throw new Error(`registration answered ${registered.status}, not 201`);
  return requiredString(fieldOf((await registered.json()) as unknown, "client_id"), "client_id");
}

/**
 * Registers the agent (unless the config names a client the studio already registered for it), sends the person through
 * consent, and exchanges the code for a token. Every step is the one a connected agent takes: dynamic registration (RFC 7591),
 * authorization code with PKCE S256 (RFC 7636), and the token endpoint. Nothing here is a shortcut into the store. A client
 * that is reused gets a grant of its own from each consent, and revoking one grant leaves the others as they were.
 */
export async function connectProofAgent(config: ProofAgentConfig): Promise<ConnectedProofAgent> {
  const send: FetchLike = config.fetch ?? ((input, init) => fetch(input, init));
  const redirectUri = config.redirectUri ?? PROOF_AGENT_REDIRECT_URI;

  const clientId = config.clientId ?? await registerProofAgent(send, config.origin, redirectUri);

  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");
  const state = randomBytes(16).toString("hex");
  const authorize = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: PROOF_AGENT_SCOPE,
    state,
  });
  const callback = new URL(await config.consent(`${config.origin}/oauth/authorize?${authorize.toString()}`));
  const registeredRedirect = new URL(redirectUri);
  if (callback.origin !== registeredRedirect.origin || callback.pathname !== registeredRedirect.pathname) throw new Error("the consent redirected to a URI the agent did not register");
  if (callback.searchParams.get("state") !== state) throw new Error("the consent returned a different state");
  const error = callback.searchParams.get("error");
  if (error !== null) throw new Error(`the consent was not granted: ${error}`);
  const code = requiredString(callback.searchParams.get("code"), "code");

  const exchanged = await send(`${config.origin}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier,
    }).toString(),
  });
  if (exchanged.status !== 200) throw new Error(`the token exchange answered ${exchanged.status}, not 200`);
  const tokens = (await exchanged.json()) as unknown;
  const accessToken = requiredString(fieldOf(tokens, "access_token"), "access_token");
  if (fieldOf(tokens, "token_type") !== "Bearer") throw new Error("the token is not a Bearer token");
  return { clientId, accessToken, origin: config.origin, fetch: send };
}
/**
 * A narrow adapter for StreamableHTTPClientTransport satisfying Transport under exactOptionalPropertyTypes.
 * StreamableHTTPClientTransport declares `get sessionId(): string | undefined`, which exactOptionalPropertyTypes
 * rejects against Transport's optional `sessionId?: string`.
 */
function narrowStreamableTransport(transport: StreamableHTTPClientTransport): Transport {
  const adapted: Transport = {
    start: () => transport.start(),
    send: (message, options) => transport.send(message, options),
    close: () => transport.close(),
  };
  Object.defineProperty(adapted, "onclose", {
    get: () => transport.onclose,
    set: (handler) => {
      transport.onclose = handler;
    },
    enumerable: true,
    configurable: true,
  });
  Object.defineProperty(adapted, "onerror", {
    get: () => transport.onerror,
    set: (handler) => {
      transport.onerror = handler;
    },
    enumerable: true,
    configurable: true,
  });
  Object.defineProperty(adapted, "onmessage", {
    get: () => transport.onmessage,
    set: (handler) => {
      transport.onmessage = handler;
    },
    enumerable: true,
    configurable: true,
  });
  Object.defineProperty(adapted, "sessionId", {
    get: () => transport.sessionId,
    enumerable: true,
    configurable: true,
  });
  Object.defineProperty(adapted, "setProtocolVersion", {
    value: (version: string) => transport.setProtocolVersion(version),
    enumerable: true,
    configurable: true,
  });
  return adapted;
}

/**
 * Opens an MCP session to `/mcp` with the agent's bearer token. The caller closes the client. The session is the SDK's
 * Streamable HTTP client, so it speaks the same protocol a connected agent speaks.
 */
export async function openProofMcp(agent: ConnectedProofAgent): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${agent.origin}/mcp`), {
    fetch: agent.fetch,
    requestInit: { headers: { authorization: `Bearer ${agent.accessToken}` } },
  });
  const client = new Client({ name: PROOF_AGENT_CLIENT_NAME, version: "1.0.0" });
  await client.connect(narrowStreamableTransport(transport));
  return client;
}

/**
 * Ends the agent's grant (SR1-PROOF-OAUTH): the access token is revoked at the token endpoint (RFC 7009), which revokes the
 * grant it belongs to and so every token of that grant, and the revoked token is then shown refused at /mcp. A 200 from the
 * revocation endpoint proves nothing, since it answers 200 for any token, so the refusal is read from /mcp itself.
 */
export async function revokeProofAgent(agent: ConnectedProofAgent): Promise<void> {
  const revoked = await agent.fetch(`${agent.origin}/oauth/revoke`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({ token: agent.accessToken, client_id: agent.clientId }).toString(),
  });
  await revoked.arrayBuffer();
  if (revoked.status !== 200) throw new Error(`the grant revocation answered ${revoked.status}, not 200`);
  const probe = await agent.fetch(`${agent.origin}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${agent.accessToken}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  await probe.arrayBuffer();
  if (probe.status !== 401) throw new Error(`the revoked token was not refused: /mcp answered ${probe.status}, not 401`);
}

/** The studio's own list of the work a connected agent could claim on a production: the parsed answer of studio_work_list. */
export async function listProductionWork(client: Client, productionId: string): Promise<unknown> {
  return parseToolResult(await client.callTool({ name: "studio_work_list", arguments: { productionId } }));
}

/** Lists the production's Script review work and reads its subject over MCP. */
export async function readBoundPlan(client: Client, productionId: string): Promise<BoundPlanRead> {
  const listed = parseToolResult(await client.callTool({ name: "studio_work_list", arguments: { productionId } }));
  const reads = arrayOf(fieldOf(listed, "items")).filter((item) =>
    fieldOf(item, "productionId") === productionId && fieldOf(item, "stageId") === "script-review" && fieldOf(item, "kind") === "read");
  if (reads.length !== 1) throw new Error("the production does not have exactly one Script review read");
  const workId = requiredString(fieldOf(reads[0], "workId"), "workId");
  const bound = parseToolResult(await client.callTool({ name: "studio_work_read", arguments: { workId } }));
  if (fieldOf(bound, "workId") !== workId || fieldOf(bound, "kind") !== "read") throw new Error("the studio returned different work");
  const challengeId = requiredString(fieldOf(bound, "challengeId"), "challengeId");
  const subject = arrayOf(fieldOf(fieldOf(bound, "material"), "items")).find((item) => fieldOf(item, "kind") === "subject");
  const subjectId = requiredString(fieldOf(subject, "id"), "subject id");
  const subjectDigest = requiredString(fieldOf(subject, "digest"), "subject digest");
  const match = /^(.+)@([1-9][0-9]*)$/.exec(subjectId);
  if (match === null) throw new Error("the subject has no artifact revision");
  const planRevision = Number(match[2]);
  if (!Number.isSafeInteger(planRevision)) throw new Error("the subject has an invalid artifact revision");
  const plan = fieldOf(subject, "value");
  if (plan === undefined || plan === null || typeof plan !== "object" || Array.isArray(plan)) throw new Error("the plan subject has no document");
  return { workId, challengeId, planRevision, subjectId, subjectDigest, plan };
}

/** Submits a read against the opaque challenge and exact manifest evidence. */
export async function submitPlanVerdict(
  client: Client,
  input: { readonly workId: string; readonly challengeId: string; readonly outcome: "pass" | "reject"; readonly summary: string; readonly evidence: readonly { readonly id: string; readonly digest: string }[] },
): Promise<{ readonly workId: string; readonly result: "pass" | "fail" | "held" }> {
  const completed = parseToolResult(await client.callTool({
    name: "studio_read_submit",
    arguments: { workId: input.workId, challengeId: input.challengeId, outcome: input.outcome === "pass" ? "no_concerns" : "concern", text: input.summary, evidence: input.evidence },
  }));
  const result = fieldOf(completed, "result");
  if (result === "refused") {
    const code = fieldOf(fieldOf(completed, "refusal"), "code");
    throw new ProofAgentRefused(typeof code === "string" ? code : "unknown_error");
  }
  if (result !== "pass" && result !== "fail" && result !== "held") throw new Error("the studio's answer has no gate result");
  const workId = requiredString(fieldOf(completed, "workId"), "workId");
  if (workId !== input.workId) throw new Error("the studio returned different work");
  return { workId, result };
}

/** The one line of the made brief's expected effect, shown to the person beside the candidate. */
const BRIEF_EFFECT = "The brief states the commission's own facts for the person to accept.";

/**
 * Makes the production's brief over MCP: the producer's make work, answered with one root `set`, since a brief has no base
 * and the studio takes the value as the document. Deterministic: the agent calls no model and spends nothing. The studio
 * checks the candidate and shows it to the person, who accepts it.
 */
export async function submitBriefMake(client: Client, input: { readonly productionId: string; readonly brief: unknown }): Promise<{ readonly workId: string }> {
  const listed = parseToolResult(await client.callTool({ name: "studio_work_list", arguments: { productionId: input.productionId } }));
  const makes = arrayOf(fieldOf(listed, "items")).filter((item) =>
    fieldOf(item, "productionId") === input.productionId && fieldOf(item, "stageId") === "brief" && fieldOf(item, "kind") === "make");
  if (makes.length !== 1) throw new Error("the production does not have exactly one brief make");
  const workId = requiredString(fieldOf(makes[0], "workId"), "workId");
  const bound = parseToolResult(await client.callTool({ name: "studio_work_read", arguments: { workId } }));
  if (fieldOf(bound, "workId") !== workId || fieldOf(bound, "kind") !== "make") throw new Error("the studio returned different work");
  const challengeId = requiredString(fieldOf(bound, "challengeId"), "challengeId");
  const submitted = parseToolResult(await client.callTool({
    name: "studio_work_submit",
    arguments: {
      workId,
      challengeId,
      documents: [{ artifactId: "brief", operations: [{ op: "set", path: "", from: null, before: null, value: input.brief }] }],
      expectedEffects: [BRIEF_EFFECT],
      answers: [],
    },
  }));
  if (fieldOf(submitted, "result") === "refused") {
    const code = fieldOf(fieldOf(submitted, "refusal"), "code");
    throw new ProofAgentRefused(typeof code === "string" ? code : "unknown_error");
  }
  if (fieldOf(submitted, "result") !== "candidate" || fieldOf(submitted, "workId") !== workId) throw new Error("the studio did not take the brief as a candidate");
  return { workId };
}

/**
 * The whole agent: connect, read the bound plan, judge it with the agent's own checks, and submit. The summary names the
 * digests the agent read and says that no model judged. Nothing is submitted for a plan the agent cannot read.
 */
export async function runProofAgent(run: ProofAgentRun): Promise<ProofAgentResult> {
  const agent = await connectProofAgent(run);
  const client = await openProofMcp(agent);
  try {
    const bound = await readBoundPlan(client, run.productionId);
    const judged = judgePlan(bound);
    const evidence = [{ id: bound.subjectId, digest: bound.subjectDigest }];
    const verdict = judged.outcome === "pass" ? "Every requiredVisible clause has exactly one measure and every prohibition is typed." : `Not met: ${judged.failures.slice(0, FAILURES_IN_SUMMARY).join("; ")}.`;
    const summary = `${PROOF_AGENT_SUMMARY}. Client ${PROOF_AGENT_CLIENT_NAME} is a scripted proof agent. Read ${bound.subjectId}, digest ${bound.subjectDigest}. ${verdict}`.slice(0, SUMMARY_MAX);
    const completed = await submitPlanVerdict(client, {
      workId: bound.workId,
      challengeId: bound.challengeId,
      outcome: judged.outcome,
      summary,
      evidence,
    });
    return {
      clientId: agent.clientId,
      productionId: run.productionId,
      workId: completed.workId,
      challengeId: bound.challengeId,
      planRevision: bound.planRevision,
      outcome: judged.outcome,
      result: completed.result,
      summary,
      evidence,
      failures: judged.failures,
    };
  } finally {
    await client.close();
  }
}
