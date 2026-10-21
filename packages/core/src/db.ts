import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  migrateDatabase,
  type Migration,
  type MigrationReport,
  CORE_MIGRATIONS,
} from "./migrations.ts";
export * from "./migrations.ts";
import {
  recordRenderWithBundle,
  getRenderRecord,
  getLatestFinalRenderRecord,
  type RenderRecord,
} from "./timeline-records.ts";
export type { RenderRecord } from "./timeline-records.ts";
import {
  departmentId,
  type ArtifactDigest,
  type CanonVersion,
  type CheckResult,
  type DepartmentId,
  type DepartmentCheck,
  type ProductionId,
  type RubricVersion,
  type SceneId,
  type ShotContract,
  type ShotId,
  type ShotLineage,
  type ShotState,
  type Substitution,
  type Verdict,
} from "./domain.ts";

export interface ProductionRow {
  readonly id: string;
  readonly title: string;
  readonly kind: "spot" | "episode" | "feature";
  readonly fps: number;
  readonly width: number;
  readonly height: number;
  readonly canon_version: string;
  readonly rubric_version: string;
  readonly spend_cap_cents: number;
  readonly max_operations: number;
  readonly created_at: string;
}

export interface ShotRow {
  readonly id: string;
  readonly scene_id: string;
  readonly ordinal: number;
  readonly state: ShotState;
  readonly contract: string;
  readonly selected_digest: string | null;
  readonly conformance?: string | null;
  readonly updated_at: string;
}

export interface ShotLineageRow {
  readonly shot_id: string;
  readonly generation_attempts: number;
  readonly substitutions_used: string;
  readonly escalated: number;
}

export interface CostReservationRow {
  readonly id: string;
  readonly production_id: string;
  readonly shot_id: string | null;
  readonly kind: string;
  readonly max_cents: number;
  readonly settled_cents: number | null;
  readonly state: "reserved" | "settled" | "cancelled" | "unknown";
  readonly created_at: string;
}

export interface OperationRow {
  readonly id: string;
  readonly shot_id: string | null;
  readonly kind: string;
  readonly idempotency_key: string;
  readonly provider: string;
  readonly provider_job_id: string | null;
  readonly state: "reserved" | "submitted" | "submission_unknown" | "settled" | "failed" | "cancelled";
  readonly reservation_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}
export interface VerdictRow {
  readonly id: string;
  readonly artifact_digest: string;
  readonly context_digest: string;
  readonly canon_version: string;
  readonly rubric_version: string;
  readonly shot_ids: string;
  readonly status: "pass" | "reject" | "inconclusive";
  readonly checks: string;
  readonly evaluation_offset_frames: number;
  readonly evaluation_frames: number;
  readonly evaluator: string;
  readonly evaluator_version: string;
  readonly cost_cents: number;
  readonly raw_response: string;
  readonly created_at: string;
}

export interface RunLockRow {
  readonly production_id: string;
  readonly owner: string;
  readonly heartbeat_at: string;
}

/**
 * Typed database wrapper around bun:sqlite with applied schema.sql.
 */
export class OmniDatabase {
  readonly db: Database;

  constructor(dbPath: string = ":memory:", options?: { autoMigrate?: boolean }) {
    this.db = new Database(dbPath);
    this.initSchema();
    if (options?.autoMigrate ?? true) {
      this.migrate();
    }
  }
  private initSchema(): void {
    const schemaPath = path.join(import.meta.dir, "schema.sql");
    const schemaSql = fs.readFileSync(schemaPath, "utf8");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec(schemaSql);
  }

  close(): void {
    this.db.close();
  }

  migrate(customMigrations?: readonly Migration[]): MigrationReport {
    return migrateDatabase(this.db, customMigrations);
  }

  // ---------------------------------------------------------------------------
  // Production
  // ---------------------------------------------------------------------------

  insertProduction(prod: ProductionRow): void {
    const stmt = this.db.prepare(`
      INSERT INTO production (id, title, kind, fps, width, height, canon_version, rubric_version, spend_cap_cents, max_operations, created_at)
      VALUES ($id, $title, $kind, $fps, $width, $height, $canon_version, $rubric_version, $spend_cap_cents, $max_operations, $created_at)
    `);
    stmt.run({
      $id: prod.id,
      $title: prod.title,
      $kind: prod.kind,
      $fps: prod.fps,
      $width: prod.width,
      $height: prod.height,
      $canon_version: prod.canon_version,
      $rubric_version: prod.rubric_version,
      $spend_cap_cents: prod.spend_cap_cents,
      $max_operations: prod.max_operations,
      $created_at: prod.created_at,
    });
  }

  getProduction(id: string): ProductionRow | null {
    const stmt = this.db.prepare("SELECT * FROM production WHERE id = ?");
    return (stmt.get(id) as ProductionRow | null) ?? null;
  }

  // ---------------------------------------------------------------------------
  // Scene
  // ---------------------------------------------------------------------------

  insertScene(scene: {
    id: string;
    production_id: string;
    sequence_id: string;
    ordinal: number;
    state: string;
    synopsis: string;
  }): void {
    const stmt = this.db.prepare(`
      INSERT INTO scene (id, production_id, sequence_id, ordinal, state, synopsis)
      VALUES ($id, $production_id, $sequence_id, $ordinal, $state, $synopsis)
    `);
    stmt.run({
      $id: scene.id,
      $production_id: scene.production_id,
      $sequence_id: scene.sequence_id,
      $ordinal: scene.ordinal,
      $state: scene.state,
      $synopsis: scene.synopsis,
    });
  }

  // ---------------------------------------------------------------------------
  // Shot
  // ---------------------------------------------------------------------------

  insertShot(shot: {
    id: string;
    scene_id: string;
    ordinal: number;
    state: ShotState;
    contract: string;
    selected_digest?: string | null;
    conformance?: string | null;
    updated_at: string;
  }): void {
    const stmt = this.db.prepare(`
      INSERT INTO shot (id, scene_id, ordinal, state, contract, selected_digest, conformance, updated_at)
      VALUES ($id, $scene_id, $ordinal, $state, $contract, $selected_digest, $conformance, $updated_at)
    `);
    stmt.run({
      $id: shot.id,
      $scene_id: shot.scene_id,
      $ordinal: shot.ordinal,
      $state: shot.state,
      $contract: shot.contract,
      $selected_digest: shot.selected_digest ?? null,
      $conformance: shot.conformance ?? null,
      $updated_at: shot.updated_at,
    });
  }

  getShot(id: string): ShotRow | null {
    const stmt = this.db.prepare("SELECT * FROM shot WHERE id = ?");
    return (stmt.get(id) as ShotRow | null) ?? null;
  }

  updateShotState(id: string, state: ShotState, selectedDigest?: string | null): void {
    const stmt = this.db.prepare(`
      UPDATE shot
      SET state = $state,
          selected_digest = COALESCE($selected_digest, selected_digest),
          updated_at = $updated_at
      WHERE id = $id
    `);
    stmt.run({
      $id: id,
      $state: state,
      $selected_digest: selectedDigest ?? null,
      $updated_at: new Date().toISOString(),
    });
  }
  updateShotConformance(id: string, conformance: string): void {
    const stmt = this.db.prepare(`
      UPDATE shot
      SET conformance = $conformance,
          updated_at = $updated_at
      WHERE id = $id
    `);
    stmt.run({
      $id: id,
      $conformance: conformance,
      $updated_at: new Date().toISOString(),
    });
  }

  // ---------------------------------------------------------------------------
  // Shot Lineage
  // ---------------------------------------------------------------------------

  ensureLineage(shotId: string): ShotLineage {
    const existing = this.getLineage(shotId);
    if (existing) {
      return existing;
    }
    const stmt = this.db.prepare(`
      INSERT INTO shot_lineage (shot_id, generation_attempts, substitutions_used, escalated)
      VALUES (?, 0, '[]', 0)
    `);
    stmt.run(shotId);
    return {
      shotId: shotId as ShotId,
      generationAttempts: 0,
      substitutionsUsed: [],
      escalated: false,
    };
  }

  getLineage(shotId: string): ShotLineage | null {
    const stmt = this.db.prepare("SELECT * FROM shot_lineage WHERE shot_id = ?");
    const row = stmt.get(shotId) as ShotLineageRow | null;
    if (!row) {
      return null;
    }
    let subs: Substitution["kind"][] = [];
    try {
      subs = JSON.parse(row.substitutions_used);
    } catch {
      subs = [];
    }
    return {
      shotId: row.shot_id as ShotId,
      generationAttempts: row.generation_attempts,
      substitutionsUsed: subs,
      escalated: Boolean(row.escalated),
    };
  }

  updateLineage(lineage: ShotLineage): void {
    const stmt = this.db.prepare(`
      INSERT INTO shot_lineage (shot_id, generation_attempts, substitutions_used, escalated)
      VALUES ($shot_id, $attempts, $subs, $escalated)
      ON CONFLICT(shot_id) DO UPDATE SET
        generation_attempts = $attempts,
        substitutions_used = $subs,
        escalated = $escalated
    `);
    stmt.run({
      $shot_id: lineage.shotId,
      $attempts: lineage.generationAttempts,
      $subs: JSON.stringify(lineage.substitutionsUsed),
      $escalated: lineage.escalated ? 1 : 0,
    });
  }

  incrementGenerationAttempts(shotId: string): number {
    this.ensureLineage(shotId);
    const stmt = this.db.prepare(`
      UPDATE shot_lineage
      SET generation_attempts = generation_attempts + 1
      WHERE shot_id = ?
      RETURNING generation_attempts
    `);
    const res = stmt.get(shotId) as { generation_attempts: number } | undefined;
    return res?.generation_attempts ?? 1;
  }

  // ---------------------------------------------------------------------------
  // Cost Reservation
  // ---------------------------------------------------------------------------

  insertReservation(res: {
    id: string;
    production_id: string;
    shot_id: string | null;
    kind: string;
    max_cents: number;
    settled_cents?: number | null;
    state: "reserved" | "settled" | "cancelled" | "unknown";
    created_at: string;
  }): void {
    const stmt = this.db.prepare(`
      INSERT INTO cost_reservation (id, production_id, shot_id, kind, max_cents, settled_cents, state, created_at)
      VALUES ($id, $production_id, $shot_id, $kind, $max_cents, $settled_cents, $state, $created_at)
    `);
    stmt.run({
      $id: res.id,
      $production_id: res.production_id,
      $shot_id: res.shot_id,
      $kind: res.kind,
      $max_cents: res.max_cents,
      $settled_cents: res.settled_cents ?? null,
      $state: res.state,
      $created_at: res.created_at,
    });
  }

  getReservation(id: string): CostReservationRow | null {
    const stmt = this.db.prepare("SELECT * FROM cost_reservation WHERE id = ?");
    return (stmt.get(id) as CostReservationRow | null) ?? null;
  }

  updateReservation(id: string, state: "reserved" | "settled" | "cancelled" | "unknown", settledCents?: number | null): void {
    const stmt = this.db.prepare(`
      UPDATE cost_reservation
      SET state = $state,
          settled_cents = COALESCE($settled_cents, settled_cents)
      WHERE id = $id
    `);
    stmt.run({
      $id: id,
      $state: state,
      $settled_cents: settledCents ?? null,
    });
  }

  // ---------------------------------------------------------------------------
  // Verdict
  // ---------------------------------------------------------------------------

  insertVerdict(v: {
    id: string;
    artifact_digest: string;
    context_digest: string;
    canon_version: string;
    rubric_version: string;
    shot_ids: string;
    status: string;
    checks: string;
    evaluation_offset_frames: number;
    evaluation_frames: number;
    evaluator: string;
    evaluator_version: string;
    cost_cents: number;
    raw_response: string;
    created_at: string;
  }): void {
    const stmt = this.db.prepare(`
      INSERT INTO verdict (
        id, artifact_digest, context_digest, canon_version, rubric_version,
        shot_ids, status, checks, evaluation_offset_frames, evaluation_frames,
        evaluator, evaluator_version, cost_cents, raw_response, created_at
      ) VALUES (
        $id, $artifact_digest, $context_digest, $canon_version, $rubric_version,
        $shot_ids, $status, $checks, $evaluation_offset_frames, $evaluation_frames,
        $evaluator, $evaluator_version, $cost_cents, $raw_response, $created_at
      )
    `);
    stmt.run({
      $id: v.id,
      $artifact_digest: v.artifact_digest,
      $context_digest: v.context_digest,
      $canon_version: v.canon_version,
      $rubric_version: v.rubric_version,
      $shot_ids: v.shot_ids,
      $status: v.status,
      $checks: v.checks,
      $evaluation_offset_frames: v.evaluation_offset_frames,
      $evaluation_frames: v.evaluation_frames,
      $evaluator: v.evaluator,
      $evaluator_version: v.evaluator_version,
      $cost_cents: v.cost_cents,
      $raw_response: v.raw_response,
      $created_at: v.created_at,
    });
  }

  getVerdictsForArtifact(artifactDigest: string): Verdict[] {
    const stmt = this.db.prepare("SELECT * FROM verdict WHERE artifact_digest = ?");
    const rows = stmt.all(artifactDigest) as VerdictRow[];
    return rows.map(mapRowToVerdict);
  }

  // ---------------------------------------------------------------------------
  // Run Lock
  // ---------------------------------------------------------------------------

  getRunLock(productionId: string): RunLockRow | null {
    const stmt = this.db.prepare("SELECT * FROM run_lock WHERE production_id = ?");
    return (stmt.get(productionId) as RunLockRow | null) ?? null;
  }

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  insertRender(render: RenderRecord): void {
    recordRenderWithBundle(this.db, render);
  }

  getRender(digest: string): RenderRecord | null {
    return getRenderRecord(this.db, digest);
  }

  getLatestFinalRender(productionId: string): RenderRecord | null {
    return getLatestFinalRenderRecord(this.db, productionId);
  }
}

export function openDatabase(
  dbPath: string = ":memory:",
  options?: { autoMigrate?: boolean }
): OmniDatabase {
  return new OmniDatabase(dbPath, options);
}



const VALID_CHECK_RESULTS: Record<string, true> = {
  pass: true,
  fail: true,
  unknown: true,
};

function parseShotIds(raw: string, verdictId: string): readonly ShotId[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Malformed verdict ${verdictId}: shot_ids is not valid JSON (${err instanceof Error ? err.message : String(err)})`
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`Malformed verdict ${verdictId}: shot_ids must be a JSON array`);
  }
  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i];
    if (typeof item !== "string" || item.length === 0) {
      throw new Error(`Malformed verdict ${verdictId}: shot_ids[${i}] must be a non-empty string`);
    }
  }
  return parsed as readonly ShotId[];
}

function parseDepartmentChecks(raw: string, verdictId: string): readonly DepartmentCheck[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Malformed verdict ${verdictId}: checks is not valid JSON (${err instanceof Error ? err.message : String(err)})`
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`Malformed verdict ${verdictId}: checks must be a JSON array`);
  }

  const checks: DepartmentCheck[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i];
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`Malformed verdict ${verdictId}: checks[${i}] must be an object`);
    }
    const check = item as Record<string, unknown>;
    let dept: DepartmentId;
    try {
      if (typeof check.department !== "string") {
        throw new Error("not a string");
      }
      dept = departmentId(check.department);
    } catch {
      throw new Error(`Malformed verdict ${verdictId}: checks[${i}].department is invalid: ${String(check.department)}`);
    }
    if (typeof check.result !== "string" || !VALID_CHECK_RESULTS[check.result]) {
      throw new Error(`Malformed verdict ${verdictId}: checks[${i}].result is invalid: ${String(check.result)}`);
    }
    if (typeof check.reason !== "string") {
      throw new Error(`Malformed verdict ${verdictId}: checks[${i}].reason must be a string`);
    }

    let criterion: string | null = null;
    if (check.criterion !== undefined && check.criterion !== null) {
      if (typeof check.criterion !== "string") {
        throw new Error(`Malformed verdict ${verdictId}: checks[${i}].criterion must be string or null`);
      }
      criterion = check.criterion;
    }

    let evidenceStart: number | null = null;
    if (check.evidenceStart !== undefined && check.evidenceStart !== null) {
      if (typeof check.evidenceStart !== "number" || isNaN(check.evidenceStart)) {
        throw new Error(`Malformed verdict ${verdictId}: checks[${i}].evidenceStart must be number or null`);
      }
      evidenceStart = check.evidenceStart;
    }

    let evidenceEnd: number | null = null;
    if (check.evidenceEnd !== undefined && check.evidenceEnd !== null) {
      if (typeof check.evidenceEnd !== "number" || isNaN(check.evidenceEnd)) {
        throw new Error(`Malformed verdict ${verdictId}: checks[${i}].evidenceEnd must be number or null`);
      }
      evidenceEnd = check.evidenceEnd;
    }

    checks.push({
      department: dept,
      result: check.result as CheckResult,
      criterion,
      evidenceStart,
      evidenceEnd,
      reason: check.reason,
    });
  }
  return checks;
}

function mapRowToVerdict(r: VerdictRow): Verdict {
  if (r.status !== "pass" && r.status !== "reject" && r.status !== "inconclusive") {
    throw new Error(`Malformed verdict ${r.id}: status must be 'pass', 'reject', or 'inconclusive' (got '${r.status}')`);
  }

  return {
    shotIds: parseShotIds(r.shot_ids, r.id),
    artifactDigest: r.artifact_digest as ArtifactDigest,
    contextDigest: r.context_digest as ArtifactDigest,
    canonVersion: r.canon_version as CanonVersion,
    rubricVersion: r.rubric_version as RubricVersion,
    status: r.status,
    checks: parseDepartmentChecks(r.checks, r.id),
    evaluationOffsetFrames: r.evaluation_offset_frames,
    evaluationFrames: r.evaluation_frames,
    evaluator: r.evaluator,
    evaluatorVersion: r.evaluator_version,
    costCents: r.cost_cents,
    createdAt: r.created_at,
  };
}
