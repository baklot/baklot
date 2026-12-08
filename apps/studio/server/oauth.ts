import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { isIPv6 } from "node:net";
import type { StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { studioDayMonth } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { requiresStrictAdmission } from "../../../packages/pipeline/src/hosted/studio/admission-reader.ts";
import { studioOwnerAdmissionFrom, type StudioOwnerAdmissionStamp } from "../../../packages/pipeline/src/hosted/studio/person-admission-state.ts";
import { authDatabaseUidMatches } from "./auth-database-uid.ts";
import type { StudioServerDeps } from "./deps.ts";
import { HttpError } from "./http.ts";
import { accountPath, digestOf, operatorProofVerified, type StudioAccountRecord } from "./identity.ts";
import { readOwnerSessionFrom, type LiveSession, type StudioSessionRecord } from "./session.ts";

/** The only scope newly granted to an agent. Older grants keep their recorded scope. */
export const AGENT_SCOPE = "studio:work";
export const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
export const ACCESS_TOKEN_TTL_SECONDS = ACCESS_TOKEN_TTL_MS / 1000;
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const CODE_TTL_MS = 10 * 60 * 1000;
export const REQUEST_TTL_MS = 10 * 60 * 1000;
/** The consent screen a signed-in person decides on, and the sign-in screen a browser without a session is sent to. */
export const CONSENT_PATH = "/connect-agent";
export const SIGN_IN_PATH = "/signin";

const MAX_CLIENT_NAME = 100;
const MAX_REDIRECT_URI = 2048;
const MAX_REDIRECT_URIS = 5;
const MAX_STATE = 512;
const CONTROL = /[\u0000-\u001f\u007f]/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
/** An S256 challenge is the base64url of a SHA-256 digest: 43 characters. */
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const CLIENT_ID = /^studio-agent-[0-9a-f]{32}$/;
const GRANT_ID = /^studio-grant-[0-9a-f]{32}$/;
const LOOPBACK_HOSTS: Readonly<Record<string, true>> = { "127.0.0.1": true, localhost: true, "[::1]": true };
const GRANT_TYPES = ["authorization_code", "refresh_token"] as const;

export type OAuthErrorCode =
  | "invalid_request"
  | "invalid_client"
  | "invalid_grant"
  | "unsupported_grant_type"
  | "unsupported_response_type"
  | "invalid_scope"
  | "invalid_redirect_uri"
  | "invalid_client_metadata"
  | "access_denied"
  | "not_found"
  | "expired"
  | "invalid_payload";

/** The HTTP status of each refusal. Token and registration errors are 400, as RFC 6749 and 7591 allow for a public client. */
export const OAUTH_STATUS: Readonly<Record<OAuthErrorCode, number>> = {
  invalid_request: 400,
  invalid_client: 400,
  invalid_grant: 400,
  unsupported_grant_type: 400,
  unsupported_response_type: 400,
  invalid_scope: 400,
  invalid_redirect_uri: 400,
  invalid_client_metadata: 400,
  access_denied: 403,
  not_found: 404,
  expired: 410,
  invalid_payload: 400,
};

export class OAuthRefused extends Error {
  readonly code: OAuthErrorCode;

  constructor(code: OAuthErrorCode) {
    super(code);
    this.name = "OAuthRefused";
    this.code = code;
  }
}

export interface AgentClientRecord {
  readonly format: "studio-agent-client-v1";
  readonly clientName: string;
  readonly redirectUris: readonly string[];
  readonly issuedAt: number;
  /** Epoch milliseconds the registration expires. Absent on records written before expiry existed. */
  readonly expiresAt?: number;
}

interface AgentOwnerAdmission extends StudioOwnerAdmissionStamp {
  readonly email: string;
}

interface AuthorizationRequestRecord {
  readonly format: "studio-agent-request-v1";
  readonly clientId: string;
  readonly accountId: string;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly state: string | null;
  readonly scope: string;
  readonly expiresAt: number;
  readonly consumedAt: number | null;
  readonly databaseUid?: string;
  readonly ownerAdmission?: AgentOwnerAdmission;
  readonly operatorProof?: true;
  readonly proofSession?: string;
}

interface CodeRecord {
  readonly format: "studio-agent-code-v1";
  readonly clientId: string;
  readonly accountId: string;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly scope: string;
  readonly expiresAt: number;
  readonly consumedAt: number | null;
  readonly databaseUid?: string;
  readonly ownerAdmission?: AgentOwnerAdmission;
  /** The digest of the operator session that approved this code, when one did. The code is spent with that session (SR1-PROOF-OAUTH). */
  readonly proofSession?: string;
}

export interface AgentGrantRecord {
  readonly format: "studio-agent-grant-v1";
  readonly grantId: string;
  readonly clientId: string;
  readonly clientName: string;
  readonly accountId: string;
  readonly scope: string;
  readonly createdAt: number;
  readonly revokedAt: number | null;
  readonly databaseUid?: string;
  readonly ownerAdmission?: AgentOwnerAdmission;
  /** The digest of the operator session whose consent created this grant. The grant is honoured only while that session is live (SR1-PROOF-OAUTH). */
  readonly proofSession?: string;
}

interface TokenRecord {
  readonly format: "studio-agent-token-v1";
  readonly kind: "access" | "refresh";
  readonly grantId: string;
  readonly clientId: string;
  readonly accountId: string;
  readonly expiresAt: number;
  readonly rotatedAt: number | null;
  readonly databaseUid?: string;
}

interface GrantIndexRecord {
  readonly format: "studio-agent-grant-index-v1";
  readonly grantIds: readonly string[];
}

/** The proof configuration a grant is checked under: absent when the proof is off, so a proof-derived grant is refused. */
export type AgentProofGate = { readonly accountEmail: string } | undefined;

/**
 * Whether the session a code or grant was approved from is still live (SR1-PROOF-OAUTH). A code or grant approved by an
 * operator (proof) session carries that session's digest and is honoured only while the session is unexpired, was not
 * signed out or replaced by a newer mint, belongs to the grant's account, and the account still holds the verified proof
 * marker for the configured proof account. Turning the proof off makes the marker unverifiable, so every derived grant ends
 * with it. A grant approved by an ordinary session names no parent and is unaffected.
 */
async function parentSessionLive(reader: Pick<StateTransaction, "get">, parent: string | undefined, accountId: string, now: number | (() => number), proof: AgentProofGate, databaseUid: string | undefined): Promise<boolean> {
  if (parent === undefined) return true;
  const session = await reader.get<StudioSessionRecord | { readonly revokedAt: number }>(`studioSessions/${parent}`);
  if (session === null || !("accountId" in session) || session.origin !== "operator" || session.accountId !== accountId
    || !authDatabaseUidMatches(databaseUid, session.databaseUid)) return false;
  const account = await reader.get<StudioAccountRecord>(accountPath(accountId));
  return account !== null && operatorProofVerified(proof, account) && (typeof now === "function" ? now() : now) < session.expiresAt;
}

async function ordinaryOwnerLive(reader: Pick<StateTransaction, "get">, accountId: string, admission: AgentOwnerAdmission | undefined, required = false): Promise<boolean> {
  if (!required && !requiresStrictAdmission(reader)) return true;
  if (admission === undefined || admission === null || typeof admission !== "object" || typeof admission.email !== "string"
    || !Number.isSafeInteger(admission.ownerTerm) || admission.ownerTerm < 1
    || !Number.isSafeInteger(admission.admissionGeneration) || admission.admissionGeneration < 1) return false;
  const current = await studioOwnerAdmissionFrom(reader, { accountId, email: admission.email });
  return current !== null && current.ownerTerm === admission.ownerTerm && current.admissionGeneration === admission.admissionGeneration;
}

function clientPath(clientId: string): string {
  return `studioAgentClients/${clientId}`;
}

function requestPath(requestId: string): string {
  return `studioAgentRequests/${digestOf(requestId)}`;
}

function codePath(code: string): string {
  return `studioAgentCodes/${digestOf(code)}`;
}

function grantPath(grantId: string): string {
  return `studioAgentGrants/${grantId}`;
}

/** The record of one issued token, keyed by the SHA-256 of the token. The token itself is never stored. */
export function tokenPath(token: string): string {
  return `studioAgentTokens/${digestOf(token)}`;
}

function grantIndexPath(accountId: string): string {
  return `studioAccountAgentGrants/${accountId}`;
}

function secret(): string {
  return randomBytes(32).toString("base64url");
}

function identifier(prefix: string): string {
  return `${prefix}-${randomBytes(16).toString("hex")}`;
}

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** The S256 challenge a verifier must match: base64url of its SHA-256, no padding (RFC 7636). */
export function pkceChallengeOf(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

/** An https URI, or an http URI on a loopback host, without a fragment (L88). Every other URI is refused. */
export function redirectUriAllowed(raw: string): boolean {
  if (raw === "" || raw.length > MAX_REDIRECT_URI) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.hash !== "") return false;
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:") return LOOPBACK_HOSTS[url.hostname] === true;
  return false;
}

/** The redirect URI with its parameters set. The URI is the registered one, never a value from the request. */
export function redirectWith(uri: string, params: Readonly<Record<string, string>>, state: string | null): string {
  const url = new URL(uri);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  if (state !== null) url.searchParams.set("state", state);
  return url.href;
}

function clientIdOf(value: string): string {
  if (!CLIENT_ID.test(value)) throw new OAuthRefused("invalid_client");
  return value;
}

function grantIdOf(value: string): string {
  if (!GRANT_ID.test(value)) throw new OAuthRefused("not_found");
  return value;
}

function requiredField(form: URLSearchParams, name: string): string {
  const value = form.get(name);
  if (value === null || value === "") throw new OAuthRefused("invalid_request");
  return value;
}

function stringList(value: unknown, allowed: readonly string[], refusal: OAuthErrorCode): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !allowed.includes(item))) throw new OAuthRefused(refusal);
}

interface RegistrationMetadata {
  readonly clientName: string;
  readonly redirectUris: readonly string[];
}

function parseRegistration(body: unknown): RegistrationMetadata {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new OAuthRefused("invalid_client_metadata");
  const name: unknown = Reflect.get(body, "client_name");
  if (typeof name !== "string" || name.trim() === "" || name.length > MAX_CLIENT_NAME || CONTROL.test(name)) throw new OAuthRefused("invalid_client_metadata");
  const uris: unknown = Reflect.get(body, "redirect_uris");
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_REDIRECT_URIS) throw new OAuthRefused("invalid_redirect_uri");
  const allowed: string[] = [];
  for (const uri of uris) {
    if (typeof uri !== "string" || !redirectUriAllowed(uri)) throw new OAuthRefused("invalid_redirect_uri");
    allowed.push(uri);
  }
  const method: unknown = Reflect.get(body, "token_endpoint_auth_method");
  if (method !== undefined && method !== "none") throw new OAuthRefused("invalid_client_metadata");
  stringList(Reflect.get(body, "grant_types"), GRANT_TYPES, "invalid_client_metadata");
  stringList(Reflect.get(body, "response_types"), ["code"], "invalid_client_metadata");
  return { clientName: name, redirectUris: allowed };
}

export interface RegisteredClient {
  readonly client_id: string;
  readonly client_id_issued_at: number;
  readonly client_name: string;
  readonly redirect_uris: readonly string[];
  readonly token_endpoint_auth_method: "none";
  readonly grant_types: readonly string[];
  readonly response_types: readonly string[];
}

/**
 * Dynamic registration limits (SR1-SERVER-001). One client address registers at most `perClientAddressPerHour` clients in a
 * window. The deployment holds at most `liveUnusedRegistrations` unexpired registrations: a registration expires
 * `unusedRegistrationLifetimeMs` after it is issued, and an expired registration is treated as unknown. The store has no
 * delete, so expiry is stored rather than removed. Expiry is not extended by use in this change.
 */
export const REGISTRATION_LIMITS = {
  perClientAddressPerHour: 20,
  perClientAddressWindowMs: 60 * 60 * 1000,
  liveUnusedRegistrations: 1_000,
  unusedRegistrationLifetimeMs: 30 * 24 * 60 * 60 * 1000,
} as const;

const REGISTRATION_LEDGER_PATH = "studioAgentRegistrationLedger/current";

/** The issue times of the registrations not yet expired, in ascending order (SR1-SERVER-001, N1). */
interface RegistrationLedgerRecord {
  readonly format: "studio-agent-registration-ledger-v1";
  readonly issuedAt: readonly number[];
}

interface RegistrationAddressRecord {
  readonly format: "studio-agent-registration-address-v1";
  readonly windowStart: number;
  readonly count: number;
}

/**
 * The key a client address is limited under. An IPv6 client is limited per /64, the subnet one host controls, so a host cannot
 * spread registrations across addresses it owns (SR1-SERVER-001, N1). An IPv4 client, or an IPv4-mapped one, is its own address.
 */
export function registrationKeyOf(client: string): string {
  const bare = client.split("%")[0] ?? client;
  const mapped = /(\d+\.\d+\.\d+\.\d+)$/.exec(bare);
  if (mapped !== null) return mapped[1]!;
  if (!isIPv6(bare)) return bare;
  const halves = bare.split("::");
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const groups = [...head, ...Array<string>(8 - head.length - tail.length).fill("0"), ...tail];
  return `${groups.slice(0, 4).map((group) => group.padStart(4, "0")).join(":")}::/64`;
}

function registrationAddressPath(client: string): string {
  return `studioAgentRegistrationAddresses/${digestOf(registrationKeyOf(client))}`;
}

/**
 * The registrations still unexpired at now. A registration expires `unusedRegistrationLifetimeMs` after it was issued, so the
 * lockout lasts exactly as long as the registrations it counts (SR1-SERVER-001, N1). Windowed counts cannot tell which earlier
 * registrations have expired, so the issue times are kept and the expired ones are dropped on every write.
 */
function liveIssues(record: RegistrationLedgerRecord | null, now: number): number[] {
  const span = REGISTRATION_LIMITS.unusedRegistrationLifetimeMs;
  return (record?.issuedAt ?? []).filter((issuedAt) => now < issuedAt + span);
}

/** A registration past its expiry is unknown (SR1-SERVER-001). Records written before expiry existed do not expire. */
function liveClient(record: AgentClientRecord | null, now: number): AgentClientRecord | null {
  return record === null || (record.expiresAt !== undefined && now >= record.expiresAt) ? null : record;
}

/**
 * Dynamic client registration (RFC 7591) for a public client: the redirect URIs are checked here, before anything is stored.
 * The client address and the quota are checked and counted in the same transaction as the write, and a refusal writes nothing.
 */
export async function registerClient(deps: StudioServerDeps, body: unknown, client: string): Promise<RegisteredClient> {
  const metadata = parseRegistration(body);
  const clientId = identifier("studio-agent");
  const now = deps.clock.now();
  await deps.db.transaction(async (tx) => {
    const issued = liveIssues(await tx.get<RegistrationLedgerRecord>(REGISTRATION_LEDGER_PATH), now);
    const address = await tx.get<RegistrationAddressRecord>(registrationAddressPath(client));
    const hourly = address !== null && now - address.windowStart < REGISTRATION_LIMITS.perClientAddressWindowMs ? address : null;
    if (issued.length >= REGISTRATION_LIMITS.liveUnusedRegistrations) throw new HttpError(429, "rate_limited");
    if ((hourly?.count ?? 0) >= REGISTRATION_LIMITS.perClientAddressPerHour) throw new HttpError(429, "rate_limited");
    tx.create<AgentClientRecord>(clientPath(clientId), {
      format: "studio-agent-client-v1",
      clientName: metadata.clientName,
      redirectUris: metadata.redirectUris,
      issuedAt: now,
      expiresAt: now + REGISTRATION_LIMITS.unusedRegistrationLifetimeMs,
    });
    tx.set<RegistrationAddressRecord>(registrationAddressPath(client), {
      format: "studio-agent-registration-address-v1",
      windowStart: hourly?.windowStart ?? now,
      count: (hourly?.count ?? 0) + 1,
    });
    tx.set<RegistrationLedgerRecord>(REGISTRATION_LEDGER_PATH, { format: "studio-agent-registration-ledger-v1", issuedAt: [...issued, now] });
  });
  return {
    client_id: clientId,
    client_id_issued_at: Math.floor(now / 1000),
    client_name: metadata.clientName,
    redirect_uris: metadata.redirectUris,
    token_endpoint_auth_method: "none",
    grant_types: GRANT_TYPES,
    response_types: ["code"],
  };
}

export interface AuthorizeTarget {
  readonly clientId: string;
  readonly clientName: string;
  readonly redirectUri: string;
}

/**
 * The client and redirect URI a request names, validated before any redirect is built. A refusal here is answered with a
 * plain error, never a redirect, because the redirect URI is not yet trusted.
 */
export async function resolveAuthorizeTarget(deps: StudioServerDeps, query: URLSearchParams): Promise<AuthorizeTarget> {
  const clientId = clientIdOf(query.get("client_id") ?? "");
  const client = liveClient(await deps.db.get<AgentClientRecord>(clientPath(clientId)), deps.clock.now());
  if (client === null) throw new OAuthRefused("invalid_client");
  const redirectUri = query.get("redirect_uri") ?? "";
  if (!client.redirectUris.includes(redirectUri)) throw new OAuthRefused("invalid_redirect_uri");
  return { clientId, clientName: client.clientName, redirectUri };
}

export interface AuthorizeParams {
  readonly codeChallenge: string;
  readonly state: string | null;
  readonly scope: string;
}

/**
 * The authorization parameters after the redirect URI is trusted. S256 is the only challenge method (L88): `plain` is refused.
 * A refusal here is returned to the registered redirect URI with its error code and state.
 */
export function checkAuthorizeParams(query: URLSearchParams): AuthorizeParams | { readonly error: OAuthErrorCode; readonly state: string | null } {
  const state = query.get("state");
  if (state !== null && (state.length > MAX_STATE || CONTROL.test(state))) return { error: "invalid_request", state: null };
  if (query.get("response_type") !== "code") return { error: "unsupported_response_type", state };
  if (query.get("code_challenge_method") !== "S256") return { error: "invalid_request", state };
  const challenge = query.get("code_challenge") ?? "";
  if (!CHALLENGE.test(challenge)) return { error: "invalid_request", state };
  const scope = query.get("scope") ?? AGENT_SCOPE;
  if (scope !== AGENT_SCOPE) return { error: "invalid_scope", state };
  return { codeChallenge: challenge, state, scope };
}

/** Records a pending consent for a signed-in person. The request is single use and expires in REQUEST_TTL_MS. */
export async function openAuthorizationRequest(deps: StudioServerDeps, target: AuthorizeTarget, params: AuthorizeParams, accountId: string, proofSession?: string): Promise<string> {
  const requestId = secret();
  const now = deps.clock.now();
  const record: AuthorizationRequestRecord = {
    format: "studio-agent-request-v1",
    clientId: target.clientId,
    accountId,
    redirectUri: target.redirectUri,
    codeChallenge: params.codeChallenge,
    state: params.state,
    scope: params.scope,
    expiresAt: now + REQUEST_TTL_MS,
    consumedAt: null,
    ...(deps.databaseUid === undefined ? {} : { databaseUid: deps.databaseUid }),
  };
  await deps.db.transaction(async (tx) => {
    if (deps.databaseUid === undefined && !requiresStrictAdmission(tx)) {
      tx.create<AuthorizationRequestRecord>(requestPath(requestId), record);
      return;
    }
    const account = await tx.get<StudioAccountRecord>(accountPath(accountId));
    if (account === null) throw new OAuthRefused("access_denied");
    if (operatorProofVerified(deps.proof, account)) {
      if (proofSession === undefined || !await parentSessionLive(tx, proofSession, accountId, now, deps.proof, deps.databaseUid)) throw new OAuthRefused("access_denied");
      tx.create<AuthorizationRequestRecord>(requestPath(requestId), { ...record, operatorProof: true, proofSession });
      return;
    }
    const stamp = await studioOwnerAdmissionFrom(tx, { accountId, email: account.email });
    if (stamp === null) throw new OAuthRefused("access_denied");
    tx.create<AuthorizationRequestRecord>(requestPath(requestId), { ...record, ownerAdmission: { email: account.email, ...stamp } });
  });
  return requestId;
}

/** The request the signed-in account owns and that is still open. Another account's request is not found, not forbidden. */
function openRequest(record: AuthorizationRequestRecord | null, accountId: string, now: number, databaseUid: string | undefined): AuthorizationRequestRecord {
  if (record === null || record.accountId !== accountId || record.consumedAt !== null
    || !authDatabaseUidMatches(databaseUid, record.databaseUid)) throw new OAuthRefused("not_found");
  if (now >= record.expiresAt) throw new OAuthRefused("expired");
  return record;
}

export interface ConsentView {
  readonly clientName: string;
  readonly redirectOrigin: string;
  readonly scope: string;
  readonly expiresAt: number;
  readonly expiry: string;
}

export async function consentView(deps: StudioServerDeps, requestId: string, accountId: string, timeZone = ""): Promise<ConsentView> {
  const { record, client } = await deps.db.transaction(async (tx) => {
    const now = deps.clock.now();
    const record = openRequest(await tx.get<AuthorizationRequestRecord>(requestPath(requestId)), accountId, now, deps.databaseUid);
    if (deps.databaseUid !== undefined || requiresStrictAdmission(tx)) {
      const allowed = record.operatorProof === true
        ? record.proofSession !== undefined && await parentSessionLive(tx, record.proofSession, accountId, now, deps.proof, deps.databaseUid)
        : await ordinaryOwnerLive(tx, accountId, record.ownerAdmission, true);
      if (!allowed) throw new OAuthRefused("not_found");
    }
    const client = liveClient(await tx.get<AgentClientRecord>(clientPath(record.clientId)), now);
    if (client === null) throw new OAuthRefused("not_found");
    return { record, client };
  });
  const options: Intl.DateTimeFormatOptions = {
    year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short",
  };
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-GB", { ...options, timeZone: timeZone || "UTC" });
  } catch {
    formatter = new Intl.DateTimeFormat("en-GB", { ...options, timeZone: "UTC" });
  }
  const when = new Date(record.expiresAt);
  const parts = formatter.formatToParts(when);
  const part = (name: "year" | "hour" | "minute" | "timeZoneName"): string => {
    const value = parts.find((item) => item.type === name)?.value;
    if (value === undefined) throw new Error(`missing date-time part: ${name}`);
    return value;
  };
  const expiry = `This request ends ${studioDayMonth(when.toISOString(), timeZone)} ${part("year")}, ${part("hour")}:${part("minute")} ${part("timeZoneName")}.`;
  return { clientName: client.clientName, redirectOrigin: new URL(record.redirectUri).origin, scope: record.scope, expiresAt: record.expiresAt, expiry };
}

/**
 * The person's decision on the consent screen. The request is consumed whatever the decision. An allow issues a single-use
 * code bound to the challenge; a deny returns access_denied to the registered redirect URI. `proofSession` is the digest of
 * the operator session that decided, when one did: the code, and the grant it becomes, are then bound to that session.
 */
export async function decideConsent(deps: StudioServerDeps, requestId: string, accountId: string, decision: "allow" | "deny", proofSession?: string, approver?: LiveSession): Promise<string> {
  return deps.db.transaction(async (tx) => {
    const record = openRequest(await tx.get<AuthorizationRequestRecord>(requestPath(requestId)), accountId, deps.clock.now(), deps.databaseUid);
    const strict = deps.databaseUid !== undefined || requiresStrictAdmission(tx);
    if (decision === "allow" && strict) {
      const authorized = record.operatorProof === true
        ? proofSession !== undefined && record.proofSession === proofSession && await parentSessionLive(tx, proofSession, accountId, () => deps.clock.now(), deps.proof, deps.databaseUid)
        : proofSession === undefined && await ordinaryOwnerLive(tx, accountId, record.ownerAdmission, true);
      if (!authorized) throw new OAuthRefused("access_denied");
    }
    if (approver !== undefined && (approver.accountId !== accountId
      || !await readOwnerSessionFrom(deps, tx, approver, { fresh: decision === "allow" }))) throw new OAuthRefused("access_denied");
    if (strict && approver === undefined) throw new OAuthRefused("access_denied");
    const now = deps.clock.now();
    openRequest(record, accountId, now, deps.databaseUid);
    if (decision === "allow" && approver !== undefined && !approver.operatorIssued && now >= approver.freshUntil) throw new OAuthRefused("access_denied");
    tx.set<AuthorizationRequestRecord>(requestPath(requestId), { ...record, consumedAt: now });
    if (decision === "deny") return redirectWith(record.redirectUri, { error: "access_denied" }, record.state);
    const code = secret();
    tx.create<CodeRecord>(codePath(code), {
      format: "studio-agent-code-v1",
      clientId: record.clientId,
      accountId,
      redirectUri: record.redirectUri,
      codeChallenge: record.codeChallenge,
      scope: record.scope,
      expiresAt: now + CODE_TTL_MS,
      consumedAt: null,
      ...(record.databaseUid === undefined ? {} : { databaseUid: record.databaseUid }),
      ...(record.ownerAdmission === undefined ? {} : { ownerAdmission: record.ownerAdmission }),
      ...(proofSession === undefined ? {} : { proofSession }),
    });
    return redirectWith(record.redirectUri, { code }, record.state);
  });
}

export interface TokenResponseBody {
  readonly access_token: string;
  readonly token_type: "Bearer";
  readonly expires_in: number;
  readonly refresh_token: string;
  readonly scope: string;
}

interface IssuedTokens {
  readonly access: string;
  readonly refresh: string;
}

type TokenOutcome = { readonly ok: true; readonly tokens: IssuedTokens; readonly scope: string } | { readonly ok: false; readonly error: OAuthErrorCode };

function refused(error: OAuthErrorCode): TokenOutcome {
  return { ok: false, error };
}

function tokenBody(tokens: IssuedTokens, scope: string): TokenResponseBody {
  return { access_token: tokens.access, token_type: "Bearer", expires_in: ACCESS_TOKEN_TTL_SECONDS, refresh_token: tokens.refresh, scope };
}

/** Writes one access and one refresh token. Their records hold digests only. Call it after every read in the transaction. */
function issueTokens(tx: StateTransaction, input: { readonly grantId: string; readonly clientId: string; readonly accountId: string; readonly now: number; readonly databaseUid?: string }): IssuedTokens {
  const access = secret();
  const refresh = secret();
  const base = { format: "studio-agent-token-v1" as const, grantId: input.grantId, clientId: input.clientId, accountId: input.accountId, rotatedAt: null,
    ...(input.databaseUid === undefined ? {} : { databaseUid: input.databaseUid }) };
  tx.create<TokenRecord>(tokenPath(access), { ...base, kind: "access", expiresAt: input.now + ACCESS_TOKEN_TTL_MS });
  tx.create<TokenRecord>(tokenPath(refresh), { ...base, kind: "refresh", expiresAt: input.now + REFRESH_TOKEN_TTL_MS });
  return { access, refresh };
}

async function exchangeCode(deps: StudioServerDeps, form: URLSearchParams): Promise<TokenResponseBody> {
  const clientId = clientIdOf(requiredField(form, "client_id"));
  const code = requiredField(form, "code");
  const redirectUri = requiredField(form, "redirect_uri");
  const verifier = requiredField(form, "code_verifier");
  if (!VERIFIER.test(verifier)) throw new OAuthRefused("invalid_request");
  const outcome = await deps.db.transaction(async (tx): Promise<TokenOutcome> => {
    const client = await tx.get<AgentClientRecord>(clientPath(clientId));
    const record = await tx.get<CodeRecord>(codePath(code));
    if (liveClient(client, deps.clock.now()) === null) return refused("invalid_client");
    if (record === null || record.clientId !== clientId || record.redirectUri !== redirectUri || record.consumedAt !== null
      || !authDatabaseUidMatches(deps.databaseUid, record.databaseUid)) return refused("invalid_grant");
    const index = await tx.get<GrantIndexRecord>(grantIndexPath(record.accountId));
    const ownerLive = record.proofSession !== undefined || await ordinaryOwnerLive(tx, record.accountId, record.ownerAdmission, deps.databaseUid !== undefined);
    const parentLive = await parentSessionLive(tx, record.proofSession, record.accountId, () => deps.clock.now(), deps.proof, deps.databaseUid);
    const now = deps.clock.now();
    if (liveClient(client, now) === null) return refused("invalid_client");
    if (now >= record.expiresAt) return refused("invalid_grant");
    // The presentation spends the code whatever its verifier says, so a guessed verifier gets one try per code.
    tx.set<CodeRecord>(codePath(code), { ...record, consumedAt: now });
    if (!parentLive || !ownerLive) return refused("invalid_grant");
    if (!sameText(pkceChallengeOf(verifier), record.codeChallenge)) return refused("invalid_grant");
    const grantId = identifier("studio-grant");
    tx.create<AgentGrantRecord>(grantPath(grantId), {
      format: "studio-agent-grant-v1",
      grantId,
      clientId,
      clientName: client!.clientName,
      accountId: record.accountId,
      scope: record.scope,
      createdAt: now,
      ...(record.databaseUid === undefined ? {} : { databaseUid: record.databaseUid }),
      ...(record.ownerAdmission === undefined ? {} : { ownerAdmission: record.ownerAdmission }),
      ...(record.proofSession === undefined ? {} : { proofSession: record.proofSession }),
      revokedAt: null,
    });
    tx.set<GrantIndexRecord>(grantIndexPath(record.accountId), {
      format: "studio-agent-grant-index-v1",
      grantIds: [...(index?.grantIds ?? []), grantId],
    });
    return { ok: true, tokens: issueTokens(tx, { grantId, clientId, accountId: record.accountId, now, ...(record.databaseUid === undefined ? {} : { databaseUid: record.databaseUid }) }), scope: record.scope };
  });
  if (!outcome.ok) throw new OAuthRefused(outcome.error);
  return tokenBody(outcome.tokens, outcome.scope);
}

async function refreshTokens(deps: StudioServerDeps, form: URLSearchParams): Promise<TokenResponseBody> {
  const clientId = clientIdOf(requiredField(form, "client_id"));
  const token = requiredField(form, "refresh_token");
  const scope = form.get("scope");
  const outcome = await deps.db.transaction(async (tx): Promise<TokenOutcome> => {
    const record = await tx.get<TokenRecord>(tokenPath(token));
    if (record !== null && !authDatabaseUidMatches(deps.databaseUid, record.databaseUid)) return refused("invalid_grant");
    if (record !== null && record.kind === "refresh" && record.clientId === clientId && record.rotatedAt !== null) {
      // Reuse of a spent refresh token means the family leaked: the grant is revoked with its access and refresh tokens (SR1-SERVER-002).
      const reused = await tx.get<AgentGrantRecord>(grantPath(record.grantId));
      if (reused !== null && reused.revokedAt === null && reused.accountId === record.accountId && reused.clientId === clientId
        && authDatabaseUidMatches(deps.databaseUid, reused.databaseUid)) tx.set<AgentGrantRecord>(grantPath(record.grantId), { ...reused, revokedAt: deps.clock.now() });
      return refused("invalid_grant");
    }
    // A client past its registration expiry cannot refresh, as it cannot authorize or exchange a code (N3).
    const client = await tx.get<AgentClientRecord>(clientPath(clientId));
    if (liveClient(client, deps.clock.now()) === null) return refused("invalid_client");
    if (record === null || record.kind !== "refresh" || record.clientId !== clientId) {
      return refused("invalid_grant");
    }
    const grant = await tx.get<AgentGrantRecord>(grantPath(record.grantId));
    if (grant === null || grant.revokedAt !== null || grant.accountId !== record.accountId || grant.clientId !== clientId
      || !authDatabaseUidMatches(deps.databaseUid, grant.databaseUid)) return refused("invalid_grant");
    if (scope !== null && scope !== "" && scope !== grant.scope) return refused("invalid_scope");
    if (grant.proofSession === undefined && !await ordinaryOwnerLive(tx, grant.accountId, grant.ownerAdmission, deps.databaseUid !== undefined)) return refused("invalid_grant");
    if (!(await parentSessionLive(tx, grant.proofSession, grant.accountId, () => deps.clock.now(), deps.proof, deps.databaseUid))) return refused("invalid_grant");
    const now = deps.clock.now();
    if (liveClient(client, now) === null) return refused("invalid_client");
    if (now >= record.expiresAt) return refused("invalid_grant");
    // Rotation: the presented refresh token is spent, and the new pair replaces it.
    tx.set<TokenRecord>(tokenPath(token), { ...record, rotatedAt: now });
    return { ok: true, tokens: issueTokens(tx, { grantId: record.grantId, clientId, accountId: record.accountId, now,
      ...(record.databaseUid === undefined ? {} : { databaseUid: record.databaseUid }) }), scope: grant.scope };
  });
  if (!outcome.ok) throw new OAuthRefused(outcome.error);
  return tokenBody(outcome.tokens, outcome.scope);
}

/** The token endpoint (RFC 6749 section 4.1.3 and 6). Only the authorization_code and refresh_token grants exist. */
export async function tokenRequest(deps: StudioServerDeps, form: URLSearchParams): Promise<TokenResponseBody> {
  const grantType = form.get("grant_type");
  if (grantType === "authorization_code") return exchangeCode(deps, form);
  if (grantType === "refresh_token") return refreshTokens(deps, form);
  throw new OAuthRefused("unsupported_grant_type");
}

/**
 * Revocation (RFC 7009). It revokes the grant the token belongs to, so every token of that grant is refused at /mcp. A
 * token this client does not hold is a no-op, and the endpoint answers 200 either way.
 */
export async function revokeToken(deps: StudioServerDeps, form: URLSearchParams): Promise<void> {
  const token = requiredField(form, "token");
  const clientId = clientIdOf(requiredField(form, "client_id"));
  const now = deps.clock.now();
  await deps.db.transaction(async (tx) => {
    const record = await tx.get<TokenRecord>(tokenPath(token));
    if (record === null || record.clientId !== clientId || !authDatabaseUidMatches(deps.databaseUid, record.databaseUid)) return;
    const grant = await tx.get<AgentGrantRecord>(grantPath(record.grantId));
    if (grant === null || grant.revokedAt !== null || grant.clientId !== clientId || grant.accountId !== record.accountId
      || !authDatabaseUidMatches(deps.databaseUid, grant.databaseUid)) return;
    tx.set<AgentGrantRecord>(grantPath(record.grantId), { ...grant, revokedAt: now });
  });
}

export interface AgentAccess {
  /** The bearer token the request presented. It is never stored, and never returned to a browser. */
  readonly token: string;
  readonly accountId: string;
  readonly clientId: string;
  readonly grantId: string;
  readonly scope: string;
  readonly expiresAt: number;
  readonly databaseUid?: string;
  readonly ownerAdmissionRequired?: true;
}

export class AgentAccessLost extends Error {
  constructor() {
    super("Agent access is no longer current");
    this.name = "AgentAccessLost";
  }
}

/** Shared grant standing for bearer authentication and the Connected agents view. */
async function grantAdmissionLive(reader: Pick<StateTransaction, "get">, grant: AgentGrantRecord, now: number, proof: AgentProofGate, databaseUid: string | undefined, required: boolean): Promise<boolean> {
  if (grant.revokedAt !== null || !authDatabaseUidMatches(databaseUid, grant.databaseUid)) return false;
  if (!await parentSessionLive(reader, grant.proofSession, grant.accountId, now, proof, databaseUid)) return false;
  return grant.proofSession !== undefined || await ordinaryOwnerLive(reader, grant.accountId, grant.ownerAdmission, required);
}

async function agentAccessFrom(reader: Pick<StateTransaction, "get">, token: string, now: number, proof: AgentProofGate, databaseUid: string | undefined, required = false): Promise<AgentAccess | null> {
  const record = await reader.get<TokenRecord>(tokenPath(token));
  if (record === null || record.kind !== "access" || now >= record.expiresAt || !authDatabaseUidMatches(databaseUid, record.databaseUid)) return null;
  const grant = await reader.get<AgentGrantRecord>(grantPath(record.grantId));
  if (grant === null || grant.grantId !== record.grantId || grant.accountId !== record.accountId || grant.clientId !== record.clientId
    || !await grantAdmissionLive(reader, grant, now, proof, databaseUid, required)) return null;
  return { token, accountId: record.accountId, clientId: record.clientId, grantId: record.grantId, scope: grant.scope, expiresAt: record.expiresAt,
    ...(databaseUid === undefined ? {} : { databaseUid }), ...((required || requiresStrictAdmission(reader)) ? { ownerAdmissionRequired: true as const } : {}) };
}

/** The access token's grant when the token is live: unexpired, an access token, its grant not revoked and, for a proof grant, its parent session live. Otherwise null. */
export async function verifyAccessToken(deps: StudioServerDeps, token: string): Promise<AgentAccess | null> {
  return deps.db.transaction((tx) => agentAccessFrom(tx, token, deps.clock.now(), deps.proof, deps.databaseUid, deps.databaseUid !== undefined));
}

/** Recheck the authenticated token through the transaction that protects its operation. `proof` is the studio's proof configuration; without it a proof-derived grant fails closed. */
export async function assertAgentAccessCurrent(reader: Pick<StateTransaction, "get">, agent: AgentAccess, now: number, proof?: AgentProofGate): Promise<void> {
  const current = await agentAccessFrom(reader, agent.token, now, proof, agent.databaseUid, agent.ownerAdmissionRequired === true);
  if (current === null || current.accountId !== agent.accountId || current.clientId !== agent.clientId ||
      current.grantId !== agent.grantId || current.scope !== agent.scope || current.expiresAt !== agent.expiresAt) {
    throw new AgentAccessLost();
  }
}

export interface AgentGrantView {
  readonly grantId: string;
  readonly clientId: string;
  readonly clientName: string;
  readonly scope: string;
  readonly createdAt: number;
  readonly revokedAt: number | null;
}

/** The agents an account has connected, newest first, for the Connected agents list. */
export async function listAgentGrants(deps: Pick<StudioServerDeps, "db">, accountId: string): Promise<AgentGrantView[]> {
  const index = await deps.db.get<GrantIndexRecord>(grantIndexPath(accountId));
  const grants: AgentGrantRecord[] = [];
  for (const grantId of index?.grantIds ?? []) {
    const grant = await deps.db.get<AgentGrantRecord>(grantPath(grantId));
    if (grant !== null && grant.accountId === accountId) grants.push(grant);
  }
  return grants
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((grant) => ({ grantId: grant.grantId, clientId: grant.clientId, clientName: grant.clientName, scope: grant.scope, createdAt: grant.createdAt, revokedAt: grant.revokedAt }));
}

/** A grant can require reconnection even when it was never manually revoked. */
export async function listEffectiveAgentGrants(deps: StudioServerDeps, accountId: string): Promise<Array<AgentGrantView & { readonly effectiveStatus: "connected" | "reconnect_required" | "revoked" }>> {
  return deps.db.transaction(async (tx) => {
    const index = await tx.get<GrantIndexRecord>(grantIndexPath(accountId));
    const records = await Promise.all((index?.grantIds ?? []).map((id) => tx.get<AgentGrantRecord>(grantPath(id))));
    const grants = records.filter((grant): grant is AgentGrantRecord => grant !== null && grant.accountId === accountId);
    return Promise.all(grants.sort((a, b) => b.createdAt - a.createdAt).map(async (grant) => ({
      grantId: grant.grantId, clientId: grant.clientId, clientName: grant.clientName, scope: grant.scope, createdAt: grant.createdAt, revokedAt: grant.revokedAt,
      effectiveStatus: grant.revokedAt !== null ? "revoked" as const
        : await grantAdmissionLive(tx, grant, deps.clock.now(), deps.proof, deps.databaseUid, deps.databaseUid !== undefined) ? "connected" as const : "reconnect_required" as const,
    })));
  });
}

/** Revokes one of the account's grants from the Connected agents list. A grant of another account is not found. */
export async function revokeAgentGrant(deps: StudioServerDeps, accountId: string, grantId: string): Promise<"revoked" | "already_revoked"> {
  const id = grantIdOf(grantId);
  const now = deps.clock.now();
  return deps.db.transaction(async (tx): Promise<"revoked" | "already_revoked"> => {
    const grant = await tx.get<AgentGrantRecord>(grantPath(id));
    if (grant === null || grant.accountId !== accountId) throw new OAuthRefused("not_found");
    if (grant.revokedAt !== null) return "already_revoked";
    tx.set<AgentGrantRecord>(grantPath(id), { ...grant, revokedAt: now });
    return "revoked";
  });
}

/** RFC 9728 protected-resource metadata: the MCP resource and the one authorization server that guards it. */
export function protectedResourceMetadata(origin: string) {
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: [AGENT_SCOPE],
    bearer_methods_supported: ["header"],
  };
}

/** RFC 8414 authorization-server metadata. S256 is the only challenge method and public clients are the only clients. */
export function authorizationServerMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: GRANT_TYPES,
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [AGENT_SCOPE],
  };
}
