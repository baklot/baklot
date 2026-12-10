import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { digestOf } from "../server/identity.ts";
import { CODE_TTL_MS, codeHash } from "../server/sign-in.ts";
import {
  browser,
  fieldsOf,
  jsonOf,
  LISTED,
  latestCode,
  MAIL_FROM,
  MAIL_KEY,
  messagesTo,
  OTHER_LISTED,
  PROOF,
  ReadHookDb,
  requestCode,
  sessionSetCookie,
  startHarness,
  STRANGER,
  verifyCode,
  type SignInHarness,
} from "./sign-in-harness.ts";

const MINUTE = 60 * 1000;
let open: SignInHarness[] = [];

afterEach(async () => {
  for (const h of open) await h.close();
  open = [];
});

async function harness(options: Parameters<typeof startHarness>[0] = {}): Promise<SignInHarness> {
  const h = await startHarness(options);
  open.push(h);
  return h;
}

describe("sign-in codes", () => {
  test("a listed address gets one captured email with an 8-digit code, and the stored record holds only the salted hash", async () => {
    const h = await harness({ accounts: [LISTED] });
    const res = await requestCode(h, LISTED);
    expect(res.status).toBe(202);
    expect(jsonOf(res)).toEqual({ status: "sent" });

    const messages = messagesTo(h, LISTED);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.from).toBe(MAIL_FROM);
    const code = latestCode(h);
    expect(code).toMatch(/^[0-9]{8}$/);

    const records = h.store.writes().filter((write) => write.path.startsWith("studioEmailCodes/"));
    expect(records).toHaveLength(1);
    const stored = fieldsOf(records[0]?.value);
    expect(Object.keys(stored).sort()).toEqual(["attempts", "expiresAt", "hash", "salt"]);
    expect(typeof stored["salt"]).toBe("string");
    expect(stored["hash"]).toBe(codeHash(String(stored["salt"]), LISTED, code));
    expect(stored["hash"]).toBe(digestOf(`${String(stored["salt"])}:${LISTED}:${code}`));
    expect(stored["attempts"]).toBe(0);
    expect(stored["expiresAt"]).toBe(h.clock.now() + CODE_TTL_MS);
    for (const write of h.store.writes()) {
      expect(Object.values(fieldsOf(write.value))).not.toContain(code);
      expect(JSON.stringify(write.value)).not.toContain(`"${code}"`);
    }
  });

  test("the right code within 10 minutes signs in once; a second use is refused", async () => {
    const h = await harness({ accounts: [LISTED] });
    await requestCode(h, LISTED);
    const code = latestCode(h);
    h.clock.advance(5 * MINUTE);

    const first = await verifyCode(h, LISTED, code);
    expect(first.status).toBe(200);
    expect(sessionSetCookie(first)).toBeDefined();

    const second = await verifyCode(h, LISTED, code);
    expect(second.status).toBe(400);
    expect(jsonOf(second)).toEqual({ error: "invalid_or_expired_code" });
  });

  test("every refused verify has one generic body: a wrong code, an expired one and an address with no code answer alike (SR1-SERVER-006)", async () => {
    const h = await harness({ accounts: [LISTED] });
    await requestCode(h, LISTED);
    const code = latestCode(h);
    const wrong = code === "00000000" ? "11111111" : "00000000";
    const listedWrong = await verifyCode(h, LISTED, wrong);
    expect(jsonOf(listedWrong)).toEqual({ error: "invalid_or_expired_code" });
    const unlistedWrong = await verifyCode(h, "stranger@example.test", wrong);
    expect(unlistedWrong.status).toBe(listedWrong.status);
    expect(unlistedWrong.body).toBe(listedWrong.body);
    h.clock.advance(11 * MINUTE);
    const expired = await verifyCode(h, LISTED, code);
    expect(expired.status).toBe(listedWrong.status);
    expect(expired.body).toBe(listedWrong.body);
  });

  test("a wrong code does not read identity or admission; the correct code still signs in", async () => {
    const db = new ReadHookDb();
    const h = await harness({ accounts: [LISTED], db });
    await requestCode(h, LISTED);
    const code = latestCode(h);
    const reads: string[] = [];
    db.afterRead = (path) => { reads.push(path); };
    const wrong = code === "00000000" ? "11111111" : "00000000";
    const refused = await verifyCode(h, LISTED, wrong);
    expect(refused.status).toBe(400);
    expect(sessionSetCookie(refused)).toBeUndefined();
    expect(reads.some((path) => path.startsWith("studioIdentities/") || path.startsWith("studioAccounts/")
      || path.startsWith("studioInvitees/") || path.startsWith("studioAdmission/"))).toBe(false);
    expect(h.store.writes().some((write) => write.path.startsWith("studioSessions/"))).toBe(false);

    reads.length = 0;
    const accepted = await verifyCode(h, LISTED, code);
    expect(accepted.status).toBe(200);
    expect(sessionSetCookie(accepted)).toBeDefined();
    expect(reads.some((path) => path.startsWith("studioIdentities/"))).toBe(true);
  });

  test("three wrong codes burn the code, so the right one is refused after them", async () => {
    const h = await harness({ accounts: [LISTED] });
    await requestCode(h, LISTED);
    const code = latestCode(h);
    const wrong = code === "00000000" ? "11111111" : "00000000";
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await verifyCode(h, LISTED, wrong);
      expect(res.status).toBe(400);
    }
    const right = await verifyCode(h, LISTED, code);
    expect(right.status).toBe(400);
    expect(sessionSetCookie(right)).toBeUndefined();
  });

  test("a code expires ten minutes after it was sent", async () => {
    const h = await harness({ accounts: [LISTED] });
    await requestCode(h, LISTED);
    const code = latestCode(h);
    h.clock.advance(CODE_TTL_MS);
    const res = await verifyCode(h, LISTED, code);
    expect(res.status).toBe(400);
    expect(sessionSetCookie(res)).toBeUndefined();
  });

  test("an unlisted address, any address when the list is empty, and the configured proof address get the same response and no email", async () => {
    const h = await harness({ accounts: [LISTED, PROOF], proofAccount: PROOF });
    const listed = await requestCode(h, LISTED, "198.51.100.1");
    const unlisted = await requestCode(h, STRANGER, "198.51.100.2");
    const proof = await requestCode(h, PROOF, "198.51.100.3");
    expect(unlisted.status).toBe(listed.status);
    expect(unlisted.body).toBe(listed.body);
    expect(proof.status).toBe(listed.status);
    expect(proof.body).toBe(listed.body);
    expect(messagesTo(h, STRANGER)).toHaveLength(0);
    expect(messagesTo(h, PROOF)).toHaveLength(0);
    expect(messagesTo(h, LISTED)).toHaveLength(1);

    const empty = await harness({ accounts: [] });
    const anyAddress = await requestCode(empty, LISTED);
    expect(anyAddress.status).toBe(listed.status);
    expect(anyAddress.body).toBe(listed.body);
    expect(empty.resend.messages()).toHaveLength(0);
  });

  test("with mail off, sign-in answers as for an unlisted address and sends nothing", async () => {
    const h = await harness({ accounts: [LISTED], mail: false });
    const res = await requestCode(h, LISTED);
    expect(res.status).toBe(202);
    expect(jsonOf(res)).toEqual({ status: "sent" });
    expect(h.store.writes().some((write) => write.path.startsWith("studioEmailCodes/"))).toBe(false);
  });

  test("a second send within 60 s, a sixth within an hour and an eleventh per client are refused with a retry time and no email", async () => {
    const h = await harness({ accounts: [LISTED] });
    expect((await requestCode(h, LISTED)).status).toBe(202);

    h.clock.advance(30 * 1000);
    const cooldown = await requestCode(h, LISTED);
    expect(cooldown.status).toBe(429);
    expect(jsonOf(cooldown)).toEqual({ error: "rate_limited", retryAfterSeconds: 30 });
    expect(cooldown.headers["retry-after"]).toBe("30");
    expect(messagesTo(h, LISTED)).toHaveLength(1);

    for (let send = 2; send <= 5; send++) {
      h.clock.advance(61 * 1000);
      expect((await requestCode(h, LISTED)).status).toBe(202);
    }
    expect(messagesTo(h, LISTED)).toHaveLength(5);
    h.clock.advance(61 * 1000);
    const hourly = await requestCode(h, LISTED);
    expect(hourly.status).toBe(429);
    // 30 s of cooldown, four 61 s steps and one more 61 s step: 335 s since the first send, inside a one-hour window.
    expect(fieldsOf(jsonOf(hourly))["retryAfterSeconds"]).toBe(3600 - 335);
    expect(messagesTo(h, LISTED)).toHaveLength(5);

    const client = await harness({ accounts: [] });
    for (let send = 0; send < 10; send++) {
      expect((await requestCode(client, `visitor${send}@example.com`, "198.51.100.9")).status).toBe(202);
    }
    const eleventh = await requestCode(client, "visitor10@example.com", "198.51.100.9");
    expect(eleventh.status).toBe(429);
    expect(jsonOf(eleventh)).toEqual({ error: "rate_limited", retryAfterSeconds: 900 });
    expect(client.resend.messages()).toHaveLength(0);
    // The limit counts the socket address on plain http: a forged X-Forwarded-For opens no new client (L69).
    const other = await requestCode(client, "visitor11@example.com", "198.51.100.10");
    expect(other.status).toBe(429);
  });

  test("the same address gets a fresh code: the newest one signs in and the older is refused", async () => {
    const h = await harness({ accounts: [LISTED, OTHER_LISTED] });
    await requestCode(h, LISTED);
    const older = latestCode(h);
    h.clock.advance(61 * 1000);
    await requestCode(h, LISTED);
    const newer = latestCode(h);
    expect(newer).not.toBe(older);
    expect((await verifyCode(h, LISTED, older)).status).toBe(400);
    expect((await verifyCode(h, LISTED, newer)).status).toBe(200);
  });

  test("no log line carries a code, a cookie or an address", async () => {
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
    try {
      const h = await harness({ accounts: [LISTED] });
      await requestCode(h, LISTED);
      const code = latestCode(h);
      const signedIn = await verifyCode(h, LISTED, code);
      const cookie = sessionSetCookie(signedIn) ?? "";
      const token = cookie.slice(cookie.indexOf("=") + 1).split(";")[0] ?? "";
      await requestCode(h, STRANGER);
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        expect(line).not.toContain(code);
        expect(line).not.toContain(LISTED);
        expect(line).not.toContain(STRANGER);
        expect(line).not.toContain(token);
        expect(line).not.toContain(MAIL_KEY);
        expect(JSON.parse(line)).toEqual(expect.objectContaining({ event: expect.any(String) }));
      }
      expect(lines.some((line) => line.includes("sign_in_mail_sent"))).toBe(true);
    } finally {
      log.mockRestore();
    }
  });

  test("a sign-in request from a foreign Origin is refused 403 and writes nothing", async () => {
    const h = await harness({ accounts: [LISTED] });
    const before = h.store.transactions();
    const res = await h.request({
      method: "POST",
      path: "/auth/code",
      headers: { origin: "https://evil.example", "x-forwarded-for": "203.0.113.10" },
      json: { email: LISTED },
    });
    expect(res.status).toBe(403);
    expect(h.store.transactions()).toBe(before);
    expect(h.resend.messages()).toHaveLength(0);
  });

  test("a code request that is not an email is refused 400 before any limit or write", async () => {
    const h = await harness({ accounts: [LISTED] });
    const res = await h.request({ method: "POST", path: "/auth/code", headers: browser(h), json: { email: "not-an-address" } });
    expect(res.status).toBe(400);
    expect(jsonOf(res)).toEqual({ error: "invalid_email" });
    expect(h.store.transactions()).toBe(0);
  });

  // A response that waited on the stalled mail never returns, and the test fails at Bun's test timeout.
  test("the response does not wait for the mail send: a stalled vendor holds neither a listed nor an unlisted request (SR1-SERVER-006)", async () => {
    const h = await harness({ accounts: [LISTED], resendStall: true });
    const listed = await requestCode(h, LISTED, "198.51.100.1");
    const unlisted = await requestCode(h, STRANGER, "198.51.100.2");
    expect(listed.status).toBe(202);
    expect(unlisted.status).toBe(202);
    expect(unlisted.body).toBe(listed.body);
  });

  test("a refused verify writes one code record whether or not the address has one, so the store cannot tell them apart (SR1-SERVER-006)", async () => {
    const h = await harness({ accounts: [LISTED] });
    await requestCode(h, LISTED);
    const code = latestCode(h);
    const wrong = code === "00000000" ? "11111111" : "00000000";
    const before = h.store.writes().length;
    expect((await verifyCode(h, STRANGER, wrong)).status).toBe(400);
    const missing = h.store.writes().length - before;
    const mid = h.store.writes().length;
    expect((await verifyCode(h, LISTED, wrong)).status).toBe(400);
    const listedWrong = h.store.writes().length - mid;
    expect(missing).toBe(1);
    expect(listedWrong).toBe(missing);
  });
});