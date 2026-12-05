import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../src/hosted/artifact-grants.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath, type StateDatabase } from "../../src/hosted/production-state.ts";
import { writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { studioArtifactRevisionPath, studioDigest, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { buildStudioAuditExport } from "../../src/hosted/studio/delivery/archive.ts";
import { readOnlyStudioDatabase, runStudioRecoveryDrill, type StudioRecoveryDrillResult } from "../../src/hosted/studio/delivery/drill.ts";
import type { StudioStoredBytes } from "../../src/hosted/studio/delivery/stored-bytes.ts";
import { advanceStudioDeliveryWork, listStudioDeliveryWork, runStudioDeliveryWork } from "../../src/hosted/studio/delivery/work.ts";
import { IMPORTED_ADMISSION, IMPORTED_STATE_FORMAT } from "../../src/hosted/studio/imported-kind.ts";
import { STUDIO_PRODUCTION_INDEX_FORMAT, studioIndexPath } from "../../src/hosted/studio/production-index.ts";
import { F3_ACCOUNT_ID, F3_PRODUCTION_ID, seedF3 } from "./fixtures/produce-production.ts";

// The engine runs against a seeded in-memory database and an in-memory bytes reader. The F3 fixture's own media digests name no real bytes, so the
// reader models the bucket by digest: what each object is (its generation and size) and the digest its bytes hash to. The real reader over a real
// driver is proven by stored-bytes' own tests; here the question is what the drill does with what a reader says.

const address = { accountId: F3_ACCOUNT_ID, productionId: F3_PRODUCTION_ID };
const clock = () => Date.UTC(2026, 10, 16, 12);
const digestOf = (bytes: Uint8Array): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const bytesOf = (text: string, size: number): Uint8Array => { const bytes = new Uint8Array(size); bytes.set(Buffer.from(text)); for (let i = text.length; i < size; i++) bytes[i] = (i * 31) % 251; return bytes; };
const request = (requestId: string) => ({ kind: "request" as const, exportOf: "archive" as const, requestId });
const production = `STUDIO DRILL ${address.productionId}`;

class Bucket implements StudioStoredBytes {
  private readonly objects = new Map<string, { generation: number; bytes: number; hashesTo: string }>();
  put(digest: string, bytes: number, hashesTo: string = digest): void {
    this.objects.set(digest, { generation: (this.objects.get(digest)?.generation ?? 0) + 1, bytes, hashesTo });
  }
  has(digest: string): boolean { return this.objects.has(digest); }
  remove(digest: string): void { this.objects.delete(digest); }
  async stat(digest: string) { const found = this.objects.get(digest); return found === undefined ? null : { generation: String(found.generation), bytes: found.bytes }; }
  async hash(digest: string, generation: string) { const found = this.objects.get(digest); return found !== undefined && String(found.generation) === generation ? found.hashesTo : null; }
}

async function world() {
  const db = new MemoryStateDatabase();
  const release = (await seedF3(db, { clock })).release;
  await db.transaction(async (tx) => tx.set(studioIndexPath(address.accountId), { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [{ productionId: address.productionId, createdAt: "2026-11-16T00:00:00.000Z" }] }));
  const bucket = new Bucket();
  const stored = new Map<string, Uint8Array>();
  const rt = {
    db, clock, release,
    delivery: { jobs: { start: async () => true }, signer: null, tool: null },
    media: { store: { artifactStore: (_owner: unknown, guard: (tx: unknown) => Promise<void>) => ({
      put: async (bytes: Uint8Array, mediaType: string) => { await guard(db); const digest = digestOf(bytes); stored.set(digest, bytes); return { digest, bytes: bytes.byteLength, mediaType, path: "" }; },
    }) } },
  } as unknown as StudioRuntime;
  const addMaster = async (artifactId: string, text: string, baseRevision: number | null = null): Promise<string> => {
    const bytes = bytesOf(text, 2048);
    const digest = digestOf(bytes);
    await db.transaction(async (tx) => {
      tx.create(hostedArtifactPath(address.accountId, digest), { digest, mediaType: "video/mp4", bytes: bytes.byteLength, verifiedAtMs: clock() });
      tx.create(hostedArtifactProductionGrantPath(address.accountId, digest, address.productionId), { digest, productionId: address.productionId });
    });
    await writeStudioArtifact(db, { lineage: { from: "no_recording_content" }, ...address, artifactId, type: "master", baseRevision, content: null, digest, author: { kind: "system", component: "test" }, origin: "transform", inputs: [], inputDigest: studioDigest(`input-${digest}`), summary: "A master" }, { clock });
    bucket.put(digest, bytes.byteLength);
    return digest;
  };
  /** Every file the production's records name, stored whole: what a healthy bucket holds. Returns how many files that is. */
  const shelve = async (): Promise<number> => {
    const built = await buildStudioAuditExport(db, address, { release });
    for (const file of built.value.media) if (!bucket.has(file.digest)) bucket.put(file.digest, file.bytes);
    return built.value.media.length;
  };
  /** An export of the production's present state, made the way the job makes it, its file kept in the bucket unless said otherwise. */
  const makeExport = async (requestId: string, options: { readonly keep?: boolean } = {}) => {
    await shelve();
    const [id] = await advanceStudioDeliveryWork(rt, address, request(requestId));
    const record = await runStudioDeliveryWork(rt, address, id!, { runner: "job", bytes: bucket });
    if (record.outputs?.kind !== "export") throw new Error(`the export did not finish: ${record.state}`);
    if (options.keep !== false) bucket.put(record.outputs.digest, record.outputs.bytes);
    return record.outputs;
  };
  const drill = async (over: { readonly accounts?: (after: string | null, limit: number) => Promise<readonly string[]> } = {}): Promise<{ readonly result: StudioRecoveryDrillResult; readonly lines: string[] }> => {
    const lines: string[] = [];
    const result = await runStudioRecoveryDrill({
      db: readOnlyStudioDatabase(db), bytes: bucket, release, timeZone: "UTC", print: (line) => lines.push(line),
      accounts: over.accounts ?? (async (after) => after === null ? [address.accountId] : []),
    });
    return { result, lines };
  };
  return { db, bucket, addMaster, shelve, makeExport, drill };
}

describe("the recovery drill engine", () => {
  test("a good restore: the line names the production, the records, the files that match and the export digest", async () => {
    const { addMaster, shelve, drill } = await world();
    await addMaster("master/vertical", "a stored master");
    const files = await shelve();
    expect(files).toBeGreaterThan(1);
    const { result, lines } = await drill();
    expect(result).toMatchObject({ ok: true, productions: 1, failed: 0, files });
    expect(result.records).toBeGreaterThan(5);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(new RegExp(`^${production}: ${result.records} records, ${files} files match their digests, export sha256:[0-9a-f]{64}$`));
  });

  test("two drills of the same restore print the same export digest", async () => {
    const { addMaster, shelve, drill } = await world();
    await addMaster("master/vertical", "a stored master");
    await shelve();
    expect((await drill()).lines).toEqual((await drill()).lines);
  });

  test("a restore that already holds an export of the same state says so, with its number and the day it was made", async () => {
    const { addMaster, makeExport, drill } = await world();
    await addMaster("master/vertical", "a stored master");
    const made = await makeExport("r1");
    const { result, lines } = await drill();
    expect(result.ok).toBe(true);
    expect(lines[0]).toContain(`export ${made.digest}`);
    expect(lines[1]).toBe(`${production}: export equals audit export 1 made 16 November`);
    expect(lines).toHaveLength(2);
  });

  test("an export that differs from the stored one is reported as changed since, never as equal, and does not fail the drill", async () => {
    const { addMaster, makeExport, shelve, drill } = await world();
    await addMaster("master/vertical", "a stored master");
    await makeExport("r1");
    await addMaster("master/other", "made after the export");
    await shelve();
    const { result, lines } = await drill();
    expect(result.ok).toBe(true);
    expect(lines.join("\n")).not.toContain("export equals");
    expect(lines[1]).toBe(`${production}: export differs from audit export 1 made 16 November: the production was changed after it was made`);
  });

  test("a stored export whose file is gone from the bucket, or replaced in it, fails", async () => {
    const gone = await world();
    await gone.addMaster("master/vertical", "a stored master");
    await gone.makeExport("r1", { keep: false });
    const missing = await gone.drill();
    expect(missing.result.ok).toBe(false);
    expect(missing.lines).toEqual([`${production}: FAILED: audit export 1 is not in the bucket`]);
    const replaced = await world();
    await replaced.addMaster("master/vertical", "a stored master");
    const made = await replaced.makeExport("r1");
    replaced.bucket.put(made.digest, made.bytes, digestOf(new TextEncoder().encode("{}\n")));
    expect((await replaced.drill()).lines).toEqual([`${production}: FAILED: audit export 1 does not match its digest`]);
  });

  test("a record a head names that the restore lacks is named, and the drill fails", async () => {
    const { db, addMaster, shelve, drill } = await world();
    await addMaster("master/vertical", "revision one");
    await addMaster("master/vertical", "revision two", 1);
    await shelve();
    await db.transaction(async (tx) => tx.delete(studioArtifactRevisionPath(address.accountId, address.productionId, "master/vertical", 1)));
    const { result, lines } = await drill();
    expect(result).toMatchObject({ ok: false, failed: 1 });
    expect(lines.join("\n")).toMatch(/FAILED: \d+ of \d+ records the heads name are missing: .*artifact\/master\/vertical\/1/);
    expect(lines.join("\n")).not.toContain("match their digests");
  });

  test("a media object replaced in the bucket (same size, other bytes) fails by its digest", async () => {
    const { addMaster, shelve, bucket, drill } = await world();
    const digest = await addMaster("master/vertical", "a stored master");
    await shelve();
    bucket.put(digest, 2048, digestOf(bytesOf("someone else's bytes", 2048)));
    const { result, lines } = await drill();
    expect(result.ok).toBe(false);
    expect(lines).toEqual([`${production}: FAILED: 1 stored files do not match their digests: ${digest}`]);
  });

  test("a media object deleted from the bucket fails as missing", async () => {
    const { addMaster, shelve, bucket, drill } = await world();
    const digest = await addMaster("master/vertical", "a stored master");
    await shelve();
    bucket.remove(digest);
    const { result, lines } = await drill();
    expect(result.ok).toBe(false);
    expect(lines).toEqual([`${production}: FAILED: 1 stored files are not in the bucket: ${digest}`]);
  });

  test("a tampered history chain fails the production with the builder's own error", async () => {
    const { db, shelve, drill } = await world();
    await shelve();
    const base = `${hostedProductionPath(address.accountId, address.productionId)}/history/${String(1).padStart(20, "0")}`;
    const entry = await db.get<Record<string, unknown>>(base);
    await db.transaction(async (tx) => tx.set(base, { ...entry, eventId: "forged" }));
    const { result, lines } = await drill();
    expect(result.ok).toBe(false);
    expect(lines[0]).toStartWith(`${production}: FAILED: the export cannot be rebuilt (`);
  });

  test("an imported production is counted, named as not exported, and passes", async () => {
    const { db, addMaster, shelve, drill } = await world();
    await addMaster("master/vertical", "a stored master");
    await shelve();
    await db.transaction(async (tx) => {
      tx.set(hostedProductionPath(address.accountId, "imported-one"), { id: "imported-one", revision: 1, status: "completed", state: { hostedAdmission: IMPORTED_ADMISSION, stateFormat: IMPORTED_STATE_FORMAT }, updatedAtMs: 1 });
      tx.set(studioIndexPath(address.accountId), { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [{ productionId: address.productionId, createdAt: "x" }, { productionId: "imported-one", createdAt: "y" }] });
    });
    const { result, lines } = await drill();
    expect(result).toMatchObject({ ok: true, productions: 2, failed: 0 });
    expect(lines).toContain("STUDIO DRILL imported-one: imported, not exported");
    expect(lines.filter((line) => line.includes("match their digests"))).toHaveLength(1);
  });

  test("a production the index names and the restore lacks, a record that is neither studio nor imported, and an unreadable index fail", async () => {
    const { db, addMaster, shelve, drill } = await world();
    await addMaster("master/vertical", "a stored master");
    await shelve();
    await db.transaction(async (tx) => {
      tx.set(hostedProductionPath(address.accountId, "foreign"), { id: "foreign", revision: 1, status: "active", state: { hostedAdmission: "outbox-v2" }, updatedAtMs: 1 });
      tx.set(studioIndexPath(address.accountId), { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [{ productionId: address.productionId, createdAt: "x" }, { productionId: "gone", createdAt: "y" }, { productionId: "foreign", createdAt: "z" }] });
      tx.set(studioIndexPath("other-account"), { format: "not-an-index" });
    });
    const { result, lines } = await drill({ accounts: async (after) => after === null ? [address.accountId, "other-account"] : [] });
    expect(result).toMatchObject({ ok: false, productions: 4, failed: 3 });
    expect(lines).toContain("STUDIO DRILL gone: FAILED: the account's index names it and its record is not there");
    expect(lines).toContain("STUDIO DRILL foreign: FAILED: it is not a studio production");
    expect(lines.some((line) => line.startsWith("STUDIO DRILL other-account: FAILED: the account's production index cannot be read"))).toBe(true);
  });

  test("a restore that lists no production proves nothing and fails", async () => {
    const { drill } = await world();
    const { result, lines } = await drill({ accounts: async () => [] });
    expect(result).toMatchObject({ ok: false, productions: 0 });
    expect(lines).toEqual(["STUDIO DRILL: FAILED: the restored database lists no production, so nothing was proven"]);
  });

  test("accounts are read page by page until a short page: a production on the last page is drilled", async () => {
    const { addMaster, shelve, drill } = await world();
    await addMaster("master/vertical", "a stored master");
    await shelve();
    const ids = [...Array.from({ length: 250 }, (_, i) => `0${String(i).padStart(3, "0")}`), address.accountId].sort();
    const asked: (string | null)[] = [];
    const { result } = await drill({ accounts: async (after, limit) => { asked.push(after); expect(limit).toBe(200); const from = after === null ? 0 : ids.indexOf(after) + 1; return ids.slice(from, from + limit); } });
    expect(result).toMatchObject({ ok: true, productions: 1 });
    expect(asked).toEqual([null, ids[199]!]);
  });

  test("a full page followed by an empty one ends the read", async () => {
    const { drill } = await world();
    const ids = Array.from({ length: 200 }, (_, i) => `a${String(i).padStart(3, "0")}`);
    const asked: (string | null)[] = [];
    const { result } = await drill({ accounts: async (after) => { asked.push(after); return after === null ? ids : []; } });
    expect(asked).toEqual([null, "a199"]);
    expect(result.productions).toBe(0);
  });

  test("the drill leaves every document as it found it", async () => {
    const { db, addMaster, makeExport, drill } = await world();
    await addMaster("master/vertical", "a stored master");
    await makeExport("r1");
    const before = JSON.stringify([...db.exportDocuments()]);
    expect((await drill()).result.ok).toBe(true);
    expect(JSON.stringify([...db.exportDocuments()])).toBe(before);
    expect((await listStudioDeliveryWork(db, address)).filter((record) => record.kind === "export")).toHaveLength(1);
  });
});

describe("the read-only database", () => {
  test("reads pass through, and a set, a create or a delete throws `the recovery drill writes nothing` and changes nothing", async () => {
    const base = new MemoryStateDatabase();
    await base.transaction(async (tx) => tx.create("hostedAccounts/x", { n: 1 }));
    const wrapped: StateDatabase = readOnlyStudioDatabase(base);
    expect(await wrapped.get("hostedAccounts/x")).toEqual({ n: 1 });
    expect(await wrapped.transaction((tx) => tx.get("hostedAccounts/x"))).toEqual({ n: 1 });
    expect(await wrapped.listActions("x")).toEqual([]);
    await expect(wrapped.transaction(async (tx) => tx.set("hostedAccounts/x", { n: 2 }))).rejects.toThrow("the recovery drill writes nothing");
    await expect(wrapped.transaction(async (tx) => tx.create("hostedAccounts/y", { n: 3 }))).rejects.toThrow("the recovery drill writes nothing");
    await expect(wrapped.transaction(async (tx) => tx.delete("hostedAccounts/x"))).rejects.toThrow("the recovery drill writes nothing");
    expect(await base.get("hostedAccounts/x")).toEqual({ n: 1 });
    expect(await base.get("hostedAccounts/y")).toBeNull();
  });
});
