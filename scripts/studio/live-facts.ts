import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isRecord } from "../../packages/bridge/src/validation.ts";
import type { StateDatabase } from "../../packages/pipeline/src/hosted/production-state.ts";
import { studioDigest } from "../../packages/pipeline/src/hosted/studio/contract.ts";
import { STUDIO_GATE_RELEASE } from "../../packages/pipeline/src/hosted/studio/release-data.ts";
import { parseStudioReleaseDrained, parseStudioReleaseIncarnation, STUDIO_RELEASE_DRAINED_PATH, STUDIO_RELEASE_INCARNATION_PATH, studioReleaseIncarnationId } from "../../packages/pipeline/src/hosted/studio/hold-writer-cutover.ts";
import { studioReleaseRefreshPath } from "../../packages/pipeline/src/hosted/studio/work-index.ts";
import type { StudioCredentialStanding } from "../../packages/pipeline/src/hosted/studio/credential-standing.ts";
import type { ProviderProbeRecord } from "../../packages/pipeline/src/hosted/studio/probe-record.ts";
import type { OperationClass } from "../../packages/core/src/operation-classes.ts";
import type { OperationCap } from "../../packages/core/src/operation-class-settings.ts";
import type { StudioClassReadiness } from "../../packages/pipeline/src/hosted/studio/class-readiness.ts";
import type { Budget } from "../../packages/pipeline/src/hosted/budget-state.ts";
import type { StudioWorkFence } from "../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import type { StudioGateRelease } from "../../packages/core/src/studio/gate-release.ts";
import type { ControlMedium } from "../../packages/core/src/studio/common.ts";
import type { StudioCheckStanding } from "../../packages/pipeline/src/hosted/studio/control-standing.ts";
import type { StudioEvidenceNode } from "../../packages/pipeline/src/hosted/studio/dependency-graph.ts";

/**
 * Every read of live studio state that a CI step or the preflight prints a verdict on. A fact has one reader here: the deploy step and
 * the preflight call the same function. This module takes a store and a gcloud runner and constructs neither a store nor a credential.
 */

/** Runs `gcloud <args>` and returns its standard output. A failure rejects with gcloud's own message. */
export type GcloudRunner = (args: readonly string[], timeoutMs?: number) => Promise<string>;

const exec = promisify(execFile);

export const runGcloud: GcloudRunner = async (args, timeoutMs) => {
  try {
    return (await exec("gcloud", [...args], { maxBuffer: 16 * 1024 * 1024, ...(timeoutMs === undefined ? {} : { timeout: Math.max(1, Math.floor(timeoutMs)), killSignal: "SIGKILL" as const }) })).stdout;
  } catch (error) {
    const detail = error instanceof Error && "stderr" in error ? String(error.stderr).trim() : "";
    throw new Error(`gcloud ${args.slice(0, 2).join(" ")} failed${detail === "" ? "" : `: ${detail}`}`);
  }
};

/** The newest main-branch deploy run for exactly this commit, without triggering a workflow. */
export async function latestStudioDeploy(input: {
  readonly repository: string;
  readonly revision: string;
  readonly token: string;
  readonly fetch?: typeof fetch;
}): Promise<{ readonly id: number; readonly status: string; readonly conclusion: string | null } | null> {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(input.repository) || !/^[a-f0-9]{40}$/.test(input.revision) || input.token === "") {
    throw new Error("invalid deploy run query");
  }
  const url = new URL(`https://api.github.com/repos/${input.repository}/actions/workflows/studio-deploy.yml/runs`);
  url.search = new URLSearchParams({ branch: "main", head_sha: input.revision, per_page: "100" }).toString();
  const response = await (input.fetch ?? fetch)(url, { headers: { authorization: `Bearer ${input.token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" } });
  if (!response.ok) throw new Error(`GitHub deploy run query returned HTTP ${response.status}`);
  const body: unknown = await response.json();
  if (!isRecord(body) || !Array.isArray(body.workflow_runs)) throw new Error("invalid deploy run response");
  const latest: unknown = body.workflow_runs[0];
  if (latest === undefined) return null;
  if (!isRecord(latest) || latest.head_sha !== input.revision || latest.head_branch !== "main"
    || typeof latest.id !== "number" || !Number.isSafeInteger(latest.id) || typeof latest.status !== "string"
    || !(latest.conclusion === null || typeof latest.conclusion === "string")) throw new Error("invalid deploy run record");
  return { id: latest.id, status: latest.status, conclusion: latest.conclusion };
}

/** Read a deployed resource without invoking it or changing its configuration. */
export async function describeStudioResource(input: {
  readonly kind: "service" | "job" | "scheduler";
  readonly name: string;
  readonly project: string;
  readonly region: string;
  readonly run?: GcloudRunner;
}): Promise<Record<string, unknown>> {
  for (const value of [input.name, input.project, input.region]) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(value)) throw new Error("invalid studio resource identifier");
  }
  const command = input.kind === "scheduler"
    ? ["scheduler", "jobs", "describe", input.name, `--location=${input.region}`]
    : ["run", input.kind === "service" ? "services" : "jobs", "describe", input.name, `--region=${input.region}`];
  const raw: unknown = JSON.parse(await (input.run ?? runGcloud)([...command, `--project=${input.project}`, "--format=json"]));
  if (!isRecord(raw)) throw new Error(`invalid ${input.kind} description`);
  return raw;
}

/** The one ready revision receiving all traffic, or null if the service is not fully converged. */
export function readyStudioRevision(service: Record<string, unknown>): string | null {
  const status = isRecord(service.status) ? service.status : null;
  if (status === null || typeof status.latestReadyRevisionName !== "string"
    || status.latestReadyRevisionName === "" || status.latestCreatedRevisionName !== status.latestReadyRevisionName
    || !Array.isArray(status.traffic) || !Array.isArray(status.conditions)) return null;
  const ready = status.conditions.some((condition) => isRecord(condition) && condition.type === "Ready" && condition.status === "True");
  const traffic = status.traffic.filter(isRecord);
  if (!ready || traffic.length !== status.traffic.length) return null;
  let total = 0;
  for (const item of traffic) {
    const percent = item.percent ?? 0;
    if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0) return null;
    if (percent > 0 && item.revisionName !== status.latestReadyRevisionName) return null;
    total += percent;
  }
  return total === 100 ? status.latestReadyRevisionName : null;
}

/** Read the first container, as the deployed-image verifier does, from a Cloud Run v1 description. */
export function studioResourceContainer(resource: Record<string, unknown>, kind: "service" | "job"): Record<string, unknown> | null {
  let current: unknown = resource;
  for (const name of kind === "service" ? ["spec", "template", "spec", "containers"] : ["spec", "template", "spec", "template", "spec", "containers"]) {
    if (!isRecord(current)) return null;
    current = current[name];
  }
  if (!Array.isArray(current) || !isRecord(current[0])) return null;
  return current[0];
}

/** A recent successful Scheduler attempt to the exact sweep audience. This observes an attempt, not the app's sweep report. */
export function studioSchedulerReady(job: Record<string, unknown>, origin: string, now: number): boolean {
  const target = isRecord(job.httpTarget) ? job.httpTarget : null;
  const oidc = target !== null && isRecord(target.oidcToken) ? target.oidcToken : null;
  const status = isRecord(job.status) ? job.status : null;
  const attempt = typeof job.lastAttemptTime === "string" ? Date.parse(job.lastAttemptTime) : NaN;
  const url = `${origin}/__work/sweep`;
  return job.state === "ENABLED" && target?.uri === url && oidc?.audience === url
    && Number.isFinite(attempt) && attempt <= now && now - attempt <= 180_000
    && (job.status === undefined || (status !== null && (status.code === undefined || status.code === 0)));
}

/** Account and key metadata only: never unseal credentials or contact a provider. */
export async function studioAccountFacts(db: StateDatabase, email: string): Promise<{
  readonly accountId: string;
  readonly executor: "studio" | "assistant";
  readonly assistantConnected: boolean;
  readonly keys: readonly { readonly standing: StudioCredentialStanding; readonly savedAt: string | null; readonly probe: ProviderProbeRecord | null }[];
} | null> {
  const [{ accountPath, normalizeEmail, readIdentity }, { readAgentExecutor }, { studioCredentialStanding }, { readProviderProbe }, { providerKeySavedPath }] = await Promise.all([
    import("../../apps/studio/server/identity.ts"),
    import("../../packages/pipeline/src/hosted/studio/agent-executor.ts"),
    import("../../packages/pipeline/src/hosted/studio/credential-standing.ts"),
    import("../../packages/pipeline/src/hosted/studio/probe-record.ts"),
    import("../../apps/studio/server/vault.ts"),
  ]);
  const accountId = await readIdentity(db, email);
  if (accountId === null) return null;
  const account = await db.get<unknown>(accountPath(accountId));
  if (!isRecord(account) || account.format !== "studio-account-v1" || typeof account.email !== "string" || normalizeEmail(account.email) !== normalizeEmail(email)) return null;
  const executor = (await readAgentExecutor(db, accountId)).choice;
  let assistantConnected = false;
  if (executor === "assistant") {
    const index = await db.get<unknown>(`studioAccountAgentGrants/${accountId}`);
    if (index !== null) {
      if (!isRecord(index) || index.format !== "studio-agent-grant-index-v1" || !Array.isArray(index.grantIds)
        || index.grantIds.some((id) => typeof id !== "string" || !/^[A-Za-z0-9_-]+$/.test(id))) throw new Error("invalid agent grant index");
      const grants = await Promise.all(index.grantIds.map((id) => db.get<unknown>(`studioAgentGrants/${id}`)));
      assistantConnected = grants.some((grant) => isRecord(grant) && grant.format === "studio-agent-grant-v1"
        && grant.accountId === accountId && grant.revokedAt === null && grant.scope === "studio:work");
    }
  }
  const keys = await Promise.all(["openai", "gemini"].map(async (provider) => {
    const [standing, probe, saved] = await Promise.all([
      studioCredentialStanding(db, accountId, provider), readProviderProbe(db, accountId, provider), db.get<unknown>(providerKeySavedPath(accountId, provider)),
    ]);
    const savedAt = isRecord(saved) && saved.format === "studio-key-saved-v1" && saved.provider === provider
      && saved.revision === standing.revision && typeof saved.savedAt === "string" ? saved.savedAt : null;
    return { standing, savedAt, probe: probe?.credentialRevision === standing.revision ? probe : null };
  }));
  return { accountId, executor, assistantConnected, keys };
}

/** The same cap and readiness the studio uses, without a quote, reservation or provider request. */
export async function studioClassFacts(
  db: StateDatabase,
  accountId: string,
  operationClass: OperationClass,
  options: { readonly commercial: boolean; readonly now: number },
): Promise<{
  readonly cap: OperationCap;
  readonly result: StudioClassReadiness | { readonly kind: "held"; readonly reason: string };
}> {
  const [{ capIn }, { studioClassReadiness }, { studioClassHold }] = await Promise.all([
    import("../../packages/pipeline/src/hosted/studio/admission.ts"),
    import("../../packages/pipeline/src/hosted/studio/class-readiness.ts"),
    import("../../packages/pipeline/src/hosted/studio/class-holds.ts"),
  ]);
  const cap = await capIn(db, accountId, operationClass);
  const hold = studioClassHold(operationClass);
  if (hold !== null) return { cap, result: { kind: "held", reason: hold.reason } };
  return { cap, result: await studioClassReadiness(db, accountId, operationClass, { commercial: options.commercial, pin: null, draft: "any", now: options.now }) };
}

/** A held class is informative; a missing prerequisite fails only inside the final run's checked scope. */
export function studioClassVerdict(
  operationClass: OperationClass,
  result: StudioClassReadiness | { readonly kind: "held"; readonly reason: string },
  namedProductionRoutes: ReadonlySet<OperationClass> | null,
): { readonly level: "PASS" | "INFO" | "FAIL"; readonly detail: string } {
  if (result.kind === "held") return { level: "INFO", detail: `held: ${result.reason}` };
  if (result.kind === "ready") return { level: "PASS", detail: "ready" };
  const required = operationClass === "agent-authoring" || operationClass === "model-review" || namedProductionRoutes?.has(operationClass) === true;
  return required
    ? { level: "FAIL", detail: `not ready in checked scope: ${result.kind}` }
    : { level: "INFO", detail: `not ready, outside the checked scope: ${result.kind}` };
}

/** Read a production's budget, fence and stuck work without requesting any restart. */
export async function studioProductionFacts(db: StateDatabase, address: { readonly accountId: string; readonly productionId: string }, now: number): Promise<{
  readonly budget: Budget | null;
  readonly fence: StudioWorkFence;
  readonly staleEditorial: readonly string[];
  readonly refusedDelivery: readonly string[];
  readonly failedAgentLaunch: boolean;
}> {
  const [{ hostedProductionPath }, { productionBudgetPath }, { readStudioWorkFence }, renders, { validateStudioEditorialRenderIndex }, { readLatestStudioDeliveryWork }, { readAgentWorkIndex }] = await Promise.all([
    import("../../packages/pipeline/src/hosted/production-state.ts"),
    import("../../packages/pipeline/src/hosted/budget-state.ts"),
    import("../../packages/pipeline/src/hosted/studio/resume-hold.ts"),
    import("../../packages/pipeline/src/hosted/studio/editorial/renders.ts"),
    import("../../packages/core/src/studio/editorial-render.ts"),
    import("../../packages/pipeline/src/hosted/studio/delivery/work.ts"),
    import("../../packages/pipeline/src/hosted/studio/agent-records.ts"),
  ]);
  if (await db.get(hostedProductionPath(address.accountId, address.productionId)) === null) throw new Error("production not found");
  const [budget, fence, rawIndex, masters, handoff, agent] = await Promise.all([
    db.get<Budget>(productionBudgetPath(address.accountId, address.productionId)),
    readStudioWorkFence(db, address),
    db.get<unknown>(renders.editorialRenderIndexPath(address)),
    readLatestStudioDeliveryWork(db, address, "masters"),
    readLatestStudioDeliveryWork(db, address, "package"),
    readAgentWorkIndex(db, address),
  ]);
  if (budget !== null && (!isRecord(budget) || !["limitMicros", "reservedMicros", "spentMicros"].every((key) =>
    typeof budget[key as keyof Budget] === "number" && Number.isSafeInteger(budget[key as keyof Budget]) && (budget[key as keyof Budget] as number) >= 0)
    || typeof budget.breached !== "boolean")) throw new Error("invalid production budget");
  let open: readonly string[] = [];
  if (rawIndex !== null) {
    const checked = validateStudioEditorialRenderIndex(rawIndex);
    if (!checked.valid) throw new Error("invalid editorial render index");
    open = checked.value.open;
  }
  const records = await Promise.all(open.map((id) => renders.readEditorialRender(db, address, id)));
  if (records.some((record) => record === null)) throw new Error("editorial render index names a missing record");
  const staleEditorial = records.filter((record) => record !== null && record.state === "queued" && now - Date.parse(record.updatedAt) > renders.RESTART_AFTER_MS).map((record) => record!.renderId);
  const refusedDelivery = [masters, handoff].filter((work) => work !== null && work.state === "queued" && work.launchAccepted === false).map((work) => work!.workId);
  return { budget, fence, staleEditorial, refusedDelivery, failedAgentLaunch: agent.launch?.state === "failed" };
}

/** Evaluate each required policy instrument against the shipped controls and stored confirmations. */
export async function studioCheckFacts(db: StateDatabase, medium: "picture" | "audio", release: StudioGateRelease = STUDIO_GATE_RELEASE()): Promise<readonly {
  readonly productionMedium: "picture" | "audio";
  readonly instrument: string;
  readonly controlMedium: ControlMedium;
  readonly package: boolean;
  readonly standing: StudioCheckStanding;
}[]> {
  const [{ studioProducePolicyGates }, { STUDIO_DEPENDENCY_GRAPH }, { loadStudioCheckCalls, studioCheckStanding }] = await Promise.all([
    import("../../packages/pipeline/src/hosted/studio/production-policy.ts"),
    import("../../packages/pipeline/src/hosted/studio/dependency-graph.ts"),
    import("../../packages/pipeline/src/hosted/studio/control-standing.ts"),
  ]);
  const gates = studioProducePolicyGates({ medium, release, confirmed: {} });
  const confirmed = await loadStudioCheckCalls(db, release);
  const allowed: readonly ControlMedium[] = medium === "picture" ? ["cel_animation", "photoreal", "image", "audio"] : ["audio"];
  const facts: { productionMedium: "picture" | "audio"; instrument: string; controlMedium: ControlMedium; package: boolean; standing: StudioCheckStanding }[] = [];
  for (const node of STUDIO_DEPENDENCY_GRAPH().evidence as readonly StudioEvidenceNode[]) {
    const isPackage = node.instrument === "package-inspection" && node.gate === "package" && node.unitKind === "deliver";
    const applicable = gates.some((gate) => gate.station === node.station && gate.unitKind === node.unitKind && gate.gate === node.gate);
    if (node.decides !== "required" || (!isPackage && !applicable) || (node.requiredForMedium !== undefined && !node.requiredForMedium.includes(medium))) continue;
    for (const controlMedium of node.media) {
      if (isPackage ? controlMedium !== "document" : !allowed.includes(controlMedium)) continue;
      facts.push({ productionMedium: medium, instrument: node.instrument, controlMedium, package: isPackage,
        standing: studioCheckStanding({ node, medium: controlMedium, release, confirmed, judgeModel: null }) });
    }
  }
  if (!facts.some((fact) => fact.package)) throw new Error("the package check is absent from the dependency graph");
  return facts;
}

/** The release key the live sweep records its refresh cursor under: the digest of the release this checkout generates. */
export function studioReleaseKey(): string {
  return studioDigest(STUDIO_GATE_RELEASE());
}

/** What the sweep's `scan` token says its release scan did (work-index.ts `scanOf`). */
export type StudioSweepScan = "complete" | "partial" | "skipped" | "unavailable" | "superseded";

/** One `studio work sweep:` line, whether that sweep ran the release refresh or reported it unavailable, and for which release key with what scan outcome. */
export interface StudioSweepReport {
  readonly line: string;
  readonly refresh: "unavailable" | "ran";
  /** The release key the sweep refreshed under, as `sha256:<hex>`. Null when the refresh was unavailable. */
  readonly releaseKey: string | null;
  readonly scan: StudioSweepScan | null;
  /** Set when the line is a progress line: the sweep wrote its cursor, through the fenced store, for this incarnation, and was still measuring. Its end-of-sweep line had not been logged. */
  readonly progress: { readonly incarnation: string } | null;
}

const SWEEP_LINE = /^studio work sweep: \d+ productions, \d+ steps, \d+ settled(?:, \d+ review notices ended unsent)?(?:, release refresh unavailable|, \d+ refreshed(?:, \d+ waiting for owner)?, release ([a-f0-9]{64}), scan (complete|partial|skipped|unavailable|superseded))$/;
const PROGRESS_LINE = /^studio work sweep progress: release ([a-f0-9]{64}), incarnation ([1-9][0-9]{0,19}-[1-9][0-9]{0,3}|local)$/;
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
  /** The time left to read the log, in milliseconds: a read that outlasts it is killed. */
  readonly timeoutMs?: number;
}): Promise<StudioSweepReport | null> {
  for (const [label, value] of [["project", input.project], ["service", input.service], ["revision", input.revision]] as const) {
    if (!SAFE_LABEL.test(value)) throw new Error(`latestSweepReport: invalid ${label}`);
  }
  if (!SAFE_TIME.test(input.since)) throw new Error("latestSweepReport: since must be a UTC timestamp");
  const filter = [
    'resource.type="cloud_run_revision"',
    `resource.labels.service_name="${input.service}"`,
    `resource.labels.revision_name="${input.revision}"`,
    '(textPayload:"studio work sweep:" OR textPayload:"studio work sweep progress:")',
    `timestamp>="${input.since}"`,
  ].join(" AND ");
  const out = await (input.run ?? runGcloud)(["logging", "read", filter, `--project=${input.project}`, "--order=desc", "--limit=1", "--format=json"], input.timeoutMs);
  const entries: unknown = JSON.parse(out.trim() === "" ? "[]" : out);
  if (!Array.isArray(entries)) throw new Error("latestSweepReport: gcloud did not return a list");
  for (const entry of entries) {
    const text = isRecord(entry) ? entry["textPayload"] : undefined;
    if (typeof text !== "string") continue;
    const line = text.trim();
    const match = SWEEP_LINE.exec(line);
    if (match !== null) return { line, refresh: match[1] === undefined ? "unavailable" : "ran", releaseKey: match[1] === undefined ? null : `sha256:${match[1]}`, scan: match[1] === undefined ? null : match[2] as StudioSweepScan, progress: null };
    const progress = PROGRESS_LINE.exec(line);
    if (progress !== null) return { line, refresh: "ran", releaseKey: `sha256:${progress[1]}`, scan: "partial", progress: { incarnation: progress[2]! } };
  }
  return null;
}

/**
 * Where one release's refresh scan stands: not started, finished a quiet cycle, or still working through accounts and retries. `incarnation` is the one that wrote the cursor.
 * `owed` is the number of checks the scan left owed (the cursor's `owed` count, work-index.ts); a cursor that carries no `owed` field reads as 0, and one that carries a value
 * that is not a whole number is refused.
 */
export async function releaseRefreshCursor(db: StateDatabase, releaseKey: string): Promise<{
  readonly state: "absent" | "complete" | "partial";
  readonly cycle: number;
  readonly refreshed: number;
  readonly pending: number;
  readonly waiting: number;
  readonly owed: number;
  readonly incarnation: string | null;
}> {
  const stored = await db.get<unknown>(studioReleaseRefreshPath(releaseKey));
  if (stored === null) return { state: "absent", cycle: 0, refreshed: 0, pending: 0, waiting: 0, owed: 0, incarnation: null };
  if (!isRecord(stored)) throw new Error("releaseRefreshCursor: the stored cursor is not an object");
  // The first cursor format carried no counts; its scan restarts under the second, so it reads as not complete.
  if (stored["format"] === "studio-release-refresh-v1") return { state: "partial", cycle: 0, refreshed: 0, pending: 0, waiting: 0, owed: 0, incarnation: null };
  const { format, releaseKey: storedKey, cycle, refreshed, pending, waiting, complete, incarnation } = stored;
  if (format !== "studio-release-refresh-v2" || storedKey !== releaseKey || typeof complete !== "boolean"
    || typeof cycle !== "number" || !Number.isSafeInteger(cycle) || typeof refreshed !== "number" || !Number.isSafeInteger(refreshed)
    || typeof pending !== "number" || !Number.isSafeInteger(pending)
    || typeof waiting !== "number" || !Number.isSafeInteger(waiting) || typeof incarnation !== "string") {
    throw new Error("releaseRefreshCursor: the stored cursor is not a release refresh cursor for this key");
  }
  const owed = stored["owed"] === undefined ? 0 : stored["owed"];
  if (typeof owed !== "number" || !Number.isSafeInteger(owed)) throw new Error("releaseRefreshCursor: the stored cursor is not a release refresh cursor for this key");
  return { state: complete ? "complete" : "partial", cycle, refreshed, pending, waiting, owed, incarnation };
}

/** The release incarnation the deploy's revoke step recorded: the release key it started under and its id. Null when none is recorded or it does not parse. */
export async function releaseIncarnation(db: StateDatabase): Promise<{ readonly releaseKey: string; readonly id: string } | null> {
  const parsed = parseStudioReleaseIncarnation(await db.get<unknown>(STUDIO_RELEASE_INCARNATION_PATH));
  return parsed === null ? null : { releaseKey: parsed.releaseKey, id: studioReleaseIncarnationId(parsed) };
}

/** The release the deploy's drain step recorded as drained (STUDIO_RELEASE_DRAINED_PATH): the incarnation it names. Null when none is recorded or it does not parse. */
export async function releaseDrained(db: StateDatabase): Promise<{ readonly incarnation: string } | null> {
  const parsed = parseStudioReleaseDrained(await db.get<unknown>(STUDIO_RELEASE_DRAINED_PATH));
  return parsed === null ? null : { incarnation: parsed.incarnation };
}
