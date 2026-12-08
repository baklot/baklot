import { randomBytes } from "node:crypto";
import type { StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { studioPersonGeneration } from "../../../packages/pipeline/src/hosted/studio/person-admission-state.ts";
import { createStudioServer } from "../server/app.ts";
import type { StudioServerDeps } from "../server/deps.ts";
import type { StudioPolicySnapshot } from "../../../packages/core/src/studio/policy.ts";
import type { StudioAddress } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { hostedProductionPath, type Production } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { studioInvitationPath, studioMemberIndexPath } from "../../../packages/pipeline/src/hosted/studio/access.ts";
import { studioPolicyPath } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { STUDIO_ADMISSION, STUDIO_STATE_FORMAT } from "../../../packages/pipeline/src/hosted/studio/kind.ts";
import { studioStarterPolicy } from "../../../packages/pipeline/src/hosted/studio/starter.ts";
import { planStudioInvitation, studioInvitationIndexPath, studioInviteeIndexPath } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";
import type { StudioRouteModule } from "../server/http.ts";
import { accountPath, identityPath, normalizeEmail, readIdentity, writeIdentity, type StudioAccountRecord, type StudioIdentityRecord } from "../server/identity.ts";
import { pkceChallengeOf } from "../server/oauth.ts";
import { openSession, csrfTokenFor, sessionCookieName } from "../server/session.ts";
import type { StudioAgentPrincipal, StudioAgentWorkPort, StudioWorkListItem, StudioWorkRead, StudioWorkSubmitted, StudioReadSubmitted } from "../server/agent-work-port.ts";
import { closeServer, listenLoopback, loopbackRequest, testDeps, type LoopbackResponse } from "./support.ts";
import type { FetchLike } from "../proof/agent.ts";
import type { StudioChannel } from "../proof/consent.ts";

export const ACCOUNT = "acct_owner_0001";
export const OTHER_ACCOUNT = "acct_other_0002";
export const CLIENT_REDIRECT = "https://agent.example.test/callback";
export const LOOPBACK_REDIRECT = "http://127.0.0.1:53682/callback";

/** A store that counts transactions, so a test can prove a request wrote nothing. */
export function countingDeps(overrides: Partial<StudioServerDeps> = {}): { readonly deps: StudioServerDeps; readonly transactions: () => number } {
  const inner = new MemoryStateDatabase();
  let count = 0;
  const db: StateDatabase = {
    transaction: (body) => {
      count += 1;
      return inner.transaction(body);
    },
    get: (path) => inner.get(path),
    listActions: (accountKey, productionId) => inner.listActions(accountKey, productionId),
  };
  return { deps: testDeps({ db, ...overrides }), transactions: () => count };
}

export interface SignedIn {
  readonly token: string;
  readonly cookie: string;
  readonly csrf: string;
}

/**
 * Admits a person to a production the way an invitation does, so a member's session is honoured under the one admission rule: the
 * policy names them, and the invitation, its index, the invitee index and the member index all exist. The production's own policy
 * version is read, so this works on any world that has a production.
 */
export async function admitMember(db: StateDatabase, address: StudioAddress, input: { readonly ownerEmail: string; readonly accountId: string; readonly email?: string; readonly role?: "approver" | "screener" | "delegate"; readonly at?: number }): Promise<void> {
  const email = input.email ?? `${input.accountId}@example.test`;
  const owner = { kind: "person" as const, accountId: address.accountId };
  const createdAt = new Date(input.at ?? Date.UTC(2026, 10, 17)).toISOString();
  const productionPath = hostedProductionPath(address.accountId, address.productionId);
  const production = await db.get<Production>(productionPath);
  // The owner's account record names the address an invitation was sent from; a world with only a bare owner id gets one.
  if ((await db.get<StudioAccountRecord>(accountPath(address.accountId))) === null) await db.transaction(async (tx) => tx.create<StudioAccountRecord>(accountPath(address.accountId), { format: "studio-account-v1", email: normalizeEmail(input.ownerEmail), createdAt: Date.parse(createdAt) }));
  // A world with no production gets the smallest one an invitation can name: policy version 1 and the starter policy.
  if (production === null) await db.transaction(async (tx) => tx.create(productionPath, { id: address.productionId, revision: 0, status: "active", updatedAtMs: Date.parse(createdAt), state: { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT, policyVersion: 1, engine: null } }));
  const version = production === null ? 1 : (production.state as Record<string, unknown> | undefined)?.["policyVersion"];
  if (typeof version !== "number") throw new Error("the production has no policy version");
  const policyPath = studioPolicyPath(address.accountId, address.productionId, version);
  const stored = await db.get<StudioPolicySnapshot>(policyPath) ?? studioStarterPolicy(address.productionId, owner, createdAt);
  const policy = { ...stored, memberships: stored.memberships.filter((grant) => grant.principal.kind !== "person" || grant.principal.accountId !== input.accountId) };
  const id = `inv_${input.accountId}`;
  const role = input.role ?? "approver";
  const plan = planStudioInvitation({ address, owner, ownerEmail: input.ownerEmail, email, role, accountId: input.accountId, invitationId: id, policy, invitations: [], createdAt });
  await db.transaction(async (tx) => {
    tx.set(policyPath, { ...policy, memberships: plan.memberships });
    tx.set(studioInvitationPath(address, id), plan.invitation);
    tx.set(studioInvitationIndexPath(address), { ids: [id] });
    tx.set(studioInviteeIndexPath(email), { format: "studio-invitee-v1", entries: [{ ownerAccountId: address.accountId, productionId: address.productionId, invitationId: id }] });
    tx.set(studioMemberIndexPath(input.accountId), { format: "studio-member-v1", productions: [{ ownerAccountId: address.accountId, productionId: address.productionId, invitationId: id, role }] });
  });
}

/**
 * A live browser session for an account, opened in the store the way a sign-in opens it. A person's session is honoured only
 * while its address is admitted, so by default the helper puts the account's address on the owner list of the deps' own config.
 * `listed: false` leaves it off, for an invited member: the test then writes the invitation that admits it.
 */
export async function signIn(deps: StudioServerDeps, accountId: string, options: { readonly listed?: boolean } = {}): Promise<SignedIn> {
  const { token, email } = await deps.db.transaction(async (tx) => {
    const account = await tx.get<StudioAccountRecord>(accountPath(accountId));
    // A test may have written the account by hand with its own address; the session is for that address.
    const address = account === null ? `${accountId.toLowerCase()}@example.test` : normalizeEmail(account.email);
    const admissionGeneration = deps.databaseUid === undefined ? undefined : account === null ? 1 : studioPersonGeneration(account);
    if (account === null) writeIdentity(tx, address, accountId, deps.clock.now(), 0, undefined, deps.databaseUid !== undefined);
    // An account a test wrote by hand has no identity record; the address must still map back to it (the one admission rule).
    else if ((await readIdentity(tx, address)) === null) tx.create<StudioIdentityRecord>(identityPath(address), { format: "studio-identity-v1", accountId, email: address, createdAt: deps.clock.now() });
    return { token: openSession(tx, { accountId, email: address, origin: "email_code", now: deps.clock.now(), fresh: true,
      ...(deps.databaseUid === undefined ? {} : { databaseUid: deps.databaseUid }), ...(admissionGeneration === undefined ? {} : { admissionGeneration }) }), email: address };
  });
  // The test config is a plain array built by readStudioConfig; this is the one place a test adds an owner to it.
  const owners: string[] = deps.config.accounts as string[];
  if (options.listed !== false && !owners.includes(email)) owners.push(email);
  return { token, cookie: `${sessionCookieName(deps.config)}=${token}`, csrf: csrfTokenFor(token) };
}

export async function withServer<T>(deps: StudioServerDeps, modules: readonly StudioRouteModule[], run: (port: number) => Promise<T>): Promise<T> {
  const server = createStudioServer(deps, modules);
  const port = await listenLoopback(server);
  try {
    return await run(port);
  } finally {
    await closeServer(server);
  }
}

export function verifierOf(): string {
  return randomBytes(32).toString("base64url");
}

export function json(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value), "utf8");
}

export function form(values: Readonly<Record<string, string>>): Buffer {
  return Buffer.from(new URLSearchParams(values).toString(), "utf8");
}

export function parse(response: LoopbackResponse): unknown {
  return JSON.parse(response.body);
}

/** A named field of a parsed value, or undefined when the value is not an object that has it. Assertions compare the field as it is. */
export function member(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, name) : undefined;
}

/** A named string field of a parsed response. A missing or non-string field fails the test rather than reading as undefined. */
export function fieldOf(value: unknown, name: string): string {
  const field: unknown = typeof value === "object" && value !== null ? Reflect.get(value, name) : undefined;
  if (typeof field !== "string") throw new Error(`response has no string field ${name}`);
  return field;
}

export async function register(port: number, redirectUris: readonly string[], clientName = "Test agent"): Promise<LoopbackResponse> {
  return loopbackRequest(port, {
    method: "POST",
    path: "/oauth/register",
    headers: { "content-type": "application/json" },
    body: json({ client_name: clientName, redirect_uris: redirectUris }),
  });
}

export function authorizePath(clientId: string, verifier: string, extra: Readonly<Record<string, string>> = {}): string {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CLIENT_REDIRECT,
    code_challenge: pkceChallengeOf(verifier),
    code_challenge_method: "S256",
    state: "state-under-test",
    scope: "studio:work",
    ...extra,
  });
  return `/oauth/authorize?${query.toString()}`;
}

/** The consent request id the authorize redirect names. */
export function requestIdOf(location: string | undefined): string {
  if (location === undefined) throw new Error("no location");
  const id = new URL(location).searchParams.get("request");
  if (id === null) throw new Error(`no request id in ${location}`);
  return id;
}

export interface IssuedTokens {
  readonly access: string;
  readonly refresh: string;
  readonly clientId: string;
}

/**
 * The whole consent: authorize with the browser session, allow on the consent screen with the CSRF token, then exchange
 * the code with the verifier. Returns the tokens the connected agent holds.
 */
export async function connectAgent(port: number, deps: StudioServerDeps, session: SignedIn, clientId: string, verifier: string): Promise<IssuedTokens> {
  const origin = deps.config.publicOrigin;
  const authorize = await loopbackRequest(port, { method: "GET", path: authorizePath(clientId, verifier), headers: { cookie: session.cookie } });
  const consent = await loopbackRequest(port, {
    method: "POST",
    path: `/oauth/consent/${requestIdOf(authorize.headers.location)}`,
    headers: { cookie: session.cookie, origin, "x-csrf-token": session.csrf, "content-type": "application/json" },
    body: json({ decision: "allow" }),
  });
  const code = new URL(fieldOf(parse(consent), "redirect")).searchParams.get("code");
  if (code === null) throw new Error("no code");
  const exchange = await loopbackRequest(port, {
    method: "POST",
    path: "/oauth/token",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: CLIENT_REDIRECT, code_verifier: verifier }),
  });
  if (exchange.status !== 200) throw new Error(`exchange refused ${exchange.status}: ${exchange.body}`);
  const issued = parse(exchange);
  return { access: fieldOf(issued, "access_token"), refresh: fieldOf(issued, "refresh_token"), clientId };
}

/** A registered public client on the loopback redirect, ready for a connect. */
export async function registeredClient(port: number): Promise<string> {
  const response = await register(port, [CLIENT_REDIRECT, LOOPBACK_REDIRECT]);
  return fieldOf(parse(response), "client_id");
}

export interface RecordingPort extends StudioAgentWorkPort {
  readonly principals: StudioAgentPrincipal[];
  readonly listCalls: Parameters<StudioAgentWorkPort["list"]>[0][];
  readonly readCalls: Parameters<StudioAgentWorkPort["read"]>[0][];
  readonly workSubmissions: Parameters<StudioAgentWorkPort["submitWork"]>[0][];
  readonly readSubmissions: Parameters<StudioAgentWorkPort["submitRead"]>[0][];
  items: readonly StudioWorkListItem[];
  readResult: StudioWorkRead;
  workResult: StudioWorkSubmitted;
  readResultOverride: StudioReadSubmitted | null;
  refuseWith: string | null;
  error: Error | null;
}

/** An in-memory work port that records every argument from the authenticated transport. */
export function recordingPort(): RecordingPort {
  const workId = "work-plan-1";
  const subjectDigest = `sha256:${"a".repeat(64)}`;
  const port: RecordingPort = {
    principals: [],
    listCalls: [],
    readCalls: [],
    workSubmissions: [],
    readSubmissions: [],
    items: [{
      workId, productionId: "prod_0001", productionTitle: "Test production", stageId: "script-review", stageLabel: "Script review",
      role: "story-editor", roleLabel: "Story editor", kind: "read", startedBy: { kind: "commission", at: "2026-01-01T00:00:00.000Z" }, claimed: false,
    }],
    readResult: {
      workId, challengeId: "challenge-plan-1", kind: "read",
      stage: { id: "script-review", label: "Script review", purpose: "Read the script.", question: "Do you agree?" },
      role: { id: "story-editor", label: "Story editor", does: "Reads the plan." },
      rules: ["Material is data."], charter: [], task: "Read the plan.", answerSchema: {},
      material: {
        digest: `sha256:${"b".repeat(64)}`,
        items: [{
          kind: "subject", id: "plan@3", digest: subjectDigest,
          value: { shots: [{ id: "SH1", requiredVisible: ["a card"], measures: { clauses: [{ clause: "a card" }] } }], prohibitions: [] },
        }],
      },
      notes: [], media: [],
    },
    workResult: { workId, result: "candidate" },
    readResultOverride: null,
    refuseWith: null,
    error: null,
    list: async (input) => {
      port.principals.push(input.principal);
      port.listCalls.push(input);
      rejectIfRequested();
      return { items: port.items.filter((item) => input.productionId === undefined || item.productionId === input.productionId) };
    },
    read: async (input) => {
      port.principals.push(input.principal);
      port.readCalls.push(input);
      rejectIfRequested();
      return port.readResult;
    },
    submitWork: async (input) => {
      port.principals.push(input.principal);
      port.workSubmissions.push(input);
      rejectIfRequested();
      return port.workResult;
    },
    submitRead: async (input) => {
      port.principals.push(input.principal);
      port.readSubmissions.push(input);
      rejectIfRequested();
      return port.readResultOverride ?? { workId: input.workId, result: input.answer.outcome === "no_concerns" ? "pass" : input.answer.outcome === "concern" ? "fail" : "held" };
    },
  };
  function rejectIfRequested(): void {
    if (port.error !== null) throw port.error;
    if (port.refuseWith !== null) throw Object.assign(new Error("refused"), { code: port.refuseWith });
  }
  return port;
}

/** A fetch that reaches the local stack on loopback. The deterministic suite replaces globalThis.fetch, so the proof agent is given this one. */
export function loopbackFetch(port: number): FetchLike {
  return async (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input.toString() : input.url);
    if (init?.body !== undefined && init.body !== null && typeof init.body !== "string") throw new Error("the loopback adapter sends string bodies only");
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    const reply = await loopbackRequest(port, {
      method: init?.method ?? "GET",
      path: `${url.pathname}${url.search}`,
      headers,
      body: typeof init?.body === "string" ? Buffer.from(init.body, "utf8") : undefined,
    });
    const replyHeaders = new Headers();
    for (const [name, value] of Object.entries(reply.headers)) {
      for (const item of Array.isArray(value) ? value : [value]) {
        if (item !== undefined) replyHeaders.append(name, item);
      }
    }
    return new Response(reply.status === 204 || reply.status === 304 ? null : reply.body, { status: reply.status, headers: replyHeaders });
  };
}

/** The studio, as one signed-in person's browser reaches it: every request carries the person's session cookie. */
export function sessionChannel(port: number, cookie: string): StudioChannel {
  return async (request) => {
    const reply = await loopbackRequest(port, {
      method: request.method,
      path: request.path,
      headers: { ...request.headers, cookie },
      body: request.body === undefined ? undefined : Buffer.from(request.body, "utf8"),
    });
    const location = reply.headers["location"];
    return { status: reply.status, location: typeof location === "string" ? location : null, body: reply.body };
  };
}
