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
      observed: { fps: 25, frames: 62 },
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
    expect(commercialProv.shots![0]?.shotId).toBe("shot_1");
    expect(commercialProv.commercial).toBeDefined();
    expect(commercialProv.commercial?.product).toBe("Starlink Mini");
  });
});
