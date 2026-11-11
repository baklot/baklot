import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as ledgerModule from "../src/dispatch-ledger.ts";
import {
  DISPATCH_ADMITTED,
  DISPATCH_LEDGER_BUCKET_ENV,
  DISPATCH_LEDGER_PREFIX,
  DISPATCH_PIN_RECORDED,
  DispatchLedger,
  configuredDispatchLedger,
  type DispatchAdmission,
  type DispatchAdmit,
  type DispatchClaimRequest,
  type DispatchEnrollment,
  type DispatchLedgerPin,
  type DispatchPending,
  type DispatchRecordPin,
  type DispatchRecordedPin,
} from "../src/dispatch-ledger.ts";
import {
  DispatchLedgerStoreError,
  GcsDispatchLedgerStore,
  type DispatchLedgerListing,
  type DispatchLedgerStore,
} from "../src/dispatch-ledger-store.ts";
import { ExclusiveFileDispatchLedgerStore, MemoryDispatchLedgerStore } from "./dispatch-ledger-stores.ts";

const BUCKET = "test-dispatch-bucket";
const OTHER_BUCKET = "other-dispatch-bucket";
const SCOPE = "scope-alpha";
const UNIT = "usd-1e-8";
const OTHER_NONCE = "fedcba9876543210fedcba9876543210";
const CLOCK_TIME = "2026-01-01T00:00:00.000Z";
const BASELINE_EXPOSURE = 150;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function shaBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function prefixFor(scope: string): string {
  return `${DISPATCH_LEDGER_PREFIX}/${sha(scope)}/`;
}

function objectFor(scope: string, seq: number): string {
  return `${prefixFor(scope)}${String(seq).padStart(12, "0")}.json`;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    const source: Record<string, unknown> = { ...value };
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) out[key] = sortKeys(source[key]);
    return out;
  }
  return value;
}

/** Canonical JSON as the ledger writes it, so tests can forge entries that differ in one field. */
function canonicalText(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

const BASELINE: DispatchEnrollment["baseline"] = [
  { key: "base-1", requestSha256: sha("base-1"), exposure: 100 },
  { key: "base-2", requestSha256: null, exposure: 50 },
];

function enrollmentOf(baseline: DispatchEnrollment["baseline"], unit = UNIT): DispatchEnrollment {
  return { unit, baseline, evidence: { recordDigest: sha("record") } };
}

const ENROLLMENT = enrollmentOf(BASELINE);
/** A genesis digest that no enrollment produces. Used where a pin only has to be well formed. */
const PIN_SHA = sha("pin-that-was-never-enrolled");
const FIXED_CLOCK = (): Date => new Date(CLOCK_TIME);

function claimRequest(key: string, exposure = 10): DispatchClaimRequest {
  return {
    key,
    requestSha256: sha(`request:${key}`),
    exposure,
    unit: UNIT,
    attributes: { provider: "provider.endpoint" },
  };
}

const ADMIT: DispatchAdmit = () => DISPATCH_ADMITTED;
const RECORD: DispatchRecordPin = () => DISPATCH_PIN_RECORDED;

function claimFields(prevSha256: string, seq: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: "backlot.dispatch-ledger.entry.v2",
    scope: SCOPE,
    seq,
    prevSha256,
    kind: "claim",
    key: `forged-${seq}`,
    requestSha256: sha("forged"),
    exposure: 10,
    unit: UNIT,
    attributes: { provider: "provider.endpoint" },
    at: CLOCK_TIME,
    nonce: OTHER_NONCE,
    ...overrides,
  };
}

function claimBytes(prevSha256: string, seq: number, overrides: Record<string, unknown> = {}): Uint8Array {
  return encoder.encode(canonicalText(claimFields(prevSha256, seq, overrides)));
}

function releaseBytes(prevSha256: string): Uint8Array {
  return encoder.encode(
    canonicalText({
      schema: "backlot.dispatch-ledger.entry.v2",
      scope: SCOPE,
      seq: 1,
      prevSha256,
      kind: "release",
      key: "k1",
      claimSeq: 1,
      reason: "operator",
      at: CLOCK_TIME,
      nonce: OTHER_NONCE,
    }),
  );
}

/**
 * Store under test: the planner's memory double behind a wrapper. The wrapper queues create failures that never
 * reach the double, makes a create fail as a missing bucket, makes a read fail, and can make the store report
 * no retained deletions. It counts every port call itself, because queued failures never reach the double.
 * Hooks in beforeReadLive run once each, just before the next readLive, so a test can change the slot between a
 * failed create and its readback.
 */
class OverrideStore implements DispatchLedgerStore {
  readonly calls = { list: 0, read: 0, readLive: 0, create: 0 };
  readonly createFailures: DispatchLedgerStoreError[] = [];
  readonly beforeReadLive: Array<() => void> = [];
  /** Runs once, after the next list has answered and before the caller sees it. The listing keeps its old states. */
  readonly afterList: Array<() => void | Promise<void>> = [];
  readError: DispatchLedgerStoreError | null = null;
  /** When set, listings report this retainsDeleted flag instead of the double's. */
  retainsDeletedOverride: boolean | null = null;
  /** When set, every read returns these bytes instead of the stored ones. */
  tamperedRead: Uint8Array | null = null;

  constructor(readonly inner: MemoryDispatchLedgerStore) { }

  async list(bucket: string, prefix: string): Promise<DispatchLedgerListing> {
    this.calls.list += 1;
    const listing = await this.inner.list(bucket, prefix);
    await this.afterList.shift()?.();
    return this.retainsDeletedOverride === null ? listing : { ...listing, retainsDeleted: this.retainsDeletedOverride };
  }

  async read(bucket: string, name: string, generation: string): Promise<Uint8Array | null> {
    this.calls.read += 1;
    if (this.readError) throw this.readError;
    if (this.tamperedRead) return this.tamperedRead;
    return this.inner.read(bucket, name, generation);
  }

  async readLive(bucket: string, name: string): Promise<Uint8Array | null> {
    this.calls.readLive += 1;
    this.beforeReadLive.shift()?.();
    return this.inner.readLive(bucket, name);
  }

  async create(bucket: string, name: string, bytes: Uint8Array): Promise<{ readonly generation: string }> {
    this.calls.create += 1;
    const failure = this.createFailures.shift();
    if (failure) throw failure;
    return this.inner.create(bucket, name, bytes);
  }
}

function portCalls(store: OverrideStore): number {
  const { list, read, readLive, create } = store.calls;
  return list + read + readLive + create;
}

function durable(): OverrideStore {
  return new OverrideStore(new MemoryDispatchLedgerStore({ versioning: true, softDelete: true }));
}

interface Fixture {
  readonly ledger: DispatchLedger;
  readonly store: OverrideStore;
  readonly pin: DispatchLedgerPin;
}

async function enrolledOn(
  store: OverrideStore,
  extra: { readonly maxAttempts?: number; readonly clock?: () => Date } = {},
): Promise<Fixture> {
  const ledger = new DispatchLedger({ bucket: BUCKET, store, ...extra });
  const pin = await ledger.enroll(SCOPE, ENROLLMENT, RECORD);
  return { ledger, store, pin };
}

function enrolled(extra?: { readonly maxAttempts?: number; readonly clock?: () => Date }): Promise<Fixture> {
  return enrolledOn(durable(), extra);
}

type Refusal = Error & { readonly code: string; readonly pending?: DispatchPending };

function codeOf(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

async function refusalOf(run: () => Promise<unknown>): Promise<Refusal> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return error as Refusal;
  }
  throw new Error("expected a refusal, but the call succeeded");
}

function refusalSync(run: () => unknown): Refusal {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return error as Refusal;
  }
  throw new Error("expected a refusal, but the call succeeded");
}

/** Listing and reads through the inner double. Not counted, so use these outside measured sections. */
async function objectsOf(store: OverrideStore, scope = SCOPE): Promise<DispatchLedgerListing["objects"]> {
  return (await store.inner.list(BUCKET, prefixFor(scope))).objects;
}

async function bytesOf(store: OverrideStore, name: string): Promise<Uint8Array> {
  const bytes = await store.inner.readLive(BUCKET, name);
  if (bytes === null) throw new Error(`no live object ${name}`);
  return bytes;
}

async function headShaOf(
  store: OverrideStore,
  view: { readonly headSeq: number; readonly genesisSha256: string },
): Promise<string> {
  if (view.headSeq === 0) return view.genesisSha256;
  return shaBytes(await bytesOf(store, objectFor(SCOPE, view.headSeq)));
}

describe("T1: genesis and enrollment", () => {
  it("T1a: enrollment writes the genesis at seq 0 with the bucket, a fresh nonce and the baseline in key order", async () => {
    const store = durable();
    const pin = await new DispatchLedger({ bucket: BUCKET, store }).enroll(SCOPE, enrollmentOf([...BASELINE].reverse()), RECORD);
    const bytes = await bytesOf(store, objectFor(SCOPE, 0));
    const genesis = JSON.parse(decoder.decode(bytes)) as {
      readonly bucket: string;
      readonly nonce: string;
      readonly baseline: ReadonlyArray<{ readonly key: string }>;
    };
    expect(genesis.bucket).toBe(BUCKET);
    expect(genesis.nonce).toMatch(/^[a-f0-9]{32}$/);
    expect(genesis.baseline.map((entry) => entry.key)).toEqual(["base-1", "base-2"]);
    expect(pin.scope).toBe(SCOPE);
    expect(pin.genesisSha256).toBe(shaBytes(bytes));
  });

  it("T1a2: two enrollments with identical input draw different nonces, so their genesis digests differ", async () => {
    const first = await new DispatchLedger({ bucket: BUCKET, store: durable() }).enroll(SCOPE, ENROLLMENT, RECORD);
    const second = await new DispatchLedger({ bucket: BUCKET, store: durable() }).enroll(SCOPE, ENROLLMENT, RECORD);
    expect(first.genesisSha256).not.toBe(second.genesisSha256);
  });

  it("T1b: enroll creates once, and a second enrollment of the same scope refuses with zero creates", async () => {
    const store = durable();
    const ledger = new DispatchLedger({ bucket: BUCKET, store });
    const pin = await ledger.enroll(SCOPE, ENROLLMENT, RECORD);
    expect((await ledger.view(pin)).headSeq).toBe(0);
    expect((await refusalOf(() => ledger.enroll(SCOPE, ENROLLMENT, RECORD))).code).toBe("SCOPE_ALREADY_ENROLLED");
    expect(store.calls.create).toBe(1);
    expect((await objectsOf(store)).length).toBe(1);
  });

  it("T1c: a bucket that retains no deleted versions refuses enrollment with zero creates", async () => {
    const store = new OverrideStore(new MemoryDispatchLedgerStore({ versioning: false, softDelete: false }));
    const ledger = new DispatchLedger({ bucket: BUCKET, store });
    expect((await refusalOf(() => ledger.enroll(SCOPE, ENROLLMENT, RECORD))).code).toBe("STORAGE_NOT_DURABLE");
    expect(store.calls.create).toBe(0);
  });

  it("T1e: enrollment with a malformed baseline or unit is refused before any store call", async () => {
    const malformed: Array<[string, DispatchEnrollment]> = [
      ["a duplicate baseline key", enrollmentOf([{ key: "base-1", requestSha256: null, exposure: 1 }, { key: "base-1", requestSha256: null, exposure: 1 }])],
      ["a negative baseline exposure", enrollmentOf([{ key: "base-x", requestSha256: null, exposure: -1 }])],
      ["an upper-case unit", enrollmentOf(BASELINE, "USD")],
      ["a baseline digest that is not hex", enrollmentOf([{ key: "base-x", requestSha256: "nope", exposure: 1 }])],
    ];
    for (const [label, enrollment] of malformed) {
      const store = durable();
      const ledger = new DispatchLedger({ bucket: BUCKET, store });
      expect((await refusalOf(() => ledger.enroll(SCOPE, enrollment, RECORD))).code, label).toBe("INVALID_INPUT");
      expect(portCalls(store), label).toBe(0);
    }
  });

  it("T1g: a foreign object under the scope prefix refuses enrollment with zero creates", async () => {
    const store = durable();
    store.inner.putForeign(BUCKET, `${prefixFor(SCOPE)}notes.json`, encoder.encode("{}"));
    const ledger = new DispatchLedger({ bucket: BUCKET, store });
    expect((await refusalOf(() => ledger.enroll(SCOPE, ENROLLMENT, RECORD))).code).toBe("SCOPE_ALREADY_ENROLLED");
    expect(store.calls.create).toBe(0);
  });

  it("T1i: racing enrollments yield one pin, and the loser refuses with SCOPE_ALREADY_ENROLLED", async () => {
    const store = durable();
    const first = new DispatchLedger({ bucket: BUCKET, store });
    const second = new DispatchLedger({ bucket: BUCKET, store });
    const results = await Promise.allSettled([
      first.enroll(SCOPE, ENROLLMENT, RECORD),
      second.enroll(SCOPE, ENROLLMENT, RECORD),
    ]);
    const won = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
    const lost = results.flatMap((result) => (result.status === "rejected" ? [codeOf(result.reason)] : []));
    expect(won.length).toBe(1);
    expect(lost).toEqual(["SCOPE_ALREADY_ENROLLED"]);
    expect((await first.view(won[0] as DispatchLedgerPin)).headSeq).toBe(0);
    expect((await objectsOf(store)).length).toBe(1);
  });
});

describe("T2: pins", () => {
  it("T2a: a mismatched genesis digest is LEDGER_INVALID on view and claim, with zero creates", async () => {
    const { ledger, store } = await enrolled();
    const wrong = { scope: SCOPE, genesisSha256: sha("not the genesis") };
    expect((await refusalOf(() => ledger.view(wrong))).code).toBe("LEDGER_INVALID");
    const creates = store.calls.create;
    expect((await refusalOf(() => ledger.claim(wrong, claimRequest("k1"), ADMIT))).code).toBe("LEDGER_INVALID");
    expect(store.calls.create).toBe(creates);
  });

  it("T2b: deleting the genesis and its entry within retention refuses the old pin and re-enrollment, with zero creates", async () => {
    const { ledger, store, pin } = await enrolled();
    await ledger.claim(pin, claimRequest("k1"), ADMIT);
    store.inner.deleteLive(BUCKET, objectFor(SCOPE, 1));
    store.inner.deleteLive(BUCKET, objectFor(SCOPE, 0));
    expect((await refusalOf(() => ledger.view(pin))).code).toBe("LEDGER_INVALID");
    const creates = store.calls.create;
    expect((await refusalOf(() => ledger.enroll(SCOPE, ENROLLMENT, RECORD))).code).toBe("SCOPE_ALREADY_ENROLLED");
    expect(store.calls.create).toBe(creates);
  });

  it("T2c: a genesis copied byte for byte into another bucket is refused by inspect and by view", async () => {
    const { pin, store: source } = await enrolled();
    const copy = durable();
    copy.inner.putForeign(OTHER_BUCKET, objectFor(SCOPE, 0), await bytesOf(source, objectFor(SCOPE, 0)));
    const elsewhere = new DispatchLedger({ bucket: OTHER_BUCKET, store: copy });
    expect((await refusalOf(() => elsewhere.inspect(SCOPE))).code).toBe("LEDGER_INVALID");
    expect((await refusalOf(() => elsewhere.view(pin))).code).toBe("LEDGER_INVALID");
  });

  it("T2d: a pinned read of an empty prefix is LEDGER_INVALID, and inspect of the same prefix is SCOPE_UNENROLLED", async () => {
    const ledger = new DispatchLedger({ bucket: BUCKET, store: durable() });
    expect((await refusalOf(() => ledger.view({ scope: SCOPE, genesisSha256: PIN_SHA }))).code).toBe("LEDGER_INVALID");
    expect((await refusalOf(() => ledger.inspect(SCOPE))).code).toBe("SCOPE_UNENROLLED");
  });

  it("T2e RESIDUAL, not closed: after the prefix is purged, the old pin never validates the new genesis, but a new pin can reclaim a key", async () => {
    const store = new OverrideStore(
      new MemoryDispatchLedgerStore({ versioning: false, softDelete: false, reportRetainsDeleted: true }),
    );
    const { ledger, pin: oldPin } = await enrolledOn(store);
    await ledger.claim(oldPin, claimRequest("k1"), ADMIT);
    store.inner.deleteLive(BUCKET, objectFor(SCOPE, 1));
    store.inner.deleteLive(BUCKET, objectFor(SCOPE, 0));

    const newPin = await ledger.enroll(SCOPE, ENROLLMENT, RECORD);
    expect(newPin.genesisSha256).not.toBe(oldPin.genesisSha256);
    expect((await refusalOf(() => ledger.view(oldPin))).code).toBe("LEDGER_INVALID");
    const creates = store.calls.create;
    expect((await refusalOf(() => ledger.claim(oldPin, claimRequest("k2"), ADMIT))).code).toBe("LEDGER_INVALID");
    expect(store.calls.create).toBe(creates);
    // The erased ledger is indistinguishable from a new scope, so the key claimed under the old genesis is open again.
    expect((await ledger.claim(newPin, claimRequest("k1"), ADMIT)).seq).toBe(1);
  });
});

describe("T3: claims", () => {
  it("T3a: a claim lands at seq 1 with its exact bytes, and exposure rises by the claim", async () => {
    const { ledger, store, pin } = await enrolledOn(durable(), { clock: FIXED_CLOCK });
    const ticket = await ledger.claim(pin, claimRequest("k1"), ADMIT);
    expect(ticket.seq).toBe(1);
    expect(ticket.object).toBe(objectFor(SCOPE, 1));
    expect(ticket.sha256).toBe(shaBytes(await bytesOf(store, objectFor(SCOPE, 1))));
    const view = await ledger.view(pin);
    expect(view.headSeq).toBe(1);
    expect(view.bucket).toBe(BUCKET);
    expect(view.exposure).toBe(BASELINE_EXPOSURE + 10);
    expect(view.claims.length).toBe(1);
    expect(view.claims[0]?.key).toBe("k1");
    expect(view.claims[0]?.unit).toBe(UNIT);
    expect(view.claims[0]?.claimedAt).toBe(CLOCK_TIME);
  });

  it("T3b: KEY_USED for an already claimed key and for a baseline key, with no further creates", async () => {
    const { ledger, store, pin } = await enrolled();
    await ledger.claim(pin, claimRequest("k1"), ADMIT);
    const creates = store.calls.create;
    expect((await refusalOf(() => ledger.claim(pin, claimRequest("k1"), ADMIT))).code).toBe("KEY_USED");
    expect((await refusalOf(() => ledger.claim(pin, claimRequest("base-1"), ADMIT))).code).toBe("KEY_USED");
    expect(store.calls.create).toBe(creates);
  });

  it("T3c: a unit mismatch is INVALID_INPUT with zero creates", async () => {
    const { ledger, store, pin } = await enrolled();
    const creates = store.calls.create;
    const refusal = await refusalOf(() => ledger.claim(pin, { ...claimRequest("k1"), unit: "usd-1e-9" }, ADMIT));
    expect(refusal.code).toBe("INVALID_INPUT");
    expect(store.calls.create).toBe(creates);
  });

  it("T3d: exposure 0 is INVALID_INPUT before any store call", async () => {
    const { ledger, store, pin } = await enrolled();
    const before = portCalls(store);
    expect((await refusalOf(() => ledger.claim(pin, claimRequest("k1", 0), ADMIT))).code).toBe("INVALID_INPUT");
    expect(portCalls(store)).toBe(before);
  });
});

describe("T4: admission", () => {
  const verdicts: Array<[string, DispatchAdmit]> = [
    ["returns true", (() => true) as unknown as DispatchAdmit],
    ["returns undefined", (() => undefined) as unknown as DispatchAdmit],
    ["resolves false", (async () => false) as unknown as DispatchAdmit],
    ["resolves another symbol", (async () => Symbol("other")) as unknown as DispatchAdmit],
  ];
  for (const [label, hook] of verdicts) {
    it(`T4a-d: a hook that ${label} refuses the claim and writes nothing`, async () => {
      const { ledger, store, pin } = await enrolled();
      const creates = store.calls.create;
      expect((await refusalOf(() => ledger.claim(pin, claimRequest("k1"), hook))).code).toBe("ADMISSION_REFUSED");
      expect(store.calls.create).toBe(creates);
      expect((await ledger.view(pin)).claims.length).toBe(0);
    });
  }

  it("T4e: a rejecting hook is refused with its cause kept, writes nothing, and leaves no unhandled rejection", async () => {
    const { ledger, store, pin } = await enrolled();
    const cause = new Error("hook exploded");
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", listener);
    try {
      const creates = store.calls.create;
      const refusal = await refusalOf(() =>
        ledger.claim(pin, claimRequest("k1"), async () => {
          throw cause;
        }),
      );
      expect(refusal.code).toBe("ADMISSION_REFUSED");
      expect(refusal.cause).toBe(cause);
      expect(store.calls.create).toBe(creates);
      // Unhandled rejections are reported after the current macrotask. Yielding one lets that report arrive.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled.length).toBe(0);
    } finally {
      process.off("unhandledRejection", listener);
    }
  });

  it("T4f: a hook that throws synchronously is refused with its cause kept", async () => {
    const { ledger, pin } = await enrolled();
    const cause = new Error("sync failure");
    const refusal = await refusalOf(() =>
      ledger.claim(pin, claimRequest("k1"), () => {
        throw cause;
      }),
    );
    expect(refusal.code).toBe("ADMISSION_REFUSED");
    expect(refusal.cause).toBe(cause);
  });

  it("T4g: the hook receives the validated request, the view, and exposureAfter", async () => {
    const { ledger, pin } = await enrolled();
    const seen: DispatchAdmission[] = [];
    const capture: DispatchAdmit = (admission) => {
      seen.push(admission);
      return DISPATCH_ADMITTED;
    };
    await ledger.claim(pin, claimRequest("k1", 10), capture);
    expect(seen.length).toBe(1);
    expect(seen[0]?.request.key).toBe("k1");
    expect(seen[0]?.view.exposure).toBe(BASELINE_EXPOSURE);
    expect(seen[0]?.exposureAfter).toBe(BASELINE_EXPOSURE + 10);
  });

  it("T4h: a non-function admit is INVALID_INPUT before any store call", async () => {
    const { ledger, store, pin } = await enrolled();
    const before = portCalls(store);
    expect((await refusalOf(() => ledger.claim(pin, claimRequest("k1"), 42 as unknown as DispatchAdmit))).code).toBe(
      "INVALID_INPUT",
    );
    expect(portCalls(store)).toBe(before);
  });

  it("T4i: a boolean hook and an async void hook fail to typecheck as DispatchAdmit", () => {
    // @ts-expect-error a boolean-returning hook must not satisfy DispatchAdmit
    const booleanHook: DispatchAdmit = () => true;
    // @ts-expect-error an async hook resolving void must not satisfy DispatchAdmit
    const voidHook: DispatchAdmit = async () => { };
    expect(typeof booleanHook).toBe("function");
    expect(typeof voidHook).toBe("function");
  });

  it("T4j: the sentinel is Symbol.for the documented key", () => {
    expect<symbol>(DISPATCH_ADMITTED).toBe(Symbol.for("backlot.dispatch-ledger.admitted"));
  });

  it("T4k: a hook that resolves the sentinel only after the claim is awaited still yields a ticket", async () => {
    const { ledger, pin } = await enrolled();
    const gate = Promise.withResolvers<void>();
    const gated: DispatchAdmit = async (): Promise<typeof DISPATCH_ADMITTED> => {
      await gate.promise;
      return DISPATCH_ADMITTED;
    };
    const pending = ledger.claim(pin, claimRequest("k1"), gated);
    gate.resolve();
    expect((await pending).seq).toBe(1);
  });

  it("T4l: the hook is not called when a claim is refused before admission", async () => {
    const { ledger, pin } = await enrolled();
    await ledger.claim(pin, claimRequest("k1"), ADMIT);
    let calls = 0;
    const counting: DispatchAdmit = () => {
      calls += 1;
      return DISPATCH_ADMITTED;
    };
    expect((await refusalOf(() => ledger.claim(pin, claimRequest("k1"), counting))).code).toBe("KEY_USED");
    expect((await refusalOf(() => ledger.claim(pin, { ...claimRequest("k2"), unit: "usd-1e-9" }, counting))).code).toBe(
      "INVALID_INPUT",
    );
    expect(calls).toBe(0);
  });

  it("T4m: a hook that mutates every field of its copy is ignored, and the ticket and exposure match the validated claim", async () => {
    const { ledger, store, pin } = await enrolled();
    let mutations = 0;
    const hostile: DispatchAdmit = (admission) => {
      const attempts: Array<() => void> = [
        () => { (admission.view as { scope: string }).scope = "scope-beta"; },
        () => { (admission.view as { headSeq: number }).headSeq = 7; },
        () => { (admission.view as { exposure: number }).exposure = 0; },
        () => { (admission.request as { key: string }).key = "base-1"; },
        () => { (admission.request as { exposure: number }).exposure = 1; },
        () => { (admission.request.attributes as Record<string, string>).provider = "other"; },
        () => { (admission as { exposureAfter: number }).exposureAfter = 1; },
      ];
      for (const attempt of attempts) {
        try {
          attempt();
          mutations += 1;
        } catch {
          // Refused: the hook holds a frozen copy.
        }
      }
      return DISPATCH_ADMITTED;
    };
    const ticket = await ledger.claim(pin, claimRequest("k1", 10), hostile);
    expect(mutations).toBe(0);
    expect(ticket.scope).toBe(SCOPE);
    expect(ticket.seq).toBe(1);
    expect((await objectsOf(store, "scope-beta")).length).toBe(0);
    const view = await ledger.view(pin);
    expect(view.claims[0]?.key).toBe("k1");
    expect(view.claims[0]?.exposure).toBe(10);
    expect(view.claims[0]?.attributes.provider).toBe("provider.endpoint");
    expect(view.exposure).toBe(BASELINE_EXPOSURE + 10);
    expect((await refusalOf(() => ledger.claim(pin, claimRequest("k1"), ADMIT))).code).toBe("KEY_USED");
  });

  it("T4n: a hook that writes to its frozen copy without catching the TypeError is ADMISSION_REFUSED with zero creates", async () => {
    const { ledger, store, pin } = await enrolled();
    const creates = store.calls.create;
    const careless: DispatchAdmit = (admission) => {
      (admission.view as { scope: string }).scope = "scope-beta";
      return DISPATCH_ADMITTED;
    };
    expect((await refusalOf(() => ledger.claim(pin, claimRequest("k1"), careless))).code).toBe("ADMISSION_REFUSED");
    expect(store.calls.create).toBe(creates);
    expect((await ledger.view(pin)).claims.length).toBe(0);
  });

  it("T4o: the admission the hook receives is deep frozen, including its arrays and attributes", async () => {
    const { ledger, pin } = await enrolled();
    let frozen = false;
    const inspect: DispatchAdmit = (admission) => {
      frozen = [
        admission,
        admission.view,
        admission.view.baseline,
        admission.view.claims,
        admission.request,
        admission.request.attributes,
      ].every((value) => Object.isFrozen(value));
      return DISPATCH_ADMITTED;
    };
    await ledger.claim(pin, claimRequest("k1"), inspect);
    expect(frozen).toBe(true);
  });

  it("T4p: the hook runs once per attempt, so a claim displaced by a rival runs it again", async () => {
    const { ledger, store, pin } = await enrolled();
    let calls = 0;
    const hook: DispatchAdmit = async ({ view }): Promise<typeof DISPATCH_ADMITTED> => {
      calls += 1;
      if (calls === 1) {
        const seq = view.headSeq + 1;
        store.inner.putForeign(BUCKET, objectFor(SCOPE, seq), claimBytes(await headShaOf(store, view), seq, { key: "rival-key" }));
      }
      return DISPATCH_ADMITTED;
    };
    expect((await ledger.claim(pin, claimRequest("k-ours"), hook)).seq).toBe(2);
    expect(calls).toBe(2);
  });
});

describe("T5: concurrency in one process", () => {
  it("T5a: eight racers on one key yield one ticket and seven KEY_USED", async () => {
    const { ledger, pin } = await enrolled();
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => ledger.claim(pin, claimRequest("same-key"), ADMIT)),
    );
    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const codes = results.flatMap((result) => (result.status === "rejected" ? [codeOf(result.reason)] : []));
    expect(fulfilled.length).toBe(1);
    expect(codes.length).toBe(7);
    expect(codes.every((code) => code === "KEY_USED")).toBe(true);
    expect((await ledger.view(pin)).claims.length).toBe(1);
  });

  it("T5b: eight racers on distinct keys land at contiguous seqs", async () => {
    const { ledger, pin } = await enrolled();
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, index) => ledger.claim(pin, claimRequest(`key-${index}`), ADMIT)),
    );
    expect(results.map((ticket) => ticket.seq).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    const view = await ledger.view(pin);
    expect(view.claims.length).toBe(8);
    expect(view.exposure).toBe(BASELINE_EXPOSURE + 80);
  });

  it("T5c: a competitor placed between the snapshot and our create wins the slot; our claim lands at the next seq", async () => {
    const { ledger, store, pin } = await enrolled();
    let placed = false;
    const rival: DispatchAdmit = async ({ view }): Promise<typeof DISPATCH_ADMITTED> => {
      if (!placed) {
        placed = true;
        const prev = await headShaOf(store, view);
        const seq = view.headSeq + 1;
        store.inner.putForeign(BUCKET, objectFor(SCOPE, seq), claimBytes(prev, seq, { key: "rival-key" }));
      }
      return DISPATCH_ADMITTED;
    };
    const ticket = await ledger.claim(pin, claimRequest("k-ours"), rival);
    expect(ticket.seq).toBe(2);
    expect((await ledger.view(pin)).claims.map((claim) => claim.key)).toEqual(["rival-key", "k-ours"]);
  });

  it("T5d: a competitor that claims our key makes our retry KEY_USED", async () => {
    const { ledger, store, pin } = await enrolled();
    let placed = false;
    const rival: DispatchAdmit = async ({ view }): Promise<typeof DISPATCH_ADMITTED> => {
      if (!placed) {
        placed = true;
        const prev = await headShaOf(store, view);
        const seq = view.headSeq + 1;
        store.inner.putForeign(BUCKET, objectFor(SCOPE, seq), claimBytes(prev, seq, { key: "k-ours" }));
      }
      return DISPATCH_ADMITTED;
    };
    expect((await refusalOf(() => ledger.claim(pin, claimRequest("k-ours"), rival))).code).toBe("KEY_USED");
  });

  it("T5e: a competitor at every attempt with maxAttempts 1 is CONTENTION", async () => {
    const { ledger, store, pin } = await enrolled({ maxAttempts: 1 });
    const rival: DispatchAdmit = async ({ view }): Promise<typeof DISPATCH_ADMITTED> => {
      const prev = await headShaOf(store, view);
      const seq = view.headSeq + 1;
      store.inner.putForeign(BUCKET, objectFor(SCOPE, seq), claimBytes(prev, seq, { key: "rival-key" }));
      return DISPATCH_ADMITTED;
    };
    expect((await refusalOf(() => ledger.claim(pin, claimRequest("k-ours"), rival))).code).toBe("CONTENTION");
  });
});

describe("T6: separate processes over the exclusive-file store", () => {
  const LEDGER_MODULE = path.resolve(import.meta.dir, "../src/dispatch-ledger.ts");
  const STORES_MODULE = path.resolve(import.meta.dir, "dispatch-ledger-stores.ts");
  const RACER_SOURCE = `
import { DISPATCH_ADMITTED, DispatchLedger } from ${JSON.stringify(LEDGER_MODULE)};
import { ExclusiveFileDispatchLedgerStore } from ${JSON.stringify(STORES_MODULE)};
const [storeDir, genesisSha256, key, requestSha256] = process.argv.slice(2);
const ledger = new DispatchLedger({ bucket: ${JSON.stringify(BUCKET)}, store: new ExclusiveFileDispatchLedgerStore(storeDir) });
try {
  const ticket = await ledger.claim(
    { scope: ${JSON.stringify(SCOPE)}, genesisSha256 },
    { key, requestSha256, exposure: 10, unit: ${JSON.stringify(UNIT)}, attributes: { provider: "provider.endpoint" } },
    () => DISPATCH_ADMITTED,
  );
  console.log(JSON.stringify({ seq: ticket.seq }));
} catch (error) {
  const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : undefined;
  console.log(JSON.stringify(code === undefined ? { internal: String(error) } : { code }));
}
`;

  interface RacerResult {
    readonly seq?: number;
    readonly code?: string;
    readonly internal?: string;
  }

  async function runRacer(
    racerPath: string,
    storeDir: string,
    genesisSha256: string,
    request: DispatchClaimRequest,
  ): Promise<RacerResult> {
    const proc = Bun.spawn([process.execPath, racerPath, storeDir, genesisSha256, request.key, request.requestSha256], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    const lines = out.trim().split("\n");
    const result: RacerResult = JSON.parse(lines[lines.length - 1] ?? "{}");
    return result;
  }

  it("T6: two processes on one key yield one ticket and one KEY_USED; distinct keys get the next two seqs", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-ledger-procs-"));
    try {
      const storeDir = path.join(dir, "store");
      const racerPath = path.join(dir, "racer.ts");
      fs.writeFileSync(racerPath, RACER_SOURCE);
      const seed = new DispatchLedger({ bucket: BUCKET, store: new ExclusiveFileDispatchLedgerStore(storeDir) });
      const { genesisSha256: sha256 } = await seed.enroll(SCOPE, ENROLLMENT, RECORD);

      const same = await Promise.all([
        runRacer(racerPath, storeDir, sha256, claimRequest("shared-key")),
        runRacer(racerPath, storeDir, sha256, claimRequest("shared-key")),
      ]);
      expect(same.some((result) => result.internal !== undefined)).toBe(false);
      expect(same.filter((result) => result.seq !== undefined).length).toBe(1);
      expect(same.filter((result) => result.code === "KEY_USED").length).toBe(1);

      const distinct = await Promise.all([
        runRacer(racerPath, storeDir, sha256, claimRequest("alpha-key")),
        runRacer(racerPath, storeDir, sha256, claimRequest("beta-key")),
      ]);
      expect(distinct.some((result) => result.internal !== undefined)).toBe(false);
      expect(distinct.map((result) => result.seq).sort()).toEqual([2, 3]);

      const reader = new DispatchLedger({ bucket: BUCKET, store: new ExclusiveFileDispatchLedgerStore(storeDir) });
      expect((await reader.view({ scope: SCOPE, genesisSha256: sha256 })).claims.length).toBe(3);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("T7 to T9: write ambiguity", () => {
  it("T7a: a create that lands and then loses its response yields a ticket and exactly one entry", async () => {
    const { ledger, store, pin } = await enrolled();
    store.inner.failNextCreate("write-then-throw");
    expect((await ledger.claim(pin, claimRequest("k1"), ADMIT)).seq).toBe(1);
    expect((await objectsOf(store)).length).toBe(2);
  });

  it("T7b: a create that lands and then answers 412 yields a ticket", async () => {
    const { ledger, store, pin } = await enrolled();
    store.inner.failNextCreate("write-then-precondition");
    expect((await ledger.claim(pin, claimRequest("k1"), ADMIT)).seq).toBe(1);
    expect((await objectsOf(store)).length).toBe(2);
  });

  it("T7c: a 412 whose readback is empty is OUTCOME_UNKNOWN, with one create, no ticket and no retry", async () => {
    const { ledger, store, pin } = await enrolled();
    const occupy: DispatchAdmit = async ({ view }): Promise<typeof DISPATCH_ADMITTED> => {
      const seq = view.headSeq + 1;
      store.inner.putForeign(BUCKET, objectFor(SCOPE, seq), claimBytes(await headShaOf(store, view), seq, { key: "occupant" }));
      // The occupant is deleted after our create fails and before our readback reads the slot.
      store.beforeReadLive.push(() => store.inner.deleteLive(BUCKET, objectFor(SCOPE, seq)));
      return DISPATCH_ADMITTED;
    };
    store.createFailures.push(new DispatchLedgerStoreError("precondition-failed", "slot occupied"));
    const creates = store.calls.create;
    expect((await refusalOf(() => ledger.claim(pin, claimRequest("k1"), occupy))).code).toBe("OUTCOME_UNKNOWN");
    expect(store.calls.create - creates).toBe(1);
  });

  it("T7d: a rival deleted before our create lands at its slot; the post-create read refuses LEDGER_INVALID with no ticket", async () => {
    const { ledger, store, pin } = await enrolled();
    const rivalThenDelete: DispatchAdmit = async ({ view }): Promise<typeof DISPATCH_ADMITTED> => {
      const seq = view.headSeq + 1;
      store.inner.putForeign(BUCKET, objectFor(SCOPE, seq), claimBytes(await headShaOf(store, view), seq, { key: "k1" }));
      store.inner.deleteLive(BUCKET, objectFor(SCOPE, seq));
      return DISPATCH_ADMITTED;
    };
    const creates = store.calls.create;
    expect((await refusalOf(() => ledger.claim(pin, claimRequest("k1"), rivalThenDelete))).code).toBe("LEDGER_INVALID");
    expect(store.calls.create - creates).toBe(1);
    expect((await refusalOf(() => ledger.view(pin))).code).toBe("LEDGER_INVALID");
  });

  it("T7e: a queued unavailable create whose slot is emptied before the readback refuses LEDGER_INVALID after the retry", async () => {
    const { ledger, store, pin } = await enrolled();
    const rivalThenUnavailable: DispatchAdmit = async ({ view }): Promise<typeof DISPATCH_ADMITTED> => {
      const seq = view.headSeq + 1;
      store.inner.putForeign(BUCKET, objectFor(SCOPE, seq), claimBytes(await headShaOf(store, view), seq, { key: "rival" }));
      store.createFailures.push(new DispatchLedgerStoreError("unavailable", "timeout"));
      store.beforeReadLive.push(() => store.inner.deleteLive(BUCKET, objectFor(SCOPE, seq)));
      return DISPATCH_ADMITTED;
    };
    const creates = store.calls.create;
    expect((await refusalOf(() => ledger.claim(pin, claimRequest("k1"), rivalThenUnavailable))).code).toBe("LEDGER_INVALID");
    expect(store.calls.create - creates).toBe(2);
  });

  it("T7f: a landed write that is deleted before its retry is reinstated by the identical twin, and yields a ticket", async () => {
    const { ledger, store, pin } = await enrolled();
    store.inner.failNextCreate("write-then-throw");
    store.beforeReadLive.push(() => store.inner.deleteLive(BUCKET, objectFor(SCOPE, 1)));
    const creates = store.calls.create;
    const ticket = await ledger.claim(pin, claimRequest("k1"), ADMIT);
    expect(ticket.seq).toBe(1);
    expect(store.calls.create - creates).toBe(2);
    expect(ticket.sha256).toBe(shaBytes(await bytesOf(store, objectFor(SCOPE, 1))));
    expect((await ledger.view(pin)).claims.map((claim) => claim.key)).toEqual(["k1"]);
  });

  it("T7g: a versioned delete of a rival during admission leaves the post-create read refusing LEDGER_INVALID, with no ticket", async () => {
    const store = new OverrideStore(
      new MemoryDispatchLedgerStore({ versioning: true, softDelete: false, reportRetainsDeleted: true }),
    );
    const { ledger, pin } = await enrolledOn(store);
    const rivalThenVersionedDelete: DispatchAdmit = async ({ view }): Promise<typeof DISPATCH_ADMITTED> => {
      const seq = view.headSeq + 1;
      store.inner.putForeign(BUCKET, objectFor(SCOPE, seq), claimBytes(await headShaOf(store, view), seq, { key: "k1" }));
      store.inner.deleteLive(BUCKET, objectFor(SCOPE, seq));
      return DISPATCH_ADMITTED;
    };
    const creates = store.calls.create;
    expect((await refusalOf(() => ledger.claim(pin, claimRequest("k1"), rivalThenVersionedDelete))).code).toBe("LEDGER_INVALID");
    expect(store.calls.create - creates).toBe(1);
    expect((await refusalOf(() => ledger.view(pin))).code).toBe("LEDGER_INVALID");
  });

  it("T7h: a claimed head versioned-deleted during admission of the next claim refuses it with no ticket", async () => {
    const { ledger, store, pin } = await enrolled();
    await ledger.claim(pin, claimRequest("k1"), ADMIT);
    const deleteHead: DispatchAdmit = () => {
      store.inner.deleteLive(BUCKET, objectFor(SCOPE, 1));
      return DISPATCH_ADMITTED;
    };
    const creates = store.calls.create;
    expect((await refusalOf(() => ledger.claim(pin, claimRequest("k2"), deleteHead))).code).toBe("LEDGER_INVALID");
    expect(store.calls.create - creates).toBe(1);
    expect((await refusalOf(() => ledger.view(pin))).code).toBe("LEDGER_INVALID");
  });

  it("T8a: three failures before any write land once, after four creates", async () => {
    const { ledger, store, pin } = await enrolled();
    const creates = store.calls.create;
    for (let i = 0; i < 3; i++) store.createFailures.push(new DispatchLedgerStoreError("unavailable", "timeout"));
    expect((await ledger.claim(pin, claimRequest("k1"), ADMIT)).seq).toBe(1);
    expect(store.calls.create - creates).toBe(4);
    expect((await objectsOf(store)).length).toBe(2);
  });

  it("T8b: a failed create whose readback is unreadable is OUTCOME_UNKNOWN, with no ticket and no resend", async () => {
    const { ledger, store, pin } = await enrolled();
    const creates = store.calls.create;
    store.inner.failNextCreate("throw-then-readLive-fails");
    expect((await refusalOf(() => ledger.claim(pin, claimRequest("k1"), ADMIT))).code).toBe("OUTCOME_UNKNOWN");
    expect(store.calls.create - creates).toBe(1);
    expect((await objectsOf(store)).length).toBe(1);
  });

  it("T9: a create into a missing bucket is STORAGE_UNAVAILABLE with zero readbacks", async () => {
    const { ledger, store, pin } = await enrolled();
    store.createFailures.push(new DispatchLedgerStoreError("bucket-missing", "no bucket"));
    const readLives = store.calls.readLive;
    expect((await refusalOf(() => ledger.claim(pin, claimRequest("k1"), ADMIT))).code).toBe("STORAGE_UNAVAILABLE");
    expect(store.calls.readLive).toBe(readLives);
  });
});

describe("T10: storage errors on reads", () => {
  it("T10a: an unavailable listing is STORAGE_UNAVAILABLE with zero creates", async () => {
    const { ledger, store, pin } = await enrolled();
    const creates = store.calls.create;
    store.inner.failNextList("unavailable");
    expect((await refusalOf(() => ledger.claim(pin, claimRequest("k1"), ADMIT))).code).toBe("STORAGE_UNAVAILABLE");
    expect(store.calls.create).toBe(creates);
  });

  it("T10b: a listing reporting a missing bucket is STORAGE_UNAVAILABLE and names the bucket", async () => {
    const { ledger, store, pin } = await enrolled();
    store.inner.failNextList("bucket-missing");
    const refusal = await refusalOf(() => ledger.view(pin));
    expect(refusal.code).toBe("STORAGE_UNAVAILABLE");
    expect(refusal.message).toContain(BUCKET);
  });

  it("T10c: a read returning null after the listing is LEDGER_INVALID", async () => {
    const { ledger, store, pin } = await enrolled();
    await ledger.claim(pin, claimRequest("k1"), ADMIT);
    const tail = (await objectsOf(store)).find((object) => object.name === objectFor(SCOPE, 1));
    if (!tail) throw new Error("expected the tail object");
    store.inner.nullReadOf(BUCKET, tail.name, tail.generation);
    expect((await refusalOf(() => ledger.view(pin))).code).toBe("LEDGER_INVALID");
  });

  it("T10d: an unavailable read is STORAGE_UNAVAILABLE", async () => {
    const { ledger, store, pin } = await enrolled();
    store.readError = new DispatchLedgerStoreError("unavailable", "read timeout");
    expect((await refusalOf(() => ledger.view(pin))).code).toBe("STORAGE_UNAVAILABLE");
  });

  it("T10e: a head soft-deleted between its listing and its pinned read is LEDGER_INVALID through the null read", async () => {
    const { ledger, store, pin } = await enrolled();
    await ledger.claim(pin, claimRequest("k1"), ADMIT);
    store.afterList.push(async () => {
      store.inner.deleteLive(BUCKET, objectFor(SCOPE, 1));
      const noncurrent = (await objectsOf(store)).find((object) => object.name === objectFor(SCOPE, 1) && object.state === "noncurrent");
      if (!noncurrent) throw new Error("expected a noncurrent head");
      store.inner.deleteNoncurrent(BUCKET, objectFor(SCOPE, 1), noncurrent.generation);
    });
    const refusal = await refusalOf(() => ledger.view(pin));
    expect(refusal.code).toBe("LEDGER_INVALID");
    expect(refusal.message).toContain("changed after listing");
  });

  it("T10f: a head soft-deleted between a claim's listing and its read refuses the claim with zero creates", async () => {
    const { ledger, store, pin } = await enrolled();
    await ledger.claim(pin, claimRequest("k1"), ADMIT);
    store.afterList.push(async () => {
      store.inner.deleteLive(BUCKET, objectFor(SCOPE, 1));
      const noncurrent = (await objectsOf(store)).find((object) => object.name === objectFor(SCOPE, 1) && object.state === "noncurrent");
      if (!noncurrent) throw new Error("expected a noncurrent head");
      store.inner.deleteNoncurrent(BUCKET, objectFor(SCOPE, 1), noncurrent.generation);
    });
    const creates = store.calls.create;
    expect((await refusalOf(() => ledger.claim(pin, claimRequest("k2"), ADMIT))).code).toBe("LEDGER_INVALID");
    expect(store.calls.create).toBe(creates);
  });
});

describe("T11: integrity of the stored chain", () => {
  it("T11a: a store that stops retaining deletions refuses view and claim with STORAGE_NOT_DURABLE", async () => {
    const { ledger, store, pin } = await enrolled();
    await ledger.claim(pin, claimRequest("k1"), ADMIT);
    store.retainsDeletedOverride = false;
    expect((await refusalOf(() => ledger.view(pin))).code).toBe("STORAGE_NOT_DURABLE");
    const creates = store.calls.create;
    expect((await refusalOf(() => ledger.claim(pin, claimRequest("k2"), ADMIT))).code).toBe("STORAGE_NOT_DURABLE");
    expect(store.calls.create).toBe(creates);
  });

  it("T11b: a soft-deleted tail with no live twin is refused, and claiming its key writes nothing", async () => {
    const { ledger, store, pin } = await enrolled();
    await ledger.claim(pin, claimRequest("k1"), ADMIT);
    store.inner.deleteLive(BUCKET, objectFor(SCOPE, 1));
    const noncurrent = (await objectsOf(store)).find((object) => object.name === objectFor(SCOPE, 1) && object.state === "noncurrent");
    if (!noncurrent) throw new Error("expected a noncurrent tail");
    store.inner.deleteNoncurrent(BUCKET, objectFor(SCOPE, 1), noncurrent.generation);
    expect((await objectsOf(store)).some((object) => object.name === objectFor(SCOPE, 1) && object.state === "soft-deleted")).toBe(true);
    expect((await refusalOf(() => ledger.view(pin))).code).toBe("LEDGER_INVALID");
    const creates = store.calls.create;
    expect((await refusalOf(() => ledger.claim(pin, claimRequest("k1"), ADMIT))).code).toBe("LEDGER_INVALID");
    expect(store.calls.create).toBe(creates);
  });

  it("T11c: the same tail restored with identical bytes passes, and its key stays used", async () => {
    const { ledger, store, pin } = await enrolled();
    await ledger.claim(pin, claimRequest("k1"), ADMIT);
    const name = objectFor(SCOPE, 1);
    store.inner.deleteLive(BUCKET, name);
    const noncurrent = (await objectsOf(store)).find((object) => object.name === name && object.state === "noncurrent");
    if (!noncurrent) throw new Error("expected a noncurrent tail");
    store.inner.deleteNoncurrent(BUCKET, name, noncurrent.generation);
    const deleted = (await objectsOf(store)).find((object) => object.name === name && object.state === "soft-deleted");
    if (!deleted) throw new Error("expected a soft-deleted tail");
    store.inner.restore(BUCKET, name, deleted.generation);
    expect((await ledger.view(pin)).headSeq).toBe(1);
    expect((await refusalOf(() => ledger.claim(pin, claimRequest("k1"), ADMIT))).code).toBe("KEY_USED");
  });

  it("T11d: a head overwritten by a well-formed claim with the correct prevSha256 is refused", async () => {
    const { ledger, store, pin } = await enrolled();
    await ledger.claim(pin, claimRequest("k1"), ADMIT);
    store.inner.overwrite(BUCKET, objectFor(SCOPE, 1), claimBytes(pin.genesisSha256, 1, { key: "forged" }));
    expect((await refusalOf(() => ledger.view(pin))).code).toBe("LEDGER_INVALID");
    const creates = store.calls.create;
    expect((await refusalOf(() => ledger.claim(pin, claimRequest("k2"), ADMIT))).code).toBe("LEDGER_INVALID");
    expect(store.calls.create).toBe(creates);
  });

  it("T11e: with a versioning-only store, a noncurrent tail is refused", async () => {
    const store = new OverrideStore(
      new MemoryDispatchLedgerStore({ versioning: true, softDelete: false, reportRetainsDeleted: true }),
    );
    const { ledger, pin } = await enrolledOn(store);
    await ledger.claim(pin, claimRequest("k1"), ADMIT);
    store.inner.deleteLive(BUCKET, objectFor(SCOPE, 1));
    expect((await refusalOf(() => ledger.view(pin))).code).toBe("LEDGER_INVALID");
  });

  it("T11e: with a versioning-only store, an overwritten head is refused", async () => {
    const store = new OverrideStore(
      new MemoryDispatchLedgerStore({ versioning: true, softDelete: false, reportRetainsDeleted: true }),
    );
    const { ledger, pin } = await enrolledOn(store);
    await ledger.claim(pin, claimRequest("k1"), ADMIT);
    store.inner.overwrite(BUCKET, objectFor(SCOPE, 1), claimBytes(pin.genesisSha256, 1, { key: "forged" }));
    expect((await refusalOf(() => ledger.view(pin))).code).toBe("LEDGER_INVALID");
  });

  it("T11f: two consecutive interior deletions are refused", async () => {
    const { ledger, store, pin } = await enrolled();
    await ledger.claim(pin, claimRequest("k1"), ADMIT);
    await ledger.claim(pin, claimRequest("k2"), ADMIT);
    await ledger.claim(pin, claimRequest("k3"), ADMIT);
    store.inner.deleteLive(BUCKET, objectFor(SCOPE, 1));
    store.inner.deleteLive(BUCKET, objectFor(SCOPE, 2));
    expect((await refusalOf(() => ledger.view(pin))).code).toBe("LEDGER_INVALID");
  });

  it("refuses an interior gap even after deleted versions expire", async () => {
    const store = new OverrideStore(
      new MemoryDispatchLedgerStore({ versioning: false, softDelete: false, reportRetainsDeleted: true }),
    );
    const { ledger, pin } = await enrolledOn(store);
    await ledger.claim(pin, claimRequest("k1"), ADMIT);
    await ledger.claim(pin, claimRequest("k2"), ADMIT);
    await ledger.claim(pin, claimRequest("k3"), ADMIT);
    store.inner.deleteLive(BUCKET, objectFor(SCOPE, 1));
    store.inner.deleteLive(BUCKET, objectFor(SCOPE, 2));
    expect((await refusalOf(() => ledger.view(pin))).code).toBe("LEDGER_INVALID");
  });

  it("T11f: a deleted genesis and seq 1, with seq 2 and later live, is refused", async () => {
    const { ledger, store, pin } = await enrolled();
    await ledger.claim(pin, claimRequest("k1"), ADMIT);
    await ledger.claim(pin, claimRequest("k2"), ADMIT);
    store.inner.deleteLive(BUCKET, objectFor(SCOPE, 0));
    store.inner.deleteLive(BUCKET, objectFor(SCOPE, 1));
    expect((await refusalOf(() => ledger.view(pin))).code).toBe("LEDGER_INVALID");
  });

  it("T11g: a foreign object under the scope prefix is refused", async () => {
    const { ledger, store, pin } = await enrolled();
    store.inner.putForeign(BUCKET, `${prefixFor(SCOPE)}notes.json`, encoder.encode("{}"));
    expect((await refusalOf(() => ledger.view(pin))).code).toBe("LEDGER_INVALID");
  });

  const tampers: Array<[string, (genesis: string) => Uint8Array]> = [
    ["a prevSha256 that does not chain", () => claimBytes(sha("not-the-genesis"), 1)],
    ["a seq field that disagrees with its name", (genesis) => claimBytes(genesis, 1, { seq: 2 })],
    ["a scope field that names another scope", (genesis) => claimBytes(genesis, 1, { scope: "scope-beta" })],
    ["a unit that differs from the genesis", (genesis) => claimBytes(genesis, 1, { unit: "usd-1e-9" })],
    ["an extra key", (genesis) => claimBytes(genesis, 1, { extra: "x" })],
    ["zero exposure", (genesis) => claimBytes(genesis, 1, { exposure: 0 })],
    ["a key reusing a baseline key", (genesis) => claimBytes(genesis, 1, { key: "base-1" })],
    ["a timestamp that is not ISO 8601", (genesis) => claimBytes(genesis, 1, { at: "yesterday" })],
    ["a short nonce", (genesis) => claimBytes(genesis, 1, { nonce: "abcd" })],
    ["a request digest that is not hex", (genesis) => claimBytes(genesis, 1, { requestSha256: "zz" })],
    ["the v1 schema", (genesis) => claimBytes(genesis, 1, { schema: "backlot.dispatch-ledger.entry.v1" })],
    ["an invalid attribute name", (genesis) => claimBytes(genesis, 1, { attributes: { "1bad": "x" } })],
    [
      "non-canonical whitespace",
      (genesis) => encoder.encode(JSON.stringify(JSON.parse(canonicalText(claimFields(genesis, 1))), null, 2)),
    ],
  ];
  for (const [label, make] of tampers) {
    it(`T11h: a live entry with ${label} is refused by view and by claim, with zero creates`, async () => {
      const { ledger, store, pin } = await enrolled();
      store.inner.putForeign(BUCKET, objectFor(SCOPE, 1), make(pin.genesisSha256));
      expect((await refusalOf(() => ledger.view(pin))).code).toBe("LEDGER_INVALID");
      const creates = store.calls.create;
      expect((await refusalOf(() => ledger.claim(pin, claimRequest("fresh-key"), ADMIT))).code).toBe("LEDGER_INVALID");
      expect(store.calls.create).toBe(creates);
    });
  }

  it("T11i: a release entry at the next seq is refused", async () => {
    const { ledger, store, pin } = await enrolled();
    store.inner.putForeign(BUCKET, objectFor(SCOPE, 1), releaseBytes(pin.genesisSha256));
    expect((await refusalOf(() => ledger.view(pin))).code).toBe("LEDGER_INVALID");
  });

  it("T11 checksum: a listed checksum that differs from the bytes read is refused", async () => {
    const { ledger, store, pin } = await enrolled();
    await ledger.claim(pin, claimRequest("k1"), ADMIT);
    store.tamperedRead = claimBytes(pin.genesisSha256, 1, { key: "k1" });
    expect((await refusalOf(() => ledger.view(pin))).code).toBe("LEDGER_INVALID");
  });

  it("T11j RESIDUAL, not closed: a store that reports retention but keeps nothing hides a tail deletion", async () => {
    const store = new OverrideStore(
      new MemoryDispatchLedgerStore({ versioning: false, softDelete: false, reportRetainsDeleted: true }),
    );
    const { ledger, pin } = await enrolledOn(store);
    await ledger.claim(pin, claimRequest("k1"), ADMIT);
    await ledger.claim(pin, claimRequest("k2"), ADMIT);
    store.inner.deleteLive(BUCKET, objectFor(SCOPE, 2));
    const view = await ledger.view(pin);
    expect(view.headSeq).toBe(1);
    expect(view.exposure).toBe(BASELINE_EXPOSURE + 10);
    // The lost claim can be made again. Closing this gap is the job of bucket controls, not of this module.
    expect((await ledger.claim(pin, claimRequest("k2"), ADMIT)).seq).toBe(2);
  });
});

describe("T12: no release surface", () => {

  it("T12: no DispatchLedger method name names a release, abandon, settle or delete", () => {
    const names = Object.getOwnPropertyNames(DispatchLedger.prototype);
    expect(names.some((name) => /release|abandon|settle|delete/i.test(name))).toBe(false);
  });
});

describe("T13: validation before any I/O", () => {
  const cases: Array<[string, (ledger: DispatchLedger, pin: DispatchLedgerPin) => Promise<unknown>]> = [
    ["a scope with spaces", (ledger) => ledger.view({ scope: "bad scope!", genesisSha256: PIN_SHA })],
    ["a short pin digest", (ledger) => ledger.view({ scope: SCOPE, genesisSha256: "abc" })],
    ["an empty inspect scope", (ledger) => ledger.inspect("")],
    ["an empty key", (ledger, pin) => ledger.claim(pin, { ...claimRequest("ok"), key: "" }, ADMIT)],
    ["a key with a space", (ledger, pin) => ledger.claim(pin, { ...claimRequest("ok"), key: "has space" }, ADMIT)],
    ["a bad request digest", (ledger, pin) => ledger.claim(pin, { ...claimRequest("ok"), requestSha256: "XYZ" }, ADMIT)],
    ["an upper-case unit", (ledger, pin) => ledger.claim(pin, { ...claimRequest("ok"), unit: "USD" }, ADMIT)],
    ["a negative exposure", (ledger, pin) => ledger.claim(pin, { ...claimRequest("ok"), exposure: -1 }, ADMIT)],
    ["a fractional exposure", (ledger, pin) => ledger.claim(pin, { ...claimRequest("ok"), exposure: 1.5 }, ADMIT)],
    ["a NaN exposure", (ledger, pin) => ledger.claim(pin, { ...claimRequest("ok"), exposure: Number.NaN }, ADMIT)],
    [
      "an unsafe exposure",
      (ledger, pin) => ledger.claim(pin, { ...claimRequest("ok"), exposure: Number.MAX_SAFE_INTEGER + 1 }, ADMIT),
    ],
    [
      "an attribute name starting with a digit",
      (ledger, pin) => ledger.claim(pin, { ...claimRequest("ok"), attributes: { "1bad": "x" } }, ADMIT),
    ],
    [
      "an attribute value with a control character",
      (ledger, pin) => ledger.claim(pin, { ...claimRequest("ok"), attributes: { provider: "a\u0007b" } }, ADMIT),
    ],
    [
      "an attribute value too long",
      (ledger, pin) => ledger.claim(pin, { ...claimRequest("ok"), attributes: { provider: "x".repeat(257) } }, ADMIT),
    ],
    [
      "seventeen attributes",
      (ledger, pin) =>
        ledger.claim(
          pin,
          {
            ...claimRequest("ok"),
            attributes: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`f${i}`, "x"])),
          },
          ADMIT,
        ),
    ],
    ["a non-function admit", (ledger, pin) => ledger.claim(pin, claimRequest("ok"), 42 as unknown as DispatchAdmit)],
    ["an enroll with a bad scope", (ledger) => ledger.enroll("bad scope!", ENROLLMENT, RECORD)],
  ];
  for (const [label, run] of cases) {
    it(`T13: ${label} is INVALID_INPUT with zero store calls`, async () => {
      const { ledger, store, pin } = await enrolled();
      const before = portCalls(store);
      expect((await refusalOf(() => run(ledger, pin))).code).toBe("INVALID_INPUT");
      expect(portCalls(store)).toBe(before);
    });
  }
});

describe("T14: configuration", () => {
  it("T14: a missing or blank ledger bucket is STORAGE_NOT_DURABLE, and BACKLOT_STORAGE_BUCKET is ignored", () => {
    const envs: Array<Record<string, string | undefined>> = [
      {},
      { [DISPATCH_LEDGER_BUCKET_ENV]: "" },
      { [DISPATCH_LEDGER_BUCKET_ENV]: "   " },
      { BACKLOT_STORAGE_BUCKET: "artifact-bucket" },
    ];
    for (const env of envs) {
      expect(refusalSync(() => configuredDispatchLedger(env)).code).toBe("STORAGE_NOT_DURABLE");
    }
  });

  it("T14: the factory uses the GCS store and takes its bucket only from the ledger variable", () => {
    const ledger = configuredDispatchLedger({
      BACKLOT_STORAGE_BUCKET: "artifact-bucket",
      [DISPATCH_LEDGER_BUCKET_ENV]: "ledger-bucket",
    });
    expect(ledger.bucket).toBe("ledger-bucket");
    // The store is private by design. Reading the field is the only way to check that the factory wired the GCS store.
    const wiring: { readonly store: unknown } = ledger as unknown as { readonly store: unknown };
    expect(wiring.store).toBeInstanceOf(GcsDispatchLedgerStore);
  });
});

/** Replaces the store's create so the next create writes other bytes into the slot, then returns success. */
function otherBytesOnNextCreate(store: OverrideStore): void {
  const create = store.create.bind(store);
  let armed = true;
  store.create = (bucket: string, name: string, bytes: Uint8Array) => {
    if (!armed) return create(bucket, name, bytes);
    armed = false;
    return create(bucket, name, encoder.encode(`${decoder.decode(bytes)} `));
  };
}

describe("E: pin recorder", () => {
  it("E1: the recorder sees the pin before any create, and the pin is the stored genesis digest", async () => {
    const store = durable();
    const ledger = new DispatchLedger({ bucket: BUCKET, store });
    const seen: Array<{ readonly pin: DispatchRecordedPin; readonly creates: number; readonly frozen: boolean }> = [];
    const record: DispatchRecordPin = (pin) => {
      seen.push({ pin, creates: store.calls.create, frozen: Object.isFrozen(pin) });
      return DISPATCH_PIN_RECORDED;
    };
    const pin = await ledger.enroll(SCOPE, ENROLLMENT, record);
    expect(seen.length).toBe(1);
    expect(seen[0]?.creates).toBe(0);
    expect(seen[0]?.frozen).toBe(true);
    expect(seen[0]?.pin).toEqual({ bucket: BUCKET, scope: SCOPE, genesisSha256: pin.genesisSha256 });
    expect(pin.genesisSha256).toBe(shaBytes(await bytesOf(store, objectFor(SCOPE, 0))));
  });

  it("E2: a recorder that throws, rejects, or does not return the sentinel refuses PIN_NOT_RECORDED with zero creates and no pending", async () => {
    const recorders: Array<[string, DispatchRecordPin]> = [
      ["throws", () => { throw new Error("disk full"); }],
      ["rejects", (async () => { throw new Error("disk full"); }) as unknown as DispatchRecordPin],
      ["returns true", (() => true) as unknown as DispatchRecordPin],
      ["returns undefined", (() => undefined) as unknown as DispatchRecordPin],
      ["resolves another symbol", (async () => Symbol("other")) as unknown as DispatchRecordPin],
    ];
    for (const [label, record] of recorders) {
      const store = durable();
      const ledger = new DispatchLedger({ bucket: BUCKET, store });
      const refusal = await refusalOf(() => ledger.enroll(SCOPE, ENROLLMENT, record));
      expect(refusal.code, label).toBe("PIN_NOT_RECORDED");
      expect(refusal.pending, label).toBeUndefined();
      expect(store.calls.create, label).toBe(0);
      expect((await objectsOf(store)).length, label).toBe(0);
    }
  });

  it("E2b: a recorder that is not a function is INVALID_INPUT with zero store calls", async () => {
    const store = durable();
    const ledger = new DispatchLedger({ bucket: BUCKET, store });
    const refusal = await refusalOf(() => ledger.enroll(SCOPE, ENROLLMENT, 42 as unknown as DispatchRecordPin));
    expect(refusal.code).toBe("INVALID_INPUT");
    expect(portCalls(store)).toBe(0);
  });

  it("E3: a create that lands and then loses the post-create read refuses STORAGE_UNAVAILABLE with pending, and the recorded pin views cleanly with zero creates", async () => {
    const store = durable();
    const ledger = new DispatchLedger({ bucket: BUCKET, store });
    const recorded: DispatchRecordedPin[] = [];
    const record: DispatchRecordPin = (pin) => {
      recorded.push(pin);
      store.inner.failNextList("unavailable");
      return DISPATCH_PIN_RECORDED;
    };
    const refusal = await refusalOf(() => ledger.enroll(SCOPE, ENROLLMENT, record));
    expect(refusal.code).toBe("STORAGE_UNAVAILABLE");
    const pin = recorded[0];
    if (!pin) throw new Error("expected the pin to be recorded");
    expect(refusal.pending).toEqual({ object: objectFor(SCOPE, 0), seq: 0, sha256: pin.genesisSha256 });
    expect(store.calls.create).toBe(1);
    const fresh = new DispatchLedger({ bucket: BUCKET, store });
    expect((await fresh.view({ scope: pin.scope, genesisSha256: pin.genesisSha256 })).headSeq).toBe(0);
    expect(store.calls.create).toBe(1);
  });

  it("E4: a create whose slot cannot be read back refuses OUTCOME_UNKNOWN with pending, and the recorded pin views LEDGER_INVALID", async () => {
    const store = durable();
    const ledger = new DispatchLedger({ bucket: BUCKET, store });
    const recorded: DispatchRecordedPin[] = [];
    store.inner.failNextCreate("throw-then-readLive-fails");
    const refusal = await refusalOf(() =>
      ledger.enroll(SCOPE, ENROLLMENT, (pin) => {
        recorded.push(pin);
        return DISPATCH_PIN_RECORDED;
      }),
    );
    expect(refusal.code).toBe("OUTCOME_UNKNOWN");
    const pin = recorded[0];
    if (!pin) throw new Error("expected the pin to be recorded");
    expect(refusal.pending).toEqual({ object: objectFor(SCOPE, 0), seq: 0, sha256: pin.genesisSha256 });
    expect((await refusalOf(() => ledger.view({ scope: pin.scope, genesisSha256: pin.genesisSha256 }))).code).toBe(
      "LEDGER_INVALID",
    );
  });

  it("E5: with a create-once recorder, a purged scope cannot be re-enrolled, so the old genesis never validates a new one", async () => {
    const store = new OverrideStore(
      new MemoryDispatchLedgerStore({ versioning: false, softDelete: false, reportRetainsDeleted: true }),
    );
    const ledger = new DispatchLedger({ bucket: BUCKET, store });
    const authority = new Map<string, DispatchRecordedPin>();
    const createOnce: DispatchRecordPin = (pin) => {
      if (authority.has(pin.scope)) throw new Error(`scope ${pin.scope} already has a recorded pin`);
      authority.set(pin.scope, pin);
      return DISPATCH_PIN_RECORDED;
    };
    const oldPin = await ledger.enroll(SCOPE, ENROLLMENT, createOnce);
    await ledger.claim(oldPin, claimRequest("k1"), ADMIT);
    store.inner.deleteLive(BUCKET, objectFor(SCOPE, 1));
    store.inner.deleteLive(BUCKET, objectFor(SCOPE, 0));
    const creates = store.calls.create;
    expect((await refusalOf(() => ledger.enroll(SCOPE, ENROLLMENT, createOnce))).code).toBe("PIN_NOT_RECORDED");
    expect(store.calls.create).toBe(creates);
    expect((await refusalOf(() => ledger.view(oldPin))).code).toBe("LEDGER_INVALID");
    expect((await objectsOf(store)).length).toBe(0);
  });
});

describe("E6: pin recorder across a crash, in separate processes", () => {
  const LEDGER_MODULE = path.resolve(import.meta.dir, "../src/dispatch-ledger.ts");
  const STORES_MODULE = path.resolve(import.meta.dir, "dispatch-ledger-stores.ts");
  const ENROLL_CHILD = `
import * as fs from "node:fs";
import { DISPATCH_PIN_RECORDED, DispatchLedger } from ${JSON.stringify(LEDGER_MODULE)};
import { ExclusiveFileDispatchLedgerStore } from ${JSON.stringify(STORES_MODULE)};
const [storeDir, pinFile, crash] = process.argv.slice(2);
const real = new ExclusiveFileDispatchLedgerStore(storeDir);
const store = {
  list: (bucket, prefix) => real.list(bucket, prefix),
  read: (bucket, name, generation) => real.read(bucket, name, generation),
  readLive: (bucket, name) => real.readLive(bucket, name),
  create: async (bucket, name, bytes) => {
    await real.create(bucket, name, bytes);
    if (crash === "after-create") process.exit(137);
  },
};
const record = (pin) => {
  const fd = fs.openSync(pinFile, "wx");
  fs.writeSync(fd, JSON.stringify(pin));
  fs.fsyncSync(fd);
  fs.closeSync(fd);
  if (crash === "before-create") process.exit(137);
  return DISPATCH_PIN_RECORDED;
};
const ledger = new DispatchLedger({ bucket: ${JSON.stringify(BUCKET)}, store });
await ledger.enroll(${JSON.stringify(SCOPE)}, ${JSON.stringify(ENROLLMENT)}, record);
`;

  /** A create-once recorder in this process: the pin file is created exclusively and fsynced before the sentinel. */
  function recordOnce(pinFile: string): DispatchRecordPin {
    return (pin) => {
      const fd = fs.openSync(pinFile, "wx");
      fs.writeSync(fd, JSON.stringify(pin));
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      return DISPATCH_PIN_RECORDED;
    };
  }

  async function runEnrollChild(childPath: string, storeDir: string, pinFile: string, crash: string): Promise<number | null> {
    const proc = Bun.spawn([process.execPath, childPath, storeDir, pinFile, crash], {
      stdout: "ignore",
      stderr: "pipe",
    });
    const stderr = await new Response(proc.stderr).text();
    await proc.exited;
    expect(stderr).toBe("");
    return proc.exitCode;
  }

  it("E6a: a crash after the create lands leaves one object; the recorded pin views cleanly and re-enrollment refuses", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-ledger-enroll-"));
    try {
      const storeDir = path.join(dir, "store");
      const pinFile = path.join(dir, "pin.json");
      const childPath = path.join(dir, "enroll-child.ts");
      fs.writeFileSync(childPath, ENROLL_CHILD);
      expect(await runEnrollChild(childPath, storeDir, pinFile, "after-create")).toBe(137);
      const recorded = JSON.parse(fs.readFileSync(pinFile, "utf8")) as DispatchRecordedPin;
      const store = new ExclusiveFileDispatchLedgerStore(storeDir);
      const ledger = new DispatchLedger({ bucket: BUCKET, store });
      expect((await ledger.view({ scope: recorded.scope, genesisSha256: recorded.genesisSha256 })).headSeq).toBe(0);
      expect((await store.list(BUCKET, prefixFor(SCOPE))).objects.length).toBe(1);
      const refusal = await refusalOf(() => ledger.enroll(SCOPE, ENROLLMENT, recordOnce(pinFile)));
      expect(refusal.code).toBe("SCOPE_ALREADY_ENROLLED");
      expect((await store.list(BUCKET, prefixFor(SCOPE))).objects.length).toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("E6b: a crash after the recorder and before the create leaves the pin with no objects; re-enrollment is refused by the recorder with zero creates", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-ledger-enroll-"));
    try {
      const storeDir = path.join(dir, "store");
      const pinFile = path.join(dir, "pin.json");
      const childPath = path.join(dir, "enroll-child.ts");
      fs.writeFileSync(childPath, ENROLL_CHILD);
      expect(await runEnrollChild(childPath, storeDir, pinFile, "before-create")).toBe(137);
      const recorded = JSON.parse(fs.readFileSync(pinFile, "utf8")) as DispatchRecordedPin;
      const store = new ExclusiveFileDispatchLedgerStore(storeDir);
      const ledger = new DispatchLedger({ bucket: BUCKET, store });
      expect((await refusalOf(() => ledger.view({ scope: recorded.scope, genesisSha256: recorded.genesisSha256 }))).code).toBe(
        "LEDGER_INVALID",
      );
      const refusal = await refusalOf(() => ledger.enroll(SCOPE, ENROLLMENT, recordOnce(pinFile)));
      expect(refusal.code).toBe("PIN_NOT_RECORDED");
      expect(refusal.pending).toBeUndefined();
      expect((await store.list(BUCKET, prefixFor(SCOPE))).objects.length).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("C: pending on claims", () => {
  it("C1: a claim whose post-create read is unavailable refuses with pending at its seq, and the retry is KEY_USED", async () => {
    const { ledger, store, pin } = await enrolled();
    const admit: DispatchAdmit = () => {
      store.inner.failNextList("unavailable");
      return DISPATCH_ADMITTED;
    };
    const refusal = await refusalOf(() => ledger.claim(pin, claimRequest("k1"), admit));
    expect(refusal.code).toBe("STORAGE_UNAVAILABLE");
    expect(refusal.pending?.seq).toBe(1);
    expect(refusal.pending?.object).toBe(objectFor(SCOPE, 1));
    expect(refusal.pending?.sha256).toBe(shaBytes(await bytesOf(store, objectFor(SCOPE, 1))));
    expect((await refusalOf(() => ledger.claim(pin, claimRequest("k1"), ADMIT))).code).toBe("KEY_USED");
  });

  it("C2: an unreadable slot after a failed create refuses OUTCOME_UNKNOWN with pending, and a retry gets the ticket", async () => {
    const { ledger, store, pin } = await enrolled();
    store.inner.failNextCreate("throw-then-readLive-fails");
    const refusal = await refusalOf(() => ledger.claim(pin, claimRequest("k1"), ADMIT));
    expect(refusal.code).toBe("OUTCOME_UNKNOWN");
    expect(refusal.pending?.seq).toBe(1);
    expect(refusal.pending?.object).toBe(objectFor(SCOPE, 1));
    expect((await ledger.claim(pin, claimRequest("k1"), ADMIT)).seq).toBe(1);
  });

  it("refuses with pending when a store breaks its readback contract", async () => {
    const implementations: DispatchLedgerStore["readLive"][] = [
      () => { throw new Error("synchronous read failure"); },
      (() => ({ invalid: true })) as unknown as DispatchLedgerStore["readLive"],
      (() => "coercible bytes") as unknown as DispatchLedgerStore["readLive"],
      (() => [1, 2, 3]) as unknown as DispatchLedgerStore["readLive"],
    ];
    for (const readLive of implementations) {
      const { ledger, store, pin } = await enrolled();
      store.createFailures.push(new DispatchLedgerStoreError("unavailable", "ambiguous create"));
      store.readLive = readLive;
      const refusal = await refusalOf(() => ledger.claim(pin, claimRequest("k1"), ADMIT));
      expect(refusal.code).toBe("OUTCOME_UNKNOWN");
      expect(refusal.pending?.seq).toBe(1);
      expect(store.calls.create).toBe(2);
    }
  });

  it("C3: refusals before the create carry no pending, including the lost race of T5d", async () => {
    const { ledger, store, pin } = await enrolled();

    store.inner.failNextList("unavailable");
    const listing = await refusalOf(() => ledger.claim(pin, claimRequest("k1"), ADMIT));
    expect(listing.code).toBe("STORAGE_UNAVAILABLE");
    expect(listing.pending).toBeUndefined();

    const declined: DispatchAdmit = async () => {
      throw new Error("declined");
    };
    const admission = await refusalOf(() => ledger.claim(pin, claimRequest("k2"), declined as DispatchAdmit));
    expect(admission.code).toBe("ADMISSION_REFUSED");
    expect(admission.pending).toBeUndefined();

    store.createFailures.push(new DispatchLedgerStoreError("bucket-missing", "no bucket"));
    const missing = await refusalOf(() => ledger.claim(pin, claimRequest("k3"), ADMIT));
    expect(missing.code).toBe("STORAGE_UNAVAILABLE");
    expect(missing.pending).toBeUndefined();

    let placed = false;
    const rival: DispatchAdmit = async ({ view }): Promise<typeof DISPATCH_ADMITTED> => {
      if (!placed) {
        placed = true;
        const seq = view.headSeq + 1;
        store.inner.putForeign(BUCKET, objectFor(SCOPE, seq), claimBytes(await headShaOf(store, view), seq, { key: "k-ours" }));
      }
      return DISPATCH_ADMITTED;
    };
    const raced = await refusalOf(() => ledger.claim(pin, claimRequest("k-ours"), rival));
    expect(raced.code).toBe("KEY_USED");
    expect(raced.pending).toBeUndefined();
  });
});

describe("X1: a create that writes other bytes", () => {
  it("X1: enroll and claim refuse LEDGER_INVALID with pending, and no ticket is issued", async () => {
    const store = durable();
    const ledger = new DispatchLedger({ bucket: BUCKET, store });
    otherBytesOnNextCreate(store);
    const recorded: DispatchRecordedPin[] = [];
    const enrollRefusal = await refusalOf(() =>
      ledger.enroll(SCOPE, ENROLLMENT, (pin) => {
        recorded.push(pin);
        return DISPATCH_PIN_RECORDED;
      }),
    );
    expect(enrollRefusal.code).toBe("LEDGER_INVALID");
    const pin = recorded[0];
    if (!pin) throw new Error("expected the pin to be recorded");
    expect(enrollRefusal.pending).toEqual({ object: objectFor(SCOPE, 0), seq: 0, sha256: pin.genesisSha256 });

    const other = await enrolled();
    otherBytesOnNextCreate(other.store);
    const claimRefusal = await refusalOf(() => other.ledger.claim(other.pin, claimRequest("k1"), ADMIT));
    expect(claimRefusal.code).toBe("LEDGER_INVALID");
    expect(claimRefusal.pending?.seq).toBe(1);
    expect(claimRefusal.pending?.object).toBe(objectFor(SCOPE, 1));
    expect(claimRefusal.pending?.sha256).not.toBe(shaBytes(await bytesOf(other.store, objectFor(SCOPE, 1))));
  });
});
