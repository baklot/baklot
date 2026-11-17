import { describe, expect, test } from "bun:test";
import type { Json, StateDatabase, StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { StateValueIntegrityError } from "../../../packages/pipeline/src/hosted/state-values.ts";
import type { StudioReviewChallenge } from "../../../packages/core/src/studio/review.ts";
import type { StudioPerson } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { studioWebAuthnChallenge } from "../../../packages/pipeline/src/hosted/studio/greenlight.ts";
import { createStudioServer } from "../server/app.ts";
import { accountPath, identityPath } from "../server/identity.ts";
import {
  PASSKEY_CHALLENGE_LIFETIME_MS,
  beginPasskeyEnrollment,
  completePasskeyEnrollment,
  createStudioAssertionVerifier,
  hasStudioPasskey,
  passkeyCredentialPath,
  passkeySummaryPath,
  prepareStudioPasskeyStep,
  recordStudioPasskeyStep,
  relyingPartyOf,
  type PasskeyRelyingParty,
  type PasskeySession,
  type StoredPasskeyCredential,
} from "../server/passkeys.ts";
import { passkeyRoutes, type PasskeyBrowserSession } from "../server/routes/passkeys.ts";
import type { StudioClock } from "../server/deps.ts";
import { recordingDb } from "./sign-in-harness.ts";
import { SoftwareAuthenticator } from "./software-authenticator.ts";
import { closeServer, listenLoopback, loopbackRequest, testDeps } from "./support.ts";

const ACCOUNT = "acct_ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const OTHER_ACCOUNT = "acct_ZYXWVUTSRQPONMLKJIHGFEDCBA";
const PERSON: StudioPerson = { kind: "person", accountId: ACCOUNT };
const OTHER_PERSON: StudioPerson = { kind: "person", accountId: OTHER_ACCOUNT };
const CSRF_TOKEN = "csrf-token-for-the-test-session";
const FRESH_FOR_MS = 15 * 60_000;
const START = 1_700_000_000_000;

interface EnrollOptionsReply {
  readonly challengeId: string;
  readonly options: { readonly challenge: string };
}

interface ErrorReply {
  readonly error: string;
}

/** A greenlight-shaped review challenge. Its WebAuthn challenge is studioWebAuthnChallenge of this object (L56). */
function greenlight(id: string): Record<string, string | number> {
  return { format: "studio-review-challenge-v1", id, stage: "greenlight", productionId: "prod_f3", version: 1, artifactDigest: "sha256:artifact" };
}

function expectedFor(challenge: Record<string, string | number>): string {
  return studioWebAuthnChallenge(challenge as unknown as StudioReviewChallenge);
}

/** A response as the verifier receives it: the JSON the browser posts. */
function wire(value: unknown): Json {
  return JSON.parse(JSON.stringify(value)) as Json;
}

function manualClock(start: number): StudioClock & { set(at: number): void } {
  const state = { at: start };
  return {
    now: () => state.at,
    set: (at: number) => {
      state.at = at;
    },
  };
}

function browserSession(overrides: Partial<PasskeyBrowserSession> = {}, now: number = START): PasskeyBrowserSession {
  return { accountId: ACCOUNT, freshUntil: now + FRESH_FOR_MS, operatorIssued: false, csrfToken: CSRF_TOKEN, ...overrides };
}

function countingWrites(inner: StateDatabase): { db: StateDatabase; writes(): number } {
  const counter = { writes: 0 };
  const db: StateDatabase = {
    transaction: <T>(body: (tx: StateTransaction) => Promise<T>) =>
      inner.transaction<T>((tx) =>
        body({
          get: (path) => tx.get(path),
          create: (path, value) => {
            counter.writes++;
            tx.create(path, value);
          },
          set: (path, value) => {
            counter.writes++;
            tx.set(path, value);
          },
          delete: (path) => {
            counter.writes++;
            tx.delete(path);
          },
        }),
      ),
    get: (path) => inner.get(path),
    listActions: (accountKey, productionId) => inner.listActions(accountKey, productionId),
  };
  return { db, writes: () => counter.writes };
}

interface Http {
  readonly port: number;
  readonly origin: string;
  readonly session: PasskeyBrowserSession;
}

interface Reply<T> {
  readonly status: number;
  readonly body: T;
}

async function post<T>(http: Http, path: string, body: unknown, headers: Record<string, string> = {}): Promise<Reply<T>> {
  const reply = await loopbackRequest(http.port, {
    method: "POST",
    path,
    headers: { "content-type": "application/json", origin: http.origin, "x-csrf-token": http.session.csrfToken, ...headers },
    body: Buffer.from(JSON.stringify(body), "utf8"),
  });
  return { status: reply.status, body: (reply.body === "" ? null : JSON.parse(reply.body)) as T };
}

/** Enrolls an authenticator directly through the engine, without HTTP. */
async function enrollDirect(
  db: StateDatabase,
  rp: PasskeyRelyingParty,
  authenticator: SoftwareAuthenticator,
  session: PasskeySession,
  clock: StudioClock,
): Promise<void> {
  const begun = await beginPasskeyEnrollment(db, rp, session, clock);
  const response = authenticator.register({ challenge: begun.options.challenge, rpId: rp.id, origin: rp.origin });
  await completePasskeyEnrollment(db, rp, session, { challengeId: begun.challengeId, response }, clock);
}

async function world() {
  const deps = testDeps();
  const rp = relyingPartyOf(deps.config);
  const clock = manualClock(START);
  const auth = new SoftwareAuthenticator();
  const other = new SoftwareAuthenticator();
  await enrollDirect(deps.db, rp, auth, { accountId: ACCOUNT, freshUntil: START + FRESH_FOR_MS, operatorIssued: false }, clock);
  await enrollDirect(deps.db, rp, other, { accountId: OTHER_ACCOUNT, freshUntil: START + FRESH_FOR_MS, operatorIssued: false }, clock);
  return {
    db: deps.db,
    rp,
    clock,
    auth,
    other,
    verifier: createStudioAssertionVerifier({ db: deps.db, rp, person: PERSON }),
    path: passkeyCredentialPath(ACCOUNT, auth.credentialId),
  };
}

describe("passkey summaries", () => {
  test("an older account is unknown until it enrolls a counted passkey", async () => {
    const deps = testDeps();
    const email = "legacy@example.test";
    await deps.db.transaction(async (tx) => {
      tx.create(identityPath(email), { format: "studio-identity-v1", accountId: ACCOUNT, email, createdAt: START });
      tx.create(accountPath(ACCOUNT), { format: "studio-account-v1", email, createdAt: START });
    });
    const path = passkeySummaryPath(ACCOUNT);
    expect(await deps.db.get(path)).toBeNull();
    expect(await hasStudioPasskey(deps.db, ACCOUNT)).toBeNull();

    const rp = relyingPartyOf(deps.config);
    const clock = manualClock(START);
    await enrollDirect(deps.db, rp, new SoftwareAuthenticator(), browserSession(), clock);
    expect(await deps.db.get(path)).toEqual({ format: "studio-passkey-summary-v1", active: 1, complete: false });
    expect(await hasStudioPasskey(deps.db, ACCOUNT)).toBe(true);
  });

  test("an incomplete summary with no counted passkeys remains unknown", async () => {
    const deps = testDeps();
    const summary = { format: "studio-passkey-summary-v1", active: 0, complete: false };
    await deps.db.transaction(async (tx) => tx.create(passkeySummaryPath(ACCOUNT), summary));
    expect(await deps.db.get(passkeySummaryPath(ACCOUNT))).toEqual(summary);
    expect(await hasStudioPasskey(deps.db, ACCOUNT)).toBeNull();
  });

  test("malformed summaries raise an integrity error", async () => {
    const deps = testDeps();
    const invalid = [
      { format: "wrong", active: 0, complete: true },
      { format: "studio-passkey-summary-v1", active: "0", complete: true },
      { format: "studio-passkey-summary-v1", active: -1, complete: true },
      { format: "studio-passkey-summary-v1", active: 0.5, complete: true },
      { format: "studio-passkey-summary-v1", active: 0, complete: "true" },
      { format: "studio-passkey-summary-v1", active: 0 },
    ];
    for (const summary of invalid) {
      await deps.db.transaction(async (tx) => tx.set(passkeySummaryPath(ACCOUNT), summary));
      expect(await deps.db.get(passkeySummaryPath(ACCOUNT))).toEqual(summary);
      await expect(hasStudioPasskey(deps.db, ACCOUNT)).rejects.toBeInstanceOf(StateValueIntegrityError);
    }
  });

  test("enrollment refuses a malformed summary without consuming its challenge or storing its credential", async () => {
    const deps = testDeps();
    const summary = { format: "wrong", active: 0, complete: true };
    await deps.db.transaction(async (tx) => tx.create(passkeySummaryPath(ACCOUNT), summary));
    const rp = relyingPartyOf(deps.config);
    const session = browserSession();
    const clock = manualClock(START);
    const auth = new SoftwareAuthenticator();
    const begun = await beginPasskeyEnrollment(deps.db, rp, session, clock);
    const response = auth.register({ challenge: begun.options.challenge, rpId: rp.id, origin: rp.origin });
    const input = { challengeId: begun.challengeId, response };
    await expect(completePasskeyEnrollment(deps.db, rp, session, input, clock)).rejects.toBeInstanceOf(StateValueIntegrityError);
    expect(await deps.db.get(passkeySummaryPath(ACCOUNT))).toEqual(summary);
    expect(await deps.db.get(passkeyCredentialPath(ACCOUNT, auth.credentialId))).toBeNull();
    await expect(hasStudioPasskey(deps.db, ACCOUNT)).rejects.toBeInstanceOf(StateValueIntegrityError);

    await deps.db.transaction(async (tx) => tx.set(passkeySummaryPath(ACCOUNT), { format: "studio-passkey-summary-v1", active: 0, complete: false }));
    await completePasskeyEnrollment(deps.db, rp, session, input, clock);
    expect(await deps.db.get(passkeySummaryPath(ACCOUNT))).toEqual({ format: "studio-passkey-summary-v1", active: 1, complete: false });
    expect(await hasStudioPasskey(deps.db, ACCOUNT)).toBe(true);
  });

  test("a refused duplicate enrollment leaves the summary unchanged", async () => {
    const w = await world();
    const session = browserSession();
    const before = await w.db.get(passkeySummaryPath(ACCOUNT));
    expect(before).toEqual({ format: "studio-passkey-summary-v1", active: 1, complete: false });
    const begun = await beginPasskeyEnrollment(w.db, w.rp, session, w.clock);
    const response = w.auth.register({ challenge: begun.options.challenge, rpId: w.rp.id, origin: w.rp.origin });
    await expect(completePasskeyEnrollment(w.db, w.rp, session, { challengeId: begun.challengeId, response }, w.clock)).rejects.toMatchObject({ code: "credential_exists" });
    expect(await w.db.get(passkeySummaryPath(ACCOUNT))).toEqual(before);
    expect(await hasStudioPasskey(w.db, ACCOUNT)).toBe(true);
  });

  test("concurrent enrollments both increment the summary", async () => {
    const w = await world();
    const session = browserSession();
    const authenticate = async () => {
      const auth = new SoftwareAuthenticator();
      const begun = await beginPasskeyEnrollment(w.db, w.rp, session, w.clock);
      return { challengeId: begun.challengeId, response: auth.register({ challenge: begun.options.challenge, rpId: w.rp.id, origin: w.rp.origin }) };
    };
    const [first, second] = await Promise.all([authenticate(), authenticate()]);
    await Promise.all([
      completePasskeyEnrollment(w.db, w.rp, session, first, w.clock),
      completePasskeyEnrollment(w.db, w.rp, session, second, w.clock),
    ]);
    expect(await w.db.get(passkeySummaryPath(ACCOUNT))).toEqual({ format: "studio-passkey-summary-v1", active: 3, complete: false });
    expect(await hasStudioPasskey(w.db, ACCOUNT)).toBe(true);
  });
});

describe("passkey enrollment and assertion (L71)", () => {
  test("on a fresh session, enrollment stores the credential, and an assertion over a greenlight challenge returns its id and advances the counter", async () => {
    const deps = testDeps();
    const rp = relyingPartyOf(deps.config);
    const session = browserSession({}, deps.clock.now());
    const server = createStudioServer(deps, [passkeyRoutes(() => session)]);
    const port = await listenLoopback(server);
    try {
      const http: Http = { port, origin: deps.config.publicOrigin, session };
      const auth = new SoftwareAuthenticator();

      const begun = await post<EnrollOptionsReply>(http, "/account/passkeys/options", {});
      expect(begun.status).toBe(200);
      const response = auth.register({ challenge: begun.body.options.challenge, rpId: rp.id, origin: rp.origin });
      const done = await post<{ credentialId: string }>(http, "/account/passkeys/verify", { challengeId: begun.body.challengeId, response });
      expect(done.status).toBe(200);
      expect(done.body.credentialId).toBe(auth.credentialId);

      const path = passkeyCredentialPath(ACCOUNT, auth.credentialId);
      const stored = await deps.db.get<StoredPasskeyCredential>(path);
      expect(stored).toMatchObject({ credentialId: auth.credentialId, counter: 0, origin: "enrolled", transports: ["internal"] });
      expect(stored?.publicKey.length).toBeGreaterThan(0);

      const challenge = greenlight("chal_greenlight_1");
      const assertion = auth.assert({ challenge: expectedFor(challenge), rpId: rp.id, origin: rp.origin });
      const recorded = recordingDb(deps.db);
      const verifier = createStudioAssertionVerifier({ db: recorded.db, rp, person: PERSON });
      expect(await verifier.verify({ challenge, response: wire(assertion) })).toEqual({ credentialId: auth.credentialId });
      expect(recorded.writes().map((write) => write.path)).toEqual([path]);
      expect((await deps.db.get<StoredPasskeyCredential>(path))?.counter).toBe(1);
      expect(await deps.db.get(passkeySummaryPath(ACCOUNT))).toEqual({ format: "studio-passkey-summary-v1", active: 1, complete: false });
      expect(await hasStudioPasskey(deps.db, ACCOUNT)).toBe(true);
    } finally {
      await closeServer(server);
    }
  });

  test("each of these is refused and writes nothing: another challenge, user verification off, an unknown credential, another person's credential, a replayed counter, a wrong origin, a wrong relying-party id", async () => {
    const w = await world();
    const challenge = greenlight("chal_refusals");
    const expected = expectedFor(challenge);
    const rpId = w.rp.id;
    const origin = w.rp.origin;
    const before = await w.db.get(w.path);

    const refused = async (response: object): Promise<void> => {
      await expect(w.verifier.verify({ challenge, response: wire(response) })).rejects.toMatchObject({ code: "invalid_assertion" });
      expect(await w.db.get(w.path)).toEqual(before);
    };

    await refused(w.auth.assert({ challenge: expectedFor(greenlight("chal_other")), rpId, origin }));
    await refused(w.auth.assert({ challenge: expected, rpId, origin, userVerified: false }));
    await refused(new SoftwareAuthenticator().assert({ challenge: expected, rpId, origin }));
    await refused(w.other.assert({ challenge: expected, rpId, origin }));
    await refused(w.auth.assert({ challenge: expected, rpId, origin: "https://evil.example" }));
    await refused(w.auth.assert({ challenge: expected, rpId: "evil.example", origin }));

    const accepted = await w.verifier.verify({ challenge, response: wire(w.auth.assert({ challenge: expected, rpId, origin, counter: 1 })) });
    expect(accepted.credentialId).toBe(w.auth.credentialId);
    const afterAccepted = await w.db.get(w.path);
    expect(afterAccepted).toMatchObject({ counter: 1 });

    await expect(w.verifier.verify({ challenge, response: wire(w.auth.assert({ challenge: expected, rpId, origin, counter: 1 })) })).rejects.toMatchObject({
      code: "invalid_assertion",
    });
    expect(await w.db.get(w.path)).toEqual(afterAccepted);
  });

  test("an operator session cannot enroll a passkey (SR1-SERVER-003): refused with operator_session_may_not_enroll, and nothing is written; a stale sign-in is refused with fresh_sign_in_required", async () => {
    const deps = testDeps();
    const rp = relyingPartyOf(deps.config);
    const counted = countingWrites(deps.db);
    const stale = browserSession({ freshUntil: deps.clock.now() - 1 });
    let current: PasskeyBrowserSession = stale;
    const server = createStudioServer({ ...deps, db: counted.db }, [passkeyRoutes(() => current)]);
    const port = await listenLoopback(server);
    try {
      const auth = new SoftwareAuthenticator();
      const httpFor = (session: PasskeyBrowserSession): Http => ({ port, origin: deps.config.publicOrigin, session });

      const begun = await post<ErrorReply>(httpFor(stale), "/account/passkeys/options", {});
      expect(begun).toMatchObject({ status: 403, body: { error: "fresh_sign_in_required" } });
      const attempted = await post<ErrorReply>(httpFor(stale), "/account/passkeys/verify", {
        challengeId: "chl_never_issued",
        response: auth.register({ challenge: "x", rpId: rp.id, origin: rp.origin }),
      });
      expect(attempted).toMatchObject({ status: 403, body: { error: "fresh_sign_in_required" } });
      expect(counted.writes()).toBe(0);
      expect(await deps.db.get(passkeyCredentialPath(ACCOUNT, auth.credentialId))).toBeNull();

      // An operator session may not enroll (SR1-SERVER-003): the operator route registers the one operator passkey.
      current = browserSession({ freshUntil: deps.clock.now() - 1, operatorIssued: true });
      const operatorAuth = new SoftwareAuthenticator();
      const operatorHttp = httpFor(current);
      const operatorBegun = await post<ErrorReply>(operatorHttp, "/account/passkeys/options", {});
      expect(operatorBegun).toMatchObject({ status: 403, body: { error: "operator_session_may_not_enroll" } });
      const operatorDone = await post<ErrorReply>(operatorHttp, "/account/passkeys/verify", {
        challengeId: "chl_never_issued",
        response: operatorAuth.register({ challenge: "x", rpId: rp.id, origin: rp.origin }),
      });
      expect(operatorDone).toMatchObject({ status: 403, body: { error: "operator_session_may_not_enroll" } });
      expect(counted.writes()).toBe(0);
      expect(await deps.db.get(passkeyCredentialPath(ACCOUNT, operatorAuth.credentialId))).toBeNull();
    } finally {
      await closeServer(server);
    }
  });

  test("enrollment refuses a wrong Origin, a wrong CSRF token and a missing session before anything is written", async () => {
    const deps = testDeps();
    const counted = countingWrites(deps.db);
    const session = browserSession({}, deps.clock.now());
    const server = createStudioServer({ ...deps, db: counted.db }, [passkeyRoutes(() => session)]);
    const port = await listenLoopback(server);
    const anonymous = createStudioServer({ ...deps, db: counted.db }, [passkeyRoutes(() => null)]);
    const anonymousPort = await listenLoopback(anonymous);
    try {
      const http: Http = { port, origin: deps.config.publicOrigin, session };
      expect(await post<ErrorReply>(http, "/account/passkeys/options", {}, { origin: "https://evil.example" })).toMatchObject({
        status: 403,
        body: { error: "origin_refused" },
      });
      expect(await post<ErrorReply>(http, "/account/passkeys/options", {}, { "x-csrf-token": "wrong" })).toMatchObject({
        status: 403,
        body: { error: "csrf_refused" },
      });
      expect(await post<ErrorReply>({ port: anonymousPort, origin: deps.config.publicOrigin, session }, "/account/passkeys/options", {})).toMatchObject({
        status: 401,
      });
      expect(counted.writes()).toBe(0);
    } finally {
      await closeServer(anonymous);
      await closeServer(server);
    }
  });

  test("of two concurrent assertions with the same counter, one succeeds and one is refused", async () => {
    const w = await world();
    const challenge = greenlight("chal_concurrent");
    const expected = expectedFor(challenge);
    const rpId = w.rp.id;
    const origin = w.rp.origin;
    const first = wire(w.auth.assert({ challenge: expected, rpId, origin, counter: 2 }));
    const second = wire(w.auth.assert({ challenge: expected, rpId, origin, counter: 2 }));

    const results = await Promise.allSettled([w.verifier.verify({ challenge, response: first }), w.verifier.verify({ challenge, response: second })]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const refusals = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    expect(refusals).toHaveLength(1);
    expect(refusals[0]?.reason).toMatchObject({ code: "invalid_assertion" });
    expect(await w.db.get(w.path)).toMatchObject({ counter: 2 });
  });

  test("a passkey step bound to one value is refused for another, and a step is single use and expires at 300 s", async () => {
    const w = await world();
    const rpId = w.rp.id;
    const origin = w.rp.origin;
    const purpose = "key-save";
    const binding = { provider: "openai", keyDigest: "sha256:0123" };

    const step = await prepareStudioPasskeyStep(w.db, PERSON, purpose, binding, w.clock);
    expect(PASSKEY_CHALLENGE_LIFETIME_MS).toBe(300_000);
    expect(step.expiresAt).toBe(START + 300_000);
    const response = w.auth.assert({ challenge: step.webAuthnChallenge, rpId, origin });
    const record = (value: unknown, person: StudioPerson = PERSON) =>
      recordStudioPasskeyStep(w.db, { stepId: step.stepId, person, purpose, binding: value, response }, { rp: w.rp, clock: w.clock });

    const before = await w.db.get(w.path);
    await expect(record({ provider: "gemini", keyDigest: "sha256:0123" })).rejects.toMatchObject({ code: "binding_mismatch" });
    await expect(record(binding, OTHER_PERSON)).rejects.toMatchObject({ code: "not_found" });
    expect(await w.db.get(w.path)).toEqual(before);

    expect(await record(binding)).toEqual({ credentialId: w.auth.credentialId });
    await expect(record(binding)).rejects.toMatchObject({ code: "already_consumed" });

    const edge = await prepareStudioPasskeyStep(w.db, PERSON, purpose, binding, w.clock);
    w.clock.set(edge.expiresAt - 1);
    const lastInstant = w.auth.assert({ challenge: edge.webAuthnChallenge, rpId, origin });
    expect(
      await recordStudioPasskeyStep(w.db, { stepId: edge.stepId, person: PERSON, purpose, binding, response: lastInstant }, { rp: w.rp, clock: w.clock }),
    ).toEqual({ credentialId: w.auth.credentialId });

    const expired = await prepareStudioPasskeyStep(w.db, PERSON, purpose, binding, w.clock);
    w.clock.set(expired.expiresAt);
    const late = w.auth.assert({ challenge: expired.webAuthnChallenge, rpId, origin });
    const beforeExpired = await w.db.get(w.path);
    await expect(recordStudioPasskeyStep(w.db, { stepId: expired.stepId, person: PERSON, purpose, binding, response: late }, { rp: w.rp, clock: w.clock })).rejects.toMatchObject({
      code: "expired",
    });
    expect(await w.db.get(w.path)).toEqual(beforeExpired);
  });
});
