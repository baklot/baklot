import { readFileSync } from "node:fs";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createVendorFetchGuard } from "../server/deps.ts";
import { digestOf } from "../server/identity.ts";
import { createCapturedResend, createResendSender, ResendRefusal, RESEND_ENDPOINT, STUDIO_USER_AGENT } from "../server/mail.ts";
import { signInMail, SIGN_IN_SUBJECT } from "../server/sign-in-mail.ts";
import { fieldsOf, latestCode, LISTED, MAIL_FROM, requestCode, startHarness, STRANGER, type SignInHarness } from "./sign-in-harness.ts";

let open: SignInHarness[] = [];

afterEach(async () => {
  for (const h of open) await h.close();
  open = [];
});

describe("studio mail", () => {
  test("the approved HTML and plain text are the exact sign-in message", () => {
    const html = readFileSync(new URL("../../../docs/plans/identity/assets/hosted/email/studio-sign-in-code.html", import.meta.url), "utf8");
    const text = readFileSync(new URL("../../../docs/plans/identity/assets/hosted/email/studio-sign-in-code.txt", import.meta.url), "utf8");
    const mail = signInMail("73016482");
    expect(mail.subject).toBe("Your Baklot Studio sign-in code");
    expect(mail.html).toBe(html);
    expect(mail.text).toBe(text);
    expect(html.split("73016482")).toHaveLength(2);
    const other = signInMail("00001234");
    expect(other.html).toBe(html.replace("73016482", "00001234"));
    expect(other.text).toBe(text.replace("73016482", "00001234"));
  });

  test("a sign-in code must contain exactly eight ASCII digits", () => {
    for (const code of ["1234", "12345678x", "12345678\n", "１２３４５６７８", "1234567 "]) {
      expect(() => signInMail(code)).toThrow();
    }
  });

  test("the Resend sender includes the HTML, text and inline images, and preserves refusal details", async () => {
    const resend = createCapturedResend();
    const guard = createVendorFetchGuard([resend.mount]);
    const sender = createResendSender({ apiKey: "re_test_key", fetch: guard.fetch });
    const mail = signInMail("73016482");
    const light = readFileSync(new URL("../../../packages/identity/email/wordmark-light@2x.png", import.meta.url));
    const dark = readFileSync(new URL("../../../packages/identity/email/wordmark-dark@2x.png", import.meta.url));
    const sent = await sender.send({ from: MAIL_FROM, to: LISTED, ...mail });
    expect(sent.id).toBe("captured-1");

    const request = resend.requests()[0];
    expect(request?.method).toBe("POST");
    expect(request?.url).toBe(RESEND_ENDPOINT);
    expect(RESEND_ENDPOINT).toBe("https://api.resend.com/emails");
    expect(request?.headers["authorization"]).toBe("Bearer re_test_key");
    expect(request?.headers["user-agent"]).toBe(STUDIO_USER_AGENT);
    expect(request?.headers["content-type"]).toBe("application/json");
    expect(request?.body).toEqual({
      from: MAIL_FROM,
      to: [LISTED],
      subject: SIGN_IN_SUBJECT,
      text: mail.text,
      html: mail.html,
      attachments: [
        { filename: "wordmark-light@2x.png", content: light.toString("base64"), content_type: "image/png", content_id: "wordmark-light@baklot" },
        { filename: "wordmark-dark@2x.png", content: dark.toString("base64"), content_type: "image/png", content_id: "wordmark-dark@baklot" },
      ],
    });
    const captured = resend.messages()[0];
    expect(captured?.text).toBe(mail.text);
    expect(captured?.html).toBe(mail.html);
    expect(captured?.inline).toHaveLength(2);
    expect(captured?.inline.map((image) => [image.contentId, image.filename, image.contentType])).toEqual([
      ["wordmark-light@baklot", "wordmark-light@2x.png", "image/png"],
      ["wordmark-dark@baklot", "wordmark-dark@2x.png", "image/png"],
    ]);
    expect(captured?.inline[0]?.content).toEqual(light);
    expect(captured?.inline[1]?.content).toEqual(dark);
    for (const image of captured?.inline ?? []) {
      expect(image.contentId.length).toBeLessThan(128);
      expect(captured?.html).toContain(`cid:${image.contentId}`);
    }
    expect(guard.served()).toBe(1);
    expect(guard.refused()).toBe(0);

    const refusing = createVendorFetchGuard([
      { host: "api.resend.com", fetch: async () => Response.json({ name: "validation_error", message: "bad" }, { status: 422 }) },
    ]);
    const refused = createResendSender({ apiKey: "re_test_key", fetch: refusing.fetch });
    const error: unknown = await refused.send({ from: MAIL_FROM, to: LISTED, ...mail }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ResendRefusal);
    if (!(error instanceof ResendRefusal)) throw new Error("expected a ResendRefusal");
    expect(error.resendName).toBe("validation_error");
    expect(error.status).toBe(422);
    expect(error.message).toContain("validation_error");
  });

  test("the Resend sender puts a message's idempotency key in the Idempotency-Key header, and no header when it names none", async () => {
    const resend = createCapturedResend();
    const sender = createResendSender({ apiKey: "re_test_key", fetch: createVendorFetchGuard([resend.mount]).fetch });
    const mail = signInMail("73016482");
    await sender.send({ from: MAIL_FROM, to: LISTED, ...mail, idempotencyKey: "production-1:v2:acct_reviewer" });
    await sender.send({ from: MAIL_FROM, to: LISTED, ...mail });
    expect(resend.requests().map((request) => request.headers["idempotency-key"])).toEqual(["production-1:v2:acct_reviewer", undefined]);
  });

  test("the Resend sender hands a message's abort signal to the request", async () => {
    const seen: (AbortSignal | null | undefined)[] = [];
    const sender = createResendSender({ apiKey: "re_test_key", fetch: async (_input, init) => { seen.push(init?.signal); return Response.json({ id: "sent-1" }); } });
    const controller = new AbortController();
    await sender.send({ from: MAIL_FROM, to: LISTED, ...signInMail("73016482"), signal: controller.signal });
    await sender.send({ from: MAIL_FROM, to: LISTED, ...signInMail("73016482") });
    expect(seen).toEqual([controller.signal, undefined]);
  });

  test("the captured Resend answers a key it has seen with the first result, and refuses the key on a different payload", async () => {
    const resend = createCapturedResend();
    const sender = createResendSender({ apiKey: "re_test_key", fetch: createVendorFetchGuard([resend.mount]).fetch });
    const mail = signInMail("73016482");
    const first = await sender.send({ from: MAIL_FROM, to: LISTED, ...mail, idempotencyKey: "k-1" });
    const replay = await sender.send({ from: MAIL_FROM, to: LISTED, ...mail, idempotencyKey: "k-1" });
    expect(replay.id).toBe(first.id);
    expect(resend.messages()).toHaveLength(1);
    const other: unknown = await sender.send({ from: MAIL_FROM, to: LISTED, ...signInMail("11112222"), idempotencyKey: "k-1" }).then(() => null, (error: unknown) => error);
    expect(other).toMatchObject({ resendName: "invalid_idempotent_request", status: 409 });
    expect(resend.messages()).toHaveLength(1);
    await sender.send({ from: MAIL_FROM, to: LISTED, ...mail, idempotencyKey: "k-2" });
    expect(resend.messages()).toHaveLength(2);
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

  test("the captured Resend rejects malformed HTML and inline attachments", async () => {
    const resend = createCapturedResend();
    const attachment = { filename: "wordmark.png", content: "AQID", content_type: "image/png", content_id: "wordmark@baklot" };
    const message = { from: MAIL_FROM, to: [LISTED], subject: "s", text: "t", html: "<p>Code</p>", attachments: [attachment] };
    const invalid = [
      { ...message, html: undefined },
      { ...message, attachments: undefined },
      { ...message, attachments: [{ ...attachment, content_id: undefined }] },
      { ...message, attachments: [{ ...attachment, content_id: "a".repeat(128) }] },
      { ...message, attachments: [{ ...attachment, filename: undefined }] },
      { ...message, attachments: [{ ...attachment, content_type: undefined }] },
      { ...message, attachments: [{ ...attachment, content: undefined }] },
      { ...message, attachments: [{ ...attachment, content: "not base64" }] },
      { ...message, attachments: [{ ...attachment, content: "Zh==" }] },
    ];
    const headers = { authorization: "Bearer re_test_key", "content-type": "application/json", "user-agent": STUDIO_USER_AGENT };
    for (const body of invalid) {
      const res = await resend.mount.fetch(RESEND_ENDPOINT, { method: "POST", headers, body: JSON.stringify(body) });
      expect(res.status).toBe(422);
      expect(await res.json()).toEqual({ name: "validation_error", message: "validation_error" });
    }
    expect(resend.messages()).toHaveLength(0);

    const longestId = "a".repeat(127);
    const valid = { ...message, attachments: [{ ...attachment, content_id: longestId }] };
    const accepted = await resend.mount.fetch(RESEND_ENDPOINT, { method: "POST", headers, body: JSON.stringify(valid) });
    expect(accepted.status).toBe(200);
    expect(resend.messages()[0]?.inline[0]).toEqual({
      contentId: longestId,
      filename: "wordmark.png",
      contentType: "image/png",
      content: Buffer.from([1, 2, 3]),
    });
  });

  test("a sign-in request delivers its recipient and generated code in both message parts", async () => {
    const h = await startHarness({ accounts: [LISTED] });
    open.push(h);
    expect((await requestCode(h, LISTED)).status).toBe(202);
    const code = latestCode(h);
    const message = h.resend.messages()[0];
    expect(message?.from).toBe(MAIL_FROM);
    expect(message?.to).toBe(LISTED);
    expect(message?.subject).toBe(SIGN_IN_SUBJECT);
    expect(message?.text).toBe(signInMail(code).text);
    expect(message?.html).toBe(signInMail(code).html);
    expect(message?.inline).toHaveLength(2);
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
