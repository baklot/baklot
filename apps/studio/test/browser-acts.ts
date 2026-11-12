import { createHash } from "node:crypto";
import type { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import type { StudioClock } from "../server/deps.ts";
import { beginPasskeyEnrollment, completePasskeyEnrollment, type PasskeyRelyingParty, type PasskeySession } from "../server/passkeys.ts";
import type { PasskeyBrowserSession } from "../server/routes/passkeys.ts";
import { loopbackRequest, type LoopbackResponse } from "./support.ts";
import type { SoftwareAuthenticator } from "./software-authenticator.ts";

export const ACCOUNT = "acct_ABCDEFGHIJKLMNOPQRSTUVWXYZ";
export const OTHER_ACCOUNT = "acct_ZYXWVUTSRQPONMLKJIHGFEDCBA";
export const CSRF_TOKEN = "csrf-token-for-the-browser-act-test";
const FRESH_FOR_MS = 15 * 60_000;

export interface ManualClock extends StudioClock {
 set(at: number): void;
}

export function manualClock(start: number): ManualClock {
 let at = start;
 return {
  now: () => at,
  set: (value: number) => {
   at = value;
  },
 };
}

export function browserSession(accountId: string, now: number, csrfToken: string = CSRF_TOKEN): PasskeyBrowserSession {
 return { accountId, freshUntil: now + FRESH_FOR_MS, operatorIssued: false, csrfToken };
}

/** Enrolls an authenticator for one account through the engine, without HTTP (L71). */
export async function enroll(db: StateDatabase, rp: PasskeyRelyingParty, authenticator: SoftwareAuthenticator, accountId: string, clock: StudioClock): Promise<void> {
 const session: PasskeySession = { accountId, freshUntil: clock.now() + FRESH_FOR_MS, operatorIssued: false };
 const begun = await beginPasskeyEnrollment(db, rp, session, clock);
 const response = authenticator.register({ challenge: begun.options.challenge, rpId: rp.id, origin: rp.origin });
 await completePasskeyEnrollment(db, rp, session, { challengeId: begun.challengeId, response }, clock);
}

/** A response as the server receives it: the JSON a browser posts. */
export function wire(value: unknown): unknown {
 return JSON.parse(JSON.stringify(value));
}

export interface BrowserClient {
 readonly port: number;
 readonly origin: string;
 /** The session the next request is made under. A test may swap it to model another person's session. */
 session(): PasskeyBrowserSession;
}

export interface Reply<T> {
 readonly status: number;
 readonly body: T;
 readonly raw: string;
}

function headersFor(client: BrowserClient, extra: Record<string, string>): Record<string, string> {
 return { origin: client.origin, "x-csrf-token": client.session().csrfToken, "content-type": "application/json", ...extra };
}

export async function post<T>(client: BrowserClient, path: string, body: unknown, extra: Record<string, string> = {}): Promise<Reply<T>> {
 const res: LoopbackResponse = await loopbackRequest(client.port, { method: "POST", path, headers: headersFor(client, extra), body: Buffer.from(JSON.stringify(body)) });
 return { status: res.status, body: JSON.parse(res.body) as T, raw: res.body };
}

export async function get<T>(client: BrowserClient, path: string, extra: Record<string, string> = {}): Promise<Reply<T>> {
 const res = await loopbackRequest(client.port, { method: "GET", path, headers: headersFor(client, extra) });
 return { status: res.status, body: JSON.parse(res.body) as T, raw: res.body };
}

export function sha256Hex(value: string): string {
 return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Every document path and its value in the one store: the proof that a plaintext reached no stored record. */
export function storedText(db: MemoryStateDatabase): string {
 const documents: unknown = Reflect.get(db, "documents");
 if (!(documents instanceof Map)) throw new Error("the memory store has no document map");
 return JSON.stringify([...documents.entries()]);
}

/** The paths of the one store that start with a prefix. */
export function pathsWithPrefix(db: MemoryStateDatabase, prefix: string): string[] {
 const documents: unknown = Reflect.get(db, "documents");
 if (!(documents instanceof Map)) throw new Error("the memory store has no document map");
 return [...documents.keys()].filter((path) => typeof path === "string" && path.startsWith(prefix));
}

/** Captures what the process writes to its console while a test runs, so a test can prove a secret never reached a log. */
export function captureConsole(): { text(): string; restore(): void } {
 const lines: string[] = [];
 const methods = ["log", "info", "warn", "error", "debug"] as const;
 const originals = methods.map((method) => console[method]);
 methods.forEach((method) => {
  console[method] = (...args: unknown[]) => {
   lines.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
  };
 });
 return {
  text: () => lines.join("\n"),
  restore: () => {
   methods.forEach((method, index) => {
    console[method] = originals[index] as (typeof console)[typeof method];
   });
  },
 };
}
