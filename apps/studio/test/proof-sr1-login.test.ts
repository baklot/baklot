import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { identityPath, writeIdentity } from "../server/identity.ts";
import { sessionPath, type StudioSessionRecord } from "../server/session.ts";
import { codeHash, codePath, type StudioEmailCodeRecord } from "../server/sign-in.ts";
import { jsonOf, LISTED, latestCode, messagesTo, PROOF, requestCode, sessionSetCookie, startHarness, verifyCode, type SignInHarness } from "./sign-in-harness.ts";

/**
 * SR1-PROOF-HUMAN-LOGIN. The proof identity is reserved whether or not the proof switch is on: an email code is neither sent
 * to it nor redeemed for it, and an ordinary session on a marked account opens nothing. Each case is the review's exploit: an
 * eligible mailbox that signs in around the operator route, after the switch is turned off or after it is turned on.
 */

const ACCOUNT_ID = "acct_ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const OTHER_ACCOUNT_ID = "acct_LISTEDLISTEDLISTEDLISTED";
const CODE = "12345678";

/** The account the operator route creates for the proof address: identity, account record with the valid marker, summary. */
async function markedProofAccount(db: StateDatabase, now: number): Promise<void> {
  await db.transaction(async (tx) => {
    writeIdentity(tx, PROOF, ACCOUNT_ID, now, 1, { kind: "operator-proof", email: PROOF });
  });
}

/** A sign-in code that was issued before, as the store keeps it: a record only the right code opens. */
async function plantCode(db: StateDatabase, email: string, now: number): Promise<void> {
  const salt = "ab".repeat(16);
  await db.transaction(async (tx) => {
    tx.set<StudioEmailCodeRecord>(codePath(email), { salt, hash: codeHash(salt, email, CODE), expiresAt: now + 600_000, attempts: 0 });
  });
}

function sessionWrites(h: SignInHarness): readonly string[] {
  return h.store.writes().filter((write) => write.path.startsWith("studioSessions/")).map((write) => write.path);
}

describe("a marked proof identity is reserved whether or not the proof switch is on (SR1-PROOF-HUMAN-LOGIN)", () => {
  test("it is never sent a sign-in code, with the switch off, while a listed address still is", async () => {
    const db = new MemoryStateDatabase();
    const h = await startHarness({ accounts: [LISTED, PROOF], db });
    try {
      await markedProofAccount(db, h.clock.now());
      const refused = await requestCode(h, PROOF);
      expect(refused.status).toBe(202);
      expect(messagesTo(h, PROOF)).toHaveLength(0);
      expect(await db.get(codePath(PROOF))).toBeNull();

      expect((await requestCode(h, LISTED, "198.51.100.9")).status).toBe(202);
      expect(messagesTo(h, LISTED)).toHaveLength(1);
    } finally {
      await h.close();
    }
  });

  test("a correct code for it opens no session, with the switch off, and is not consumed; the same code for an unmarked address signs in", async () => {
    const db = new MemoryStateDatabase();
    const h = await startHarness({ accounts: [LISTED, PROOF], db });
    try {
      await markedProofAccount(db, h.clock.now());
      await plantCode(db, PROOF, h.clock.now());
      const refused = await verifyCode(h, PROOF, CODE);
      expect(refused.status).toBe(400);
      expect(jsonOf(refused)).toEqual({ error: "invalid_or_expired_code" });
      expect(sessionSetCookie(refused)).toBeUndefined();
      expect(sessionWrites(h)).toEqual([]);
      expect(await db.get<StudioEmailCodeRecord>(codePath(PROOF))).toMatchObject({ attempts: 1 });
      expect((await db.get<StudioEmailCodeRecord>(codePath(PROOF)))?.consumedAt).toBeUndefined();

      await plantCode(db, LISTED, h.clock.now());
      const signedIn = await verifyCode(h, LISTED, CODE);
      expect(signedIn.status).toBe(200);
      expect(sessionSetCookie(signedIn)).toBeDefined();
    } finally {
      await h.close();
    }
  });

  test("a code issued before the switch was turned on cannot be redeemed after it is, and no identity is created", async () => {
    const db = new MemoryStateDatabase();
    const before = await startHarness({ accounts: [LISTED, PROOF], db });
    let code: string;
    try {
      expect((await requestCode(before, PROOF)).status).toBe(202);
      code = latestCode(before);
    } finally {
      await before.close();
    }
    const after = await startHarness({ accounts: [LISTED, PROOF], proofAccount: PROOF, db });
    try {
      const refused = await verifyCode(after, PROOF, code);
      expect(refused.status).toBe(400);
      expect(jsonOf(refused)).toEqual({ error: "invalid_or_expired_code" });
      expect(sessionSetCookie(refused)).toBeUndefined();
      expect(sessionWrites(after)).toEqual([]);
      expect(await db.get(identityPath(PROOF))).toBeNull();
    } finally {
      await after.close();
    }
  });

  test("an ordinary session on a marked account is refused however it was opened, and one on an unmarked account is honoured", async () => {
    const db = new MemoryStateDatabase();
    const h = await startHarness({ accounts: [LISTED], db });
    try {
      const now = h.clock.now();
      const marked = "ab".repeat(32);
      const unmarked = "cd".repeat(32);
      await markedProofAccount(db, now);
      await db.transaction(async (tx) => {
        writeIdentity(tx, LISTED, OTHER_ACCOUNT_ID, now);
        tx.create<StudioSessionRecord>(sessionPath(marked), { format: "studio-session-v1", accountId: ACCOUNT_ID, email: PROOF, origin: "email_code", createdAt: now, expiresAt: now + 3_600_000 });
        tx.create<StudioSessionRecord>(sessionPath(unmarked), { format: "studio-session-v1", accountId: OTHER_ACCOUNT_ID, email: LISTED, origin: "email_code", createdAt: now, expiresAt: now + 3_600_000 });
      });
      const refused = await h.request({ method: "GET", path: "/auth/session", headers: { cookie: `baklot-studio=${marked}` } });
      expect({ status: refused.status, body: jsonOf(refused) }).toEqual({ status: 401, body: { error: "unauthenticated" } });
      const honoured = await h.request({ method: "GET", path: "/auth/session", headers: { cookie: `baklot-studio=${unmarked}` } });
      expect(honoured.status).toBe(200);
    } finally {
      await h.close();
    }
  });
});
