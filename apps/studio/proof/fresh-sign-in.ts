import type { Page } from "playwright";
import type { StudioLocalStack } from "../server/local-stack.ts";
import { MIN_SEND_INTERVAL_MS } from "../server/sign-in.ts";

/**
 * A lane's browser holds one sign-in for a long run, and the studio asks for a fresh sign-in (the last ten minutes) before it hands
 * out durable access: an invitation, an agent's connection. A step that needs one calls `ensureFreshSignIn(page)` first. It reads the
 * session; when that is not fresh it signs in again the way a person is sent to (`/signin?next=...&fresh=1`), with the code the local
 * mail capture holds, and returns with a fresh session. Without a registered stack (a proof that signs in by itself) it does nothing.
 */

interface Registered {
  readonly origin: string;
  readonly resend: StudioLocalStack["resend"];
}

let registered: Registered | undefined;
const lastCodeAt = new Map<string, number>();

/** The stack the lane runs against: its origin, and the capture that holds the codes the studio emails. */
export function useSignInMail(local: Pick<StudioLocalStack, "origin" | "resend">): void {
  registered = { origin: local.origin, resend: local.resend };
  lastCodeAt.clear();
}

/** Records that a code was requested for this address now, so the next request waits out the studio's own interval. */
export function noteCodeRequested(email: string): void {
  lastCodeAt.set(email.trim().toLowerCase(), Date.now());
}

/** Resolves once the studio will send this address another code (it spaces them MIN_SEND_INTERVAL_MS apart). */
export async function waitForCodeWindow(email: string): Promise<void> {
  const last = lastCodeAt.get(email.trim().toLowerCase());
  if (last === undefined) return;
  const wait = last + MIN_SEND_INTERVAL_MS + 1000 - Date.now();
  if (wait <= 0) return;
  const pause = Promise.withResolvers<void>();
  setTimeout(pause.resolve, wait);
  await pause.promise;
}

function fieldOf(body: unknown, name: string): unknown {
  return typeof body === "object" && body !== null ? Reflect.get(body, name) : undefined;
}

/** The latest code mailed to the address after `after` messages. */
async function codeFor(known: Registered, email: string, after: number): Promise<string> {
  for (let attempt = 0; attempt < 500; attempt++) {
    const message = known.resend.messages().slice(after).filter((item) => item.to === email && item.subject === "Your Baklot Studio sign-in code").at(-1);
    const code = message === undefined ? undefined : /\b(\d{8})\b/.exec(message.text)?.[1];
    if (code !== undefined) return code;
    const pause = Promise.withResolvers<void>();
    setTimeout(pause.resolve, 10);
    await pause.promise;
  }
  throw new Error(`no sign-in code was mailed to ${email}`);
}

/** Signs a page in by code through the sign-in page at `path`, and returns when the page has left the sign-in page. */
export async function signInByCode(page: Page, origin: string, path: string, email: string, mail: Pick<StudioLocalStack, "resend">): Promise<void> {
  await waitForCodeWindow(email);
  await page.goto(`${origin}${path}`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="signin"][data-ready="true"]');
  const before = mail.resend.messages().length;
  await page.fill("#email", email);
  await page.click('form[data-action="send-code"] button[type="submit"]');
  noteCodeRequested(email);
  await page.waitForSelector('form[data-action="sign-in"]:not([hidden])');
  const code = await codeFor({ origin, resend: mail.resend }, email, before);
  await page.fill("#code", code);
  await page.click('form[data-action="sign-in"] button[type="submit"]');
  await page.waitForURL((url) => url.origin === origin && !url.pathname.startsWith("/signin"), { timeout: 20_000 });
}

export async function ensureFreshSignIn(page: Page): Promise<void> {
  const known = registered;
  if (known === undefined) return;
  const reply = await page.context().request.get(`${known.origin}/auth/session`);
  if (!reply.ok()) return;
  const body: unknown = await reply.json();
  if (fieldOf(body, "fresh") === true) return;
  const email = fieldOf(body, "email");
  if (typeof email !== "string") throw new Error("the session names no address to sign in again with");
  await signInByCode(page, known.origin, `/signin?next=${encodeURIComponent("/studio")}&fresh=1`, email, known);
}
