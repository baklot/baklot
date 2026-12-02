import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryGcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { hostedProductionPath } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { readStudioActJournal } from "../../../packages/pipeline/src/hosted/studio/act-journal-store.ts";
import { readLatestStudioDeliveryWork, advanceStudioDeliveryWork, StudioDeliveryFailure } from "../../../packages/pipeline/src/hosted/studio/delivery/work.ts";
import { studioLiveHeadPath } from "../../../packages/pipeline/src/hosted/studio/live-feed.ts";
import { STUDIO_ADMISSION, STUDIO_STATE_FORMAT } from "../../../packages/pipeline/src/hosted/studio/kind.ts";
import type { StudioRuntime } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { readStudioDeliveryJobArguments, runStudioDeliveryJob } from "../server/delivery-job.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeHoldPath, StudioWorkStopped } from "../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import * as mediaJob from "../server/media-job.ts";

const address = { accountId: "account", productionId: "production" };
const digest = `sha256:${"1".repeat(64)}`;
const env = { STUDIO_GCP_PROJECT: "studio-test", STUDIO_FIRESTORE_DATABASE: "studio", STUDIO_MEDIA_BUCKET: "studio-test-media", STUDIO_INSPECTION_URL: "https://inspection.example.test", CLOUD_RUN_EXECUTION: "runner" };
const starts = { masters: async () => ({ inputDigest: digest }), package: async () => null };
const success = { masters: async () => ({ kind: "masters" as const, masters: [] }), package: async (): Promise<never> => { throw new Error("unexpected package"); } };

async function queued() {
  const db = new MemoryStateDatabase();
  await db.transaction(async (tx) => tx.create(hostedProductionPath(address.accountId, address.productionId), {
    id: address.productionId, revision: 1, status: "active", updatedAtMs: 0,
    state: { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT, policyVersion: 1, engine: null },
  }));
  const rt = { db, clock: () => Date.now(), delivery: { signer: null, tool: null, jobs: { start: async () => false } } } as unknown as StudioRuntime;
  const [id] = await advanceStudioDeliveryWork(rt, address, { kind: "state", cause: "test" }, { starts });
  if (!id) throw new Error("work was not queued");
  const dir = await mkdtemp(join(tmpdir(), "delivery-job-test-"));
  return { db, id, dir, args: ["--account", address.accountId, "--production", address.productionId, "--work", id], injection: {
    openDatabase: () => db, storage: { driver: new MemoryGcsStorageDriver(), cacheDir: dir },
    inspection: { localRunner: async () => { throw new Error("unexpected inspection"); } }, execute: success,
  } };
}

test("delivery arguments reject wrong shapes, ids and excessive lengths", () => {
  expect(readStudioDeliveryJobArguments(["--check"])).toBe("check");
  expect(readStudioDeliveryJobArguments(["--canary"])).toBe("canary");
  const args = ["--account", "account", "--production", "production", "--work", `dw_${"a".repeat(64)}`];
  expect(readStudioDeliveryJobArguments(args)).toEqual({ address, workId: args[5]! });
  for (const invalid of [[], ["--check", "extra"], [...args.slice(0, 5), "dw_bad"], [args[0]!, "x".repeat(501), ...args.slice(2)], [...args.slice(0, 3), "", ...args.slice(4)]]) {
    expect(() => readStudioDeliveryJobArguments(invalid)).toThrow();
  }
});

test("composition check validates all settings without opening a store", async () => {
  let opened = 0;
  const injection = { openDatabase: () => { opened++; throw new Error("unexpected database"); }, storage: { driver: new MemoryGcsStorageDriver(), cacheDir: "/unused" }, inspection: {} };
  expect(await runStudioDeliveryJob(env, ["--check"], injection)).toBe(0);
  expect(await runStudioDeliveryJob({ ...env, STUDIO_INSPECTION_URL: "http://bad" }, ["--check"], injection)).toBe(1);
  expect(opened).toBe(0);
});

test("the entry settles work, commits its journal and flushes the live feed", async () => {
  const w = await queued();
  try {
    expect(await runStudioDeliveryJob(env, w.args, w.injection)).toBe(0);
    expect(await readLatestStudioDeliveryWork(w.db, address, "masters")).toMatchObject({ workId: w.id, state: "finished", runner: "runner" });
    expect(Object.values((await readStudioActJournal(w.db, address))?.entries ?? {}).map((entry) => entry.act)).toEqual([{ kind: "work_finished", workId: w.id }]);
    expect(await w.db.get(studioLiveHeadPath(address))).not.toBeNull();
    expect(await runStudioDeliveryJob({ ...env, CLOUD_RUN_EXECUTION: "second-runner" }, w.args, w.injection)).toBe(0);
  } finally { await rm(w.dir, { recursive: true, force: true }); }
});

test("work this run settled as failed exits 1 and still journals its completion", async () => {
  const w = await queued();
  try {
    const execute = { ...success, masters: async (): Promise<never> => { throw new StudioDeliveryFailure("store_failed", "the store refused"); } };
    expect(await runStudioDeliveryJob(env, w.args, { ...w.injection, execute })).toBe(1);
    expect(await readLatestStudioDeliveryWork(w.db, address, "masters")).toMatchObject({ workId: w.id, state: "failed", failure: { code: "store_failed" } });
    expect(Object.values((await readStudioActJournal(w.db, address))?.entries ?? {}).map((entry) => entry.act)).toEqual([{ kind: "work_finished", workId: w.id }]);
  } finally { await rm(w.dir, { recursive: true, force: true }); }
});

test("a production held by a pause stops the run with an error and writes nothing", async () => {
  const w = await queued();
  try {
    await w.db.transaction(async (tx) => tx.set(studioResumeHoldPath(address), {
      format: STUDIO_RESUME_HOLD_FORMAT, holdId: "03f16684-cb07-4897-82d8-0dbba29f369c", archivedAt: "2026-01-01T00:00:00.000Z", archivedBy: { kind: "person", accountId: address.accountId },
      source: { kind: "pause_act", id: "pause" }, state: "held",
    }));
    await expect(runStudioDeliveryJob(env, w.args, w.injection)).rejects.toBeInstanceOf(StudioWorkStopped);
    expect((await readLatestStudioDeliveryWork(w.db, address, "masters"))?.state).toBe("queued");
    expect(await readStudioActJournal(w.db, address)).toBeNull();
  } finally { await rm(w.dir, { recursive: true, force: true }); }
});

test("a live claim exits without settling or journaling", async () => {
  const w = await queued();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  try {
    const execute = { ...success, masters: async () => { entered.resolve(); await release.promise; return { kind: "masters" as const, masters: [] }; } };
    const first = runStudioDeliveryJob(env, w.args, { ...w.injection, execute });
    await entered.promise;
    expect(await runStudioDeliveryJob({ ...env, CLOUD_RUN_EXECUTION: "other-runner" }, w.args, w.injection)).toBe(0);
    expect((await readLatestStudioDeliveryWork(w.db, address, "masters"))?.state).toBe("running");
    expect(await readStudioActJournal(w.db, address)).toBeNull();
    release.resolve();
    expect(await first).toBe(0);
  } finally { release.resolve(); await rm(w.dir, { recursive: true, force: true }); }
});

test("the entry waits for an in-process review job before returning", async () => {
  const w = await queued();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const spy = spyOn(mediaJob, "executeStudioMediaJob").mockImplementation(async () => { entered.resolve(); await release.promise; return 0; });
  try {
    const execute = { ...success, masters: async (rt: StudioRuntime) => {
      if (!rt.media) throw new Error("media missing");
      const accepted = await rt.media.jobs.start({ ...address, id: `rm_${"a".repeat(40)}`, epoch: null, attemptId: "03f16684-cb07-4897-82d8-0dbba29f369c", deadlineMs: Date.now() + 60_000, now: Date.now, authorize: async () => {} });
      if (!accepted) throw new Error("review refused");
      return { kind: "masters" as const, masters: [] };
    } };
    let done = false;
    const run = runStudioDeliveryJob(env, w.args, { ...w.injection, execute }).then((code) => { done = true; return code; });
    await entered.promise;
    // A real pause: an entry that did not wait would finish through file and store teardown, which no promise of this test exposes.
    await Bun.sleep(100);
    expect(done).toBe(false);
    release.resolve();
    expect(await run).toBe(0);
  } finally { release.resolve(); spy.mockRestore(); await rm(w.dir, { recursive: true, force: true }); }
});
