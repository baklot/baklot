import type { Database } from "bun:sqlite";
import type { OmniDatabase } from "./db.ts";
import { hasColumn } from "./migrations.ts";
import type {
  ShotConformanceRecord,
  ShotContract,
} from "./domain.ts";

export interface RenderRecord {
  readonly digest: string;
  readonly productionId: string;
  readonly scope: "scene" | "act" | "final";
  readonly scopeId: string;
  readonly constituents: readonly string[];
  readonly frames: number;
  readonly createdAt: string;
  readonly timelineBundleDigest?: string | null | undefined;
}

export interface CandidateProvenanceRecord {
  readonly digest: string;
  readonly fingerprint: string;
  readonly attempt: number;
  readonly provider: string;
  readonly model: string;
  readonly providerJobId?: string | null | undefined;
  readonly createdAt?: string | undefined;
}

export interface ShotLineageProvenanceRecord {
  readonly generationAttempts: number;
  readonly substitutionsUsed: readonly string[];
  readonly escalated: boolean;
}

export interface ShotProvenanceRecord {
  readonly shotId: string;
  readonly state?: string | undefined;
  readonly selectedDigest?: string | null | undefined;
  readonly rawDigest?: string | null | undefined;
  readonly conformedDigest?: string | null | undefined;
  readonly conformance?: ShotConformanceRecord | null | undefined;
  readonly candidate?: CandidateProvenanceRecord | null | undefined;
  readonly lineage?: ShotLineageProvenanceRecord | null | undefined;
  readonly contract?: ShotContract | Record<string, unknown> | null | undefined;
  readonly verdicts?: readonly unknown[] | undefined;
  readonly technicalReports?: readonly unknown[] | undefined;
  readonly operations?: readonly unknown[] | undefined;
  readonly prompt?: string | undefined;
  readonly negativePrompt?: string | null | undefined;
  readonly referenceImages?: readonly string[] | undefined;
  readonly settings?: Record<string, unknown> | undefined;
  readonly gateReport?: unknown;
}

export interface CommercialProvenanceInput {
  readonly productionId: string;
  readonly title: string;
  readonly product?: string | undefined;
  readonly productAnchor?: {
    readonly description: string;
    readonly anchorDigest: string;
    readonly requiredForShots: readonly string[];
    readonly productCategory?: string | undefined;
  } | undefined;
  readonly timeline?: {
    readonly durationSeconds: number;
    readonly frames: number;
    readonly fps: number;
    readonly width: number;
    readonly height: number;
  } | undefined;
  readonly script?: readonly {
    readonly cueId: string;
    readonly targetShotId?: string | undefined;
    readonly text: string;
    readonly digest: string;
    readonly startFrame: number;
    readonly durationFrames: number;
    readonly endFrame: number;
    readonly voiceId?: string | undefined;
    readonly settings?: Record<string, unknown> | undefined;
  }[] | undefined;
  readonly scoreBrief?: {
    readonly prompt: string;
    readonly measuredSeconds: number;
    readonly digest: string;
    readonly tempoBpm?: number | undefined;
    readonly mood?: string | undefined;
    readonly instrumentation?: string | undefined;
  } | undefined;
  readonly shots?: readonly {
    readonly shotId: string;
    readonly contract?: unknown;
    readonly prompt?: string | undefined;
    readonly negativePrompt?: string | null | undefined;
    readonly referenceImages?: readonly string[] | undefined;
    readonly model?: string | undefined;
    readonly settings?: Record<string, unknown> | undefined;
    readonly candidateDigest?: string | undefined;
    readonly rawDigest?: string | undefined;
    readonly conformedDigest?: string | undefined;
    readonly conformance?: ShotConformanceRecord | null | undefined;
    readonly attempts?: number | undefined;
    readonly status?: string | undefined;
    readonly gateReport?: unknown;
  }[] | undefined;
  readonly gateStates?: Record<string, unknown> | undefined;
  readonly cutReports?: readonly unknown[] | undefined;
  readonly spend?: {
    readonly generationCents: number;
    readonly speechCents: number;
    readonly musicCents: number;
    readonly semanticEvaluationCents: number | null;
    readonly totalCents: number | null;
    readonly spendCapCents: number;
  } | undefined;
  readonly provenance?: "fixture-backed" | "live" | undefined;
  readonly isLiveGeneration?: boolean | undefined;
}

export interface CostReservationProvenanceRecord {
  readonly id: string;
  readonly shotId: string | null;
  readonly kind: string;
  readonly maxCents: number;
  readonly settledCents: number | null;
  readonly state: string;
  readonly createdAt: string;
}

export interface TimelineProvenance {
  readonly schemaVersion: 1;
  readonly productionId: string;
  readonly title?: string | undefined;
  readonly kind?: string | undefined;
  readonly createdAt?: string | undefined;
  readonly shots?: readonly ShotProvenanceRecord[] | undefined;
  readonly commercial?: Record<string, unknown> | undefined;
  readonly creativeApproval?: {
    readonly artifactDigest: string;
    readonly approvedBy: string;
    readonly canonVersion: string;
    readonly note: string;
    readonly approvedAt: string;
  } | undefined;
  readonly operations?: readonly unknown[] | undefined;
  readonly costReservations?: readonly CostReservationProvenanceRecord[] | undefined;
}


/**
 * Persists a render record with optional timeline bundle archive digest.
 */
export function recordRenderWithBundle(
  dbOrOmni: OmniDatabase | Database,
  record: RenderRecord
): void {
  const db = "db" in dbOrOmni ? dbOrOmni.db : dbOrOmni;
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO render (digest, production_id, scope, scope_id, constituents, frames, created_at, timeline_bundle_digest)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  stmt.run(
    record.digest,
    record.productionId,
    record.scope,
    record.scopeId,
    JSON.stringify(record.constituents),
    record.frames,
    record.createdAt,
    record.timelineBundleDigest ?? null
  );
}

interface RenderSqlRow {
  digest: string;
  production_id: string;
  scope: string;
  scope_id: string;
  constituents: string;
  frames: number;
  created_at: string;
  timeline_bundle_digest?: string | null;
}

function databaseHandle(dbOrOmni: OmniDatabase | Database): Database {
  return "db" in dbOrOmni ? dbOrOmni.db : dbOrOmni;
}

function tableExists(db: Database, name: string): boolean {
  const row = db
    .query<{ name: string }, [string]>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?"
    )
    .get(name);
  return row !== null;
}

function renderColumnList(db: Database): string {
  if (hasColumn(db, "render", "timeline_bundle_digest")) {
    return "digest, production_id, scope, scope_id, constituents, frames, created_at, timeline_bundle_digest";
  }
  return "digest, production_id, scope, scope_id, constituents, frames, created_at";
}

function mapRenderRow(row: RenderSqlRow): RenderRecord {
  let constituents: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.constituents);
    if (Array.isArray(parsed)) {
      constituents = parsed.map(String);
    }
  } catch {
    // A corrupt constituent list is still an existing render.
  }
  return {
    digest: row.digest,
    productionId: row.production_id,
    scope: row.scope as RenderRecord["scope"],
    scopeId: row.scope_id,
    constituents,
    frames: row.frames,
    createdAt: row.created_at,
    timelineBundleDigest: row.timeline_bundle_digest ?? null,
  };
}

/**
 * Retrieves a render record by digest.
 * A legacy render table without timeline_bundle_digest returns the row with a null archive.
 * Any other SQL failure propagates instead of looking like a missing render.
 */
export function getRenderRecord(
  dbOrOmni: OmniDatabase | Database,
  digest: string
): RenderRecord | null {
  const db = databaseHandle(dbOrOmni);
  const columns = renderColumnList(db);
  const row = db
    .query<RenderSqlRow, [string]>(`SELECT ${columns} FROM render WHERE digest = ?`)
    .get(digest);
  return row ? mapRenderRow(row) : null;
}

/**
 * Retrieves the latest final render record for a production.
 * A legacy render table without timeline_bundle_digest returns the row with a null archive.
 * Any other SQL failure propagates instead of looking like a missing render.
 */
export function getLatestFinalRenderRecord(
  dbOrOmni: OmniDatabase | Database,
  productionId: string
): RenderRecord | null {
  const db = databaseHandle(dbOrOmni);
  const columns = renderColumnList(db);
  const row = db
    .query<RenderSqlRow, [string]>(
      `SELECT ${columns}
       FROM render
       WHERE production_id = ? AND scope = 'final'
       ORDER BY created_at DESC LIMIT 1`
    )
    .get(productionId);
  return row ? mapRenderRow(row) : null;
}


function productionArtifactDigests(db: Database, productionId: string): string[] {
  const digests = new Set<string>();
  if (tableExists(db, "render")) {
    const renders = db
      .query<{ digest: string }, [string]>("SELECT digest FROM render WHERE production_id = ?")
      .all(productionId);
    for (const row of renders) {
      digests.add(row.digest);
    }
  }
  if (tableExists(db, "shot") && tableExists(db, "scene")) {
    const shots = db
      .query<{ selected_digest: string | null }, [string]>(
        `SELECT s.selected_digest AS selected_digest
         FROM shot s
         JOIN scene sc ON s.scene_id = sc.id
         WHERE sc.production_id = ?`
      )
      .all(productionId);
    for (const row of shots) {
      if (row.selected_digest) {
        digests.add(row.selected_digest);
      }
    }
  }
  if (tableExists(db, "candidate") && tableExists(db, "shot") && tableExists(db, "scene")) {
    const candidates = db
      .query<{ digest: string }, [string]>(
        `SELECT c.digest AS digest
         FROM candidate c
         JOIN shot s ON s.id = c.shot_id
         JOIN scene sc ON s.scene_id = sc.id
         WHERE sc.production_id = ?`
      )
      .all(productionId);
    for (const row of candidates) {
      digests.add(row.digest);
    }
  }
  if (tableExists(db, "shot_conformance") && tableExists(db, "shot") && tableExists(db, "scene")) {
    const conformed = db
      .query<{ raw_digest: string; conformed_digest: string }, [string]>(
        `SELECT scf.raw_digest AS raw_digest, scf.conformed_digest AS conformed_digest
         FROM shot_conformance scf
         JOIN shot s ON s.id = scf.shot_id
         JOIN scene sc ON s.scene_id = sc.id
         WHERE sc.production_id = ?`
      )
      .all(productionId);
    for (const row of conformed) {
      digests.add(row.raw_digest);
      digests.add(row.conformed_digest);
    }
  }
  return [...digests];
}

/**
 * Latest approval whose artifact is a shot or render of this production.
 * Another production's approval is not copied. A missing table is absence;
 * a failed query is an error.
 */
export function readProductionCreativeApproval(
  dbOrOmni: OmniDatabase | Database,
  productionId: string
): TimelineProvenance["creativeApproval"] {
  const db = databaseHandle(dbOrOmni);
  if (!tableExists(db, "creative_approval")) {
    return undefined;
  }
  const digests = productionArtifactDigests(db, productionId);
  if (digests.length === 0) {
    return undefined;
  }
  const placeholders = digests.map(() => "?").join(", ");
  const row = db
    .prepare(
      `SELECT artifact_digest, approved_by, canon_version, note, approved_at
       FROM creative_approval
       WHERE artifact_digest IN (${placeholders})
       ORDER BY approved_at DESC, artifact_digest ASC
       LIMIT 1`
    )
    .get(...digests) as {
    artifact_digest: string;
    approved_by: string;
    canon_version: string;
    note: string;
    approved_at: string;
  } | null;
  if (!row) {
    return undefined;
  }
  return {
    artifactDigest: row.artifact_digest,
    approvedBy: row.approved_by,
    canonVersion: row.canon_version,
    note: row.note,
    approvedAt: row.approved_at,
  };
}

function readProductionCostReservations(
  db: Database,
  productionId: string
): readonly CostReservationProvenanceRecord[] | undefined {
  if (!tableExists(db, "cost_reservation")) {
    return undefined;
  }
  const rows = db
    .query<
      {
        id: string;
        shot_id: string | null;
        kind: string;
        max_cents: number;
        settled_cents: number | null;
        state: string;
        created_at: string;
      },
      [string]
    >(
      `SELECT id, shot_id, kind, max_cents, settled_cents, state, created_at
       FROM cost_reservation
       WHERE production_id = ?
       ORDER BY created_at ASC, id ASC`
    )
    .all(productionId);
  if (rows.length === 0) {
    return undefined;
  }
  return rows.map((row) => ({
    id: row.id,
    shotId: row.shot_id,
    kind: row.kind,
    maxCents: row.max_cents,
    settledCents: row.settled_cents,
    state: row.state,
    createdAt: row.created_at,
  }));
}

/**
 * Builds a JSON-serializable snapshot of available production provenance from SQLite.
 * Captures raw/conformed candidate lineage and existing records without inventing missing history.
 */
export function buildProductionProvenance(
  dbOrOmni: OmniDatabase | Database,
  productionId: string
): TimelineProvenance {
  const db = databaseHandle(dbOrOmni);

  let title: string | undefined;
  let kind: string | undefined;
  let createdAt: string | undefined;

  const prodRow = db
    .query<{ title: string; kind: string; created_at: string }, [string]>(
      "SELECT title, kind, created_at FROM production WHERE id = ?"
    )
    .get(productionId);
  if (prodRow) {
    title = prodRow.title;
    kind = prodRow.kind;
    createdAt = prodRow.created_at;
  }

  const shotRecords: ShotProvenanceRecord[] = [];

  try {
    const shotRows = db
      .query<
        {
          id: string;
          state: string;
          contract: string;
          selected_digest: string | null;
          conformance: string | null;
        },
        [string]
      >(
        `SELECT s.id, s.state, s.contract, s.selected_digest, s.conformance
         FROM shot s
         JOIN scene sc ON s.scene_id = sc.id
         WHERE sc.production_id = ?
         ORDER BY sc.ordinal ASC, s.ordinal ASC`
      )
      .all(productionId);

    for (const s of shotRows) {
      let contract: ShotContract | Record<string, unknown> | null = null;
      try {
        contract = JSON.parse(s.contract);
      } catch {
        // Unparseable
      }

      let parsedConformance: ShotConformanceRecord | null = null;
      if (s.conformance) {
        try {
          parsedConformance = JSON.parse(s.conformance) as ShotConformanceRecord;
        } catch {
          // Unparseable
        }
      }

      let rawDigest: string | null = null;
      let conformedDigest: string | null = null;

      try {
        const confRow = db
          .query<
            { raw_digest: string; conformed_digest: string },
            [string]
          >("SELECT raw_digest, conformed_digest FROM shot_conformance WHERE shot_id = ?")
          .get(s.id);
        if (confRow) {
          rawDigest = confRow.raw_digest;
          conformedDigest = confRow.conformed_digest;
        }
      } catch {
        // Table may not exist
      }

      if (!rawDigest && parsedConformance?.rawDigest) {
        rawDigest = parsedConformance.rawDigest;
      }
      if (!conformedDigest && parsedConformance?.conformedDigest) {
        conformedDigest = parsedConformance.conformedDigest;
      }

      // The runner stores the candidate under the conformed digest. Use a raw-keyed
      // row when that row exists, then the selected or conformed digest.
      let candidateRecord: CandidateProvenanceRecord | null = null;
      if (tableExists(db, "candidate")) {
        const seenDigests = new Set<string>();
        for (const digest of [rawDigest, s.selected_digest, conformedDigest]) {
          if (!digest || seenDigests.has(digest)) {
            continue;
          }
          seenDigests.add(digest);
          const candRow = db
            .query<
              {
                digest: string;
                fingerprint: string;
                attempt: number;
                provider: string;
                model: string;
                provider_job_id: string | null;
                created_at: string;
              },
              [string]
            >(
              `SELECT digest, fingerprint, attempt, provider, model, provider_job_id, created_at
               FROM candidate WHERE digest = ?`
            )
            .get(digest);
          if (!candRow) {
            continue;
          }
          candidateRecord = {
            digest: candRow.digest,
            fingerprint: candRow.fingerprint,
            attempt: candRow.attempt,
            provider: candRow.provider,
            model: candRow.model,
            providerJobId: candRow.provider_job_id ?? undefined,
            createdAt: candRow.created_at,
          };
          break;
        }
      }


      // Lineage lookup
      let lineageRecord: ShotLineageProvenanceRecord | null = null;
      try {
        const linRow = db
          .query<
            {
              generation_attempts: number;
              substitutions_used: string;
              escalated: number;
            },
            [string]
          >(
            "SELECT generation_attempts, substitutions_used, escalated FROM shot_lineage WHERE shot_id = ?"
          )
          .get(s.id);
        if (linRow) {
          let subs: string[] = [];
          try {
            subs = JSON.parse(linRow.substitutions_used);
          } catch {
            // Fallback
          }
          lineageRecord = {
            generationAttempts: linRow.generation_attempts,
            substitutionsUsed: subs,
            escalated: Boolean(linRow.escalated),
          };
        }
      } catch {
        // Table may not exist
      }

      // Verdicts for accepted artifact
      let verdicts: unknown[] | undefined;
      const verdictDigest = s.selected_digest ?? rawDigest;
      if (verdictDigest) {
        try {
          const vRows = db
            .query<
              {
                id: string;
                status: string;
                checks: string;
                evaluator: string;
                cost_cents: number;
              },
              [string]
            >(
              `SELECT id, status, checks, evaluator, cost_cents
               FROM verdict WHERE artifact_digest = ?`
            )
            .all(verdictDigest);
          if (vRows.length > 0) {
            verdicts = vRows.map((v) => {
              let checksParsed: unknown = [];
              try {
                checksParsed = JSON.parse(v.checks);
              } catch {
                // Fallback
              }
              return {
                id: v.id,
                status: v.status,
                evaluator: v.evaluator,
                costCents: v.cost_cents,
                checks: checksParsed,
              };
            });
          }
        } catch {
          // Table may not exist
        }
      }

      // Technical reports
      let technicalReports: unknown[] | undefined;
      if (verdictDigest) {
        try {
          const repRows = db
            .query<
              { ok: number; body: string; created_at: string },
              [string]
            >("SELECT ok, body, created_at FROM technical_report WHERE artifact_digest = ?")
            .all(verdictDigest);
          if (repRows.length > 0) {
            technicalReports = repRows.map((r) => ({
              ok: Boolean(r.ok),
              body: r.body,
              createdAt: r.created_at,
            }));
          }
        } catch {
          // Table may not exist
        }
      }

      // Operations for this shot
      let operations: unknown[] | undefined;
      try {
        const opRows = db
          .query<
            {
              id: string;
              kind: string;
              provider: string;
              provider_job_id: string | null;
              state: string;
            },
            [string]
          >(
            "SELECT id, kind, provider, provider_job_id, state FROM operation WHERE shot_id = ?"
          )
          .all(s.id);
        if (opRows.length > 0) {
          operations = opRows.map((o) => ({
            id: o.id,
            kind: o.kind,
            provider: o.provider,
            providerJobId: o.provider_job_id ?? undefined,
            state: o.state,
          }));
        }
      } catch {
        // Table may not exist
      }

      shotRecords.push({
        shotId: s.id,
        state: s.state,
        selectedDigest: s.selected_digest,
        ...(rawDigest ? { rawDigest } : {}),
        ...(conformedDigest ? { conformedDigest } : {}),
        ...(parsedConformance ? { conformance: parsedConformance } : {}),
        ...(candidateRecord ? { candidate: candidateRecord } : {}),
        ...(lineageRecord ? { lineage: lineageRecord } : {}),
        ...(contract ? { contract } : {}),
        ...(verdicts ? { verdicts } : {}),
        ...(technicalReports ? { technicalReports } : {}),
        ...(operations ? { operations } : {}),
      });
    }
  } catch (error) {
    // A failed shot read is not an empty production.
    throw error;
  }

  const creativeApproval = readProductionCreativeApproval(db, productionId);
  const costReservations = readProductionCostReservations(db, productionId);

  return {
    schemaVersion: 1,
    productionId,
    ...(title ? { title } : {}),
    ...(kind ? { kind } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(shotRecords.length > 0 ? { shots: shotRecords } : {}),
    ...(creativeApproval ? { creativeApproval } : {}),
    ...(costReservations ? { costReservations } : {}),
  };
}

/**
 * Builds a JSON-serializable snapshot of available commercial provenance from in-memory records.
 */
export function buildCommercialProvenance(
  input: CommercialProvenanceInput
): TimelineProvenance {
  const shotRecords: ShotProvenanceRecord[] = (input.shots ?? []).map((s) => ({
    shotId: s.shotId,
    state: s.status,
    selectedDigest: s.conformedDigest ?? s.candidateDigest,
    ...(s.rawDigest ? { rawDigest: s.rawDigest } : {}),
    ...(s.conformedDigest ? { conformedDigest: s.conformedDigest } : {}),
    ...(s.conformance ? { conformance: s.conformance } : {}),
    ...(s.candidateDigest
      ? {
          candidate: {
            digest: s.candidateDigest,
            fingerprint: "",
            attempt: s.attempts ?? 1,
            provider: "",
            model: s.model ?? "",
          },
        }
      : {}),
    ...(s.contract ? { contract: s.contract as ShotContract } : {}),
    ...(s.prompt !== undefined ? { prompt: s.prompt } : {}),
    ...(s.negativePrompt !== undefined ? { negativePrompt: s.negativePrompt } : {}),
    ...(s.referenceImages !== undefined ? { referenceImages: s.referenceImages } : {}),
    ...(s.settings !== undefined ? { settings: s.settings } : {}),
    ...(s.gateReport !== undefined ? { gateReport: s.gateReport } : {}),
  }));

  const commercialData: Record<string, unknown> = {
    ...(input.product ? { product: input.product } : {}),
    ...(input.productAnchor ? { productAnchor: input.productAnchor } : {}),
    ...(input.timeline ? { timeline: input.timeline } : {}),
    ...(input.script ? { script: input.script } : {}),
    ...(input.scoreBrief ? { scoreBrief: input.scoreBrief } : {}),
    ...(input.gateStates ? { gateStates: input.gateStates } : {}),
    ...(input.cutReports ? { cutReports: input.cutReports } : {}),
    ...(input.spend ? { spend: input.spend } : {}),
    ...(input.provenance ? { provenance: input.provenance } : {}),
    ...(input.isLiveGeneration !== undefined ? { isLiveGeneration: input.isLiveGeneration } : {}),
  };

  return {
    schemaVersion: 1,
    productionId: input.productionId,
    title: input.title,
    kind: "commercial",
    shots: shotRecords,
    commercial: commercialData,
  };
}
