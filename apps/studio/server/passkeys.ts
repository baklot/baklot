import { createHash, randomBytes } from "node:crypto";
import {
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type RegistrationResponseJSON,
  type VerifiedAuthenticationResponse,
  type WebAuthnCredential,
} from "@simplewebauthn/server";
import type { StateDatabase, StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { StateValueIntegrityError } from "../../../packages/pipeline/src/hosted/state-values.ts";
import type { StudioReviewChallenge } from "../../../packages/core/src/studio/review.ts";
import { studioDigest, type StudioAssertionVerifier, type StudioPerson } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { studioWebAuthnChallenge } from "../../../packages/pipeline/src/hosted/studio/greenlight.ts";
import type { StudioConfig } from "./config.ts";
import type { StudioClock } from "./deps.ts";

/** A passkey challenge lives 300 s (L71, as cld's native review does). */
export const PASSKEY_CHALLENGE_LIFETIME_MS = 300_000;

const CREDENTIAL_FORMAT = "studio-passkey-v1";
const REGISTRATION_FORMAT = "studio-passkey-registration-v1";
const STEP_FORMAT = "studio-passkey-step-v1";
const RP_NAME = "Backlot Studio";
const SAFE_ID = /^[A-Za-z0-9_-]+$/;

/** The WebAuthn relying party: the host of the public origin (L71). */
export interface PasskeyRelyingParty {
  readonly id: string;
  readonly origin: string;
  readonly name: string;
}

export function relyingPartyOf(config: Pick<StudioConfig, "relyingPartyId" | "publicOrigin">): PasskeyRelyingParty {
  return { id: config.relyingPartyId, origin: config.publicOrigin, name: RP_NAME };
}

/**
 * What the passkey engine needs from a session. SV1's session supplies it: the account the session belongs to, when its
 * sign-in stops being fresh (L71), and whether an operator issued it (L75).
 */
export interface PasskeySession {
  readonly accountId: string;
  /** Epoch milliseconds. A sign-in is fresh while now is before this instant. */
  readonly freshUntil: number;
  readonly operatorIssued: boolean;
}

export type PasskeyRefusalCode =
  | "fresh_sign_in_required"
  | "operator_session_may_not_enroll"
  | "not_found"
  | "already_consumed"
  | "expired"
  | "binding_mismatch"
  | "invalid_registration"
  | "invalid_assertion"
  | "invalid_payload"
  | "credential_exists";

/** A refusal. Every refusal is raised before its transaction writes anything. */
export class PasskeyRefused extends Error {
  readonly code: PasskeyRefusalCode;

  constructor(code: PasskeyRefusalCode, message: string = code) {
    super(message);
    this.name = "PasskeyRefused";
    this.code = code;
  }
}

/** A credential stored at studioPasskeys/<accountId>/credentials/<sha256(credentialId)> (L71). */
export interface StoredPasskeyCredential {
  readonly format: typeof CREDENTIAL_FORMAT;
  readonly credentialId: string;
  /** The COSE public key, base64url. */
  readonly publicKey: string;
  readonly counter: number;
  readonly transports: readonly string[];
  readonly origin: "enrolled" | "operator";
  readonly createdAt: string;
  /** Any code that revokes a credential must lower the summary's active count in the same transaction. */
  readonly revokedAt?: string;
}

export interface StoredPasskeySummary {
  readonly format: "studio-passkey-summary-v1";
  readonly active: number;
  readonly complete: boolean;
}

interface StoredRegistration {
  readonly format: typeof REGISTRATION_FORMAT;
  readonly accountId: string;
  readonly challenge: string;
  readonly origin: "enrolled";
  readonly expiresAt: number;
  readonly consumedAt: number | null;
}

/** The challenge of a generic passkey step (L71). Its WebAuthn challenge is studioWebAuthnChallenge of this object. */
export interface StudioPasskeyStepChallenge {
  readonly format: typeof STEP_FORMAT;
  readonly stepId: string;
  readonly accountId: string;
  readonly purpose: string;
  readonly bindingDigest: string;
  readonly expiresAt: number;
}

interface StoredStep {
  readonly format: typeof STEP_FORMAT;
  readonly challenge: StudioPasskeyStepChallenge;
  readonly consumedAt: number | null;
}

export interface PreparedPasskeyStep {
  readonly stepId: string;
  readonly challenge: StudioPasskeyStepChallenge;
  /** The value the browser signs. */
  readonly webAuthnChallenge: string;
  readonly expiresAt: number;
}

export interface EnrollmentChallenge {
  readonly challengeId: string;
  readonly options: PublicKeyCredentialCreationOptionsJSON;
}

export interface EnrolledPasskey {
  readonly credentialId: string;
  readonly createdAt: string;
}

export function passkeyCredentialPath(accountId: string, credentialId: string): string {
  const digest = createHash("sha256").update(credentialId, "utf8").digest("hex");
  return `studioPasskeys/${safeId(accountId)}/credentials/${digest}`;
}

export function passkeySummaryPath(accountId: string): string {
  return `studioPasskeys/${safeId(accountId)}/summary/current`;
}

/** Reads and validates the summary before any write when called inside a transaction. */
export async function readPasskeySummary(reader: Pick<StateDatabase, "get">, accountId: string): Promise<StoredPasskeySummary | null> {
  const value = await reader.get<unknown>(passkeySummaryPath(accountId));
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw new StateValueIntegrityError("invalid studio passkey summary");
  const record = value as Partial<StoredPasskeySummary>;
  if (record.format !== "studio-passkey-summary-v1" || typeof record.active !== "number" || !Number.isSafeInteger(record.active) || record.active < 0 || typeof record.complete !== "boolean") {
    throw new StateValueIntegrityError("invalid studio passkey summary");
  }
  return record as StoredPasskeySummary;
}

/** true: the account has a passkey. false: it has none. null: not known (an account older than this record that has not added a passkey since). */
export async function hasStudioPasskey(db: StateDatabase, accountId: string): Promise<boolean | null> {
  const summary = await readPasskeySummary(db, accountId);
  if (summary === null) return null;
  if (summary.active > 0) return true;
  return summary.complete ? false : null;
}

function registrationPath(challengeId: string): string {
  return `studioPasskeyRegistrations/${safeId(challengeId)}`;
}

function stepPath(stepId: string): string {
  return `studioPasskeySteps/${safeId(stepId)}`;
}

/**
 * Enrollment needs a fresh email sign-in (L71). An operator-issued session may not enroll at all: the operator route
 * registers the account's one operator passkey, so a second credential could never reach the operator index (SR1-SERVER-003).
 * Writes nothing when it refuses.
 */
function assertEnrollmentAllowed(session: PasskeySession, now: number): void {
  if (session.operatorIssued) throw new PasskeyRefused("operator_session_may_not_enroll", "an operator session cannot add a passkey");
  if (now >= session.freshUntil) throw new PasskeyRefused("fresh_sign_in_required", "sign in again to add a passkey");
}

/** Starts enrollment on a session that may enroll (L71). The challenge is stored, single use, for 300 s. */
export async function beginPasskeyEnrollment(db: StateDatabase, rp: PasskeyRelyingParty, session: PasskeySession, clock: StudioClock): Promise<EnrollmentChallenge> {
  const now = clock.now();
  assertEnrollmentAllowed(session, now);
  const accountId = safeId(session.accountId);
  const options = await generateRegistrationOptions({
    rpName: rp.name,
    rpID: rp.id,
    userName: accountId,
    userID: new TextEncoder().encode(accountId),
    attestationType: "none",
    authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
  });
  const challengeId = newId();
  const record: StoredRegistration = {
    format: REGISTRATION_FORMAT,
    accountId,
    challenge: options.challenge,
    origin: "enrolled",
    expiresAt: now + PASSKEY_CHALLENGE_LIFETIME_MS,
    consumedAt: null,
  };
  await db.transaction(async (tx) => {
    tx.create(registrationPath(challengeId), record);
  });
  return { challengeId, options };
}

/** Verifies the registration with user verification required, and stores the credential (L71). */
export async function completePasskeyEnrollment(
  db: StateDatabase,
  rp: PasskeyRelyingParty,
  session: PasskeySession,
  input: { readonly challengeId: string; readonly response: unknown },
  clock: StudioClock,
): Promise<EnrolledPasskey> {
  const now = clock.now();
  assertEnrollmentAllowed(session, now);
  const accountId = safeId(session.accountId);
  const path = registrationPath(input.challengeId);
  return db.transaction(async (tx) => {
    const registration = await tx.get<StoredRegistration>(path);
    if (registration === null || registration.accountId !== accountId) throw new PasskeyRefused("not_found", "no enrollment of this account has that id");
    if (registration.consumedAt !== null) throw new PasskeyRefused("already_consumed", "the enrollment challenge was already used");
    if (now >= registration.expiresAt) throw new PasskeyRefused("expired", "the enrollment challenge expired");
    const credential = await registeredCredential(input.response, registration.challenge, rp);
    const credentialPath = passkeyCredentialPath(accountId, credential.id);
    if ((await tx.get(credentialPath)) !== null) throw new PasskeyRefused("credential_exists", "that credential is already enrolled");
    const summary = await readPasskeySummary(tx, accountId);
    const active = (summary?.active ?? 0) + 1;
    if (!Number.isSafeInteger(active)) throw new StateValueIntegrityError("studio passkey summary count overflow");
    const createdAt = new Date(now).toISOString();
    const stored: StoredPasskeyCredential = {
      format: CREDENTIAL_FORMAT,
      credentialId: credential.id,
      publicKey: Buffer.from(credential.publicKey).toString("base64url"),
      counter: credential.counter,
      transports: credential.transports ?? [],
      origin: registration.origin,
      createdAt,
    };
    tx.create(credentialPath, stored);
    const nextSummary: StoredPasskeySummary = { format: "studio-passkey-summary-v1", active, complete: summary?.complete ?? false };
    if (summary === null) tx.create(passkeySummaryPath(accountId), nextSummary);
    else tx.set(passkeySummaryPath(accountId), nextSummary);
    tx.set(path, { ...registration, consumedAt: now });
    return { credentialId: credential.id, createdAt };
  });
}

async function registeredCredential(response: unknown, expectedChallenge: string, rp: PasskeyRelyingParty): Promise<WebAuthnCredential> {
  try {
    const result = await verifyRegistrationResponse({
      response: response as RegistrationResponseJSON,
      expectedChallenge,
      expectedOrigin: rp.origin,
      expectedRPID: rp.id,
      requireUserVerification: true,
    });
    if (!result.verified) throw new PasskeyRefused("invalid_registration", "the registration did not verify");
    return result.registrationInfo.credential;
  } catch (error) {
    if (error instanceof PasskeyRefused) throw error;
    throw new PasskeyRefused("invalid_registration", `passkey registration rejected: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * The verifier the engine calls for a review decision or an owner act (L71). It recomputes the expected challenge as
 * studioWebAuthnChallenge(challenge), verifies the assertion with user verification required against one of this
 * person's credentials, and advances that credential's counter in its own transaction. That transaction commits when the assertion
 * verifies, before the decision's own checks run, so a refusal after this verifier does not roll the counter back (N5).
 */
export function createStudioAssertionVerifier(options: { readonly db: StateDatabase; readonly rp: PasskeyRelyingParty; readonly person: StudioPerson }): StudioAssertionVerifier {
  return {
    async verify({ challenge, response }) {
      const expectedChallenge = studioWebAuthnChallenge(challenge as unknown as StudioReviewChallenge);
      return options.db.transaction(async (tx) => {
        const asserted = await checkAssertion(tx, options.rp, options.person.accountId, response, expectedChallenge);
        tx.set(asserted.path, { ...asserted.stored, counter: asserted.newCounter });
        return { credentialId: asserted.credentialId };
      });
    },
  };
}

/**
 * Prepares a generic passkey step for an act that is not a review (key saving, for example): a 300 s, single-use
 * challenge bound to one value by its digest, held for one person (L71).
 */
export async function prepareStudioPasskeyStep(db: StateDatabase, person: StudioPerson, purpose: string, binding: unknown, clock: StudioClock): Promise<PreparedPasskeyStep> {
  const now = clock.now();
  const stepId = newId();
  const expiresAt = now + PASSKEY_CHALLENGE_LIFETIME_MS;
  const challenge: StudioPasskeyStepChallenge = {
    format: STEP_FORMAT,
    stepId,
    accountId: safeId(person.accountId),
    purpose,
    bindingDigest: studioDigest(binding),
    expiresAt,
  };
  const record: StoredStep = { format: STEP_FORMAT, challenge, consumedAt: null };
  await db.transaction(async (tx) => {
    tx.create(stepPath(stepId), record);
  });
  return { stepId, challenge, webAuthnChallenge: studioWebAuthnChallenge(challenge as unknown as StudioReviewChallenge), expiresAt };
}

/**
 * Records a passkey step. It refuses another person's step, a consumed step, an expired step, a binding other than the
 * one prepared, and an assertion that does not verify. Every refusal writes nothing; a success consumes the step and
 * advances the counter in one transaction.
 *
 * `within` runs in that same transaction after the assertion verifies and before any write. A caller uses it to check
 * and change a record the step authorizes (SR1-SERVER-004): a refusal there rolls the whole step back, consumes nothing,
 * and writes nothing.
 */
export async function recordStudioPasskeyStep(
  db: StateDatabase,
  input: { readonly stepId: string; readonly person: StudioPerson; readonly purpose: string; readonly binding: unknown; readonly response: unknown },
  options: { readonly rp: PasskeyRelyingParty; readonly clock: StudioClock; readonly within?: (tx: StateTransaction) => Promise<void> },
): Promise<{ readonly credentialId: string }> {
  const path = stepPath(input.stepId);
  return db.transaction(async (tx) => {
    const stored = await tx.get<StoredStep>(path);
    if (stored === null || stored.challenge.accountId !== input.person.accountId) throw new PasskeyRefused("not_found", "no step of this person has that id");
    if (stored.consumedAt !== null) throw new PasskeyRefused("already_consumed", "the step was already used");
    const now = options.clock.now();
    if (now >= stored.challenge.expiresAt) throw new PasskeyRefused("expired", "the step expired");
    if (stored.challenge.purpose !== input.purpose || stored.challenge.bindingDigest !== studioDigest(input.binding)) {
      throw new PasskeyRefused("binding_mismatch", "the step is bound to another value");
    }
    const expectedChallenge = studioWebAuthnChallenge(stored.challenge as unknown as StudioReviewChallenge);
    const asserted = await checkAssertion(tx, options.rp, input.person.accountId, input.response, expectedChallenge);
    if (options.within !== undefined) await options.within(tx);
    tx.set(asserted.path, { ...asserted.stored, counter: asserted.newCounter });
    tx.set(path, { ...stored, consumedAt: now });
    return { credentialId: asserted.credentialId };
  });
}

interface CheckedAssertion {
  readonly credentialId: string;
  readonly path: string;
  readonly stored: StoredPasskeyCredential;
  readonly newCounter: number;
}

/**
 * Reads the credential before any write, then verifies the assertion against it with user verification required. The
 * library refuses another challenge, a wrong origin, a wrong relying-party id, and a counter that does not advance.
 */
async function checkAssertion(tx: StateTransaction, rp: PasskeyRelyingParty, accountId: string, response: unknown, expectedChallenge: string): Promise<CheckedAssertion> {
  if (typeof response !== "object" || response === null || !("id" in response) || typeof response.id !== "string" || response.id === "") {
    throw new PasskeyRefused("invalid_assertion", "the assertion names no credential");
  }
  const credentialId = response.id;
  const path = passkeyCredentialPath(accountId, credentialId);
  const stored = await tx.get<StoredPasskeyCredential>(path);
  if (stored === null || stored.revokedAt !== undefined) throw new PasskeyRefused("invalid_assertion", "the credential is not one of this person's");
  let verified: VerifiedAuthenticationResponse;
  try {
    verified = await verifyAuthenticationResponse({
      response: response as AuthenticationResponseJSON,
      expectedChallenge,
      expectedOrigin: rp.origin,
      expectedRPID: rp.id,
      credential: { id: stored.credentialId, publicKey: Buffer.from(stored.publicKey, "base64url"), counter: stored.counter },
      requireUserVerification: true,
    });
  } catch (error) {
    throw new PasskeyRefused("invalid_assertion", `passkey assertion rejected: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!verified.verified) throw new PasskeyRefused("invalid_assertion", "the assertion did not verify");
  return { credentialId, path, stored, newCounter: verified.authenticationInfo.newCounter };
}

function newId(): string {
  return randomBytes(18).toString("base64url");
}

function safeId(value: string): string {
  if (!SAFE_ID.test(value)) throw new PasskeyRefused("invalid_payload", "an identifier has characters that are not allowed");
  return value;
}
