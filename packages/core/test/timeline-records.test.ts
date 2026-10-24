import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openDatabase, type OmniDatabase } from "../src/db.ts";
import {
  recordRenderWithBundle,
  getRenderRecord,
  getLatestFinalRenderRecord,
  buildProductionProvenance,
  buildCommercialProvenance,
  type RenderRecord,
} from "../src/timeline-records.ts";
import type { ArtifactDigest, ShotConformanceRecord } from "../src/domain.ts";

describe("Timeline records & persistence", () => {
  let dbPath: string;
  let omniDb: OmniDatabase;

  beforeEach(() => {
    dbPath = path.join(os.tmpdir(), `backlot-records-test-${crypto.randomUUID()}.db`);
    omniDb = openDatabase(dbPath);
  });

  afterEach(async () => {
    omniDb.close();
    await fs.promises.rm(dbPath, { force: true }).catch(() => {});
    await fs.promises.rm(`${dbPath}-wal`, { force: true }).catch(() => {});
    await fs.promises.rm(`${dbPath}-shm`, { force: true }).catch(() => {});
  });

  it("persists render with timeline bundle digest and survives DB close and reopen", () => {
    const renderRecord: RenderRecord = {
      digest: "sha256:final_render_abc123",
      productionId: "prod_timeline_test",
      scope: "final",
      scopeId: "final_cut",
      constituents: ["sha256:shot1", "sha256:shot2", "sha256:narration1"],
      frames: 720,
      createdAt: "2026-10-20T12:00:00.000Z",
      timelineBundleDigest: "sha256:bundle_archive_xyz789",
    };

    omniDb.insertProduction({
      id: "prod_timeline_test",
      title: "Timeline Persistence",
      kind: "spot",
      fps: 24,
      width: 1920,
      height: 1080,
      canon_version: "v1",
      rubric_version: "r1",
      spend_cap_cents: 100,
      max_operations: 10,
      created_at: "2026-10-20T11:00:00.000Z",
    });

    // Insert through helper
    recordRenderWithBundle(omniDb, renderRecord);

    // Read back through helper before close
    const beforeClose = getRenderRecord(omniDb, "sha256:final_render_abc123");
    expect(beforeClose).not.toBeNull();
    expect(beforeClose?.digest).toBe("sha256:final_render_abc123");
    expect(beforeClose?.productionId).toBe("prod_timeline_test");
    expect(beforeClose?.timelineBundleDigest).toBe("sha256:bundle_archive_xyz789");
    expect(beforeClose?.constituents).toEqual(["sha256:shot1", "sha256:shot2", "sha256:narration1"]);

    // Close database
    omniDb.close();

    // Reopen database from disk
    const reopenedDb = openDatabase(dbPath);
    try {
      const afterReopen = getRenderRecord(reopenedDb, "sha256:final_render_abc123");
      expect(afterReopen).not.toBeNull();
      expect(afterReopen?.digest).toBe("sha256:final_render_abc123");
      expect(afterReopen?.timelineBundleDigest).toBe("sha256:bundle_archive_xyz789");

      const latestFinal = getLatestFinalRenderRecord(reopenedDb, "prod_timeline_test");
      expect(latestFinal).not.toBeNull();
      expect(latestFinal?.digest).toBe("sha256:final_render_abc123");
      expect(latestFinal?.timelineBundleDigest).toBe("sha256:bundle_archive_xyz789");
    } finally {
      reopenedDb.close();
    }
  });

  it("builds production provenance capturing conformed-to-raw candidate lineage without inventing data", () => {
    const PROD_ID = "prod_prov_test";

    omniDb.insertProduction({
      id: PROD_ID,
      title: "Provenance Test Production",
      kind: "spot",
      fps: 24,
      width: 1920,
      height: 1080,
      canon_version: "v1",
      rubric_version: "r1",
      spend_cap_cents: 500,
      max_operations: 20,
      created_at: "2026-10-20T10:00:00.000Z",
    });

    omniDb.insertScene({
      id: "sc_01",
      production_id: PROD_ID,
      sequence_id: "seq_01",
      ordinal: 1,
      state: "active",
      synopsis: "Opening",
    });

    const conformanceData: ShotConformanceRecord = {
      rawDigest: "sha256:raw_take_1" as ArtifactDigest,
      conformedDigest: "sha256:conformed_take_1" as ArtifactDigest,
      observed: { fps: 25, frames: 62, failures: [] },
      conformedTo: { fps: 24, frames: 60, width: 1920, height: 1080 },
      createdAt: "2026-10-20T10:05:00.000Z",
    };

    omniDb.insertShot({
      id: "shot_01",
      scene_id: "sc_01",
      ordinal: 1,
      state: "accepted",
      contract: JSON.stringify({
        shotId: "shot_01",
        sceneId: "sc_01",
        ordinal: 1,
        durationFrames: 60,
        dialogue: null,
        visualPrompt: "Hero product rotating",
        canonRef: null,
      }),
      selected_digest: "sha256:conformed_take_1",
      conformance: JSON.stringify(conformanceData),
      updated_at: "2026-10-20T10:06:00.000Z",
    });

    // Populate candidate for the raw take
    omniDb.db.run(
      `INSERT INTO candidate (digest, shot_id, fingerprint, attempt, provider, model, provider_job_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "sha256:raw_take_1",
        "shot_01",
        "fp_take_1",
        1,
        "kling",
        "kling-v1",
        "job_kling_1",
        "2026-10-20T10:02:00.000Z",
      ]
    );

    // Populate shot_conformance table
    omniDb.db.run(
      `INSERT INTO shot_conformance (shot_id, raw_digest, conformed_digest, observed, conformed_to, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        "shot_01",
        "sha256:raw_take_1",
        "sha256:conformed_take_1",
        JSON.stringify(conformanceData.observed),
        JSON.stringify(conformanceData.conformedTo),
        conformanceData.createdAt,
      ]
    );

    // Populate shot_lineage
    omniDb.db.run(
      `INSERT INTO shot_lineage (shot_id, generation_attempts, substitutions_used, escalated)
       VALUES (?, ?, ?, ?)`,
      ["shot_01", 1, "[]", 0]
    );

    // Populate operation
    omniDb.db.run(
      `INSERT INTO operation (id, shot_id, kind, idempotency_key, provider, provider_job_id, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "op_01",
        "shot_01",
        "generation",
        "idem_01",
        "kling",
        "job_kling_1",
        "settled",
        "2026-10-20T10:01:00.000Z",
        "2026-10-20T10:03:00.000Z",
      ]
    );

    // Build provenance
    const provenance = buildProductionProvenance(omniDb, PROD_ID);

    expect(provenance.schemaVersion).toBe(1);
    expect(provenance.productionId).toBe(PROD_ID);
    expect(provenance.title).toBe("Provenance Test Production");
    expect(provenance.kind).toBe("spot");
    expect(provenance.shots).toBeDefined();
    expect(provenance.shots?.length).toBe(1);

    const shotProv = provenance.shots![0]!;
    expect(shotProv.shotId).toBe("shot_01");
    expect(shotProv.selectedDigest).toBe("sha256:conformed_take_1");
    expect(shotProv.rawDigest).toBe("sha256:raw_take_1");
    expect(shotProv.conformedDigest).toBe("sha256:conformed_take_1");
    expect(shotProv.conformance).toEqual(conformanceData);

    // Candidate should resolve the raw candidate identity!
    expect(shotProv.candidate).toBeDefined();
    expect(shotProv.candidate?.digest).toBe("sha256:raw_take_1");
    expect(shotProv.candidate?.provider).toBe("kling");
    expect(shotProv.candidate?.model).toBe("kling-v1");
    expect(shotProv.candidate?.providerJobId).toBe("job_kling_1");

    // Lineage and operations
    expect(shotProv.lineage?.generationAttempts).toBe(1);
    expect(shotProv.operations?.length).toBe(1);
  });

  it("builds commercial provenance correctly from structured commercial input", () => {
    const commercialProv = buildCommercialProvenance({
      productionId: "comm_prod_1",
      title: "Commercial Spotlight",
      product: "Starlink Mini",
      productAnchor: {
        description: "Starlink Mini hardware",
        anchorDigest: "sha256:anchor_sl_mini",
        requiredForShots: ["shot_1", "shot_2"],
        productCategory: "satellite_terminal",
      },
      timeline: {
        durationSeconds: 30,
        frames: 720,
        fps: 24,
        width: 1920,
        height: 1080,
      },
      script: [
        {
          cueId: "cue_01",
          text: "Connect anywhere.",
          digest: "sha256:narration_01",
          startFrame: 0,
          durationFrames: 72,
          endFrame: 72,
        },
      ],
      scoreBrief: {
        prompt: "Cinematic adventure score",
        measuredSeconds: 30,
        digest: "sha256:music_01",
        tempoBpm: 120,
      },
      shots: [
        {
          shotId: "shot_1",
          candidateDigest: "sha256:take_1",
          rawDigest: "sha256:take_1",
          status: "accepted",
          attempts: 1,
          model: "kling-v1",
          prompt: "Hero product on a ridge at dusk",
          negativePrompt: "no readable text",
          referenceImages: ["sha256:ref_plate"],
          settings: { durationSeconds: 5, guidance: 4 },
          gateReport: { decision: "accepted", failures: [] },
        },
      ],
      spend: {
        generationCents: 100,
        speechCents: 20,
        musicCents: 30,
        semanticEvaluationCents: 10,
        totalCents: 160,
        spendCapCents: 300,
      },
      provenance: "fixture-backed",
      isLiveGeneration: false,
    });

    expect(commercialProv.schemaVersion).toBe(1);
    expect(commercialProv.productionId).toBe("comm_prod_1");
    expect(commercialProv.kind).toBe("commercial");
    expect(commercialProv.shots?.length).toBe(1);
    const commercialShot = commercialProv.shots![0]!;
    expect(commercialShot.shotId).toBe("shot_1");
    expect(commercialShot.prompt).toBe("Hero product on a ridge at dusk");
    expect(commercialShot.negativePrompt).toBe("no readable text");
    expect(commercialShot.referenceImages).toEqual(["sha256:ref_plate"]);
    expect(commercialShot.settings).toEqual({ durationSeconds: 5, guidance: 4 });
    expect(commercialShot.gateReport).toEqual({ decision: "accepted", failures: [] });
    expect(commercialProv.commercial).toBeDefined();
    expect(commercialProv.commercial?.product).toBe("Starlink Mini");
  });

  it("resolves candidate provenance stored under the conformed digest", () => {
    const productionId = "prod_conformed_candidate";
    omniDb.insertProduction({
      id: productionId,
      title: "Conformed candidate",
      kind: "spot",
      fps: 24,
      width: 1920,
      height: 1080,
      canon_version: "v1",
      rubric_version: "r1",
      spend_cap_cents: 200,
      max_operations: 10,
      created_at: "2026-10-20T11:00:00.000Z",
    });
    omniDb.insertScene({
      id: "sc_conf",
      production_id: productionId,
      sequence_id: "seq_conf",
      ordinal: 1,
      state: "active",
      synopsis: "Conformed take",
    });
    const conformanceData: ShotConformanceRecord = {
      rawDigest: "sha256:raw_without_candidate" as ArtifactDigest,
      conformedDigest: "sha256:conformed_with_candidate" as ArtifactDigest,
      observed: { fps: 25, frames: 62, failures: [] },
      conformedTo: { fps: 24, frames: 60, width: 1920, height: 1080 },
      createdAt: "2026-10-20T11:05:00.000Z",
    };
    omniDb.insertShot({
      id: "shot_conf",
      scene_id: "sc_conf",
      ordinal: 1,
      state: "accepted",
      contract: JSON.stringify({ shotId: "shot_conf" }),
      selected_digest: "sha256:conformed_with_candidate",
      conformance: JSON.stringify(conformanceData),
      updated_at: "2026-10-20T11:06:00.000Z",
    });
    omniDb.db.run(
      `INSERT INTO shot_conformance (shot_id, raw_digest, conformed_digest, observed, conformed_to, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        "shot_conf",
        "sha256:raw_without_candidate",
        "sha256:conformed_with_candidate",
        JSON.stringify(conformanceData.observed),
        JSON.stringify(conformanceData.conformedTo),
        conformanceData.createdAt,
      ]
    );
    omniDb.db.run(
      `INSERT INTO candidate (digest, shot_id, fingerprint, attempt, provider, model, provider_job_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "sha256:conformed_with_candidate",
        "shot_conf",
        "fp_conformed",
        2,
        "kie",
        "kling-3",
        "job_conformed",
        "2026-10-20T11:04:00.000Z",
      ]
    );

    const shot = buildProductionProvenance(omniDb, productionId).shots?.[0];
    expect(shot?.rawDigest).toBe("sha256:raw_without_candidate");
    expect(shot?.conformedDigest).toBe("sha256:conformed_with_candidate");
    expect(shot?.candidate?.digest).toBe("sha256:conformed_with_candidate");
    expect(shot?.candidate?.fingerprint).toBe("fp_conformed");
    expect(shot?.candidate?.attempt).toBe(2);
    expect(shot?.candidate?.provider).toBe("kie");
    expect(shot?.candidate?.model).toBe("kling-3");
    expect(shot?.candidate?.providerJobId).toBe("job_conformed");
  });

  it("does not copy another production's approval and keeps the approved digest", () => {
    for (const id of ["prod_approval_a", "prod_approval_b"]) {
      omniDb.insertProduction({
        id,
        title: id,
        kind: "spot",
        fps: 24,
        width: 1920,
        height: 1080,
        canon_version: "v1",
        rubric_version: "r1",
        spend_cap_cents: 100,
        max_operations: 5,
        created_at: "2026-10-20T08:00:00.000Z",
      });
      omniDb.insertScene({
        id: `sc_${id}`,
        production_id: id,
        sequence_id: `seq_${id}`,
        ordinal: 1,
        state: "active",
        synopsis: id,
      });
    }
    omniDb.insertShot({
      id: "shot_a",
      scene_id: "sc_prod_approval_a",
      ordinal: 1,
      state: "accepted",
      contract: "{}",
      selected_digest: "sha256:approved_a",
      conformance: null,
      updated_at: "2026-10-20T08:01:00.000Z",
    });
    omniDb.insertShot({
      id: "shot_b",
      scene_id: "sc_prod_approval_b",
      ordinal: 1,
      state: "accepted",
      contract: "{}",
      selected_digest: "sha256:unapproved_b",
      conformance: null,
      updated_at: "2026-10-20T08:01:00.000Z",
    });
    omniDb.db.run(
      `INSERT INTO creative_approval (artifact_digest, approved_by, canon_version, note, approved_at)
       VALUES (?, ?, ?, ?, ?)`,
      ["sha256:approved_a", "ada", "canon-a", "accept A", "2026-10-20T08:02:00.000Z"]
    );
    omniDb.db.run(
      `INSERT INTO creative_approval (artifact_digest, approved_by, canon_version, note, approved_at)
       VALUES (?, ?, ?, ?, ?)`,
      ["sha256:stranger", "someone-else", "canon-x", "not this account's cut", "2026-10-20T09:00:00.000Z"]
    );

    const approved = buildProductionProvenance(omniDb, "prod_approval_a");
    expect(approved.creativeApproval).toEqual({
      artifactDigest: "sha256:approved_a",
      approvedBy: "ada",
      canonVersion: "canon-a",
      note: "accept A",
      approvedAt: "2026-10-20T08:02:00.000Z",
    });
    expect(buildProductionProvenance(omniDb, "prod_approval_b").creativeApproval).toBeUndefined();

    omniDb.db.run(
      `INSERT INTO render (digest, production_id, scope, scope_id, constituents, frames, created_at, timeline_bundle_digest)
       VALUES (?, ?, 'final', 'final_cut', '[]', 24, ?, NULL)`,
      ["sha256:render_b", "prod_approval_b", "2026-10-20T09:30:00.000Z"]
    );
    omniDb.db.run(
      `INSERT INTO creative_approval (artifact_digest, approved_by, canon_version, note, approved_at)
       VALUES (?, ?, ?, ?, ?)`,
      ["sha256:render_b", "bea", "canon-b", "accept B", "2026-10-20T09:31:00.000Z"]
    );

    expect(buildProductionProvenance(omniDb, "prod_approval_a").creativeApproval?.artifactDigest).toBe(
      "sha256:approved_a"
    );
    expect(buildProductionProvenance(omniDb, "prod_approval_b").creativeApproval).toEqual({
      artifactDigest: "sha256:render_b",
      approvedBy: "bea",
      canonVersion: "canon-b",
      note: "accept B",
      approvedAt: "2026-10-20T09:31:00.000Z",
    });
  });

  it("includes this production's cost reservations, including rows with no shot", () => {
    omniDb.insertProduction({
      id: "prod_spend",
      title: "Spend",
      kind: "spot",
      fps: 24,
      width: 1920,
      height: 1080,
      canon_version: "v1",
      rubric_version: "r1",
      spend_cap_cents: 500,
      max_operations: 10,
      created_at: "2026-10-20T07:00:00.000Z",
    });
    omniDb.insertProduction({
      id: "prod_other_spend",
      title: "Other spend",
      kind: "spot",
      fps: 24,
      width: 1920,
      height: 1080,
      canon_version: "v1",
      rubric_version: "r1",
      spend_cap_cents: 500,
      max_operations: 10,
      created_at: "2026-10-20T07:00:00.000Z",
    });
    omniDb.insertScene({
      id: "sc_spend",
      production_id: "prod_spend",
      sequence_id: "seq_spend",
      ordinal: 1,
      state: "active",
      synopsis: "Spend",
    });
    omniDb.insertShot({
      id: "shot_spend",
      scene_id: "sc_spend",
      ordinal: 1,
      state: "accepted",
      contract: "{}",
      selected_digest: null,
      conformance: null,
      updated_at: "2026-10-20T07:01:00.000Z",
    });
    omniDb.db.run(
      `INSERT INTO cost_reservation (id, production_id, shot_id, kind, max_cents, settled_cents, state, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ["res_shot", "prod_spend", "shot_spend", "generation", 80, 75, "settled", "2026-10-20T07:02:00.000Z"]
    );
    omniDb.db.run(
      `INSERT INTO cost_reservation (id, production_id, shot_id, kind, max_cents, settled_cents, state, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ["res_narration", "prod_spend", null, "speech", 40, 40, "settled", "2026-10-20T07:03:00.000Z"]
    );
    omniDb.db.run(
      `INSERT INTO cost_reservation (id, production_id, shot_id, kind, max_cents, settled_cents, state, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ["res_other", "prod_other_spend", null, "music", 15, 15, "settled", "2026-10-20T07:04:00.000Z"]
    );

    const reservations = buildProductionProvenance(omniDb, "prod_spend").costReservations;
    expect(reservations).toEqual([
      {
        id: "res_shot",
        shotId: "shot_spend",
        kind: "generation",
        maxCents: 80,
        settledCents: 75,
        state: "settled",
        createdAt: "2026-10-20T07:02:00.000Z",
      },
      {
        id: "res_narration",
        shotId: null,
        kind: "speech",
        maxCents: 40,
        settledCents: 40,
        state: "settled",
        createdAt: "2026-10-20T07:03:00.000Z",
      },
    ]);
  });

  it("reads a legacy render without an archive column and propagates a missing table", () => {
    const legacyPath = path.join(os.tmpdir(), `backlot-legacy-render-${crypto.randomUUID()}.db`);
    const legacy = new Database(legacyPath);
    try {
      legacy.exec("PRAGMA foreign_keys = ON;");
      legacy.exec(`
        CREATE TABLE production (
          id TEXT PRIMARY KEY, title TEXT NOT NULL, kind TEXT NOT NULL,
          fps INTEGER NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL,
          canon_version TEXT NOT NULL, rubric_version TEXT NOT NULL,
          spend_cap_cents INTEGER NOT NULL, max_operations INTEGER NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE render (
          digest TEXT PRIMARY KEY,
          production_id TEXT NOT NULL REFERENCES production(id),
          scope TEXT NOT NULL,
          scope_id TEXT NOT NULL,
          constituents TEXT NOT NULL,
          frames INTEGER NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
      legacy.run(
        `INSERT INTO production VALUES ('prod_legacy_render', 'Legacy', 'spot', 24, 1920, 1080, 'v1', 'r1', 100, 10, '2026-10-01T00:00:00.000Z')`
      );
      legacy.run(
        `INSERT INTO render VALUES ('sha256:legacy_mp4', 'prod_legacy_render', 'final', 'final_cut', '["sha256:shot"]', 48, '2026-10-01T00:00:00.000Z')`
      );

      const fromRaw = getRenderRecord(legacy, "sha256:legacy_mp4");
      expect(fromRaw?.digest).toBe("sha256:legacy_mp4");
      expect(fromRaw?.frames).toBe(48);
      expect(fromRaw?.timelineBundleDigest).toBeNull();
      expect(getRenderRecord(legacy, "sha256:absent")).toBeNull();
      const latest = getLatestFinalRenderRecord(legacy, "prod_legacy_render");
      expect(latest?.digest).toBe("sha256:legacy_mp4");
      expect(latest?.timelineBundleDigest).toBeNull();
    } finally {
      legacy.close();
    }

    const reopened = openDatabase(legacyPath, { autoMigrate: false });
    try {
      const fromReopen = getRenderRecord(reopened, "sha256:legacy_mp4");
      expect(fromReopen?.digest).toBe("sha256:legacy_mp4");
      expect(fromReopen?.timelineBundleDigest).toBeNull();
    } finally {
      reopened.close();
      fs.rmSync(legacyPath, { force: true });
    }

    const broken = new Database(":memory:");
    try {
      expect(() => getRenderRecord(broken, "sha256:missing")).toThrow(/no such table/i);
      expect(() => getLatestFinalRenderRecord(broken, "prod_missing")).toThrow(/no such table/i);
    } finally {
      broken.close();
    }
  });

});
