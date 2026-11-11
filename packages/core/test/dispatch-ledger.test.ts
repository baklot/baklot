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
  DispatchLedger,
  configuredDispatchLedger,
  dispatchGenesis,
  type DispatchAdmission,
  type DispatchAdmit,
  type DispatchClaimRequest,
  type DispatchEnrollment,
  type DispatchLedgerPin,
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
const NONCE = "0123456789abcdef0123456789abcdef";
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
const GENESIS_SHA = dispatchGenesis(SCOPE, BUCKET, ENROLLMENT, NONCE).sha256;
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
 */
class OverrideStore implements DispatchLedgerStore {
  readonly calls = { list: 0, read: 0, readLive: 0, create: 0 };
  readonly createFailures: DispatchLedgerStoreError[] = [];
  readError: DispatchLedgerStoreError | null = null;
  /** When set, listings report this retainsDeleted flag instead of the double's. */
  retainsDeletedOverride: boolean | null = null;
  /** When set, every read returns these bytes instead of the stored ones. */
  tamperedRead: Uint8Array | null = null;

  constructor(readonly inner: MemoryDispatchLedgerStore) { }

  async list(bucket: string, prefix: string): Promise<DispatchLedgerListing> {
    this.calls.list += 1;
    const listing = await this.inner.list(bucket, prefix);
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
  const { sha256 } = await ledger.enroll(SCOPE, ENROLLMENT, NONCE);
  return { ledger, store, pin: { scope: SCOPE, genesisSha256: sha256 } };
}

function enrolled(extra?: { readonly maxAttempts?: number; readonly clock?: () => Date }): Promise<Fixture> {
  return enrolledOn(durable(), extra);
}

type Refusal = Error & { readonly code: string };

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
  it("T1a: the genesis bytes carry the bucket and nonce, and the digest follows every input except baseline order", () => {
    const base = dispatchGenesis(SCOPE, BUCKET, ENROLLMENT, NONCE);
    const text = decoder.decode(base.bytes);
    expect(text).toContain(BUCKET);
    expect(text).toContain(NONCE);
    expect(base.object).toBe(objectFor(SCOPE, 0));
    expect(dispatchGenesis(SCOPE, BUCKET, ENROLLMENT, NONCE).sha256).toBe(base.sha256);
    expect(dispatchGenesis(SCOPE, BUCKET, ENROLLMENT, OTHER_NONCE).sha256).not.toBe(base.sha256);
    expect(dispatchGenesis(SCOPE, OTHER_BUCKET, ENROLLMENT, NONCE).sha256).not.toBe(base.sha256);
    expect(dispatchGenesis(SCOPE, BUCKET, enrollmentOf([...BASELINE].reverse()), NONCE).sha256).toBe(base.sha256);
  });

  it("T1b: enroll creates once, is idempotent for the same nonce, and refuses a different nonce", async () => {
    const store = durable();
    const ledger = new DispatchLedger({ bucket: BUCKET, store });
    expect((await ledger.enroll(SCOPE, ENROLLMENT, NONCE)).status).toBe("created");
    expect((await ledger.enroll(SCOPE, ENROLLMENT, NONCE)).status).toBe("already-enrolled");
    expect((await refusalOf(() => ledger.enroll(SCOPE, ENROLLMENT, OTHER_NONCE))).code).toBe("SCOPE_ALREADY_ENROLLED");
    expect((await objectsOf(store)).length).toBe(1);
  });

  it("T1c: a bucket that retains no deleted versions refuses enrollment with zero creates", async () => {
    const store = new OverrideStore(new MemoryDispatchLedgerStore({ versioning: false, softDelete: false }));
    const ledger = new DispatchLedger({ bucket: BUCKET, store });
    expect((await refusalOf(() => ledger.enroll(SCOPE, ENROLLMENT, NONCE))).code).toBe("STORAGE_NOT_DURABLE");
    expect(store.calls.create).toBe(0);
  });

  for (const nonce of ["ABCDEF0123456789ABCDEF0123456789", "short", "not-hex-but-thirty-two-characters!"]) {
    it(`T1d: the nonce ${JSON.stringify(nonce)} is refused before any store call`, async () => {
      const store = durable();
      const ledger = new DispatchLedger({ bucket: BUCKET, store });
      expect((await refusalOf(() => ledger.enroll(SCOPE, ENROLLMENT, nonce))).code).toBe("INVALID_INPUT");
      expect(portCalls(store)).toBe(0);
    });
  }

  const malformedEnrollments: Array<[string, DispatchEnrollment]> = [
    ["a duplicate baseline key", enrollmentOf([{ key: "base-1", requestSha256: null, exposure: 1 }, { key: "base-1", requestSha256: null, exposure: 1 }])],
    ["a negative baseline exposure", enrollmentOf([{ key: "base-x", requestSha256: null, exposure: -1 }])],
    ["an upper-case unit", enrollmentOf(BASELINE, "USD")],
    ["a baseline digest that is not hex", enrollmentOf([{ key: "base-x", requestSha256: "nope", exposure: 1 }])],
  ];
  for (const [label, enrollment] of malformedEnrollments) {
    it(`T1e: enrollment with ${label} is refused before any store call`, async () => {
      const store = durable();
      const ledger = new DispatchLedger({ bucket: BUCKET, store });
      expect((await refusalOf(() => ledger.enroll(SCOPE, enrollment, NONCE))).code).toBe("INVALID_INPUT");
      expect(portCalls(store)).toBe(0);
    });
  }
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

  it("T2b: after a re-enrollment with a new nonce, the old pin is refused", async () => {
    const { pin: oldPin } = await enrolled();
    const ledger = new DispatchLedger({ bucket: BUCKET, store: durable() });
    await ledger.enroll(SCOPE, ENROLLMENT, OTHER_NONCE);
    expect((await refusalOf(() => ledger.view(oldPin))).code).toBe("LEDGER_INVALID");
  });

  it("T2c: a genesis copied byte for byte into another bucket is refused by inspect and by view", async () => {
    const { pin } = await enrolled();
    const genesis = dispatchGenesis(SCOPE, BUCKET, ENROLLMENT, NONCE);
    const copy = durable();
    copy.inner.putForeign(OTHER_BUCKET, objectFor(SCOPE, 0), genesis.bytes);
    const elsewhere = new DispatchLedger({ bucket: OTHER_BUCKET, store: copy });
    expect((await refusalOf(() => elsewhere.inspect(SCOPE))).code).toBe("LEDGER_INVALID");
    expect((await refusalOf(() => elsewhere.view(pin))).code).toBe("LEDGER_INVALID");
  });

  it("T2d: a pinned read of an empty prefix is LEDGER_INVALID, and inspect of the same prefix is SCOPE_UNENROLLED", async () => {
    const ledger = new DispatchLedger({ bucket: BUCKET, store: durable() });
    expect((await refusalOf(() => ledger.view({ scope: SCOPE, genesisSha256: GENESIS_SHA }))).code).toBe(
      "LEDGER_INVALID",
    );
    expect((await refusalOf(() => ledger.inspect(SCOPE))).code).toBe("SCOPE_UNENROLLED");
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
      const { sha256 } = await seed.enroll(SCOPE, ENROLLMENT, NONCE);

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
    const deleted = (await objectsOf(store)).find((object) => object.name === name && object.state === "soft-deleted");
    if (!deleted) throw new Error("expected a soft-deleted tail");
    store.inner.restore(BUCKET, name, deleted.generation);
    expect((await ledger.view(pin)).headSeq).toBe(1);
    expect((await refusalOf(() => ledger.claim(pin, claimRequest("k1"), ADMIT))).code).toBe("KEY_USED");
  });

  it("T11d: a head overwritten by a well-formed claim with the correct prevSha256 is refused", async () => {
    const { ledger, store, pin } = await enrolled();
    await ledger.claim(pin, claimRequest("k1"), ADMIT);
    store.inner.overwrite(BUCKET, objectFor(SCOPE, 1), claimBytes(GENESIS_SHA, 1, { key: "forged" }));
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
    store.inner.overwrite(BUCKET, objectFor(SCOPE, 1), claimBytes(GENESIS_SHA, 1, { key: "forged" }));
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

  const tampers: Array<[string, () => Uint8Array]> = [
    ["a prevSha256 that does not chain", () => claimBytes(sha("not-the-genesis"), 1)],
    ["a seq field that disagrees with its name", () => claimBytes(GENESIS_SHA, 1, { seq: 2 })],
    ["a scope field that names another scope", () => claimBytes(GENESIS_SHA, 1, { scope: "scope-beta" })],
    ["a unit that differs from the genesis", () => claimBytes(GENESIS_SHA, 1, { unit: "usd-1e-9" })],
    ["an extra key", () => claimBytes(GENESIS_SHA, 1, { extra: "x" })],
    ["zero exposure", () => claimBytes(GENESIS_SHA, 1, { exposure: 0 })],
    ["a key reusing a baseline key", () => claimBytes(GENESIS_SHA, 1, { key: "base-1" })],
    ["a timestamp that is not ISO 8601", () => claimBytes(GENESIS_SHA, 1, { at: "yesterday" })],
    ["a short nonce", () => claimBytes(GENESIS_SHA, 1, { nonce: "abcd" })],
    ["a request digest that is not hex", () => claimBytes(GENESIS_SHA, 1, { requestSha256: "zz" })],
    ["the v1 schema", () => claimBytes(GENESIS_SHA, 1, { schema: "backlot.dispatch-ledger.entry.v1" })],
    ["an invalid attribute name", () => claimBytes(GENESIS_SHA, 1, { attributes: { "1bad": "x" } })],
    [
      "non-canonical whitespace",
      () => encoder.encode(JSON.stringify(JSON.parse(canonicalText(claimFields(GENESIS_SHA, 1))), null, 2)),
    ],
  ];
  for (const [label, make] of tampers) {
    it(`T11h: a live entry with ${label} is refused by view and by claim, with zero creates`, async () => {
      const { ledger, store, pin } = await enrolled();
      store.inner.putForeign(BUCKET, objectFor(SCOPE, 1), make());
      expect((await refusalOf(() => ledger.view(pin))).code).toBe("LEDGER_INVALID");
      const creates = store.calls.create;
      expect((await refusalOf(() => ledger.claim(pin, claimRequest("fresh-key"), ADMIT))).code).toBe("LEDGER_INVALID");
      expect(store.calls.create).toBe(creates);
    });
  }

  it("T11i: a release entry at the next seq is refused", async () => {
    const { ledger, store, pin } = await enrolled();
    store.inner.putForeign(BUCKET, objectFor(SCOPE, 1), releaseBytes(GENESIS_SHA));
    expect((await refusalOf(() => ledger.view(pin))).code).toBe("LEDGER_INVALID");
  });

  it("T11 checksum: a listed checksum that differs from the bytes read is refused", async () => {
    const { ledger, store, pin } = await enrolled();
    await ledger.claim(pin, claimRequest("k1"), ADMIT);
    store.tamperedRead = claimBytes(GENESIS_SHA, 1, { key: "k1" });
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
    ["a scope with spaces", (ledger) => ledger.view({ scope: "bad scope!", genesisSha256: GENESIS_SHA })],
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
    ["an enroll with a bad nonce", (ledger) => ledger.enroll(SCOPE, ENROLLMENT, "ABCDEF")],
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
