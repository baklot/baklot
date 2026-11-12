import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createVendorFetchGuard } from "../server/deps.ts";
import { digestOf } from "../server/identity.ts";
import { createCapturedResend, createResendSender, ResendRefusal, RESEND_ENDPOINT, STUDIO_USER_AGENT } from "../server/mail.ts";
import { fieldsOf, LISTED, MAIL_FROM, requestCode, startHarness, STRANGER, type SignInHarness } from "./sign-in-harness.ts";

let open: SignInHarness[] = [];

afterEach(async () => {
  for (const h of open) await h.close();
  open = [];
});

describe("studio mail", () => {
  test("the Resend sender posts to https://api.resend.com/emails with a Bearer key, a User-Agent and a text body, returns Resend's id, and on a refusal throws an error carrying Resend's error name", async () => {
    const resend = createCapturedResend();
    const guard = createVendorFetchGuard([resend.mount]);
    const sender = createResendSender({ apiKey: "re_test_key", fetch: guard.fetch });
    const sent = await sender.send({ from: MAIL_FROM, to: LISTED, subject: "Your Baklot Studio sign-in code", text: "Your code is: 12345678" });
    expect(sent.id).toBe("captured-1");

    const request = resend.requests()[0];
    expect(request?.method).toBe("POST");
    expect(request?.url).toBe(RESEND_ENDPOINT);
    expect(RESEND_ENDPOINT).toBe("https://api.resend.com/emails");
    expect(request?.headers["authorization"]).toBe("Bearer re_test_key");
    expect(request?.headers["user-agent"]).toBe(STUDIO_USER_AGENT);
    expect(request?.headers["content-type"]).toBe("application/json");
    expect(request?.body).toEqual({ from: MAIL_FROM, to: [LISTED], subject: "Your Baklot Studio sign-in code", text: "Your code is: 12345678" });
    expect(guard.served()).toBe(1);
    expect(guard.refused()).toBe(0);

    const refusing = createVendorFetchGuard([
      { host: "api.resend.com", fetch: async () => Response.json({ name: "validation_error", message: "bad" }, { status: 422 }) },
    ]);
    const refused = createResendSender({ apiKey: "re_test_key", fetch: refusing.fetch });
    const error: unknown = await refused.send({ from: MAIL_FROM, to: LISTED, subject: "s", text: "t" }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ResendRefusal);
    if (!(error instanceof ResendRefusal)) throw new Error("expected a ResendRefusal");
    expect(error.resendName).toBe("validation_error");
    expect(error.status).toBe(422);
    expect(error.message).toContain("validation_error");
  });

  test("the captured Resend refuses a request without a User-Agent, as Resend does", async () => {
    const resend = createCapturedResend();
    const res = await resend.mount.fetch(RESEND_ENDPOINT, {
      method: "POST",
      headers: { authorization: "Bearer re_test_key", "content-type": "application/json" },
      body: JSON.stringify({ from: MAIL_FROM, to: [LISTED], subject: "s", text: "t" }),
    });
    expect(res.status).toBe(403);
    expect(resend.messages()).toHaveLength(0);
  });

  test("a send Resend refuses gives the sign-in request the same response as an unlisted address, and one log line with Resend's error name and the address's SHA-256 prefix", async () => {
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
    try {
      const h = await startHarness({ accounts: [LISTED], resendRefusal: "domain_not_verified" });
      open.push(h);
      const unlisted = await requestCode(h, STRANGER, "198.51.100.1");
      const listed = await requestCode(h, LISTED, "198.51.100.2");
      expect(listed.status).toBe(unlisted.status);
      expect(listed.body).toBe(unlisted.body);

      const refusals = lines.map((line) => fieldsOf(JSON.parse(line))).filter((entry) => entry["event"] === "sign_in_mail_refused");
      expect(refusals).toEqual([{ event: "sign_in_mail_refused", reason: "domain_not_verified", address: digestOf(LISTED).slice(0, 16) }]);
      for (const line of lines) expect(line).not.toContain(LISTED);
    } finally {
      log.mockRestore();
    }
  });
});
