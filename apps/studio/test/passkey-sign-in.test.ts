import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { initialStudioOwnerRoster, STUDIO_OWNER_ROSTER_PATH } from "../../../packages/pipeline/src/hosted/studio/person-admission-state.ts";
import { accountPath, identityPath, OPERATOR_PROOF_KIND, writeIdentity, type StudioAccountRecord, type StudioIdentityRecord } from "../server/identity.ts";
import { passkeySignatureChecks, passkeySignInOptions, verifyPasskeySignIn } from "../server/passkey-sign-in.ts";
import { beginPasskeyEnrollment, completePasskeyEnrollment, PASSKEY_CHALLENGE_LIFETIME_MS, passkeyCredentialPath, relyingPartyOf, type StoredPasskeyCredential } from "../server/passkeys.ts";
import { FRESH_WINDOW_MS, PERSON_IDLE_TTL_MS, sessionPath, type StudioSessionRecord } from "../server/session.ts";
import { limiterSizes } from "../server/sign-in.ts";
import { drainSignInOutbox } from "../server/sign-in-outbox.ts";
import { enableSignInDispatch, fieldsOf, HTTPS_ORIGIN, jsonOf, LISTED, OTHER_LISTED, PROOF, browser, latestCode, ReadHookDb, requestCode, sessionSetCookie, startHarness, tokenOf, verifyCode, type HarnessOptions, type SignInHarness } from "./sign-in-harness.ts";
import { SoftwareAuthenticator, type AssertionInput } from "./software-authenticator.ts";
import { loopbackRequest, type LoopbackResponse } from "./support.ts";

let open: SignInHarness[] = [];
let clients = 0;

afterEach(async () => {
  for (const h of open) await h.close();
  open = [];
});

/** A client address no other attempt of the test used, so the shared attempt window never decides a result it is not the subject of. */
function freshClient(): string {
  clients += 1;
  return `198.51.100.${(clients % 250) + 1}`;
}

async function harness(options: HarnessOptions = {}): Promise<SignInHarness> {
  const h = await startHarness({ origin: HTTPS_ORIGIN, accounts: [LISTED, OTHER_LISTED], ...options });
  open.push(h);
  return h;
}

interface Person {
  readonly accountId: string;
  readonly auth: SoftwareAuthenticator;
}

/** An account the way a person makes one: a code sign-in mints it. Then a passkey is enrolled on a fresh sign-in, as the passkey page does. */
async function person(h: SignInHarness, email: string = LISTED): Promise<Person> {
  const client = freshClient();
  await requestCode(h, email, client);
  if (h.deps.databaseUid !== undefined) await drainSignInOutbox(h.deps);
  const res = await verifyCode(h, email, latestCode(h), client);
  const accountId = fieldsOf(jsonOf(res))["accountId"];
  if (typeof accountId !== "string") throw new Error(`no account id: ${res.body}`);
  return { accountId, auth: await enroll(h, accountId) };
}

async function enroll(h: SignInHarness, accountId: string): Promise<SoftwareAuthenticator> {
  const rp = relyingPartyOf(h.deps.config);
  const auth = new SoftwareAuthenticator();
  const session = { accountId, freshUntil: h.clock.now() + FRESH_WINDOW_MS, operatorIssued: false };
  const begun = await beginPasskeyEnrollment(h.deps.db, rp, session, h.clock);
  await completePasskeyEnrollment(h.deps.db, rp, session, { challengeId: begun.challengeId, response: auth.register({ challenge: begun.options.challenge, rpId: rp.id, origin: rp.origin }) }, h.clock);
  return auth;
}

async function options(h: SignInHarness, client: string = freshClient()): Promise<LoopbackResponse> {
  return h.request({ method: "POST", path: "/auth/passkey/options", headers: browser(h, {}, client) });
}

function challengeOf(res: LoopbackResponse): string {
  const body = jsonOf(res);
  const issued = fieldsOf(fieldsOf(body)["options"])["challenge"];
  if (typeof issued !== "string") throw new Error(`no challenge: ${res.body}`);
  return issued;
}

async function issue(h: SignInHarness, client?: string): Promise<string> {
  const res = await options(h, client);
  expect(res.status).toBe(200);
  return challengeOf(res);
}

function assertion(h: SignInHarness, who: Person, challenge: string, extra: Partial<AssertionInput> = {}): AuthenticationResponseJSON {
  const rp = relyingPartyOf(h.deps.config);
  return who.auth.assert({ challenge, rpId: rp.id, origin: rp.origin, userHandle: who.accountId, ...extra });
}

async function verify(h: SignInHarness, body: unknown, client: string = freshClient(), headers: Readonly<Record<string, string>> = {}): Promise<LoopbackResponse> {
  return h.request({ method: "POST", path: "/auth/passkey/verify", headers: browser(h, headers, client), json: body });
}

/** A whole attempt: a challenge, the person's assertion over it, and the post. */
async function signInWith(h: SignInHarness, who: Person, extra: Partial<AssertionInput> = {}, client: string = freshClient()): Promise<{ readonly challenge: string; readonly res: LoopbackResponse }> {
  const challenge = await issue(h, client);
  return { challenge, res: await verify(h, { challenge, response: assertion(h, who, challenge, extra) }, client) };
}

function refused(res: LoopbackResponse): void {
  expect(res.status).toBe(400);
  expect(jsonOf(res)).toEqual({ error: "invalid_passkey" });
  expect(sessionSetCookie(res)).toBeUndefined();
}

function writeCount(h: SignInHarness): number {
  return h.store.writes().length;
}

function pathsSince(h: SignInHarness, count: number): readonly string[] {
  return h.store.writes().slice(count).map((write) => write.path);
}

/** Refused and nothing written: no document, no counter, no marker, no session. */
function expectUntouched(h: SignInHarness, before: number): void {
  expect(pathsSince(h, before)).toEqual([]);
}

async function counterOf(h: SignInHarness, who: Person): Promise<number> {
  const stored = await h.deps.db.get<StoredPasskeyCredential>(passkeyCredentialPath(who.accountId, who.auth.credentialId));
  if (stored === null) throw new Error("the credential is missing");
  return stored.counter;
}

describe("sign in with a passkey", () => {
  test("a challenge from the original database cannot sign in against a restored copy", async () => {
    const db = new MemoryStateDatabase();
    await db.transaction(async (tx) => { tx.create(STUDIO_OWNER_ROSTER_PATH, initialStudioOwnerRoster([LISTED, OTHER_LISTED])); });
    const h = await harness({ db, databaseUid: "11111111-1111-4111-8111-111111111111" });
    await enableSignInDispatch(h);
    const who = await person(h);
    const challenge = await issue(h);
    const response = assertion(h, who, challenge);
    const restored = MemoryStateDatabase.fromDocuments(db.exportDocuments());
    const before = restored.exportDocuments();
    const outcome = await verifyPasskeySignIn({ ...h.deps, db: restored, databaseUid: "22222222-2222-4222-8222-222222222222" },
      { challenge, response }, freshClient());
    expect(outcome).toEqual({ kind: "refused" });
    expect(restored.exportDocuments()).toEqual(before);
    expect((await verify(h, { challenge, response })).status).toBe(200);
  });

  test("a passkey opens a fresh session: cookie, record, counter and one marker, and nothing else is written", async () => {
    const h = await harness();
    const who = await person(h);
    const before = writeCount(h);
    const challenge = await issue(h);
    expect(writeCount(h)).toBe(before);
    const startedAt = h.clock.now();
    const res = await verify(h, { challenge, response: assertion(h, who, challenge) });
    expect(res.status).toBe(200);
    expect(jsonOf(res)).toEqual({ status: "signed_in", accountId: who.accountId });
    const cookie = sessionSetCookie(res) ?? "";
    expect(cookie.startsWith("__Host-baklot-studio=")).toBe(true);
    for (const flag of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/", "Max-Age=2592000"]) expect(cookie).toContain(flag);
    const token = tokenOf(cookie);
    const written = pathsSince(h, before);
    expect(written).toHaveLength(3);
    expect(written).toContain(passkeyCredentialPath(who.accountId, who.auth.credentialId));
    expect(written).toContain(sessionPath(token));
    expect(written.filter((path) => /^studioPasskeySignIns\/[0-9a-f]{64}$/.test(path))).toHaveLength(1);
    const record = await h.deps.db.get<StudioSessionRecord>(sessionPath(token));
    expect(record).toEqual({ format: "studio-session-v1", accountId: who.accountId, email: LISTED, origin: "passkey", createdAt: startedAt, expiresAt: startedAt + PERSON_IDLE_TTL_MS, freshUntil: startedAt + FRESH_WINDOW_MS });
    expect(await counterOf(h, who)).toBe(1);
    const current = await h.request({ method: "GET", path: "/auth/session", headers: { cookie: `__Host-baklot-studio=${token}` } });
    expect(current.status).toBe(200);
    expect(fieldsOf(jsonOf(current))).toMatchObject({ email: LISTED, standing: "owner", fresh: true, accountId: who.accountId });
  });

  test("options write nothing, name no credential, reveal nothing about an address, and need no session", async () => {
    const h = await harness();
    const who = await person(h);
    const before = writeCount(h);
    const transactions = h.store.transactions();
    const first = await options(h);
    const second = await options(h);
    expect(first.status).toBe(200);
    for (const res of [first, second]) {
      const issued = fieldsOf(fieldsOf(jsonOf(res))["options"]);
      expect(issued["userVerification"]).toBe("required");
      expect(issued["rpId"]).toBe(relyingPartyOf(h.deps.config).id);
      expect(issued["allowCredentials"] ?? []).toEqual([]);
      expect(issued["timeout"]).toBe(PASSKEY_CHALLENGE_LIFETIME_MS);
      expect(res.body).not.toContain(who.auth.credentialId);
      expect(res.body).not.toContain(who.accountId);
      expect(res.body).not.toContain(LISTED);
    }
    expect(challengeOf(first)).not.toBe(challengeOf(second));
    expect(challengeOf(first)).toMatch(/^[A-Za-z0-9_-]{96}$/);
    expect(writeCount(h)).toBe(before);
    expect(h.store.transactions()).toBe(transactions);
    const foreign = await h.request({ method: "POST", path: "/auth/passkey/options", headers: browser(h, { origin: "https://evil.example" }, freshClient()) });
    expect(foreign.status).toBe(403);
    expect(jsonOf(foreign)).toEqual({ error: "origin_refused" });
    expect(writeCount(h)).toBe(before);
  });

  test("a replayed challenge signs no one in a second time", async () => {
    const h = await harness();
    const who = await person(h);
    const { challenge, res } = await signInWith(h, who);
    expect(res.status).toBe(200);
    const after = writeCount(h);
    const replay = await verify(h, { challenge, response: assertion(h, who, challenge) });
    refused(replay);
    expect(pathsSince(h, after)).toEqual([]);
    expect(await counterOf(h, who)).toBe(1);
    expect(h.store.writes().filter((write) => write.path.startsWith("studioPasskeySignIns/"))).toHaveLength(1);
  });

  test("a challenge lives 300 seconds: one millisecond before the end it works, at the end and after it is refused with nothing written", async () => {
    const h = await harness();
    const who = await person(h);
    const late = await issue(h);
    const early = await issue(h);
    const before = writeCount(h);
    h.clock.advance(PASSKEY_CHALLENGE_LIFETIME_MS - 1);
    expect((await verify(h, { challenge: early, response: assertion(h, who, early) })).status).toBe(200);
    const signed = writeCount(h);
    h.clock.advance(1);
    refused(await verify(h, { challenge: late, response: assertion(h, who, late) }));
    h.clock.advance(60 * 60 * 1000);
    refused(await verify(h, { challenge: late, response: assertion(h, who, late) }));
    expect(pathsSince(h, signed)).toEqual([]);
    expect(signed).toBeGreaterThan(before);
  });

  test("a challenge this server did not issue is refused: altered, from another server, random, short, long", async () => {
    const h = await harness();
    const other = await harness();
    const who = await person(h);
    const real = await issue(h);
    const foreign = await issue(other);
    const flipped = `${real.slice(0, -1)}${real.endsWith("A") ? "B" : "A"}`;
    const before = writeCount(h);
    for (const challenge of [flipped, foreign, "A".repeat(96), real.slice(0, 95), `${real}A`, "", "not a challenge"]) {
      refused(await verify(h, { challenge, response: assertion(h, who, challenge.length === 0 ? real : challenge) }));
    }
    expectUntouched(h, before);
  });

  test("a valid assertion for a different live challenge is refused, writes nothing, and burns neither challenge", async () => {
    const h = await harness();
    const who = await person(h);
    const first = await issue(h);
    const second = await issue(h);
    const before = writeCount(h);
    refused(await verify(h, { challenge: first, response: assertion(h, who, second) }));
    refused(await verify(h, { challenge: second, response: assertion(h, who, first) }));
    expectUntouched(h, before);
    expect((await verify(h, { challenge: second, response: assertion(h, who, second) })).status).toBe(200);
  });

  test("the signed origin, the relying party and user verification are each checked, and the HTTP Origin separately", async () => {
    const h = await harness();
    const who = await person(h);
    const rp = relyingPartyOf(h.deps.config);
    const before = writeCount(h);
    const counter = await counterOf(h, who);
    for (const extra of [{ origin: "https://evil.example" }, { origin: `${rp.origin}.evil.example` }, { rpId: "evil.example" }, { userVerified: false }] as const) {
      refused((await signInWith(h, who, extra)).res);
    }
    const challenge = await issue(h);
    const foreignHeader = await verify(h, { challenge, response: assertion(h, who, challenge) }, freshClient(), { origin: "https://evil.example" });
    expect(foreignHeader.status).toBe(403);
    expect(jsonOf(foreignHeader)).toEqual({ error: "origin_refused" });
    expectUntouched(h, before);
    expect(await counterOf(h, who)).toBe(counter);
    expect((await verify(h, { challenge, response: assertion(h, who, challenge) })).status).toBe(200);
  });

  test("a counter that goes backwards, stands still or falls to zero is refused and the stored counter is kept; zero counters are accepted", async () => {
    const h = await harness();
    const who = await person(h);
    expect((await signInWith(h, who, { counter: 5 })).res.status).toBe(200);
    const before = writeCount(h);
    for (const counter of [3, 5, 0]) refused((await signInWith(h, who, { counter })).res);
    expectUntouched(h, before);
    expect(await counterOf(h, who)).toBe(5);
    expect((await signInWith(h, who, { counter: 6 })).res.status).toBe(200);

    const synced = await person(h, OTHER_LISTED);
    for (let attempt = 0; attempt < 2; attempt++) expect((await signInWith(h, synced, { counter: 0 })).res.status).toBe(200);
    expect(await counterOf(h, synced)).toBe(0);
  });

  test("simultaneous verifies of one challenge on a zero-counter credential mint exactly one session", async () => {
    const h = await harness();
    const who = await person(h);
    const challenge = await issue(h);
    const before = writeCount(h);
    const replies = await Promise.all([0, 1, 2, 3].map(() => verify(h, { challenge, response: assertion(h, who, challenge, { counter: 0 }) })));
    expect(replies.filter((reply) => reply.status === 200)).toHaveLength(1);
    for (const reply of replies.filter((item) => item.status !== 200)) refused(reply);
    const written = pathsSince(h, before);
    expect(written.filter((path) => path.startsWith("studioSessions/"))).toHaveLength(1);
    expect(written.filter((path) => path.startsWith("studioPasskeySignIns/"))).toHaveLength(1);
  });

  test("a credential whose account is no longer admitted is refused with nothing written", async () => {
    const first = await harness();
    const who = await person(first);
    const gone = await harness({ db: first.deps.db, accounts: [OTHER_LISTED] });
    const before = writeCount(gone);
    refused((await signInWith(gone, who)).res);
    expectUntouched(gone, before);
    expect(await counterOf(gone, who)).toBe(0);
    // The same credential signs in again where the address is listed.
    expect((await signInWith(first, who)).res.status).toBe(200);
  });

  test("the proof account, the configured proof address, the operator credential and a revoked one never sign in", async () => {
    const h = await harness();
    const who = await person(h);
    const credentialPath = passkeyCredentialPath(who.accountId, who.auth.credentialId);
    const stored = await h.deps.db.get<StoredPasskeyCredential>(credentialPath);
    const account = await h.deps.db.get<StudioAccountRecord>(accountPath(who.accountId));
    if (stored === null || account === null) throw new Error("the person is missing");

    // A configured proof address, with the account unmarked: the address alone refuses.
    const proofConfigured = await harness({ db: h.deps.db, accounts: [LISTED], proofAccount: LISTED });
    refused((await signInWith(proofConfigured, who)).res);

    // The operator's credential, and a revoked one.
    await h.deps.db.transaction(async (tx) => { tx.set(credentialPath, { ...stored, origin: "operator" }); });
    refused((await signInWith(h, who)).res);
    await h.deps.db.transaction(async (tx) => { tx.set(credentialPath, { ...stored, revokedAt: new Date(h.clock.now()).toISOString() }); });
    refused((await signInWith(h, who)).res);
    await h.deps.db.transaction(async (tx) => { tx.set(credentialPath, stored); });

    // A marked account: the credential is an ordinary one, the account belongs to the operator proof alone.
    await h.deps.db.transaction(async (tx) => { tx.set(accountPath(who.accountId), { ...account, proof: { kind: OPERATOR_PROOF_KIND, email: LISTED } }); });
    const before = writeCount(h);
    refused((await signInWith(h, who)).res);
    expectUntouched(h, before);
    await h.deps.db.transaction(async (tx) => { tx.set(accountPath(who.accountId), account); });
    expect((await signInWith(h, who)).res.status).toBe(200);
  });

  test("an account made only for the proof, with a passkey of its own, cannot sign in", async () => {
    const h = await harness({ proofAccount: PROOF });
    const marked = "acct_PROOFACCOUNTAAAAAAAAAAAAAA";
    await h.deps.db.transaction(async (tx) => { writeIdentity(tx, PROOF, marked, h.clock.now(), 0, { kind: OPERATOR_PROOF_KIND, email: PROOF }); });
    const auth = await enroll(h, marked);
    const before = writeCount(h);
    refused((await signInWith(h, { accountId: marked, auth })).res);
    expectUntouched(h, before);
  });

  test("a credential whose address was remapped to another account no longer signs in", async () => {
    const h = await harness();
    const who = await person(h);
    const identity = await h.deps.db.get<StudioIdentityRecord>(identityPath(LISTED));
    if (identity === null) throw new Error("the identity is missing");
    await h.deps.db.transaction(async (tx) => { tx.set(identityPath(LISTED), { ...identity, accountId: "acct_REMAPPEDAAAAAAAAAAAAAAAAA" }); });
    const before = writeCount(h);
    refused((await signInWith(h, who)).res);
    expectUntouched(h, before);
  });

  test("a user handle that does not own the credential finds nothing, whichever way round", async () => {
    const h = await harness();
    const alice = await person(h, LISTED);
    const bob = await person(h, OTHER_LISTED);
    const before = writeCount(h);
    // Alice's key under Bob's handle, and Bob's under Alice's: each namespace holds only its own credentials.
    refused((await signInWith(h, alice, { userHandle: bob.accountId })).res);
    refused((await signInWith(h, bob, { userHandle: alice.accountId })).res);
    expectUntouched(h, before);
    const own = await signInWith(h, alice);
    expect(own.res.status).toBe(200);
    expect(jsonOf(own.res)).toEqual({ status: "signed_in", accountId: alice.accountId });
  });

  test("malformed requests are the one refusal, never an error, and write nothing", async () => {
    const h = await harness();
    const who = await person(h);
    const challenge = await issue(h);
    const good = assertion(h, who, challenge);
    const handle = (text: string) => Buffer.from(text, "utf8").toString("base64url");
    const bodies: readonly unknown[] = [
      undefined,
      null,
      [],
      "text",
      {},
      { challenge },
      { response: good },
      { challenge, response: null },
      { challenge, response: {} },
      { challenge, response: { ...good, response: { ...good.response, userHandle: undefined } } },
      { challenge, response: { ...good, response: { ...good.response, userHandle: "" } } },
      { challenge, response: { ...good, response: { ...good.response, userHandle: "not base64url!" } } },
      { challenge, response: { ...good, response: { ...good.response, userHandle: handle("../../studioAccounts/x") } } },
      { challenge, response: { ...good, response: { ...good.response, userHandle: handle("acct_lowercaseaaaaaaaaaaaaaaaa") } } },
      { challenge, response: { ...good, response: { ...good.response, userHandle: handle("acct_".concat("A".repeat(300))) } } },
      { challenge, response: { ...good, response: { ...good.response, userHandle: `${good.response.userHandle ?? ""}=` } } },
      { challenge, response: { ...good, id: "a/b" } },
      { challenge, response: { ...good, id: "A".repeat(2000), rawId: "A".repeat(2000) } },
      { challenge, response: { ...good, rawId: "different" } },
      { challenge, response: { ...good, type: "password" } },
      { challenge, response: { ...good, response: { ...good.response, signature: "A".repeat(5000) } } },
      { challenge, response: { ...good, response: { ...good.response, clientDataJSON: 7 } } },
      { challenge: 7, response: good },
      { challenge: { toString: "x" }, response: good },
    ];
    const before = writeCount(h);
    for (const body of bodies) refused(await verify(h, body));
    // Not JSON at all.
    const garbage = Buffer.from("{ not json");
    const raw = await loopbackRequest(h.port, { method: "POST", path: "/auth/passkey/verify", headers: { ...browser(h, {}, freshClient()), "content-type": "application/json", "content-length": String(garbage.length) }, body: garbage });
    refused(raw);
    expectUntouched(h, before);
    expect((await verify(h, { challenge, response: good })).status).toBe(200);
  });

  test("an attempt that names no credential costs the same signature check as one that names a real credential", async () => {
    const h = await harness();
    const who = await person(h);
    const stranger = new SoftwareAuthenticator();
    const before = writeCount(h);
    const checks = passkeySignatureChecks();
    // An unknown credential under the real handle, and a real credential's wrong signature: both are refused the same way, and each costs exactly one signature check.
    refused((await signInWith(h, { accountId: who.accountId, auth: stranger })).res);
    expect(passkeySignatureChecks() - checks).toBe(1);
    refused((await signInWith(h, who, { origin: "https://evil.example" })).res);
    expect(passkeySignatureChecks() - checks).toBe(2);
    expectUntouched(h, before);
  });

  test("a credential with a nonzero stored counter does the same signature work as a decoy, and the counter rule applies only after a valid proof", async () => {
    const h = await harness();
    const who = await person(h);
    expect((await signInWith(h, who, { counter: 5 })).res.status).toBe(200);
    const verifySpy = spyOn(globalThis.crypto.subtle, "verify");
    try {
      const calls = (): number => verifySpy.mock.calls.length;
      const before = writeCount(h);
      // A same-origin assertion with a broken signature, against a credential whose stored counter is 5.
      const challenge = await issue(h);
      const good = assertion(h, who, challenge, { counter: 3 });
      const signature = good.response.signature;
      const broken = { ...good, response: { ...good.response, signature: `${signature.slice(0, 20)}${signature[20] === "A" ? "B" : "A"}${signature.slice(21)}` } };
      let start = calls();
      refused(await verify(h, { challenge, response: broken }));
      expect(calls() - start).toBe(1);
      // A credential nobody enrolled reaches the same boundary the same number of times.
      start = calls();
      refused((await signInWith(h, { accountId: who.accountId, auth: new SoftwareAuthenticator() })).res);
      expect(calls() - start).toBe(1);
      // A valid proof with an equal, lower or zero counter reaches the boundary too, and is refused after it, with nothing written.
      for (const counter of [5, 3, 0]) {
        start = calls();
        refused((await signInWith(h, who, { counter })).res);
        expect(calls() - start).toBe(1);
      }
      expectUntouched(h, before);
      expect(await counterOf(h, who)).toBe(5);
      expect((await signInWith(h, who, { counter: 6 })).res.status).toBe(200);
      expect(await counterOf(h, who)).toBe(6);
    } finally {
      verifySpy.mockRestore();
    }
  });

  test("a challenge that expires while the store is read inside one attempt admits nobody and writes nothing", async () => {
    const db = new ReadHookDb();
    const h = await harness({ db });
    const who = await person(h);
    const challenge = await issue(h);
    const before = writeCount(h);
    // The last awaited read of an attempt is the replay marker; the clock passes the challenge's end while it is read.
    db.afterRead = (path) => { if (path.startsWith("studioPasskeySignIns/")) h.clock.advance(PASSKEY_CHALLENGE_LIFETIME_MS); };
    refused(await verify(h, { challenge, response: assertion(h, who, challenge) }));
    db.afterRead = null;
    expectUntouched(h, before);
    expect(await counterOf(h, who)).toBe(0);
  });

  test("a sign-in that takes time inside one attempt stamps the session and the marker with the instant just before the writes", async () => {
    const db = new ReadHookDb();
    const h = await harness({ db });
    const who = await person(h);
    const challenge = await issue(h);
    db.afterRead = (path) => { if (path.startsWith("studioPasskeySignIns/")) h.clock.advance(5_000); };
    const res = await verify(h, { challenge, response: assertion(h, who, challenge) });
    db.afterRead = null;
    expect(res.status).toBe(200);
    const record = await h.deps.db.get<StudioSessionRecord>(sessionPath(tokenOf(sessionSetCookie(res) ?? "")));
    expect(record?.createdAt).toBe(h.clock.now());
    expect(record?.expiresAt).toBe(h.clock.now() + PERSON_IDLE_TTL_MS);
    const marker = h.store.writes().find((write) => write.path.startsWith("studioPasskeySignIns/"));
    expect(marker).toBeDefined();
    expect(fieldsOf(await h.deps.db.get(marker?.path ?? ""))["usedAt"]).toBe(h.clock.now());
  });
});

describe("the attempt limit", () => {
  test("code and passkey attempts have separate windows per client: failures of one never lock out the other", async () => {
    const h = await harness();
    const who = await person(h);
    const codeClient = freshClient();
    for (let index = 0; index < 15; index++) expect((await verifyCode(h, LISTED, "00000000", codeClient)).status).toBe(400);
    expect((await verifyCode(h, LISTED, "00000000", codeClient)).status).toBe(429);
    // The code window is spent, and a valid passkey from the same client still signs in.
    expect((await signInWith(h, who, {}, codeClient)).res.status).toBe(200);

    const passkeyClient = freshClient();
    for (let index = 0; index < 15; index++) expect((await verify(h, { challenge: "x" }, passkeyClient)).status).toBe(400);
    const sixteenth = await verify(h, { challenge: "x" }, passkeyClient);
    expect(sixteenth.status).toBe(429);
    expect(sixteenth.headers["retry-after"]).toBeDefined();
    expect(jsonOf(sixteenth)).toMatchObject({ error: "rate_limited" });
    const challenge = await issue(h, passkeyClient);
    const limited = await verify(h, { challenge, response: assertion(h, who, challenge) }, passkeyClient);
    expect(limited.status).toBe(429);
    expect(sessionSetCookie(limited)).toBeUndefined();
    // The passkey window is spent, and a code attempt from the same client is still answered as a code attempt.
    expect((await verifyCode(h, LISTED, "00000000", passkeyClient)).status).toBe(400);
    expect((await signInWith(h, who, {}, freshClient())).res.status).toBe(200);
    h.clock.advance(15 * 60 * 1000);
    const again = await issue(h, passkeyClient);
    expect((await verify(h, { challenge: again, response: assertion(h, who, again) }, passkeyClient)).status).toBe(200);
  });

  test("an IPv6 client is limited per /64, so one host cannot spread attempts over its addresses", async () => {
    const h = await harness();
    for (let index = 1; index <= 15; index++) expect((await verify(h, { challenge: "x" }, `2001:db8:0:1::${index.toString(16)}`)).status).toBe(400);
    expect((await verify(h, { challenge: "x" }, "2001:db8:0:1:ffff::1")).status).toBe(429);
    expect((await verify(h, { challenge: "x" }, "2001:db8:0:2::1")).status).toBe(400);
  });

  test("option requests have their own budget of ten per client, shared by nothing else", async () => {
    const h = await harness();
    const client = freshClient();
    for (let index = 0; index < 10; index++) expect((await options(h, client)).status).toBe(200);
    const limited = await options(h, client);
    expect(limited.status).toBe(429);
    expect(limited.headers["retry-after"]).toBeDefined();
    expect((await verify(h, { challenge: "x" }, client)).status).toBe(400);
    expect((await options(h, freshClient())).status).toBe(200);
  });

  test("expired windows are dropped from the limiter maps", async () => {
    const h = await harness();
    for (let index = 0; index < 300; index++) {
      expect((await passkeySignInOptions(h.deps, `10.0.${Math.floor(index / 250)}.${(index % 250) + 1}`)).kind).toBe("options");
    }
    expect(limiterSizes(h.deps).passkeyOptionsByClient).toBeGreaterThanOrEqual(256);
    h.clock.advance(16 * 60 * 1000);
    await passkeySignInOptions(h.deps, "203.0.113.200");
    expect(limiterSizes(h.deps).passkeyOptionsByClient).toBe(1);
  });
});
