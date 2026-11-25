import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { StudioAccessRefused, studioAccessOf, studioMemberProductions } from "../../../packages/pipeline/src/hosted/studio/access.ts";
import { studioInviteeIndexPath } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";
import { seedStarterFixture } from "../../../packages/pipeline/test/studio/fixtures/starter-production.ts";
import { operatorPasskeyOf, operatorProofRequest } from "../proof/operator-client.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { readStudioConfig } from "../server/config.ts";
import type { StudioServerDeps } from "../server/deps.ts";
import { accountPath, identityPath, type StudioAccountRecord, type StudioIdentityRecord } from "../server/identity.ts";
import { csrfTokenFor } from "../server/session.ts";
import { signIn, withServer, type SignedIn } from "./agent-support.ts";
import { loopbackRequest, testDeps } from "./support.ts";

/**
 * SR1-PROOF-MEMBERSHIP. An operator session may resolve access to its own account's productions and nothing else, and no
 * invitation may name the reserved proof identity. The exploit is the review's: an owner invites the proof address, and the
 * operator session becomes a member of that customer's production, reading it and pinning notes on it.
 */

const NOW = Date.now();
const ORIGIN = "http://localhost:4317";
const OWNER = "acct_owner_0001";
const PROOF_EMAIL = "proof@example.test";
const signing = generateKeyPairSync("ed25519");
const PROOF = { accountEmail: PROOF_EMAIL, operatorPublicKeyPem: signing.publicKey.export({ type: "spki", format: "pem" }) as string };

function depsOver(db: MemoryStateDatabase, proof: boolean): StudioServerDeps {
  return testDeps({ db, config: readStudioConfig({ STUDIO_PUBLIC_ORIGIN: ORIGIN, STUDIO_ACCOUNTS: "" }), clock: { now: () => NOW }, ...(proof ? { proof: PROOF } : {}) });
}

/** The operator route's own mint, as the runner makes it: a signed request that carries a fresh passkey. */
async function mint(port: number, deps: StudioServerDeps, key: KeyObject = signing.privateKey): Promise<SignedIn> {
  const credential = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const signed = operatorProofRequest({
    privateKey: key, timestamp: deps.clock.now(), origin: deps.config.publicOrigin,
    passkey: operatorPasskeyOf({ credentialId: randomBytes(32).toString("base64url"), publicKey: credential.publicKey }),
  });
  const issued = await loopbackRequest(port, { method: signed.method, path: signed.path, headers: signed.headers, body: Buffer.from(signed.body) });
  expect({ status: issued.status, body: issued.status === 200 ? "" : issued.body }).toEqual({ status: 200, body: "" });
  const { cookieName, cookieValue } = JSON.parse(issued.body) as { cookieName: string; cookieValue: string };
  return { token: cookieValue, cookie: `${cookieName}=${cookieValue}`, csrf: csrfTokenFor(cookieValue) };
}

function request(port: number, method: "GET" | "POST", path: string, session: SignedIn, value?: unknown) {
  const body = value === undefined ? undefined : Buffer.from(JSON.stringify(value));
  return loopbackRequest(port, {
    method, path,
    headers: { cookie: session.cookie, origin: ORIGIN, "x-csrf-token": session.csrf, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body,
  });
}

describe("an owner invitation cannot make the operator session a member of a customer's production (SR1-PROOF-MEMBERSHIP)", () => {
  test("an invitation to the configured proof address is refused and creates no identity, no grant and no invitee entry", async () => {
    const db = new MemoryStateDatabase();
    const deps = depsOver(db, true);
    const productionId = await seedStarterFixture(studioRuntimeOf(deps), OWNER, "Customer production", "membership-block");
    await withServer(deps, [], async (port) => {
      const owner = await signIn(deps, OWNER);
      const path = `/api/studio/productions/${productionId}/invitations`;
      for (const address of [PROOF_EMAIL, ` ${PROOF_EMAIL.toUpperCase()} `]) {
        const refused = await request(port, "POST", path, owner, { email: address, role: "delegate" });
        expect({ address, status: refused.status, body: JSON.parse(refused.body) }).toEqual({ address, status: 409, body: { error: "reserved_address" } });
      }
      expect(await db.get(identityPath(PROOF_EMAIL))).toBeNull();
      expect(await db.get(studioInviteeIndexPath(PROOF_EMAIL))).toBeNull();
      const listed = await request(port, "GET", path, owner);
      expect(JSON.parse(listed.body)).toEqual({ items: [] });

      // control: the same owner can still invite an ordinary address
      expect((await request(port, "POST", path, owner, { email: "reviewer@example.test", role: "delegate" })).status).toBe(200);
    });
  });

  test("an invitation to an identity that already carries the proof marker is refused by the engine, whatever the switch says", async () => {
    const db = new MemoryStateDatabase();
    const off = depsOver(db, false);
    const productionId = await seedStarterFixture(studioRuntimeOf(off), OWNER, "Customer production", "membership-marked");
    const proofAccountId = "acct_PROOFPROOFPROOFPROOFPROOF";
    await db.transaction(async (tx) => {
      tx.create<StudioIdentityRecord>(identityPath(PROOF_EMAIL), { format: "studio-identity-v1", accountId: proofAccountId, email: PROOF_EMAIL, createdAt: NOW });
      tx.create<StudioAccountRecord>(accountPath(proofAccountId), { format: "studio-account-v1", email: PROOF_EMAIL, createdAt: NOW, proof: { kind: "operator-proof", email: PROOF_EMAIL } });
    });
    await withServer(off, [], async (port) => {
      const owner = await signIn(off, OWNER);
      const refused = await request(port, "POST", `/api/studio/productions/${productionId}/invitations`, owner, { email: PROOF_EMAIL, role: "approver" });
      expect({ status: refused.status, body: JSON.parse(refused.body) }).toEqual({ status: 409, body: { error: "reserved_address" } });
      expect(await db.get(studioInviteeIndexPath(PROOF_EMAIL))).toBeNull();
    });
  });

  test("a grant that already names the proof account is not honoured: the operator session reads and writes nothing of the customer's, and the same grant resolves once the marker is gone", async () => {
    const db = new MemoryStateDatabase();
    // The owner invited the address while it was an ordinary one, so a real delegate grant exists, as it did in the review.
    const before = depsOver(db, false);
    const productionId = await seedStarterFixture(studioRuntimeOf(before), OWNER, "Customer production", "membership-legacy-grant");
    await withServer(before, [], async (port) => {
      const owner = await signIn(before, OWNER);
      const invited = await request(port, "POST", `/api/studio/productions/${productionId}/invitations`, owner, { email: PROOF_EMAIL, role: "delegate" });
      expect(invited.status).toBe(200);
    });
    const identity = await db.get<StudioIdentityRecord>(identityPath(PROOF_EMAIL));
    const proofAccountId = identity?.accountId ?? "";
    expect(proofAccountId).not.toBe("");
    const unmarked: StudioAccountRecord = { format: "studio-account-v1", email: PROOF_EMAIL, createdAt: NOW };
    const marked: StudioAccountRecord = { ...unmarked, proof: { kind: "operator-proof", email: PROOF_EMAIL } };
    expect(await db.get(accountPath(proofAccountId))).toEqual(unmarked);
    const session = { accountId: proofAccountId, email: PROOF_EMAIL };

    // Control: while the account is ordinary the grant is real.
    expect((await studioAccessOf(db, session, productionId)).viewer).toEqual({ kind: "member", role: "delegate" });
    expect(await studioMemberProductions(db, proofAccountId)).toEqual([{ ownerAccountId: OWNER, productionId }]);

    // The account is marked, as the operator route marks the account it creates.
    await db.transaction(async (tx) => {
      tx.set(accountPath(proofAccountId), marked);
    });
    await expect(studioAccessOf(db, session, productionId)).rejects.toBeInstanceOf(StudioAccessRefused);
    expect(await studioMemberProductions(db, proofAccountId)).toEqual([]);

    const on = depsOver(db, true);
    await withServer(on, [], async (port) => {
      const operator = await mint(port, on);
      const read = await request(port, "GET", `/api/studio/productions/${productionId}`, operator);
      const missing = await request(port, "GET", "/api/studio/productions/not-a-production", operator);
      expect({ status: read.status, body: JSON.parse(read.body) }).toEqual({ status: 404, body: { error: "not_found" } });
      expect(read.body).toBe(missing.body);
      const stage = await request(port, "GET", `/api/studio/productions/${productionId}/stages/storyboard`, operator);
      expect(stage.status).toBe(404);
      const pinned = await request(port, "POST", `/api/studio/productions/${productionId}/stages/storyboard/notes`, operator, { viewDigest: "sha256:none", body: "A note on a customer's production." });
      expect({ status: pinned.status, body: JSON.parse(pinned.body) }).toEqual({ status: 404, body: { error: "not_found" } });
      const home = await request(port, "GET", "/api/studio/home", operator);
      expect(home.status).toBe(200);
      expect(JSON.parse(home.body).items).toEqual([]);
    });

    // The grant itself is untouched: it resolves for any session without the marker.
    await db.transaction(async (tx) => {
      tx.set(accountPath(proofAccountId), unmarked);
    });
    expect((await studioAccessOf(db, session, productionId)).viewer).toEqual({ kind: "member", role: "delegate" });
  });
});
