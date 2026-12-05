import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { MemoryGcsStorageDriver } from "../../../core/src/gcs-driver.ts";
import type { AuditExport } from "../../../core/src/studio/audit-export.ts";
import { validateAuditExport } from "../../../core/src/studio/audit-export.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../src/hosted/artifact-grants.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath, type StateDatabase } from "../../src/hosted/production-state.ts";
import { writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { studioArtifactRevisionPath, studioDigest, studioReviewChallengePath } from "../../src/hosted/studio/contract.ts";
import { buildStudioAuditExport, studioArchiveFence, STUDIO_AUDIT_EXPORT_MAX_BYTES } from "../../src/hosted/studio/delivery/archive.ts";
import { checkStudioAuditExportMedia } from "../../src/hosted/studio/delivery/archive-check.ts";
import { studioStoredBytesOf } from "../../src/hosted/studio/delivery/stored-bytes.ts";
import { STUDIO_MEDIA_PREFIX } from "../../src/hosted/studio/media-store.ts";
import type { StudioGateRelease } from "../../../core/src/studio/gate-release.ts";
import { STUDIO_STAGE_NOTE_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import { studioStageNotePath, studioStageNotesHeadPath } from "../../src/hosted/studio/stage-calls.ts";
import { F3_ACCOUNT_ID, F3_PRODUCTION_ID, seedF3 } from "./fixtures/produce-production.ts";

const address = { accountId: F3_ACCOUNT_ID, productionId: F3_PRODUCTION_ID };
const owner = { kind: "person", accountId: address.accountId } as const;
const clock = () => Date.UTC(2026, 10, 16, 12);
let release: StudioGateRelease | null = null;
const digestOf = (bytes: Uint8Array): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const pathOf = (digest: string): string => `${STUDIO_MEDIA_PREFIX}/sha256/${digest.slice(7, 9)}/${digest.slice(7)}`;
const bytesOf = (text: string, size: number): Uint8Array => { const bytes = new Uint8Array(size); bytes.set(Buffer.from(text)); for (let i = text.length; i < size; i++) bytes[i] = (i * 31) % 251; return bytes; };
const BUCKET = "archive-bucket";

async function world(): Promise<MemoryStateDatabase> {
  const db = new MemoryStateDatabase();
  release = (await seedF3(db, { clock })).release;
  return db;
}
async function addMaster(db: StateDatabase, artifactId: string, bytes: Uint8Array, baseRevision: number | null = null): Promise<string> {
  const digest = digestOf(bytes);
  await db.transaction(async (tx) => {
    tx.create(hostedArtifactPath(address.accountId, digest), { digest, mediaType: "video/mp4", bytes: bytes.byteLength, verifiedAtMs: clock() });
    tx.create(hostedArtifactProductionGrantPath(address.accountId, digest, address.productionId), { digest, productionId: address.productionId });
  });
  await writeStudioArtifact(db, { lineage: { from: "no_recording_content" }, ...address, artifactId, type: "master", baseRevision, content: null, digest, author: { kind: "system", component: "test" }, origin: "transform", inputs: [], inputDigest: studioDigest(`input-${digest}`), summary: "A master" }, { clock });
  return digest;
}
const build = (db: StateDatabase, options: { readonly maxBytes?: number } = {}) => buildStudioAuditExport(db, address, { release, ...options });
const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

describe("the audit export builder", () => {
  test("names every section of the production, validates against the mirror, and every record the heads name is in it", async () => {
    const db = await world();
    const real = await addMaster(db, "master/vertical", bytesOf("a stored master", 2048));
    const built = await build(db);
    expect(validateAuditExport(JSON.parse(text(built.bytes))).valid).toBe(true);
    expect(text(built.bytes).endsWith("}\n")).toBe(true);
    expect(built.value.production).toMatchObject({ productionId: address.productionId, accountId: address.accountId, policyVersion: 1 });
    expect(built.value.history.length).toBe(built.fence.history.sequence);
    expect(built.value.history.length).toBeGreaterThan(0);
    expect(built.value.policy.length).toBeGreaterThanOrEqual(1);
    const ids = built.value.artifacts.map((artifact) => artifact.artifactId);
    expect(ids).toEqual([...ids].sort());
    expect(ids).toContain("master/vertical");
    expect(ids).toContain("production-plan");
    expect(built.value.media.map((item) => item.digest)).toContain(real);
    expect(built.value.media.find((item) => item.digest === real)).toEqual({ digest: real, bytes: 2048, mediaType: "video/mp4" });
    expect([...built.value.media].map((item) => item.digest)).toEqual([...built.value.media.map((item) => item.digest)].sort());
    expect(built.request.missing).toEqual([]);
    expect(built.request.expected).toBe(built.request.found);
    expect(built.counts.files).toBe(built.value.media.length);
    expect(built.counts.revisions).toBe(built.value.artifacts.flatMap((artifact) => artifact.revisions).length);
    expect(built.counts.fileBytes).toBe(built.value.media.reduce((sum, item) => sum + item.bytes, 0));
    expect(built.digest).toBe(digestOf(built.bytes));
    expect(built.fence).toEqual(await studioArchiveFence(db, address));
  });

  test("two builds of the same state are byte-identical", async () => {
    const db = await world();
    const first = await build(db);
    const second = await build(db);
    expect(text(second.bytes)).toBe(text(first.bytes));
    expect(second.digest).toBe(first.digest);
  });

  test("a change while the state is read rebuilds at the new state", async () => {
    const db = await world();
    let reads = 0, changed = false;
    const moving: StateDatabase = {
      ...db, transaction: db.transaction.bind(db), listActions: db.listActions.bind(db),
      get: async (path) => {
        if (++reads === 40 && !changed) { changed = true; await addMaster(db, "master/vertical", bytesOf("arrives mid-build", 512)); }
        return db.get(path);
      },
    };
    const built = await build(moving);
    expect(changed).toBe(true);
    expect(built.value.artifacts.map((artifact) => artifact.artifactId)).toContain("master/vertical");
    expect(built.fence).toEqual(await studioArchiveFence(db, address));
  });

  test("a state that never holds still fails records_missing", async () => {
    const db = await world();
    let reads = 0, revision = 0, busy = false;
    const moving: StateDatabase = {
      ...db, transaction: db.transaction.bind(db), listActions: db.listActions.bind(db),
      get: async (path) => {
        if (++reads % 700 === 0 && !busy) { busy = true; await addMaster(db, "master/vertical", bytesOf(`moves ${revision}`, 64), revision === 0 ? null : revision); revision++; busy = false; }
        return db.get(path);
      },
    };
    await expect(build(moving)).rejects.toMatchObject({ name: "StudioDeliveryFailure", code: "records_missing" });
  });

  test("a deleted record is named in request.missing and the export is still made", async () => {
    const db = await world();
    await addMaster(db, "master/vertical", bytesOf("revision one", 128));
    await addMaster(db, "master/vertical", bytesOf("revision two", 128), 1);
    await addMaster(db, "master/other", bytesOf("other one", 128));
    await addMaster(db, "master/other", bytesOf("other two", 128), 1);
    await db.transaction(async (tx) => {
      tx.delete(studioArtifactRevisionPath(address.accountId, address.productionId, "master/vertical", 1));
      tx.set(studioArtifactRevisionPath(address.accountId, address.productionId, "master/other", 2), { not: "a revision" });
    });
    const built = await build(db);
    expect(built.request.missing).toEqual(["artifact/master/other/2", "artifact/master/vertical/1", "run"]);
    expect(built.request.found).toBe(built.request.expected - 3);
    expect(built.value.artifacts.find((artifact) => artifact.artifactId === "master/vertical")!.revisions.map((item) => item.record.revision)).toEqual([2]);
  });

  test("a missing history entry is named, and a history whose entries all exist but disagree still fails", async () => {
    const db = await world();
    const base = `${hostedProductionPath(address.accountId, address.productionId)}/history/${String(1).padStart(20, "0")}`;
    const entry = await db.get<Record<string, unknown>>(base);
    expect(entry).not.toBeNull();
    await db.transaction(async (tx) => tx.delete(base));
    expect((await build(db)).request.missing).toEqual(["history/1"]);
    await db.transaction(async (tx) => tx.create(base, { ...entry, eventId: "forged" }));
    await expect(build(db)).rejects.toThrow();
  });

  test("an export above the limit fails export_too_large, and the limit is 512 MiB", async () => {
    const db = await world();
    expect(STUDIO_AUDIT_EXPORT_MAX_BYTES).toBe(512 * 1024 * 1024);
    await expect(build(db, { maxBytes: 100 })).rejects.toMatchObject({ name: "StudioDeliveryFailure", code: "export_too_large" });
  });

  test("sessions, vault values, OAuth grants and passkey challenges are not in the export", async () => {
    const db = await world();
    const production = hostedProductionPath(address.accountId, address.productionId);
    const seeds = { session: "SESSION-TOKEN-4e1d9b", vault: "VAULT-VALUE-77aa31", oauth: "OAUTH-GRANT-c0ffee", challenge: "PASSKEY-CHALLENGE-5d5d5d" };
    await db.transaction(async (tx) => {
      tx.create(`${production}/sessions/s1`, { token: seeds.session });
      tx.create(`${production}/vault/openai`, { value: seeds.vault });
      tx.create(`${production}/oauth/google`, { grant: seeds.oauth });
      tx.create(studioReviewChallengePath(address.accountId, address.productionId, "challenge_1"), { challenge: seeds.challenge, decision: "approve" });
      tx.create(`hostedAccounts/${address.accountId}/sessions/s2`, { token: seeds.session });
    });
    const body = text((await build(db)).bytes);
    for (const seed of Object.values(seeds)) expect(body).not.toContain(seed);
  });

  test("a credential shape in a record the builder reads is refused by the mirror's net, not exported", async () => {
    const shapes = [`sk-${"a".repeat(30)}`, `AIza${"b".repeat(35)}`, `ya29.${"c".repeat(30)}`, "https://user:pass@example.org/x", "https://example.org/x?token=abc123", "Bearer abcdef0123456789xyz", `re_${"d".repeat(30)}`, `sk_${"e".repeat(30)}`, `12345678-1234-1234-1234-123456789abc:${"f".repeat(40)}`, "https://storage.example/o?X-Goog-Signature=abc"];
    for (const shape of shapes) {
      const db = await world();
      await db.transaction(async (tx) => {
        tx.create(studioStageNotesHeadPath(address, "release"), { format: STUDIO_STAGE_NOTE_HEAD_FORMAT, productionId: address.productionId, stageId: "release", notes: [{ id: "note_1", answer: false, withdrawal: false }] });
        tx.create(studioStageNotePath(address, "release", "note_1"), { body: shape });
      });
      await expect(build(db)).rejects.toThrow();
    }
  });
});

describe("the Digest check", () => {
  interface Entry { readonly digest: string; readonly bytes: number; readonly mediaType: string }
  const entry = (digest: string, bytes: number): Entry => ({ digest, bytes, mediaType: "video/mp4" });
  const valueOf = (...media: Entry[]): AuditExport => ({ media } as unknown as AuditExport);

  test("a file that is stored whole passes, and nothing is reported", async () => {
    const driver = new MemoryGcsStorageDriver();
    const bytes = bytesOf("whole", 4096);
    await driver.upload(BUCKET, pathOf(digestOf(bytes)), bytes);
    expect(await checkStudioAuditExportMedia(studioStoredBytesOf(driver, BUCKET), valueOf(entry(digestOf(bytes), 4096)))).toEqual({ files: 1, bytes: 4096, mismatched: [], missing: [] });
  });

  test("a missing object is reported missing and a replaced object, even of the same size, is reported mismatched", async () => {
    const driver = new MemoryGcsStorageDriver();
    const kept = bytesOf("kept", 1024), replaced = bytesOf("replaced original", 1024), gone = bytesOf("gone", 1024), shorter = bytesOf("shorter original", 1024);
    for (const bytes of [kept, replaced, shorter]) await driver.upload(BUCKET, pathOf(digestOf(bytes)), bytes);
    await driver.upload(BUCKET, pathOf(digestOf(replaced)), bytesOf("another thing under the same name", 1024));
    await driver.upload(BUCKET, pathOf(digestOf(shorter)), bytesOf("shorter", 1000));
    const check = await checkStudioAuditExportMedia(studioStoredBytesOf(driver, BUCKET), valueOf(...[kept, replaced, gone, shorter].map((bytes) => entry(digestOf(bytes), 1024)).sort((a, b) => a.digest < b.digest ? -1 : 1)));
    expect(check.files).toBe(4);
    expect(check.missing).toEqual([digestOf(gone)]);
    expect([...check.mismatched].sort()).toEqual([digestOf(replaced), digestOf(shorter)].sort());
  });
});
