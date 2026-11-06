import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openDatabase, type OmniDatabase } from "../src/db.ts";
import { MemoryGcsStorageDriver } from "../src/gcs-driver.ts";
import {
  buildJobStatus,
  projectJobStatus,
  readJobStatus,
} from "../src/status-projection.ts";
import { departmentId, type DepartmentCheck, type ShotId } from "../src/domain.ts";

describe("StatusProjection", () => {
  let db: OmniDatabase;
  let dbPath: string;
  let driver: MemoryGcsStorageDriver;
  const BUCKET = "test-backlot-status";
  const ACCOUNT = "acc_proj_test";
  const JOB = "job_proj_1";
  const PROD = "prod_proj_1";

  beforeEach(async () => {
    dbPath = path.join(os.tmpdir(), `backlot-status-test-${crypto.randomUUID()}.db`);
    db = openDatabase(dbPath);
    driver = new MemoryGcsStorageDriver();

    db.insertProduction({
      id: PROD,
      title: "Commercial Status Test",
      kind: "spot",
      fps: 30,
      width: 1920,
      height: 1080,
      canon_version: "v1",
      rubric_version: "r1",
      spend_cap_cents: 600,
      max_operations: 50,
      created_at: "2026-10-13T10:00:00.000Z",
    });

    db.insertScene({
      id: "sc01",
      production_id: PROD,
      sequence_id: "seq01",
      ordinal: 1,
      state: "active",
      synopsis: "Opening scene",
    });

    db.insertShot({
      id: "S01",
      scene_id: "sc01",
      ordinal: 1,
      state: "accepted",
      contract: JSON.stringify({
        shotId: "S01",
        sceneId: "sc01",
        ordinal: 1,
        durationFrames: 60,
        dialogue: null,
        visualPrompt: "Close-up hero shot",
        canonRef: null,
      }),
      selected_digest: "sha256:digest_shot_1",
      updated_at: "2026-10-13T10:01:00.000Z",
    });

    db.ensureLineage("S01");
    db.updateLineage({
      shotId: "S01" as ShotId,
      generationAttempts: 1,
      substitutionsUsed: [],
      escalated: false,
    });

    const checks: readonly DepartmentCheck[] = [
      {
        department: departmentId("technical"),
        result: "pass",
        criterion: null,
        evidenceStart: null,
        evidenceEnd: null,
        reason: "Valid dimensions and fps",
      },
      {
        department: departmentId("cinematography"),
        result: "pass",
        criterion: null,
        evidenceStart: null,
        evidenceEnd: null,
        reason: "Lighting matches canon prompt",
      },
    ];

    db.insertVerdict({
      id: "v01",
      artifact_digest: "sha256:digest_shot_1",
      context_digest: "sha256:context_1",
      canon_version: "v1",
      rubric_version: "r1",
      shot_ids: JSON.stringify(["S01"]),
      status: "pass",
      checks: JSON.stringify(checks),
      evaluation_offset_frames: 0,
      evaluation_frames: 60,
      evaluator: "semantic-evaluator",
      evaluator_version: "1.0",
      cost_cents: 20,
      raw_response: "{}",
      created_at: "2026-10-13T10:01:30.000Z",
    });

    // Add cost reservations to test spend accounting
    db.db
      .query(
        `INSERT INTO cost_reservation (id, production_id, shot_id, kind, max_cents, settled_cents, state, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run("res_01", PROD, "S01", "video", 50, 45, "settled", "2026-10-13T10:01:00.000Z");

    db.db
      .query(
        `INSERT INTO cost_reservation (id, production_id, shot_id, kind, max_cents, settled_cents, state, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run("res_02", PROD, "S01", "review", 25, 20, "settled", "2026-10-13T10:01:30.000Z");
  });

  afterEach(async () => {
    db.close();
    driver.clear();
    await fs.promises.rm(dbPath, { force: true }).catch(() => {});
    await fs.promises.rm(`${dbPath}-wal`, { force: true }).catch(() => {});
    await fs.promises.rm(`${dbPath}-shm`, { force: true }).catch(() => {});
  });

  it("builds an accurate status document reflecting SQLite authority", () => {
    const status = buildJobStatus(db, {
      accountId: ACCOUNT,
      jobId: JOB,
      productionId: PROD,
      stage: "produce",
      status: "running",
    });

    expect(status.accountId).toBe(ACCOUNT);
    expect(status.jobId).toBe(JOB);
    expect(status.productionId).toBe(PROD);
    expect(status.stage).toBe("produce");
    expect(status.status).toBe("running");

    // Spend: 45 + 20 = 65 cents, cap = 600 cents
    expect(status.totalSpentCents).toBe(65);
    expect(status.spendCapCents).toBe(600);

    // Shots and verdicts
    expect(status.shotVerdicts.length).toBe(1);
    const s01 = status.shotVerdicts[0]!;
    expect(s01.shotId).toBe("S01");
    expect(s01.status).toBe("pass");
    expect(s01.attempts).toBe(1);
    expect(s01.selectedDigest).toBe("sha256:digest_shot_1");
    expect(s01.checks.length).toBe(2);
    expect(s01.checks[0]!.department).toBe("technical");
    expect(s01.checks[0]!.result).toBe("pass");
  });

  it("does not show another production's shots when this production has none", () => {
    db.insertProduction({
      id: "empty", title: "Empty", kind: "spot", fps: 30, width: 1920, height: 1080,
      canon_version: "v1", rubric_version: "r1", spend_cap_cents: 0,
      max_operations: 1, created_at: "2026-10-13T10:00:00.000Z",
    });
    const status = buildJobStatus(db, {
      accountId: ACCOUNT, jobId: JOB, productionId: "empty", stage: "intent",
    });
    expect(status.shotVerdicts).toEqual([]);
  });

  it("projects status document to storage and reads it back", async () => {
    const status = buildJobStatus(db, {
      accountId: ACCOUNT,
      jobId: JOB,
      productionId: PROD,
      stage: "deliver",
      status: "completed",
    });

    await projectJobStatus({
      bucket: BUCKET,
      status,
      driver,
    });

    const readBack = await readJobStatus(BUCKET, ACCOUNT, JOB, driver);
    expect(readBack).not.toBeNull();
    expect(readBack?.stage).toBe("deliver");
    expect(readBack?.status).toBe("completed");
    expect(readBack?.totalSpentCents).toBe(65);
    expect(readBack?.shotVerdicts[0]?.shotId).toBe("S01");
  });

  it("includes timelineBundleDigest in status document when render table has it", async () => {
    // Insert render with timeline_bundle_digest
    db.db.run(
      `INSERT INTO render (digest, production_id, scope, scope_id, constituents, frames, created_at, timeline_bundle_digest)
       VALUES (?, ?, 'final', 'final_cut', ?, ?, ?, ?)`,
      [
        "sha256:render_proj_final",
        PROD,
        JSON.stringify(["sha256:digest_shot_1"]),
        60,
        "2026-10-13T10:05:00.000Z",
        "sha256:bundle_archive_proj_999",
      ]
    );

    const status = buildJobStatus(db, {
      accountId: ACCOUNT,
      jobId: JOB,
      productionId: PROD,
      stage: "deliver",
      status: "completed",
    });

    expect(status.artifactDigest).toBe("sha256:render_proj_final");
    expect(status.timelineBundleDigest).toBe("sha256:bundle_archive_proj_999");

    await projectJobStatus({
      bucket: BUCKET,
      status,
      driver,
    });

    const readBack = await readJobStatus(BUCKET, ACCOUNT, JOB, driver);
    expect(readBack).not.toBeNull();
    expect(readBack?.timelineBundleDigest).toBe("sha256:bundle_archive_proj_999");
  });

  it("pairs a requested older render with its own archive", () => {
    db.insertProduction({
      id: "prod_other_status",
      title: "Other production",
      kind: "spot",
      fps: 24,
      width: 1280,
      height: 720,
      canon_version: "v1",
      rubric_version: "r1",
      spend_cap_cents: 100,
      max_operations: 5,
      created_at: "2026-10-13T09:00:00.000Z",
    });
    db.db.run(
      `INSERT INTO render (digest, production_id, scope, scope_id, constituents, frames, created_at, timeline_bundle_digest)
       VALUES (?, ?, 'final', 'final_cut', ?, ?, ?, ?)`,
      ["sha256:render_older", PROD, "[]", 60, "2026-10-13T10:00:00.000Z", "sha256:bundle_older"]
    );
    db.db.run(
      `INSERT INTO render (digest, production_id, scope, scope_id, constituents, frames, created_at, timeline_bundle_digest)
       VALUES (?, ?, 'final', 'final_cut', ?, ?, ?, ?)`,
      ["sha256:render_newer", PROD, "[]", 60, "2026-10-13T12:00:00.000Z", "sha256:bundle_newer"]
    );
    db.db.run(
      `INSERT INTO render (digest, production_id, scope, scope_id, constituents, frames, created_at, timeline_bundle_digest)
       VALUES (?, ?, 'final', 'final_cut', ?, ?, ?, ?)`,
      [
        "sha256:render_foreign",
        "prod_other_status",
        "[]",
        60,
        "2026-10-13T13:00:00.000Z",
        "sha256:bundle_foreign",
      ]
    );

    const requested = buildJobStatus(db, {
      accountId: ACCOUNT,
      jobId: JOB,
      productionId: PROD,
      stage: "deliver",
      artifactDigest: "sha256:render_older",
    });
    expect(requested.artifactDigest).toBe("sha256:render_older");
    expect(requested.timelineBundleDigest).toBe("sha256:bundle_older");

    const latest = buildJobStatus(db, {
      accountId: ACCOUNT,
      jobId: JOB,
      productionId: PROD,
      stage: "deliver",
    });
    expect(latest.artifactDigest).toBe("sha256:render_newer");
    expect(latest.timelineBundleDigest).toBe("sha256:bundle_newer");

    const foreign = buildJobStatus(db, {
      accountId: ACCOUNT,
      jobId: JOB,
      productionId: PROD,
      stage: "deliver",
      artifactDigest: "sha256:render_foreign",
    });
    expect(foreign.artifactDigest).toBe("sha256:render_foreign");
    expect(foreign.timelineBundleDigest).toBeUndefined();
  });
});
