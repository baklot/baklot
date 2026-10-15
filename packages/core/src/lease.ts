import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type OmniDatabase, openDatabase } from "./db.ts";
import { RunLock, type LockHandle } from "./lock.ts";
import {
  type GcsStorageDriver,
  CloudGcsStorageDriver,
  GcsPreconditionError,
} from "./gcs-driver.ts";

export const DEFAULT_LEASE_STALE_MS = 90_000;

export interface AccountLeaseRecord {
  readonly accountId: string;
  readonly jobId: string;
  readonly workerId: string;
  readonly acquiredAt: string;
  readonly heartbeatAt: string;
  readonly expiresAt: string;
  readonly staleMs: number;
  readonly released: boolean;
}

export class AccountLeaseRefusedError extends Error {
  readonly accountId: string;
  readonly heldBy: string;
  readonly jobId: string;
  readonly expiresAt: string;
  readonly heartbeatAt: string;

  constructor(info: {
    accountId: string;
    heldBy: string;
    jobId: string;
    expiresAt: string;
    heartbeatAt: string;
  }) {
    super(
      `Account state lease for account '${info.accountId}' refused: held by worker '${info.heldBy}' (job '${info.jobId}') until ${info.expiresAt}`
    );
    this.name = "AccountLeaseRefusedError";
    this.accountId = info.accountId;
    this.heldBy = info.heldBy;
    this.jobId = info.jobId;
    this.expiresAt = info.expiresAt;
    this.heartbeatAt = info.heartbeatAt;
  }
}

export interface AccountLeaseHandle {
  readonly accountId: string;
  readonly jobId: string;
  readonly workerId: string;
  readonly db: OmniDatabase;
  readonly localDbPath: string;
  readonly acquiredAt: string;
  readonly expiresAt: string;
  readonly tookOverFrom: string | null;
  heartbeat(now?: Date): Promise<boolean>;
  writeBack(): Promise<void>;
  release(): Promise<boolean>;
}

export type AcquireAccountLeaseResult =
  | {
      readonly ok: true;
      readonly handle: AccountLeaseHandle;
      readonly tookOverFrom: string | null;
    }
  | {
      readonly ok: false;
      readonly reason: "lease_held";
      readonly accountId: string;
      readonly heldBy: string;
      readonly jobId: string;
      readonly heartbeatAt: string;
      readonly expiresAt: string;
    };

export interface AcquireAccountLeaseOptions {
  readonly bucket: string;
  readonly accountId: string;
  readonly jobId: string;
  readonly workerId?: string | undefined;
  readonly productionId?: string | undefined;
  readonly staleMs?: number | undefined;
  readonly now?: Date | undefined;
  readonly localWorkDir?: string | undefined;
  readonly storageDriver?: GcsStorageDriver | undefined;
}

/**
 * Account state lease manager.
 * Holds one SQLite database per account in GCS under accounts/<accountId>/backlot.db.
 * Coordinates mutual exclusion across workers via accounts/<accountId>/lease.json
 * combined with the inner RunLock in packages/core/src/lock.ts.
 */
export class AccountStateLease {
  private readonly bucket: string;
  private readonly driver: GcsStorageDriver;

  constructor(bucket: string, driver?: GcsStorageDriver) {
    this.bucket = bucket;
    this.driver = driver ?? new CloudGcsStorageDriver();
  }

  async acquire(options: AcquireAccountLeaseOptions): Promise<AcquireAccountLeaseResult> {
    const { accountId, jobId } = options;
    const workerId = options.workerId ?? randomUUID();
    const staleMs = options.staleMs ?? DEFAULT_LEASE_STALE_MS;
    const now = options.now ?? new Date();
    const nowIso = now.toISOString();
    const expiresAt = new Date(now.getTime() + staleMs).toISOString();

    const leasePath = `accounts/${accountId}/lease.json`;
    const dbGcsPath = `accounts/${accountId}/backlot.db`;

    const currentLease = await this.driver.download(this.bucket, leasePath);
    let tookOverFrom: string | null = null;
    let leaseGeneration = 0;

    const newRecord: AccountLeaseRecord = {
      accountId,
      jobId,
      workerId,
      acquiredAt: nowIso,
      heartbeatAt: nowIso,
      expiresAt,
      staleMs,
      released: false,
    };

    if (!currentLease) {
      try {
        const uploadResult = await this.driver.upload(
          this.bucket,
          leasePath,
          JSON.stringify(newRecord, null, 2),
          {
            contentType: "application/json",
            precondition: { ifGenerationMatch: 0 },
          }
        );
        leaseGeneration = uploadResult.generation;
      } catch (err: unknown) {
        if (err instanceof GcsPreconditionError) {
          return this.acquire(options);
        }
        throw err;
      }
    } else {
      let existingRecord: AccountLeaseRecord;
      try {
        existingRecord = JSON.parse(Buffer.from(currentLease.bytes).toString("utf8")) as AccountLeaseRecord;
      } catch {
        existingRecord = {
          accountId,
          jobId: "corrupted",
          workerId: "unknown",
          acquiredAt: nowIso,
          heartbeatAt: nowIso,
          expiresAt: nowIso,
          staleMs,
          released: true,
        };
      }

      if (!existingRecord.released && nowIso < existingRecord.expiresAt) {
        return {
          ok: false,
          reason: "lease_held",
          accountId,
          heldBy: existingRecord.workerId,
          jobId: existingRecord.jobId,
          heartbeatAt: existingRecord.heartbeatAt,
          expiresAt: existingRecord.expiresAt,
        };
      }

      if (!existingRecord.released) {
        tookOverFrom = existingRecord.workerId;
      }

      try {
        const uploadResult = await this.driver.upload(
          this.bucket,
          leasePath,
          JSON.stringify(newRecord, null, 2),
          {
            contentType: "application/json",
            precondition: { ifGenerationMatch: currentLease.metadata.generation },
          }
        );
        leaseGeneration = uploadResult.generation;
      } catch (err: unknown) {
        if (err instanceof GcsPreconditionError) {
          return this.acquire(options);
        }
        throw err;
      }
    }

    const localBase = options.localWorkDir ?? path.join(os.tmpdir(), "backlot-worker", "leases");
    const localAccountDir = path.join(localBase, accountId);
    await fs.promises.mkdir(localAccountDir, { recursive: true });
    const localDbPath = path.join(localAccountDir, `backlot-${jobId}.db`);

    const gcsDb = await this.driver.download(this.bucket, dbGcsPath);
    if (gcsDb) {
      await fs.promises.writeFile(localDbPath, gcsDb.bytes);
    } else {
      await fs.promises.rm(localDbPath, { force: true });
    }

    const db = openDatabase(localDbPath);
    const runLock = new RunLock(db, staleMs);
    const targetProductionId = options.productionId ?? jobId;

    // Ensure production row exists if targetProductionId is specified and not present
    const existingProd = db.getProduction(targetProductionId);
    if (!existingProd) {
      db.insertProduction({
        id: targetProductionId,
        title: `Job ${jobId}`,
        kind: "spot",
        fps: 30,
        width: 1920,
        height: 1080,
        canon_version: "v1",
        rubric_version: "r1",
        spend_cap_cents: 500,
        max_operations: 100,
        created_at: nowIso,
      });
    }

    const lockResult = runLock.acquire(targetProductionId, now);
    if (!lockResult.ok) {
      await this.driver.upload(
        this.bucket,
        leasePath,
        JSON.stringify({ ...newRecord, released: true }, null, 2),
        {
          contentType: "application/json",
          precondition: { ifGenerationMatch: leaseGeneration },
        }
      ).catch(() => {});
      db.close();

      return {
        ok: false,
        reason: "lease_held",
        accountId,
        heldBy: lockResult.heldBy,
        jobId,
        heartbeatAt: lockResult.heartbeatAt,
        expiresAt: new Date(new Date(lockResult.heartbeatAt).getTime() + staleMs).toISOString(),
      };
    }

    const innerLockHandle: LockHandle = lockResult.handle;
    let currentGeneration = leaseGeneration;
    let active = true;

    const handle: AccountLeaseHandle = {
      accountId,
      jobId,
      workerId,
      db,
      localDbPath,
      acquiredAt: nowIso,
      expiresAt,
      tookOverFrom,

      heartbeat: async (hbNow: Date = new Date()): Promise<boolean> => {
        if (!active) {
          return false;
        }
        const hbNowIso = hbNow.toISOString();
        const hbExpiresAt = new Date(hbNow.getTime() + staleMs).toISOString();

        const updatedRecord: AccountLeaseRecord = {
          accountId,
          jobId,
          workerId,
          acquiredAt: nowIso,
          heartbeatAt: hbNowIso,
          expiresAt: hbExpiresAt,
          staleMs,
          released: false,
        };

        try {
          const res = await this.driver.upload(
            this.bucket,
            leasePath,
            JSON.stringify(updatedRecord, null, 2),
            {
              contentType: "application/json",
              precondition: { ifGenerationMatch: currentGeneration },
            }
          );
          currentGeneration = res.generation;
          const innerOk = runLock.heartbeat(innerLockHandle, hbNow);
          return innerOk;
        } catch {
          active = false;
          return false;
        }
      },

      writeBack: async (): Promise<void> => {
        try {
          db.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
        } catch {
          // Checkpoint failure should not block raw file read
        }
        const dbBytes = await fs.promises.readFile(localDbPath);
        await this.driver.upload(this.bucket, dbGcsPath, dbBytes, {
          contentType: "application/x-sqlite3",
        });
      },

      release: async (): Promise<boolean> => {
        if (!active) {
          return false;
        }
        active = false;

        runLock.release(innerLockHandle);

        try {
          await handle.writeBack();
        } catch (err) {
          console.error(`Failed to write back account database for ${accountId}:`, err);
        }

        const releasedRecord: AccountLeaseRecord = {
          accountId,
          jobId,
          workerId,
          acquiredAt: nowIso,
          heartbeatAt: new Date().toISOString(),
          expiresAt: new Date().toISOString(),
          staleMs,
          released: true,
        };

        try {
          await this.driver.upload(
            this.bucket,
            leasePath,
            JSON.stringify(releasedRecord, null, 2),
            {
              contentType: "application/json",
              precondition: { ifGenerationMatch: currentGeneration },
            }
          );
          return true;
        } catch {
          return false;
        } finally {
          db.close();
        }
      },
    };

    return {
      ok: true,
      handle,
      tookOverFrom,
    };
  }
}

export async function acquireAccountLease(options: AcquireAccountLeaseOptions): Promise<AcquireAccountLeaseResult> {
  const leaseManager = new AccountStateLease(options.bucket, options.storageDriver);
  return leaseManager.acquire(options);
}
