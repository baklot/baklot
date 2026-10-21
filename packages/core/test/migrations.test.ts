import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  migrateDatabase,
  getAppliedMigrations,
  hasColumn,
  CORE_MIGRATIONS,
  type Migration,
} from "../src/migrations.ts";
import { openDatabase, OmniDatabase } from "../src/db.ts";
import { MemoryGcsStorageDriver } from "../src/gcs-driver.ts";
import { AccountStateLease } from "../src/lease.ts";
import { buildJobStatus } from "../src/status-projection.ts";

const OLDER_SCHEMA_SQL = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS production (
  id                TEXT PRIMARY KEY,
  title             TEXT NOT NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('spot','episode','feature')),
  fps               INTEGER NOT NULL,
  width             INTEGER NOT NULL,
  height            INTEGER NOT NULL,
  canon_version     TEXT NOT NULL,
  rubric_version    TEXT NOT NULL,
  spend_cap_cents   INTEGER NOT NULL,
  max_operations    INTEGER NOT NULL,
  created_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scene (
  id                TEXT PRIMARY KEY,
  production_id     TEXT NOT NULL REFERENCES production(id),
  sequence_id       TEXT NOT NULL,
  ordinal           INTEGER NOT NULL,
  state             TEXT NOT NULL,
  synopsis          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS shot (
  id                TEXT PRIMARY KEY,
  scene_id          TEXT NOT NULL REFERENCES scene(id),
  ordinal           INTEGER NOT NULL,
  state             TEXT NOT NULL,
  contract          TEXT NOT NULL,
  selected_digest   TEXT,
  updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS render (
  digest            TEXT PRIMARY KEY,
  production_id     TEXT NOT NULL REFERENCES production(id),
  scope             TEXT NOT NULL CHECK (scope IN ('scene','act','final')),
  scope_id          TEXT NOT NULL,
  constituents      TEXT NOT NULL,
  frames            INTEGER NOT NULL,
  created_at        TEXT NOT NULL
);
`;

describe("Database additive migrations", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
  });

  afterEach(() => {
    db.close();
  });

  test("migrates an older schema missing shot.conformance while preserving existing rows", () => {
    db.exec(OLDER_SCHEMA_SQL);

    // Seed production, scene, and shots on the older schema
    const nowIso = new Date().toISOString();
    db.run(
      `INSERT INTO production (id, title, kind, fps, width, height, canon_version, rubric_version, spend_cap_cents, max_operations, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "prod_legacy",
        "Legacy Commercial",
        "spot",
        30,
        1920,
        1080,
        "v1",
        "r1",
        500,
        100,
        nowIso,
      ]
    );

    db.run(
      `INSERT INTO scene (id, production_id, sequence_id, ordinal, state, synopsis)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ["scene_legacy", "prod_legacy", "seq_1", 1, "active", "Legacy opening scene"]
    );

    db.run(
      `INSERT INTO shot (id, scene_id, ordinal, state, contract, selected_digest, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        "shot_01",
        "scene_legacy",
        1,
        "reserved",
        JSON.stringify({ kind: "live_action" }),
        null,
        nowIso,
      ]
    );

    db.run(
      `INSERT INTO shot (id, scene_id, ordinal, state, contract, selected_digest, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        "shot_02",
        "scene_legacy",
        2,
        "completed",
        JSON.stringify({ kind: "animation" }),
        "sha256:digest02",
        nowIso,
      ]
    );

    db.run(
      `INSERT INTO render (digest, production_id, scope, scope_id, constituents, frames, created_at)
       VALUES (?, ?, 'final', 'final_cut', ?, ?, ?)`,
      ["sha256:legacy_cut", "prod_legacy", "[\"sha256:shot_01\"]", 90, nowIso]
    );

    // Verify older schema has no shot.conformance and no shot_conformance table
    expect(hasColumn(db, "shot", "conformance")).toBe(false);
    expect(hasColumn(db, "render", "timeline_bundle_digest")).toBe(false);
    const tableListBefore = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='shot_conformance'")
      .all();
    expect(tableListBefore.length).toBe(0);

    // Run migration
    const report = migrateDatabase(db);
    expect(report.applied).toContain("20261014_01_shot_conformance");
    expect(report.applied).toContain("20261020_01_render_timeline_bundle");

    // Verify shot.conformance column exists and shot_conformance table was created
    expect(hasColumn(db, "shot", "conformance")).toBe(true);
    const tableListAfter = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='shot_conformance'")
      .all();
    expect(tableListAfter.length).toBe(1);

    // Verify existing rows are intact with conformance = null
    const row1 = db.prepare("SELECT * FROM shot WHERE id = ?").get("shot_01") as Record<string, unknown>;
    expect(row1).not.toBeNull();
    expect(row1.id).toBe("shot_01");
    expect(row1.scene_id).toBe("scene_legacy");
    expect(row1.ordinal).toBe(1);
    expect(row1.state).toBe("reserved");
    expect(row1.selected_digest).toBeNull();
    expect(row1.conformance).toBeNull();

    const row2 = db.prepare("SELECT * FROM shot WHERE id = ?").get("shot_02") as Record<string, unknown>;
    expect(row2).not.toBeNull();
    expect(row2.id).toBe("shot_02");
    expect(row2.state).toBe("completed");
    expect(row2.selected_digest).toBe("sha256:digest02");
    expect(row2.conformance).toBeNull();

    expect(hasColumn(db, "render", "timeline_bundle_digest")).toBe(true);
    const legacyRender = db
      .query<{ digest: string; frames: number; timeline_bundle_digest: string | null }, [string]>(
        "SELECT digest, frames, timeline_bundle_digest FROM render WHERE digest = ?"
      )
      .get("sha256:legacy_cut");
    expect(legacyRender?.digest).toBe("sha256:legacy_cut");
    expect(legacyRender?.frames).toBe(90);
    expect(legacyRender?.timeline_bundle_digest).toBeNull();

    // Verify writes to the new column succeed
    const confPayload = JSON.stringify({
      shot_id: "shot_01",
      conformed: true,
      observed: { width: 1920, height: 1080 },
    });
    db.prepare("UPDATE shot SET conformance = ? WHERE id = ?").run(confPayload, "shot_01");
    const updatedRow1 = db.prepare("SELECT conformance FROM shot WHERE id = ?").get("shot_01") as {
      conformance: string | null;
    };
    expect(updatedRow1.conformance).toBe(confPayload);

    // Verify writes to the new table succeed
    db.prepare(
      `INSERT INTO shot_conformance (shot_id, raw_digest, conformed_digest, observed, conformed_to, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run("shot_01", "sha256:raw01", "sha256:conf01", "{}", "{}", nowIso);

    const confRow = db.prepare("SELECT * FROM shot_conformance WHERE shot_id = ?").get("shot_01") as Record<
      string,
      unknown
    >;
    expect(confRow.shot_id).toBe("shot_01");
    expect(confRow.conformed_digest).toBe("sha256:conf01");
  });

  test("refuses destructive migrations by name and preserves the database", () => {
    db.exec(OLDER_SCHEMA_SQL);

    const destructiveDropTable: Migration = {
      id: "dest_01",
      name: "drop_shot_table",
      statements: ["DROP TABLE shot;"],
    };

    expect(() => migrateDatabase(db, [destructiveDropTable])).toThrow(
      /Refusing destructive migration 'drop_shot_table' \(dest_01\): migration contains forbidden operation: DROP TABLE/
    );

    // Verify table shot was not dropped
    const shotTable = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='shot'")
      .all();
    expect(shotTable.length).toBe(1);

    // Test DROP COLUMN refusal
    const destructiveDropColumn: Migration = {
      id: "dest_02",
      name: "drop_contract_col",
      statements: ["ALTER TABLE shot DROP COLUMN contract;"],
    };

    expect(() => migrateDatabase(db, [destructiveDropColumn])).toThrow(
      /Refusing destructive migration 'drop_contract_col' \(dest_02\): migration contains forbidden operation: DROP COLUMN/
    );

    // Test UPDATE data rewrite refusal
    const destructiveUpdate: Migration = {
      id: "dest_03",
      name: "rewrite_shot_state",
      statements: ["UPDATE shot SET state = 'mutated';"],
    };

    expect(() => migrateDatabase(db, [destructiveUpdate])).toThrow(
      /Refusing destructive migration 'rewrite_shot_state' \(dest_03\): migration contains forbidden operation: UPDATE/
    );

    // Test DELETE FROM data removal refusal
    const destructiveDelete: Migration = {
      id: "dest_04",
      name: "clear_scene_data",
      statements: ["DELETE FROM scene;"],
    };

    expect(() => migrateDatabase(db, [destructiveDelete])).toThrow(
      /Refusing destructive migration 'clear_scene_data' \(dest_04\): migration contains forbidden operation: DELETE FROM/
    );

    // Test table copy pattern refusal
    const destructiveTableCopy: Migration = {
      id: "dest_05",
      name: "recreate_table_with_copy",
      statements: [
        "CREATE TABLE shot_copy (id TEXT PRIMARY KEY);",
        "INSERT INTO shot_copy SELECT id FROM shot;",
      ],
    };

    expect(() => migrateDatabase(db, [destructiveTableCopy])).toThrow(
      /Refusing destructive migration 'recreate_table_with_copy' \(dest_05\): migration contains forbidden operation: INSERT INTO ... SELECT/
    );

    // Test explicit destructive flag refusal
    const destructiveFlagged: Migration = {
      id: "dest_06",
      name: "flagged_destructive",
      destructive: true,
      statements: ["CREATE TABLE custom_flagged (id TEXT);"],
    };

    expect(() => migrateDatabase(db, [destructiveFlagged])).toThrow(
      /Refusing destructive migration 'flagged_destructive' \(dest_06\): migration is explicitly marked destructive/
    );
  });

  test("leaves an already current database alone, ensuring idempotency", () => {
    // Open through OmniDatabase which auto-runs schema and migrations
    const omni = openDatabase(":memory:");
    try {
      const recordsBefore = getAppliedMigrations(omni.db);
      expect(recordsBefore.length).toBeGreaterThan(0);
      const initialAppliedIds = recordsBefore.map((r) => r.id);
      expect(initialAppliedIds).toContain("20261014_01_shot_conformance");

      // Re-running migrations on current database
      const report = omni.migrate();
      expect(report.applied).toEqual([]);
      expect(report.skipped).toContain("20261014_01_shot_conformance");

      const recordsAfter = getAppliedMigrations(omni.db);
      expect(recordsAfter).toEqual(recordsBefore);
    } finally {
      omni.close();
    }
  });

  test("rolls back completely on failed migration and fails loudly", () => {
    db.exec(OLDER_SCHEMA_SQL);

    const failingMigration: Migration = {
      id: "fail_probe_01",
      name: "failing_multi_step_migration",
      statements: [
        "ALTER TABLE shot ADD COLUMN partial_probe_col TEXT;",
        "CREATE TABLE invalid_table (id TEXT PRIMARY KEY, FOREIGN KEY (non_existent) REFERENCES bogus(id));",
      ],
    };

    expect(() => migrateDatabase(db, [failingMigration])).toThrow(
      /Migration 'failing_multi_step_migration' \(fail_probe_01\) failed/
    );

    // Verify partial column was rolled back
    expect(hasColumn(db, "shot", "partial_probe_col")).toBe(false);

    // Verify migration was not recorded in _migrations
    const applied = getAppliedMigrations(db);
    expect(applied.map((r) => r.id)).not.toContain("fail_probe_01");
  });

  test("resolves live incident: leases an older account database from GCS and migrates shot.conformance under lease", async () => {
    const tempDir = path.join(os.tmpdir(), `backlot-legacy-test-${crypto.randomUUID()}`);
    await fs.promises.mkdir(tempDir, { recursive: true });

    try {
      // 1. Create a legacy database file without shot.conformance or _migrations
      const legacyFile = path.join(tempDir, "legacy.db");
      const legacyDb = new Database(legacyFile);
      legacyDb.exec(OLDER_SCHEMA_SQL);

      const nowIso = new Date().toISOString();
      legacyDb.run(
        `INSERT INTO production (id, title, kind, fps, width, height, canon_version, rubric_version, spend_cap_cents, max_operations, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ["prod_live", "Live Defect Incident", "spot", 30, 1920, 1080, "v1", "r1", 500, 100, nowIso]
      );
      legacyDb.run(
        `INSERT INTO scene (id, production_id, sequence_id, ordinal, state, synopsis)
         VALUES (?, ?, ?, ?, ?, ?)`,
        ["scene_live", "prod_live", "seq_1", 1, "active", "Scene 1"]
      );
      legacyDb.run(
        `INSERT INTO shot (id, scene_id, ordinal, state, contract, selected_digest, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ["shot_live_1", "scene_live", 1, "reserved", "{}", null, nowIso]
      );

      // Checkpoint and close
      legacyDb.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      legacyDb.close();

      // 2. Upload to simulated GCS under account path
      const driver = new MemoryGcsStorageDriver();
      const bucket = "test-bucket";
      const accountId = "acc_live_incident";
      const gcsDbPath = `accounts/${accountId}/backlot.db`;
      const fileBytes = await fs.promises.readFile(legacyFile);
      await driver.upload(bucket, gcsDbPath, fileBytes, {
        contentType: "application/x-sqlite3",
      });

      // 3. Acquire account lease, simulating worker execution
      const leaseManager = new AccountStateLease(bucket, driver);
      const leaseResult = await leaseManager.acquire({
        bucket,
        accountId,
        jobId: "job_live_1",
        productionId: "prod_live",
        workerId: "worker_live_1",
        localWorkDir: tempDir,
        storageDriver: driver,
      });

      expect(leaseResult.ok).toBe(true);
      if (!leaseResult.ok) {
        return;
      }

      const handle = leaseResult.handle;
      try {
        // 4. Verify shot.conformance now exists in the leased database
        expect(hasColumn(handle.db.db, "shot", "conformance")).toBe(true);

        // 5. Verify buildJobStatus succeeds (this was failing at stage intent in the incident)
        const statusDoc = buildJobStatus(handle.db, {
          accountId,
          jobId: "job_live_1",
          productionId: "prod_live",
          stage: "intent",
          status: "running",
        });
        expect(statusDoc.jobId).toBe("job_live_1");
        expect(statusDoc.productionId).toBe("prod_live");
        expect(statusDoc.stage).toBe("intent");
        expect(statusDoc.status).toBe("running");
        expect(statusDoc.shotVerdicts.length).toBe(1);
        expect(statusDoc.shotVerdicts[0]?.shotId).toBe("shot_live_1");
      } finally {
        await handle.release();
      }

      // 6. Verify written-back GCS database retains migration
      const downloaded = await driver.download(bucket, gcsDbPath);
      expect(downloaded).not.toBeNull();
      const verifiedFile = path.join(tempDir, "verified_remote.db");
      await fs.promises.writeFile(verifiedFile, downloaded!.bytes);
      const remoteDb = new Database(verifiedFile);
      try {
        expect(hasColumn(remoteDb, "shot", "conformance")).toBe(true);
        const applied = getAppliedMigrations(remoteDb);
        expect(applied.map((r) => r.id)).toContain("20261014_01_shot_conformance");
      } finally {
        remoteDb.close();
      }
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  test("migrates render table to add timeline_bundle_digest without losing existing render history", () => {
    // Create older schema with render table lacking timeline_bundle_digest
    db.exec(`
      CREATE TABLE IF NOT EXISTS production (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, kind TEXT NOT NULL,
        fps INTEGER NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL,
        canon_version TEXT NOT NULL, rubric_version TEXT NOT NULL,
        spend_cap_cents INTEGER NOT NULL, max_operations INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS scene (
        id TEXT PRIMARY KEY,
        production_id TEXT NOT NULL REFERENCES production(id),
        sequence_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        state TEXT NOT NULL,
        synopsis TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS shot (
        id TEXT PRIMARY KEY,
        scene_id TEXT NOT NULL REFERENCES scene(id),
        ordinal INTEGER NOT NULL,
        state TEXT NOT NULL,
        contract TEXT NOT NULL,
        selected_digest TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS render (
        digest            TEXT PRIMARY KEY,
        production_id     TEXT NOT NULL REFERENCES production(id),
        scope             TEXT NOT NULL CHECK (scope IN ('scene','act','final')),
        scope_id          TEXT NOT NULL,
        constituents      TEXT NOT NULL,
        frames            INTEGER NOT NULL,
        created_at        TEXT NOT NULL
      );
    `);

    db.run(
      `INSERT INTO production VALUES ('p_hist', 'History Prod', 'spot', 24, 1920, 1080, 'c1', 'r1', 100, 10, '2026-10-10')`
    );
    db.run(
      `INSERT INTO render VALUES ('sha256:old_render', 'p_hist', 'final', 'final_cut', '["sha256:s1"]', 120, '2026-10-10')`
    );

    expect(hasColumn(db, "render", "timeline_bundle_digest")).toBe(false);

    // Run migrations
    const report = migrateDatabase(db, CORE_MIGRATIONS);
    expect(report.applied).toContain("20261014_01_shot_conformance");
    expect(report.applied).toContain("20261020_01_render_timeline_bundle");
    expect(hasColumn(db, "shot", "conformance")).toBe(true);
    expect(hasColumn(db, "render", "timeline_bundle_digest")).toBe(true);

    // Verify historical row is preserved with null timeline_bundle_digest
    const oldRow = db
      .query<{ digest: string; timeline_bundle_digest: string | null }, [string]>(
        "SELECT digest, timeline_bundle_digest FROM render WHERE digest = ?"
      )
      .get("sha256:old_render");
    expect(oldRow).not.toBeNull();
    expect(oldRow?.digest).toBe("sha256:old_render");
    expect(oldRow?.timeline_bundle_digest).toBeNull();

    // Verify new row with timeline_bundle_digest can be inserted
    db.run(
      `INSERT INTO render VALUES ('sha256:new_render', 'p_hist', 'final', 'final_cut', '["sha256:s2"]', 120, '2026-10-20', 'sha256:bundle_archive_1')`
    );
    const newRow = db
      .query<{ digest: string; timeline_bundle_digest: string | null }, [string]>(
        "SELECT digest, timeline_bundle_digest FROM render WHERE digest = ?"
      )
      .get("sha256:new_render");
    expect(newRow?.timeline_bundle_digest).toBe("sha256:bundle_archive_1");
  });
});
