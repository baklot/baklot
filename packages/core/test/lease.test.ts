import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MemoryGcsStorageDriver } from "../src/gcs-driver.ts";
import {
  AccountStateLease,
  acquireAccountLease,
  DEFAULT_LEASE_STALE_MS,
  type AccountLeaseHandle,
} from "../src/lease.ts";

describe("AccountStateLease", () => {
  let driver: MemoryGcsStorageDriver;
  let leaseManager: AccountStateLease;
  let tempDir: string;
  const BUCKET = "test-backlot-state";
  const ACCOUNT = "acc_production_test";

  beforeEach(async () => {
    driver = new MemoryGcsStorageDriver();
    leaseManager = new AccountStateLease(BUCKET, driver);
    tempDir = path.join(os.tmpdir(), `backlot-lease-test-${crypto.randomUUID()}`);
    await fs.promises.mkdir(tempDir, { recursive: true });
  });

  afterEach(async () => {
    driver.clear();
    await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  it("proves acquisition, refusal of second worker, release, and subsequent success", async () => {
    const t0 = new Date("2026-10-13T10:00:00.000Z");

    // 1. First worker acquires lease
    console.log("[Sequence Step 1] Worker 1 attempts to acquire lease for account", ACCOUNT);
    const firstAcquire = await leaseManager.acquire({
      bucket: BUCKET,
      accountId: ACCOUNT,
      jobId: "job_worker_1",
      workerId: "worker_inst_1",
      now: t0,
      staleMs: 60_000,
      localWorkDir: tempDir,
      storageDriver: driver,
    });

    expect(firstAcquire.ok).toBe(true);
    if (!firstAcquire.ok) {
      return;
    }
    const handle1: AccountLeaseHandle = firstAcquire.handle;
    console.log(
      `[Sequence Step 1 Output] Lease acquired by worker '${handle1.workerId}' for job '${handle1.jobId}', expiresAt: ${handle1.expiresAt}`
    );
    expect(handle1.workerId).toBe("worker_inst_1");
    expect(handle1.jobId).toBe("job_worker_1");

    // 2. Second worker attempts acquisition while first is active: must refuse
    const t1 = new Date("2026-10-13T10:00:20.000Z");
    console.log("[Sequence Step 2] Worker 2 attempts to acquire lease while Worker 1 is running");
    const secondAcquire = await leaseManager.acquire({
      bucket: BUCKET,
      accountId: ACCOUNT,
      jobId: "job_worker_2",
      workerId: "worker_inst_2",
      now: t1,
      staleMs: 60_000,
      localWorkDir: tempDir,
      storageDriver: driver,
    });

    expect(secondAcquire.ok).toBe(false);
    if (secondAcquire.ok) {
      return;
    }
    console.log(
      `[Sequence Step 2 Output] Acquisition refused: reason=${secondAcquire.reason}, heldBy=${secondAcquire.heldBy}, expiresAt=${secondAcquire.expiresAt}`
    );
    expect(secondAcquire.reason).toBe("lease_held");
    expect(secondAcquire.heldBy).toBe("worker_inst_1");
    expect(secondAcquire.jobId).toBe("job_worker_1");

    // 3. First worker completes work, writes back state, and releases lease
    console.log("[Sequence Step 3] Worker 1 finishes and releases lease");
    const releaseResult = await handle1.release();
    expect(releaseResult).toBe(true);
    console.log(`[Sequence Step 3 Output] Worker 1 released lease: ${releaseResult}`);

    // 4. Second worker then attempts acquisition again: must succeed now
    const t2 = new Date("2026-10-13T10:00:25.000Z");
    console.log("[Sequence Step 4] Worker 2 re-attempts acquisition after release");
    const thirdAcquire = await leaseManager.acquire({
      bucket: BUCKET,
      accountId: ACCOUNT,
      jobId: "job_worker_2",
      workerId: "worker_inst_2",
      now: t2,
      staleMs: 60_000,
      localWorkDir: tempDir,
      storageDriver: driver,
    });

    expect(thirdAcquire.ok).toBe(true);
    if (!thirdAcquire.ok) {
      return;
    }
    const handle2: AccountLeaseHandle = thirdAcquire.handle;
    console.log(
      `[Sequence Step 4 Output] Lease successfully acquired by worker '${handle2.workerId}' for job '${handle2.jobId}'`
    );
    expect(handle2.workerId).toBe("worker_inst_2");
    expect(handle2.jobId).toBe("job_worker_2");

    await handle2.release();
  });

  it("proves a worker killed mid-run leaves a lease that expires rather than stranding", async () => {
    const t0 = new Date("2026-10-13T12:00:00.000Z");
    const staleMs = 60_000;

    console.log("[Crash Test Step 1] Worker 1 acquires lease with 60s expiry window");
    const firstAcquire = await leaseManager.acquire({
      bucket: BUCKET,
      accountId: ACCOUNT,
      jobId: "job_crashed_worker",
      workerId: "worker_crashed_inst",
      now: t0,
      staleMs,
      localWorkDir: tempDir,
      storageDriver: driver,
    });

    expect(firstAcquire.ok).toBe(true);
    if (!firstAcquire.ok) {
      return;
    }
    const handle: AccountLeaseHandle = firstAcquire.handle;
    console.log(
      `[Crash Test Step 1 Output] Worker 1 acquired lease until ${handle.expiresAt}`
    );

    // Simulate crash: worker is killed (SIGKILL), process terminates without calling release() or heartbeat()
    console.log("[Crash Test Step 2] Worker 1 killed mid-run (simulated crash, no release called)");

    // While lease is still within stale window (T + 30s), second worker is refused
    const tMid = new Date("2026-10-13T12:00:30.000Z");
    console.log("[Crash Test Step 3] Worker 2 attempts acquisition before lease expires (at T+30s)");
    const midAcquire = await leaseManager.acquire({
      bucket: BUCKET,
      accountId: ACCOUNT,
      jobId: "job_recovery_worker",
      workerId: "worker_recovery_inst",
      now: tMid,
      staleMs,
      localWorkDir: tempDir,
      storageDriver: driver,
    });

    expect(midAcquire.ok).toBe(false);
    console.log("[Crash Test Step 3 Output] Worker 2 refused while lease unexpired");

    // After stale window has elapsed (T + 75s > 60s expiry), worker 2 attempts acquisition
    const tExpired = new Date("2026-10-13T12:01:15.000Z");
    console.log("[Crash Test Step 4] Worker 2 attempts acquisition after lease expiry (at T+75s)");
    const recoveryAcquire = await leaseManager.acquire({
      bucket: BUCKET,
      accountId: ACCOUNT,
      jobId: "job_recovery_worker",
      workerId: "worker_recovery_inst",
      now: tExpired,
      staleMs,
      localWorkDir: tempDir,
      storageDriver: driver,
    });

    expect(recoveryAcquire.ok).toBe(true);
    if (!recoveryAcquire.ok) {
      return;
    }

    console.log(
      `[Crash Test Step 4 Output] Lease takeover succeeded: tookOverFrom=${recoveryAcquire.tookOverFrom}, newWorker=${recoveryAcquire.handle.workerId}`
    );
    expect(recoveryAcquire.tookOverFrom).toBe("worker_crashed_inst");
    expect(recoveryAcquire.handle.workerId).toBe("worker_recovery_inst");

    await recoveryAcquire.handle.release();
  });

  it("proves heartbeat refreshes lease and prevents takeover", async () => {
    const t0 = new Date("2026-10-13T14:00:00.000Z");
    const staleMs = 60_000;

    const first = await leaseManager.acquire({
      bucket: BUCKET,
      accountId: ACCOUNT,
      jobId: "job_active_worker",
      workerId: "worker_active",
      now: t0,
      staleMs,
      localWorkDir: tempDir,
      storageDriver: driver,
    });

    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }

    // Heartbeat at T+50s extends expiry to T+110s
    const tHeartbeat = new Date("2026-10-13T14:00:50.000Z");
    const hbOk = await first.handle.heartbeat(tHeartbeat);
    expect(hbOk).toBe(true);

    // At T+70s (which would have been stale without heartbeat), second worker is still refused
    const tCheck = new Date("2026-10-13T14:01:10.000Z");
    const second = await leaseManager.acquire({
      bucket: BUCKET,
      accountId: ACCOUNT,
      jobId: "job_intruder",
      workerId: "worker_intruder",
      now: tCheck,
      staleMs,
      localWorkDir: tempDir,
      storageDriver: driver,
    });

    expect(second.ok).toBe(false);

    await first.handle.release();
  });
});
