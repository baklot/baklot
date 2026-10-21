-- OmniOpera run state.
--
-- This file is the durable state contract. A run must be fully resumable from
-- this database plus the content-addressed store: nothing load-bearing lives in
-- a conversation, a temp directory, or a provider's expiring URL.
--
-- Every table that records a paid or irreversible action is written BEFORE the
-- action, not after.

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- Migration history. Append-only ledger of additive schema migrations.
CREATE TABLE IF NOT EXISTS _migrations (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  applied_at  TEXT NOT NULL
);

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

-- The Living Blueprint. Append-only: a canon edit writes a new version rather
-- than mutating the old one, so a verdict issued against v3 stays interpretable.
CREATE TABLE IF NOT EXISTS canon_entry (
  canon_version     TEXT NOT NULL,
  key               TEXT NOT NULL,          -- 'character:aven', 'environment:evergrowth'
  domain            TEXT NOT NULL,          -- 'character','environment','prop','style','music','rule'
  body              TEXT NOT NULL,          -- canonical JSON
  digest            TEXT NOT NULL,          -- sha256 of the reference bundle
  created_at        TEXT NOT NULL,
  PRIMARY KEY (canon_version, key)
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
  contract          TEXT NOT NULL,          -- canonical JSON of ShotContract
  selected_digest   TEXT,                   -- the accepted candidate, if any
  conformance       TEXT,                   -- JSON of ShotConformanceRecord if conformed
  updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS shot_conformance (
  shot_id             TEXT PRIMARY KEY REFERENCES shot(id),
  raw_digest          TEXT NOT NULL,
  conformed_digest    TEXT NOT NULL,
  observed            TEXT NOT NULL,
  conformed_to        TEXT NOT NULL,
  created_at          TEXT NOT NULL
);

-- Retry accounting keyed by shot, NOT by prompt or candidate. A prompt revision
-- creates a new candidate and does not reset these numbers.
CREATE TABLE IF NOT EXISTS shot_lineage (
  shot_id             TEXT PRIMARY KEY REFERENCES shot(id),
  generation_attempts INTEGER NOT NULL DEFAULT 0,
  substitutions_used  TEXT NOT NULL DEFAULT '[]',
  escalated           INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS candidate (
  digest            TEXT PRIMARY KEY,
  shot_id           TEXT NOT NULL REFERENCES shot(id),
  fingerprint       TEXT NOT NULL,
  attempt           INTEGER NOT NULL,
  provider          TEXT NOT NULL,
  model             TEXT NOT NULL,
  provider_job_id   TEXT,
  created_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS candidate_by_shot ON candidate(shot_id);
CREATE INDEX IF NOT EXISTS candidate_by_fingerprint ON candidate(fingerprint);

-- Written before the paid call is made. `provider_job_id` is filled from the
-- provider's acknowledgement. A row stuck in 'submitted' after a crash is
-- reconciled by polling, never by resubmitting.
CREATE TABLE IF NOT EXISTS operation (
  id                TEXT PRIMARY KEY,
  shot_id           TEXT REFERENCES shot(id),
  kind              TEXT NOT NULL,
  idempotency_key   TEXT NOT NULL UNIQUE,
  provider          TEXT NOT NULL,
  provider_job_id   TEXT,
  state             TEXT NOT NULL CHECK (state IN
                      ('reserved','submitted','submission_unknown','settled','failed','cancelled')),
  reservation_id    TEXT REFERENCES cost_reservation(id),
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cost_reservation (
  id                TEXT PRIMARY KEY,
  production_id     TEXT NOT NULL REFERENCES production(id),
  shot_id           TEXT REFERENCES shot(id),
  kind              TEXT NOT NULL,
  max_cents         INTEGER NOT NULL,
  settled_cents     INTEGER,
  state             TEXT NOT NULL CHECK (state IN ('reserved','settled','cancelled','unknown')),
  created_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS reservation_open ON cost_reservation(production_id, state);

-- A verdict is bound to the exact bytes, context, canon and rubric it judged.
-- The controller re-derives all four before accepting it. A verdict whose
-- binding does not match is discarded, not repaired.
CREATE TABLE IF NOT EXISTS verdict (
  id                     TEXT PRIMARY KEY,
  artifact_digest        TEXT NOT NULL,
  context_digest         TEXT NOT NULL,
  canon_version          TEXT NOT NULL,
  rubric_version         TEXT NOT NULL,
  shot_ids               TEXT NOT NULL,     -- JSON array
  status                 TEXT NOT NULL CHECK (status IN ('pass','reject','inconclusive')),
  checks                 TEXT NOT NULL,     -- JSON array of DepartmentCheck
  evaluation_offset_frames INTEGER NOT NULL,
  evaluation_frames      INTEGER NOT NULL,
  evaluator              TEXT NOT NULL,
  evaluator_version      TEXT NOT NULL,
  cost_cents             INTEGER NOT NULL,
  raw_response           TEXT NOT NULL,     -- kept verbatim for audit
  created_at             TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS verdict_by_artifact ON verdict(artifact_digest);

CREATE TABLE IF NOT EXISTS technical_report (
  artifact_digest   TEXT PRIMARY KEY,
  ok                INTEGER NOT NULL,
  body              TEXT NOT NULL,
  created_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS render (
  digest            TEXT PRIMARY KEY,
  production_id     TEXT NOT NULL REFERENCES production(id),
  scope             TEXT NOT NULL CHECK (scope IN ('scene','act','final')),
  scope_id          TEXT NOT NULL,
  -- Ordered constituent digests. An assembler refuses if any has drifted.
  constituents      TEXT NOT NULL,
  frames            INTEGER NOT NULL,
  created_at        TEXT NOT NULL,
  timeline_bundle_digest TEXT
);

-- Nothing may be exported without a row here naming a human and a digest.
CREATE TABLE IF NOT EXISTS creative_approval (
  artifact_digest   TEXT PRIMARY KEY,
  approved_by       TEXT NOT NULL,
  canon_version     TEXT NOT NULL,
  note              TEXT NOT NULL,
  approved_at       TEXT NOT NULL
);

-- One writer at a time. Taken for the whole plan/generate/review/assemble
-- pipeline, not just the assembly step: workers race long before assembly.
CREATE TABLE IF NOT EXISTS run_lock (
  production_id     TEXT PRIMARY KEY REFERENCES production(id),
  owner             TEXT NOT NULL,
  heartbeat_at      TEXT NOT NULL
);
