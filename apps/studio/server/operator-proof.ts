/**
 * The operator-issued proof session (L75). The deployed proof runner signs a request with an Ed25519 key that lives only
 * in its protected environment; the route verifies it, registers the supplied passkey as the configured account's only
 * operator passkey, and returns a 30-minute operator session. The route exists only when the proof environment is
 * configured: production passes operatorProofRoutes(deps.proof), and an unconfigured deployment has no such route, so
 * the path answers exactly like an unknown path (404). The route is also the only writer of the account's proof marker
 * (SR-1), and it writes the marker only as it creates the account: the first mint makes a dedicated identity and never
 * adopts one, and every later mint is accepted only for an account that already carries this address's valid marker
 * (SR1-ACCOUNT-ADOPTION). The signed message names the deployment's public origin, so a request signed for one deployment
 * is refused by every other that trusts the same key (SR-1 audience).
 */
import { createHash, createPublicKey, randomBytes, verify, type KeyObject } from "node:crypto";
import { cose, decodeCredentialPublicKey } from "@simplewebauthn/server/helpers";
import { StateValueIntegrityError } from "../../../packages/pipeline/src/hosted/state-values.ts";
import type { StudioProofEnvironment } from "./config.ts";
import { HttpError, type StudioContext, type StudioRoute, type StudioRouteModule } from "./http.ts";
import { accountPath, digestOf, identityPath, mintAccountId, normalizeEmail, OPERATOR_PROOF_KIND, operatorProofVerified, type StudioAccountRecord, type StudioIdentityRecord, type StudioProofMarker, writeIdentity } from "./identity.ts";
import { passkeyCredentialPath, passkeySummaryPath, readPasskeySummary, type StoredPasskeyCredential, type StoredPasskeySummary } from "./passkeys.ts";
import { sessionCookieName, sessionPath, type StudioSessionRecord } from "./session.ts";

export const OPERATOR_PROOF_PATH = "/__operator/proof-session";
/** The first line of the signed message. A version label, so a future format cannot be confused with this one. v2 signs the deployment's origin on the line after it. */
export const OPERATOR_SIGNING_LABEL = "backlot-studio-operator-v2";
export const OPERATOR_UID_SIGNING_LABEL = "backlot-studio-operator-v3";
/** A request's timestamp is accepted within this distance of the server clock, in either direction (L75). */
export const OPERATOR_TIMESTAMP_WINDOW_MS = 120_000;
/** A nonce is remembered this long. A signed timestamp is only accepted inside the window, so this covers replay. */
export const OPERATOR_NONCE_LIFETIME_MS = 10 * 60_000;
export const OPERATOR_SESSION_TTL_MS = 30 * 60_000;
/** At most this many successes per deployment in any rolling hour (L75). */
export const OPERATOR_SUCCESS_LIMIT = 10;
export const OPERATOR_SUCCESS_WINDOW_MS = 60 * 60_000;

const OPERATOR_BODY_LIMIT = 8 * 1024;
const ES256 = -7;
const P256_CURVE = 1;
const COSE_EC2 = 2;
const NONCE_BYTES = 32;
const SIGNATURE_BYTES = 64;
const CREDENTIAL_ID_MAX_BYTES = 1023;
const COSE_KEY_MAX_BYTES = 512;
const TIMESTAMP = /^[1-9][0-9]{0,14}$/;
const NONCE = /^[A-Za-z0-9_-]{43}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

const NONCE_FORMAT = "studio-operator-nonce-v1";
const EVENT_FORMAT = "studio-operator-event-v1";
const INDEX_FORMAT = "studio-operator-passkeys-v1";
const SESSIONS_FORMAT = "studio-operator-sessions-v1";
const RATE_FORMAT = "studio-operator-rate-v1";
/** A singleton. Firestore document paths need an even number of components, so the singleton carries a second segment (SR1-SERVER-005). */
const RATE_PATH = "studioOperatorRate/current";

/** The passkey the runner supplies. The public key is the COSE_Key of an ES256 P-256 key, base64url. */
export interface OperatorPasskey {
  readonly credentialId: string;
  readonly publicKey: string;
  readonly algorithm: typeof ES256;
}

interface OperatorNonceRecord {
  readonly format: typeof NONCE_FORMAT;
  readonly expiresAt: number;
}

interface OperatorEventRecord {
  readonly format: typeof EVENT_FORMAT;
  readonly accountId: string;
  readonly emailDigest: string;
  readonly credentialDigest: string;
  readonly sessionDigest: string;
  readonly clientIp: string | null;
  readonly at: number;
}

/** The credential ids this account's operator passkey has been registered under. The route keeps only the latest. */
interface OperatorPasskeyIndex {
  readonly format: typeof INDEX_FORMAT;
  readonly credentialIds: readonly string[];
}

/** The digests of the operator sessions this account holds. Issuing a new proof session revokes every one of them. */
interface OperatorSessionsIndex {
  readonly format: typeof SESSIONS_FORMAT;
  readonly sessionDigests: readonly string[];
}

/** The shape session.ts writes when it revokes a session: the account and address are dropped, the record is overwritten. */
interface RevokedSessionRecord {
  readonly format: "studio-session-v1";
  readonly revokedAt: number;
}

interface OperatorRateRecord {
  readonly format: typeof RATE_FORMAT;
  /** Epoch milliseconds of the most recent successes, at most OPERATOR_SUCCESS_LIMIT of them. */
  readonly successes: readonly number[];
}

/** The configured proof account and its verifying key, prepared once at startup. */
interface ArmedProof {
  readonly email: string;
  readonly publicKey: KeyObject;
}

/**
 * The operator route for a configured proof environment, or no route at all. The route takes no email: it can only act
 * for the configured account. An unusable public key throws here, so a deployment with a bad key fails to start.
 */
export function operatorProofRoutes(proof: StudioProofEnvironment | undefined): StudioRouteModule {
  if (proof === undefined) return [];
  const armed: ArmedProof = { email: normalizeEmail(proof.accountEmail), publicKey: operatorPublicKeyOf(proof.operatorPublicKeyPem) };
  const route: StudioRoute = {
    method: "POST",
    path: OPERATOR_PROOF_PATH,
    bodyLimit: OPERATOR_BODY_LIMIT,
    handle: (ctx) => proofSession(ctx, armed),
  };
  return [route];
}

/**
 * The exact bytes the operator signs: the label, the audience when the route binds one, the method, path, timestamp, nonce
 * and SHA-256 of the raw body, one per line and with no trailing newline. The runner and the route both build it here. A
 * route signs under its own label; the proof session keeps the default and always names its audience, the studio's public
 * origin, so a request signed for one deployment cannot be replayed to another that trusts the same key.
 */
export function operatorSigningMessage(input: {
  readonly audience?: string;
  readonly databaseUid?: string;
  readonly method: string;
  readonly path: string;
  readonly timestamp: string;
  readonly nonce: string;
  readonly body: Uint8Array;
}, label = OPERATOR_SIGNING_LABEL): string {
  const bodyDigest = createHash("sha256").update(input.body).digest("hex");
  const head = input.audience === undefined ? [label] : input.databaseUid === undefined ? [label, input.audience] : [label, input.audience, input.databaseUid];
  return [...head, input.method, input.path, input.timestamp, input.nonce, bodyDigest].join("\n");
}

/**
 * Checks an operator request's headers, its timestamp window and its Ed25519 signature over the message for this path and
 * label. It reads no store. It throws the HttpError codes the proof route has always answered, and returns the timestamp
 * and the nonce, which the caller records.
 */
export function verifyOperatorRequest(
  ctx: Pick<StudioContext, "method" | "headers" | "body">,
  input: { readonly publicKey: KeyObject; readonly path: string; readonly label: string; readonly now: number; readonly audience?: string; readonly databaseUid?: string },
): { readonly timestamp: string; readonly nonce: string } {
  const timestamp = headerText(ctx.headers["x-operator-timestamp"]);
  const nonce = headerText(ctx.headers["x-operator-nonce"]);
  const signature = headerText(ctx.headers["x-operator-signature"]);
  if (timestamp === undefined || !TIMESTAMP.test(timestamp)) throw new HttpError(401, "invalid_signature");
  if (Math.abs(input.now - Number(timestamp)) > OPERATOR_TIMESTAMP_WINDOW_MS) throw new HttpError(401, "stale_timestamp");
  if (nonce === undefined || !NONCE.test(nonce) || Buffer.from(nonce, "base64url").length !== NONCE_BYTES) throw new HttpError(401, "invalid_signature");
  if (signature === undefined || !BASE64URL.test(signature)) throw new HttpError(401, "invalid_signature");
  const signatureBytes = Buffer.from(signature, "base64url");
  if (signatureBytes.length !== SIGNATURE_BYTES) throw new HttpError(401, "invalid_signature");
  const message = operatorSigningMessage({ ...(input.audience === undefined ? {} : { audience: input.audience }), ...(input.databaseUid === undefined ? {} : { databaseUid: input.databaseUid }), method: ctx.method, path: input.path, timestamp, nonce, body: ctx.body }, input.label);
  if (!verify(null, Buffer.from(message, "utf8"), input.publicKey, signatureBytes)) throw new HttpError(401, "invalid_signature");
  return { timestamp, nonce };
}

function operatorPublicKeyOf(pem: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPublicKey(pem);
  } catch {
    throw new Error("STUDIO_PROOF_OPERATOR_PUBLIC_KEY must be a PEM public key (SPKI)");
  }
  if (key.asymmetricKeyType !== "ed25519") throw new Error("STUDIO_PROOF_OPERATOR_PUBLIC_KEY must be an Ed25519 public key");
  return key;
}

interface Issued {
  readonly body: { readonly cookieName: string; readonly cookieValue: string; readonly expiresAt: number };
  readonly credentialId: string;
  readonly sessionToken: string;
}

async function proofSession(ctx: StudioContext, armed: ArmedProof): Promise<void> {
  const now = ctx.deps.clock.now();
  let issued: Issued;
  try {
    issued = await issue(ctx, armed, now);
  } catch (error) {
    logOutcome(armed, now, ctx.remoteAddress, error instanceof HttpError ? error.code : "internal_error");
    throw error;
  }
  logOutcome(armed, now, ctx.remoteAddress, "issued", issued);
  ctx.json(200, issued.body, { "cache-control": "no-store" });
}

async function issue(ctx: StudioContext, armed: ArmedProof, now: number): Promise<Issued> {
  const { nonce } = verifyOperatorRequest(ctx, { publicKey: armed.publicKey, path: OPERATOR_PROOF_PATH, label: ctx.deps.databaseUid === undefined ? OPERATOR_SIGNING_LABEL : OPERATOR_UID_SIGNING_LABEL, now, audience: ctx.deps.config.publicOrigin, ...(ctx.deps.databaseUid === undefined ? {} : { databaseUid: ctx.deps.databaseUid }) });

  const passkey = parseBody(ctx.body);
  const sessionToken = randomBytes(32).toString("hex");
  const eventId = randomBytes(18).toString("base64url");
  const expiresAt = now + OPERATOR_SESSION_TTL_MS;
  const cookieName = sessionCookieName(ctx.deps.config);

  await ctx.deps.db.transaction(async (tx) => {
    // Reads first, then writes: the store refuses a read after a write in one transaction.
    if ((await tx.get<OperatorNonceRecord>(noncePath(nonce))) !== null) throw new HttpError(401, "reused_nonce");
    const rate = await tx.get<OperatorRateRecord>(RATE_PATH);
    const window = (rate?.successes ?? []).filter((at) => now - at < OPERATOR_SUCCESS_WINDOW_MS);
    if (window.length >= OPERATOR_SUCCESS_LIMIT) throw new HttpError(429, "rate_limited");

    // SR1-ACCOUNT-ADOPTION: the first mint creates a dedicated identity and never adopts one. An identity that already exists
    // for the configured address is accepted only while its account holds this address's valid marker, which this route wrote
    // when it created the account. An unmarked account, a marker or address that is another's, and an identity with no account
    // record (a dangling mapping) are all refused before any write, so no human credential, session or data becomes the proof's.
    const identity = await tx.get<StudioIdentityRecord>(identityPath(armed.email));
    if (identity !== null && (identity.format !== "studio-identity-v1" || identity.email !== armed.email || typeof identity.accountId !== "string")) {
      throw new HttpError(409, "proof_marker_conflict");
    }
    const accountId = identity === null ? mintAccountId() : identity.accountId;
    const summary = identity === null ? null : await readPasskeySummary(tx, accountId);
    const index = identity === null ? null : await tx.get<OperatorPasskeyIndex>(operatorIndexPath(accountId));
    const priorSessions = identity === null ? null : await tx.get<OperatorSessionsIndex>(operatorSessionsPath(accountId));
    const account = identity === null ? null : await tx.get<StudioAccountRecord>(accountPath(accountId));
    const marker: StudioProofMarker = { kind: OPERATOR_PROOF_KIND, email: armed.email };
    if (identity !== null && (account === null || !operatorProofVerified({ accountEmail: armed.email }, account))) {
      throw new HttpError(409, "proof_marker_conflict");
    }
    const previous: { readonly path: string; readonly record: StoredPasskeyCredential }[] = [];
    for (const credentialId of new Set(index?.credentialIds ?? [])) {
      const path = passkeyCredentialPath(accountId, credentialId);
      const record = await tx.get<StoredPasskeyCredential>(path);
      if (record !== null && record.revokedAt === undefined) previous.push({ path, record });
    }
    const credentialPath = passkeyCredentialPath(accountId, passkey.credentialId);
    if ((await tx.get(credentialPath)) !== null) throw new HttpError(409, "credential_exists");
    if (summary?.complete === true && summary.active < previous.length) throw new StateValueIntegrityError("studio passkey summary count is inconsistent");
    // A legacy summary may not have counted the earlier operator keys. Keep only a certain lower bound.
    const active = Math.max(0, (summary?.active ?? 0) - previous.length) + 1;
    if (!Number.isSafeInteger(active)) throw new StateValueIntegrityError("studio passkey summary count overflow");

    if (identity === null) writeIdentity(tx, armed.email, accountId, now, 1, marker);
    const revokedAt = new Date(now).toISOString();
    for (const { path, record } of previous) tx.set<StoredPasskeyCredential>(path, { ...record, revokedAt });
    // A new proof session replaces every operator session the account holds (SR1-SERVER-003). The digest is session.ts's
    // sessionPath key, so the record written here is the one loadSession reads.
    for (const digest of priorSessions?.sessionDigests ?? []) {
      tx.set<RevokedSessionRecord>(`studioSessions/${digest}`, { format: "studio-session-v1", revokedAt: now });
    }
    const stored: StoredPasskeyCredential = {
      format: "studio-passkey-v1",
      credentialId: passkey.credentialId,
      publicKey: passkey.publicKey,
      counter: 0,
      transports: [],
      origin: "operator",
      createdAt: revokedAt,
    };
    tx.create<StoredPasskeyCredential>(credentialPath, stored);
    if (identity !== null) tx.set<StoredPasskeySummary>(passkeySummaryPath(accountId), { format: "studio-passkey-summary-v1", active, complete: summary?.complete ?? false });
    tx.set<OperatorPasskeyIndex>(operatorIndexPath(accountId), { format: INDEX_FORMAT, credentialIds: [passkey.credentialId] });
    const session: StudioSessionRecord = { format: "studio-session-v1", accountId, email: armed.email, origin: "operator", createdAt: now, expiresAt,
      ...(ctx.deps.databaseUid === undefined ? {} : { databaseUid: ctx.deps.databaseUid }) };
    tx.create<StudioSessionRecord>(sessionPath(sessionToken), session);
    tx.set<OperatorSessionsIndex>(operatorSessionsPath(accountId), { format: SESSIONS_FORMAT, sessionDigests: [digestOf(sessionToken)] });
    const event: OperatorEventRecord = {
      format: EVENT_FORMAT,
      accountId,
      emailDigest: digestOf(armed.email),
      credentialDigest: digestOf(passkey.credentialId),
      sessionDigest: digestOf(sessionToken),
      clientIp: ctx.remoteAddress ?? null,
      at: now,
    };
    tx.create<OperatorEventRecord>(eventPath(eventId), event);
    tx.create<OperatorNonceRecord>(noncePath(nonce), { format: NONCE_FORMAT, expiresAt: now + OPERATOR_NONCE_LIFETIME_MS });
    tx.set<OperatorRateRecord>(RATE_PATH, { format: RATE_FORMAT, successes: [...window, now].slice(-OPERATOR_SUCCESS_LIMIT) });
  });
  return {
    body: { cookieName, cookieValue: sessionToken, expiresAt },
    credentialId: passkey.credentialId,
    sessionToken,
  };
}

/** The body is exactly {passkey: {credentialId, publicKey, algorithm: -7}}. Every other field is refused. */
function parseBody(body: Buffer): OperatorPasskey {
  let value: unknown;
  try {
    value = JSON.parse(body.toString("utf8")) as unknown;
  } catch {
    throw new HttpError(400, "invalid_body");
  }
  if (!exactKeys(value, ["passkey"])) throw new HttpError(400, "invalid_body");
  const passkey: unknown = value.passkey;
  if (!exactKeys(passkey, ["algorithm", "credentialId", "publicKey"])) throw new HttpError(400, "invalid_body");
  const { algorithm, credentialId, publicKey } = passkey;
  if (algorithm !== ES256) throw new HttpError(400, "invalid_body");
  if (typeof credentialId !== "string" || !canonicalBase64url(credentialId, 1, CREDENTIAL_ID_MAX_BYTES)) throw new HttpError(400, "invalid_body");
  if (typeof publicKey !== "string" || !canonicalBase64url(publicKey, 1, COSE_KEY_MAX_BYTES)) throw new HttpError(400, "invalid_body");
  if (!validEs256Key(new Uint8Array(Buffer.from(publicKey, "base64url")))) throw new HttpError(400, "invalid_body");
  return { credentialId, publicKey, algorithm: ES256 };
}

function exactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function canonicalBase64url(text: string, minBytes: number, maxBytes: number): boolean {
  if (!BASE64URL.test(text)) return false;
  const bytes = Buffer.from(text, "base64url");
  return bytes.length >= minBytes && bytes.length <= maxBytes && bytes.toString("base64url") === text;
}

/** An ES256 key on P-256: a COSE EC2 key with alg -7, crv 1 and 32-byte coordinates. Anything else is refused. */
function validEs256Key(bytes: Uint8Array<ArrayBuffer>): boolean {
  try {
    const key: cose.COSEPublicKey = decodeCredentialPublicKey(bytes);
    if (!cose.isCOSEPublicKeyEC2(key)) return false;
    return (
      (key.get(cose.COSEKEYS.kty) as number | undefined) === COSE_EC2 &&
      (key.get(cose.COSEKEYS.alg) as number | undefined) === ES256 &&
      (key.get(cose.COSEKEYS.crv) as number | undefined) === P256_CURVE &&
      key.get(cose.COSEKEYS.x)?.length === 32 &&
      key.get(cose.COSEKEYS.y)?.length === 32
    );
  } catch {
    return false;
  }
}

function headerText(value: string | readonly string[] | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function noncePath(nonce: string): string {
  return `studioOperatorNonces/${nonce}`;
}

function eventPath(eventId: string): string {
  return `studioOperatorEvents/${eventId}`;
}

function operatorIndexPath(accountId: string): string {
  return `studioOperatorPasskeys/${accountId}`;
}

function operatorSessionsPath(accountId: string): string {
  return `studioOperatorSessions/${accountId}`;
}

/**
 * One structured line per call: the outcome, SHA-256 prefixes of the configured email and of the credential and session
 * when one was issued, the client address and the time. It never carries the signature, the nonce, the cookie or key bytes.
 */
function logOutcome(armed: ArmedProof, now: number, clientIp: string | undefined, outcome: string, issued?: Issued): void {
  const line = {
    event: "studio.operator_proof",
    outcome,
    emailPrefix: digestOf(armed.email).slice(0, 16),
    credentialPrefix: issued === undefined ? null : digestOf(issued.credentialId).slice(0, 16),
    sessionPrefix: issued === undefined ? null : digestOf(issued.sessionToken).slice(0, 16),
    clientIp: clientIp ?? null,
    at: new Date(now).toISOString(),
  };
  console.log(JSON.stringify(line));
}
