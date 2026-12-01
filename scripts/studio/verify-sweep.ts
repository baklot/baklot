import { createRequire } from "node:module";
import { FirestoreStateDatabase } from "../../packages/pipeline/src/hosted/firestore-state.ts";
import type { StateDatabase } from "../../packages/pipeline/src/hosted/production-state.ts";
import { latestSweepReport, releaseDrained, releaseIncarnation, releaseRefreshCursor, runGcloud, type GcloudRunner, type StudioSweepReport } from "./live-facts.ts";

/**
 * Proves, after a rollout, that the Cloud Scheduler reached the new revision and that the revision's sweep runs the release refresh.
 * The deploy runs it after `gcloud scheduler jobs run studio-work-sweep`. It prints one PASS or FAIL line and exits 1 on FAIL.
 */

export interface VerifySweepInput {
  readonly project: string;
  readonly service: string;
  readonly revision: string;
  readonly since: string;
  readonly releaseKey: string;
  readonly waitSeconds: number;
}

export interface VerifySweepDeps {
  readonly run?: GcloudRunner;
  /** Opens the store only once a sweep line has been found, so a run that finds none opens nothing. */
  readonly open: () => Promise<{ readonly db: StateDatabase; close(): Promise<void> }>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

const POLL_SECONDS = 5;

export async function verifySweep(input: VerifySweepInput, deps: VerifySweepDeps): Promise<{ readonly lines: readonly string[]; readonly ok: boolean }> {
  const sleep = deps.sleep ?? ((ms: number) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, ms);
    return promise;
  });
  const now = deps.now ?? Date.now;
  const deadline = now() + input.waitSeconds * 1000;
  let report: StudioSweepReport | null = null;
  let lastError: string | null = null;
  // Each read gets what is left of the budget, and none starts once it is spent: a read outlasting the deadline is killed at it, and a report that
  // arrives after it is discarded, so the step ends at its budget and not after it. A sweep that was cut before it moved the cursor, or could not
  // read its cursor, proves nothing about this revision: a later sweep may, so it is read again until the budget is spent. A sweep that reports
  // `superseded` is final: a deploy that started after this one made this revision stop refreshing, and another read will not change that.
  for (; ;) {
    const left = deadline - now();
    if (left <= 0) break;
    let read: StudioSweepReport | null = null;
    try {
      read = await latestSweepReport({ project: input.project, service: input.service, revision: input.revision, since: input.since, timeoutMs: left, ...(deps.run === undefined ? {} : { run: deps.run }) });
      lastError = null;
    } catch (error) {
      lastError = error instanceof Error ? error.message : "the sweep report could not be read";
    }
    if (now() > deadline) { report = null; break; }
    if (read !== null) report = read;
    if (report !== null && report.scan !== "skipped" && report.scan !== "unavailable") break;
    const wait = deadline - now();
    if (wait <= 0) break;
    await sleep(Math.min(POLL_SECONDS * 1000, wait));
  }
  if (report === null) {
    return { ok: false, lines: [`FAIL sweep: no "studio work sweep:" line from revision ${input.revision} within ${input.waitSeconds} s${lastError === null ? "" : ` (${lastError})`}`] };
  }
  if (report.refresh === "unavailable") {
    return { ok: false, lines: [`FAIL sweep: revision ${input.revision} reported release refresh unavailable: its sweep has no refresh port, no accounts reader, or the store names no release incarnation for this release`] };
  }
  if (report.scan === "superseded") {
    return { ok: false, lines: [`FAIL sweep: revision ${input.revision}'s sweep reported scan superseded: the deploy generation does not name this revision's rollout, so its release refresh wrote nothing (a deploy started after this one, or the rollout id this revision serves is not the run and attempt the generation names)`] };
  }
  if (report.releaseKey !== input.releaseKey) {
    return { ok: false, lines: [`FAIL sweep: revision ${input.revision} refreshed under release ${report.releaseKey ?? "none"}, not the release ${input.releaseKey} this checkout generates`] };
  }
  if (report.scan === "skipped" || report.scan === "unavailable") {
    return { ok: false, lines: [`FAIL sweep: revision ${input.revision}'s latest sweep ${report.scan === "skipped" ? "ran out of time before it read an account page" : "could not read the release cursor or the accounts"}, so its release refresh did not advance`] };
  }
  // The store reads sit inside the same deadline as the log polling. A rejected open, read or close (a transient Firestore error) is tried again after the poll interval, and a read that
  // hangs is cut at what is left of the deadline, so one bad read never fails the deploy and nothing outlasts the budget. A persistent failure ends at the deadline with the keyed line.
  const progress = report.progress;
  const verdict = async (): Promise<{ readonly lines: readonly string[]; readonly ok: boolean }> => {
    const store = await deps.open();
    try {
      // The incarnation first: "live" means live under the release this checkout generates, and the cursor is read against the incarnation the deploy recorded.
      const incarnation = await releaseIncarnation(store.db);
      if (incarnation === null) {
        return { ok: false, lines: [`FAIL sweep: revision ${input.revision} ran a sweep, but the store records no release incarnation (the deploy's revoke step writes it)`] };
      }
      if (incarnation.releaseKey !== input.releaseKey) {
        return { ok: false, lines: [`FAIL sweep: the store's release incarnation ${incarnation.id} names ${incarnation.releaseKey}, not the release ${input.releaseKey} this checkout generates`] };
      }
      const drained = await releaseDrained(store.db);
      if (drained === null || drained.incarnation !== incarnation.id) {
        return { ok: false, lines: [`FAIL sweep: the deploy's drain step has not recorded incarnation ${incarnation.id} as drained`] };
      }
      if (progress !== null && progress.incarnation !== incarnation.id) {
        return { ok: false, lines: [`FAIL sweep: revision ${input.revision}'s progress line names incarnation ${progress.incarnation}, not the recorded ${incarnation.id}`] };
      }
      const cursor = await releaseRefreshCursor(store.db, input.releaseKey);
      if (cursor.state === "absent") {
        return { ok: false, lines: [`FAIL sweep: revision ${input.revision} ran a sweep but wrote no release refresh cursor for ${input.releaseKey}`] };
      }
      if (cursor.incarnation !== incarnation.id) {
        return { ok: false, lines: [`FAIL sweep: the release refresh cursor for ${input.releaseKey} belongs to incarnation ${cursor.incarnation ?? "none"}, not the recorded ${incarnation.id}`] };
      }
      return { ok: true, lines: [`PASS sweep: revision ${input.revision} ran release refresh (incarnation ${incarnation.id}, drained, cursor ${cursor.state}, refreshed ${cursor.refreshed}, left owed ${cursor.owed}, pending ${cursor.pending}, waiting for owner ${cursor.waiting}${progress === null ? "" : "; its sweep is still measuring"})`] };
    } finally { await store.close().catch(() => undefined); }
  };
  let storeError = "the store could not be read";
  for (; ;) {
    const left = deadline - now();
    if (left <= 0) break;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([verdict(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`the store read took longer than the ${input.waitSeconds} s deadline allows`)), left); })]);
    } catch (error) {
      storeError = error instanceof Error ? error.message : storeError;
    } finally { if (timer !== undefined) clearTimeout(timer); }
    const wait = deadline - now();
    if (wait <= 0) break;
    await sleep(Math.min(POLL_SECONDS * 1000, wait));
  }
  return { ok: false, lines: [`FAIL sweep: revision ${input.revision} ran a sweep for release ${input.releaseKey}, but the store's incarnation and cursor could not be read within ${input.waitSeconds} s (${storeError})`] };
}

function parseArguments(args: readonly string[]): VerifySweepInput & { readonly database: string } {
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i], value = args[i + 1];
    if (flag === undefined || !["--project", "--service", "--revision", "--database", "--since", "--release-key", "--wait-seconds"].includes(flag)
      || value === undefined || value.startsWith("--") || values.has(flag)) throw new Error("expected --project, --service, --revision, --database, --since, --release-key and --wait-seconds, each once");
    values.set(flag, value);
  }
  const get = (flag: string): string => {
    const value = values.get(flag);
    if (value === undefined) throw new Error(`${flag} is required`);
    return value;
  };
  const project = get("--project"), database = get("--database"), releaseKey = get("--release-key"), waitSeconds = Number(get("--wait-seconds"));
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project)) throw new Error("--project is not a project id");
  if (!/^(?:\(default\)|[a-z][a-z0-9-]{2,61}[a-z0-9])$/.test(database)) throw new Error("--database is not a database id");
  if (!/^sha256:[a-f0-9]{64}$/.test(releaseKey)) throw new Error("--release-key must be sha256: and 64 hex");
  if (!Number.isSafeInteger(waitSeconds) || waitSeconds < 1 || waitSeconds > 1800) throw new Error("--wait-seconds must be a whole number from 1 to 1800");
  return { project, service: get("--service"), revision: get("--revision"), since: get("--since"), releaseKey, waitSeconds, database };
}

async function main(): Promise<void> {
  const input = parseArguments(process.argv.slice(2));
  const result = await verifySweep(input, {
    run: runGcloud,
    open: async () => {
      const requirePipeline = createRequire(new URL("../../packages/pipeline/package.json", import.meta.url));
      const { Firestore } = requirePipeline("@google-cloud/firestore") as { Firestore: new (options: { projectId: string; databaseId: string }) => ConstructorParameters<typeof FirestoreStateDatabase>[0] & { terminate(): Promise<void> } };
      const firestore = new Firestore({ projectId: input.project, databaseId: input.database });
      return { db: new FirestoreStateDatabase(firestore), close: () => firestore.terminate() };
    },
  });
  for (const line of result.lines) console.log(line);
  if (!result.ok) process.exitCode = 1;
}

if (import.meta.main) main().catch((error: unknown) => { console.error(`FAIL sweep: ${error instanceof Error ? error.message : "verification failed"}`); process.exitCode = 1; });
