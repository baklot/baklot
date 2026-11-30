import { GoogleAuth } from "google-auth-library";

const JOB = /^projects\/(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|[0-9]+)\/locations\/[a-z0-9]+(?:-[a-z0-9]+)*\/jobs\/[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const EXECUTION = /^projects\/(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|[0-9]+)\/locations\/[a-z0-9]+(?:-[a-z0-9]+)*\/jobs\/[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?\/executions\/[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const CLOUD_RUN_ORIGIN = "https://run.googleapis.com";
/** An accepted launch answers with one Operation; the reply is small and nothing past this is read. */
const OPERATION_MAX_BYTES = 64 * 1024;
/** A listing page is bounded by its page size; this is a ceiling on what one answer may carry. */
const LISTING_MAX_BYTES = 8 * 1024 * 1024;
const LISTING_PAGE_SIZE = 100;
/** Cloud Run keeps at most this many executions of one job, so a complete listing needs no more pages. */
const LISTING_MAX_PAGES = 10;

export interface StudioCloudRunSendPermit {
  /** Absolute sender cutoff after accounting for the configured clock skew. */
  readonly deadlineMs: number;
  /** Re-read the persisted permit and its work fence. Throw to refuse the send. */
  readonly authorize: () => Promise<void>;
  readonly now?: () => number;
}

export interface StudioCloudRunJobConfig {
  readonly taskTimeoutSeconds: number;
  /** A loopback API origin and token source are available for local tests. */
  readonly apiOrigin?: string;
  readonly getAccessToken?: () => Promise<string | null>;
  readonly sendPermit?: StudioCloudRunSendPermit;
  readonly fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
}

/** What one launch request established. A refusal never includes credentials or response bodies. */
export type StudioCloudRunLaunch =
  /** The API accepted the request. The Operation named the execution when its reply could be read. */
  | { readonly kind: "accepted"; readonly execution: string | null }
  /** No request was opened: the configuration, credentials or permit refused first. No execution can exist. */
  | { readonly kind: "not_sent"; readonly message: string }
  /** The API answered with a client error. It declined the request, so no execution exists. */
  | { readonly kind: "refused"; readonly status: number }
  /** A request may have been delivered: the transport failed, or the API answered with a server error. */
  | { readonly kind: "unconfirmed"; readonly status: number | null };

/** The one place a launch's origin and token are read, shared by the launch and the execution reads. */
interface StudioCloudRunAccess {
  readonly apiOrigin?: string;
  readonly getAccessToken?: () => Promise<string | null>;
  readonly fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
}

function resolveOrigin(config: StudioCloudRunAccess): URL | null {
  let origin: URL;
  try {
    origin = new URL(config.apiOrigin ?? CLOUD_RUN_ORIGIN);
  } catch {
    return null;
  }
  const loopback = origin.protocol === "http:" && (origin.hostname === "127.0.0.1" || origin.hostname === "[::1]");
  if ((!loopback && origin.origin !== CLOUD_RUN_ORIGIN) || origin.pathname !== "/" || origin.search !== "" || origin.hash !== "" || origin.username !== "" || origin.password !== "") return null;
  return origin;
}

async function accessToken(config: StudioCloudRunAccess): Promise<string | null> {
  let token: string | null | undefined;
  try {
    token = await (config.getAccessToken ?? (() => new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] }).getAccessToken()))();
  } catch {
    return null;
  }
  return typeof token !== "string" || token.trim() === "" || /[\r\n]/.test(token) ? null : token;
}

/** Reads at most `limit` bytes of a response body. A body that errors, or runs past the limit, yields null. */
async function readBounded(response: Response, limit: number): Promise<string | null> {
  const reader = response.body?.getReader();
  if (reader === undefined) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (; ;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return null;
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** One member of a parsed JSON object; anything that is not an object has none. */
const member = (value: unknown, key: string): unknown => typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;

/** The execution an accepted `jobs.run` named. Its Operation carries the Execution as its metadata, then as its response. */
export function studioCloudRunExecutionOf(operation: unknown, job: string): string | null {
  for (const holder of [member(operation, "metadata"), member(operation, "response")]) {
    const name = member(holder, "name");
    if (typeof name === "string" && EXECUTION.test(name) && executionBelongsTo(name, job)) return name;
  }
  return null;
}

/** The job's location and name; its project may be named by id or by number, so it is not compared. */
function executionBelongsTo(execution: string, job: string): boolean {
  const e = execution.split("/"), j = job.split("/");
  return e.length === 8 && j.length === 6 && e[3] === j[3] && e[5] === j[5];
}

/** Starts one job execution and reports what the request established. It never throws for what the request did. */
export async function launchStudioCloudRunJob(config: StudioCloudRunJobConfig, job: string, args: readonly string[]): Promise<StudioCloudRunLaunch> {
  const notSent = (message: string): StudioCloudRunLaunch => ({ kind: "not_sent", message });
  if (!JOB.test(job)) return notSent("invalid Cloud Run job resource");
  if (!Number.isSafeInteger(config.taskTimeoutSeconds) || config.taskTimeoutSeconds < 1 || config.taskTimeoutSeconds > 604800) {
    return notSent("invalid Cloud Run task timeout");
  }
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) return notSent("invalid Cloud Run job arguments");

  const origin = resolveOrigin(config);
  if (origin === null) return notSent("invalid Cloud Run API origin");

  const token = await accessToken(config);
  if (token === null) return notSent("Cloud Run access token unavailable");
  const url = `${origin.origin}/v2/${job}:run`;
  let body: string;
  try {
    body = JSON.stringify({ overrides: { containerOverrides: [{ args }], taskCount: 1, timeout: `${config.taskTimeoutSeconds}s` } });
  } catch {
    return notSent("Cloud Run job request failed");
  }
  const request = {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body,
    redirect: "error" as const,
  };

  // The persisted permit prevents Archive from committing during this bounded send.
  // Check it only after credential acquisition, which may itself take arbitrarily long.
  const permit = config.sendPermit;
  let signal: AbortSignal | undefined;
  if (permit !== undefined) {
    if (!Number.isSafeInteger(permit.deadlineMs) || permit.deadlineMs < 0) return notSent("invalid Cloud Run send permit");
    try {
      await permit.authorize();
    } catch {
      return notSent("Cloud Run send permit unavailable");
    }
    const now = (permit.now ?? Date.now)();
    const remaining = permit.deadlineMs - now;
    if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(remaining) || remaining <= 0 || remaining > 2_147_483_647) {
      return notSent("Cloud Run send permit unavailable");
    }
    signal = AbortSignal.timeout(remaining);
  }

  let response: Response;
  try {
    response = await (config.fetch ?? fetch)(url, { ...request, ...(signal === undefined ? {} : { signal }) });
  } catch {
    return { kind: "unconfirmed", status: null };
  }
  if (!response.ok) {
    try {
      await response.body?.cancel();
    } catch {
      // The status alone says what the API did with the request.
    }
    // A 4xx is the API declining the request. A 5xx may follow work the API already did.
    return response.status >= 400 && response.status < 500 ? { kind: "refused", status: response.status } : { kind: "unconfirmed", status: response.status };
  }
  let execution: string | null = null;
  try {
    const text = await readBounded(response, OPERATION_MAX_BYTES);
    if (text !== null && text !== "") execution = studioCloudRunExecutionOf(JSON.parse(text), job);
  } catch {
    // The request was accepted; only the execution's name is missing, and a later reconciliation finds it.
  }
  return { kind: "accepted", execution };
}

/** Starts one job execution. Refusals do not include credentials or response bodies. */
export async function startStudioCloudRunJob(config: StudioCloudRunJobConfig, job: string, args: readonly string[]): Promise<void> {
  const launch = await launchStudioCloudRunJob(config, job, args);
  if (launch.kind === "accepted") return;
  if (launch.kind === "not_sent") throw new Error(launch.message);
  if (launch.status === null) throw new Error("Cloud Run job request failed");
  throw new Error(`Cloud Run job refused (${launch.status})`);
}

/** What the executions API established about one launch. Only `running` and the terminal outcomes are evidence. */
export type StudioLaunchOutcome = "running" | "succeeded" | "failed" | "cancelled" | "unknown";
export const STUDIO_LAUNCH_TERMINAL_OUTCOMES: readonly StudioLaunchOutcome[] = ["succeeded", "failed", "cancelled"];

export interface StudioCloudRunExecutionState {
  readonly execution: string;
  readonly outcome: StudioLaunchOutcome;
  /** The container arguments the execution's template carries, when the API reports them. */
  readonly args: readonly string[] | null;
  readonly createdAtMs: number | null;
}

const count = (value: unknown): number | null => value === undefined ? 0 : typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

/**
 * The outcome one Execution record supports. A task count that is zero is omitted by the API's JSON, so a missing count
 * is zero. An Execution that is deleted, that contradicts its own counts, or that has no tasks is unknown, never terminal.
 */
export function studioLaunchOutcomeOf(execution: unknown): StudioLaunchOutcome {
  if (typeof execution !== "object" || execution === null || Array.isArray(execution)) return "unknown";
  const record = execution as Record<string, unknown>;
  const tasks = record["taskCount"], running = count(record["runningCount"]), succeeded = count(record["succeededCount"]);
  const failed = count(record["failedCount"]), cancelled = count(record["cancelledCount"]);
  if (typeof tasks !== "number" || !Number.isSafeInteger(tasks) || tasks < 1 || running === null || succeeded === null || failed === null || cancelled === null) return "unknown";
  if (typeof record["deleteTime"] === "string" && record["deleteTime"] !== "") return "unknown";
  const finished = succeeded + failed + cancelled;
  if (running + finished > tasks) return "unknown";
  const completed = typeof record["completionTime"] === "string" && record["completionTime"] !== "";
  if (!completed) return running > 0 || finished < tasks ? "running" : "unknown";
  if (running !== 0 || finished !== tasks) return "unknown";
  if (succeeded === tasks) return "succeeded";
  if (failed > 0) return "failed";
  if (cancelled > 0) return "cancelled";
  return "unknown";
}

function stateOf(execution: unknown): StudioCloudRunExecutionState | null {
  const name = member(execution, "name");
  if (typeof name !== "string" || !EXECUTION.test(name)) return null;
  const containers = member(member(execution, "template"), "containers");
  let args: string[] | null = null;
  if (Array.isArray(containers)) {
    args = [];
    for (const container of containers) {
      const list = member(container, "args");
      if (Array.isArray(list)) for (const entry of list) if (typeof entry === "string") args.push(entry);
    }
  }
  const createTime = member(execution, "createTime");
  const created = typeof createTime === "string" ? Date.parse(createTime) : Number.NaN;
  return { execution: name, outcome: studioLaunchOutcomeOf(execution), args, createdAtMs: Number.isFinite(created) ? created : null };
}

export interface StudioCloudRunReadConfig extends StudioCloudRunAccess {
  /** A bound on one read, so a stalled API cannot hold a recovery. */
  readonly timeoutMs?: number;
}

async function readJson(config: StudioCloudRunReadConfig, path: string, limit: number): Promise<unknown | null> {
  const origin = resolveOrigin(config);
  if (origin === null) return null;
  const token = await accessToken(config);
  if (token === null) return null;
  try {
    const response = await (config.fetch ?? fetch)(`${origin.origin}/v2/${path}`, {
      method: "GET", headers: { authorization: `Bearer ${token}`, accept: "application/json" }, redirect: "error" as const,
      signal: AbortSignal.timeout(config.timeoutMs ?? 30_000),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    const text = await readBounded(response, limit);
    return text === null || text === "" ? null : JSON.parse(text);
  } catch {
    return null;
  }
}

/** Reads one execution. A missing, refused or unreadable record is `unknown`: absence is not evidence that it ended. */
export async function readStudioCloudRunExecution(config: StudioCloudRunReadConfig, execution: string): Promise<StudioCloudRunExecutionState> {
  if (!EXECUTION.test(execution)) return { execution, outcome: "unknown", args: null, createdAtMs: null };
  const state = stateOf(await readJson(config, execution, OPERATION_MAX_BYTES));
  return state !== null && state.execution.split("/").slice(-1)[0] === execution.split("/").slice(-1)[0] ? state : { execution, outcome: "unknown", args: null, createdAtMs: null };
}

/**
 * Lists a job's executions, newest pages first as the API returns them. `complete` is true only when every page was read
 * and the last one named no further page; a listing that stopped early cannot show that nothing matches.
 */
export async function listStudioCloudRunExecutions(config: StudioCloudRunReadConfig, job: string): Promise<{ readonly executions: readonly StudioCloudRunExecutionState[]; readonly complete: boolean }> {
  if (!JOB.test(job)) return { executions: [], complete: false };
  const found: StudioCloudRunExecutionState[] = [];
  let token = "";
  for (let page = 0; page < LISTING_MAX_PAGES; page++) {
    const reply = await readJson(config, `${job}/executions?pageSize=${LISTING_PAGE_SIZE}${token === "" ? "" : `&pageToken=${encodeURIComponent(token)}`}`, LISTING_MAX_BYTES);
    if (typeof reply !== "object" || reply === null || Array.isArray(reply)) return { executions: found, complete: false };
    const record = reply as Record<string, unknown>;
    const executions = record["executions"];
    if (executions !== undefined && !Array.isArray(executions)) return { executions: found, complete: false };
    for (const entry of executions ?? []) {
      const state = stateOf(entry);
      if (state === null) return { executions: found, complete: false };
      found.push(state);
    }
    const next = record["nextPageToken"];
    if (next === undefined || next === "") return { executions: found, complete: true };
    if (typeof next !== "string" || next.length > 2048) return { executions: found, complete: false };
    token = next;
  }
  return { executions: found, complete: false };
}

export interface StudioLaunchReconciliation {
  readonly outcome: StudioLaunchOutcome;
  /** The execution the outcome is about, null when none could be named. */
  readonly execution: string | null;
}

/** Whether one execution's template carries this launch's attempt id as the value of `--launch`. */
function carriesAttempt(state: StudioCloudRunExecutionState, attemptId: string): boolean {
  const args = state.args;
  if (args === null) return false;
  for (let i = 0; i + 1 < args.length; i++) if (args[i] === "--launch" && args[i + 1] === attemptId) return true;
  return false;
}

/**
 * What the executions API shows for one launch. With the execution's name (kept from the Operation, or recorded by the
 * worker that claimed it) the answer is that execution's own. Without one, the job's executions are listed and the
 * launch's attempt id picks it out. A missing, unmatched or partly read answer is `unknown`. A listing that matches more
 * than one execution is `running` if any of them is, and unknown if any of them is. A listing that stopped early can show
 * that an execution runs but never that none does: another execution with this attempt id may be on a page that was not
 * read, so a terminal match from it is `unknown`.
 */
export async function reconcileStudioCloudRunLaunch(config: StudioCloudRunReadConfig, job: string, input: { readonly attemptId: string; readonly execution: string | null }): Promise<StudioLaunchReconciliation> {
  if (!JOB.test(job)) return { outcome: "unknown", execution: input.execution };
  if (input.execution !== null) {
    const state = await readStudioCloudRunExecution(config, input.execution);
    return { outcome: state.outcome, execution: input.execution };
  }
  const listing = await listStudioCloudRunExecutions(config, job);
  const matches = listing.executions.filter((state) => carriesAttempt(state, input.attemptId));
  if (matches.length === 0) return { outcome: "unknown", execution: null };
  const open = matches.find((state) => state.outcome === "running");
  if (open !== undefined) return { outcome: "running", execution: open.execution };
  if (!listing.complete) return { outcome: "unknown", execution: null };
  const unclear = matches.find((state) => state.outcome === "unknown");
  if (unclear !== undefined) return { outcome: "unknown", execution: unclear.execution };
  const newest = [...matches].sort((a, b) => (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0))[0]!;
  return { outcome: newest.outcome, execution: newest.execution };
}

/**
 * Whether the job has no execution running: a complete listing in which every execution ended. It is the evidence a legacy
 * launch can have, since its marker names no attempt and no execution to read. An execution that cannot be read as ended,
 * or a listing that stopped early, is not idle.
 */
export async function studioCloudRunJobIdle(config: StudioCloudRunReadConfig, job: string): Promise<boolean> {
  if (!JOB.test(job)) return false;
  const listing = await listStudioCloudRunExecutions(config, job);
  return listing.complete && listing.executions.every((state) => STUDIO_LAUNCH_TERMINAL_OUTCOMES.includes(state.outcome));
}

/** The arguments one work launch sends, which the local launcher builds the same way. */
export function studioWorkJobArguments(
  address: { readonly accountId: string; readonly productionId: string },
  permit: { readonly attemptId: string; readonly epoch: string | null },
): string[] {
  return ["--account", address.accountId, "--production", address.productionId, "--attempt", permit.attemptId, "--epoch", permit.epoch ?? "none"];
}

/** Dispatches only the work already queued by an act or an executor switch. */
export function createCloudRunJobDispatcher(
  options: Omit<StudioCloudRunJobConfig, "taskTimeoutSeconds"> & { readonly job: string },
): { dispatch(address: { readonly accountId: string; readonly productionId: string }, permit: StudioCloudRunSendPermit & { readonly attemptId: string; readonly epoch: string | null }): Promise<void> } {
  const { job, ...config } = options;
  return {
    dispatch(address, permit) {
      return startStudioCloudRunJob(
        { ...config, taskTimeoutSeconds: 900, sendPermit: permit },
        job,
        studioWorkJobArguments(address, permit),
      );
    },
  };
}
