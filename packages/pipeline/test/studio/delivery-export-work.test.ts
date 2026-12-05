import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { MemoryGcsStorageDriver } from "../../../core/src/gcs-driver.ts";
import type { DeliveryWork } from "../../../core/src/studio/delivery-work.ts";
import { validateAuditExport } from "../../../core/src/studio/audit-export.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../src/hosted/artifact-grants.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { studioStarterPolicy } from "../../src/hosted/studio/starter.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath } from "../../src/hosted/production-state.ts";
import { readStudioActJournal } from "../../src/hosted/studio/act-journal-store.ts";
import { writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import { studioArchiveFence } from "../../src/hosted/studio/delivery/archive.ts";
import { runStudioExportWork } from "../../src/hosted/studio/delivery/export.ts";
import { readStudioRelease } from "../../src/hosted/studio/delivery/release.ts";
import { studioStoredBytesOf, type StudioStoredBytes } from "../../src/hosted/studio/delivery/stored-bytes.ts";
import { advanceStudioDeliveryWork, listStudioDeliveryWork, readLatestStudioDeliveryWork, runStudioDeliveryWork, type StudioDeliveryLease } from "../../src/hosted/studio/delivery/work.ts";
import { STUDIO_MEDIA_PREFIX } from "../../src/hosted/studio/media-store.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeHoldPath, type StudioResumeHold } from "../../src/hosted/studio/resume-hold.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { approveReleaseFreeze } from "./fixtures/release-approval.ts";

const address = { accountId: "export-account", productionId: "export-production" };
const owner = { kind: "person", accountId: address.accountId } as const;
const BUCKET = "export-bucket";
const digestOf = (bytes: Uint8Array): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const pathOf = (digest: string): string => `${STUDIO_MEDIA_PREFIX}/sha256/${digest.slice(7, 9)}/${digest.slice(7)}`;
const masterBytes = new TextEncoder().encode("the vertical master, stored whole".padEnd(1500, "."));
const releaseStage = Object.values(loadStudioStageRegistry().byId).find((stage) => stage.decision?.humanStage === "package")!.id;

interface World {
  readonly db: MemoryStateDatabase;
  readonly rt: StudioRuntime;
  readonly driver: MemoryGcsStorageDriver;
  readonly bytes: StudioStoredBytes;
  readonly launched: string[];
  readonly stored: Map<string, { readonly bytes: Uint8Array; readonly mediaType: string }>;
  readonly at: { now: number };
}
async function world(): Promise<World> {
  const db = new MemoryStateDatabase();
  const at = { now: Date.UTC(2026, 10, 16, 12) };
  // The release binds every master, so the stored one is made before the release is approved.
  await commissionStudioProduction(db, { ...address, budgetLimitMicros: 0, policy: studioStarterPolicy(address.productionId, owner, new Date(at.now).toISOString()) }, { clock: () => at.now });
  const digest = digestOf(masterBytes);
  await db.transaction(async (tx) => {
    tx.create(hostedArtifactPath(address.accountId, digest), { digest, mediaType: "video/mp4", bytes: masterBytes.byteLength, verifiedAtMs: at.now });
    tx.create(hostedArtifactProductionGrantPath(address.accountId, digest, address.productionId), { digest, productionId: address.productionId });
  });
  await writeStudioArtifact(db, { lineage: { from: "no_recording_content" }, ...address, artifactId: "master/vertical", type: "master", baseRevision: null, content: null, digest, author: { kind: "system", component: "test" }, origin: "transform", inputs: [], inputDigest: studioDigest("vertical"), summary: "A master" }, { clock: () => at.now });
  await approveReleaseFreeze(db, address, owner, () => at.now);
  const driver = new MemoryGcsStorageDriver();
  await driver.upload(BUCKET, pathOf(digest), masterBytes);
  const stored = new Map<string, { bytes: Uint8Array; mediaType: string }>();
  const launched: string[] = [];
  const rt = {
    db, clock: () => at.now,
    delivery: { jobs: { start: async ({ workId }: { workId: string }) => { launched.push(workId); return true; } }, signer: null, tool: null },
    media: {
      store: {
        artifactStore: (_owner: unknown, guard: (tx: unknown) => Promise<void>) => ({
          put: async (bytes: Uint8Array, mediaType: string) => { await guard(db); const digest = digestOf(bytes); stored.set(digest, { bytes, mediaType }); return { digest, bytes: bytes.byteLength, mediaType, path: "" }; },
        })
      }
    },
  } as unknown as StudioRuntime;
  return { db, rt, driver, bytes: studioStoredBytesOf(driver, BUCKET), launched, stored, at };
}
const releaseAct = async (db: MemoryStateDatabase) => ({ kind: "decision" as const, stageId: releaseStage, ids: [(await readStudioRelease(db, address))!.decisionId] });
const request = (requestId: string) => ({ kind: "request" as const, exportOf: "archive" as const, requestId });
const held: StudioResumeHold = { format: STUDIO_RESUME_HOLD_FORMAT, holdId: "03f16684-cb07-4897-82d8-0dbba29f369c", archivedAt: "2026-01-01T00:00:00.000Z", archivedBy: owner, source: { kind: "pause_act", id: "pause" }, state: "held" };

describe("export work", () => {
  test("recording a release queues one export, and a replayed release act queues none", async () => {
    const { rt, db, launched } = await world();
    const act = await releaseAct(db);
    const [id] = await advanceStudioDeliveryWork(rt, address, act);
    expect(id).toBeDefined();
    expect(launched).toEqual([id!]);
    expect(await readLatestStudioDeliveryWork(db, address, "export")).toMatchObject({ kind: "export", state: "queued", startedBy: { kind: "decision" }, inputDigest: studioDigest({ export: "release", decisionId: act.ids[0] }) });
    expect(await advanceStudioDeliveryWork(rt, address, act)).toEqual([]);
    expect((await listStudioDeliveryWork(db, address)).filter((record) => record.kind === "export")).toHaveLength(1);
  });

  test("a decision that is not the release, and an act that is not a decision, queue no export", async () => {
    const { rt, db } = await world();
    expect(await advanceStudioDeliveryWork(rt, address, { kind: "decision", stageId: releaseStage, ids: ["some-other-decision"] })).toEqual([]);
    expect(await advanceStudioDeliveryWork(rt, address, { kind: "decision", stageId: "brief" as never, ids: [(await readStudioRelease(db, address))!.decisionId] })).toEqual([]);
    expect(await advanceStudioDeliveryWork(rt, address, { kind: "state", cause: "work_finished" })).toEqual([]);
    expect(await readLatestStudioDeliveryWork(db, address, "export")).toBeNull();
  });

  test("the run builds the export, checks the bucket, stores the bytes and records the check and the fence", async () => {
    const { rt, db, bytes, stored } = await world();
    const [id] = await advanceStudioDeliveryWork(rt, address, await releaseAct(db));
    const record = await runStudioDeliveryWork(rt, address, id!, { runner: "job", bytes });
    expect(record.state).toBe("finished");
    const outputs = record.outputs;
    if (outputs?.kind !== "export") throw new Error("expected export outputs");
    expect(outputs.number).toBe(1);
    expect(outputs.name).toMatch(/-audit-1\.json$/);
    const file = stored.get(outputs.digest)!;
    expect(file.mediaType).toBe("application/json");
    expect(file.bytes.byteLength).toBe(outputs.bytes);
    expect(validateAuditExport(JSON.parse(new TextDecoder().decode(file.bytes))).valid).toBe(true);
    expect(outputs.check.request).toMatchObject({ missing: [] });
    expect(outputs.check.request.expected).toBe(outputs.check.request.found);
    // The fixture's own master has no object in the bucket; the one that was stored whole matches.
    expect(outputs.check.files).toBe(2);
    expect(outputs.check.missing).toHaveLength(1);
    expect(outputs.check.mismatched).toEqual([]);
    expect(outputs.counts.files).toBe(2);
    expect(outputs.fence).toEqual(await studioArchiveFence(db, address));
    const entries = Object.values((await readStudioActJournal(db, address))?.entries ?? {});
    expect(entries).toEqual([expect.objectContaining({ act: { kind: "work_finished", workId: id } })]);
  });

  test("a changed object in the bucket is reported by the check, and the export is still made", async () => {
    const { rt, db, bytes, driver } = await world();
    await driver.upload(BUCKET, pathOf(digestOf(masterBytes)), new TextEncoder().encode("replaced".padEnd(1500, "!")));
    const [id] = await advanceStudioDeliveryWork(rt, address, await releaseAct(db));
    const outputs = (await runStudioDeliveryWork(rt, address, id!, { runner: "job", bytes })).outputs;
    if (outputs?.kind !== "export") throw new Error("expected export outputs");
    expect(outputs.check.mismatched).toEqual([digestOf(masterBytes)]);
  });

  test("a request queues an export, a second request while it is queued or running is refused, and exports are numbered", async () => {
    const { rt, db, bytes } = await world();
    const [first] = await advanceStudioDeliveryWork(rt, address, request("r1"));
    await expect(advanceStudioDeliveryWork(rt, address, request("r2"))).rejects.toThrow("export_running");
    expect(await advanceStudioDeliveryWork(rt, address, request("r1"))).toEqual([]);
    expect((await runStudioDeliveryWork(rt, address, first!, { runner: "job", bytes })).outputs).toMatchObject({ number: 1 });
    expect(await advanceStudioDeliveryWork(rt, address, request("r1"))).toEqual([]);
    const [second] = await advanceStudioDeliveryWork(rt, address, request("r2"));
    expect(second).toBeDefined();
    expect((await runStudioDeliveryWork(rt, address, second!, { runner: "job", bytes })).outputs).toMatchObject({ number: 2, name: expect.stringMatching(/-audit-2\.json$/) });
    const [fromRelease] = await advanceStudioDeliveryWork(rt, address, await releaseAct(db));
    expect((await runStudioDeliveryWork(rt, address, fromRelease!, { runner: "job", bytes })).outputs).toMatchObject({ number: 3 });
  });

  test("Make again on Archive restarts the latest failed export under its own inputs, and there is nothing to make again before one exists", async () => {
    const { rt, db, bytes } = await world();
    const again = { kind: "again" as const, stageId: "archive" as const, person: owner };
    expect(await advanceStudioDeliveryWork(rt, address, again)).toEqual([]);
    const [first] = await advanceStudioDeliveryWork(rt, address, request("r1"));
    const failed = await runStudioDeliveryWork(rt, address, first!, { runner: "job" });
    expect(failed).toMatchObject({ state: "failed", failure: { code: "worker_unavailable" } });
    const [retry] = await advanceStudioDeliveryWork(rt, address, again);
    expect(retry).toBeDefined();
    expect(retry).not.toBe(first);
    expect(await readLatestStudioDeliveryWork(db, address, "export")).toMatchObject({ attempt: 2, inputDigest: failed.inputDigest });
    expect((await runStudioDeliveryWork(rt, address, retry!, { runner: "job", bytes })).outputs).toMatchObject({ number: 1 });
  });

  test("without a byte reader the export fails worker_unavailable, and writes no file", async () => {
    const { rt, stored } = await world();
    const [id] = await advanceStudioDeliveryWork(rt, address, request("r1"));
    expect(await runStudioDeliveryWork(rt, address, id!, { runner: "job" })).toMatchObject({ state: "failed", outputs: null, failure: { code: "worker_unavailable" } });
    expect(stored.size).toBe(0);
  });

  test("an export above the limit fails export_too_large", async () => {
    const { rt, bytes, stored } = await world();
    const [id] = await advanceStudioDeliveryWork(rt, address, request("r1"));
    const small = {
      masters: async (): Promise<never> => { throw new Error("unexpected masters"); },
      package: async (): Promise<never> => { throw new Error("unexpected package"); },
      export: (run: StudioRuntime, target: typeof address, record: DeliveryWork, lease: StudioDeliveryLease) => runStudioExportWork(run, target, record, lease, bytes, { maxBytes: 100 }),
    };
    expect(await runStudioDeliveryWork(rt, address, id!, { runner: "job", bytes, execute: small })).toMatchObject({ state: "failed", failure: { code: "export_too_large" } });
    expect(stored.size).toBe(0);
  });

  test("a held production stops the run: nothing is stored and the record is not settled", async () => {
    const { rt, db, driver, stored } = await world();
    const reader = studioStoredBytesOf(driver, BUCKET);
    const pausing: StudioStoredBytes = { hash: reader.hash, stat: async (digest) => { await db.transaction(async (tx) => tx.set(studioResumeHoldPath(address), held)); return reader.stat(digest); } };
    const [id] = await advanceStudioDeliveryWork(rt, address, request("r1"));
    await expect(runStudioDeliveryWork(rt, address, id!, { runner: "job", bytes: pausing })).rejects.toThrow("production_paused");
    expect(stored.size).toBe(0);
    expect(await readLatestStudioDeliveryWork(db, address, "export")).toMatchObject({ state: "running" });
  });

  test("the builder writes nothing to the production", async () => {
    const { rt, db, bytes } = await world();
    const [id] = await advanceStudioDeliveryWork(rt, address, request("r1"));
    const before = JSON.stringify(await db.get(hostedProductionPath(address.accountId, address.productionId)));
    await runStudioDeliveryWork(rt, address, id!, { runner: "job", bytes });
    expect(JSON.stringify(await db.get(hostedProductionPath(address.accountId, address.productionId)))).toBe(before);
  });
});
