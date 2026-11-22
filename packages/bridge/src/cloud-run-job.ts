import { GoogleAuth } from "google-auth-library";

const JOB = /^projects\/(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|[0-9]+)\/locations\/[a-z0-9]+(?:-[a-z0-9]+)*\/jobs\/[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const CLOUD_RUN_ORIGIN = "https://run.googleapis.com";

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

/** Starts one job execution. Refusals do not include credentials or response bodies. */
export async function startStudioCloudRunJob(config: StudioCloudRunJobConfig, job: string, args: readonly string[]): Promise<void> {
  if (!JOB.test(job)) throw new Error("invalid Cloud Run job resource");
  if (!Number.isSafeInteger(config.taskTimeoutSeconds) || config.taskTimeoutSeconds < 1 || config.taskTimeoutSeconds > 604800) {
    throw new Error("invalid Cloud Run task timeout");
  }
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) throw new Error("invalid Cloud Run job arguments");

  let origin: URL;
  try {
    origin = new URL(config.apiOrigin ?? CLOUD_RUN_ORIGIN);
  } catch {
    throw new Error("invalid Cloud Run API origin");
  }
  const loopback = origin.protocol === "http:" && (origin.hostname === "127.0.0.1" || origin.hostname === "[::1]");
  if ((!loopback && origin.origin !== CLOUD_RUN_ORIGIN) || origin.pathname !== "/" || origin.search !== "" || origin.hash !== "" || origin.username !== "" || origin.password !== "") {
    throw new Error("invalid Cloud Run API origin");
  }

  let token: string | null | undefined;
  try {
    token = await (config.getAccessToken ?? (() => new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] }).getAccessToken()))();
  } catch {
    throw new Error("Cloud Run access token unavailable");
  }
  if (typeof token !== "string" || token.trim() === "" || /[\r\n]/.test(token)) throw new Error("Cloud Run access token unavailable");
  const url = `${origin.origin}/v2/${job}:run`;
  const body = (() => {
    try {
      return JSON.stringify({ overrides: { containerOverrides: [{ args }], taskCount: 1, timeout: `${config.taskTimeoutSeconds}s` } });
    } catch {
      throw new Error("Cloud Run job request failed");
    }
  })();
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
    if (!Number.isSafeInteger(permit.deadlineMs) || permit.deadlineMs < 0) throw new Error("invalid Cloud Run send permit");
    try {
      await permit.authorize();
    } catch {
      throw new Error("Cloud Run send permit unavailable");
    }
    const now = (permit.now ?? Date.now)();
    const remaining = permit.deadlineMs - now;
    if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(remaining) || remaining <= 0 || remaining > 2_147_483_647) {
      throw new Error("Cloud Run send permit unavailable");
    }
    signal = AbortSignal.timeout(remaining);
  }

  let response: Response;
  try {
    response = await (config.fetch ?? fetch)(url, { ...request, ...(signal === undefined ? {} : { signal }) });
  } catch {
    throw new Error("Cloud Run job request failed");
  }
  try {
    await response.body?.cancel();
  } catch {
    // The response status already determines whether the job request was accepted.
  }
  if (!response.ok) throw new Error(`Cloud Run job refused (${response.status})`);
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
        ["--account", address.accountId, "--production", address.productionId, "--attempt", permit.attemptId, "--epoch", permit.epoch ?? "none"],
      );
    },
  };
}
