import { createHmac, randomBytes } from "node:crypto";
import { validAuthDatabaseUid } from "./auth-database-uid.ts";
import type { StudioServerDeps } from "./deps.ts";
import { digestOf } from "./identity.ts";
import { createResendSender } from "./mail.ts";
import { CLIENT_WINDOW_MS, CODE_TTL_MS, HOUR_MS, MAX_ATTEMPTS, MAX_SENDS_PER_ADDRESS_PER_HOUR, MAX_SENDS_PER_CLIENT, MIN_SEND_INTERVAL_MS, codeAdmissionFrom, codeHash, codePath, sameCodeAdmission, type CodeRequestOutcome, type StudioEmailCodeRecord } from "./sign-in.ts";
import { registrationKeyOf } from "./oauth.ts";
import { signInMail } from "./sign-in-mail.ts";

export const SIGN_IN_DISPATCH_PATH = "studioAdmission/signInDispatch";
export const SIGN_IN_OUTBOX_PATH = "studioSignInOutbox/current";
export const SIGN_IN_SWEEP_HEALTH_PATH = "studioAdmission/signInSweepHealth";
const MAX_PENDING = 128;
const MAX_SWEEP_ITEMS = 8;
const SEND_TIMEOUT_MS = 5_000;
const LEASE_MS = 60_000;
const TASK_ID = /^[0-9a-f]{32}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface SignInTask {
  readonly id: string;
  readonly email: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly databaseUid: string;
  readonly lease: { readonly id: string; readonly until: number } | null;
  readonly issued: boolean;
  readonly codeExpiresAt: number | null;
}

interface SignInOutbox {
  readonly format: "studio-sign-in-outbox-v1";
  readonly tasks: readonly SignInTask[];
}

function taskOf(value: unknown): SignInTask | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const task = value as Record<string, unknown>;
  if (Object.keys(task).length !== 8 || typeof task.id !== "string" || !TASK_ID.test(task.id)
    || typeof task.email !== "string" || task.email.length > 254 || task.email !== task.email.trim().toLowerCase() || !EMAIL.test(task.email)
    || !Number.isSafeInteger(task.createdAt) || (task.createdAt as number) < 0 || !Number.isSafeInteger(task.expiresAt)
    || (task.expiresAt as number) <= (task.createdAt as number) || !validAuthDatabaseUid(task.databaseUid) || typeof task.issued !== "boolean"
    || (task.issued ? !Number.isSafeInteger(task.codeExpiresAt) || (task.codeExpiresAt as number) <= (task.createdAt as number) : task.codeExpiresAt !== null)) return null;
  if (task.lease !== null) {
    if (typeof task.lease !== "object" || Array.isArray(task.lease)) return null;
    const lease = task.lease as Record<string, unknown>;
    if (Object.keys(lease).length !== 2 || typeof lease.id !== "string" || !TASK_ID.test(lease.id) || !Number.isSafeInteger(lease.until)) return null;
  }
  return task as unknown as SignInTask;
}

function outboxOf(raw: unknown): SignInOutbox {
  if (raw === null) return { format: "studio-sign-in-outbox-v1", tasks: [] };
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid sign-in outbox");
  const record = raw as Record<string, unknown>;
  if (Object.keys(record).length !== 2 || record.format !== "studio-sign-in-outbox-v1" || !Array.isArray(record.tasks) || record.tasks.length > MAX_PENDING) {
    throw new Error("invalid sign-in outbox");
  }
  const tasks = record.tasks.map(taskOf);
  if (tasks.some((task) => task === null) || new Set(tasks.map((task) => task!.id)).size !== tasks.length) throw new Error("invalid sign-in outbox");
  return { format: "studio-sign-in-outbox-v1", tasks: tasks as SignInTask[] };
}

function maxIdleMs(raw: unknown, databaseUid: string): number | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length !== 4
    || Reflect.get(raw, "format") !== "studio-sign-in-dispatch-v1" || Reflect.get(raw, "databaseUid") !== databaseUid
    || Reflect.get(raw, "accepting") !== true) return null;
  const value: unknown = Reflect.get(raw, "maxIdleMs");
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= CODE_TTL_MS ? value : null;
}

function accepting(raw: unknown, databaseUid: string): boolean {
  return maxIdleMs(raw, databaseUid) !== null;
}

function sweepHealthy(raw: unknown, databaseUid: string, now: number, idle: number): boolean {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length !== 3
    || Reflect.get(raw, "format") !== "studio-sign-in-sweep-v1" || Reflect.get(raw, "databaseUid") !== databaseUid) return false;
  const at: unknown = Reflect.get(raw, "at");
  return typeof at === "number" && Number.isSafeInteger(at) && at >= 0 && at <= now && now - at <= idle;
}

function limitStamps(raw: unknown, uid: string, now: number, windowMs: number, maximum: number): number[] {
  if (raw === null) return [];
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid sign-in rate state");
  const record = raw as Record<string, unknown>;
  if (Object.keys(record).length !== 3 || record.format !== "studio-sign-in-rate-v1" || !validAuthDatabaseUid(record.databaseUid)
    || !Array.isArray(record.stamps) || record.stamps.length > maximum
    || !record.stamps.every((stamp: unknown) => typeof stamp === "number" && Number.isSafeInteger(stamp) && stamp >= 0
      && stamp <= Number.MAX_SAFE_INTEGER - windowMs)) throw new Error("invalid sign-in rate state");
  return record.databaseUid === uid ? (record.stamps as number[]).filter((stamp) => now < stamp + windowMs) : [];
}

/** Enqueue and take per-client/address budgets together without inspecting identity or admission. */
export async function enqueueSignIn(deps: StudioServerDeps, email: string, client: string, now: number): Promise<CodeRequestOutcome> {
  const databaseUid = deps.databaseUid;
  if (!validAuthDatabaseUid(databaseUid) || deps.sweeperEmail === undefined || deps.mail === undefined) return { kind: "unavailable" };
  if (email.length > 254 || !EMAIL.test(email) || email !== email.trim().toLowerCase()) return { kind: "invalid_email" };
  if (!Number.isSafeInteger(now) || now < 0 || now > Number.MAX_SAFE_INTEGER - HOUR_MS) throw new Error("invalid sign-in outbox clock");
  const task: SignInTask = { id: randomBytes(16).toString("hex"), email, createdAt: now, expiresAt: now + CODE_TTL_MS, databaseUid, lease: null, issued: false, codeExpiresAt: null };
  const clientPath = `studioSignInClientLimits/${digestOf(registrationKeyOf(client))}`;
  const addressPath = `studioSignInAddressLimits/${digestOf(email)}`;
  return deps.db.transaction(async (tx): Promise<CodeRequestOutcome> => {
    const [control, health, raw, clientRaw, addressRaw] = await Promise.all([
      tx.get<unknown>(SIGN_IN_DISPATCH_PATH), tx.get<unknown>(SIGN_IN_SWEEP_HEALTH_PATH), tx.get<unknown>(SIGN_IN_OUTBOX_PATH),
      tx.get<unknown>(clientPath), tx.get<unknown>(addressPath),
    ]);
    const idle = maxIdleMs(control, databaseUid);
    if (idle === null || !sweepHealthy(health, databaseUid, now, idle)) return { kind: "unavailable" };
    const outbox = outboxOf(raw);
    const tasks = outbox.tasks.filter((entry) => (entry.codeExpiresAt ?? entry.expiresAt) > now && entry.databaseUid === databaseUid);
    if (tasks.length >= MAX_PENDING) return { kind: "unavailable" };
    const clients = limitStamps(clientRaw, databaseUid, now, CLIENT_WINDOW_MS, MAX_SENDS_PER_CLIENT);
    const addresses = limitStamps(addressRaw, databaseUid, now, HOUR_MS, MAX_SENDS_PER_ADDRESS_PER_HOUR);
    if (clients.length >= MAX_SENDS_PER_CLIENT) return { kind: "rate_limited", retryAfterSeconds: Math.max(1, Math.ceil((Math.min(...clients) + CLIENT_WINDOW_MS - now) / 1000)) };
    const last = addresses.length === 0 ? undefined : Math.max(...addresses);
    if (last !== undefined && now < last + MIN_SEND_INTERVAL_MS) return { kind: "rate_limited", retryAfterSeconds: Math.max(1, Math.ceil((last + MIN_SEND_INTERVAL_MS - now) / 1000)) };
    if (addresses.length >= MAX_SENDS_PER_ADDRESS_PER_HOUR) return { kind: "rate_limited", retryAfterSeconds: Math.max(1, Math.ceil((Math.min(...addresses) + HOUR_MS - now) / 1000)) };
    tx.set<SignInOutbox>(SIGN_IN_OUTBOX_PATH, { format: outbox.format, tasks: [...tasks, task] });
    tx.set(clientPath, { format: "studio-sign-in-rate-v1", databaseUid, stamps: [...clients, now] });
    tx.set(addressPath, { format: "studio-sign-in-rate-v1", databaseUid, stamps: [...addresses, now] });
    return { kind: "sent" };
  });
}

/** Derive a stable, unbiased eight-digit code without storing it in the outbox. */
function taskCode(master: Uint8Array, task: SignInTask): string {
  const width = 90_000_000;
  const ceiling = Math.floor(0x1_0000_0000 / width) * width;
  for (let counter = 0; counter < 32; counter++) {
    const bytes = createHmac("sha256", master).update("studio-sign-in-outbox-v1\0").update(task.databaseUid).update("\0").update(task.id).update(`:${counter}`).digest();
    for (let index = 0; index < bytes.length; index += 4) {
      const value = bytes.readUInt32BE(index);
      if (value < ceiling) return String(10_000_000 + value % width);
    }
  }
  throw new Error("could not derive sign-in code");
}


async function claim(deps: StudioServerDeps): Promise<{ readonly task: SignInTask; readonly code: string } | null> {
  const uid = deps.databaseUid;
  if (!validAuthDatabaseUid(uid)) return null;
  return deps.db.transaction(async (tx) => {
    const now = deps.clock.now();
    if (!Number.isSafeInteger(now) || now < 0 || now > Number.MAX_SAFE_INTEGER - HOUR_MS) throw new Error("invalid sign-in outbox clock");
    const [control, raw] = await Promise.all([tx.get<unknown>(SIGN_IN_DISPATCH_PATH), tx.get<unknown>(SIGN_IN_OUTBOX_PATH)]);
    if (!accepting(control, uid)) return null;
    const outbox = outboxOf(raw);
    const tasks = outbox.tasks.filter((task) => task.databaseUid === uid && (task.codeExpiresAt ?? task.expiresAt) > now);
    const task = tasks.find((item) => item.lease === null || item.lease.until <= now);
    if (task === undefined) {
      if (tasks.length !== outbox.tasks.length) tx.set<SignInOutbox>(SIGN_IN_OUTBOX_PATH, { format: outbox.format, tasks });
      return null;
    }
    const admission = deps.mail === undefined ? null : await codeAdmissionFrom(deps, tx, task.email);
    const code = taskCode(deps.vaultMaster, task);
    const previous = await tx.get<StudioEmailCodeRecord>(codePath(task.email));
    const hash = codeHash(task.id, task.email, code);
    const commitNow = deps.clock.now();
    if (!Number.isSafeInteger(commitNow) || commitNow < 0 || commitNow > Number.MAX_SAFE_INTEGER - HOUR_MS) throw new Error("invalid sign-in outbox clock");
    const retryable = !task.issued || (previous !== null && previous.salt === task.id && previous.hash === hash
      && previous.databaseUid === uid && previous.consumedAt === undefined && previous.attempts < MAX_ATTEMPTS
      && previous.expiresAt === task.codeExpiresAt && sameCodeAdmission(previous.admission, admission));
    if (admission === null || !retryable || (task.codeExpiresAt ?? task.expiresAt) <= commitNow) {
      tx.set<SignInOutbox>(SIGN_IN_OUTBOX_PATH, { format: outbox.format, tasks: tasks.filter((item) => item.id !== task.id) });
      return { task, code: "" };
    }
    const codeExpiresAt = task.codeExpiresAt ?? commitNow + CODE_TTL_MS;
    const claimed: SignInTask = { ...task, issued: true, codeExpiresAt, lease: { id: randomBytes(16).toString("hex"), until: commitNow + LEASE_MS } };
    if (!task.issued) tx.set<StudioEmailCodeRecord>(codePath(task.email), { salt: task.id, hash, expiresAt: codeExpiresAt, attempts: 0, databaseUid: uid, admission });
    tx.set<SignInOutbox>(SIGN_IN_OUTBOX_PATH, { format: outbox.format, tasks: tasks.map((item) => item.id === task.id ? claimed : item) });
    return { task: claimed, code };
  });
}

async function confirm(deps: StudioServerDeps, task: SignInTask, code: string): Promise<boolean> {
  const uid = deps.databaseUid;
  if (!validAuthDatabaseUid(uid) || task.lease === null) return false;
  return deps.db.transaction(async (tx) => {
    const [control, raw, record] = await Promise.all([
      tx.get<unknown>(SIGN_IN_DISPATCH_PATH), tx.get<unknown>(SIGN_IN_OUTBOX_PATH), tx.get<StudioEmailCodeRecord>(codePath(task.email)),
    ]);
    if (!accepting(control, uid)) return false;
    const outbox = outboxOf(raw);
    const current = outbox.tasks.find((item) => item.id === task.id);
    if (current === undefined || current.lease?.id !== task.lease!.id || record === null
      || record.salt !== task.id || record.hash !== codeHash(task.id, task.email, code)
      || record.databaseUid !== uid || record.consumedAt !== undefined || record.attempts >= MAX_ATTEMPTS
      || current.codeExpiresAt !== record.expiresAt) return false;
    const admission = await codeAdmissionFrom(deps, tx, task.email);
    const now = deps.clock.now();
    return now < record.expiresAt && now < current.lease.until && sameCodeAdmission(record.admission, admission);
  });
}

async function finish(deps: StudioServerDeps, task: SignInTask): Promise<void> {
  await deps.db.transaction(async (tx) => {
    const outbox = outboxOf(await tx.get<unknown>(SIGN_IN_OUTBOX_PATH));
    const current = outbox.tasks.find((item) => item.id === task.id);
    if (current === undefined || current.lease?.id !== task.lease?.id) return;
    tx.set<SignInOutbox>(SIGN_IN_OUTBOX_PATH, { format: outbox.format, tasks: outbox.tasks.filter((item) => item.id !== task.id) });
  });
}

async function markSweep(deps: StudioServerDeps): Promise<void> {
  const uid = deps.databaseUid;
  const at = deps.clock.now();
  if (!validAuthDatabaseUid(uid) || deps.sweeperEmail === undefined || !Number.isSafeInteger(at) || at < 0) return;
  await deps.db.transaction(async (tx) => {
    if (!accepting(await tx.get<unknown>(SIGN_IN_DISPATCH_PATH), uid)) return;
    tx.set(SIGN_IN_SWEEP_HEALTH_PATH, { format: "studio-sign-in-sweep-v1", databaseUid: uid, at });
  });
}

/** Drain before other sweep work. A failed or interrupted send is retried under the same provider idempotency key. */
export async function drainSignInOutbox(deps: StudioServerDeps): Promise<number> {
  let completed = 0;
  for (let index = 0; index < MAX_SWEEP_ITEMS; index++) {
    const claimed = await claim(deps);
    if (claimed === null) break;
    if (claimed.code === "") { completed++; continue; }
    if (!await confirm(deps, claimed.task, claimed.code)) continue;
    if (deps.mail === undefined) continue;
    try {
      await createResendSender({ apiKey: deps.mail.apiKey, fetch: deps.vendorFetch }).send({
        from: deps.mail.from, to: claimed.task.email, ...signInMail(claimed.code),
        idempotencyKey: `studio-sign-in/${claimed.task.id}`, signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      await finish(deps, claimed.task);
      completed++;
    } catch (error) {
      console.log(JSON.stringify({ event: "sign_in_outbox_refused", reason: error instanceof Error ? error.name : "unknown", address: digestOf(claimed.task.email).slice(0, 16) }));
    }
  }
  await markSweep(deps);
  return completed;
}
