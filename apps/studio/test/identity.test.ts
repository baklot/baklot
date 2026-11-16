import { afterEach, describe, expect, test } from "bun:test";
import { digestOf, mintAccountId, resolveAccount } from "../server/identity.ts";
import { beginPasskeyEnrollment, completePasskeyEnrollment, hasStudioPasskey, passkeySummaryPath, relyingPartyOf } from "../server/passkeys.ts";
import { SoftwareAuthenticator } from "./software-authenticator.ts";
import { fieldsOf, LISTED, latestCode, requestCode, startHarness, STRANGER, verifyCode, type SignInHarness } from "./sign-in-harness.ts";

const MINUTE = 60 * 1000;
const ACCOUNT_ID = /^acct_[A-Z2-7]{26}$/;
const SHARED_PREFIXES = ["studioIdentities/", "studioAccounts/", "studioSessions/"];
let open: SignInHarness[] = [];

afterEach(async () => {
  for (const h of open) await h.close();
  open = [];
});

async function harness(): Promise<SignInHarness> {
  const h = await startHarness({ accounts: [LISTED] });
  open.push(h);
  return h;
}

/** Signs the listed address in and returns the account id the sign-in answered with. */
async function signIn(h: SignInHarness): Promise<string> {
  await requestCode(h, LISTED);
  const res = await verifyCode(h, LISTED, latestCode(h));
  const body = fieldsOf(JSON.parse(res.body));
  if (typeof body["accountId"] !== "string") throw new Error(`sign-in failed: ${res.status}`);
  return body["accountId"];
}

describe("studio identity", () => {
  test("the first sign-in mints acct_ plus 26 base32 characters and both identity records in one transaction", async () => {
    const h = await harness();
    const accountId = await signIn(h);
    expect(accountId).toMatch(ACCOUNT_ID);
    for (let i = 0; i < 200; i++) expect(mintAccountId()).toMatch(ACCOUNT_ID);

    const identity = h.store.writes().filter((write) => write.path === `studioIdentities/${digestOf(LISTED)}`);
    const account = h.store.writes().filter((write) => write.path === `studioAccounts/${accountId}`);
    expect(identity).toHaveLength(1);
    expect(account).toHaveLength(1);
    expect(identity[0]?.transaction).toBe(account[0]?.transaction);
    const summary = h.store.writes().filter((write) => write.path === passkeySummaryPath(accountId));
    expect(summary).toHaveLength(1);
    expect(summary[0]?.transaction).toBe(account[0]?.transaction);
    expect(summary[0]?.value).toEqual({ format: "studio-passkey-summary-v1", active: 0, complete: true });
    expect(fieldsOf(identity[0]?.value)["accountId"]).toBe(accountId);
    expect(fieldsOf(account[0]?.value)["format"]).toBe("studio-account-v1");
  });

  test("a signed-in account reports its passkeys as they are enrolled", async () => {
    const h = await harness();
    const accountId = await signIn(h);
    const path = passkeySummaryPath(accountId);
    expect(await hasStudioPasskey(h.store.db, accountId)).toBe(false);
    expect(await h.store.db.get(path)).toEqual({ format: "studio-passkey-summary-v1", active: 0, complete: true });

    const rp = relyingPartyOf(h.deps.config);
    const session = { accountId, freshUntil: h.clock.now() + MINUTE, operatorIssued: false };
    for (const active of [1, 2]) {
      const auth = new SoftwareAuthenticator();
      const begun = await beginPasskeyEnrollment(h.store.db, rp, session, h.clock);
      const response = auth.register({ challenge: begun.options.challenge, rpId: rp.id, origin: rp.origin });
      await completePasskeyEnrollment(h.store.db, rp, session, { challengeId: begun.challengeId, response }, h.clock);
      expect(await hasStudioPasskey(h.store.db, accountId)).toBe(true);
      expect(await h.store.db.get(path)).toEqual({ format: "studio-passkey-summary-v1", active, complete: true });
    }
  });

  test("a second sign-in returns the same id and writes no second identity", async () => {
    const h = await harness();
    const first = await signIn(h);
    h.clock.advance(2 * MINUTE);
    const second = await signIn(h);
    expect(second).toBe(first);
    const identity = h.store.writes().filter((write) => write.path.startsWith("studioIdentities/"));
    expect(identity).toHaveLength(1);
  });

  test("two concurrent first uses converge on one id", async () => {
    const h = await harness();
    const now = h.clock.now();
    const [a, b] = await Promise.all([resolveAccount(h.store.db, LISTED, now), resolveAccount(h.store.db, LISTED, now)]);
    expect(a).toBe(b);
    expect(a).toMatch(ACCOUNT_ID);
    const identity = h.store.writes().filter((write) => write.path === `studioIdentities/${digestOf(LISTED)}`);
    expect(identity).toHaveLength(1);
  });

  test("no record outside studioIdentities, studioAccounts and studioSessions contains the email", async () => {
    const h = await harness();
    await requestCode(h, STRANGER, "198.51.100.5");
    await signIn(h);
    const writes = h.store.writes();
    expect(writes.length).toBeGreaterThan(0);
    const outside = writes.filter((write) => !SHARED_PREFIXES.some((prefix) => write.path.startsWith(prefix)));
    expect(outside.length).toBeGreaterThan(0);
    for (const write of outside) {
      expect(write.path).not.toContain(LISTED);
      expect(JSON.stringify(write.value)).not.toContain(LISTED);
    }
    const inside = writes.filter((write) => SHARED_PREFIXES.some((prefix) => write.path.startsWith(prefix)));
    expect(inside.some((write) => JSON.stringify(write.value).includes(LISTED))).toBe(true);
  });
});
