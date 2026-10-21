import { Database } from "bun:sqlite";

export interface Migration {
  readonly id: string;
  readonly name: string;
  readonly statements: readonly string[];
  readonly destructive?: boolean;
}

export interface AppliedMigrationRecord {
  readonly id: string;
  readonly name: string;
  readonly applied_at: string;
}

export interface MigrationReport {
  readonly applied: readonly string[];
  readonly skipped: readonly string[];
}

export const CORE_MIGRATIONS: readonly Migration[] = [
  {
    id: "20261014_01_shot_conformance",
    name: "add_shot_conformance_and_table",
    statements: [
      "ALTER TABLE shot ADD COLUMN conformance TEXT;",
      `CREATE TABLE IF NOT EXISTS shot_conformance (
  shot_id             TEXT PRIMARY KEY REFERENCES shot(id),
  raw_digest          TEXT NOT NULL,
  conformed_digest    TEXT NOT NULL,
  observed            TEXT NOT NULL,
  conformed_to        TEXT NOT NULL,
  created_at          TEXT NOT NULL
);`,
    ],
  },
  {
    id: "20261020_01_render_timeline_bundle",
    name: "add_render_timeline_bundle_digest",
    statements: [
      "ALTER TABLE render ADD COLUMN timeline_bundle_digest TEXT;",
    ],
  },
];

export function ensureMigrationsTable(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      applied_at  TEXT NOT NULL
    );
  `);
}

export function getAppliedMigrations(db: Database): AppliedMigrationRecord[] {
  ensureMigrationsTable(db);
  const stmt = db.prepare("SELECT id, name, applied_at FROM _migrations ORDER BY id ASC");
  return stmt.all() as AppliedMigrationRecord[];
}

export function getTableColumns(db: Database, tableName: string): string[] {
  try {
    const stmt = db.prepare(`PRAGMA table_info(${tableName})`);
    const rows = stmt.all() as Array<{ name: string }>;
    return rows.map((r) => r.name);
  } catch {
    return [];
  }
}

export function hasColumn(db: Database, tableName: string, columnName: string): boolean {
  return getTableColumns(db, tableName).includes(columnName);
}

export function stripComments(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/--[^\r\n]*/g, "")
    .trim();
}

const FORBIDDEN_OPERATIONS: ReadonlyArray<{ readonly pattern: RegExp; readonly name: string }> = [
  { pattern: /\bDROP\s+COLUMN\b/i, name: "DROP COLUMN" },
  { pattern: /\bDROP\s+TABLE\b/i, name: "DROP TABLE" },
  { pattern: /\bDROP\s+INDEX\b/i, name: "DROP INDEX" },
  { pattern: /\bDROP\s+VIEW\b/i, name: "DROP VIEW" },
  { pattern: /\bDROP\s+TRIGGER\b/i, name: "DROP TRIGGER" },
  { pattern: /\bDELETE\s+FROM\b/i, name: "DELETE FROM" },
  { pattern: /\bTRUNCATE\b/i, name: "TRUNCATE" },
  { pattern: /\bUPDATE\b/i, name: "UPDATE" },
  { pattern: /\bRENAME\s+TO\b/i, name: "RENAME TO" },
  { pattern: /\bRENAME\s+COLUMN\b/i, name: "RENAME COLUMN" },
  { pattern: /\bINSERT\s+INTO\b[\s\S]*?\bSELECT\b/i, name: "INSERT INTO ... SELECT" },
];

const ALLOWED_ADDITIVE_PREFIXES = [
  /^ALTER\s+TABLE\s+\w+\s+ADD\s+(?:COLUMN\s+)?/i,
  /^CREATE\s+TABLE\s+/i,
  /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+/i,
  /^CREATE\s+VIEW\s+/i,
  /^CREATE\s+TRIGGER\s+/i,
];

export function assertAdditiveStatement(sql: string, migrationName: string, migrationId: string): void {
  const clean = stripComments(sql).trim();
  if (!clean) {
    return;
  }
  for (const forbidden of FORBIDDEN_OPERATIONS) {
    if (forbidden.pattern.test(clean)) {
      throw new Error(
        `Refusing destructive migration '${migrationName}' (${migrationId}): migration contains forbidden operation: ${forbidden.name}`
      );
    }
  }

  const isAllowed = ALLOWED_ADDITIVE_PREFIXES.some((prefix) => prefix.test(clean));
  if (!isAllowed) {
    throw new Error(
      `Refusing destructive migration '${migrationName}' (${migrationId}): statement is not an approved additive operation: ${clean}`
    );
  }
}

export function migrateDatabase(
  rawDb: Database,
  migrations: readonly Migration[] = CORE_MIGRATIONS
): MigrationReport {
  ensureMigrationsTable(rawDb);
  const appliedRecords = getAppliedMigrations(rawDb);
  const appliedIds = new Set(appliedRecords.map((r) => r.id));

  const applied: string[] = [];
  const skipped: string[] = [];

  for (const migration of migrations) {
    if (migration.destructive) {
      throw new Error(
        `Refusing destructive migration '${migration.name}' (${migration.id}): migration is explicitly marked destructive`
      );
    }

    if (appliedIds.has(migration.id)) {
      skipped.push(migration.id);
      continue;
    }

    for (const stmt of migration.statements) {
      assertAdditiveStatement(stmt, migration.name, migration.id);
    }

    const runTx = rawDb.transaction(() => {
      for (const stmt of migration.statements) {
        const clean = stripComments(stmt).trim();
        if (!clean) {
          continue;
        }

        const alterMatch = clean.match(/^ALTER\s+TABLE\s+(\w+)\s+ADD\s+(?:COLUMN\s+)?(\w+)/i);
        if (alterMatch && alterMatch[1] && alterMatch[2]) {
          const tableName = alterMatch[1];
          const columnName = alterMatch[2];
          if (hasColumn(rawDb, tableName, columnName)) {
            continue;
          }
        }

        try {
          rawDb.exec(stmt);
        } catch (stmtErr: unknown) {
          const msg = stmtErr instanceof Error ? stmtErr.message : String(stmtErr);
          throw new Error(
            `Migration '${migration.name}' (${migration.id}) failed at statement "${clean}": ${msg}`
          );
        }
      }

      const insertStmt = rawDb.prepare(
        "INSERT INTO _migrations (id, name, applied_at) VALUES (?, ?, ?)"
      );
      insertStmt.run(migration.id, migration.name, new Date().toISOString());
    });

    try {
      runTx();
      applied.push(migration.id);
    } catch (txErr: unknown) {
      const msg = txErr instanceof Error ? txErr.message : String(txErr);
      throw new Error(`Migration '${migration.name}' (${migration.id}) failed: ${msg}`);
    }
  }

  return { applied, skipped };
}
