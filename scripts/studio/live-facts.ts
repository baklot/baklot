import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isRecord } from "../../packages/bridge/src/validation.ts";
import type { StateDatabase } from "../../packages/pipeline/src/hosted/production-state.ts";
import { studioDigest } from "../../packages/pipeline/src/hosted/studio/contract.ts";
import { STUDIO_GATE_RELEASE } from "../../packages/pipeline/src/hosted/studio/release-data.ts";
import { studioReleaseRefreshPath } from "../../packages/pipeline/src/hosted/studio/work-index.ts";

/**
 * Every read of live studio state that a CI step or the preflight prints a verdict on. A fact has one reader here: the deploy step and
 * the preflight call the same function. This module takes a store and a gcloud runner and constructs neither a store nor a credential.
 */

/** Runs `gcloud <args>` and returns its standard output. A failure rejects with gcloud's own message. */
export type GcloudRunner = (args: readonly string[]) => Promise<string>;

const exec = promisify(execFile);

export const runGcloud: GcloudRunner = async (args) => {
  try {
    return (await exec("gcloud", [...args], { maxBuffer: 16 * 1024 * 1024 })).stdout;
  } catch (error) {
    const detail = error instanceof Error && "stderr" in error ? String(error.stderr).trim() : "";
    throw new Error(`gcloud ${args.slice(0, 2).join(" ")} failed${detail === "" ? "" : `: ${detail}`}`);
  }
};

/** The release key the live sweep records its refresh cursor under: the digest of the release this checkout generates. */
export function studioReleaseKey(): string {
  return studioDigest(STUDIO_GATE_RELEASE);
}

/** One `studio work sweep:` line, and whether that sweep ran the release refresh or reported it unavailable. */
export interface StudioSweepReport {
  readonly line: string;
  readonly refresh: "unavailable" | "ran";
}

const SWEEP_LINE = /^studio work sweep: \d+ productions, \d+ steps, \d+ settled(?:, release refresh unavailable|, \d+ refreshed)$/;
const SAFE_LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

/**
 * The newest `studio work sweep:` line the named Cloud Run revision logged at or after `since`, or null when it logged none. `refresh` says
 * whether that sweep ran the release refresh or reported it unavailable (the app mounted its sweep with no refresh port).
 */
export async function latestSweepReport(input: {
  readonly project: string;
  readonly service: string;
  readonly revision: string;
  readonly since: string;
  readonly run?: GcloudRunner;
}): Promise<StudioSweepReport | null> {
  for (const [label, value] of [["project", input.project], ["service", input.service], ["revision", input.revision]] as const) {
    if (!SAFE_LABEL.test(value)) throw new Error(`latestSweepReport: invalid ${label}`);
  }
  if (!SAFE_TIME.test(input.since)) throw new Error("latestSweepReport: since must be a UTC timestamp");
  const filter = [
    'resource.type="cloud_run_revision"',
    `resource.labels.service_name="${input.service}"`,
    `resource.labels.revision_name="${input.revision}"`,
    'textPayload:"studio work sweep:"',
    `timestamp>="${input.since}"`,
  ].join(" AND ");
  const out = await (input.run ?? runGcloud)(["logging", "read", filter, `--project=${input.project}`, "--order=desc", "--limit=1", "--format=json"]);
  const entries: unknown = JSON.parse(out.trim() === "" ? "[]" : out);
  if (!Array.isArray(entries)) throw new Error("latestSweepReport: gcloud did not return a list");
  for (const entry of entries) {
    const text = isRecord(entry) ? entry["textPayload"] : undefined;
    if (typeof text !== "string") continue;
    const line = text.trim();
    if (SWEEP_LINE.test(line)) return { line, refresh: line.endsWith(", release refresh unavailable") ? "unavailable" : "ran" };
  }
  return null;
}

/** Where one release's refresh scan stands: not started, finished a quiet cycle, or still working through accounts and retries. */
export async function releaseRefreshCursor(db: StateDatabase, releaseKey: string): Promise<{
  readonly state: "absent" | "complete" | "partial";
  readonly cycle: number;
  readonly refreshed: number;
  readonly pending: number;
}> {
  const stored = await db.get<unknown>(studioReleaseRefreshPath(releaseKey));
  if (stored === null) return { state: "absent", cycle: 0, refreshed: 0, pending: 0 };
  if (!isRecord(stored)) throw new Error("releaseRefreshCursor: the stored cursor is not an object");
  // The first cursor format carried no counts; its scan restarts under the second, so it reads as not complete.
  if (stored["format"] === "studio-release-refresh-v1") return { state: "partial", cycle: 0, refreshed: 0, pending: 0 };
  const { format, releaseKey: storedKey, cycle, refreshed, pending, complete } = stored;
  if (format !== "studio-release-refresh-v2" || storedKey !== releaseKey || typeof complete !== "boolean"
    || typeof cycle !== "number" || !Number.isSafeInteger(cycle) || typeof refreshed !== "number" || !Number.isSafeInteger(refreshed)
    || typeof pending !== "number" || !Number.isSafeInteger(pending)) {
    throw new Error("releaseRefreshCursor: the stored cursor is not a release refresh cursor for this key");
  }
  return { state: complete ? "complete" : "partial", cycle, refreshed, pending };
}
