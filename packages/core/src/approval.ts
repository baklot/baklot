import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Plate approval record.
 *
 * Video re-synthesises the geometry the plate already got right and costs
 * roughly 0.40 dollars and 90 seconds per attempt. The still-first gate ensures
 * that no shot is submitted for image-to-video generation until its source
 * plate has been inspected and approved by a human reviewer.
 *
 * Approving one plate must never authorise animating a different one. The plate
 * digest is the immutable identity of the approved image.
 */
export interface PlateApproval {
  /** Digest of the approved plate image (sha256:<hex>). */
  readonly plateDigest: string;
  /** Shot identifier this approval applies to. */
  readonly shotId: string;
  /** Product canon version active when the review occurred. */
  readonly canonVersion: string;
  /** Identifier of the reviewer (human username or email). */
  readonly approver: string;
  /** ISO-8601 timestamp of when the approval was granted. */
  readonly approvedAt: string;
  /** Answers to human review questions from the constraint ledger. */
  readonly reviewAnswers: Record<string, string | boolean>;
  /** Optional alias for reviewAnswers. */
  readonly answers?: Record<string, string | boolean>;
  /** Optional notes from the reviewer. */
  readonly notes?: string;
}

/**
 * Helper to construct a validated PlateApproval record.
 */
export function createPlateApproval(params: {
  plateDigest: string;
  shotId: string;
  canonVersion?: string;
  approver?: string;
  approvedAt?: string;
  reviewAnswers?: Record<string, string | boolean>;
  notes?: string;
}): PlateApproval {
  const answers = params.reviewAnswers ? { ...params.reviewAnswers } : {};
  return {
    plateDigest: params.plateDigest.trim(),
    shotId: params.shotId.trim(),
    canonVersion: params.canonVersion ?? "1.0.0",
    approver: params.approver ?? "reviewer",
    approvedAt: params.approvedAt ?? new Date().toISOString(),
    reviewAnswers: answers,
    answers,
    ...(params.notes ? { notes: params.notes } : {}),
  };
}

/**
 * Thrown when a shot does not have an approved plate in the approval store.
 */
export class UnapprovedPlateError extends Error {
  readonly shotId: string;

  constructor(shotId: string, message?: string) {
    super(message ?? `Shot '${shotId}' has no approved plate.`);
    this.name = "UnapprovedPlateError";
    this.shotId = shotId;
  }
}
/**
 * Thrown when a plate being submitted for animation has a different digest
 * than the approved plate for that shot.
 */
export class PlateApprovalMismatchError extends UnapprovedPlateError {
  readonly expectedDigest: string;
  readonly actualDigest: string;

  constructor(
    shotId: string,
    expectedDigest: string,
    actualDigest: string,
    message?: string
  ) {
    super(
      shotId,
      message ??
        `Plate digest mismatch for shot '${shotId}': expected approved digest '${expectedDigest}', but got candidate digest '${actualDigest}'. Approving one plate does not authorise animating a different one.`
    );
    this.name = "PlateApprovalMismatchError";
    this.expectedDigest = expectedDigest;
    this.actualDigest = actualDigest;
  }
}

/**
 * Alias/subclass for PlateApprovalMismatchError.
 */
export class PlateDigestMismatchError extends PlateApprovalMismatchError {
  constructor(
    shotId: string,
    expectedDigest: string,
    actualDigest: string,
    message?: string
  ) {
    super(shotId, expectedDigest, actualDigest, message);
    this.name = "PlateDigestMismatchError";
  }
}

/**
 * Alias for UnapprovedPlateError.
 */
export class PlateNotApprovedError extends UnapprovedPlateError {
  constructor(shotId: string, message?: string) {
    super(shotId, message);
    this.name = "PlateNotApprovedError";
  }
}

/**
 * Append-only approval store backed by a JSON file.
 *
 * Approvals accumulate. A newer approval for the same shot represents the latest
 * authorized plate for that shot, but earlier approvals are never deleted from
 * the audit log.
 */
export class ApprovalStore {
  readonly filePath: string;
  private cachedRecords: PlateApproval[] = [];
  private lastMtimeMs = 0;

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
    this.reload();
  }

  static open(filePath: string): ApprovalStore {
    return new ApprovalStore(filePath);
  }

  /**
   * Reload approvals from disk.
   */
  reload(): readonly PlateApproval[] {
    if (!fs.existsSync(this.filePath)) {
      this.cachedRecords = [];
      this.lastMtimeMs = 0;
      return this.cachedRecords;
    }

    try {
      const stat = fs.statSync(this.filePath);
      const raw = fs.readFileSync(this.filePath, "utf8").trim();
      if (!raw) {
        this.cachedRecords = [];
      } else {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          this.cachedRecords = parsed;
        } else {
          this.cachedRecords = [];
        }
      }
      this.lastMtimeMs = stat.mtimeMs;
    } catch {
      this.cachedRecords = [];
    }
    return this.cachedRecords;
  }

  private ensureFresh(): void {
    if (!fs.existsSync(this.filePath)) {
      if (this.cachedRecords.length > 0) {
        this.cachedRecords = [];
        this.lastMtimeMs = 0;
      }
      return;
    }
    const stat = fs.statSync(this.filePath);
    if (stat.mtimeMs !== this.lastMtimeMs) {
      this.reload();
    }
  }

  /**
   * Append an approval to the store.
   *
   * Reloads disk state first so earlier approvals from other processes or instances
   * are never lost, then writes atomically to disk.
   */
  append(approval: PlateApproval): PlateApproval {
    if (!approval.shotId || typeof approval.shotId !== "string") {
      throw new Error("Invalid PlateApproval: shotId is required.");
    }
    if (!approval.plateDigest || typeof approval.plateDigest !== "string") {
      throw new Error("Invalid PlateApproval: plateDigest is required.");
    }

    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });

    let current: PlateApproval[] = [];
    if (fs.existsSync(this.filePath)) {
      const raw = fs.readFileSync(this.filePath, "utf8").trim();
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            current = parsed;
          }
        } catch {
          current = [];
        }
      }
    }

    const record: PlateApproval = {
      plateDigest: approval.plateDigest.trim(),
      shotId: approval.shotId.trim(),
      canonVersion: approval.canonVersion ?? "1.0.0",
      approver: approval.approver ?? "reviewer",
      approvedAt: approval.approvedAt ?? new Date().toISOString(),
      reviewAnswers: approval.reviewAnswers ? { ...approval.reviewAnswers } : {},
      answers: approval.reviewAnswers ? { ...approval.reviewAnswers } : {},
      ...(approval.notes ? { notes: approval.notes } : {}),
    };

    current.push(record);

    const tmpPath = `${this.filePath}.${randomUUID()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(current, null, 2), "utf8");
    fs.renameSync(tmpPath, this.filePath);

    this.cachedRecords = current;
    const stat = fs.statSync(this.filePath);
    this.lastMtimeMs = stat.mtimeMs;

    return record;
  }

  /**
   * Returns the latest approval for the given shot ID, or undefined if not approved.
   */
  getApproval(shotId: string): PlateApproval | undefined {
    this.ensureFresh();
    const id = shotId.trim();
    for (let i = this.cachedRecords.length - 1; i >= 0; i--) {
      const record = this.cachedRecords[i];
      if (record && record.shotId === id) {
        return record;
      }
    }
  }

  /** Alias for getApproval. */
  getLatest(shotId: string): PlateApproval | undefined {
    return this.getApproval(shotId);
  }

  /**
   * Returns all approvals for the given shot ID in order of append.
   */
  getByShot(shotId: string): readonly PlateApproval[] {
    this.ensureFresh();
    const id = shotId.trim();
    return this.cachedRecords.filter((r) => r.shotId === id);
  }

  /**
   * Returns all approvals currently stored.
   */
  getAll(): readonly PlateApproval[] {
    this.ensureFresh();
    return [...this.cachedRecords];
  }

  /**
   * Returns true if the shot has an approved plate.
   * If plateDigest is provided, returns true only if the latest approval matches that digest.
   */
  hasApproval(shotId: string, plateDigest?: string): boolean {
    const approval = this.getApproval(shotId);
    if (!approval) return false;
    if (plateDigest !== undefined) {
      return approval.plateDigest.trim() === plateDigest.trim();
    }
    return true;
  }
}

/**
 * Asserts that a plate has been approved for the specified shot.
 *
 * Throws UnapprovedPlateError when the shot has no approval.
 * Throws PlateDigestMismatchError when the shot is approved for a different plate digest.
 *
 * Returns the valid PlateApproval record on success.
 */
export function assertPlateApproved(
  shotId: string,
  plateDigest: string,
  store:
    | ApprovalStore
    | readonly PlateApproval[]
    | { getApproval: (shotId: string) => PlateApproval | undefined }
    | { getLatest: (shotId: string) => PlateApproval | undefined }
): PlateApproval {
  if (!shotId || typeof shotId !== "string" || shotId.trim().length === 0) {
    throw new UnapprovedPlateError("", "Shot ID must be a non-empty string.");
  }
  if (!plateDigest || typeof plateDigest !== "string" || plateDigest.trim().length === 0) {
    throw new UnapprovedPlateError(shotId, `Plate digest must be a non-empty string for shot '${shotId}'.`);
  }

  const cleanShotId = shotId.trim();
  const cleanDigest = plateDigest.trim();

  let approval: PlateApproval | undefined;
  if (Array.isArray(store)) {
    for (let i = store.length - 1; i >= 0; i--) {
      const item = store[i];
      if (item && item.shotId === cleanShotId) {
        approval = item;
        break;
      }
    }
  } else if ("getApproval" in store && typeof store.getApproval === "function") {
    approval = store.getApproval(cleanShotId);
  } else if ("getLatest" in store && typeof store.getLatest === "function") {
    approval = store.getLatest(cleanShotId);
  }

  if (!approval) {
    throw new UnapprovedPlateError(
      cleanShotId,
      `Shot '${cleanShotId}' has no approved plate in the approval store.`
    );
  }

  if (approval.plateDigest.trim() !== cleanDigest) {
    throw new PlateDigestMismatchError(
      cleanShotId,
      approval.plateDigest.trim(),
      cleanDigest,
      `Plate digest mismatch for shot '${cleanShotId}': approved digest is '${approval.plateDigest.trim()}', but candidate digest is '${cleanDigest}'. Approving one plate does not authorise animating a different one.`
    );
  }

  return approval;
}
