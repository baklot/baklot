import { createHash, createHmac, generateKeyPairSync, randomBytes, timingSafeEqual } from "node:crypto";
import {
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/server";
import { requiresStrictAdmission } from "../../../packages/pipeline/src/hosted/studio/admission-reader.ts";
import { studioPersonGeneration } from "../../../packages/pipeline/src/hosted/studio/person-admission-state.ts";
import { validAuthDatabaseUid } from "./auth-database-uid.ts";
import type { StudioServerDeps } from "./deps.ts";
import { accountPath, normalizeEmail, type StudioAccountRecord } from "./identity.ts";
import { PASSKEY_CHALLENGE_LIFETIME_MS, passkeyCredentialPath, relyingPartyOf, type PasskeyRelyingParty, type StoredPasskeyCredential } from "./passkeys.ts";
import { openSession, personAdmitted, sessionExpiryFor } from "./session.ts";
import { takePasskeyOptions, takePasskeyVerifyAttempt } from "./sign-in.ts";

/**
 * Sign in with a passkey. The person is not known until the assertion arrives: the options name no credential, so the reply
 * cannot reveal whether an address has a passkey, and the account comes from the response's user handle.
 *
 * The challenge is self-contained: 32 random bytes, an expiry and a MAC under a key derived for this purpose from the runtime
 * secret the server already holds (the vault master). Issuing one writes nothing. One replay marker is created, in the
 * transaction of a successful verify, so the same challenge cannot sign in twice. A failed attempt writes nothing and counts
 * against the window a code attempt counts against.
 */

const CHALLENGE_PURPOSE = "backlot-studio-passkey-sign-in-challenge-v1";
const KEY_PURPOSE = "backlot-studio-passkey-sign-in-challenge-key-v1";
const MARKER_FORMAT = "studio-passkey-sign-in-used-v1";
const RANDOM_BYTES = 32;
const EXPIRY_BYTES = 8;
const MAC_BYTES = 32;
const CHALLENGE_BYTES = RANDOM_BYTES + EXPIRY_BYTES + MAC_BYTES;
/** A challenge is 72 bytes, 96 base64url characters. Anything else is not one. */
const CHALLENGE_TEXT = /^[A-Za-z0-9_-]{96}$/;
/** The account ids the studio mints (identity.ts mintAccountId). A user handle that is not one names no account. */
const MINTED_ACCOUNT_ID = /^acct_[A-Z2-7]{26}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const MAX_CREDENTIAL_ID = 1366;
const MAX_USER_HANDLE = 128;
const MAX_CLIENT_DATA = 4096;
const MAX_AUTHENTICATOR_DATA = 2048;
const MAX_SIGNATURE = 1024;

export type PasskeyOptionsOutcome =
  | { readonly kind: "options"; readonly options: PublicKeyCredentialRequestOptionsJSON }
  | { readonly kind: "rate_limited"; readonly retryAfterSeconds: number };

/** A refusal carries no detail: a bad challenge, an unknown credential, a wrong signature and a lost admission all answer alike. */
export type PasskeySignInOutcome =
  | { readonly kind: "signed_in"; readonly accountId: string; readonly token: string; readonly expiresAt: number }
  | { readonly kind: "refused" }
  | { readonly kind: "rate_limited"; readonly retryAfterSeconds: number };

interface UsedChallengeRecord {
  readonly format: typeof MARKER_FORMAT;
  readonly accountId: string;
  readonly usedAt: number;
  /** When the challenge itself stops verifying: a sweep may delete the marker after it. */
  readonly expiresAt: number;
}

interface ParsedSignIn {
  readonly challenge: string;
  readonly response: AuthenticationResponseJSON;
  readonly credentialId: string;
  readonly accountId: string;
}

function challengeKey(deps: StudioServerDeps): Buffer {
  const key = createHmac("sha256", deps.vaultMaster).update(KEY_PURPOSE);
  if (deps.databaseUid !== undefined) {
    if (!validAuthDatabaseUid(deps.databaseUid)) throw new Error("invalid authentication database UID");
    key.update("\0").update(deps.databaseUid);
  }
  return key.digest();
}

function macOf(key: Buffer, payload: Buffer): Buffer {
  return createHmac("sha256", key).update(CHALLENGE_PURPOSE).update(payload).digest();
}

/** A new challenge as the bytes the browser signs. Reads and writes no store. */
function issueChallenge(deps: StudioServerDeps, now: number): Buffer {
  const payload = Buffer.alloc(RANDOM_BYTES + EXPIRY_BYTES);
  randomBytes(RANDOM_BYTES).copy(payload);
  payload.writeBigUInt64BE(BigInt(now + PASSKEY_CHALLENGE_LIFETIME_MS), RANDOM_BYTES);
  return Buffer.concat([payload, macOf(challengeKey(deps), payload)]);
}

/** The expiry of a challenge this server issued, or null when the text is not one, its MAC is wrong or it expired. */
function liveChallengeExpiry(deps: StudioServerDeps, text: string, now: number): number | null {
  if (!CHALLENGE_TEXT.test(text)) return null;
  const bytes = Buffer.from(text, "base64url");
  if (bytes.length !== CHALLENGE_BYTES) return null;
  const payload = bytes.subarray(0, RANDOM_BYTES + EXPIRY_BYTES);
  const mac = bytes.subarray(RANDOM_BYTES + EXPIRY_BYTES);
  const expected = macOf(challengeKey(deps), payload);
  if (mac.length !== expected.length || !timingSafeEqual(mac, expected)) return null;
  const expiresAt = Number(payload.readBigUInt64BE(RANDOM_BYTES));
  if (!Number.isSafeInteger(expiresAt) || now >= expiresAt || expiresAt - now > PASSKEY_CHALLENGE_LIFETIME_MS) return null;
  return expiresAt;
}

function markerPath(challenge: string): string {
  return `studioPasskeySignIns/${createHash("sha256").update(challenge, "utf8").digest("hex")}`;
}

/** WebAuthn request options with user verification required and no credential list. Writes nothing. */
export async function passkeySignInOptions(deps: StudioServerDeps, client: string): Promise<PasskeyOptionsOutcome> {
  const now = deps.clock.now();
  const wait = takePasskeyOptions(deps, client, now);
  if (wait !== null) return { kind: "rate_limited", retryAfterSeconds: wait };
  const options = await generateAuthenticationOptions({
    rpID: relyingPartyOf(deps.config).id,
    userVerification: "required",
    timeout: PASSKEY_CHALLENGE_LIFETIME_MS,
    challenge: new Uint8Array(issueChallenge(deps, now)),
  });
  return { kind: "options", options };
}

function boundedBase64Url(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length >= 1 && value.length <= max && BASE64URL.test(value) ? value : null;
}

function member(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? Reflect.get(value, key) : undefined;
}

/**
 * Validates the whole request before any document path is built from it: the shapes, the sizes, the base64url alphabet, the
 * challenge's length and the user handle's account-id grammar. A request that does not pass is refused like any other.
 */
function parse(body: unknown): ParsedSignIn | null {
  const challenge = member(body, "challenge");
  const response = member(body, "response");
  if (typeof challenge !== "string" || !CHALLENGE_TEXT.test(challenge)) return null;
  const id = boundedBase64Url(member(response, "id"), MAX_CREDENTIAL_ID);
  const rawId = member(response, "rawId");
  const inner = member(response, "response");
  const clientDataJSON = boundedBase64Url(member(inner, "clientDataJSON"), MAX_CLIENT_DATA);
  const authenticatorData = boundedBase64Url(member(inner, "authenticatorData"), MAX_AUTHENTICATOR_DATA);
  const signature = boundedBase64Url(member(inner, "signature"), MAX_SIGNATURE);
  const userHandle = boundedBase64Url(member(inner, "userHandle"), MAX_USER_HANDLE);
  if (id === null || clientDataJSON === null || authenticatorData === null || signature === null || userHandle === null) return null;
  if (member(response, "type") !== "public-key" || (rawId !== undefined && rawId !== id)) return null;
  const accountId = Buffer.from(userHandle, "base64url").toString("utf8");
  if (!MINTED_ACCOUNT_ID.test(accountId) || Buffer.from(accountId, "utf8").toString("base64url") !== userHandle) return null;
  return {
    challenge,
    credentialId: id,
    accountId,
    response: { id, rawId: id, type: "public-key", clientExtensionResults: {}, response: { clientDataJSON, authenticatorData, signature, userHandle } },
  };
}

/** A P-256 public key in COSE form, made once per process, whose private half nobody holds: a missing credential costs the same signature check as a real one. */
const DECOY_PUBLIC_KEY: Uint8Array<ArrayBuffer> = (() => {
  const jwk = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ format: "jwk" });
  const x = Buffer.from(jwk.x ?? "", "base64url");
  const y = Buffer.from(jwk.y ?? "", "base64url");
  return new Uint8Array(Buffer.concat([Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]), x, Buffer.from([0x22, 0x58, 0x20]), y]));
})();

let signatureChecks = 0;

/** How many assertion verifications this process has run, a real credential's and a decoy's alike. A test reads it to see that a missing credential costs one. */
export function passkeySignatureChecks(): number {
  return signatureChecks;
}

/** True when the assertion verifies for this credential under this challenge, origin and relying party, with user verification. */
async function assertionHolds(
  rp: PasskeyRelyingParty,
  parsed: ParsedSignIn,
  credential: { readonly id: string; readonly publicKey: Uint8Array<ArrayBuffer>; readonly counter: number },
): Promise<number | null> {
  signatureChecks += 1;
  try {
    const verified = await verifyAuthenticationResponse({
      response: parsed.response,
      expectedChallenge: parsed.challenge,
      expectedOrigin: rp.origin,
      expectedRPID: rp.id,
      credential,
      requireUserVerification: true,
    });
    return verified.verified ? verified.authenticationInfo.newCounter : null;
  } catch {
    return null;
  }
}

/**
 * Signs a person in with a passkey assertion. Possession is proved before anything account-dependent is read: the credential
 * is looked up under the handle, and a missing or ineligible one runs the same check against a decoy key. Only then are the
 * account, its identity and its admission read, and the admission is the one a code sign-in applies (the owner list or a live
 * invitation for this account, the proof account refused). Every refusal is the one `refused`; none of them writes.
 */
export async function verifyPasskeySignIn(deps: StudioServerDeps, body: unknown, client: string): Promise<PasskeySignInOutcome> {
  const wait = takePasskeyVerifyAttempt(deps, client, deps.clock.now());
  if (wait !== null) return { kind: "rate_limited", retryAfterSeconds: wait };
  const parsed = parse(body);
  if (parsed === null || liveChallengeExpiry(deps, parsed.challenge, deps.clock.now()) === null) return { kind: "refused" };
  const rp = relyingPartyOf(deps.config);
  const credentialPath = passkeyCredentialPath(parsed.accountId, parsed.credentialId);
  return deps.db.transaction(async (tx): Promise<PasskeySignInOutcome> => {
    const now = deps.clock.now();
    const expiresAt = liveChallengeExpiry(deps, parsed.challenge, now);
    if (expiresAt === null) return { kind: "refused" };
    const stored = await tx.get<StoredPasskeyCredential>(credentialPath);
    // The operator's credential (and a revoked one) never signs anyone in; it takes the decoy path like a missing one.
    const eligible = stored !== null && stored.revokedAt === undefined && stored.origin === "enrolled";
    // Both paths run the signature check with a zero counter baseline, so a credential with a nonzero stored counter does the same
    // work as the decoy (P-02): the library would otherwise refuse on the counter before it verified the signature.
    const newCounter = await assertionHolds(rp, parsed, eligible
      ? { id: stored.credentialId, publicKey: Buffer.from(stored.publicKey, "base64url"), counter: 0 }
      : { id: parsed.credentialId, publicKey: DECOY_PUBLIC_KEY, counter: 0 });
    if (!eligible || newCounter === null) return { kind: "refused" };

    // Possession is proved. Reads before writes from here: the account, its identity, its admission and the replay marker.
    // The library was called with a zero baseline so both paths reached the signature; the counter rule is this server's, applied
    // now (the library's own: when either counter is nonzero the asserted one must be greater than the stored one).
    if ((newCounter > 0 || stored.counter > 0) && newCounter <= stored.counter) return { kind: "refused" };
    const account = await tx.get<StudioAccountRecord>(accountPath(parsed.accountId));
    if (account === null || account.format !== "studio-account-v1") return { kind: "refused" };
    const email = normalizeEmail(account.email);
    if (!(await personAdmitted(deps, tx, { email, accountId: parsed.accountId, account }))) return { kind: "refused" };
    const admissionGeneration = deps.databaseUid !== undefined || requiresStrictAdmission(tx) ? studioPersonGeneration(account) : undefined;
    const marker = markerPath(parsed.challenge);
    if ((await tx.get(marker)) !== null) return { kind: "refused" };

    // The clock is read again after the last awaited read, immediately before the writes (S-04): a challenge that expired while the
    // store was being read admits nobody, and the session and the marker are stamped with this instant.
    const at = deps.clock.now();
    const liveUntil = liveChallengeExpiry(deps, parsed.challenge, at);
    if (liveUntil === null) return { kind: "refused" };
    tx.set<StoredPasskeyCredential>(credentialPath, { ...stored, counter: newCounter });
    tx.create<UsedChallengeRecord>(marker, { format: MARKER_FORMAT, accountId: parsed.accountId, usedAt: at, expiresAt: liveUntil });
    const token = openSession(tx, { accountId: parsed.accountId, email, origin: "passkey", now: at, fresh: true,
      ...(deps.databaseUid === undefined ? {} : { databaseUid: deps.databaseUid }),
      ...(admissionGeneration === undefined ? {} : { admissionGeneration }) });
    return { kind: "signed_in", accountId: parsed.accountId, token, expiresAt: sessionExpiryFor("passkey", at) };
  });
}
