import type { OmniDatabase } from "./db.ts";
import { type GcsStorageDriver, CloudGcsStorageDriver } from "./gcs-driver.ts";
import type { ShotConformanceRecord } from "./domain.ts";
export type ProductionStage = "intent" | "produce" | "deliver" | "completed" | "failed";
export type JobStatus = "running" | "completed" | "failed" | "awaiting_approval";

export interface ShotCheckSummary {
  readonly department: string;
  readonly result: string;
  readonly reason?: string | undefined;
}

export interface ShotVerdictSummary {
  readonly shotId: string;
  readonly sceneId: string;
  readonly state: string;
  readonly selectedDigest: string | null;
  readonly attempts: number;
  readonly status: "pass" | "reject" | "inconclusive" | "pending";
  readonly checks: readonly ShotCheckSummary[];
  readonly conformance?: ShotConformanceRecord | null | undefined;
  readonly candidateDigest?: string | null | undefined;
  readonly reviewStripDigest?: string | null | undefined;
  readonly holdReasons?: readonly string[] | undefined;
}

export interface JobStatusDocument {
  readonly jobId: string;
  readonly accountId: string;
  readonly productionId: string;
  readonly stage: ProductionStage;
  readonly status: JobStatus;
  readonly shotVerdicts: readonly ShotVerdictSummary[];
  readonly totalSpentCents: number;
  readonly spendCapCents: number;
  readonly updatedAt: string;
  readonly artifactDigest?: string | undefined;
  readonly timelineBundleDigest?: string | undefined;
  readonly error?: string | undefined;
  readonly reviewUrl?: string | undefined;
}

export interface BuildJobStatusOptions {
  readonly accountId: string;
  readonly jobId: string;
  readonly productionId: string;
  readonly stage: ProductionStage;
  readonly status?: JobStatus | undefined;
  readonly artifactDigest?: string | undefined;
  readonly timelineBundleDigest?: string | undefined;
  readonly error?: string | undefined;
  readonly reviewUrl?: string | undefined;
  readonly now?: Date | undefined;
}

/**
 * Builds a read-only status projection from the authoritative SQLite database.
 * Authority stays strictly in SQLite; the projection answers "where is it up to".
 */
export function buildJobStatus(db: OmniDatabase, options: BuildJobStatusOptions): JobStatusDocument {
  const now = options.now ?? new Date();
  const prod = db.getProduction(options.productionId);

  const spendCapCents = prod?.spend_cap_cents ?? 0;

  // Compute spend to date from cost reservations
  const spendRow = db.db
    .query<{ total: number | null }, [string]>(
      `SELECT SUM(CASE WHEN state = 'settled' THEN settled_cents ELSE max_cents END) as total
       FROM cost_reservation
       WHERE production_id = ? AND state IN ('reserved', 'settled')`
    )
    .get(options.productionId);
  const totalSpentCents = spendRow?.total ?? 0;

  // Retrieve shots belonging to this production
  let shotRows = db.db
    .query<
      {
        id: string;
        scene_id: string;
        ordinal: number;
        state: string;
        selected_digest: string | null;
        conformance?: string | null;
        attempts: number | null;
      },
      [string]
    >(
      `SELECT s.id, s.scene_id, s.ordinal, s.state, s.selected_digest, s.conformance, l.generation_attempts as attempts
       FROM shot s
       JOIN scene sc ON s.scene_id = sc.id
       LEFT JOIN shot_lineage l ON s.id = l.shot_id
       WHERE sc.production_id = ?
       ORDER BY sc.ordinal ASC, s.ordinal ASC`
    )
    .all(options.productionId);

  if (shotRows.length === 0) {
    try {
      shotRows = db.db
        .query<
          {
            id: string;
            scene_id: string;
            ordinal: number;
            state: string;
            selected_digest: string | null;
            conformance?: string | null;
            attempts: number | null;
          },
          []
        >(
          `SELECT s.id, s.scene_id, s.ordinal, s.state, s.selected_digest, s.conformance, l.generation_attempts as attempts
           FROM shot s
           LEFT JOIN shot_lineage l ON s.id = l.shot_id
           ORDER BY s.ordinal ASC`
        )
        .all();
    } catch {}
  }

  const shotVerdicts: ShotVerdictSummary[] = [];

  for (const s of shotRows) {
    let verdictStatus: "pass" | "reject" | "inconclusive" | "pending" = "pending";
    const checks: ShotCheckSummary[] = [];
    let candidateDigest: string | null = null;
    let reviewStripDigest: string | null = null;
    let holdReasons: string[] | undefined = undefined;

    try {
      const candidateRow = db.db
        .query<{ digest: string }, [string]>(
          "SELECT digest FROM candidate WHERE shot_id = ? ORDER BY attempt DESC LIMIT 1"
        )
        .get(s.id);
      if (candidateRow?.digest) {
        candidateDigest = candidateRow.digest;
      }
    } catch {
      // Candidate table may not exist in lightweight schemas
    }

    const digestToLookup = s.selected_digest ?? candidateDigest;
    if (digestToLookup) {
      try {
        const vRow = db.db
          .query<{ status: string; checks: string; raw_response: string | null }, [string]>(
            "SELECT status, checks, raw_response FROM verdict WHERE artifact_digest = ? ORDER BY created_at DESC LIMIT 1"
          )
          .get(digestToLookup);
        if (vRow) {
          verdictStatus = vRow.status as "pass" | "reject" | "inconclusive";
          try {
            const parsedChecks = JSON.parse(vRow.checks);
            if (Array.isArray(parsedChecks)) {
              for (const c of parsedChecks) {
                checks.push({
                  department: c.department,
                  result: c.result,
                  reason: c.reason,
                });
              }
            }
          } catch {}
          if (vRow.raw_response) {
            try {
              const raw = JSON.parse(vRow.raw_response);
              if (raw && typeof raw === "object") {
                if (typeof raw.reviewStripDigest === "string") {
                  reviewStripDigest = raw.reviewStripDigest;
                }
                if (Array.isArray(raw.holdReasons)) {
                  holdReasons = raw.holdReasons as string[];
                }
              }
            } catch {}
          }
        } else {
          verdictStatus = s.state === "accepted" ? "pass" : "pending";
        }
      } catch {
        const verdicts = db.getVerdictsForArtifact(digestToLookup);
        const v = verdicts[0];
        if (v) {
          verdictStatus = v.status;
          for (const c of v.checks) {
            checks.push({
              department: c.department,
              result: c.result,
              reason: c.reason,
            });
          }
        } else {
          verdictStatus = s.state === "accepted" ? "pass" : "pending";
        }
      }
    } else if (s.state === "rejected") {
      verdictStatus = "reject";
    }

    if (s.state === "held" && verdictStatus === "pending") {
      verdictStatus = "inconclusive";
    }
    let conformanceRecord: ShotConformanceRecord | null = null;
    if (s.conformance) {
      try {
        conformanceRecord = JSON.parse(s.conformance) as ShotConformanceRecord;
      } catch {
        // Fallback on corrupt JSON
      }
    }

    shotVerdicts.push({
      shotId: s.id,
      sceneId: s.scene_id,
      state: s.state,
      selectedDigest: s.selected_digest,
      attempts: s.attempts ?? 0,
      status: verdictStatus,
      checks,
      conformance: conformanceRecord,
      ...(candidateDigest ? { candidateDigest } : {}),
      ...(reviewStripDigest ? { reviewStripDigest } : {}),
      ...(holdReasons && holdReasons.length > 0 ? { holdReasons } : {}),
    });
  }

  const overallStatus = options.status ?? (options.stage === "completed" ? "completed" : options.stage === "failed" ? "failed" : "running");
  let artifactDigest = options.artifactDigest;
  let timelineBundleDigest = options.timelineBundleDigest;
  if (!artifactDigest || !timelineBundleDigest) {
    try {
      const renderRow = db.db
        .query<{ digest: string; timeline_bundle_digest?: string | null }, [string]>(
          `SELECT digest, timeline_bundle_digest FROM render
           WHERE production_id = ? AND scope = 'final'
           ORDER BY created_at DESC LIMIT 1`
        )
        .get(options.productionId);
      if (renderRow) {
        if (!artifactDigest && renderRow.digest) {
          artifactDigest = renderRow.digest;
        }
        if (!timelineBundleDigest && renderRow.timeline_bundle_digest) {
          timelineBundleDigest = renderRow.timeline_bundle_digest;
        }
      }
      if (!artifactDigest) {
        const approvalRow = db.db
          .query<{ artifact_digest: string }, []>(
            `SELECT artifact_digest FROM creative_approval
             ORDER BY approved_at DESC LIMIT 1`
          )
          .get();
        if (approvalRow?.artifact_digest) {
          artifactDigest = approvalRow.artifact_digest;
        }
      }
    } catch {
      // Tables may not exist in lightweight test schemas
    }
  }

  return {
    jobId: options.jobId,
    accountId: options.accountId,
    productionId: options.productionId,
    stage: options.stage,
    status: overallStatus,
    shotVerdicts,
    totalSpentCents,
    spendCapCents,
    updatedAt: now.toISOString(),
    ...(artifactDigest ? { artifactDigest } : {}),
    ...(timelineBundleDigest ? { timelineBundleDigest } : {}),
    ...(options.reviewUrl ? { reviewUrl: options.reviewUrl } : {}),
    error: options.error,
  };
}

export interface ProjectJobStatusOptions {
  readonly bucket: string;
  readonly status: JobStatusDocument;
  readonly driver?: GcsStorageDriver | undefined;
}

/**
 * Projects the status document to storage for the front door to inspect.
 */
export async function projectJobStatus(options: ProjectJobStatusOptions): Promise<void> {
  const driver = options.driver ?? new CloudGcsStorageDriver();
  const { accountId, jobId } = options.status;
  const jsonContent = JSON.stringify(options.status, null, 2);

  const jobStatusPath = `accounts/${accountId}/jobs/${jobId}/status.json`;
  const accountStatusPath = `accounts/${accountId}/status.json`;

  await driver.upload(options.bucket, jobStatusPath, jsonContent, {
    contentType: "application/json",
  });
  await driver.upload(options.bucket, accountStatusPath, jsonContent, {
    contentType: "application/json",
  });
}

/**
 * Reads the latest status projection for a job.
 */
export async function readJobStatus(
  bucket: string,
  accountId: string,
  jobId: string,
  driver?: GcsStorageDriver
): Promise<JobStatusDocument | null> {
  const activeDriver = driver ?? new CloudGcsStorageDriver();
  const jobStatusPath = `accounts/${accountId}/jobs/${jobId}/status.json`;
  const res = await activeDriver.download(bucket, jobStatusPath);
  if (!res) {
    return null;
  }
  return JSON.parse(Buffer.from(res.bytes).toString("utf8")) as JobStatusDocument;
}

export interface JobStartedDocument {
  readonly jobId: string;
  readonly accountId: string;
  readonly startedAt: string;
}

export interface RecordJobStartedOptions {
  readonly bucket: string;
  readonly accountId: string;
  readonly jobId: string;
  readonly driver?: GcsStorageDriver | undefined;
  readonly now?: Date | undefined;
}

/**
 * Records a started marker to storage before the worker performs any risky operations.
 */
export async function recordJobStarted(options: RecordJobStartedOptions): Promise<JobStartedDocument> {
  const driver = options.driver ?? new CloudGcsStorageDriver();
  const startedDoc: JobStartedDocument = {
    jobId: options.jobId,
    accountId: options.accountId,
    startedAt: (options.now ?? new Date()).toISOString(),
  };
  const startedPath = `accounts/${options.accountId}/jobs/${options.jobId}/started.json`;
  await driver.upload(options.bucket, startedPath, JSON.stringify(startedDoc, null, 2), {
    contentType: "application/json",
  });
  return startedDoc;
}

/**
 * Reads the started marker for a job if one exists.
 */
export async function readJobStarted(
  bucket: string,
  accountId: string,
  jobId: string,
  driver?: GcsStorageDriver
): Promise<JobStartedDocument | null> {
  const activeDriver = driver ?? new CloudGcsStorageDriver();
  const startedPath = `accounts/${accountId}/jobs/${jobId}/started.json`;
  const res = await activeDriver.download(bucket, startedPath);
  if (!res) {
    return null;
  }
  return JSON.parse(Buffer.from(res.bytes).toString("utf8")) as JobStartedDocument;
}
