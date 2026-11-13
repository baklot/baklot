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
export const PROOF_AGENT_SCOPE = "studio:assess";
export const PROOF_AGENT_TOOLS: readonly string[] = ["studio_plan_read_bound", "studio_plan_complete"];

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
  readonly actionId: string;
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

/** The bound read as the server returns it. Only the fields the agent reads are typed. */
export interface BoundPlanRead {
  readonly actionId: string;
  readonly challengeId: string;
  readonly planRevision: number;
  readonly binding: unknown;
  readonly plan: unknown;
  readonly references: readonly unknown[];
}

export interface PlanJudgement {
  readonly outcome: "pass" | "reject";
  readonly failures: readonly string[];
}

/** Canonical JSON: sorted object keys and array order kept. The same form the studio hashes, reproduced here so the agent checks it. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("a non-finite number is not canonical JSON");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
      .join(",")}}`;
  }
  throw new Error("a value that is not JSON has no canonical form");
}

/** The studio's digest of a JSON value: sha256 over its canonical JSON, prefixed `sha256:`. */
export function digestOf(value: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalJson(value), "utf8").digest("hex")}`;
}

function fieldOf(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, name) : undefined;
}

function arrayOf(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * The agent's own deterministic checks (L89). A pass needs every `requiredVisible` clause of every shot to have exactly one
 * measure with the same text, every prohibition to be typed, and the challenge to name the binding it read. Anything else
 * is a reject. The agent never judges content; it only checks what the plan declares.
 */
export function judgePlan(bound: BoundPlanRead): PlanJudgement {
  const failures: string[] = [];
  const recomputed = digestOf({ actionId: bound.actionId, binding: bound.binding });
  if (recomputed !== bound.challengeId) failures.push("the challenge does not name the binding that was read");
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

/**
 * Registers the agent, sends the person through consent, and exchanges the code for a token. Every step is the one a
 * connected agent takes: dynamic registration (RFC 7591), authorization code with PKCE S256 (RFC 7636), and the token
 * endpoint. Nothing here is a shortcut into the store.
 */
export async function connectProofAgent(config: ProofAgentConfig): Promise<ConnectedProofAgent> {
  const send: FetchLike = config.fetch ?? ((input, init) => fetch(input, init));
  const redirectUri = config.redirectUri ?? PROOF_AGENT_REDIRECT_URI;

  const registered = await send(`${config.origin}/oauth/register`, {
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
  const clientId = requiredString(fieldOf((await registered.json()) as unknown, "client_id"), "client_id");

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

/** Reads the bound plan over MCP. A refusal throws ProofAgentRefused with the server's code. */
export async function readBoundPlan(client: Client, productionId: string): Promise<BoundPlanRead> {
  const result: unknown = await client.callTool({ name: "studio_plan_read_bound", arguments: { productionId } });
  const bound = parseToolResult(result);
  requiredString(fieldOf(bound, "actionId"), "actionId");
  requiredString(fieldOf(bound, "challengeId"), "challengeId");
  return bound as BoundPlanRead;
}

/** Submits the verdict over MCP. Every argument is the agent's own; the server checks the challenge and the binding. */
export async function submitPlanVerdict(
  client: Client,
  input: { readonly productionId: string; readonly actionId: string; readonly challengeId: string; readonly outcome: "pass" | "reject"; readonly summary: string; readonly evidence: readonly { readonly id: string; readonly digest: string }[] },
): Promise<{ readonly actionId: string; readonly result: "pass" | "fail" | "held" }> {
  const result: unknown = await client.callTool({ name: "studio_plan_complete", arguments: { ...input } });
  const completed = parseToolResult(result);
  const outcome = fieldOf(completed, "result");
  if (outcome !== "pass" && outcome !== "fail" && outcome !== "held") throw new Error("the studio's answer has no result");
  return { actionId: requiredString(fieldOf(completed, "actionId"), "actionId"), result: outcome };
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
    const bindingDigest = digestOf(bound.binding);
    const planDigest = digestOf(bound.plan);
    const evidence = [
      { id: "binding", digest: bindingDigest },
      { id: "plan", digest: planDigest },
      { id: "challenge", digest: bound.challengeId },
    ];
    const verdict = judged.outcome === "pass" ? "Every requiredVisible clause has exactly one measure and every prohibition is typed." : `Not met: ${judged.failures.slice(0, FAILURES_IN_SUMMARY).join("; ")}.`;
    const summary = `${PROOF_AGENT_SUMMARY}. Client ${PROOF_AGENT_CLIENT_NAME} is a scripted proof agent. Read binding ${bindingDigest}, plan ${planDigest}, challenge ${bound.challengeId}. ${verdict}`.slice(0, SUMMARY_MAX);
    const completed = await submitPlanVerdict(client, {
      productionId: run.productionId,
      actionId: bound.actionId,
      challengeId: bound.challengeId,
      outcome: judged.outcome,
      summary,
      evidence,
    });
    return {
      clientId: agent.clientId,
      productionId: run.productionId,
      actionId: completed.actionId,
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
