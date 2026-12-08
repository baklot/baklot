import { generateKeyPairSync } from "node:crypto";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StateDatabase, StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { createStudioServer } from "../server/app.ts";
import { readStudioConfig } from "../server/config.ts";
import { createVendorFetchGuard, type StudioClock, type StudioServerDeps, type VendorFetchMount } from "../server/deps.ts";
import { createCapturedResend, type CapturedResend, type MailMessage } from "../server/mail.ts";
import { authRoutes } from "../server/routes/auth.ts";
import { configureSignInDispatch, drainSignInOutbox, SIGN_IN_DISPATCH_PATH } from "../server/sign-in-outbox.ts";
import { closeServer, listenLoopback, loopbackRequest, testDeps, type LoopbackResponse } from "./support.ts";

export const ORIGIN = "http://localhost:4317";
export const HTTPS_ORIGIN = "https://baklot-studio-1234.us-central1.run.app";
export const LISTED = "reader@example.com";
export const OTHER_LISTED = "editor@example.com";
export const STRANGER = "stranger@example.com";
export const PROOF = "proof@baklot.ai";
/** A real Ed25519 public key: the proof environment is built at startup and an unusable key refuses to start. */
const PROOF_PUBLIC_KEY_PEM = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }) as string;
export const MAIL_FROM = "Baklot Studio <sign-in@baklot.ai>";
export const MAIL_KEY = "re_test_key_not_real";
const CLIENT = "203.0.113.10";

export class ManualClock implements StudioClock {
  private time: number;

  constructor(start: number = Date.parse("2026-11-12T12:00:00Z")) {
    this.time = start;
  }

  now(): number {
    return this.time;
  }

  advance(ms: number): void {
    this.time += ms;
  }
}

export interface WriteRecord {
  readonly transaction: number;
  readonly path: string;
  readonly value: unknown;
}

export interface RecordingDb {
  readonly db: StateDatabase;
  /** Writes of committed transactions, in order. */
  writes(): readonly WriteRecord[];
  /** Transactions started. A refused request must leave this unchanged. */
  transactions(): number;
}

/** Wraps a store so a test can see every write and every transaction, the way the record audit reads them. */
export function recordingDb(inner: StateDatabase): RecordingDb {
  const committed: WriteRecord[] = [];
  let started = 0;
  const db: StateDatabase = {
    transaction: <T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> => {
      const id = ++started;
      const pending: WriteRecord[] = [];
      return inner
        .transaction<T>((tx) =>
          body({
            get: <V>(path: string) => tx.get<V>(path),
            create: <V>(path: string, value: V) => {
              pending.push({ transaction: id, path, value });
              tx.create<V>(path, value);
            },
            set: <V>(path: string, value: V) => {
              pending.push({ transaction: id, path, value });
              tx.set<V>(path, value);
            },
            delete: (path: string) => {
              pending.push({ transaction: id, path, value: null });
              tx.delete(path);
            },
          }),
        )
        .then((result) => {
          committed.push(...pending);
          return result;
        });
    },
    get: <T>(path: string) => inner.get<T>(path),
    listActions: (accountKey, productionId) => inner.listActions(accountKey, productionId),
  };
  return { db, writes: () => [...committed], transactions: () => started };
}

/** Top-level fields of a stored value, read without asserting its shape. */
export function fieldsOf(value: unknown): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null) return {};
  return Object.fromEntries(Object.entries(value));
}

/**
 * A store whose transactions call `afterRead(path)` after each read inside a transaction body: a test moves the clock in the middle of
 * one attempt (no retry involved), or makes one read fail, by what the hook does. Put it under `startHarness({ db })`.
 */
export class ReadHookDb implements StateDatabase {
  afterRead: ((path: string) => void) | null = null;
  constructor(readonly inner: StateDatabase = new MemoryStateDatabase()) {}
  async get<T>(path: string): Promise<T | null> {
    const read = await this.inner.get<T>(path);
    this.afterRead?.(path);
    return read;
  }
  listActions(accountKey: string, productionId?: string) { return this.inner.listActions(accountKey, productionId); }
  transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
    return this.inner.transaction((tx) => body(new Proxy(tx, {
      get: (target, property) => {
        const value: unknown = Reflect.get(target, property, target);
        if (property !== "get" || typeof value !== "function") return typeof value === "function" ? value.bind(target) : value;
        return async (path: string) => {
          const read: unknown = await value.call(target, path);
          this.afterRead?.(path);
          return read;
        };
      },
    })));
  }
}

export interface HarnessOptions {
  readonly origin?: string;
  readonly databaseUid?: string;
  readonly accounts?: readonly string[];
  readonly trustedProxies?: readonly string[];
  /** False turns mail off (neither STUDIO_MAIL_FROM nor its key). */
  readonly mail?: boolean;
  readonly proofAccount?: string;
  /** The status and Resend error name the in-process Resend answers with, in place of accepting the message. */
  readonly resendRefusal?: string;
  /** The Resend mount never answers, so a request that waited on the mail would never return (SR1-SERVER-006). */
  readonly resendStall?: boolean;
  readonly start?: number;
  readonly db?: StateDatabase;
}

export interface HarnessRequest {
  readonly method: string;
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly json?: unknown;
}

export interface SignInHarness {
  readonly origin: string;
  readonly port: number;
  readonly deps: StudioServerDeps;
  readonly clock: ManualClock;
  readonly store: RecordingDb;
  readonly resend: CapturedResend;
  request(input: HarnessRequest): Promise<LoopbackResponse>;
  close(): Promise<void>;
}

export async function startHarness(options: HarnessOptions = {}): Promise<SignInHarness> {
  const origin = options.origin ?? ORIGIN;
  const clock = new ManualClock(options.start);
  const resend = createCapturedResend();
  const refusing: VendorFetchMount | null =
    options.resendRefusal === undefined
      ? null
      : { host: "api.resend.com", fetch: async () => Response.json({ name: options.resendRefusal, message: "refused" }, { status: 422 }) };
  const stalled: VendorFetchMount | null = options.resendStall === true ? { host: "api.resend.com", fetch: () => Promise.withResolvers<Response>().promise } : null;
  const guard = createVendorFetchGuard([stalled ?? refusing ?? resend.mount]);
  const store = recordingDb(options.db ?? new MemoryStateDatabase());
  const config = readStudioConfig({
    STUDIO_PUBLIC_ORIGIN: origin,
    STUDIO_ACCOUNTS: (options.accounts ?? [LISTED]).join(","),
    STUDIO_TRUSTED_PROXIES: (options.trustedProxies ?? []).join(","),
  });
  const deps = testDeps({
    config,
    db: store.db,
    ...(options.databaseUid === undefined ? {} : { databaseUid: options.databaseUid, sweeperEmail: "scheduler@example.test" }),
    clock,
    vendorFetch: guard.fetch,
    ...(options.mail === false ? {} : { mail: { from: MAIL_FROM, apiKey: MAIL_KEY } }),
    ...(options.proofAccount === undefined
      ? {}
      : { proof: { accountEmail: options.proofAccount, operatorPublicKeyPem: PROOF_PUBLIC_KEY_PEM } }),
  });
  const server = createStudioServer(deps, [authRoutes]);
  const port = await listenLoopback(server);
  return {
    origin,
    port,
    deps,
    clock,
    store,
    resend,
    request: (input) => {
      const headers: Record<string, string> = { ...input.headers };
      let body: Uint8Array | undefined;
      if (input.json !== undefined) {
        body = Buffer.from(JSON.stringify(input.json));
        headers["content-type"] = "application/json";
        headers["content-length"] = String(body.length);
      }
      return body === undefined
        ? loopbackRequest(port, { method: input.method, path: input.path, headers })
        : loopbackRequest(port, { method: input.method, path: input.path, headers, body });
    },
    close: () => closeServer(server),
  };
}

/** Headers of a browser request from the public origin, from one client address. */
export function browser(h: SignInHarness, extra: Readonly<Record<string, string>> = {}, client: string = CLIENT): Record<string, string> {
  return { origin: h.origin, "x-forwarded-for": client, ...extra };
}

export function requestCode(h: SignInHarness, email: string, client?: string): Promise<LoopbackResponse> {
  return h.request({ method: "POST", path: "/auth/code", headers: browser(h, {}, client), json: { email } });
}


export async function enableSignInDispatch(h: SignInHarness): Promise<void> {
  const uid = h.deps.databaseUid;
  if (uid === undefined) throw new Error("test requires database UID");
  const current = await h.deps.db.get<{ readonly generation: number }>(SIGN_IN_DISPATCH_PATH);
  await configureSignInDispatch(h.deps.db, { databaseUid: uid, accepting: true, maxIdleMs: 120_000, expectedGeneration: current?.generation ?? null });
  await drainSignInOutbox(h.deps);
}
export function verifyCode(h: SignInHarness, email: string, code: string, client?: string): Promise<LoopbackResponse> {
  return h.request({ method: "POST", path: "/auth/verify", headers: browser(h, {}, client), json: { email, code } });
}

/** The code in the newest message the Resend fake accepted. The only place a test reads a code from. */
export function latestCode(h: SignInHarness): string {
  const message = h.resend.messages().at(-1);
  const match = message === undefined ? null : /\b([0-9]{8})\b/.exec(message.text);
  const code = match?.[1];
  if (code === undefined) throw new Error("no sign-in code was delivered");
  return code;
}

export function messagesTo(h: SignInHarness, email: string): readonly MailMessage[] {
  return h.resend.messages().filter((message) => message.to === email);
}

/** The Set-Cookie line that sets the session cookie, or undefined. */
export function sessionSetCookie(res: LoopbackResponse): string | undefined {
  const raw: unknown = res.headers["set-cookie"];
  const lines: readonly unknown[] = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  return lines.find((line): line is string => typeof line === "string" && line.includes("baklot-studio="));
}

/** The session token value carried by a Set-Cookie line. */
export function tokenOf(setCookie: string): string {
  const value = setCookie.slice(setCookie.indexOf("=") + 1).split(";")[0];
  if (value === undefined || value === "") throw new Error("no cookie value");
  return value;
}

export function jsonOf(res: LoopbackResponse): unknown {
  return JSON.parse(res.body);
}
