import { describe, expect, test } from "bun:test";
import { productionBudgetPath } from "../../src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { postCutoverCreateReceipt, studioChangeSendReadinessPath } from "../../src/hosted/studio/change-send-index.ts";
import type { StudioPerson, StudioRuntime, StudioStoreIdentity } from "../../src/hosted/studio/contract.ts";
import {
  buildStudioWriterAttestation, hasStudioHoldWriterCutover, parseStudioWriterAttestation, STUDIO_WRITER_ATTESTATION_FORMAT,
  STUDIO_WRITER_ATTESTATION_PATH, studioDatabaseIdentity, studioWriterAttestationHolds,
} from "../../src/hosted/studio/hold-writer-cutover.ts";
import { STUDIO_HOLD_PROTOCOL, STUDIO_HOLD_WRITER_IDS } from "../../src/hosted/studio/hold-writers.ts";
import { archiveStudioProduction, pauseStudioProduction, restoreStudioProduction } from "../../src/hosted/studio/production-archive.ts";
import { STUDIO_PRODUCTION_INDEX_FORMAT, studioIndexPath } from "../../src/hosted/studio/production-index.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { withSimulatedHoldWriterCutover, wrapSimulatedMemoryDatabase } from "./fixtures/hold-cutover-simulation.ts";
import { runtimeWithFixedReadiness } from "./fixtures/readiness-port.ts";

const NOW = Date.UTC(2026, 10, 18, 12);
const ACCOUNT = "attestation-owner";
const ADDRESS = { accountId: ACCOUNT, productionId: "film-a" };
const OWNER: StudioPerson = { kind: "person", accountId: ACCOUNT };
const REVISION = "b".repeat(40);
const IDENTITY: StudioStoreIdentity = { database: studioDatabaseIdentity("studio-test", "studio"), sourceRevision: REVISION };
const DIGEST = `sha256:${"c".repeat(64)}`;

const input = (over: { readonly database?: string } = {}) => ({
  database: over.database ?? IDENTITY.database,
  drain: { deployRunId: "9000000001", revision: REVISION },
  inventory: { runId: "9000000002", digest: DIGEST, productions: 3 },
  writtenBy: "github-actions:jwaldrip/backlot:studio-hold-readiness/9000000003 by jwaldrip",
  at: new Date(NOW).toISOString(),
});
const attestation = (over: { readonly database?: string } = {}) => buildStudioWriterAttestation(input(over));
/** A mutable plain copy of a valid document, to break one member at a time. */
const plain = (): Record<string, unknown> => structuredClone(attestation()) as unknown as Record<string, unknown>;

/** `null` is a runtime that does not say which store it is. */
function runtime(db: StateDatabase, identity: StudioStoreIdentity | null = IDENTITY): StudioRuntime {
  return runtimeWithFixedReadiness({ db, clock: () => NOW, leaseMs: 60_000, maxClockSkewMs: 1_000, isProven: () => false, interpreter: null, ...(identity === null ? {} : { identity }) });
}

async function store(): Promise<MemoryStateDatabase> {
  const db = new MemoryStateDatabase();
  const production: Production = { id: ADDRESS.productionId, revision: 4, status: "active", state: { format: "fixture" }, updatedAtMs: NOW };
  await db.transaction(async (tx) => {
    tx.create(hostedProductionPath(ACCOUNT, ADDRESS.productionId), production);
    tx.create(studioIndexPath(ACCOUNT), { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [{ productionId: ADDRESS.productionId, createdAt: new Date(NOW - 10_000).toISOString() }] });
    tx.create(studioTitlePath(ACCOUNT, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "A real title" });
    tx.create(productionBudgetPath(ACCOUNT, ADDRESS.productionId), { limitMicros: 1_000_000, spentMicros: 0, reservedMicros: 0, breached: false, revision: 0 });
    tx.create(studioChangeSendReadinessPath(ADDRESS), postCutoverCreateReceipt(REVISION, NOW - 10_000));
  });
  return db;
}
const attest = (db: StateDatabase, value: unknown = attestation()) => db.transaction(async (tx) => { tx.set(STUDIO_WRITER_ATTESTATION_PATH, value); });
const unattest = (db: StateDatabase) => db.transaction(async (tx) => { tx.delete(STUDIO_WRITER_ATTESTATION_PATH); });

function snapshot(db: MemoryStateDatabase): Map<unknown, unknown> {
  const documents: unknown = Reflect.get(db, "documents");
  if (!(documents instanceof Map)) throw new Error("no document map");
  return structuredClone(documents);
}

/** Every read and write the acts make, split by whether it ran inside the committing transaction. */
function observed(db: MemoryStateDatabase): { readonly db: StateDatabase; readonly txReads: string[]; readonly directReads: string[]; readonly writes: string[] } {
  const txReads: string[] = [], directReads: string[] = [], writes: string[] = [];
  return {
    txReads, directReads, writes,
    db: wrapSimulatedMemoryDatabase(db, {
      get: <T>(path: string) => { directReads.push(path); return db.get<T>(path); },
      listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body({
        get: <V>(path: string) => { txReads.push(path); return tx.get<V>(path); },
        create: (path, value) => { writes.push(path); tx.create(path, value); },
        set: (path, value) => { writes.push(path); tx.set(path, value); },
        delete: (path) => { writes.push(path); tx.delete(path); },
      })),
    }),
  };
}

/** A store that is not the in-memory adapter, as a deployed one is. */
function deployed(db: MemoryStateDatabase): StateDatabase {
  return {
    get: <T>(path: string) => db.get<T>(path),
    listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
    transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction(body),
  };
}

type Act = "archive" | "pause" | "restore";
const ACTS: readonly Act[] = ["archive", "pause", "restore"];
function act(kind: Act, rt: StudioRuntime): Promise<{ readonly changed: boolean }> {
  if (kind === "archive") return archiveStudioProduction(rt, ADDRESS, OWNER);
  if (kind === "pause") return pauseStudioProduction(rt, ADDRESS, OWNER, async () => true);
  return restoreStudioProduction(rt, ADDRESS, OWNER);
}
/** A store in the state the act starts from: Restore needs an archived production, and the others an active one. */
async function stored(kind: Act): Promise<MemoryStateDatabase> {
  const db = await store();
  if (kind === "restore") await archiveStudioProduction(withSimulatedHoldWriterCutover(runtime(db)), ADDRESS, OWNER);
  return db;
}

describe("the writer attestation document", () => {
  test("the builder writes what the reader accepts, naming the code inventory and the protocol", () => {
    const built = attestation();
    expect(built).toMatchObject({
      format: STUDIO_WRITER_ATTESTATION_FORMAT, database: IDENTITY.database, holdProtocol: STUDIO_HOLD_PROTOCOL,
      drain: { deployRunId: "9000000001", revision: REVISION, earlierImageExecutions: 0 },
      inventory: { runId: "9000000002", digest: DIGEST, productions: 3 },
    });
    expect([...built.writers].sort()).toEqual([...STUDIO_HOLD_WRITER_IDS].sort());
    expect(studioWriterAttestationHolds(built, IDENTITY)).toBe(true);
    expect(parseStudioWriterAttestation(JSON.parse(JSON.stringify(built)))).toEqual(built);
  });

  test("the writer order does not matter, and the document is a null-prototype object after a Firestore decode", () => {
    const value = plain();
    value.writers = [...(value.writers as string[])].reverse();
    expect(studioWriterAttestationHolds(value, IDENTITY)).toBe(true);
    expect(studioWriterAttestationHolds(Object.assign(Object.create(null), value), IDENTITY)).toBe(true);
  });

  test("any doubt is false: each member broken on its own", () => {
    const writers = STUDIO_HOLD_WRITER_IDS;
    const broken: readonly (readonly [string, (value: Record<string, unknown>) => void])[] = [
      ["another format", (v) => { v.format = "studio-hold-writer-attestation-v2"; }],
      ["no format", (v) => { delete v.format; }],
      ["another protocol", (v) => { v.holdProtocol = "studio-hold-protocol-v0"; }],
      ["no protocol", (v) => { delete v.holdProtocol; }],
      ["empty database", (v) => { v.database = ""; }],
      ["database not a string", (v) => { v.database = 7; }],
      ["a writer missing", (v) => { v.writers = writers.slice(1); }],
      ["a writer unknown", (v) => { v.writers = [...writers, "studio-unknown"]; }],
      ["a writer twice", (v) => { v.writers = [writers[0], writers[0], ...writers.slice(2)]; }],
      ["an unknown writer in place of a known one", (v) => { v.writers = [...writers.slice(1), "studio-unknown"]; }],
      ["writers not an array", (v) => { v.writers = "all"; }],
      ["no writers", (v) => { v.writers = []; }],
      ["an earlier image still running", (v) => { (v.drain as Record<string, unknown>).earlierImageExecutions = 1; }],
      ["the drain count as text", (v) => { (v.drain as Record<string, unknown>).earlierImageExecutions = "0"; }],
      ["the drain count missing", (v) => { delete (v.drain as Record<string, unknown>).earlierImageExecutions; }],
      ["the drain count negative", (v) => { (v.drain as Record<string, unknown>).earlierImageExecutions = -1; }],
      ["a deploy run that is not a number", (v) => { (v.drain as Record<string, unknown>).deployRunId = "deploy-1"; }],
      ["a deploy run with leading zeros", (v) => { (v.drain as Record<string, unknown>).deployRunId = "0123"; }],
      ["a short drain revision", (v) => { (v.drain as Record<string, unknown>).revision = "abc123"; }],
      ["an upper-case drain revision", (v) => { (v.drain as Record<string, unknown>).revision = "B".repeat(40); }],
      ["an extra drain member", (v) => { (v.drain as Record<string, unknown>).note = "later"; }],
      ["no drain", (v) => { delete v.drain; }],
      ["an inventory run that is not a number", (v) => { (v.inventory as Record<string, unknown>).runId = "dry-run"; }],
      ["a digest without its algorithm", (v) => { (v.inventory as Record<string, unknown>).digest = "c".repeat(64); }],
      ["a short digest", (v) => { (v.inventory as Record<string, unknown>).digest = "sha256:abc"; }],
      ["a negative production count", (v) => { (v.inventory as Record<string, unknown>).productions = -1; }],
      ["a fractional production count", (v) => { (v.inventory as Record<string, unknown>).productions = 1.5; }],
      ["a production count as text", (v) => { (v.inventory as Record<string, unknown>).productions = "3"; }],
      ["an extra inventory member", (v) => { (v.inventory as Record<string, unknown>).skipped = 0; }],
      ["no inventory", (v) => { delete v.inventory; }],
      ["nobody who wrote it", (v) => { v.writtenBy = "  "; }],
      ["a writer reference with a control character", (v) => { v.writtenBy = "run\n1"; }],
      ["a writer reference over the limit", (v) => { v.writtenBy = "x".repeat(513); }],
      ["a time that is not an instant", (v) => { v.at = "yesterday"; }],
      ["a time that is not written canonically", (v) => { v.at = "2026-11-18 12:00:00"; }],
      ["no time", (v) => { delete v.at; }],
      ["an extra top-level member", (v) => { v.revokedAt = null; }],
    ];
    for (const [name, change] of broken) {
      const value = plain();
      change(value);
      expect({ name, holds: studioWriterAttestationHolds(value, IDENTITY) }).toEqual({ name, holds: false });
      expect({ name, parsed: parseStudioWriterAttestation(value) }).toEqual({ name, parsed: null });
    }
    for (const value of [null, undefined, "attested", 7, true, [], [attestation()]]) {
      expect(studioWriterAttestationHolds(value, IDENTITY)).toBe(false);
    }
  });

  test("it opens only the store it names, and nothing for a runtime that does not say which store it is", () => {
    expect(studioWriterAttestationHolds(attestation(), { ...IDENTITY, database: studioDatabaseIdentity("another-project", "studio") })).toBe(false);
    expect(studioWriterAttestationHolds(attestation(), { ...IDENTITY, database: studioDatabaseIdentity("studio-test", "another") })).toBe(false);
    expect(studioWriterAttestationHolds(attestation({ database: "local:memory" }), IDENTITY)).toBe(false);
    expect(studioWriterAttestationHolds(attestation(), undefined)).toBe(false);
    expect(studioWriterAttestationHolds(attestation(), { ...IDENTITY, database: "" })).toBe(false);
  });

  test("it opens only the deployment that drained: the runtime's revision must be the one the drain recorded", () => {
    const newer = "c".repeat(40);
    expect(studioWriterAttestationHolds(attestation(), IDENTITY)).toBe(true);
    for (const sourceRevision of [newer, "a".repeat(40), "", "main", "local", REVISION.toUpperCase(), REVISION.slice(0, 39), `${REVISION}0`]) {
      expect({ sourceRevision, holds: studioWriterAttestationHolds(attestation(), { ...IDENTITY, sourceRevision }) }).toEqual({ sourceRevision, holds: false });
    }
    // The same shape drained by the newer deployment holds for the newer runtime and no longer for the older one.
    const drainedNewer = buildStudioWriterAttestation({ ...input(), drain: { deployRunId: "9000000004", revision: newer } });
    expect(studioWriterAttestationHolds(drainedNewer, { ...IDENTITY, sourceRevision: newer })).toBe(true);
    expect(studioWriterAttestationHolds(drainedNewer, IDENTITY)).toBe(false);
  });

  test("the builder refuses input the reader would refuse, so no operator writes a document that never opens", () => {
    expect(() => buildStudioWriterAttestation({ ...input(), drain: { deployRunId: "deploy", revision: REVISION } })).toThrow("not valid");
    expect(() => buildStudioWriterAttestation({ ...input(), inventory: { runId: "9000000002", digest: "c".repeat(64), productions: 3 } })).toThrow("not valid");
    expect(() => buildStudioWriterAttestation({ ...input(), at: "now" })).toThrow("not valid");
  });
});

describe("Pause, Archive and Restore read the attestation in their committing transaction", () => {
  test("without an attestation each answers not_ready and writes nothing, whatever the production's own receipt says", async () => {
    for (const kind of ACTS) {
      const db = await stored(kind);
      const before = snapshot(db);
      const watched = observed(db);
      await expect(act(kind, runtime(watched.db))).rejects.toMatchObject({ code: "not_ready" });
      expect({ kind, writes: watched.writes }).toEqual({ kind, writes: [] });
      expect(snapshot(db)).toEqual(before);
    }
  });

  test("with an attestation written for this store each acts", async () => {
    for (const kind of ACTS) {
      const db = await stored(kind);
      await attest(db);
      expect({ kind, result: await act(kind, runtime(db)) }).toEqual({ kind, result: { changed: true } });
    }
  });

  test("the attestation is a read of the committing transaction, never a read before it", async () => {
    for (const kind of ACTS) {
      const db = await stored(kind);
      await attest(db);
      const watched = observed(db);
      await act(kind, runtime(watched.db));
      expect({ kind, inTransaction: watched.txReads.includes(STUDIO_WRITER_ATTESTATION_PATH) }).toEqual({ kind, inTransaction: true });
      expect({ kind, direct: watched.directReads.includes(STUDIO_WRITER_ATTESTATION_PATH) }).toEqual({ kind, direct: false });
      expect(watched.writes.every((path) => path !== STUDIO_WRITER_ATTESTATION_PATH)).toBe(true);
    }
  });

  test("an attestation for another store, another protocol or fewer writers opens nothing", async () => {
    const wrongProtocol = { ...plain(), holdProtocol: "studio-hold-protocol-v0" };
    const fewerWriters = { ...plain(), writers: STUDIO_HOLD_WRITER_IDS.slice(1) };
    const stillRunning = { ...plain(), drain: { deployRunId: "9000000001", revision: REVISION, earlierImageExecutions: 2 } };
    for (const [name, value] of [
      ["another project", attestation({ database: studioDatabaseIdentity("another-project", "studio") })],
      ["the local stack", attestation({ database: "local:memory" })],
      ["another protocol", wrongProtocol], ["fewer writers", fewerWriters], ["an earlier image still running", stillRunning],
    ] as const) {
      for (const kind of ACTS) {
        const db = await stored(kind);
        await attest(db, value);
        const before = snapshot(db);
        await expect(act(kind, runtime(db))).rejects.toMatchObject({ code: "not_ready" });
        expect({ name, kind, unchanged: JSON.stringify([...snapshot(db)]) === JSON.stringify([...before]) }).toEqual({ name, kind, unchanged: true });
      }
    }
  });

  test("a deploy leaves the attestation stale: each act refuses, and writes nothing, until that deploy is attested", async () => {
    const newer = "c".repeat(40);
    for (const kind of ACTS) {
      const db = await stored(kind);
      await attest(db);
      const before = snapshot(db);
      const rt = runtime(db, { ...IDENTITY, sourceRevision: newer });
      await expect(act(kind, rt)).rejects.toMatchObject({ code: "not_ready" });
      expect({ kind, unchanged: JSON.stringify([...snapshot(db)]) === JSON.stringify([...before]) }).toEqual({ kind, unchanged: true });
      await attest(db, buildStudioWriterAttestation({ ...input(), drain: { deployRunId: "9000000004", revision: newer } }));
      expect({ kind, result: await act(kind, rt) }).toEqual({ kind, result: { changed: true } });
    }
  });

  test("a runtime that does not say which store it is is never opened, even by a valid document", async () => {
    for (const kind of ACTS) {
      const db = await stored(kind);
      await attest(db);
      await expect(act(kind, runtime(db, null))).rejects.toMatchObject({ code: "not_ready" });
    }
  });

  test("a store that is not the in-memory adapter opens through the document alone, and the simulation seam cannot open it", async () => {
    for (const kind of ACTS) {
      const db = await stored(kind);
      const seam = { ...runtime(deployed(db)), testOnlySimulatedHoldWriterCutover: async () => true };
      await expect(act(kind, seam)).rejects.toMatchObject({ code: "not_ready" });
      await attest(db);
      expect(await act(kind, seam)).toEqual({ changed: true });
    }
  });

  test("removing the attestation closes the next act: Restore after Archive reads it again", async () => {
    const db = await store();
    await attest(db);
    expect(await archiveStudioProduction(runtime(db), ADDRESS, OWNER)).toEqual({ changed: true });
    await unattest(db);
    const before = snapshot(db);
    const watched = observed(db);
    await expect(restoreStudioProduction(runtime(watched.db), ADDRESS, OWNER)).rejects.toMatchObject({ code: "not_ready" });
    expect(watched.writes).toEqual([]);
    expect(snapshot(db)).toEqual(before);
    await attest(db);
    expect(await restoreStudioProduction(runtime(db), ADDRESS, OWNER)).toEqual({ changed: true });
  });

  test("the in-memory simulation keeps working, and is asked once per act with a reader that can only get", async () => {
    const db = await store();
    let asked = 0;
    let keys: string[] = [];
    const rt: StudioRuntime = {
      ...runtime(db, null),
      testOnlySimulatedHoldWriterCutover: async (reader) => { asked++; keys = Object.keys(reader); return true; },
    };
    expect(await archiveStudioProduction(rt, ADDRESS, OWNER)).toEqual({ changed: true });
    expect({ asked, keys }).toEqual({ asked: 1, keys: ["get"] });
  });

  test("hasStudioHoldWriterCutover answers false, and does not throw, when the store cannot be read", async () => {
    const db = await store();
    const failing = { get: async () => { throw new Error("store unavailable"); }, create: () => undefined, set: () => undefined, delete: () => undefined } satisfies StateTransaction;
    expect(await hasStudioHoldWriterCutover(runtime(deployed(db)), failing)).toBe(false);
  });
});
