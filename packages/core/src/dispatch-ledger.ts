import { createHash, randomBytes } from "node:crypto";
import {
  DispatchLedgerStoreError,
  GcsDispatchLedgerStore,
  type DispatchLedgerListing,
  type DispatchLedgerObject,
  type DispatchLedgerStore,
} from "./dispatch-ledger-store.ts";

/**
 * Durable dispatch ledger, v2.
 *
 * A scope is enrolled once with a baseline, written as a genesis object at seq 0. Each claim reserves one purchase
 * key at the next seq, before a paid send. Claims are never released. The module issues no deletes and no
 * overwrites: every object is created once, with a create-only precondition.
 *
 * Readers refuse rather than forget. A read lists every object under the scope prefix, deleted and overwritten
 * versions included, and refuses unless the bucket retains deleted versions. It refuses gaps, foreign objects,
 * a missing or mismatched genesis, a genesis for another bucket, and any deleted or overwritten version without an
 * identical live twin. Retention is trusted only as far as the store reports it. A bucket that no longer keeps a
 * deleted object, or an owner credential that can switch off retention, can remove evidence. Preventing that
 * needs bucket controls that this module neither configures nor checks.
 *
 * Exposure is the baseline plus every claim, and it never decreases. An ambiguous send keeps its key and its
 * exposure counted. Admission is a caller hook. The module awaits it and proceeds only on DISPATCH_ADMITTED.
 */

export const DISPATCH_LEDGER_PREFIX = "dispatch-ledger/v2";
export const DISPATCH_LEDGER_BUCKET_ENV = "BACKLOT_DISPATCH_LEDGER_BUCKET";
export const DISPATCH_ADMITTED: unique symbol = Symbol.for("backlot.dispatch-ledger.admitted");
export const DISPATCH_PIN_RECORDED: unique symbol = Symbol.for("backlot.dispatch-ledger.pin-recorded");

export type DispatchLedgerRefusalCode =
  | "INVALID_INPUT"
  | "STORAGE_NOT_DURABLE"
  | "STORAGE_UNAVAILABLE"
  | "SCOPE_UNENROLLED"
  | "SCOPE_ALREADY_ENROLLED"
  | "LEDGER_INVALID"
  | "KEY_USED"
  | "ADMISSION_REFUSED"
  | "CONTENTION"
  | "OUTCOME_UNKNOWN"
  | "PIN_NOT_RECORDED";

export interface DispatchLedgerPin {
  readonly scope: string;
  readonly genesisSha256: string;
}

export interface DispatchBaselineEntry {
  readonly key: string;
  readonly requestSha256: string | null;
  readonly exposure: number;
}

export interface DispatchEnrollment {
  readonly unit: string;
  readonly baseline: readonly DispatchBaselineEntry[];
  readonly evidence: Readonly<Record<string, string>>;
}

export interface DispatchClaimRequest {
  readonly key: string;
  readonly requestSha256: string;
  readonly exposure: number;
  readonly unit: string;
  readonly attributes: Readonly<Record<string, string>>;
}

export interface DispatchAdmission {
  readonly view: DispatchLedgerView;
  readonly request: DispatchClaimRequest;
  readonly exposureAfter: number;
}

/**
 * Runs once per attempt, so up to maxAttempts times per claim. It receives a deep frozen copy of the view and
 * request. Writes to that copy throw, and the claim is written only from values captured before the call.
 */
export type DispatchAdmit = (
  admission: DispatchAdmission,
) => typeof DISPATCH_ADMITTED | PromiseLike<typeof DISPATCH_ADMITTED>;

/** The pin a caller must hold before enrollment creates anything. Deeply frozen when passed to the recorder. */
export interface DispatchRecordedPin {
  readonly bucket: string;
  readonly scope: string;
  readonly genesisSha256: string;
}

/**
 * Called once per enrollment, after the empty-prefix check and before the genesis is created. It must return
 * DISPATCH_PIN_RECORDED only once the pin is held by an independently durable, create-once authority outside the
 * ledger bucket, with its own protection. This module cannot verify any of that. A throw, a rejection or any other
 * return refuses with PIN_NOT_RECORDED before any create.
 */
export type DispatchRecordPin = (
  pin: DispatchRecordedPin,
) => typeof DISPATCH_PIN_RECORDED | PromiseLike<typeof DISPATCH_PIN_RECORDED>;

export interface DispatchClaimRecord {
  readonly key: string;
  readonly seq: number;
  readonly requestSha256: string;
  readonly exposure: number;
  readonly unit: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly claimedAt: string;
}

export interface DispatchLedgerView {
  readonly scope: string;
  readonly bucket: string;
  readonly unit: string;
  readonly genesisSha256: string;
  readonly headSeq: number;
  readonly baseline: readonly DispatchBaselineEntry[];
  readonly claims: readonly DispatchClaimRecord[];
  /** Baseline exposure plus every claim. Never decreases. */
  readonly exposure: number;
}

export interface DispatchTicket {
  readonly scope: string;
  readonly key: string;
  readonly seq: number;
  readonly object: string;
  readonly sha256: string;
}

const GENESIS_SCHEMA = "backlot.dispatch-ledger.genesis.v2";
const ENTRY_SCHEMA = "backlot.dispatch-ledger.entry.v2";
const GENESIS_KEYS = ["baseline", "bucket", "evidence", "nonce", "schema", "scope", "seq", "unit"] as const;
const ENTRY_KEYS = [
  "at",
  "attributes",
  "exposure",
  "key",
  "kind",
  "nonce",
  "prevSha256",
  "requestSha256",
  "schema",
  "scope",
  "seq",
  "unit",
] as const;
const BASELINE_KEYS = ["exposure", "key", "requestSha256"] as const;
const STORE_METHODS = ["list", "read", "readLive", "create"] as const;

const DEFAULT_MAX_ATTEMPTS = 8;
const MAX_BASELINE_ENTRIES = 100_000;
const MAX_NAMED_FIELDS = 16;
const MAX_FIELD_VALUE = 256;
const MAX_TIMESTAMP = 64;

const SCOPE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:\/-]{0,199}$/;
const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:\/~-]{0,499}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const UNIT_PATTERN = /^[a-z0-9][a-z0-9.-]{0,31}$/;
const FIELD_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const NONCE_PATTERN = /^[a-f0-9]{32}$/;
const CONTROL_PATTERN = /\p{Cc}/u;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

/**
 * A write that may have landed. `object`, `seq` and `sha256` name the slot and bytes this call tried to create.
 * `pending` never authorizes a send. Its absence does not prove that a transient or replaced object never existed.
 * Resolve ambiguous outcomes with `view(pin)` and retain exposure until independently reconciled.
 */
export interface DispatchPending {
  readonly object: string;
  readonly seq: number;
  readonly sha256: string;
}

export class DispatchLedgerRefused extends Error {
  readonly code: DispatchLedgerRefusalCode;
  /** The message without its code prefix. */
  readonly reason: string;
  readonly pending: DispatchPending | undefined;

  constructor(code: DispatchLedgerRefusalCode, message: string, cause?: unknown, pending?: DispatchPending) {
    super(`${code}: ${message}`, cause === undefined ? undefined : { cause });
    this.name = "DispatchLedgerRefused";
    this.code = code;
    this.reason = message;
    this.pending = pending === undefined ? undefined : deepFreeze({ ...pending });
  }
}

interface Genesis {
  readonly object: string;
  readonly bytes: Uint8Array;
  readonly sha256: string;
}

interface ParsedGenesis {
  readonly unit: string;
  readonly baseline: readonly DispatchBaselineEntry[];
  readonly exposure: number;
  readonly sha256: string;
}

interface ClaimEntry {
  readonly key: string;
  readonly requestSha256: string;
  readonly exposure: number;
  readonly attributes: Record<string, string>;
  readonly at: string;
  readonly nonce: string;
}

interface Snapshot {
  readonly view: DispatchLedgerView;
  readonly headSha256: string;
  /** The sha256 of the live entry at each seq. Index 0 is the genesis. */
  readonly shas: readonly string[];
}

export class DispatchLedger {
  readonly bucket: string;
  private readonly store: DispatchLedgerStore;
  private readonly clock: () => Date;
  private readonly maxAttempts: number;

  constructor(o: {
    readonly bucket: string;
    readonly store: DispatchLedgerStore;
    readonly clock?: () => Date;
    readonly maxAttempts?: number;
  }) {
    if (typeof o.bucket !== "string" || o.bucket.trim().length === 0) invalid("bucket must be a non-empty string");
    const store = o.store as unknown as Record<string, unknown> | null;
    if (typeof store !== "object" || store === null || !STORE_METHODS.every((name) => typeof store[name] === "function")) {
      invalid("store must implement list, read, readLive and create");
    }
    const maxAttempts = o.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) invalid("maxAttempts must be a positive integer");
    this.bucket = o.bucket;
    this.store = o.store;
    this.clock = o.clock ?? (() => new Date());
    this.maxAttempts = maxAttempts;
  }

  /**
   * Enrolls a scope once. The genesis nonce is generated here and never supplied, so no earlier pin can match a
   * new genesis. The prefix must be empty in every state: a live, noncurrent, soft-deleted or foreign object refuses
   * with zero creates and no recorder call. A racing enrollment that lands first is SCOPE_ALREADY_ENROLLED.
   *
   * `record` runs once, after the empty-prefix check and before the create. The genesis is not created unless it
   * returns DISPATCH_PIN_RECORDED. A recorder that is not a function is INVALID_INPUT with zero I/O. A recorder that
   * fails is PIN_NOT_RECORDED with zero creates. Recovery after any later failure goes through view(pin) with the
   * recorded pin, never through inspect.
   */
  async enroll(scope: string, enrollment: DispatchEnrollment, record: DispatchRecordPin): Promise<DispatchLedgerPin> {
    if (typeof record !== "function") invalid("record must be a function");
    const checkedScope = scopeOf(scope);
    const genesis = buildGenesis(checkedScope, this.bucket, enrollment, randomBytes(16).toString("hex"));
    const listing = await this.listing(checkedScope);
    if (listing.objects.length > 0) {
      refuse(
        "SCOPE_ALREADY_ENROLLED",
        `scope ${checkedScope} already holds ${listing.objects.length} ledger object(s); a scope is enrolled once`,
      );
    }
    await this.recordPin({ bucket: this.bucket, scope: checkedScope, genesisSha256: genesis.sha256 }, record);
    if ((await this.writeExclusive(genesis.object, 0, genesis.bytes)) === "lost") {
      refuse("SCOPE_ALREADY_ENROLLED", `scope ${checkedScope} was enrolled by another writer`);
    }
    const pending: DispatchPending = { object: genesis.object, seq: 0, sha256: genesis.sha256 };
    await afterWrite(pending, () => this.snapshot(checkedScope, genesis.sha256));
    return { scope: checkedScope, genesisSha256: genesis.sha256 };
  }

  /** Unpinned and read-only, for operators. It proves nothing about which genesis a consumer relies on. */
  async inspect(scope: string): Promise<DispatchLedgerView> {
    return (await this.snapshot(scopeOf(scope), null)).view;
  }

  async view(pin: DispatchLedgerPin): Promise<DispatchLedgerView> {
    const checked = pinOf(pin);
    return (await this.snapshot(checked.scope, checked.genesisSha256)).view;
  }

  async claim(pin: DispatchLedgerPin, request: DispatchClaimRequest, admit: DispatchAdmit): Promise<DispatchTicket> {
    const checkedPin = pinOf(pin);
    const r = claimRequestOf(request);
    if (typeof admit !== "function") invalid("admit must be a function");

    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      const { view, headSha256 } = await this.snapshot(checkedPin.scope, checkedPin.genesisSha256);
      if (r.unit !== view.unit) {
        invalid(`claim ${r.key} is in unit ${r.unit}, but scope ${view.scope} is in unit ${view.unit}`);
      }
      if (view.baseline.some((entry) => entry.key === r.key) || view.claims.some((claim) => claim.key === r.key)) {
        refuse("KEY_USED", `key ${r.key} is already claimed or enrolled in scope ${view.scope}`);
      }
      const exposureAfter = view.exposure + r.exposure;
      if (!Number.isSafeInteger(exposureAfter)) invalid(`claim ${r.key} would push exposure past a safe integer`);

      // The hook sees a deep frozen copy. The claim is written only from the values captured here, so the hook
      // cannot move it to another scope or seq, change its key or exposure, or alter the validated request.
      const scope = view.scope;
      const seq = view.headSeq + 1;
      const admission: DispatchAdmission = deepFreeze(structuredClone({ view, request: r, exposureAfter }));
      let verdict: unknown;
      try {
        verdict = await admit(admission);
      } catch (cause) {
        refuse("ADMISSION_REFUSED", `admission refused claim ${r.key}: ${messageOf(cause)}`, cause);
      }
      if (verdict !== DISPATCH_ADMITTED) {
        refuse("ADMISSION_REFUSED", `admission refused claim ${r.key}: the hook did not return DISPATCH_ADMITTED`);
      }

      const object = objectName(scope, seq);
      const bytes = encodeCanonical(
        claimObject(scope, seq, headSha256, r.unit, {
          key: r.key,
          requestSha256: r.requestSha256,
          exposure: r.exposure,
          attributes: r.attributes,
          at: this.stamp(),
          nonce: randomBytes(16).toString("hex"),
        }),
      );
      const outcome = await this.writeExclusive(object, seq, bytes);
      if (outcome === "lost") continue;

      // A create that succeeded, or a 412 that read back our bytes, is not a ticket yet. Re-read the pinned chain
      // and require our bytes to be the live entry at seq. A deletion that raced the create refuses here.
      const sha256 = sha256Hex(bytes);
      return afterWrite({ object, seq, sha256 }, async () => {
        const after = await this.snapshot(scope, checkedPin.genesisSha256);
        if (after.shas[seq] !== sha256) {
          refuse("LEDGER_INVALID", `claim ${r.key} is not the live entry at seq ${seq} after its write in scope ${scope}`);
        }
        return { scope, key: r.key, seq, object, sha256 };
      });
    }
    refuse("CONTENTION", `claim ${r.key} lost ${this.maxAttempts} append races in scope ${checkedPin.scope}`);
  }

  private stamp(): string {
    return this.clock().toISOString();
  }

  /** Calls the recorder with a frozen pin. A failure, or any return other than the sentinel, refuses before any create. */
  private async recordPin(pin: DispatchRecordedPin, record: DispatchRecordPin): Promise<void> {
    const frozen = deepFreeze({ bucket: pin.bucket, scope: pin.scope, genesisSha256: pin.genesisSha256 });
    let verdict: unknown;
    try {
      verdict = await record(frozen);
    } catch (cause) {
      refuse("PIN_NOT_RECORDED", `the pin for scope ${pin.scope} was not recorded: ${messageOf(cause)}`, cause);
    }
    if (verdict !== DISPATCH_PIN_RECORDED) {
      refuse("PIN_NOT_RECORDED", `the pin for scope ${pin.scope} was not recorded: the recorder did not return the sentinel`);
    }
  }

  /** Lists every object under the scope prefix and refuses when deleted versions are not retained. */
  private async listing(scope: string): Promise<DispatchLedgerListing> {
    const prefix = prefixFor(scope);
    let listing: DispatchLedgerListing;
    try {
      listing = await this.store.list(this.bucket, prefix);
    } catch (cause) {
      if (cause instanceof DispatchLedgerStoreError && cause.failure === "bucket-missing") {
        refuse("STORAGE_UNAVAILABLE", `bucket ${this.bucket} does not exist`, cause);
      }
      refuse("STORAGE_UNAVAILABLE", `listing ${prefix} failed: ${messageOf(cause)}`, cause);
    }
    if (!listing.retainsDeleted) {
      refuse(
        "STORAGE_NOT_DURABLE",
        `bucket ${this.bucket} retains no deleted versions; deleted ledger objects would be undetectable`,
      );
    }
    return listing;
  }

  /** The read algorithm: listing, completeness, live and noncurrent checks, then genesis and entry verification. */
  private async snapshot(scope: string, pinnedSha256: string | null): Promise<Snapshot> {
    const listing = await this.listing(scope);
    if (listing.objects.length === 0) {
      if (pinnedSha256 !== null) refuse("LEDGER_INVALID", `pinned genesis ${pinnedSha256} is absent`);
      refuse("SCOPE_UNENROLLED", `scope ${scope} is not enrolled`);
    }

    const prefix = prefixFor(scope);
    const live = new Map<number, DispatchLedgerObject>();
    const dead: Array<{ readonly object: DispatchLedgerObject; readonly seq: number }> = [];
    for (const object of listing.objects) {
      const seq = seqOf(prefix, object.name);
      if (seq === null) refuse("LEDGER_INVALID", `object ${object.name} is not an entry of scope ${scope}`);
      if (object.state !== "live") {
        dead.push({ object, seq });
        continue;
      }
      if (live.has(seq)) refuse("LEDGER_INVALID", `two live objects hold seq ${seq} in scope ${scope}`);
      live.set(seq, object);
    }

    const chain: DispatchLedgerObject[] = [];
    for (let seq = 0; seq < live.size; seq++) {
      const object = live.get(seq);
      if (object === undefined) {
        refuse(
          "LEDGER_INVALID",
          seq === 0 ? `scope ${scope} has no live genesis` : `scope ${scope} has no live entry at seq ${seq}`,
        );
      }
      chain.push(object);
    }
    if (chain.length === 0) refuse("LEDGER_INVALID", `scope ${scope} has no live genesis`);

    for (const { object, seq } of dead) {
      const twin = live.get(seq);
      if (twin === undefined || object.md5Hash === null || twin.md5Hash === null || object.md5Hash !== twin.md5Hash) {
        refuse("LEDGER_INVALID", `${object.name}#${object.generation} is ${object.state} without an identical live twin`);
      }
    }

    const bytes: Uint8Array[] = [];
    for (const object of chain) {
      const found = await unavailableOnFailure(`reading ${object.name}`, () =>
        this.store.read(this.bucket, object.name, object.generation),
      );
      if (found === null) refuse("LEDGER_INVALID", `${object.name} changed after listing`);
      if (object.md5Hash !== null && createHash("md5").update(found).digest("base64") !== object.md5Hash) {
        refuse("LEDGER_INVALID", `${object.name} does not match its listed checksum`);
      }
      bytes.push(found);
    }

    const genesisBytes = bytes[0];
    if (genesisBytes === undefined) refuse("LEDGER_INVALID", `scope ${scope} has no genesis bytes`);
    const genesis = verify("genesis", () => parseGenesis(scope, this.bucket, genesisBytes));
    if (pinnedSha256 !== null && genesis.sha256 !== pinnedSha256) {
      refuse("LEDGER_INVALID", `genesis ${genesis.sha256} does not match pinned ${pinnedSha256}`);
    }

    const keys = new Set(genesis.baseline.map((entry) => entry.key));
    let exposure = genesis.exposure;
    let prev = genesis.sha256;
    const shas: string[] = [genesis.sha256];
    const claims: DispatchClaimRecord[] = [];
    for (const [seq, raw] of bytes.entries()) {
      if (seq === 0) continue;
      const entry = verify(`entry ${seq}`, () => parseClaim(scope, genesis.unit, seq, prev, raw));
      if (keys.has(entry.key)) refuse("LEDGER_INVALID", `claim ${seq} reuses key ${entry.key}`);
      keys.add(entry.key);
      const next = exposure + entry.exposure;
      if (!Number.isSafeInteger(next)) refuse("LEDGER_INVALID", `exposure total passes a safe integer at seq ${seq}`);
      exposure = next;
      claims.push({
        key: entry.key,
        seq,
        requestSha256: entry.requestSha256,
        exposure: entry.exposure,
        unit: genesis.unit,
        attributes: entry.attributes,
        claimedAt: entry.at,
      });
      prev = sha256Hex(raw);
      shas.push(prev);
    }

    return {
      view: {
        scope,
        bucket: this.bucket,
        unit: genesis.unit,
        genesisSha256: genesis.sha256,
        headSeq: chain.length - 1,
        baseline: genesis.baseline,
        claims,
        exposure,
      },
      headSha256: prev,
      shas,
    };
  }

  /**
   * Create-only write. A create that succeeds has landed. After a failed create, one readback decides: equal bytes
   * mean our write landed, other bytes mean another writer holds the slot. An empty readback after a precondition
   * failure means the occupant was deleted before we read it, so the outcome is unknown and nothing is retried.
   * Only an unavailable create may retry the same bytes after an empty readback. An unreadable slot is
   * OUTCOME_UNKNOWN, which never authorises a send.
   *
   * A refusal after a create that may have landed carries `pending`. A conflicting slot is retried from a fresh
   * snapshot; it does not establish whether a transient earlier write existed before the conflicting bytes.
   */
  private async writeExclusive(object: string, seq: number, bytes: Uint8Array): Promise<"created" | "present" | "lost"> {
    const pending: DispatchPending = { object, seq, sha256: sha256Hex(bytes) };
    let mayHaveLanded = false;
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      try {
        await this.store.create(this.bucket, object, bytes);
        return "created";
      } catch (createError) {
        lastError = createError;
        const failure = createError instanceof DispatchLedgerStoreError ? createError.failure : "other";
        if (failure === "bucket-missing") {
          refuse("STORAGE_UNAVAILABLE", `bucket ${this.bucket} does not exist`, createError, mayHaveLanded ? pending : undefined);
        }
        mayHaveLanded = true;
        let existing: Uint8Array | null;
        try {
          existing = await this.store.readLive(this.bucket, object);
          if (existing !== null && !(existing instanceof Uint8Array)) throw new TypeError("invalid readback bytes");
          if (existing !== null) return sameBytes(existing, bytes) ? "present" : "lost";
        } catch (readError) {
          refuse("OUTCOME_UNKNOWN", `write of ${object} is unknown: readback failed`, readError, pending);
        }
        if (failure !== "unavailable") {
          refuse(
            "OUTCOME_UNKNOWN",
            `write of ${object} is unknown: ${failure} was followed by no readable object`,
            createError,
            pending,
          );
        }
      }
    }
    refuse("OUTCOME_UNKNOWN", `write of ${object} is unknown after ${this.maxAttempts} attempts`, lastError, pending);
  }
}

/**
 * Production ledger over the GCS store. The bucket comes from BACKLOT_DISPATCH_LEDGER_BUCKET only. It is never
 * derived from BACKLOT_STORAGE_BUCKET, which selects the artifact store. A missing or blank value is refused.
 */
export function configuredDispatchLedger(
  env: Readonly<Record<string, string | undefined>> = process.env,
): DispatchLedger {
  const bucket = env[DISPATCH_LEDGER_BUCKET_ENV]?.trim() ?? "";
  if (bucket.length === 0) refuse("STORAGE_NOT_DURABLE", `${DISPATCH_LEDGER_BUCKET_ENV} is not set`);
  return new DispatchLedger({ bucket, store: new GcsDispatchLedgerStore() });
}

function refuse(code: DispatchLedgerRefusalCode, message: string, cause?: unknown, pending?: DispatchPending): never {
  throw new DispatchLedgerRefused(code, message, cause, pending);
}

/**
 * Runs the phase that follows a create that may have landed. Every refusal in it carries the pending write. Any
 * other error is OUTCOME_UNKNOWN, because the outcome of that create is what could not be settled.
 */
async function afterWrite<T>(pending: DispatchPending, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (cause) {
    if (cause instanceof DispatchLedgerRefused) {
      throw new DispatchLedgerRefused(cause.code, cause.reason, cause, cause.pending ?? pending);
    }
    throw new DispatchLedgerRefused(
      "OUTCOME_UNKNOWN",
      `write of ${pending.object} is unknown: ${messageOf(cause)}`,
      cause,
      pending,
    );
  }
}

function invalid(message: string): never {
  refuse("INVALID_INPUT", message);
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** Runs a read-side check and reports every failure as LEDGER_INVALID, keeping the cause. */
function verify<T>(what: string, check: () => T): T {
  try {
    return check();
  } catch (cause) {
    refuse("LEDGER_INVALID", `${what} is invalid: ${messageOf(cause)}`, cause);
  }
}

async function unavailableOnFailure<T>(what: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (cause) {
    refuse("STORAGE_UNAVAILABLE", `${what} failed: ${messageOf(cause)}`, cause);
  }
}

// One canonical guard for this package file. Core has no shared type-guard module.
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
    return out;
  }
  return value;
}

function encodeCanonical(value: unknown): Uint8Array {
  return encoder.encode(JSON.stringify(canonicalize(value)));
}

function parseRecord(bytes: Uint8Array, keys: readonly string[]): Record<string, unknown> {
  const value: unknown = JSON.parse(decoder.decode(bytes));
  if (!isRecord(value) || !hasExactKeys(value, keys)) {
    invalid(`object must have exactly the keys ${keys.join(", ")}`);
  }
  return value;
}

function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function prefixFor(scope: string): string {
  return `${DISPATCH_LEDGER_PREFIX}/${sha256Hex(scope)}/`;
}

function objectName(scope: string, seq: number): string {
  return `${prefixFor(scope)}${String(seq).padStart(12, "0")}.json`;
}

/** The seq of an object name under the prefix, or null when the name is not an entry name. */
function seqOf(prefix: string, name: string): number | null {
  if (!name.startsWith(prefix) || !name.endsWith(".json")) return null;
  const digits = name.slice(prefix.length, -".json".length);
  if (!/^\d{12}$/.test(digits)) return null;
  return Number(digits);
}

function scopeOf(value: unknown): string {
  if (typeof value !== "string" || !SCOPE_PATTERN.test(value)) invalid("scope is not a valid scope name");
  return value;
}

function keyOf(value: unknown): string {
  if (typeof value !== "string" || !KEY_PATTERN.test(value)) invalid("key is not a valid key");
  return value;
}

function unitOf(value: unknown): string {
  if (typeof value !== "string" || !UNIT_PATTERN.test(value)) invalid("unit is not a valid unit name");
  return value;
}

function shaOf(value: unknown, label: string): string {
  if (typeof value !== "string" || !SHA256_PATTERN.test(value)) invalid(`${label} must be 64 lowercase hex characters`);
  return value;
}

function nonceOf(value: unknown): string {
  if (typeof value !== "string" || !NONCE_PATTERN.test(value)) {
    invalid("nonce must be 32 lowercase hex characters");
  }
  return value;
}

function exposureOf(value: unknown, minimum: number, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    invalid(`${label} must be a safe integer of at least ${minimum}`);
  }
  return value;
}

function timestampOf(value: unknown): string {
  const time = typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (typeof value !== "string" || value.length > MAX_TIMESTAMP || Number.isNaN(time)) {
    invalid("timestamp must be an ISO 8601 UTC string");
  }
  if (new Date(time).toISOString() !== value) invalid("timestamp must be an ISO 8601 UTC string");
  return value;
}

function namedFieldsOf(value: unknown, label: string): Record<string, string> {
  if (!isRecord(value)) invalid(`${label} must be an object`);
  const entries = Object.entries(value);
  if (entries.length > MAX_NAMED_FIELDS) invalid(`${label} may hold at most ${MAX_NAMED_FIELDS} fields`);
  const out: Record<string, string> = {};
  for (const [name, text] of entries) {
    if (!FIELD_NAME_PATTERN.test(name)) invalid(`${label} field name ${name} is invalid`);
    if (typeof text !== "string" || text.length > MAX_FIELD_VALUE || CONTROL_PATTERN.test(text)) {
      invalid(`${label} field ${name} must be a printable string of at most ${MAX_FIELD_VALUE} characters`);
    }
    out[name] = text;
  }
  return out;
}

function baselineExposure(baseline: readonly DispatchBaselineEntry[]): number {
  let total = 0;
  for (const entry of baseline) {
    total += entry.exposure;
    if (!Number.isSafeInteger(total)) invalid("baseline exposure passes a safe integer");
  }
  return total;
}

/** Validates and returns the baseline sorted by key, so its genesis bytes do not depend on input order. */
function baselineOf(value: unknown): DispatchBaselineEntry[] {
  if (!Array.isArray(value)) invalid("baseline must be an array");
  if (value.length > MAX_BASELINE_ENTRIES) invalid(`baseline may hold at most ${MAX_BASELINE_ENTRIES} entries`);
  const seen = new Set<string>();
  const out: DispatchBaselineEntry[] = [];
  for (const item of value) {
    if (!isRecord(item) || !hasExactKeys(item, BASELINE_KEYS)) {
      invalid("baseline entry must have exactly the keys exposure, key and requestSha256");
    }
    const key = keyOf(item.key);
    if (seen.has(key)) invalid(`baseline repeats key ${key}`);
    seen.add(key);
    const requestSha256 = item.requestSha256 === null ? null : shaOf(item.requestSha256, "baseline requestSha256");
    out.push({ key, requestSha256, exposure: exposureOf(item.exposure, 0, "baseline exposure") });
  }
  out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  baselineExposure(out);
  return out;
}

function claimRequestOf(value: unknown): DispatchClaimRequest {
  if (!isRecord(value)) invalid("claim request must be an object");
  return {
    key: keyOf(value.key),
    requestSha256: shaOf(value.requestSha256, "requestSha256"),
    exposure: exposureOf(value.exposure, 1, "exposure"),
    unit: unitOf(value.unit),
    attributes: namedFieldsOf(value.attributes, "attributes"),
  };
}

function pinOf(value: unknown): DispatchLedgerPin {
  if (!isRecord(value)) invalid("pin must be an object");
  return { scope: scopeOf(value.scope), genesisSha256: shaOf(value.genesisSha256, "genesisSha256") };
}

function genesisObject(
  scope: string,
  bucket: string,
  unit: string,
  baseline: readonly DispatchBaselineEntry[],
  evidence: Record<string, string>,
  nonce: string,
): Record<string, unknown> {
  return {
    baseline,
    bucket,
    evidence,
    nonce,
    schema: GENESIS_SCHEMA,
    scope,
    seq: 0,
    unit,
  };
}

function claimObject(
  scope: string,
  seq: number,
  prevSha256: string,
  unit: string,
  entry: ClaimEntry,
): Record<string, unknown> {
  return {
    at: entry.at,
    attributes: entry.attributes,
    exposure: entry.exposure,
    key: entry.key,
    kind: "claim",
    nonce: entry.nonce,
    prevSha256,
    requestSha256: entry.requestSha256,
    schema: ENTRY_SCHEMA,
    scope,
    seq,
    unit,
  };
}

function buildGenesis(scope: string, bucket: string, enrollment: unknown, nonce: string): Genesis {
  const checkedScope = scopeOf(scope);
  if (typeof bucket !== "string" || bucket.trim().length === 0) invalid("bucket must be a non-empty string");
  const checkedNonce = nonceOf(nonce);
  if (!isRecord(enrollment)) invalid("enrollment must be an object");
  const unit = unitOf(enrollment.unit);
  const baseline = baselineOf(enrollment.baseline);
  const evidence = namedFieldsOf(enrollment.evidence, "evidence");
  const bytes = encodeCanonical(genesisObject(checkedScope, bucket, unit, baseline, evidence, checkedNonce));
  return { object: objectName(checkedScope, 0), bytes, sha256: sha256Hex(bytes) };
}

function parseGenesis(scope: string, bucket: string, bytes: Uint8Array): ParsedGenesis {
  const value = parseRecord(bytes, GENESIS_KEYS);
  if (value.schema !== GENESIS_SCHEMA) invalid("genesis schema is not the v2 genesis schema");
  if (value.seq !== 0) invalid("genesis seq must be 0");
  if (value.scope !== scope) invalid(`genesis names scope ${String(value.scope)}, not ${scope}`);
  if (value.bucket !== bucket) invalid(`genesis names bucket ${String(value.bucket)}, not ${bucket}`);
  const unit = unitOf(value.unit);
  const nonce = nonceOf(value.nonce);
  const baseline = baselineOf(value.baseline);
  const evidence = namedFieldsOf(value.evidence, "evidence");
  if (!sameBytes(encodeCanonical(genesisObject(scope, bucket, unit, baseline, evidence, nonce)), bytes)) {
    invalid("genesis is not in canonical form");
  }
  return { unit, baseline, exposure: baselineExposure(baseline), sha256: sha256Hex(bytes) };
}

function parseClaim(scope: string, unit: string, seq: number, prevSha256: string, bytes: Uint8Array): ClaimEntry {
  const value = parseRecord(bytes, ENTRY_KEYS);
  if (value.schema !== ENTRY_SCHEMA) invalid("entry schema is not the v2 entry schema");
  if (value.scope !== scope) invalid(`entry names scope ${String(value.scope)}, not ${scope}`);
  if (value.seq !== seq) invalid(`entry at seq ${seq} names seq ${String(value.seq)}`);
  if (value.kind !== "claim") invalid(`entry kind ${String(value.kind)} is not a claim`);
  if (value.prevSha256 !== prevSha256) invalid(`entry at seq ${seq} does not chain to its predecessor`);
  if (unitOf(value.unit) !== unit) invalid(`entry at seq ${seq} is in a different unit from its genesis`);
  const entry: ClaimEntry = {
    key: keyOf(value.key),
    requestSha256: shaOf(value.requestSha256, "requestSha256"),
    exposure: exposureOf(value.exposure, 1, "entry exposure"),
    attributes: namedFieldsOf(value.attributes, "attributes"),
    at: timestampOf(value.at),
    nonce: nonceOf(value.nonce),
  };
  if (!sameBytes(encodeCanonical(claimObject(scope, seq, prevSha256, unit, entry)), bytes)) {
    invalid(`entry at seq ${seq} is not in canonical form`);
  }
  return entry;
}
