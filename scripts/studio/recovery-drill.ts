import { createRequire } from "node:module";
import { readStudioAccountsPage } from "../../apps/studio/server/main.ts";
import { CloudGcsStorageDriver, type GcsStorageDriver } from "../../packages/core/src/gcs-driver.ts";
import type { StudioGateRelease } from "../../packages/core/src/studio/gate-release.ts";
import { FirestoreStateDatabase } from "../../packages/pipeline/src/hosted/firestore-state.ts";
import type { StateDatabase } from "../../packages/pipeline/src/hosted/production-state.ts";
import { readOnlyStudioDatabase, runStudioRecoveryDrill, type StudioRecoveryDrillInput, type StudioRecoveryDrillResult } from "../../packages/pipeline/src/hosted/studio/delivery/drill.ts";
import { studioStoredBytesOf } from "../../packages/pipeline/src/hosted/studio/delivery/stored-bytes.ts";
import { STUDIO_GATE_RELEASE } from "../../packages/pipeline/src/hosted/studio/release-data.ts";

/**
 * The recovery drill: it reads a database restored from a backup (or cloned at a point in time) and the live media bucket, rebuilds every
 * production's audit export, and says whether the copy is usable. It writes nothing. The only database it will open is a scratch one the
 * drill workflow made, `drill-r<run>-a<attempt>`, and a name outside that pattern is refused before anything is opened.
 */
export const DRILL_DATABASE = /^drill-r[0-9]+-a[0-9]+$/;
const PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const BUCKET = /^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/;
const FLAGS = ["--project", "--database", "--media-bucket", "--time-zone"] as const;

export interface DrillArguments {
  readonly project: string;
  readonly database: string;
  readonly bucket: string;
  readonly timeZone: string;
}

export function parseDrillArguments(args: readonly string[]): DrillArguments {
  const values = new Map<string, string>();
  for (let at = 0; at < args.length; at += 2) {
    const flag = args[at], value = args[at + 1];
    if (flag === undefined || !(FLAGS as readonly string[]).includes(flag) || value === undefined || value === "" || value.startsWith("--") || values.has(flag)) {
      throw new Error("expected --project, --database and --media-bucket, and optionally --time-zone, each once");
    }
    values.set(flag, value);
  }
  const project = values.get("--project"), database = values.get("--database"), bucket = values.get("--media-bucket"), timeZone = values.get("--time-zone") ?? "UTC";
  if (database === undefined || !DRILL_DATABASE.test(database) || database.length > 63) throw new Error("the recovery drill opens only a scratch database named drill-r<run>-a<attempt>");
  if (project === undefined || !PROJECT_ID.test(project)) throw new Error("a valid --project is required");
  if (bucket === undefined || !BUCKET.test(bucket)) throw new Error("a valid --media-bucket is required");
  try { new Intl.DateTimeFormat("en-GB", { timeZone }); } catch { throw new Error("a valid --time-zone is required"); }
  return { project, database, bucket, timeZone };
}

export interface DrillStores {
  readonly db: StateDatabase;
  readonly accounts: StudioRecoveryDrillInput["accounts"];
  readonly driver: GcsStorageDriver;
  close(): Promise<void>;
}
export interface DrillCommandDeps {
  readonly open: (project: string, database: string) => DrillStores;
  readonly run?: (input: StudioRecoveryDrillInput) => Promise<StudioRecoveryDrillResult>;
  readonly release?: StudioGateRelease;
  readonly print?: (line: string) => void;
  readonly fail?: (line: string) => void;
}

/** The command: the answer is its exit code, 0 only when `STUDIO DRILL OK` was printed. */
export async function runRecoveryDrillCommand(args: readonly string[], deps: DrillCommandDeps): Promise<number> {
  const print = deps.print ?? ((line: string) => console.log(line));
  const fail = deps.fail ?? ((line: string) => console.error(line));
  let parsed: DrillArguments;
  try { parsed = parseDrillArguments(args); }
  catch (error) { fail(`recovery drill refused: ${error instanceof Error ? error.message : "invalid arguments"}`); return 1; }
  const stores = deps.open(parsed.project, parsed.database);
  try {
    const result = await (deps.run ?? runStudioRecoveryDrill)({
      db: readOnlyStudioDatabase(stores.db), bytes: studioStoredBytesOf(stores.driver, parsed.bucket), accounts: stores.accounts,
      release: deps.release ?? STUDIO_GATE_RELEASE(), timeZone: parsed.timeZone, print,
    });
    if (!result.ok) {
      print(`STUDIO DRILL FAILED: ${result.failed} of ${result.productions} productions did not verify`);
      return 1;
    }
    print(`STUDIO DRILL SUMMARY: ${result.productions} productions, ${result.records} records, ${result.files} files, ${result.bytes} bytes`);
    print("STUDIO DRILL OK");
    return 0;
  } catch (error) {
    fail(`recovery drill failed: ${error instanceof Error ? error.message : "unknown error"}`);
    return 1;
  } finally {
    try { await stores.close(); } catch { /* the process is ending; a failed close changes no answer */ }
  }
}

/** The real stores: Firestore through the studio app's own client (one copy, as the deployed entry uses it) and the bucket through the default credentials. */
export function openDrillStores(project: string, database: string): DrillStores {
  const requireStudio = createRequire(new URL("../../apps/studio/package.json", import.meta.url));
  const { Firestore } = requireStudio("@google-cloud/firestore") as {
    Firestore: new (options: { projectId: string; databaseId: string }) => ConstructorParameters<typeof FirestoreStateDatabase>[0] & Parameters<typeof readStudioAccountsPage>[0] & { terminate(): Promise<void> };
  };
  const firestore = new Firestore({ projectId: project, databaseId: database });
  return {
    db: new FirestoreStateDatabase(firestore),
    accounts: (after, limit) => readStudioAccountsPage(firestore, after, limit),
    driver: new CloudGcsStorageDriver(),
    close: () => firestore.terminate(),
  };
}

if (import.meta.main) {
  runRecoveryDrillCommand(process.argv.slice(2), { open: openDrillStores }).then((code) => { process.exitCode = code; }, (error: unknown) => {
    console.error(error instanceof Error ? `recovery drill failed: ${error.message}` : "recovery drill failed");
    process.exitCode = 1;
  });
}
