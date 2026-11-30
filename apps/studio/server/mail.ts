import type { VendorFetch, VendorFetchMount } from "./deps.ts";

/** One inline image, referenced by its content ID in the HTML message. */
export interface MailInlineImage {
  readonly contentId: string;
  readonly filename: string;
  readonly contentType: "image/png";
  readonly content: Uint8Array;
}

/** One message as the sign-in path builds it. */
export interface MailMessage {
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
  readonly inline: readonly MailInlineImage[];
  /**
   * Resend's `Idempotency-Key`: a second request with the same key within 24 hours gets the first one's answer and sends nothing.
   * Up to 256 characters. A guard against a duplicate only; whoever sends decides alone whether a message is owed.
   */
  readonly idempotencyKey?: string;
  /** Ends the request: a send that runs past it throws, and whether Resend accepted the mail is then unknown. */
  readonly signal?: AbortSignal;
}

export interface EmailSender {
  send(message: MailMessage): Promise<{ readonly id: string }>;
}

export const RESEND_ENDPOINT = "https://api.resend.com/emails";
/** Resend refuses a request without a User-Agent (recorded in the wire-mail-provider skill). */
export const STUDIO_USER_AGENT = "backlot-studio/1.0";

const RESEND_NAME = /^[a-z_]{1,64}$/;

/** Resend refused the send. It carries Resend's error name and the HTTP status, never the address or the body. */
export class ResendRefusal extends Error {
  readonly resendName: string;
  readonly status: number;

  constructor(status: number, resendName: string) {
    super(`Resend refused the send: ${resendName} (HTTP ${status})`);
    this.name = "ResendRefusal";
    this.status = status;
    this.resendName = resendName;
  }
}

export interface ResendSenderOptions {
  readonly apiKey: string;
  /** The fetch the request goes through: the platform fetch deployed, the guarded fetch locally (L74). */
  readonly fetch: VendorFetch;
}

/** The Resend-shaped sender (L72). Tests and the local leg reach it through a fetch fake; the suite never calls Resend live. */
export function createResendSender(options: ResendSenderOptions): EmailSender {
  return {
    async send(message) {
      const res = await options.fetch(RESEND_ENDPOINT, {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.apiKey}`,
          "content-type": "application/json",
          "user-agent": STUDIO_USER_AGENT,
          ...(message.idempotencyKey === undefined ? {} : { "idempotency-key": message.idempotencyKey }),
        },
        ...(message.signal === undefined ? {} : { signal: message.signal }),
        body: JSON.stringify({
          from: message.from,
          to: [message.to],
          subject: message.subject,
          text: message.text,
          html: message.html,
          attachments: message.inline.map((image) => ({
            filename: image.filename,
            content: Buffer.from(image.content).toString("base64"),
            content_type: image.contentType,
            content_id: image.contentId,
          })),
        }),
      });
      if (!res.ok) throw new ResendRefusal(res.status, await resendErrorName(res));
      const body: unknown = await res.json();
      const id = typeof body === "object" && body !== null && "id" in body ? body.id : undefined;
      if (typeof id !== "string") throw new ResendRefusal(res.status, "unexpected_response");
      return { id };
    },
  };
}

async function resendErrorName(res: Response): Promise<string> {
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return "unknown";
  }
  const name = typeof body === "object" && body !== null && "name" in body ? body.name : undefined;
  return typeof name === "string" && RESEND_NAME.test(name) ? name : "unknown";
}

export interface CapturedResendRequest {
  readonly method: string;
  readonly url: string;
  /** Header names in lowercase. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

export interface CapturedResend {
  /** Mount on the guard as api.resend.com. The local leg sends through it, so nothing leaves the process (L74). */
  readonly mount: VendorFetchMount;
  requests(): readonly CapturedResendRequest[];
  /** The messages Resend accepted, oldest first. */
  messages(): readonly MailMessage[];
}

/**
 * An in-process Resend that keeps each accepted message for the local path command. It refuses what Resend refuses:
 * a request without a Bearer key or without a User-Agent.
 */
export function createCapturedResend(): CapturedResend {
  const requests: CapturedResendRequest[] = [];
  const accepted: MailMessage[] = [];
  // Resend's idempotency (docs captured in docs/plans/studio-application/research/vendors/resend-idempotency.md): a key seen before
  // answers with the first request's result when the payload is the same, and 409 invalid_idempotent_request when it is not.
  // The 24-hour lifetime is not modelled: a test that needs a key to have expired uses a new key.
  const keyed = new Map<string, { readonly payload: string; readonly id: string }>();
  const fetch: VendorFetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    const text = typeof init?.body === "string" ? init.body : "";
    const body: unknown = text === "" ? null : JSON.parse(text);
    requests.push({ method: init?.method ?? "GET", url, headers, body });
    if (!headers["authorization"]?.startsWith("Bearer ")) return resendRefusal(401, "missing_api_key");
    if (headers["user-agent"] === undefined) return resendRefusal(403, "missing_user_agent");
    const message = mailOf(body);
    if (message === null) return resendRefusal(422, "validation_error");
    const key = headers["idempotency-key"];
    if (key !== undefined) {
      if (key.length < 1 || key.length > 256) return resendRefusal(400, "invalid_idempotency_key");
      const seen = keyed.get(key);
      if (seen !== undefined) return seen.payload === text ? Response.json({ id: seen.id }) : resendRefusal(409, "invalid_idempotent_request");
    }
    accepted.push(message);
    const id = `captured-${accepted.length}`;
    if (key !== undefined) keyed.set(key, { payload: text, id });
    return Response.json({ id });
  };
  return {
    mount: { host: "api.resend.com", fetch },
    requests: () => requests.map((request) => ({ ...request, headers: { ...request.headers } })),
    messages: () => accepted.map((message) => ({ ...message })),
  };
}

function resendRefusal(status: number, name: string): Response {
  return Response.json({ name, message: name }, { status });
}

function mailOf(body: unknown): MailMessage | null {
  if (typeof body !== "object" || body === null) return null;
  const from: unknown = Reflect.get(body, "from");
  const to: unknown = Reflect.get(body, "to");
  const subject: unknown = Reflect.get(body, "subject");
  const text: unknown = Reflect.get(body, "text");
  const html: unknown = Reflect.get(body, "html");
  const attachments: unknown = Reflect.get(body, "attachments");
  const recipient: unknown = Array.isArray(to) ? to[0] : undefined;
  if (
    typeof from !== "string" || typeof recipient !== "string" || typeof subject !== "string" ||
    typeof text !== "string" || typeof html !== "string" || !Array.isArray(attachments)
  ) return null;

  const inline: MailInlineImage[] = [];
  for (const attachment of attachments) {
    if (typeof attachment !== "object" || attachment === null) return null;
    const contentId: unknown = Reflect.get(attachment, "content_id");
    const filename: unknown = Reflect.get(attachment, "filename");
    const contentType: unknown = Reflect.get(attachment, "content_type");
    const encoded: unknown = Reflect.get(attachment, "content");
    if (
      typeof contentId !== "string" || contentId.length === 0 || contentId.length >= 128 ||
      typeof filename !== "string" || filename.length === 0 || contentType !== "image/png" ||
      typeof encoded !== "string" || encoded.length === 0 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)
    ) return null;
    const content = Buffer.from(encoded, "base64");
    if (content.toString("base64") !== encoded) return null;
    inline.push({ contentId, filename, contentType, content });
  }
  return { from, to: recipient, subject, text, html, inline };
}
